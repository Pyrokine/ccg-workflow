import fs from 'fs-extra'
import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { JsonObject } from './task-state-fixtures'
import {
  createProject,
  currentExpected,
  DEFAULT_SESSION_ID,
  DEFAULT_SESSION_KEY,
  deriveSessionKey,
  expectFailure,
  expectSuccess,
  finishActive,
  hookOutput,
  hooksDir,
  linkSpec,
  resolve,
  runController,
  runHook,
  startTask,
  taskInput,
  updateRequirements,
} from './task-state-fixtures'

interface Work extends JsonObject {
  id: string
  taskId: string
  stateId: string
  revision: number
  currentRunId: string
  inputBasis: string
  runs: Array<
    JsonObject & { id: string; agentId: string | null; status: string; receipts: JsonObject[]; usage: JsonObject[] }
  >
}

function register(root: string, workId: string, options: JsonObject = {}, sessionKey = DEFAULT_SESSION_KEY): Work {
  return expectSuccess(
    runController(
      root,
      'register-work',
      {
        expected: currentExpected(root, true, sessionKey),
        workId,
        responsibility: `Complete ${workId}`,
        callId: `call-${workId}`,
        intentRef: `dispatch:${workId}`,
        ...options,
      },
      [],
      sessionKey
    )
  ).work as Work
}

function requestFor(work: Work, options: JsonObject = {}): JsonObject {
  return {
    target: { taskId: work.taskId, workId: work.id, runId: work.currentRunId },
    expected: { stateId: work.stateId, workRevision: work.revision },
    ...options,
  }
}

function update(root: string, work: Work, options: JsonObject, sessionKey = DEFAULT_SESSION_KEY): Work {
  return expectSuccess(runController(root, 'update-work', requestFor(work, options), [], sessionKey)).work as Work
}

function stopped(root: string, work: Work, sessionKey = DEFAULT_SESSION_KEY): Work {
  return update(
    root,
    work,
    {
      action: 'confirm-stop',
      runStatus: 'completed',
      stopConfirmation: {
        reference: `host-exit:${work.currentRunId}`,
        hostStopped: true,
        writesStopped: true,
        childrenStopped: true,
      },
    },
    sessionKey
  )
}

function completed(root: string, work: Work, sessionKey = DEFAULT_SESSION_KEY): Work {
  return update(
    root,
    stopped(root, work, sessionKey),
    { action: 'complete', resultRef: `result:${work.id}`, adoption: 'accepted' },
    sessionKey
  )
}

async function readWork(root: string, taskId: string, workId: string): Promise<Work> {
  return fs.readJson(join(root, '.ccg', 'tasks', taskId, 'work', `${workId}.json`)) as Promise<Work>
}

function snapshot(root: string, work?: Work): JsonObject {
  return expectSuccess(
    runController(root, 'snapshot', undefined, [
      '--mode',
      'agent',
      '--role',
      'all',
      ...(work ? ['--task-id', work.taskId, '--work-id', work.id, '--run-id', work.currentRunId] : []),
    ])
  )
}

