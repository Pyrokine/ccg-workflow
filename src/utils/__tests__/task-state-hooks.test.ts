import fs from 'fs-extra'
import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { BindingValue, JsonObject, TaskValue } from './task-state-fixtures'
import {
  asyncController,
  cleanupPaths,
  createProject,
  currentExpected,
  DEFAULT_SESSION_KEY,
  deriveSessionKey,
  expectFailure,
  expectSuccess,
  finishActive,
  hookOutput,
  hooksDir,
  resolve,
  runController,
  runHook,
  startTask,
  taskInput,
} from './task-state-fixtures'

async function finishFixture(overrides: JsonObject = {}): Promise<string> {
  const root = await fs.mkdtemp(join(tmpdir(), 'ccg-finish-'))
  cleanupPaths.add(root)
  const stateId = randomUUID()
  const now = new Date().toISOString()
  await fs.outputJson(join(root, '.ccg', 'state.json'), { schemaVersion: 2, stateId, revision: 1, updatedAt: now })
  await fs.outputJson(join(root, '.ccg', 'sessions', `${DEFAULT_SESSION_KEY}.json`), {
    schemaVersion: 1,
    stateId,
    revision: 1,
    activeTaskId: 'child-task',
    createdAt: now,
    updatedAt: now,
  })
  for (const id of ['parent-task', 'child-task']) {
    await fs.outputJson(join(root, '.ccg', 'tasks', id, 'task.json'), {
      schemaVersion: 1,
      revision: 1,
      ...taskInput(id, id === 'child-task' ? overrides : {}),
      status: 'open',
      returnToTaskId: id === 'child-task' ? 'parent-task' : null,
      specRefs: [],
      branchAtCreation: null,
      headAtCreation: null,
      createdAt: now,
      updatedAt: now,
      finishedAt: null,
    })
  }
  return root
}