describe('global feedback regressions', () => {
  it.each([undefined, { application: 'preserved' }])(
    'registers a Workflow automatically while preserving its input: %j',
    async (args) => {
      const root = await createProject()
      startTask(root, 'automatic-workflow')
      const script = 'export const meta = { name: "fixture", description: "fixture" }; return args.application;'
      const input = {
        cwd: root,
        tool_name: 'Workflow',
        tool_use_id: 'automatic-workflow-call',
        tool_input: { script, ...(args === undefined ? {} : { args }) },
      }
      const output = hookOutput(runHook(root, 'subagent-context.js', input))
      expect(output.permissionDecision).not.toBe('deny')
      const updated = output.updatedInput as JsonObject
      expect(updated.script).toBe(script)
      const updatedArgs = updated.args as JsonObject
      expect(updatedArgs).toMatchObject(args || {})
      expect(updatedArgs.ccgWork).toMatchObject({ taskId: 'automatic-workflow' })
      expect((updatedArgs.ccgContext as JsonObject).target).toEqual(updatedArgs.ccgWork)
      expect((updatedArgs.ccgContext as JsonObject).prompt).toContain('CCG_WORK:')
      const again = hookOutput(runHook(root, 'subagent-context.js', input))
      expect(((again.updatedInput as JsonObject).args as JsonObject).ccgWork).toEqual(updatedArgs.ccgWork)
      const binding = await fs.readJson(join(root, '.ccg/sessions', `${DEFAULT_SESSION_KEY}.json`))
      expect(binding.workClaims).toHaveLength(1)
    }
  )

  it('rejects an unknown Workflow resume without creating foreground work', async () => {
    const root = await createProject()
    startTask(root, 'unknown-workflow-resume')
    const before = resolve(root)
    const output = hookOutput(
      runHook(root, 'subagent-context.js', {
        cwd: root,
        tool_name: 'Workflow',
        tool_use_id: 'unknown-workflow-call',
        tool_input: {
          script: 'export const meta = { name: "fixture", description: "fixture" };',
          resumeFromRunId: 'wf_unknown',
          args: { application: 'preserved' },
        },
      })
    )
    expect(output.permissionDecision).toBe('deny')
    expect(output.permissionDecisionReason).toContain('WORK_TARGET_REQUIRED')
    expect(resolve(root)).toEqual(before)
    expect(await fs.pathExists(join(root, '.ccg/tasks/unknown-workflow-resume/work'))).toBe(false)
  })

  it('waits through progressing state-lock owners without admitting overlapping writers', async () => {
    const root = await createProject()
    startTask(root, 'progressing-state-lock')
    const ready = new Set<number>()
    const script = `
      const fs = require('node:fs');
      const path = require('node:path');
      const [root, hooks, index] = process.argv.slice(1);
      const { withStateLock } = require(path.join(hooks, 'task-state-store.js'));
      const go = path.join(root, 'start-writers');
      const active = path.join(root, 'active-writer');
      process.stdout.write('ready\\n');
      const deadline = Date.now() + 5000;
      while (!fs.existsSync(go)) {
        if (Date.now() >= deadline) throw new Error('Writer barrier did not open');
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
      }
      withStateLock(root, () => {
        fs.writeFileSync(active, index, { flag: 'wx' });
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 120);
        fs.unlinkSync(active);
      });
      process.stdout.write('done\\n');
    `
    const results = await Promise.all(
      Array.from(
        { length: 6 },
        (_, index) =>
          new Promise<{ code: number | null; stdout: string; stderr: string }>((resolveChild, reject) => {
            const child = spawn(process.execPath, ['-e', script, root, hooksDir, String(index)], { cwd: root })
            let stdout = ''
            let stderr = ''
            child.stdout.on('data', (chunk) => {
              stdout += String(chunk)
              if (stdout.includes('ready\n')) {
                ready.add(index)
                if (ready.size === 6) {
                  fs.writeFileSync(join(root, 'start-writers'), 'start')
                }
              }
            })
            child.stderr.on('data', (chunk) => {
              stderr += String(chunk)
            })
            child.once('error', reject)
            child.once('close', (code) => resolveChild({ code, stdout, stderr }))
          })
      )
    )
    for (const result of results) {
      expect(result.code, result.stderr).toBe(0)
      expect(result.stdout).toContain('done\n')
    }
    expect(await fs.pathExists(join(root, 'active-writer'))).toBe(false)
    expect(await fs.pathExists(join(root, '.ccg/state.lock'))).toBe(false)
  })

  it.each(['agentId', 'observedAgentId'])('rejects duplicate active receipt ownership through %s', async (field) => {
    const root = await createProject()
    startTask(root, 'receipt-ownership')
    let first = register(root, 'first-owner', { agentId: 'shared-worker' })
    const second = register(root, 'second-owner')
    const request = {
      target: { taskId: second.taskId, workId: second.id, runId: second.currentRunId },
      expected: { stateId: second.stateId },
      reference: 'host:second-owner',
      event: 'PostToolUse',
      [field]: 'shared-worker',
      runStatus: 'running',
    }
    expectFailure(runController(root, 'work-receipt', request), 'WORK_AGENT_BUSY')
    expect(await readWork(root, second.taskId, second.id)).toEqual(second)
    first = stopped(root, first)
    expect(first.runs.at(-1)?.stopConfirmation).toBeTruthy()
    expectSuccess(runController(root, 'work-receipt', request))
    const selected = expectSuccess(runController(root, 'snapshot', undefined, ['--agent-id', 'shared-worker']))
    expect((selected.task as JsonObject).id).toBe('receipt-ownership')
    expect((selected.resolution as JsonObject).target).toMatchObject({ workId: second.id })
  })

  it('resolves the current execution across an older session claim', async () => {
    const root = await createProject()
    const oldId = 'previous-worker-session'
    const oldSession = deriveSessionKey('claude', oldId)
    startTask(root, 'previous-assignment', 'activate', {}, oldSession)
    completed(root, register(root, 'previous-worker', { agentId: 'reused-worker' }, oldSession), oldSession)
    startTask(root, 'current-assignment')
    const current = register(root, 'current-worker', { agentId: 'reused-worker' })
    const output = hookOutput(
      runHook(root, 'subagent-context.js', {
        cwd: root,
        session_id: oldId,
        agent_id: 'reused-worker',
        tool_name: 'Edit',
        tool_input: { file_path: join(root, 'source.ts'), old_string: 'before', new_string: 'after' },
      })
    )
    expect(output.permissionDecision).not.toBe('deny')
    expect(output.additionalContext).toContain('Complete current-assignment')
    expect(output.additionalContext).toContain(current.currentRunId)
    expect(resolve(root, oldSession).activeTaskId).toBe('previous-assignment')
  })

  it.each([null, 'validation_required'])('retains the current gate when checkpoint omits it: %s', async (gate) => {
    const root = await createProject()
    startTask(root, 'optional-checkpoint-gate', 'activate', { gate })
    const updated = expectSuccess(
      runController(root, 'checkpoint', {
        expected: currentExpected(root, true),
        currentPhase: 'validation',
        nextAction: 'Continue verification',
      })
    )
    expect((updated.task as JsonObject).gate).toBe(gate)
    const cleared = expectSuccess(
      runController(root, 'checkpoint', {
        expected: currentExpected(root, true),
        currentPhase: 'validation',
        nextAction: 'Continue verification',
        gate: null,
      })
    )
    expect((cleared.task as JsonObject).gate).toBeNull()
  })

  it('retains a work gate independently of the root gate', async () => {
    const root = await createProject()
    startTask(root, 'independent-gates', 'activate', { gate: 'root_validation' })
    let work = register(root, 'gated-worker')
    work = expectSuccess(
      runController(
        root,
        'checkpoint',
        requestFor(work, {
          currentPhase: 'validation',
          nextAction: 'Review this work',
          gate: 'work_validation',
        })
      )
    ).work as Work
    const updated = expectSuccess(
      runController(
        root,
        'checkpoint',
        requestFor(work, {
          currentPhase: 'validation',
          nextAction: 'Review the remaining result',
        })
      )
    )
    expect((updated.work as JsonObject).gate).toBe('work_validation')
    expect((updated.task as JsonObject).gate).toBe('root_validation')
  })

  it('returns capabilities and orphan diagnostics without changing the orphan directory', async () => {
    const root = await createProject()
    startTask(root, 'capability-source')
    const orphan = join(root, '.ccg/tasks/unregistered-notes/notes.md')
    await fs.outputFile(orphan, 'Preserve this historical material\n')
    const listed = expectSuccess(runController(root, 'list'))
    expect(listed.capabilities).toContain('task-contract-v1')
    expect(listed.orphans).toEqual(['unregistered-notes'])
    expect(listed.diagnostics).toContain('ORPHAN_TASK_DIR')
    expect(await fs.readFile(orphan, 'utf8')).toBe('Preserve this historical material\n')
  })

  it('uses a guarded snapshot after repeated conflicts and reads references outside the lock', async () => {
    const root = await createProject()
    startTask(root, 'snapshot-retry')
    linkSpec(root, { path: 'docs/integration.md', section: 'Shared rules', purpose: 'Snapshot consistency' })
    await fs.outputFile(join(root, '.context/prefs/workflow.md'), '# Rules\n\nPreserve the project constraints.\n')
    const initialRevision = currentExpected(root, true).taskRevision as number
    const script = `
      const fs = require('node:fs');
      const path = require('node:path');
      const [root, hooks, sessionKey] = process.argv.slice(1);
      const childProcess = require('node:child_process');
      const exec = childProcess.execFileSync;
      let lockedGitCalls = 0;
      childProcess.execFileSync = (file, ...args) => {
        if (path.parse(file).name === 'git' && fs.existsSync(path.join(root, '.ccg/state.lock'))) lockedGitCalls += 1;
        return exec(file, ...args);
      };
      const taskFile = path.join(root, '.ccg/tasks/snapshot-retry/task.json');
      const requirements = path.join(root, '.ccg/tasks/snapshot-retry/requirements.md');
      const references = [path.join(root, 'docs/integration.md'), path.join(root, '.context/prefs/workflow.md')];
      const open = fs.openSync;
      let changes = 0;
      let guardedReads = 0;
      let referenceReads = 0;
      let lockedReferences = 0;
      fs.openSync = (file, ...args) => {
        const locked = fs.existsSync(path.join(root, '.ccg/state.lock'));
        if (references.includes(file)) {
          referenceReads += 1;
          if (locked) lockedReferences += 1;
        }
        if (file === requirements) {
          if (locked) guardedReads += 1;
          else if (changes < 2) {
            const task = JSON.parse(fs.readFileSync(taskFile, 'utf8'));
            task.revision += 1;
            fs.writeFileSync(taskFile, JSON.stringify(task));
            changes += 1;
          }
        }
        return open(file, ...args);
      };
      const snapshot = require(path.join(hooks, 'task-utils.js')).buildTaskSnapshot(root, {
        mode: 'authority', role: 'all', sessionKey,
      });
      process.stdout.write(JSON.stringify({ changes, guardedReads, referenceReads, lockedReferences, lockedGitCalls, snapshot }));
    `
    const result = spawnSync(process.execPath, ['-e', script, root, hooksDir, DEFAULT_SESSION_KEY], {
      encoding: 'utf8',
    })
    expect(result.status, result.stderr).toBe(0)
    const checked = JSON.parse(result.stdout)
    expect(checked.changes).toBe(2)
    expect(checked.guardedReads).toBeGreaterThan(0)
    expect(checked.referenceReads).toBeGreaterThan(0)
    expect(checked.lockedReferences).toBe(0)
    expect(checked.lockedGitCalls).toBe(0)
    expect(checked.snapshot).toMatchObject({ kind: 'ok', task: { revision: initialRevision + 2 } })
    expect(checked.snapshot.specs).toContainEqual(
      expect.objectContaining({ ref: expect.objectContaining({ section: 'Shared rules' }) })
    )
    expect(await fs.pathExists(join(root, '.ccg/state.lock'))).toBe(false)
  })

  it('takes a consistent snapshot even when another guard repeatedly appears between reads', async () => {
    const root = await createProject()
    startTask(root, 'guarded-work-snapshot')
    const work = register(root, 'current-work')
    const script = `
      const fs = require('node:fs');
      const path = require('node:path');
      const [root, hooks, sessionKey, encodedTarget] = process.argv.slice(1);
      const guard = path.join(root, '.ccg/state.guard');
      const exists = fs.existsSync;
      fs.existsSync = (file) => file === guard || exists(file);
      const snapshot = require(path.join(hooks, 'task-utils.js')).buildTaskSnapshot(root, {
        mode: 'agent', role: 'all', sessionKey, target: JSON.parse(encodedTarget),
      });
      process.stdout.write(JSON.stringify(snapshot));
    `
    const target = requestFor(work).target
    const read = spawnSync(
      process.execPath,
      ['-e', script, root, hooksDir, DEFAULT_SESSION_KEY, JSON.stringify(target)],
      {
        encoding: 'utf8',
      }
    )
    expect(read.status, read.stderr).toBe(0)
    expect(JSON.parse(read.stdout)).toMatchObject({ kind: 'ok', resolution: { target }, workIndex: [target] })
    expect(await fs.pathExists(join(root, '.ccg/state.guard'))).toBe(false)
  })

  it.each(['start', 'register-work', 'checkpoint', 'context-refs', 'changed-source', 'changed-task'])(
    'reads rule content outside the state lock and rechecks the selected inputs: %s',
    async (scenario) => {
      const root = await createProject()
      const task = taskInput('source-check', {
        contract: {
          version: 1,
          objective: 'Check the task inputs',
          acceptance: [{ id: 'rules', target: 'project', expectation: 'Use the current rules' }],
        },
      })
      const projectOnly = scenario === 'context-refs'
      if (scenario !== 'start') {
        startTask(root, 'source-check', 'activate', projectOnly ? {} : task)
      }
      await fs.outputFile(join(root, '.context/prefs/workflow.md'), '# Original rules\n')
      const expected = currentExpected(root, scenario !== 'start')
      const operation = scenario.startsWith('changed-') || projectOnly ? 'checkpoint' : scenario
      const request = {
        expected,
        ...(projectOnly ? { contextRefs: [] } : {}),
        ...(operation === 'start'
          ? { task, mode: 'activate', requirements: '# Requested result\n' }
          : operation === 'register-work'
            ? { workId: 'consumer', responsibility: 'Read sources', callId: 'manual', intentRef: 'dispatch:manual' }
            : { currentPhase: 'review', nextAction: 'Validate the rules' }),
      }
      const script = `
        const fs = require('node:fs');
        const path = require('node:path');
        const child = require('node:child_process');
        const [root, hooks, sessionKey, operation, encoded, scenario] = process.argv.slice(1);
        const input = JSON.parse(encoded);
        const rules = path.join(root, '.context/prefs/workflow.md');
        const guard = path.join(root, '.ccg/state.guard');
        const git = child.execFileSync;
        const open = fs.openSync;
        const rename = fs.renameSync;
        let reads = 0, locked = false, status = false, changed = false;
        child.execFileSync = (file, args, ...rest) => {
          if (path.parse(file).name === 'git' && args[0] === 'status') status = true;
          return git(file, args, ...rest);
        };
        fs.openSync = (file, ...args) => {
          if (file === rules) {
            reads++;
            locked ||= fs.existsSync(guard);
          }
          return open(file, ...args);
        };
        const { execute } = require(path.join(hooks, 'task-state.js'));
        const options = { root, 'session-key': sessionKey };
        fs.renameSync = (from, to) => {
          if (to === guard && reads && !changed) {
            changed = true;
            if (scenario === 'changed-source') fs.writeFileSync(rules, '# Changed');
            if (scenario === 'changed-task') execute('checkpoint', options, { ...input, nextAction: 'Other writer' });
          }
          return rename(from, to);
        };
        let result;
        try {
          result = execute(operation, options, input).task.id;
        } catch (error) {
          result = error.code;
        }
        process.stdout.write(JSON.stringify({ reads, locked, status, result }));
      `
      const child = spawnSync(
        process.execPath,
        ['-e', script, root, hooksDir, DEFAULT_SESSION_KEY, operation, JSON.stringify(request), scenario],
        { encoding: 'utf8' }
      )
      expect(child.status, child.stderr).toBe(0)
      expect(JSON.parse(child.stdout)).toEqual({
        reads: scenario === 'changed-task' ? 2 : 1,
        locked: false,
        status: false,
        result:
          scenario === 'changed-task'
            ? 'TASK_REVISION_CONFLICT'
            : scenario === 'changed-source'
              ? 'PROJECT_CONTEXT_CHANGED'
              : 'source-check',
      })
      if (scenario.startsWith('changed-')) {
        expect((resolve(root).task as JsonObject).nextAction).toBe(
          scenario === 'changed-task' ? 'Other writer' : task.nextAction
        )
      }
    }
  )

  it.each(['unchanged', 'changed', 'appeared', 'untracked-spec', 'tracked-registry'])(
    'reads automatic dispatch sources outside the lock and checks them before saving: %s',
    async (change) => {
      const root = await createProject()
      const taskId = 'source-checked-dispatch'
      startTask(root, taskId)
      linkSpec(root, { path: 'docs/integration.md', section: 'Shared rules', purpose: 'Dispatch source' })
      if (change === 'tracked-registry') {
        const externalRoot = await createProject()
        const rules = join(externalRoot, 'docs/integration.md')
        await fs.outputJson(join(root, '.context/current/project.json'), {
          schemaVersion: 1,
          sources: [{ id: 'external-rules', kind: 'rule', path: rules, purpose: 'Fixture rules', external: true }],
        })
      }
      const script = `
        const fs = require('node:fs');
        const path = require('node:path');
        const { execFileSync } = require('node:child_process');
        const [root, hooks, change] = process.argv.slice(1);
        const spec = path.join(root, 'docs/integration.md');
        const guard = path.join(root, '.ccg/state.guard');
        const lock = path.join(root, '.ccg/state.lock');
        const open = fs.openSync;
        const rename = fs.renameSync;
        let seen = 0;
        let underLock = false;
        fs.openSync = (file, ...args) => {
          if (file === spec) {
            seen += 1;
            underLock ||= fs.existsSync(lock);
          }
          return open(file, ...args);
        };
        fs.renameSync = (from, to) => {
          if (to === guard && seen && change === 'changed') {
            fs.writeFileSync(spec, '## Shared rules\\n\\nThe registered source changed.\\n');
          } else if (to === guard && seen && change === 'appeared') {
            const prefs = path.join(root, '.context/prefs');
            fs.mkdirSync(prefs, { recursive: true });
            fs.writeFileSync(path.join(prefs, 'workflow.md'), '# New project rules\\n');
          } else if (to === guard && seen && change === 'untracked-spec') {
            execFileSync('git', ['update-index', '--force-remove', '--', 'docs/integration.md'], { cwd: root });
          } else if (to === guard && seen && change === 'tracked-registry') {
            execFileSync('git', ['add', '-f', '--', '.context/current/project.json'], { cwd: root });
          }
          return rename(from, to);
        };
        const { prepareHostDispatch } = require(path.join(hooks, 'task-state-work.js'));
        const { deriveSessionKey } = require(path.join(hooks, 'task-utils.js'));
        let result;
        try {
          result = prepareHostDispatch(root, deriveSessionKey('claude', 'claude-test-session'), {
            tool_name: 'Agent', tool_use_id: 'checked-source-call', tool_input: { prompt: 'Read the linked rules' },
          });
        } catch (error) {
          result = { code: error.code, message: error.message };
        }
        process.stdout.write(JSON.stringify({ seen, underLock, result }));
      `
      const dispatched = spawnSync(process.execPath, ['-e', script, root, hooksDir, change], { encoding: 'utf8' })
      expect(dispatched.status, dispatched.stderr).toBe(0)
      const { seen, underLock, result } = JSON.parse(dispatched.stdout)
      expect(seen).toBeGreaterThan(0)
      expect(underLock).toBe(false)
      expect(await fs.pathExists(join(root, '.ccg/state.lock'))).toBe(false)
      if (change === 'unchanged') {
        expect(result).toMatchObject({ target: { taskId }, work: { taskId } })
        expect(snapshot(root, result.work).inputBasis).toBe(result.work.inputBasis)
        expectSuccess(
          runHook(root, 'workflow-state.js', {
            hook_event_name: 'PostToolUse',
            cwd: root,
            tool_name: 'Agent',
            tool_use_id: 'checked-source-call',
            tool_response: { agentId: 'checked-source-agent', background: true },
          })
        )
        const recorded = await readWork(root, taskId, result.target.workId)
        expect(recorded.runs.at(-1)).toMatchObject({ id: result.target.runId, agentId: 'checked-source-agent' })
      } else {
        expect(result).toMatchObject({ code: 'PROJECT_CONTEXT_CHANGED' })
        expect(await fs.pathExists(join(root, `.ccg/tasks/${taskId}/work`))).toBe(false)
      }
    }
  )

  it('checks for task selection again after reading taskless project rules', async () => {
    const root = await createProject()
    await fs.outputFile(join(root, '.context/prefs/workflow.md'), '# Select an available task\n')
    const script = `
      const fs = require('node:fs');
      const path = require('node:path');
      const [root, hooks, otherSession, taskInput] = process.argv.slice(1);
      const { operationStart } = require(path.join(hooks, 'task-state-lifecycle.js'));
      const rules = path.join(root, '.context/prefs/workflow.md');
      const open = fs.openSync;
      let started = false;
      fs.openSync = (file, ...args) => {
        if (file === rules && !started) {
          started = true;
          operationStart(root, otherSession, {
            expected: { stateId: null, stateRevision: 0, bindingRevision: 0, activeTaskId: null },
            mode: 'activate', task: JSON.parse(taskInput), requirements: '# Task in another session\\n',
          });
        }
        return open(file, ...args);
      };
      require(path.join(hooks, 'subagent-context.js'));
    `
    const otherSession = deriveSessionKey('claude', 'separate-session')
    const result = spawnSync(
      process.execPath,
      ['-e', script, root, hooksDir, otherSession, JSON.stringify(taskInput('other-task'))],
      {
        encoding: 'utf8',
        input: JSON.stringify({
          cwd: root,
          session_id: DEFAULT_SESSION_ID,
          tool_name: 'Agent',
          tool_use_id: 'taskless-source-check',
          tool_input: { prompt: 'Read the project' },
        }),
      }
    )
    expect(result.status, result.stderr).toBe(0)
    const output = JSON.parse(result.stdout).hookSpecificOutput
    expect(output.permissionDecisionReason).toContain('SELECTION_REQUIRED')
    expect(output.updatedInput).toBeUndefined()
    expect(resolve(root, otherSession).activeTaskId).toBe('other-task')
  })

  it.each([false, true])(
    'rechecks one atomic JSON replacement and rejects continued changes: %s',
    async (continued) => {
      const root = await createProject()
      const file = join(root, 'source.json')
      await fs.writeJson(file, { revision: 0 })
      const script = `
      const fs = require('node:fs');
      const path = require('node:path');
      const [file, hooks, continued] = process.argv.slice(1);
      const read = fs.readSync;
      let changed = 0;
      fs.readSync = (...args) => {
        const count = read(...args);
        if (changed === 0 || continued === 'true') {
          changed += 1;
          fs.writeFileSync(file + '.next', JSON.stringify({ revision: changed }));
          fs.renameSync(file + '.next', file);
        }
        return count;
      };
      const result = require(path.join(hooks, 'task-utils.js')).readJsonDetailed(file, 4096);
      process.stdout.write(JSON.stringify({ result, changed }));
    `
      const result = spawnSync(process.execPath, ['-e', script, file, hooksDir, String(continued)], {
        encoding: 'utf8',
      })
      expect(result.status, result.stderr).toBe(0)
      const checked = JSON.parse(result.stdout)
      expect(checked.changed).toBe(continued ? 2 : 1)
      expect(checked.result).toMatchObject(
        continued ? { ok: false, code: 'READ_FAILED' } : { ok: true, data: { revision: 1 } }
      )
    }
  )
})

describe('independent state review regressions', () => {
  it('registers independent host dispatches after claim-only binding changes while retaining CLI CAS', async () => {
    const root = await createProject()
    const hostTask = startTask(root, 'parallel-host-source').task
    const expected = currentExpected(root, true)
    const request = {
      expected,
      workId: 'parallel-second',
      responsibility: 'Inspect an independent source area',
      callId: 'call-parallel-second',
      intentRef: 'dispatch:parallel-second',
    }
    register(root, 'parallel-first')
    expectFailure(runController(root, 'register-work', request), 'BINDING_REVISION_CONFLICT')
    const { operationRegisterWork } = createRequire(import.meta.url)(join(hooksDir, 'task-state-work.js'))
    const registered = operationRegisterWork(root, DEFAULT_SESSION_KEY, request, hostTask)
    expect(registered.work).toMatchObject({ id: 'parallel-second', taskId: 'parallel-host-source' })
    const repeated = operationRegisterWork(root, DEFAULT_SESSION_KEY, request, hostTask)
    expect(repeated.changed).toBe(false)
    const binding = await fs.readJson(join(root, '.ccg', 'sessions', `${DEFAULT_SESSION_KEY}.json`))
    expect(binding.workClaims).toHaveLength(2)
    expect(binding.activeTaskId).toBe('parallel-host-source')
  })

  it('keeps a host dispatch valid when an independent session starts another task', async () => {
    const root = await createProject()
    const hostTask = startTask(root, 'independent-host-source').task
    const request = {
      expected: currentExpected(root, true),
      workId: 'independent-host-work',
      responsibility: 'Inspect the unchanged source task',
      callId: 'call-independent-host-work',
      intentRef: 'dispatch:independent-host-work',
    }
    const otherSession = deriveSessionKey('claude', 'independent-session')
    startTask(root, 'independent-other-task', 'activate', {}, otherSession)
    expectFailure(runController(root, 'register-work', request), 'STATE_REVISION_CONFLICT')
    const { operationRegisterWork } = createRequire(import.meta.url)(join(hooksDir, 'task-state-work.js'))
    const registered = operationRegisterWork(root, DEFAULT_SESSION_KEY, request, hostTask)
    expect(registered.work.taskId).toBe('independent-host-source')
    expect(resolve(root).activeTaskId).toBe('independent-host-source')
    expect(resolve(root, otherSession).activeTaskId).toBe('independent-other-task')
  })

  it.each(['contract', 'focus'])('rejects a host dispatch after the source %s changes', async (change) => {
    const root = await createProject()
    const hostTask = startTask(root, 'host-source-boundary').task
    const request = {
      expected: currentExpected(root, true),
      workId: 'host-stale-source',
      responsibility: 'Inspect the original source',
      callId: 'call-host-stale-source',
      intentRef: 'dispatch:host-stale-source',
    }
    if (change === 'contract') {
      updateRequirements(root, '# Requirements\n\nThe user withdrew the original operation.\n')
    } else {
      startTask(root, 'host-other-focus', 'interrupt')
    }
    const { operationRegisterWork } = createRequire(import.meta.url)(join(hooksDir, 'task-state-work.js'))
    expect(() => operationRegisterWork(root, DEFAULT_SESSION_KEY, request, hostTask)).toThrow()
    expect(await fs.pathExists(join(root, '.ccg/tasks/host-source-boundary/work/host-stale-source.json'))).toBe(false)
    expect(resolve(root).activeTaskId).toBe(change === 'focus' ? 'host-other-focus' : 'host-source-boundary')
  })

  it('binds a fresh replacement agent only after the previous execution has stopped', async () => {
    const root = await createProject()
    startTask(root, 'replacement-source')
    let work = register(root, 'replaceable-worker', { agentId: 'original-worker' })
    const replacement = {
      action: 'resume',
      callId: 'call-replacement',
      intentRef: 'dispatch:replacement',
      agentId: null,
    }
    expectFailure(runController(root, 'update-work', requestFor(work, replacement)), 'WORK_RUN_UNRESOLVED')
    work = update(root, stopped(root, work), replacement)
    expect(work.runs.at(-1)?.agentId).toBeNull()
    work = expectSuccess(
      runController(root, 'work-receipt', {
        target: { taskId: work.taskId, workId: work.id, runId: work.currentRunId },
        expected: { stateId: work.stateId },
        reference: 'host:replacement-launch',
        event: 'PostToolUse',
        agentId: 'replacement-worker',
        runStatus: 'running',
      })
    ).work as Work
    expect(work.runs[0].agentId).toBe('original-worker')
    expect(work.runs.at(-1)?.agentId).toBe('replacement-worker')
    expect(work.runs).toHaveLength(2)
  })

  it('starts concurrent native Agent hooks with complete source context and separate work identities', async () => {
    const root = await createProject()
    startTask(root, 'concurrent-hook-source')
    const results = await Promise.all(
      Array.from(
        { length: 4 },
        (_, index) =>
          new Promise<JsonObject>((resolveResult, reject) => {
            const child = spawn(process.execPath, [join(hooksDir, 'subagent-context.js')], {
              cwd: root,
              env: { ...process.env, CLAUDE_PROJECT_DIR: '', CLAUDE_ENV_FILE: '' },
              stdio: ['pipe', 'pipe', 'pipe'],
            })
            let stdout = ''
            let stderr = ''
            child.stdout.on('data', (data: Buffer) => {
              stdout += data.toString()
            })
            child.stderr.on('data', (data: Buffer) => {
              stderr += data.toString()
            })
            child.once('error', reject)
            child.once('close', (code) => {
              if (code !== 0 || stderr) {
                reject(new Error(`Hook failed: ${code}\n${stderr}\n${stdout}`))
                return
              }
              try {
                resolveResult(JSON.parse(stdout) as JsonObject)
              } catch (error) {
                reject(error)
              }
            })
            child.stdin.end(
              JSON.stringify({
                cwd: root,
                session_id: DEFAULT_SESSION_ID,
                permission_mode: 'bypassPermissions',
                tool_name: 'Agent',
                tool_use_id: `concurrent-native-${index}`,
                tool_input: {
                  description: `Inspect area ${index}`,
                  prompt: `CCG_ROLE: research\nInspect area ${index}`,
                },
              })
            )
          })
      )
    )
    for (const result of results) {
      const output = result.hookSpecificOutput as JsonObject
      expect(output.permissionDecision).not.toBe('deny')
      expect((output.updatedInput as JsonObject).prompt).toContain('Complete concurrent-hook-source')
    }
    const binding = await fs.readJson(join(root, '.ccg', 'sessions', `${DEFAULT_SESSION_KEY}.json`))
    expect(binding.activeTaskId).toBe('concurrent-hook-source')
    expect(binding.workClaims).toHaveLength(4)
    expect(new Set(binding.workClaims.map((entry: JsonObject) => entry.workId)).size).toBe(4)
  })

  it.each([DEFAULT_SESSION_ID, 'nested-native-session'])(
    'keeps nested Agent dispatch on the source task after the foreground changes in %s',
    async (sessionId) => {
      const root = await createProject()
      startTask(root, 'nested-source')
      const parent = register(root, 'nested-parent', { agentId: 'nested-parent-agent' })
      startTask(root, 'nested-foreground', 'replace')
      const output = hookOutput(
        runHook(root, 'subagent-context.js', {
          cwd: root,
          session_id: sessionId,
          agent_id: 'nested-parent-agent',
          tool_name: 'Agent',
          tool_use_id: 'nested-child-call',
          tool_input: { description: 'Own a nested source responsibility', prompt: 'Continue the source task' },
        })
      )
      expect((output.updatedInput as JsonObject).prompt).toContain('Complete nested-source')
      expect((output.updatedInput as JsonObject).prompt).not.toContain('Complete nested-foreground')
      const binding = await fs.readJson(join(root, '.ccg', 'sessions', `${DEFAULT_SESSION_KEY}.json`))
      expect(binding.activeTaskId).toBe('nested-foreground')
      expect(binding.workClaims).toHaveLength(2)
      expect(binding.workClaims.every((ref: { taskId: string }) => ref.taskId === parent.taskId)).toBe(true)
      const childRef = binding.workClaims.find((ref: { workId: string }) => ref.workId !== parent.id)
      const child = await readWork(root, parent.taskId, childRef.workId)
      expect(child.parent).toEqual({ workId: parent.id, runId: parent.currentRunId })
    }
  )

  it('retains the coordinator claim for a delegated child after its handed-off parent finishes', async () => {
    const root = await createProject()
    const sessionId = 'delegated-native-session'
    const receiver = deriveSessionKey('claude', sessionId)
    startTask(root, 'delegated-source')
    let parent = stopped(root, register(root, 'delegated-parent', { agentId: 'delegated-parent-agent' }))
    startTask(root, 'delegated-foreground', 'replace')
    startTask(root, 'receiver-foreground', 'activate', {}, receiver)
    parent = expectSuccess(
      runController(
        root,
        'handoff-work',
        requestFor(parent, {
          ownerSessionKey: receiver,
          reference: 'handoff:delegated-parent',
        })
      )
    ).work as Work
    parent = update(
      root,
      parent,
      {
        action: 'resume',
        callId: 'delegated-parent-resume',
        intentRef: 'dispatch:delegated-parent-resume',
      },
      receiver
    )
    const output = hookOutput(
      runHook(root, 'subagent-context.js', {
        cwd: root,
        session_id: sessionId,
        agent_id: 'delegated-parent-agent',
        tool_name: 'Agent',
        tool_use_id: 'delegated-child-call',
        tool_input: { description: 'Complete the delegated source work', prompt: 'Continue the delegated source' },
      })
    )
    expect((output.updatedInput as JsonObject).prompt).toContain('Complete delegated-source')
    const coordinator = await fs.readJson(join(root, '.ccg', 'sessions', `${DEFAULT_SESSION_KEY}.json`))
    const childRef = coordinator.workClaims.find((ref: { workId: string }) => ref.workId !== parent.id)
    const child = await readWork(root, parent.taskId, childRef.workId)
    expect(child).toMatchObject({ ownerSessionKey: receiver, claimSessionKey: DEFAULT_SESSION_KEY })
    completed(root, parent, receiver)
    const unrelated = deriveSessionKey('claude', 'unrelated-native-session')
    expectFailure(
      runController(
        root,
        'activate',
        {
          expected: { ...currentExpected(root, false, unrelated), taskRevision: 1 },
          taskId: parent.taskId,
        },
        [],
        unrelated
      ),
      'TASK_CLAIMED'
    )
    expect(resolve(root)).toMatchObject({ activeTaskId: 'delegated-foreground' })
    expect(resolve(root, receiver)).toMatchObject({ activeTaskId: 'receiver-foreground' })
  })

  it('rejects invalid transactions before writing a marker and allows a valid retry', async () => {
    const root = await createProject()
    startTask(root, 'invalid-transaction-source')
    const work = register(root, 'invalid-transaction-worker')
    const workPath = join(root, '.ccg', 'tasks', work.taskId, 'work', `${work.id}.json`)
    const before = await fs.readFile(workPath, 'utf8')
    const validWrite = { path: workPath, content: JSON.stringify({ ...work, revision: work.revision + 1 }) }
    const { runTaskTransaction, withStateLock } = createRequire(import.meta.url)(join(hooksDir, 'task-state-store.js'))
    expect(() =>
      withStateLock(root, () =>
        runTaskTransaction(root, 'update-work', work.taskId, [
          validWrite,
          { path: join(root, '.ccg', 'unrelated.json'), content: '{}' },
        ])
      )
    ).toThrow()
    expect(await fs.pathExists(join(root, '.ccg', 'transaction.json'))).toBe(false)
    expect(await fs.readFile(workPath, 'utf8')).toBe(before)
    withStateLock(root, () => runTaskTransaction(root, 'update-work', work.taskId, [validWrite]))
    expect((await readWork(root, work.taskId, work.id)).revision).toBe(work.revision + 1)
    expect(await fs.pathExists(join(root, '.ccg', 'transaction.json'))).toBe(false)
  })

  it('blocks targeted and agent snapshots until an incomplete work transaction is recovered', async () => {
    const root = await createProject()
    startTask(root, 'pending-source')
    const work = register(root, 'pending-worker', { agentId: 'pending-agent' })
    startTask(root, 'pending-foreground', 'replace')
    await fs.writeJson(join(root, '.ccg', 'transaction.json'), {
      schemaVersion: 1,
      transactionId: randomUUID(),
      operation: 'update-work',
      taskId: work.taskId,
      createdAt: new Date().toISOString(),
      writes: [
        {
          path: `.ccg/tasks/${work.taskId}/work/${work.id}.json`,
          content: JSON.stringify({ ...work, revision: work.revision + 1, nextAction: 'Recovered source action' }),
        },
      ],
    })
    const targeted = snapshot(root, work)
    expect(targeted.resolution).toMatchObject({ kind: 'recovery-required', reasonCode: 'INCOMPLETE_TRANSACTION' })
    expect(targeted.documents).toBeUndefined()
    const agent = expectSuccess(
      runController(root, 'snapshot', undefined, ['--mode', 'agent', '--agent-id', 'pending-agent'])
    )
    expect(agent.resolution).toMatchObject({ kind: 'recovery-required', reasonCode: 'INCOMPLETE_TRANSACTION' })
    expectSuccess(runController(root, 'recover', { expected: currentExpected(root) }))
    expect(snapshot(root, work).resolution).toMatchObject({ kind: 'active', activeTaskId: 'pending-foreground' })
  })

  it('takes over seventy work records and recovers the complete transaction without a write-count ceiling', async () => {
    const root = await createProject()
    const receiver = deriveSessionKey('claude', 'bulk-receiver')
    startTask(root, 'bulk-source')
    const base = stopped(root, register(root, 'bulk-worker-0'))
    startTask(root, 'bulk-foreground', 'replace')
    startTask(root, 'receiver-foreground', 'activate', {}, receiver)
    const refs = []
    for (let index = 0; index < 70; index++) {
      const workId = `bulk-worker-${index}`
      const runId = randomUUID()
      const run = {
        ...base.runs[0],
        id: runId,
        callId: `bulk-call-${index}`,
        stopConfirmation: {
          reference: `fixture-exit:${runId}`,
          hostStopped: true,
          writesStopped: true,
          childrenStopped: true,
        },
      }
      await fs.writeJson(join(root, '.ccg', 'tasks', base.taskId, 'work', `${workId}.json`), {
        ...base,
        id: workId,
        currentRunId: runId,
        runs: [run],
      })
      refs.push({ taskId: base.taskId, workId })
    }
    const sourceBindingPath = join(root, '.ccg', 'sessions', `${DEFAULT_SESSION_KEY}.json`)
    const sourceBinding = await fs.readJson(sourceBindingPath)
    await fs.writeJson(sourceBindingPath, { ...sourceBinding, revision: sourceBinding.revision + 1, workClaims: refs })
    const takeover = runController(
      root,
      'takeover',
      {
        expected: { ...currentExpected(root, false, receiver), taskRevision: 1 },
        taskId: base.taskId,
      },
      [],
      receiver
    )
    const markerExists = await fs.pathExists(join(root, '.ccg', 'transaction.json'))
    const recoveryCode = markerExists
      ? runController(root, 'recover', { expected: currentExpected(root, false, receiver) }, [], receiver).output.code
      : null
    expect({ ok: takeover.output.ok, code: takeover.output.code || null, markerExists, recoveryCode }).toEqual({
      ok: true,
      code: null,
      markerExists: false,
      recoveryCode: null,
    })
    const writes = []
    for (const ref of refs) {
      const work = await readWork(root, ref.taskId, ref.workId)
      expect(work.ownerSessionKey).toBe(receiver)
      writes.push({ path: `.ccg/tasks/${ref.taskId}/work/${ref.workId}.json`, content: JSON.stringify(work) })
    }
    for (const key of [DEFAULT_SESSION_KEY, receiver]) {
      writes.push({
        path: `.ccg/sessions/${key}.json`,
        content: JSON.stringify(await fs.readJson(join(root, '.ccg', 'sessions', `${key}.json`))),
      })
    }
    await fs.writeJson(join(root, '.ccg', 'transaction.json'), {
      schemaVersion: 1,
      transactionId: randomUUID(),
      operation: 'takeover',
      taskId: base.taskId,
      sessionKey: receiver,
      createdAt: new Date().toISOString(),
      writes,
    })
    expect(resolve(root, receiver)).toMatchObject({ kind: 'recovery-required', reasonCode: 'INCOMPLETE_TRANSACTION' })
    expectSuccess(runController(root, 'recover', { expected: currentExpected(root, false, receiver) }, [], receiver))
    expect(await fs.pathExists(join(root, '.ccg', 'transaction.json'))).toBe(false)
    expect(resolve(root)).toMatchObject({ kind: 'active', activeTaskId: 'bulk-foreground' })
  })

  it('lets the task coordinator finish handed-off source work without changing either foreground', async () => {
    const root = await createProject()
    const receiver = deriveSessionKey('claude', 'handoff-task-receiver')
    startTask(root, 'handoff-source')
    let work = stopped(root, register(root, 'handoff-source-worker'))
    startTask(root, 'handoff-foreground', 'replace')
    startTask(root, 'handoff-receiver-foreground', 'activate', {}, receiver)
    work = expectSuccess(
      runController(
        root,
        'handoff-work',
        requestFor(work, {
          ownerSessionKey: receiver,
          reference: 'handoff:source-responsibility',
        })
      )
    ).work as Work
    work = update(
      root,
      work,
      { action: 'complete', resultRef: 'result:handoff-source', adoption: 'accepted' },
      receiver
    )
    const sourceBindingPath = join(root, '.ccg', 'sessions', `${DEFAULT_SESSION_KEY}.json`)
    const before = await fs.readFile(sourceBindingPath, 'utf8')
    const finishRequest = requestFor(work, {
      expected: { stateId: work.stateId, workRevision: work.revision, taskRevision: 1 },
      status: 'completed',
    })
    expectFailure(runController(root, 'finish', finishRequest, [], receiver), 'WORK_TASK_OWNER_CONFLICT')
    expectSuccess(runController(root, 'finish', finishRequest))
    expect(await fs.readFile(sourceBindingPath, 'utf8')).toBe(before)
    expect(resolve(root)).toMatchObject({ kind: 'active', activeTaskId: 'handoff-foreground' })
    expect(resolve(root, receiver)).toMatchObject({ kind: 'active', activeTaskId: 'handoff-receiver-foreground' })
  })
})