describe('persistent task state controller', () => {
  it('requires explicit selection when open tasks remain without an active pointer', async () => {
    const root = await createProject()
    startTask(root, 'zeta-task')
    startTask(root, 'alpha-task', 'inactive')
    finishActive(root)

    const current = resolve(root)
    expect(current).toMatchObject({
      kind: 'selection-required',
      code: 'SELECTION_REQUIRED',
      activeTaskId: null,
    })
    expect(current.candidates).toEqual([
      { id: 'alpha-task', title: 'Task alpha-task', revision: 1, status: 'open', claimed: false },
    ])
    expect(await fs.pathExists(join(root, '.ccg', 'tasks', 'zeta-task', 'task.json'))).toBe(true)

    const activated = expectSuccess(
      runController(root, 'activate', {
        expected: { ...currentExpected(root), taskRevision: 1 },
        taskId: 'alpha-task',
      })
    )
    expect((activated.binding as BindingValue).activeTaskId).toBe('alpha-task')
  })

  it('returns through nested interrupted tasks without moving task directories', async () => {
    const root = await createProject()
    startTask(root, 'parent-task')
    startTask(root, 'child-task', 'interrupt')
    startTask(root, 'grandchild-task', 'interrupt')

    expect((finishActive(root).binding as BindingValue).activeTaskId).toBe('child-task')
    expect((finishActive(root).binding as BindingValue).activeTaskId).toBe('parent-task')
    expect((finishActive(root).binding as BindingValue).activeTaskId).toBeNull()

    for (const id of ['parent-task', 'child-task', 'grandchild-task']) {
      const task = await fs.readJson(join(root, '.ccg', 'tasks', id, 'task.json'))
      expect(task.status).toBe('completed')
      expect(await fs.pathExists(join(root, '.ccg', 'tasks', id))).toBe(true)
    }
  })

  it.each([undefined, true])('resumes the open parent by default or explicit true: %s', async (value) => {
    const root = await finishFixture()
    const result = expectSuccess(
      runController(root, 'finish', {
        expected: currentExpected(root, true),
        status: 'completed',
        ...(value === undefined ? {} : { restorePreviousTask: value }),
      })
    )
    expect(result).toMatchObject({
      binding: { activeTaskId: 'parent-task', revision: 2 },
      resumedTaskId: 'parent-task',
      task: { status: 'completed', revision: 2 },
    })
  })

  it.each(['completed', 'cancelled'])('finishes without resuming and releases the parent claim: %s', async (status) => {
    const root = await finishFixture()
    const session = deriveSessionKey('claude', 'another-session')
    const candidate = { ...currentExpected(root, false, session), taskRevision: 1 }
    expectFailure(
      runController(root, 'activate', { expected: candidate, taskId: 'parent-task' }, [], session),
      'TASK_CLAIMED'
    )
    const result = expectSuccess(
      runController(root, 'finish', {
        expected: currentExpected(root, true),
        status,
        restorePreviousTask: false,
        progress: '# Progress\n\nFinished\n',
      })
    )
    expect(result).toMatchObject({
      binding: { activeTaskId: null },
      resumedTaskId: null,
      task: { status },
    })
    expect(resolve(root)).toMatchObject({ kind: 'selection-required', activeTaskId: null })
    expect(await fs.readFile(join(root, '.ccg', 'tasks', 'child-task', 'progress.md'), 'utf8')).toBe(
      '# Progress\n\nFinished\n'
    )
    const selected = expectSuccess(
      runController(
        root,
        'activate',
        {
          expected: { ...currentExpected(root, false, session), taskRevision: 1 },
          taskId: 'parent-task',
        },
        [],
        session
      )
    )
    expect(selected).toMatchObject({ binding: { activeTaskId: 'parent-task' } })
  })

  it.each([null, 0, 'false', {}])('rejects non-boolean restorePreviousTask before mutation: %j', async (value) => {
    const root = await finishFixture()
    const expected = currentExpected(root, true)
    expectFailure(
      runController(root, 'finish', { expected, status: 'completed', restorePreviousTask: value }),
      'INVALID_REQUEST'
    )
    expect(currentExpected(root, true)).toEqual(expected)
    expect(await fs.pathExists(join(root, '.ccg', 'transaction.json'))).toBe(false)
  })

  it.each([{ gate: 'approval' }, { specEvolution: 'pending' }])(
    'retains finish gates when return is disabled: %j',
    async (overrides) => {
      const root = await finishFixture(overrides)
      const expected = currentExpected(root, true)
      expectFailure(
        runController(root, 'finish', { expected, status: 'completed', restorePreviousTask: false }),
        overrides.gate ? 'GATE_OPEN' : 'SPEC_EVOLUTION_PENDING'
      )
      expect(currentExpected(root, true)).toEqual(expected)
    }
  )

  it('rejects invalid restore input before acquiring the state lock', async () => {
    const root = await finishFixture()
    const expected = currentExpected(root, true)
    await fs.outputJson(join(root, '.ccg', 'state.lock'), {
      pid: process.pid,
      nonce: randomUUID(),
      createdAt: new Date().toISOString(),
    })
    expectFailure(
      runController(root, 'finish', { expected, status: 'completed', restorePreviousTask: null }),
      'INVALID_REQUEST'
    )
    expect(await fs.pathExists(join(root, '.ccg', 'transaction.json'))).toBe(false)
  })

  it('retains return-chain validation when finishing without returning', async () => {
    const root = await finishFixture()
    const expected = currentExpected(root, true)
    await fs.remove(join(root, '.ccg', 'tasks', 'parent-task'))
    expectFailure(
      runController(root, 'finish', { expected, status: 'completed', restorePreviousTask: false }),
      'TASK_NOT_FOUND'
    )
    expect((await fs.readJson(join(root, '.ccg', 'tasks', 'child-task', 'task.json'))).status).toBe('open')
  })

  it('rejects stale revisions when finishing without returning', async () => {
    const root = await finishFixture()
    const expected = currentExpected(root, true)
    expectFailure(
      runController(root, 'finish', {
        expected: { ...expected, taskRevision: 2 },
        status: 'cancelled',
        restorePreviousTask: false,
      }),
      'TASK_REVISION_CONFLICT'
    )
    expect(currentExpected(root, true)).toEqual(expected)
  })

  it('recovers an active pointer left on a terminal interrupted task', async () => {
    const root = await createProject()
    startTask(root, 'parent-task')
    startTask(root, 'child-task', 'interrupt')

    const taskPath = join(root, '.ccg', 'tasks', 'child-task', 'task.json')
    const child = (await fs.readJson(taskPath)) as TaskValue & JsonObject
    child.status = 'completed'
    child.finishedAt = new Date().toISOString()
    child.revision += 1
    await fs.writeJson(taskPath, child, { spaces: 2 })

    const current = resolve(root)
    expect(current).toMatchObject({
      kind: 'recovery-required',
      code: 'RECOVERY_REQUIRED',
      activeTaskId: 'child-task',
      taskRevision: 2,
    })

    const recovered = expectSuccess(
      runController(root, 'recover', {
        expected: {
          stateId: current.stateId,
          stateRevision: current.stateRevision,
          bindingRevision: current.bindingRevision,
          activeTaskId: current.activeTaskId,
          taskRevision: current.taskRevision,
        },
      })
    )
    expect((recovered.binding as BindingValue).activeTaskId).toBe('parent-task')
  })

  it('recovers a missing active target using state CAS only', async () => {
    const root = await createProject()
    startTask(root, 'missing-active-task')
    await fs.remove(join(root, '.ccg', 'tasks', 'missing-active-task'))

    const current = resolve(root)
    expect(current).toMatchObject({
      kind: 'recovery-required',
      reasonCode: 'ACTIVE_TASK_MISSING',
      activeTaskId: 'missing-active-task',
      taskRevision: null,
    })

    const recovered = expectSuccess(
      runController(root, 'recover', {
        expected: {
          stateId: current.stateId,
          stateRevision: current.stateRevision,
          bindingRevision: current.bindingRevision,
          activeTaskId: current.activeTaskId,
        },
      })
    )
    expect(recovered).toMatchObject({ task: null, recoveredReason: 'ACTIVE_TASK_MISSING' })
    expect((recovered.binding as BindingValue).activeTaskId).toBeNull()
    expect(resolve(root)).toMatchObject({ kind: 'none', activeTaskId: null })
  })

  it('reports corrupted state instead of selecting another task', async () => {
    const root = await createProject()
    startTask(root, 'active-task')
    await fs.writeFile(join(root, '.ccg', 'state.json'), '{broken', 'utf-8')

    expect(resolve(root)).toMatchObject({ kind: 'invalid', code: 'STATE_INVALID' })
    const session = hookOutput(runHook(root, 'session-start.js', { cwd: root, source: 'compact' }))
    expect(session.additionalContext).toContain('STATE_INVALID')
    expect(session.additionalContext).not.toContain('Complete active-task')
  })

  it('allows only one concurrent checkpoint for the same expected revision', async () => {
    const root = await createProject()
    startTask(root, 'concurrent-task')
    const expected = currentExpected(root, true)
    const request = (suffix: string): JsonObject => ({
      expected,
      currentPhase: `2-${suffix}`,
      nextAction: `Continue ${suffix}`,
      gate: null,
      progress: `# Progress\n\n${suffix}\n`,
    })

    const results = await Promise.all([
      asyncController(root, 'checkpoint', request('first')),
      asyncController(root, 'checkpoint', request('second')),
    ])
    expect(results.filter((result) => result.output.ok === true)).toHaveLength(1)
    expect(results.filter((result) => result.output.code === 'TASK_REVISION_CONFLICT')).toHaveLength(1)
    expect(resolve(root).taskRevision as number).toBe(2)
  })

  it('applies a checkpoint once after delayed nonblocking stdin and preserves stale CAS rejection', async () => {
    const root = await createProject()
    startTask(root, 'segmented-checkpoint-task')
    const request = {
      expected: currentExpected(root, true),
      currentPhase: 'implementation',
      nextAction: 'Continue after segmented input',
      gate: null,
      progress: '# Progress\n\n分段读取完成\n',
    }
    const result = expectSuccess(await asyncController(root, 'checkpoint', request, true))
    expect(result.task).toMatchObject({ revision: 2, currentPhase: 'implementation' })
    expect(await fs.readFile(join(root, '.ccg', 'tasks', 'segmented-checkpoint-task', 'progress.md'), 'utf-8')).toBe(
      request.progress
    )
    expectFailure(runController(root, 'checkpoint', request), 'TASK_REVISION_CONFLICT')
    expect(resolve(root).taskRevision).toBe(2)
  })

  it('counts UTF-8 requirements and the final newline within the 8 KiB budget', async () => {
    const root = await createProject()
    const exact = `${'界'.repeat(2730)}a`
    expect(Buffer.byteLength(exact, 'utf-8')).toBe(8191)
    const rejected = runController(root, 'start', {
      expected: { stateId: null, stateRevision: 0, bindingRevision: 0, activeTaskId: null },
      mode: 'activate',
      task: taskInput('budget-task'),
      requirements: `${exact}b`,
    })
    expectFailure(rejected, 'INVALID_REQUEST')
    expect(await fs.pathExists(join(root, '.ccg', 'state.json'))).toBe(false)
    startTask(root, 'budget-task')
    const updated = expectSuccess(
      runController(root, 'update-requirements', {
        expected: currentExpected(root, true),
        content: exact,
      })
    )
    const requirements = await fs.readFile(join(root, '.ccg', 'tasks', 'budget-task', 'requirements.md'), 'utf-8')
    expect(Buffer.byteLength(requirements, 'utf-8')).toBe(8192)
    expect(requirements).toBe(`${exact}\n`)
    const snapshot = expectSuccess(runController(root, 'snapshot', undefined, ['--mode', 'authority', '--role', 'all']))
    expect(snapshot.kind).toBe('ok')
    expectFailure(
      runController(root, 'update-requirements', {
        expected: currentExpected(root, true),
        content: `${exact}b`,
      }),
      'INVALID_REQUEST'
    )
    expect(resolve(root).taskRevision).toBe((updated.task as TaskValue).revision)
  })

  it('reports normalized UTF-8 sizes and preserves revisions when next actions exceed their budget', async () => {
    const root = await createProject()
    startTask(root, 'next-budget')
    const expected = currentExpected(root, true)
    const failure = expectFailure(
      runController(root, 'checkpoint', {
        expected,
        currentPhase: 'implementation',
        nextAction: '界'.repeat(342),
        gate: null,
      }),
      'INVALID_REQUEST'
    )
    expect(failure.message).toContain('nextAction exceeds 1024 bytes (actual: 1026 UTF-8 bytes)')
    expect(failure.message).toContain('complete requirements in the contract')
    expect(currentExpected(root, true)).toEqual(expected)
    const exact = '界'.repeat(341) + 'a'
    expectSuccess(
      runController(root, 'checkpoint', {
        expected,
        currentPhase: 'implementation',
        nextAction: exact,
        gate: null,
      })
    )
    expect((resolve(root).task as JsonObject).nextAction).toBe(exact)
  })

  it('validates the XML-escaped requirement budget before creating state', async () => {
    const root = await createProject()
    const exact = '&'.repeat(1638) + 'a'
    const request = {
      expected: { stateId: null, stateRevision: 0, bindingRevision: 0, activeTaskId: null },
      mode: 'activate',
      task: taskInput('xml-budget'),
      requirements: exact + 'b',
    }
    const failure = expectFailure(runController(root, 'start', request), 'INVALID_REQUEST')
    expect(failure.message).toContain('XML-escaped content exceeds 8192 bytes (actual: 8193 UTF-8 bytes)')
    expect(await fs.pathExists(join(root, '.ccg', 'state.json'))).toBe(false)
    expectSuccess(runController(root, 'start', { ...request, requirements: exact }))
    expect(await fs.readFile(join(root, '.ccg', 'tasks', 'xml-budget', 'requirements.md'), 'utf8')).toBe(exact + '\n')
  })

  it('rejects stale mutations after state identity is recreated', async () => {
    const root = await createProject()
    startTask(root, 'first-task')
    const stale = currentExpected(root, true)

    await fs.remove(join(root, '.ccg'))
    startTask(root, 'replacement-task')

    expectFailure(
      runController(root, 'checkpoint', {
        expected: stale,
        currentPhase: 'stale',
        nextAction: 'Must fail',
        gate: null,
      }),
      'STATE_ID_CONFLICT'
    )
  })

  it('keeps a new lock exclusive when two stale-lock reclaimers resume out of order', async () => {
    const root = await createProject()
    startTask(root, 'reclaimed-task')
    const lockPath = join(root, '.ccg', 'state.lock')
    const guardPath = join(root, '.ccg', 'state.guard')
    const oldNonce = randomUUID()
    const oldTime = new Date(Date.now() - 31_000)
    const deadPid = spawnSync(process.execPath, ['-e', '']).pid
    const owner = { pid: deadPid, nonce: oldNonce, createdAt: oldTime.toISOString() }
    await fs.writeJson(lockPath, owner)
    await fs.outputJson(join(guardPath, `${oldNonce}.json`), owner)
    await fs.utimes(lockPath, oldTime, oldTime)
    await fs.utimes(guardPath, oldTime, oldTime)

    const script = `
      const fs = require('node:fs');
      const path = require('node:path');
      const [root, store, role, oldNonce] = process.argv.slice(1);
      const lockPath = path.join(root, '.ccg', 'state.lock');
      const oldGuardOwner = path.join(root, '.ccg', 'state.guard', oldNonce + '.json');
      const wait = Atomics.wait;
      const buffer = new Int32Array(new SharedArrayBuffer(4));
      const pause = () => wait(buffer, 0, 0, 5);
      let clock = Date.now();
      Date.now = () => clock;
      Atomics.wait = (...args) => {
        const result = wait(...args);
        clock += args[3];
        return result;
      };
      const unlink = fs.unlinkSync;
      let paused = false;
      fs.unlinkSync = (file) => {
        if (role === 'reclaimer' && !paused && (file === lockPath || file === oldGuardOwner)) {
          paused = true;
          fs.writeFileSync(path.join(root, 'reclaimer-ready'), 'ready');
          while (!fs.existsSync(path.join(root, 'resume-reclaimer'))) pause();
        }
        return unlink(file);
      };
      try {
        require(store).withStateLock(root, () => {
          fs.writeFileSync(path.join(root, role + '-entered'), 'entered');
          if (role === 'holder') {
            while (!fs.existsSync(path.join(root, 'release-holder'))) pause();
          }
        });
        process.stdout.write(JSON.stringify({ ok: true }));
      } catch (error) {
        process.stdout.write(JSON.stringify({ ok: false, code: error.code }));
      }
    `
    const worker = (role: string) => {
      const child = spawn(
        process.execPath,
        ['-e', script, root, join(hooksDir, 'task-state-store.js'), role, oldNonce],
        { stdio: ['ignore', 'pipe', 'pipe'] }
      )
      const result = new Promise<JsonObject>((resolveWorker, rejectWorker) => {
        let stdout = ''
        let stderr = ''
        child.stdout.on('data', (data) => {
          stdout += data
        })
        child.stderr.on('data', (data) => {
          stderr += data
        })
        child.on('error', rejectWorker)
        child.on('close', (status) => {
          if (status !== 0 || stderr) {
            rejectWorker(new Error(`Lock worker failed: ${status}: ${stderr}`))
            return
          }
          try {
            resolveWorker(JSON.parse(stdout) as JsonObject)
          } catch (error) {
            rejectWorker(error)
          }
        })
      })
      return result
    }
    const waitFor = async (name: string) => {
      const deadline = Date.now() + 5000
      while (!(await fs.pathExists(join(root, name)))) {
        if (Date.now() >= deadline) {
          throw new Error(`Lock worker did not reach ${name}`)
        }
        await new Promise((resolveWait) => setTimeout(resolveWait, 5))
      }
    }
    const reclaimer = worker('reclaimer')
    let holder: ReturnType<typeof worker> | undefined
    try {
      await waitFor('reclaimer-ready')
      holder = worker('holder')
      await waitFor('holder-entered')
      await fs.writeFile(join(root, 'resume-reclaimer'), 'resume')
      expect(await reclaimer).toMatchObject({ ok: false, code: 'LOCK_TIMEOUT' })
      expect(await fs.pathExists(join(root, 'reclaimer-entered'))).toBe(false)
      await fs.writeFile(join(root, 'release-holder'), 'release')
      expect(await holder).toEqual({ ok: true })
      expect(await fs.pathExists(lockPath)).toBe(false)
      expect(await fs.pathExists(guardPath)).toBe(false)
    } finally {
      await fs.writeFile(join(root, 'resume-reclaimer'), 'resume')
      await fs.writeFile(join(root, 'release-holder'), 'release')
      await Promise.allSettled([reclaimer, ...(holder ? [holder] : [])])
    }
  })

  it.each([
    ['mutation', false],
    ['snapshot', false],
    ['mutation', true],
    ['snapshot', true],
  ] as const)(
    'handles a guard removed during %s path validation; replaced parent=%s',
    async (operation, replaceParent) => {
      const root = await createProject()
      startTask(root, 'released-guard-task')
      const guardPath = join(root, '.ccg', 'state.guard')
      const outside = join(root, 'external-runtime')
      await fs.ensureDir(guardPath)
      await fs.outputFile(join(outside, 'preserved.txt'), 'preserved\n')
      const script = `
      const fs = require('node:fs');
      const path = require('node:path');
      const [root, hooks, sessionKey, operation, replaceParent] = process.argv.slice(1);
      const ccg = path.join(root, '.ccg');
      const guard = path.join(ccg, 'state.guard');
      const realpath = fs.realpathSync;
      let removed = false;
      let entered = false;
      fs.realpathSync = (file, ...args) => {
        if (file === guard && !removed) {
          removed = true;
          fs.rmdirSync(guard);
          if (replaceParent === 'true') {
            fs.renameSync(ccg, ccg + '-saved');
            fs.symlinkSync(path.join(root, 'external-runtime'), ccg, 'junction');
          }
        }
        return realpath(file, ...args);
      };
      let result;
      try {
        if (operation === 'mutation') {
          require(path.join(hooks, 'task-state-store.js')).withStateLock(root, () => { entered = true; });
          result = { kind: 'ok' };
        } else {
          result = require(path.join(hooks, 'task-utils.js')).buildTaskSnapshot(root, {
            mode: 'session', role: 'all', sessionKey
          });
        }
      } catch (error) {
        result = { kind: 'invalid', code: error.code };
      }
      process.stdout.write(JSON.stringify({ removed, entered, kind: result.kind, code: result.code }));
    `
      const child = spawnSync(
        process.execPath,
        ['-e', script, root, hooksDir, DEFAULT_SESSION_KEY, operation, String(replaceParent)],
        { encoding: 'utf8' }
      )
      expect(child.status).toBe(0)
      expect(child.stderr).toBe('')
      const result = JSON.parse(child.stdout) as JsonObject
      expect(result).toMatchObject({ removed: true, entered: operation === 'mutation' && !replaceParent })
      expect(result.kind).toBe(replaceParent ? 'invalid' : 'ok')
      if (replaceParent) {
        expect(result.code).toBe(operation === 'mutation' ? 'PATH_INVALID' : 'STATE_PATH_INVALID')
      } else {
        expect(resolve(root)).toMatchObject({ kind: 'active', activeTaskId: 'released-guard-task' })
        expect(await fs.pathExists(guardPath)).toBe(false)
        expect(await fs.pathExists(join(root, '.ccg', 'state.lock'))).toBe(false)
      }
      expect(await fs.readdir(outside)).toEqual(['preserved.txt'])
      expect(await fs.readFile(join(outside, 'preserved.txt'), 'utf8')).toBe('preserved\n')
    }
  )

  it.each(['empty', 'dead-owner'])(
    'recovers a stale %s guard and releases it after rejected mutations',
    async (kind) => {
      const root = await createProject()
      startTask(root, 'guard-recovery-task')
      const expected = currentExpected(root, true)
      const guardPath = join(root, '.ccg', 'state.guard')
      await fs.ensureDir(guardPath)
      if (kind === 'dead-owner') {
        const nonce = randomUUID()
        await fs.outputJson(join(guardPath, `${nonce}.json`), {
          pid: spawnSync(process.execPath, ['-e', '']).pid,
          nonce,
        })
      }
      const oldTime = new Date(Date.now() - 31_000)
      await fs.utimes(guardPath, oldTime, oldTime)
      expectSuccess(
        runController(root, 'checkpoint', {
          expected,
          currentPhase: 'recovered',
          nextAction: 'Continue recovered task',
          gate: null,
        })
      )
      expectFailure(
        runController(root, 'checkpoint', {
          expected,
          currentPhase: 'stale',
          nextAction: 'Must retain current task',
          gate: null,
        }),
        'TASK_REVISION_CONFLICT'
      )
      expect(await fs.pathExists(guardPath)).toBe(false)
      expect(await fs.pathExists(join(root, '.ccg', 'state.lock'))).toBe(false)
      expect((await fs.readdir(join(root, '.ccg'))).filter((name) => name.startsWith('.state-guard-'))).toEqual([])
    }
  )

  it.each(['before-read', 'after-lock-check'])(
    'waits for a short checkpoint that starts %s and reads its coherent documents',
    async (timing) => {
      const root = await createProject()
      startTask(root, 'short-checkpoint')
      const expected = currentExpected(root, true)
      const script = `
        const fs = require('node:fs');
        const path = require('node:path');
        const [root, hooks, sessionKey, timing] = process.argv.slice(1);
        if (timing === 'after-lock-check') {
          fs.writeFileSync(path.join(root, 'writer-prepared'), 'ready');
          const deadline = Date.now() + 5000;
          while (!fs.existsSync(path.join(root, 'reader-start'))) {
            if (Date.now() >= deadline) throw new Error('Snapshot reader did not start');
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
          }
        }
        const rename = fs.renameSync;
        fs.renameSync = (source, target, ...args) => {
          if (target === path.join(root, '.ccg/tasks/short-checkpoint/requirements.md')) {
            fs.writeFileSync(path.join(root, 'writer-ready'), 'ready');
            const deadline = Date.now() + 5000;
            while (!fs.existsSync(path.join(root, 'reader-waiting'))) {
              if (Date.now() >= deadline) throw new Error('Snapshot reader did not reach the barrier');
              Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
            }
            if (timing === 'before-read') {
              Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 750);
            }
          }
          return rename(source, target, ...args);
        };
        const controller = path.join(hooks, 'task-state.js');
        process.argv = [process.execPath, controller, 'checkpoint', '--root', root, '--session-key', sessionKey];
        require('node:module').runMain();
      `
      const writer = spawn(process.execPath, ['-e', script, root, hooksDir, DEFAULT_SESSION_KEY, timing], {
        cwd: root,
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      const completed = new Promise<{ status: number | null; stdout: string; stderr: string }>(
        (resolveWriter, rejectWriter) => {
          let stdout = ''
          let stderr = ''
          writer.stdout.on('data', (chunk) => {
            stdout += chunk
          })
          writer.stderr.on('data', (chunk) => {
            stderr += chunk
          })
          writer.on('error', rejectWriter)
          writer.on('close', (status) => resolveWriter({ status, stdout, stderr }))
        }
      )
      const requirements = '# Requirements\n\nPreserve the newly committed target and limits.\n'
      writer.stdin.end(
        JSON.stringify({
          expected,
          currentPhase: 'validation',
          nextAction: 'Validate the committed target',
          gate: null,
          requirements,
        })
      )
      try {
        const deadline = Date.now() + 5000
        const readyFile = timing === 'before-read' ? 'writer-ready' : 'writer-prepared'
        while (!(await fs.pathExists(join(root, readyFile)))) {
          if (Date.now() >= deadline) {
            throw new Error('Checkpoint writer did not reach the barrier')
          }
          await new Promise((resolveWait) => setTimeout(resolveWait, 5))
        }
        const readerScript = `
          const fs = require('node:fs');
          const path = require('node:path');
          const [root, hooks, sessionKey, timing] = process.argv.slice(1);
          const { buildTaskSnapshot } = require(path.join(hooks, 'task-utils.js'));
          const wait = Atomics.wait;
          const exists = fs.existsSync;
          let started = false;
          fs.existsSync = (file) => {
            const result = exists(file);
            if (!started && timing === 'after-lock-check' && file === path.join(root, '.ccg/state.guard')) {
              started = true;
              fs.writeFileSync(path.join(root, 'reader-start'), 'start');
              const deadline = Date.now() + 5000;
              while (!exists(path.join(root, 'writer-ready'))) {
                if (Date.now() >= deadline) throw new Error('Checkpoint writer did not start');
                wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
              }
            }
            return result;
          };
          let waited = false;
          Atomics.wait = (...args) => {
            waited = true;
            fs.writeFileSync(path.join(root, 'reader-waiting'), 'waiting');
            return wait(...args);
          };
          const open = fs.openSync;
          let documentsRead = 0;
          let documentsLocked = false;
          let transactionRead = false;
          fs.openSync = (file, ...args) => {
            if (file === path.join(root, '.ccg/transaction.json')) transactionRead = true;
            if (file === path.join(root, '.ccg/tasks/short-checkpoint/requirements.md')) {
              documentsRead += 1;
              documentsLocked ||= exists(path.join(root, '.ccg/state.lock')) || exists(path.join(root, '.ccg/state.guard'));
            }
            return open(file, ...args);
          };
          const snapshot = buildTaskSnapshot(root, { mode: 'session', role: 'all', sessionKey });
          process.stdout.write(JSON.stringify({ waited, documentsRead, documentsLocked, transactionRead, snapshot }));
        `
        const reader = spawnSync(process.execPath, ['-e', readerScript, root, hooksDir, DEFAULT_SESSION_KEY, timing], {
          cwd: root,
          encoding: 'utf8',
        })
        expect(reader.status, reader.stderr).toBe(0)
        expect(reader.stderr).toBe('')
        const result = JSON.parse(reader.stdout)
        expect(result).toMatchObject({ waited: true, documentsLocked: false })
        if (timing === 'after-lock-check') {
          expect(result.transactionRead).toBe(true)
        }
        expect(result.documentsRead).toBeGreaterThan(0)
        expect(result.snapshot).toMatchObject({
          kind: 'ok',
          task: { revision: (expected.taskRevision as number) + 1, nextAction: 'Validate the committed target' },
          documents: { requirements },
        })
        const written = await completed
        expectSuccess({ ...written, output: JSON.parse(written.stdout) })
        expect(await fs.pathExists(join(root, '.ccg/state.lock'))).toBe(false)
        expect(await fs.pathExists(join(root, '.ccg/state.guard'))).toBe(false)
      } finally {
        await fs.writeFile(join(root, 'reader-start'), 'release')
        await fs.writeFile(join(root, 'reader-waiting'), 'release')
        await completed
      }
    }
  )

  it.each(['prepare', 'release', 'rotate'])('bounds contention separately from guard preparation: %s', async (mode) => {
    const root = await createProject()
    const script = `
      const fs = require('node:fs');
      const path = require('node:path');
      const { randomUUID } = require('node:crypto');
      const [root, hooks, mode] = process.argv.slice(1);
      const guard = path.join(root, '.ccg/state.guard');
      let now = Date.now();
      const start = now;
      Date.now = () => now;
      let owner;
      function publish() {
        const nonce = randomUUID();
        fs.mkdirSync(guard, { recursive: true });
        owner = path.join(guard, nonce + '.json');
        fs.writeFileSync(owner, JSON.stringify({ nonce, pid: process.pid }));
      }
      if (mode !== 'prepare') publish();
      const rename = fs.renameSync;
      fs.renameSync = (from, to) => {
        if (String(to).includes('.state-guard-')) now += 1000;
        return rename(from, to);
      };
      Atomics.wait = (_buffer, _index, _value, ms) => {
        now += ms;
        if (now - start > 6000) throw new Error('Queue never timed out');
        if (mode === 'rotate' || (mode === 'release' && now - start >= 3000)) {
          fs.unlinkSync(owner);
          fs.rmdirSync(guard);
          if (mode === 'rotate') publish();
        }
      };
      let result;
      try {
        result = require(path.join(hooks, 'task-state-store.js')).withStateLock(root, () => 'acquired');
      } catch (error) {
        result = error.code;
      }
      process.stdout.write(JSON.stringify({ result, elapsed: now - start, live: !!owner && fs.existsSync(owner) }));
    `
    const result = spawnSync(process.execPath, ['-e', script, root, hooksDir, mode], { encoding: 'utf8' })
    expect(result.status, result.stderr).toBe(0)
    expect(JSON.parse(result.stdout)).toEqual({
      result: mode === 'rotate' ? 'LOCK_TIMEOUT' : 'acquired',
      elapsed: { prepare: 1000, release: 3000, rotate: 5000 }[mode],
      live: mode === 'rotate',
    })
    expect((await fs.readdir(join(root, '.ccg'))).filter((name) => name.startsWith('.state-guard-'))).toEqual([])
    expect(await fs.pathExists(join(root, '.ccg/state.lock'))).toBe(false)
  })

  it('preserves a live guard owner and rejects snapshots before the state lock is published', async () => {
    const root = await createProject()
    startTask(root, 'guarded-task')
    const expected = currentExpected(root, true)
    const guardPath = join(root, '.ccg', 'state.guard')
    const nonce = randomUUID()
    const owner = { pid: process.pid, nonce }
    await fs.outputJson(join(guardPath, `${nonce}.json`), owner)
    const oldTime = new Date(Date.now() - 31_000)
    await fs.utimes(guardPath, oldTime, oldTime)
    const hook = hookOutput(
      runHook(root, 'subagent-context.js', {
        cwd: root,
        tool_name: 'Agent',
        tool_input: { name: 'implementer', prompt: 'Implement assigned files' },
      })
    )
    expect(hook.permissionDecisionReason).toContain('LOCK_TIMEOUT')
    expectFailure(
      runController(root, 'checkpoint', {
        expected,
        currentPhase: 'locked',
        nextAction: 'Wait',
        gate: null,
      }),
      'LOCK_TIMEOUT'
    )
    expect(await fs.readJson(join(guardPath, `${nonce}.json`))).toEqual(owner)
    expect(await fs.pathExists(join(root, '.ccg', 'state.lock'))).toBe(false)
    expect((await fs.readdir(join(root, '.ccg'))).filter((name) => name.startsWith('.state-guard-'))).toEqual([])
  })

  it('rejects a symlinked guard without modifying its target', async () => {
    const root = await createProject()
    startTask(root, 'guard-path-task')
    const expected = currentExpected(root, true)
    const target = join(root, 'external-guard')
    await fs.outputFile(join(target, 'preserved.txt'), 'preserved\n')
    await fs.symlink(target, join(root, '.ccg', 'state.guard'), 'junction')
    expectFailure(
      runController(root, 'checkpoint', {
        expected,
        currentPhase: 'invalid',
        nextAction: 'Must preserve target',
        gate: null,
      }),
      'PATH_INVALID'
    )
    expect(await fs.readFile(join(target, 'preserved.txt'), 'utf8')).toBe('preserved\n')
    expect(currentExpected(root, true)).toEqual(expected)
  })

  it('does not remove a stale-looking lock owned by a live process', async () => {
    const root = await createProject()
    startTask(root, 'locked-task')
    const lockPath = join(root, '.ccg', 'state.lock')
    const nonce = randomUUID()
    await fs.writeJson(lockPath, { pid: process.pid, nonce, createdAt: new Date(0).toISOString() })
    const oldTime = new Date(Date.now() - 31_000)
    await fs.utimes(lockPath, oldTime, oldTime)

    const hook = hookOutput(
      runHook(root, 'subagent-context.js', {
        cwd: root,
        tool_name: 'Agent',
        tool_input: { name: 'implementer', prompt: 'Implement assigned files' },
      })
    )
    expect(hook.permissionDecision).toBe('deny')
    expect(hook.permissionDecisionReason).toContain('LOCK_TIMEOUT')

    expectFailure(
      runController(root, 'checkpoint', {
        expected: currentExpected(root, true),
        currentPhase: 'locked',
        nextAction: 'Wait',
        gate: null,
      }),
      'LOCK_TIMEOUT'
    )
    expect((await fs.readJson(lockPath)).nonce).toBe(nonce)
  })
})