describe('background work and foreground task isolation', () => {
  it.each(['replace', 'interrupt'])(
    'retains the source claim across %s and finishes it without changing the foreground',
    async (mode) => {
      const root = await createProject()
      startTask(root, 'source-task')
      let work = register(root, 'source-worker', { sharedWritePaths: ['src/source'], agentId: 'agent-source' })
      const originalInput = work.inputBasis
      startTask(root, 'foreground-task', mode)
      startTask(root, 'unrelated-task', 'inactive')
      const bindingPath = join(root, '.ccg', 'sessions', `${DEFAULT_SESSION_KEY}.json`)
      const beforeBinding = await fs.readFile(bindingPath, 'utf8')
      const other = deriveSessionKey('claude', 'another-owner')
      expectFailure(
        runController(
          root,
          'activate',
          {
            expected: { ...currentExpected(root, false, other), taskRevision: 1 },
            taskId: 'source-task',
          },
          [],
          other
        ),
        'TASK_CLAIMED'
      )
      const checkpoint = expectSuccess(
        runController(
          root,
          'checkpoint',
          requestFor(work, {
            currentPhase: 'validation',
            nextAction: 'Validate source',
            gate: null,
            progress: '# Work progress\n\nSource checked\n',
          })
        )
      )
      work = checkpoint.work as Work
      expect(work.inputBasis).toBe(originalInput)
      expect(await fs.readFile(bindingPath, 'utf8')).toBe(beforeBinding)
      expectFailure(
        runController(
          root,
          'checkpoint',
          requestFor(
            { ...work, revision: work.revision - 1 },
            {
              currentPhase: 'validation',
              nextAction: 'Outdated',
              gate: null,
            }
          )
        ),
        'WORK_REVISION_CONFLICT'
      )
      expectFailure(
        runController(root, 'update-work', requestFor(work, { actorAgentId: 'other-agent' })),
        'WORK_OWNER_CONFLICT'
      )
      expectFailure(
        runController(
          root,
          'finish',
          requestFor(work, {
            expected: { stateId: work.stateId, workRevision: work.revision, taskRevision: 1 },
            status: 'completed',
          })
        ),
        'WORK_STILL_ACTIVE'
      )
      work = completed(root, work)
      const finished = expectSuccess(
        runController(
          root,
          'finish',
          requestFor(work, {
            expected: { stateId: work.stateId, workRevision: work.revision, taskRevision: 1 },
            status: 'completed',
          })
        )
      )
      expect(finished).toMatchObject({
        binding: { activeTaskId: 'foreground-task' },
        task: { id: 'source-task', status: 'completed' },
      })
      expect(await fs.readFile(bindingPath, 'utf8')).toBe(beforeBinding)
      expect(resolve(root)).toMatchObject({ kind: 'active', activeTaskId: 'foreground-task' })
      expect((finishActive(root).binding as JsonObject).activeTaskId).toBeNull()
    }
  )

  it('updates independent works without task or binding revision contention and protects shared writes', async () => {
    const root = await createProject()
    startTask(root, 'parallel-task')
    const first = register(root, 'first-worker', { sharedWritePaths: ['src/first'], agentId: 'agent-first' })
    const second = register(root, 'second-worker', { sharedWritePaths: ['src/second'] })
    update(root, first, { nextAction: 'Check first result' })
    update(root, second, { nextAction: 'Check second result' })
    const before = resolve(root)
    expect(before.taskRevision).toBe(1)
    expectFailure(
      runController(root, 'register-work', {
        expected: currentExpected(root, true),
        workId: 'conflicting-worker',
        responsibility: 'Conflicting path',
        callId: 'call-conflict',
        intentRef: 'dispatch:conflict',
        sharedWritePaths: ['src/first/nested'],
      }),
      'WORK_WRITE_CONFLICT'
    )
    expectFailure(
      runController(root, 'register-work', {
        expected: currentExpected(root, true),
        workId: 'same-agent',
        responsibility: 'Agent still busy',
        callId: 'call-busy',
        intentRef: 'dispatch:busy',
        agentId: 'agent-first',
      }),
      'WORK_AGENT_BUSY'
    )
    expectFailure(
      runController(root, 'update-work', requestFor(second, { action: 'resume', callId: 'retry', intentRef: 'retry' })),
      'WORK_REVISION_CONFLICT'
    )
    const freshSecond = await readWork(root, 'parallel-task', 'second-worker')
    expectFailure(
      runController(
        root,
        'update-work',
        requestFor(freshSecond, { action: 'resume', callId: 'retry', intentRef: 'retry' })
      ),
      'WORK_RUN_UNRESOLVED'
    )
  })

  it('keeps same-agent rounds distinct and records late or duplicate receipts against their original run', async () => {
    const root = await createProject()
    startTask(root, 'rounds-task')
    let work = completed(root, register(root, 'round-worker', { agentId: 'reused-agent' }))
    const previousRun = work.currentRunId
    const previousInput = work.inputBasis
    expectFailure(runController(root, 'update-work', requestFor(work, { blockedOn: null })), 'WORK_NOT_OPEN')
    expectFailure(
      runController(
        root,
        'checkpoint',
        requestFor(work, {
          currentPhase: 'late',
          nextAction: 'Stale progress',
          gate: null,
        })
      ),
      'WORK_NOT_OPEN'
    )
    expectFailure(
      runController(
        root,
        'write-artifact',
        requestFor(work, {
          kind: 'analysis',
          content: 'Late artifact',
        })
      ),
      'WORK_NOT_OPEN'
    )
    updateRequirements(root, '# Requirements\n\nUpdated input for the next registered run\n')
    work = update(root, work, { action: 'resume', callId: 'second-call', intentRef: 'dispatch:second' })
    expect(work.inputBasis).not.toBe(previousInput)
    expect(work.runs[0].inputBasis).toBe(previousInput)
    expect(work.runs).toHaveLength(2)
    expect(work.runs[1]).toMatchObject({ generation: 2, agentId: 'reused-agent', status: 'launch-unknown' })
    expect(work.adoption).toBe('pending')
    const secondRun = work.currentRunId
    const oldReceipt = requestFor(work, {
      target: { taskId: work.taskId, workId: work.id, runId: previousRun },
      reference: 'late:first',
      event: 'finished',
      resultRef: 'result:first',
      runStatus: 'completed',
    })
    work = expectSuccess(runController(root, 'work-receipt', oldReceipt)).work as Work
    expect(work.currentRunId).toBe(secondRun)
    expect(work.runs[0].receipts).toContainEqual(expect.objectContaining({ reference: 'late:first', late: true }))
    expect(work.runs[1].status).toBe('launch-unknown')
    expect(work.runs[0].resultInputBasis).toBe(previousInput)
    const revision = work.revision
    expect(expectSuccess(runController(root, 'work-receipt', oldReceipt))).toMatchObject({
      changed: false,
      work: { revision },
    })
    expectFailure(
      runController(
        root,
        'update-work',
        requestFor(work, { target: { taskId: work.taskId, workId: work.id, runId: previousRun } })
      ),
      'WORK_RUN_CONFLICT'
    )
  })
})

describe('work completion and observation reuse', () => {
  it('preserves accepted completion and revision when the same result is submitted again', async () => {
    const root = await createProject()
    startTask(root, 'completion-reuse')
    const work = completed(root, register(root, 'completed-worker'))
    const again = expectSuccess(
      runController(root, 'update-work', requestFor(work, { action: 'complete', resultRef: `result:${work.id}` }))
    )
    expect(again.changed).toBe(false)
    expect(again.work).toEqual(work)
    const adopted = expectSuccess(runController(root, 'update-work', requestFor(work, { adoption: 'accepted' })))
    expect(adopted.changed).toBe(false)
    expect(adopted.work).toEqual(work)
    const changed = update(root, work, { action: 'complete', resultRef: 'result:changed-delivery' })
    expect(changed.revision).toBe(work.revision + 1)
    expect(changed.adoption).toBe('pending')
  })

  it.each(['result', 'input'])('requires adoption when a current-run receipt changes the %s', async (change) => {
    const root = await createProject()
    startTask(root, 'receipt-adoption')
    const work = completed(root, register(root, 'adopted-worker'))
    const resultRef = change === 'result' ? 'result:corrected' : `result:${work.id}`
    const inputBasis = change === 'input' ? 'changed-input-basis' : work.inputBasis
    const request = requestFor(work, { reference: 'corrected-delivery', event: 'result', resultRef, inputBasis })
    const received = expectSuccess(runController(root, 'work-receipt', request)).work as Work
    expect(received).toMatchObject({ adoption: 'pending', resultRef, resultInputBasis: inputBasis })
    expect(
      runController(root, 'finish', { expected: currentExpected(root, true), status: 'completed' }).status
    ).not.toBe(0)
    const repeated = expectSuccess(runController(root, 'work-receipt', request))
    expect(repeated.changed).toBe(false)
    expect(repeated.work).toEqual(received)
  })

  it('does not rewrite the same unconfirmed stop observation in one run', async () => {
    const root = await createProject()
    startTask(root, 'observation-reuse')
    const work = register(root, 'observed-worker', { agentId: 'observed-agent' })
    const input = { cwd: root, hook_event_name: 'SubagentStop', agent_id: 'observed-agent' }
    expect(runHook(root, 'workflow-state.js', input).stdout).toBe('')
    const observed = await readWork(root, work.taskId, work.id)
    expect(runHook(root, 'workflow-state.js', input).stdout).toBe('')
    expect(await readWork(root, work.taskId, work.id)).toEqual(observed)
    expect(observed.runs[0].stopConfirmation).toBeNull()
    expect(observed.runs[0].status).toBe('launch-unknown')
  })
})

describe('native host source association', () => {
  it('tracks repeated native stops and starts on the same unconfirmed run', async () => {
    const root = await createProject()
    startTask(root, 'native-rounds')
    const work = register(root, 'native-worker')
    const transcript = join(root, 'host', `${DEFAULT_SESSION_ID}.jsonl`)
    const agentId = 'round-agent'
    const callId = `call-${work.id}`
    await fs.outputJson(join(transcript.slice(0, -6), 'subagents', `agent-${agentId}.meta.json`), { toolUseId: callId })
    const observe = (hook_event_name: string) =>
      runHook(root, 'workflow-state.js', { cwd: root, transcript_path: transcript, agent_id: agentId, hook_event_name })
    const read = () => readWork(root, work.taskId, work.id)
    expectSuccess(
      runHook(root, 'workflow-state.js', {
        cwd: root,
        hook_event_name: 'PostToolUse',
        tool_name: 'Agent',
        tool_use_id: callId,
        tool_response: { agentId, isAsync: true },
      })
    )
    const events = ['PostToolUse']
    for (const event of ['SubagentStop', 'SubagentStart', 'SubagentStop', 'SubagentStart']) {
      const status = event === 'SubagentStop' ? 'completed' : 'running'
      expectSuccess(observe(event))
      const current = await read()
      expect(current.currentRunId).toBe(work.currentRunId)
      expect(current.runs).toMatchObject([{ generation: 1, agentId, status, endedAt: null, stopConfirmation: null }])
      expect(snapshot(root, current)).toMatchObject({ kind: 'ok', workIndex: [{ execution: status }] })
      const { receipts } = current.runs[0]
      events.push(event)
      expect(receipts.map((entry) => entry.event)).toEqual(events)
      expect(new Set(receipts.map((entry) => entry.reference)).size).toBe(events.length)
      expect(observe(event).stdout).toBe('')
      if (event === 'SubagentStart') {
        const previousStop = receipts.at(-2)
        const replay = requestFor(current, { ...previousStop, agentId, runStatus: 'completed' })
        expect(expectSuccess(runController(root, 'work-receipt', replay)).changed).toBe(false)
      }
      expect(await read()).toEqual(current)
    }
    expectSuccess(observe('SubagentStop'))
    const stopping = update(root, await read(), { action: 'request-stop', reason: 'Stop the current work' })
    expectSuccess(observe('SubagentStart'))
    expect((await read()).runs[0].status).toBe('stop-requested')
    const done = completed(root, await read())
    expectSuccess(observe('SubagentStart'))
    expect((await read()).runs[0].stopConfirmation).toEqual(done.runs[0].stopConfirmation)
    expect((await read()).runs[0].status).toBe('completed')
    const next = update(root, await read(), { action: 'resume', callId: 'next-call', intentRef: 'dispatch:next' })
    expect(next.currentRunId).not.toBe(stopping.currentRunId)
    expectSuccess(observe('SubagentStop'))
    expectSuccess(observe('SubagentStart'))
    expect((await read()).runs[1]).toEqual(next.runs[1])
  })

  it.each(['Agent', 'Workflow'])('records %s stop at the correct execution scope', async (kind) => {
    const root = await createProject()
    startTask(root, 'completion-source')
    const work = register(root, 'completion-worker')
    const transcript = join(root, 'host', `${DEFAULT_SESSION_ID}.jsonl`)
    const agentId = 'completed-child'
    if (kind === 'Agent') {
      await fs.outputJson(join(transcript.slice(0, -6), 'subagents', `agent-${agentId}.meta.json`), {
        toolUseId: `call-${work.id}`,
      })
    } else {
      await fs.outputFile(
        join(transcript.slice(0, -6), 'subagents/workflows/wf_completion/journal.jsonl'),
        `${JSON.stringify({ type: 'started', agentId })}\n`
      )
      runHook(root, 'workflow-state.js', {
        cwd: root,
        transcript_path: transcript,
        hook_event_name: 'PostToolUse',
        tool_name: 'Workflow',
        tool_use_id: `call-${work.id}`,
        tool_response: { runId: 'wf_completion', status: 'async_launched' },
      })
    }
    runHook(root, 'workflow-state.js', {
      cwd: root,
      transcript_path: transcript,
      hook_event_name: 'SubagentStop',
      agent_id: agentId,
      stop_hook_active: false,
    })
    const current = await readWork(root, work.taskId, work.id)
    expect(current.runs.at(-1)).toMatchObject({
      status: kind === 'Agent' ? 'completed' : 'running',
      stopConfirmation: null,
    })
    expect(current.status).toBe('open')
  })

  it.each(['parent-first', 'start-first', 'partial-start'])(
    'associates real Workflow start fields with %s ordering and ignores duplicate starts',
    async (ordering) => {
      const root = await createProject()
      startTask(root, 'journal-source')
      const work = register(root, 'journal-worker')
      const transcript = join(root, 'host', `${DEFAULT_SESSION_ID}.jsonl`)
      const journal = join(transcript.slice(0, -6), 'subagents/workflows/wf_source/journal.jsonl')
      const started = JSON.stringify({ type: 'started', key: 'stable-request', agentId: 'journal-child' })
      await fs.outputFile(journal, ordering === 'partial-start' ? started.slice(0, -2) : `${started}\n`)
      startTask(root, 'journal-foreground', 'replace')
      const input = {
        cwd: root,
        transcript_path: transcript,
        hook_event_name: 'SubagentStart',
        agent_id: 'journal-child',
        agent_type: 'general-purpose',
      }
      if (ordering === 'start-first') {
        expect(runHook(root, 'workflow-state.js', input).stdout).toBe('')
        expect(runHook(root, 'workflow-state.js', input).stdout).toBe('')
        expect(await readWork(root, work.taskId, work.id)).toEqual(work)
      }
      runHook(root, 'workflow-state.js', {
        cwd: root,
        transcript_path: transcript,
        hook_event_name: 'PostToolUse',
        tool_name: 'Workflow',
        tool_use_id: 'call-journal-worker',
        tool_response: { runId: 'wf_source', taskId: 'host-source', status: 'async_launched' },
      })
      if (ordering === 'partial-start') {
        runHook(root, 'workflow-state.js', input)
        expect((await readWork(root, work.taskId, work.id)).runs[0].agentIds).toBeUndefined()
        await fs.appendFile(journal, `${started.slice(-2)}\n`)
      }
      const current = hookOutput(
        runHook(root, 'subagent-context.js', {
          cwd: root,
          transcript_path: transcript,
          agent_id: 'journal-child',
          tool_name: 'Bash',
          tool_input: { command: 'true' },
        })
      )
      expect(current.additionalContext).toContain('Complete journal-source')
      expect(current.additionalContext).not.toContain('Complete journal-foreground')
      runHook(root, 'workflow-state.js', input)
      const associated = await readWork(root, work.taskId, work.id)
      expect(runHook(root, 'workflow-state.js', input).stdout).toBe('')
      expect(await readWork(root, work.taskId, work.id)).toEqual(associated)
      expect(associated.runs[0]).toMatchObject({
        agentIds: ['journal-child'],
        status: 'running',
        stopConfirmation: null,
      })
      expect(resolve(root).activeTaskId).toBe('journal-foreground')
    }
  )

  it('associates parallel native agents by exact parent calls when metadata arrives after Start', async () => {
    const root = await createProject()
    startTask(root, 'metadata-source')
    const works = ['first', 'second'].map((id) => register(root, `metadata-${id}`))
    const transcript = join(root, 'host', `${DEFAULT_SESSION_ID}.jsonl`)
    startTask(root, 'metadata-foreground', 'replace')
    for (const [index, work] of works.entries()) {
      const agentId = `metadata-agent-${index}`
      runHook(root, 'workflow-state.js', {
        cwd: root,
        transcript_path: transcript,
        hook_event_name: 'SubagentStart',
        agent_id: agentId,
      })
      await fs.outputJson(join(transcript.slice(0, -6), 'subagents', `agent-${agentId}.meta.json`), {
        toolUseId: `call-${work.id}`,
      })
      const context = hookOutput(
        runHook(root, 'subagent-context.js', {
          cwd: root,
          transcript_path: transcript,
          agent_id: agentId,
          tool_name: 'Bash',
          tool_input: { command: 'true' },
        })
      )
      expect(context.additionalContext).toContain(`Work: ${work.id}@`)
      expect(context.additionalContext).toContain('Complete metadata-source')
      expect(context.additionalContext).not.toContain('WORK_ASSOCIATION_REQUIRED')
      expect((await readWork(root, work.taskId, work.id)).runs[0]).toMatchObject({
        agentId,
        status: 'running',
        stopConfirmation: null,
      })
    }
    expect(resolve(root).activeTaskId).toBe('metadata-foreground')
  })

  it('associates a new Workflow host run after the work has already completed one generation', async () => {
    const root = await createProject()
    startTask(root, 'fresh-host-source')
    let work = register(root, 'fresh-host-worker')
    const transcript = join(root, 'host', `${DEFAULT_SESSION_ID}.jsonl`)
    runHook(root, 'workflow-state.js', {
      cwd: root,
      transcript_path: transcript,
      hook_event_name: 'PostToolUse',
      tool_name: 'Workflow',
      tool_use_id: 'call-fresh-host-worker',
      tool_response: { runId: 'wf_previous', status: 'async_launched' },
    })
    work = completed(root, await readWork(root, work.taskId, work.id))
    work = update(root, work, { action: 'resume', callId: 'fresh-host-call', intentRef: 'dispatch:fresh-host' })
    await fs.outputFile(
      join(transcript.slice(0, -6), 'subagents/workflows/wf_fresh/journal.jsonl'),
      `${JSON.stringify({ type: 'started', key: 'fresh', agentId: 'fresh-host-child' })}\n`
    )
    runHook(root, 'workflow-state.js', {
      cwd: root,
      transcript_path: transcript,
      hook_event_name: 'PostToolUse',
      tool_name: 'Workflow',
      tool_use_id: 'fresh-host-call',
      tool_response: { runId: 'wf_fresh', status: 'async_launched' },
    })
    const started = hookOutput(
      runHook(root, 'workflow-state.js', {
        cwd: root,
        transcript_path: transcript,
        hook_event_name: 'SubagentStart',
        agent_id: 'fresh-host-child',
      })
    )
    expect(started.additionalContext).toContain('Complete fresh-host-source')
    const associated = await readWork(root, work.taskId, work.id)
    expect(associated.runs[1]).toMatchObject({
      hostRunId: 'wf_fresh',
      agentIds: ['fresh-host-child'],
      status: 'running',
      stopConfirmation: null,
    })
  })

  it.each(['append', 'replace', 'rewrite', 'missing-baseline'])(
    'keeps Workflow resume generations separate after journal %s',
    async (change) => {
      const root = await createProject()
      startTask(root, 'resume-source')
      let work = register(root, 'resume-worker')
      const transcript = join(root, 'host', `${DEFAULT_SESSION_ID}.jsonl`)
      const journal = join(transcript.slice(0, -6), 'subagents/workflows/wf_resume/journal.jsonl')
      const initial = `${JSON.stringify({ type: 'started', key: 'old', agentId: 'prior-child' })}\n`
      await fs.outputFile(journal, initial)
      runHook(root, 'workflow-state.js', {
        cwd: root,
        transcript_path: transcript,
        hook_event_name: 'PostToolUse',
        tool_name: 'Workflow',
        tool_use_id: 'call-resume-worker',
        tool_response: { runId: 'wf_resume', status: 'async_launched' },
      })
      work = completed(root, await readWork(root, work.taskId, work.id))
      work = update(root, work, { action: 'resume', callId: 'resume-intent', intentRef: 'resume:source' })
      if (change === 'missing-baseline') {
        await fs.remove(journal)
      }
      const dispatch = hookOutput(
        runHook(root, 'subagent-context.js', {
          cwd: root,
          transcript_path: transcript,
          tool_name: 'Workflow',
          tool_use_id: 'resume-call',
          tool_input: {
            resumeFromRunId: 'wf_resume',
            script: 'export const meta = {name:"fixture",description:"fixture"};',
            args: { ccgWork: { taskId: work.taskId, workId: work.id, runId: work.currentRunId } },
          },
        })
      )
      expect(dispatch.permissionDecision).toBeUndefined()
      const fresh = `${JSON.stringify({ type: 'started', key: 'new', agentId: 'fresh-child' })}\n`
      if (change === 'replace') {
        await fs.move(journal, `${journal}.previous`)
        await fs.writeFile(journal, initial + fresh)
      } else if (change === 'rewrite') {
        await fs.writeFile(journal, initial.replace('prior-child', 'other-child') + fresh)
      } else if (change === 'missing-baseline') {
        await fs.writeFile(journal, fresh)
      } else {
        await fs.appendFile(journal, fresh)
      }
      runHook(root, 'workflow-state.js', {
        cwd: root,
        transcript_path: transcript,
        hook_event_name: 'SubagentStart',
        agent_id: 'fresh-child',
      })
      const associated = await readWork(root, work.taskId, work.id)
      expect(associated.runs[0].agentIds).toEqual(['prior-child'])
      expect(associated.runs[1].agentIds).toEqual(change === 'append' ? ['fresh-child'] : undefined)
      expect(associated.runs[1].stopConfirmation).toBeNull()
      expect(associated.runs[1].status).toBe('launch-unknown')
    }
  )

  it('rejects redirected native metadata without reading the linked file', async () => {
    const root = await createProject()
    startTask(root, 'metadata-link')
    const work = register(root, 'metadata-worker')
    const transcript = join(root, 'host', `${DEFAULT_SESSION_ID}.jsonl`)
    const directory = join(transcript.slice(0, -6), 'subagents')
    await fs.ensureDir(directory)
    const preserved = join(root, 'preserved-metadata.json')
    await fs.writeJson(preserved, { toolUseId: 'call-metadata-worker' })
    await fs.symlink(preserved, join(directory, 'agent-linked-agent.meta.json'))
    const output = hookOutput(
      runHook(root, 'workflow-state.js', {
        cwd: root,
        transcript_path: transcript,
        hook_event_name: 'SubagentStart',
        agent_id: 'linked-agent',
      })
    )
    expect(output.additionalContext).toContain('HOST_SOURCE_UNAVAILABLE')
    expect(await readWork(root, work.taskId, work.id)).toEqual(work)
    expect(await fs.readJson(preserved)).toEqual({ toolUseId: 'call-metadata-worker' })
  })
})

describe('host dispatch, communication, and stop observations', () => {
  it('skips work scans for ordinary Bash returns while keeping wrapper receipts', async () => {
    const root = await createProject()
    startTask(root, 'command-source')
    const work = register(root, 'command-worker')
    const probe = join(root, 'work-read.cjs')
    const path = join(root, '.ccg/tasks/command-source/work/command-worker.json')
    await fs.writeFile(
      probe,
      `
      const fs = require('node:fs');
      const open = fs.openSync;
      fs.openSync = (file, ...args) => {
        if (file === ${JSON.stringify(path)}) process.stderr.write('work-read');
        return open(file, ...args);
      };`
    )
    const post = (event: string, command: string, call: string) =>
      runHook(
        root,
        'workflow-state.js',
        {
          cwd: root,
          hook_event_name: event,
          tool_name: 'Bash',
          tool_use_id: call,
          tool_input: { command },
          tool_response: { stdout: 'done' },
        },
        { NODE_OPTIONS: `--require="${probe}"` }
      )
    for (const event of ['PostToolUse', 'PostToolUseFailure']) {
      expect(post(event, 'pwd', 'ordinary')).toMatchObject({ status: 0, stdout: '', stderr: '' })
    }
    const wrapper = post(
      'PostToolUse',
      `codeagent-wrapper --backend codex - "${root}" <<'EOF'\nCheck.\nEOF`,
      'call-command-worker'
    )
    expect(wrapper.stderr).toContain('work-read')
    expect((await readWork(root, work.taskId, work.id)).runs[0].receipts).toContainEqual(
      expect.objectContaining({ reference: 'hook:PostToolUse:call-command-worker' })
    )
  })

  it('keeps live execution, waiting and delivery changes visible after authority reuse', async () => {
    const root = await createProject()
    startTask(root, 'live-status')
    const context = (agent_id?: string) =>
      hookOutput(
        runHook(root, 'subagent-context.js', { cwd: root, agent_id, tool_name: 'Bash', tool_input: { command: 'pwd' } })
      ).additionalContext as string
    expect(context()).toContain('Complete live-status')
    const agent = 'status-agent'
    let work = register(root, 'status-worker', { agentId: agent })
    const parent = context()
    expect(parent).toContain(`binding=${resolve(root).bindingRevision}`)
    expect(parent).not.toContain('Complete live-status')
    expect(context(agent)).toContain('Complete live-status')
    work = update(root, work, { consumer: 'new-owner', reportTo: 'new-route' })
    const routed = context(agent)
    expect(routed).toContain('Result consumer: new-owner')
    expect(routed).toContain('Report route: new-route')
    work = update(root, work, { action: 'request-stop', reason: 'Stop & inspect' })
    expect(context(agent)).toContain('Stop &amp; inspect')
    const stoppedContext = context(agent)
    expect(stoppedContext).toContain('<ccg-state>')
    expect(stoppedContext).toContain('Status: waiting')
    expect(stoppedContext).toContain('execution=stop-requested')
    expect(Buffer.byteLength(stoppedContext)).toBeLessThanOrEqual(1024)
    completed(root, work)
    context(agent)
    const done = context(agent)
    expect(done).toContain('Status: completed')
    expect(done).toContain('execution=completed')
    expectSuccess(
      runController(root, 'checkpoint', {
        expected: currentExpected(root, true),
        currentPhase: 'review',
        nextAction: 'Wait for a release',
        execution: { status: 'stop-requested', reason: 'Stop', resumeCondition: 'User resumes' },
      })
    )
    expect(context()).toContain('Stop')
    expect(context()).toContain('Execution request: stop-requested')
  })

  it('only shortens messages after the same recipient has received the current contract', async () => {
    const root = await createProject()
    startTask(root, 'message-source')
    const agent = 'message-agent'
    const work = register(root, 'message-work', { agentId: agent })
    expectSuccess(
      runController(
        root,
        'work-receipt',
        requestFor(work, { reference: 'host:started', event: 'SubagentStart', runStatus: 'running' })
      )
    )
    const message = (text: string) => {
      const result = hookOutput(
        runHook(root, 'subagent-context.js', {
          cwd: root,
          tool_name: 'SendMessage',
          tool_use_id: randomUUID(),
          tool_input: { to: agent, message: text },
        })
      )
      return (result.updatedInput as JsonObject).message as string
    }
    expect(message('First delivery')).toContain('Complete message-source')
    expect(message('No confirmed receipt yet')).toContain('Complete message-source')
    const receipt = hookOutput(
      runHook(root, 'subagent-context.js', {
        cwd: root,
        agent_id: agent,
        tool_name: 'Bash',
        tool_input: { command: 'pwd' },
      })
    )
    expect(receipt.additionalContext).toContain('Complete message-source')
    await fs.writeFile(join(root, '.ccg/tasks/message-source/progress.md'), 'Current progress\n')
    const followup = message('Use the new material')
    expect(followup).not.toContain('Complete message-source')
    expect(followup).toContain(`Work: message-work@2; run=${work.currentRunId}; execution=running`)
    expect(followup).toContain('Current progress')
    expect(followup.endsWith('Use the new material')).toBe(true)
    expect(message('CCG_ROLE: review\nVerify only')).toContain('Complete message-source')
    updateRequirements(root, 'Keep the new requirements.\n')
    expect(message('Check changes')).toContain('Keep the new requirements')
    expect(message('Another message without receipt')).toContain('Keep the new requirements')
  })

  it('persists dispatch intent, preserves launch-unknown on failure, and refreshes the source contract through SendMessage', async () => {
    const root = await createProject()
    startTask(root, 'host-source')
    const before = hookOutput(
      runHook(root, 'subagent-context.js', {
        cwd: root,
        tool_name: 'Agent',
        tool_use_id: 'native-dispatch',
        tool_input: {
          name: 'source-owner',
          description: 'Own source work',
          prompt: 'Complete the assigned source work',
          subagent_type: 'general-purpose',
        },
      })
    )
    expect((before.updatedInput as JsonObject).prompt).toContain('Work: agent-')
    const binding = (await fs.readJson(join(root, '.ccg', 'sessions', `${DEFAULT_SESSION_KEY}.json`))) as JsonObject
    const refs = binding.workClaims as Array<{ taskId: string; workId: string }>
    let work = await readWork(root, 'host-source', refs[0].workId)
    expect(work.runs[0]).toMatchObject({ callId: 'native-dispatch', status: 'launch-unknown' })
    hookOutput(
      runHook(root, 'workflow-state.js', {
        cwd: root,
        hook_event_name: 'PostToolUseFailure',
        tool_name: 'Agent',
        tool_use_id: 'native-dispatch',
        error: 'Receipt missing',
      })
    )
    work = await readWork(root, 'host-source', work.id)
    expect(work.runs[0].status).toBe('launch-unknown')
    hookOutput(
      runHook(root, 'workflow-state.js', {
        cwd: root,
        hook_event_name: 'PostToolUse',
        tool_name: 'Agent',
        tool_use_id: 'native-dispatch',
        tool_response: { agentId: 'native-agent', isAsync: true },
      })
    )
    startTask(root, 'host-foreground', 'replace')
    const message = hookOutput(
      runHook(root, 'subagent-context.js', {
        cwd: root,
        tool_name: 'SendMessage',
        tool_use_id: 'native-message',
        tool_input: { to: 'native-agent', message: 'Check the source result' },
      })
    )
    expect((message.updatedInput as JsonObject).message).toContain('Complete host-source')
    expect((message.updatedInput as JsonObject).message).not.toContain('Complete host-foreground')
    const observed = runHook(root, 'workflow-state.js', {
      cwd: root,
      hook_event_name: 'SubagentStop',
      agent_id: 'native-agent',
      agent_transcript_path: 'host:transcript:native-agent',
    })
    expect(observed.stdout).toBe('')
    work = await readWork(root, 'host-source', work.id)
    expect(work.observations).toEqual([
      expect.objectContaining({
        reference: 'host:transcript:native-agent',
        event: 'SubagentStop',
        agentId: 'native-agent',
        attribution: 'run-unconfirmed',
      }),
    ])
    expect(work.runs[0].status).toBe('running')
    expect(work.runs[0].stopConfirmation).toBeNull()
    expect(work.runs).toHaveLength(1)
    const taskSnapshot = snapshot(root, work)
    expect((taskSnapshot.documents as JsonObject).requirements).toContain('host-source')
    expect(resolve(root)).toMatchObject({ activeTaskId: 'host-foreground' })
    work = completed(root, work)
    const resumed = hookOutput(
      runHook(root, 'subagent-context.js', {
        cwd: root,
        agent_id: 'consulting-agent',
        tool_name: 'SendMessage',
        tool_use_id: 'resume-native',
        tool_input: { to: 'native-agent', message: 'Verify the same responsibility again' },
      })
    )
    expect((resumed.updatedInput as JsonObject).message).toContain('Report route: consulting-agent')
    work = await readWork(root, 'host-source', work.id)
    expect(work.runs).toHaveLength(2)
    expect(work.ownerSessionKey).toBe(DEFAULT_SESSION_KEY)
    expect(work.reportTo).toBe('consulting-agent')
  })

  it.each(['Agent', 'Workflow'])(
    'requires a run identity before dispatching an explicit %s work target',
    async (tool) => {
      const root = await createProject()
      startTask(root, 'versioned-source')
      const work = register(root, 'versioned-worker')
      const target = { taskId: work.taskId, workId: work.id }
      const output = hookOutput(
        runHook(root, 'subagent-context.js', {
          cwd: root,
          tool_name: tool,
          tool_use_id: 'unversioned-work-call',
          tool_input:
            tool === 'Workflow'
              ? {
                  script: 'export const meta = { name: "fixture", description: "fixture" };',
                  args: { ccgWork: target },
                }
              : {
                  description: 'Continue source work',
                  prompt: `CCG_WORK: ${JSON.stringify(target)}\nContinue the source work`,
                },
        })
      )
      expect(output.permissionDecision).toBe('deny')
      expect(output.permissionDecisionReason).toContain('INVALID_REQUEST')
      expect((await readWork(root, work.taskId, work.id)).revision).toBe(work.revision)
    }
  )

  it.each([true, false])('associates Workflow calls with an explicit resume target: %s', async (explicitTarget) => {
    const root = await createProject()
    startTask(root, 'workflow-source')
    let work = register(root, 'workflow-worker', { sharedWritePaths: ['src/workflow'] })
    const toolInput = {
      script: 'export const meta = { name: "fixture", description: "fixture" };',
      name: 'fixture',
      args: { existingValue: ['unchanged'], ccgWork: requestFor(work).target },
    }
    const launched = hookOutput(
      runHook(root, 'subagent-context.js', {
        cwd: root,
        tool_name: 'Workflow',
        tool_use_id: 'workflow-host-call',
        tool_input: toolInput,
      })
    )
    expect(launched.updatedInput).toMatchObject({
      ...toolInput,
      args: {
        ...toolInput.args,
        ccgContext: { schemaVersion: 1, root, target: requestFor(work).target },
      },
    })
    expect(((launched.updatedInput as JsonObject).args as JsonObject).ccgContext).toMatchObject({
      prompt: expect.stringContaining('Complete workflow-source'),
    })
    expect(launched.additionalContext).toContain('Complete workflow-source')
    work = await readWork(root, work.taskId, work.id)
    expect(work.runs[0].hostCallId).toBe('workflow-host-call')
    hookOutput(
      runHook(root, 'workflow-state.js', {
        cwd: root,
        hook_event_name: 'PostToolUse',
        tool_name: 'Workflow',
        tool_use_id: 'workflow-host-call',
        tool_response:
          'Workflow launched in background. Task ID: workflow-task-fixture\nRun ID: wf_fixture_one\nTranscript: host:fixture',
      })
    )
    work = await readWork(root, work.taskId, work.id)
    expect(work.runs[0]).toMatchObject({
      status: 'running',
      hostRunId: 'wf_fixture_one',
      hostTaskId: 'workflow-task-fixture',
      stopConfirmation: null,
    })
    startTask(root, 'workflow-foreground', 'replace')
    const blocked = hookOutput(
      runHook(root, 'subagent-context.js', {
        cwd: root,
        tool_name: 'Workflow',
        tool_use_id: 'workflow-active-resume',
        tool_input: { ...toolInput, resumeFromRunId: 'wf_fixture_one' },
      })
    )
    expect(blocked.permissionDecisionReason).toContain('WORK_RUN_UNRESOLVED')
    work = stopped(root, work)
    const requiresNew = hookOutput(
      runHook(root, 'subagent-context.js', {
        cwd: root,
        tool_name: 'Workflow',
        tool_use_id: 'workflow-unregistered-resume',
        tool_input: { ...toolInput, resumeFromRunId: 'wf_fixture_one' },
      })
    )
    expect(requiresNew.permissionDecisionReason).toContain('WORK_NEW_RUN_REQUIRED')
    work = update(root, work, { action: 'resume', callId: 'workflow-next-intent', intentRef: 'dispatch:workflow-next' })
    const resumed = hookOutput(
      runHook(root, 'subagent-context.js', {
        cwd: root,
        tool_name: 'Workflow',
        tool_use_id: 'workflow-next-host-call',
        tool_input: {
          ...toolInput,
          resumeFromRunId: 'wf_fixture_one',
          args: { existingValue: ['unchanged'], ...(explicitTarget ? { ccgWork: requestFor(work).target } : {}) },
        },
      })
    )
    expect(resumed.updatedInput).toMatchObject({
      ...toolInput,
      resumeFromRunId: 'wf_fixture_one',
      args: {
        existingValue: ['unchanged'],
        ccgWork: requestFor(work).target,
        ccgContext: { schemaVersion: 1, root, target: requestFor(work).target },
      },
    })
    expect(JSON.stringify(((resumed.updatedInput as JsonObject).args as JsonObject).ccgContext)).toContain(
      'Complete workflow-source'
    )
    expect(JSON.stringify(((resumed.updatedInput as JsonObject).args as JsonObject).ccgContext)).not.toContain(
      'Complete workflow-foreground'
    )
    expect(resumed.additionalContext).toContain('Complete workflow-source')
    expect(resumed.additionalContext).not.toContain('Complete workflow-foreground')
    expect(resolve(root)).toMatchObject({ activeTaskId: 'workflow-foreground' })
    const unsupportedArgs = hookOutput(
      runHook(root, 'subagent-context.js', {
        cwd: root,
        tool_name: 'Workflow',
        tool_use_id: 'workflow-nonobject-args',
        tool_input: { script: toolInput.script, args: ['preserved'] },
      })
    )
    expect(unsupportedArgs.permissionDecisionReason).toContain('WORK_TARGET_REQUIRED')
    const wrapper = register(root, 'wrapper-worker')
    const command = [
      `codeagent-wrapper - "${root}" <<'WRAPPER_EOF'`,
      `CCG_WORK: ${JSON.stringify(requestFor(wrapper).target)}`,
      'CCG_ROLE: implement',
      '<TASK>Complete wrapper responsibility</TASK>',
      'WRAPPER_EOF',
    ].join('\n')
    const wrapperInput = hookOutput(
      runHook(root, 'subagent-context.js', {
        cwd: root,
        tool_name: 'Bash',
        tool_use_id: 'wrapper-host-call',
        tool_input: { command },
      })
    )
    expect((wrapperInput.updatedInput as JsonObject).command).toContain('Work: wrapper-worker')
    expect((await readWork(root, wrapper.taskId, wrapper.id)).runs[0].hostCallId).toBe('wrapper-host-call')
  })

  it('records waiting separately, stops new dispatch, and preserves an independent foreground during takeover', async () => {
    const root = await createProject()
    const receiver = deriveSessionKey('claude', 'takeover-receiver')
    startTask(root, 'transfer-source')
    let source = register(root, 'transfer-worker', { sharedWritePaths: ['src/source'], agentId: 'source-agent' })
    expectSuccess(
      runController(root, 'checkpoint', {
        expected: currentExpected(root, true),
        currentPhase: 'waiting',
        nextAction: 'Wait for stop evidence',
        gate: null,
        execution: {
          status: 'stop-requested',
          reason: 'User paused source work',
          resumeCondition: 'Explicitly continue source work',
        },
      })
    )
    const blocked = hookOutput(
      runHook(root, 'subagent-context.js', {
        cwd: root,
        tool_name: 'Agent',
        tool_use_id: 'forbidden-new',
        tool_input: { prompt: 'New work', description: 'new' },
      })
    )
    expect(blocked.permissionDecision).toBe('deny')
    expect(blocked.permissionDecisionReason).toContain('TASK_STOP_REQUESTED')
    startTask(root, 'independent-foreground', 'interrupt')
    register(root, 'independent-worker', { sharedWritePaths: ['src/independent'] })
    expectFailure(
      runController(
        root,
        'takeover',
        {
          expected: { ...currentExpected(root, false, receiver), taskRevision: 2 },
          taskId: 'transfer-source',
        },
        [],
        receiver
      ),
      'WORK_STOP_UNCONFIRMED'
    )
    stopped(root, source)
    const transferred = expectSuccess(
      runController(
        root,
        'takeover',
        {
          expected: { ...currentExpected(root, false, receiver), taskRevision: 2 },
          taskId: 'transfer-source',
        },
        [],
        receiver
      )
    )
    expect(transferred).toMatchObject({ binding: { activeTaskId: 'transfer-source' } })
    expect(resolve(root)).toMatchObject({ kind: 'active', activeTaskId: 'independent-foreground' })
    source = await readWork(root, 'transfer-source', 'transfer-worker')
    expect(source.ownerSessionKey).toBe(receiver)
    expectFailure(
      runController(root, 'update-work', requestFor(source, { nextAction: 'Old owner update' })),
      'WORK_OWNER_CONFLICT'
    )
    update(root, source, { action: 'complete', resultRef: 'result:transferred', adoption: 'accepted' }, receiver)
    expectSuccess(
      runController(
        root,
        'finish',
        {
          expected: currentExpected(root, true, receiver),
          status: 'completed',
        },
        [],
        receiver
      )
    )
    expect(resolve(root)).toMatchObject({ activeTaskId: 'independent-foreground' })
  })

  it('handoffs a stopped responsibility without transferring the coordinator task or admitting stale writes', async () => {
    const root = await createProject()
    const receiver = deriveSessionKey('claude', 'work-receiver')
    startTask(root, 'coordinator-task')
    let work = stopped(root, register(root, 'delegated-worker', { agentId: 'delegated-agent' }))
    const transferred = expectSuccess(
      runController(
        root,
        'handoff-work',
        requestFor(work, { ownerSessionKey: receiver, reference: 'handoff:approved' })
      )
    )
    work = transferred.work as Work
    expect(resolve(root)).toMatchObject({ kind: 'active', activeTaskId: 'coordinator-task' })
    expectFailure(
      runController(root, 'update-work', requestFor(work, { nextAction: 'Old owner writes' })),
      'WORK_OWNER_CONFLICT'
    )
    update(root, work, { action: 'complete', resultRef: 'result:delegated', adoption: 'accepted' }, receiver)
    expect((finishActive(root).task as JsonObject).status).toBe('completed')
  })
})

describe('recoverable materials and usage boundaries', () => {
  it('keeps work artifacts isolated from other workers and the task-level sources', async () => {
    const root = await createProject()
    startTask(root, 'artifact-ownership')
    let first = register(root, 'artifact-first')
    let second = register(root, 'artifact-second')
    for (const kind of ['analysis', 'plan', 'review', 'research']) {
      const common = { kind, ...(kind === 'research' ? { name: 'shared-name.md' } : {}) }
      const firstResult = expectSuccess(
        runController(
          root,
          'write-artifact',
          requestFor(first, {
            ...common,
            content: `First ${kind}`,
            summary: `First ${kind}`,
          })
        )
      )
      first = firstResult.work as Work
      const secondResult = expectSuccess(
        runController(
          root,
          'write-artifact',
          requestFor(second, {
            ...common,
            content: `Second ${kind}`,
            summary: `Second ${kind}`,
          })
        )
      )
      second = secondResult.work as Work
      expect(firstResult.path).not.toBe(secondResult.path)
      expect(firstResult.path).toContain('/work/artifact-first/')
      expect(secondResult.path).toContain('/work/artifact-second/')
      expect(await fs.readFile(join(root, String(firstResult.path)), 'utf8')).toBe(`First ${kind}\n`)
      expect(await fs.readFile(join(root, String(secondResult.path)), 'utf8')).toBe(`Second ${kind}\n`)
    }
    expect(await fs.pathExists(join(root, '.ccg', 'tasks', first.taskId, 'analysis.md'))).toBe(false)
    expectSuccess(
      runController(root, 'write-artifact', {
        expected: currentExpected(root, true),
        kind: 'analysis',
        content: 'Task-level analysis',
      })
    )
    expect(await fs.readFile(join(root, '.ccg', 'tasks', first.taskId, 'analysis.md'), 'utf8')).toBe(
      'Task-level analysis\n'
    )
    expect(JSON.stringify(snapshot(root, first).artifactIndex)).not.toContain('/work/artifact-second/')
  })

  it('restores indexed long artifacts and keeps result applicability independent from progress revisions', async () => {
    const root = await createProject()
    startTask(root, 'indexed-task')
    let work = register(root, 'indexed-worker')
    const result = expectSuccess(
      runController(
        root,
        'write-artifact',
        requestFor(work, {
          kind: 'research',
          name: 'complete-analysis.md',
          summary: 'Detailed investigation and evidence',
          content: `# Analysis\n\n${'Evidence '.repeat(2000)}`,
        })
      )
    )
    work = result.work as Work
    await fs.outputFile(join(root, '.context', 'history', 'commits.md'), '# Project knowledge\n')
    const originalBasis = work.inputBasis
    expectSuccess(
      runController(root, 'checkpoint', {
        expected: currentExpected(root, true),
        currentPhase: 'implementation',
        nextAction: 'Continue indexed work',
        gate: null,
      })
    )
    const current = snapshot(root, work)
    expect(current.artifactIndex).toContainEqual(
      expect.objectContaining({ path: result.path, summary: 'Detailed investigation and evidence' })
    )
    expect(current.workIndex).toContainEqual(expect.objectContaining({ applicability: 'current' }))
    expect(current.knowledgeIndex).toContain('.context/history/commits.md')
    updateRequirements(root, '# Requirements\n\nThe source requirements changed\n')
    expect(snapshot(root, work).workIndex).toContainEqual(
      expect.objectContaining({ applicability: 'requirements-changed' })
    )
    expect((await readWork(root, work.taskId, work.id)).inputBasis).toBe(originalBasis)
  })

  it('reclaims only owned, reproducible temporary files after consumers and execution have ended', async () => {
    const root = await createProject()
    startTask(root, 'materials-task')
    let work = register(root, 'material-worker')
    for (const [name, consumers, rebuildable] of [
      ['temporary.txt', [], true],
      ['active.txt', ['consumer-a'], true],
      ['delivery.txt', [], false],
    ] as const) {
      work = expectSuccess(
        runController(
          root,
          'write-artifact',
          requestFor(work, {
            kind: 'temporary',
            name,
            content: name,
            purpose: 'Validation fixture',
            rebuildable,
            consumers: [...consumers],
            evidenceRef: 'result:retained',
          })
        )
      ).work as Work
    }
    expectFailure(runController(root, 'cleanup-work', requestFor(work)), 'WORK_STILL_ACTIVE')
    work = completed(root, work)
    work = expectSuccess(runController(root, 'cleanup-work', requestFor(work))).work as Work
    expect(await fs.pathExists(join(root, '.ccg', 'tasks', work.taskId, 'tmp', 'temporary.txt'))).toBe(false)
    expect(await fs.pathExists(join(root, '.ccg', 'tasks', work.taskId, 'tmp', 'active.txt'))).toBe(true)
    expect(await fs.pathExists(join(root, '.ccg', 'tasks', work.taskId, 'tmp', 'delivery.txt'))).toBe(true)
    expect(work.materials).toContainEqual(
      expect.objectContaining({ path: `.ccg/tasks/${work.taskId}/tmp/temporary.txt`, status: 'removed' })
    )
  })

  it('preserves new work transaction recovery and all extension fields on the session binding', async () => {
    const root = await createProject()
    startTask(root, 'transaction-task')
    const bindingPath = join(root, '.ccg', 'sessions', `${DEFAULT_SESSION_KEY}.json`)
    const binding = await fs.readJson(bindingPath)
    binding.extension = { retain: true }
    await fs.writeJson(bindingPath, binding)
    let work = register(root, 'transaction-worker')
    const after = await fs.readJson(bindingPath)
    expect(after.extension).toEqual({ retain: true })
    await fs.writeJson(join(root, '.ccg', 'transaction.json'), {
      schemaVersion: 1,
      transactionId: randomUUID(),
      operation: 'register-work',
      taskId: 'transaction-task',
      sessionKey: DEFAULT_SESSION_KEY,
      createdAt: new Date().toISOString(),
      writes: [
        {
          path: `.ccg/tasks/${work.taskId}/work/${work.id}.json`,
          content: JSON.stringify({ ...work, revision: work.revision + 1 }),
        },
        { path: `.ccg/sessions/${DEFAULT_SESSION_KEY}.json`, content: JSON.stringify(after) },
      ],
    })
    expect(resolve(root)).toMatchObject({ kind: 'recovery-required', reasonCode: 'INCOMPLETE_TRANSACTION' })
    expectSuccess(runController(root, 'recover', { expected: currentExpected(root) }))
    work = await readWork(root, work.taskId, work.id)
    expect(work.revision).toBe(2)
    expect(await fs.pathExists(join(root, '.ccg', 'transaction.json'))).toBe(false)
    expect((await fs.readJson(bindingPath)).extension).toEqual({ retain: true })
  })

  it('attributes same-agent cumulative deltas by source/reset interval and keeps tree or missing usage separate', async () => {
    const root = await createProject()
    startTask(root, 'usage-source')
    let first = register(root, 'usage-first', { agentId: 'metered-agent' })
    const startedAt = '2026-01-01T00:00:00.000Z'
    const endedAt = '2026-01-01T00:01:00.000Z'
    first = expectSuccess(
      runController(
        root,
        'work-receipt',
        requestFor(first, {
          reference: 'usage:first',
          event: 'usage',
          usage: {
            id: 'sample-first',
            source: 'host:cumulative',
            scope: 'agent-cumulative',
            resetId: 'reset-a',
            startedAt,
            endedAt,
            counters: { input: 100, cached: 60, output: 20 },
            model: 'observed-model',
            effort: 'max',
          },
        })
      )
    ).work as Work
    first = completed(root, first)
    startTask(root, 'usage-destination', 'replace')
    let second = register(root, 'usage-second', { agentId: 'metered-agent' })
    const usage = {
      id: 'sample-second',
      source: 'host:cumulative',
      scope: 'agent-cumulative',
      resetId: 'reset-a',
      startedAt,
      endedAt: new Date(Date.now() + 1000).toISOString(),
      counters: { input: 130, cached: 70, output: 25 },
    }
    second = expectSuccess(
      runController(root, 'work-receipt', requestFor(second, { reference: 'usage:second', event: 'usage', usage }))
    ).work as Work
    expect(second.runs[0].usage[0]).toMatchObject({
      attribution: 'interval-delta',
      delta: { input: 30, cached: 10, output: 5 },
    })
    const repeated = expectSuccess(
      runController(
        root,
        'work-receipt',
        requestFor(second, { reference: 'usage:second-repeated', event: 'usage', usage })
      )
    ).work as Work
    expect(repeated.runs[0].usage).toHaveLength(1)
    second = expectSuccess(
      runController(
        root,
        'work-receipt',
        requestFor(repeated, {
          reference: 'usage:tree',
          event: 'usage',
          usage: { ...usage, id: 'tree-sample', scope: 'tree' },
        })
      )
    ).work as Work
    second = expectSuccess(
      runController(
        root,
        'work-receipt',
        requestFor(second, {
          reference: 'usage:reset',
          event: 'usage',
          usage: { ...usage, id: 'reset-sample', resetId: 'reset-b', counters: { input: 2 } },
        })
      )
    ).work as Work
    expect(second.runs[0].usage[1]).toMatchObject({ attribution: 'tree-includes-descendants', delta: null })
    expect(second.runs[0].usage[2]).toMatchObject({ attribution: 'unknown', delta: null })
    expect(first.runs[0]).toMatchObject({ actualModel: 'observed-model', actualEffort: 'max' })
    expect(second.runs[0].actualModel).toBeNull()
  })

  it('injects role-scoped sections per wrapper task while retaining all sections for an unresolved role', async () => {
    const root = await createProject()
    startTask(root, 'mixed-roles')
    for (const [section, role] of [
      ['Implementation rules', 'implement'],
      ['Review rules', 'review'],
    ]) {
      linkSpec(root, { path: 'docs/integration.md', section, purpose: `${role} contract`, roles: [role] })
    }
    const command = [
      `codeagent-wrapper --parallel - "${root}" <<'BATCH_EOF'`,
      ...[
        ['build', 'builder'],
        ['inspect', 'reviewer'],
        ['unknown', 'unclassified'],
      ].flatMap(([id, role]) => [
        '---TASK---',
        `id: ${id}`,
        '---CONTENT---',
        `ROLE_FILE: /tmp/${role}.md`,
        `<TASK>${id}</TASK>`,
      ]),
      'BATCH_EOF',
    ].join('\n')
    const output = hookOutput(
      runHook(root, 'subagent-context.js', { cwd: root, tool_name: 'Bash', tool_input: { command } })
    )
    const injected = String((output.updatedInput as JsonObject).command).split('---TASK---')
    expect(injected[1]).toContain('implement contract')
    expect(injected[1]).not.toContain('review contract')
    expect(injected[2]).toContain('review contract')
    expect(injected[2]).not.toContain('implement contract')
    expect(injected[3]).toContain('implement contract')
    expect(injected[3]).toContain('review contract')
    expect(injected[3]).toContain('ROLE_UNRESOLVED')
  })
})
