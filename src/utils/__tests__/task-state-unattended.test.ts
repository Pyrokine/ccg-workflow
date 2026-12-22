import fs from 'fs-extra'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { installWorkflows } from '../installer'
import type { JsonObject } from './task-state-fixtures'
import {
  CODEX_SESSION_KEY,
  createProject,
  currentExpected,
  DEFAULT_SESSION_ID,
  DEFAULT_SESSION_KEY,
  expectFailure,
  expectSuccess,
  hookOutput,
  installCodexHookRuntime,
  runCodexHook,
  runController,
  runScript,
  taskInput,
} from './task-state-fixtures'

const limits =
  'Inspect fixture sources only. No publication, credentials, extra resources or retries. Stop on withdrawal.'
const requirements = `# Requirements\n\nContinue authorized fixture inspection unattended.\n\n${limits}\n`
const question = 'Which internal inspection batch should run next?'
const questions = [
  {
    question,
    header: 'Batch',
    options: [
      { label: 'A', description: 'Inspect batch A' },
      { label: 'B', description: 'Inspect batch B' },
    ],
    multiSelect: false,
  },
]
const decisionRequest = {
  questions: [{ question, basis: limits, change: 'Choose the next internal inspection batch.' }],
}
let installDir: string
let runtime: string

function control(root: string, operation: string, request?: JsonObject) {
  return runScript(
    join(runtime, 'task-state.js'),
    [operation, '--root', root, '--session-key', DEFAULT_SESSION_KEY],
    request,
    root
  )
}

function hook(root: string, script: string, input: JsonObject) {
  return runScript(
    join(runtime, script),
    [],
    { cwd: root, session_id: DEFAULT_SESSION_ID, permission_mode: 'bypassPermissions', ...input },
    root
  )
}

function begin(root: string, interactionMode?: string, extra: JsonObject = {}) {
  return expectSuccess(
    control(root, 'start', {
      expected: currentExpected(root),
      mode: 'activate',
      task: taskInput('unattended-task', { ...(interactionMode ? { interactionMode } : {}), ...extra }),
      requirements,
    })
  )
}

function checkpoint(root: string, changes: JsonObject = {}) {
  return expectSuccess(
    control(root, 'checkpoint', {
      expected: currentExpected(root, true),
      currentPhase: 'inspection',
      nextAction: 'Inspect the next authorized fixture',
      gate: null,
      ...changes,
    })
  )
}

function ask(root: string, input: JsonObject = {}) {
  return hookOutput(
    hook(root, 'subagent-context.js', {
      tool_name: 'AskUserQuestion',
      tool_use_id: 'batch-call',
      tool_input: { questions },
      ...input,
    })
  )
}

function stop(root: string, input: JsonObject = {}) {
  return expectSuccess(hook(root, 'workflow-state.js', { hook_event_name: 'Stop', stop_hook_active: false, ...input }))
}

function taskPath(root: string) {
  return join(root, '.ccg/tasks/unattended-task/task.json')
}

function savedRuntime(root: string, includeContext = true) {
  const dir = join(root, '.ccg')
  return fs
    .readdirSync(dir, { recursive: true })
    .map(String)
    .sort()
    .filter((name) => fs.statSync(join(dir, name)).isFile() && (includeContext || !/^context[/\\]/.test(name)))
    .map((name) => [name, fs.readFileSync(join(dir, name), 'utf8')])
}

interface Work extends JsonObject {
  id: string
  taskId: string
  currentRunId: string
  stateId: string
  revision: number
}

function register(root: string, workId: string, changes: JsonObject = {}): Work {
  return expectSuccess(
    control(root, 'register-work', {
      expected: currentExpected(root, true),
      workId,
      responsibility: `Inspect ${workId}`,
      callId: `call-${workId}`,
      intentRef: `dispatch:${workId}`,
      ...changes,
    })
  ).work as Work
}

function workRequest(work: Work, changes: JsonObject): JsonObject {
  return {
    target: { taskId: work.taskId, workId: work.id, runId: work.currentRunId },
    expected: { stateId: work.stateId, workRevision: work.revision },
    ...changes,
  }
}

function updateWork(root: string, work: Work, changes: JsonObject): Work {
  return expectSuccess(control(root, 'update-work', workRequest(work, changes))).work as Work
}

function receipt(root: string, work: Work, changes: JsonObject): Work {
  return expectSuccess(
    control(
      root,
      'work-receipt',
      workRequest(work, { reference: `receipt:${work.id}`, event: 'PostToolUse', ...changes })
    )
  ).work as Work
}

beforeAll(async () => {
  installDir = await fs.mkdtemp(join(tmpdir(), 'ccg-installed-unattended-'))
  runtime = join(installDir, 'hooks/ccg')
  const result = await installWorkflows(['go'], installDir, true, {
    mcpProvider: 'skip',
    skipBinary: true,
    skipImpeccable: true,
    skillsProfile: [],
  })
  expect(result.errors).toEqual([])
  expect(result.success).toBe(true)
})

afterAll(async () => {
  if (installDir) {
    await fs.remove(installDir)
  }
})

describe('installed task interaction protocol', () => {
  it('refreshes prior cached authority when unattended scope guidance changes', async () => {
    const root = await createProject()
    begin(root, 'unattended')
    const ordinary = () =>
      hookOutput(hook(root, 'subagent-context.js', { tool_name: 'Bash', tool_input: { command: 'true' } }))
        .additionalContext as string
    const initial = ordinary()
    expect(initial).toContain('Interpret candidate and next-batch choices')
    expect(initial).toContain('Preserve authorized repairs across analysis stages and separate release approvals')
    expect(ordinary()).toContain('<ccg-state>')
    const receiptPath = join(root, '.ccg/context', `${DEFAULT_SESSION_KEY}.json`)
    const cached = await fs.readJson(receiptPath)
    cached.context = JSON.stringify(
      (JSON.parse(cached.context) as unknown[]).filter(
        (item) => typeof item !== 'string' || !item.startsWith('Interaction mode: unattended\n')
      )
    )
    await fs.writeJson(receiptPath, cached)
    expect(ordinary()).toContain('Interpret candidate and next-batch choices')
    expect(ordinary()).toContain('<ccg-state>')
  })

  it('renders unattended guidance through the installed Codex shared runtime', async () => {
    const root = await createProject()
    const script = await installCodexHookRuntime()
    expectSuccess(
      runController(
        root,
        'start',
        {
          expected: currentExpected(root, false, CODEX_SESSION_KEY),
          mode: 'activate',
          task: taskInput('unattended-task', { interactionMode: 'unattended' }),
          requirements,
        },
        [],
        CODEX_SESSION_KEY
      )
    )
    const output = hookOutput(runCodexHook(root, script))
    expect(output.additionalContext).toContain('Interaction mode: unattended')
    expect(output.additionalContext).toContain(
      'Preserve authorized repairs across analysis stages and separate release approvals'
    )
    expect(output.additionalContext).toContain('blockedOn')
    expect(output.additionalContext).toContain(limits)
    expect((await fs.readJson(taskPath(root))).schemaVersion).toBe(3)
  })

  it.each([undefined, 'interactive', 'unattended'])(
    'persists %s without changing other protocol schemas',
    async (mode) => {
      const root = await createProject()
      const created = begin(root, mode)
      const task = created.task as JsonObject
      expect(task.schemaVersion).toBe(mode ? 3 : 1)
      expect(task.interactionMode).toBe(mode)
      expect((created.state as JsonObject).schemaVersion).toBe(2)
      expect((created.binding as JsonObject).schemaVersion).toBe(1)
      expect(expectSuccess(control(root, 'list')).capabilities).toContain('unattended-interaction-v1')
    }
  )

  it('upgrades existing tasks and retains schema 3 through all schema-2 checkpoint fields and clearing decisions', async () => {
    const root = await createProject()
    begin(root)
    checkpoint(root, { interactionMode: 'unattended' })
    let mode = 'unattended'
    for (const changes of [
      { gate: 'user_approval_required', decisionRequest },
      { decisionRequest: null },
      { contextRefs: [] },
      { documentUpdates: [] },
      {
        requirements: `${requirements}\nContinue inspection within the same limits.\n`,
        progress: '# Progress\n\nInspecting.\n',
      },
      { interactionMode: 'interactive' },
      { gate: 'user_approval_required', decisionRequest },
    ]) {
      const result = checkpoint(root, changes)
      expect((result.task as JsonObject).schemaVersion).toBe(3)
      if (changes.interactionMode) {
        mode = changes.interactionMode
      }
      expect((result.task as JsonObject).interactionMode).toBe(mode)
    }
    expect(ask(root).permissionDecision).not.toBe('deny')
    const bound = await fs.readJson(taskPath(root))
    expect(bound.schemaVersion).toBe(3)
    expect(bound.interactionMode).toBe('interactive')
    hook(root, 'workflow-state.js', {
      hook_event_name: 'PostToolUseFailure',
      tool_name: 'AskUserQuestion',
      tool_use_id: 'batch-call',
      error: 'User cancelled',
      tool_input: { questions },
    })
    expect((await fs.readJson(taskPath(root))).schemaVersion).toBe(3)
    expectSuccess(
      control(root, 'update-requirements', { expected: currentExpected(root, true), content: requirements })
    )
    expectSuccess(
      control(root, 'write-artifact', {
        expected: currentExpected(root, true),
        kind: 'plan',
        content: '# Plan\n\nInspect fixtures.\n',
      })
    )
    expectSuccess(control(root, 'finish', { expected: currentExpected(root, true), status: 'completed' }))
    expect(await fs.readJson(taskPath(root))).toMatchObject({
      schemaVersion: 3,
      interactionMode: 'interactive',
      status: 'completed',
    })
  })

  it.each([null, 'automatic', 3])('rejects invalid interaction mode %s before mutation', async (mode) => {
    const root = await createProject()
    expectFailure(
      control(root, 'start', {
        expected: currentExpected(root),
        mode: 'activate',
        task: taskInput('unattended-task', { interactionMode: mode }),
        requirements,
      }),
      'INVALID_REQUEST'
    )
    begin(root, 'unattended')
    const before = savedRuntime(root)
    expectFailure(
      control(root, 'checkpoint', {
        expected: currentExpected(root, true),
        currentPhase: 'inspection',
        nextAction: 'Inspect fixtures',
        gate: null,
        interactionMode: mode,
      }),
      'INVALID_REQUEST'
    )
    expect(savedRuntime(root)).toEqual(before)
  })

  it.each([1, 2])('rejects an interaction policy stored under older task schema %s', async (schemaVersion) => {
    const root = await createProject()
    begin(root, 'unattended')
    const task = await fs.readJson(taskPath(root))
    await fs.writeJson(taskPath(root), { ...task, schemaVersion })
    expect(expectSuccess(control(root, 'resolve'))).toMatchObject({ kind: 'invalid', code: 'TASK_INVALID' })
    expect(stop(root).decision).toBeUndefined()
  })

  it('refreshes mode guidance before any decision is registered and after a mode change', async () => {
    const root = await createProject()
    begin(root)
    const ordinary = () =>
      hookOutput(hook(root, 'subagent-context.js', { tool_name: 'Bash', tool_input: { command: 'true' } }))
    ordinary()
    expect(ordinary().additionalContext).not.toContain('## Task contract')
    checkpoint(root, { interactionMode: 'unattended' })
    const context = ordinary()
    expect(context.permissionDecision).toBeUndefined()
    expect(context.additionalContext).toContain('Interaction mode: unattended')
    expect(context.additionalContext).toContain('technical choices autonomously')
    expect(context.additionalContext).toContain('blockedOn')
    expect(context.additionalContext).toContain(limits)
    expect(hookOutput(hook(root, 'session-start.js', { source: 'compact' })).additionalContext).toContain(
      'Interaction mode: unattended'
    )
    checkpoint(root, { interactionMode: 'interactive' })
    expect(ordinary().additionalContext).toContain('Interaction mode: interactive')
  })
})

describe('installed unattended question admission', () => {
  it('uses the registered source task mode after a foreground task change', async () => {
    const root = await createProject()
    begin(root, 'unattended')
    register(root, 'source-worker', { agentId: 'source-worker-agent' })
    expectSuccess(
      control(root, 'start', {
        expected: currentExpected(root),
        mode: 'replace',
        task: taskInput('interactive-foreground'),
        requirements: '# Requirements\n\nInspect a separate foreground fixture.\n',
      })
    )
    const before = savedRuntime(root)
    const denied = ask(root, { agent_id: 'source-worker-agent' })
    expect(denied.permissionDecisionReason).toContain('UNATTENDED_INTERACTION')
    expect(denied.additionalContext).toContain('Task: Task unattended-task')
    expect(savedRuntime(root)).toEqual(before)
    expect(ask(root, { permission_mode: 'default' }).permissionDecision).not.toBe('deny')
  })

  it('rejects fully registered and reworded internal questions before capacity, binding or any write', async () => {
    const root = await createProject()
    begin(root, 'unattended')
    checkpoint(root, { gate: 'user_approval_required', decisionRequest })
    const before = savedRuntime(root)
    for (const input of [
      { questions },
      { questions: [{ ...questions[0], question: 'Should another reasonable candidate be inspected?' }] },
      { questions: [{ ...questions[0], options: [{ label: 'Huge', description: 'x'.repeat(20000) }] }] },
    ]) {
      const result = ask(root, { tool_input: input })
      expect(result.permissionDecision).toBe('deny')
      expect(result.permissionDecisionReason).toContain('UNATTENDED_INTERACTION')
      expect(result.permissionDecisionReason).toContain('no action permission')
      expect(result.permissionDecisionReason).not.toMatch(/register|archive|reask/i)
      expect(result.additionalContext).toContain(limits)
      expect(savedRuntime(root)).toEqual(before)
    }
  })

  it('keeps user-only permission gaps local and preserves withdrawals and explicit zero retries', async () => {
    const root = await createProject()
    begin(root, 'unattended')
    const restricted = `${requirements}\nUser withdrew remote inspection. Local source inspection remains authorized. Zero retries.\n`
    checkpoint(root, { requirements: restricted })
    const blocked = register(root, 'user-owned-account')
    updateWork(root, blocked, { blockedOn: 'The user must supply the account identifier and authorize its use.' })
    const before = savedRuntime(root)
    const denied = ask(root)
    expect(denied.permissionDecisionReason).toContain('independent authorized work')
    expect(denied.additionalContext).toContain('Zero retries')
    expect(denied.additionalContext).toContain('withdrew remote inspection')
    expect(savedRuntime(root)).toEqual(before)
    expect(recorded(root)).toEqual([])
    const independent = register(root, 'local-inspection')
    expect(stop(root).hookSpecificOutput).toMatchObject({ hookEventName: 'Stop' })
    const taskBefore = await fs.readJson(taskPath(root))
    const deniedWorkMode = control(
      root,
      'checkpoint',
      workRequest(independent, {
        currentPhase: 'inspection',
        nextAction: 'Inspect locally',
        gate: null,
        interactionMode: 'interactive',
      })
    )
    expectFailure(deniedWorkMode, 'INVALID_REQUEST')
    expect(await fs.readJson(taskPath(root))).toEqual(taskBefore)
    expect(
      hookOutput(
        hook(root, 'subagent-context.js', {
          tool_name: 'Write',
          tool_input: { file_path: 'fixture.txt', content: 'fixture' },
        })
      ).permissionDecision
    ).toBeUndefined()
  })

  it.each([false, true])('consumes a previously opened question after opt-in, cancelled=%s', async (cancelled) => {
    const root = await createProject()
    begin(root, 'interactive')
    checkpoint(root, { gate: 'user_approval_required', decisionRequest })
    expect(ask(root).permissionDecision).not.toBe('deny')
    checkpoint(root, { interactionMode: 'unattended', gate: 'user_approval_required:batch-call' })
    const result = hookOutput(
      hook(root, 'workflow-state.js', {
        hook_event_name: cancelled ? 'PostToolUseFailure' : 'PostToolUse',
        tool_name: 'AskUserQuestion',
        tool_use_id: 'batch-call',
        tool_input: { questions },
        ...(cancelled ? { error: 'User cancelled' } : { tool_response: { answers: { [question]: 'A' } } }),
      })
    )
    expect(result.additionalContext).toContain(cancelled ? 'without a confirmed answer' : 'actual user answer is saved')
    expect(recorded(root)).toHaveLength(cancelled ? 0 : 1)
    expect(await fs.readJson(taskPath(root))).toMatchObject({
      schemaVersion: 3,
      interactionMode: 'unattended',
      gate: null,
    })
  })

  it.each([
    { answers: { [question]: 'Inspect only the local fixture with zero retries' } },
    {
      answers: { [question]: 'A' },
      annotations: { [question]: { notes: 'Only local fixture resources; zero retries.' } },
    },
  ])(
    'keeps free text and annotations from old questions available for explicit contract synchronization: %j',
    async (response) => {
      const root = await createProject()
      begin(root, 'interactive')
      checkpoint(root, { gate: 'user_approval_required', decisionRequest })
      expect(ask(root).permissionDecision).not.toBe('deny')
      checkpoint(root, { interactionMode: 'unattended', gate: 'user_approval_required:batch-call' })
      const before = savedRuntime(root)
      const output = hookOutput(
        hook(root, 'workflow-state.js', {
          hook_event_name: 'PostToolUse',
          tool_name: 'AskUserQuestion',
          tool_use_id: 'batch-call',
          tool_input: { questions },
          tool_response: response,
        })
      )
      expect(output.additionalContext).toContain('Save the scope and limits')
      expect(savedRuntime(root)).toEqual(before)
      checkpoint(root, {
        requirements: `${requirements}\nThe actual reply restricts inspection to local fixture resources with zero retries.\n`,
      })
      expect((await fs.readJson(taskPath(root))).interactionMode).toBe('unattended')
      expect(recorded(root)).toEqual([])
    }
  )

  it('retains late old replies in their source task after opt-in and foreground replacement', async () => {
    const root = await createProject()
    begin(root, 'interactive')
    checkpoint(root, { gate: 'user_approval_required', decisionRequest })
    expect(ask(root).permissionDecision).not.toBe('deny')
    checkpoint(root, { interactionMode: 'unattended', gate: 'user_approval_required:batch-call' })
    expectSuccess(
      control(root, 'start', {
        expected: currentExpected(root),
        mode: 'replace',
        task: taskInput('new-foreground'),
        requirements: '# Requirements\n\nKeep the new foreground separate.\n',
      })
    )
    const foreground = currentExpected(root, true)
    const output = hookOutput(
      hook(root, 'workflow-state.js', {
        hook_event_name: 'PostToolUse',
        tool_name: 'AskUserQuestion',
        tool_use_id: 'batch-call',
        tool_input: { questions },
        tool_response: { answers: { [question]: 'B' } },
      })
    )
    expect(output.additionalContext).toContain('actual user answer is saved')
    expect(recorded(root)).toHaveLength(1)
    expect(currentExpected(root, true)).toEqual(foreground)
    expect((await fs.readJson(taskPath(root))).interactionMode).toBe('unattended')
  })

  it('preserves the formal task-mode selector and taskless and legacy spec interaction', async () => {
    const root = await createProject()
    expect(ask(root).permissionDecision).not.toBe('deny')
    begin(root, undefined, { gate: 'spec_artifacts_must_be_tracked' })
    expect(ask(root).permissionDecision).not.toBe('deny')
    checkpoint(root, { interactionMode: 'unattended' })
    const selector = ask(root, { tool_input: { questions, metadata: { source: 'stop-that-shit:mode-choice-v1' } } })
    expect(selector).toBeUndefined()
  })
})

function recorded(root: string) {
  return [
    ...fs
      .readFileSync(join(root, '.ccg/tasks/unattended-task/requirements.md'), 'utf8')
      .matchAll(/```ccg-user-decision\n([^\n]+)\n```/g),
  ].map((match) => JSON.parse(match[1]))
}

describe('installed unattended Stop continuation', () => {
  it('continues main-session work with brief non-error context and unchanged task state', async () => {
    const root = await createProject()
    begin(root, 'unattended')
    const authority = hookOutput(
      hook(root, 'subagent-context.js', { tool_name: 'Bash', tool_input: { command: 'true' } })
    )
    expect(authority.additionalContext).toContain(limits)
    const before = savedRuntime(root, false)
    const result = stop(root)
    expect(result).toEqual({
      hookSpecificOutput: { hookEventName: 'Stop', additionalContext: expect.any(String) },
    })
    const context = (result.hookSpecificOutput as JsonObject).additionalContext as string
    expect(context).toContain('Task unattended-task')
    expect(context).toContain('Continue its next authorized action')
    expect(context).toContain('Preserve all user limits and stop requests')
    expect(context).not.toContain(limits)
    expect(context).not.toContain('<ccg-authority>')
    expect(context).not.toContain('<ccg-task-context>')
    expect(Buffer.byteLength(context)).toBeLessThan(2048)
    expect(savedRuntime(root, false)).toEqual(before)
  })

  it('reports invalid task metadata as a concise diagnostic without a contract dump', async () => {
    const root = await createProject()
    begin(root, 'unattended')
    const invalid = await fs.readJson(taskPath(root))
    invalid.domain = null
    await fs.writeJson(taskPath(root), invalid)
    const before = savedRuntime(root)
    const result = stop(root)
    expect(result.systemMessage).toContain('TASK_INVALID')
    expect(result.systemMessage).toContain('Task domain is invalid')
    expect(result.systemMessage).not.toContain('<ccg-')
    expect(result.hookSpecificOutput).toBeUndefined()
    expect(result.decision).toBeUndefined()
    expect(savedRuntime(root)).toEqual(before)
  })

  it('continues multiple changed checkpoints under stop_hook_active and stops unchanged continuation loops', async () => {
    const root = await createProject()
    begin(root, 'unattended')
    expect(stop(root).hookSpecificOutput).toMatchObject({ hookEventName: 'Stop' })
    expect(stop(root, { stop_hook_active: true })).toEqual({})
    for (const currentPhase of ['review', 'validation', 'finalization']) {
      checkpoint(root, {
        currentPhase,
        nextAction: `Complete authorized ${currentPhase}`,
        progress: `# Progress\n\nReady for ${currentPhase}.\n`,
      })
      const refreshed = hookOutput(
        hook(root, 'subagent-context.js', { tool_name: 'Bash', tool_input: { command: 'true' } })
      )
      expect(refreshed.additionalContext).toContain('Interaction mode: unattended')
      expect(stop(root, { stop_hook_active: true }).hookSpecificOutput).toMatchObject({ hookEventName: 'Stop' })
      const revision = currentExpected(root, true)
      checkpoint(root, { currentPhase, nextAction: `Complete authorized ${currentPhase}` })
      expect(currentExpected(root, true).taskRevision).not.toBe(revision.taskRevision)
      expect(stop(root, { stop_hook_active: true })).toEqual({})
    }
    register(root, 'remaining-result-consumption')
    expect(stop(root, { stop_hook_active: true }).hookSpecificOutput).toMatchObject({ hookEventName: 'Stop' })
    expect(stop(root, { stop_hook_active: true })).toEqual({})
    if (process.platform !== 'win32') {
      expect((await fs.stat(join(root, '.ccg/context', `${DEFAULT_SESSION_KEY}.json`))).mode & 0o777).toBe(0o600)
    }
  })

  it('continues a progress-only checkpoint beyond the rendered context limit', async () => {
    const root = await createProject()
    begin(root, 'unattended')
    const progress = `# Progress\n\n${'Evidence remains available.\n'.repeat(400)}`
    checkpoint(root, { progress })
    expect(stop(root).hookSpecificOutput).toMatchObject({ hookEventName: 'Stop' })
    checkpoint(root, { progress: `${progress}First independent step completed.\n` })
    expect(stop(root, { stop_hook_active: true }).hookSpecificOutput).toMatchObject({ hookEventName: 'Stop' })
    checkpoint(root, { progress: `${progress}First independent step completed.\n` })
    expect(stop(root, { stop_hook_active: true })).toEqual({})
    checkpoint(root, { progress: `${progress}Second independent step completed.\n` })
    expect(stop(root, { stop_hook_active: true }).hookSpecificOutput).toMatchObject({ hookEventName: 'Stop' })
  })

  it('continues targeted work progress without treating the same saved body as new progress', async () => {
    const root = await createProject()
    begin(root, 'unattended')
    let work = register(root, 'local-inspection')
    const saveProgress = (progress: string) => {
      work = expectSuccess(
        control(
          root,
          'checkpoint',
          workRequest(work, {
            currentPhase: 'inspection',
            nextAction: 'Inspect the remaining local work item',
            gate: null,
            progress,
          })
        )
      ).work as Work
    }
    saveProgress('# Progress\n\nInspecting the first local item.\n')
    expect(stop(root).hookSpecificOutput).toMatchObject({ hookEventName: 'Stop' })
    saveProgress('# Progress\n\nFirst local item checked; second item remains.\n')
    expect(stop(root, { stop_hook_active: true }).hookSpecificOutput).toMatchObject({ hookEventName: 'Stop' })
    saveProgress('# Progress\n\nFirst local item checked; second item remains.\n')
    expect(stop(root, { stop_hook_active: true })).toEqual({})
  })

  it('preserves default ready progress and suppresses continuation only after explicit waiting', async () => {
    const root = await createProject()
    begin(root, 'unattended')
    let work = register(root, 'pending-background-result')
    work = receipt(root, work, { runStatus: 'running', hostTaskId: 'fixture-pending-result' })
    const first = stop(root)
    expect(first.hookSpecificOutput).toMatchObject({ hookEventName: 'Stop' })
    expect(JSON.stringify(first)).toContain('status \\"waiting\\", reason, and resumeCondition')
    checkpoint(root, { currentPhase: 'independent-work', nextAction: 'Inspect the remaining local source' })
    expect(stop(root, { stop_hook_active: true }).hookSpecificOutput).toMatchObject({ hookEventName: 'Stop' })
    checkpoint(root, {
      execution: {
        status: 'waiting',
        reason: 'The background result is pending',
        resumeCondition: 'The result arrives',
      },
    })
    expect(stop(root)).toEqual({})
    checkpoint(root, { progress: '# Progress\n\nThe background result remains pending.\n' })
    expect(stop(root, { stop_hook_active: true })).toMatchObject({ continue: false })
    receipt(root, work, { runStatus: 'completed' })
    checkpoint(root, { execution: { status: 'ready' } })
    expect(stop(root).hookSpecificOutput).toMatchObject({ hookEventName: 'Stop' })
  })

  it('continues main-session work while an unrelated registered background run is active', async () => {
    const root = await createProject()
    begin(root, 'unattended')
    checkpoint(root, { execution: { status: 'ready' }, nextAction: 'Inspect independent local source changes' })
    const background = register(root, 'background-review')
    receipt(root, background, { runStatus: 'running', hostTaskId: 'fixture-background-review' })
    expect(stop(root).hookSpecificOutput).toMatchObject({ hookEventName: 'Stop' })
    expect(stop(root, { stop_hook_active: true })).toEqual({})
    checkpoint(root, { progress: '# Progress\n\nThe first independent source was checked.\n' })
    expect(stop(root, { stop_hook_active: true }).hookSpecificOutput).toMatchObject({ hookEventName: 'Stop' })
  })

  it('continues after clearing a real gate or confirming stopped writes without a phase change', async () => {
    const root = await createProject()
    begin(root, 'unattended')
    checkpoint(root, { gate: 'validation_required' })
    expect(stop(root).hookSpecificOutput).toMatchObject({ hookEventName: 'Stop' })
    checkpoint(root, { gate: null })
    expect(stop(root, { stop_hook_active: true }).hookSpecificOutput).toMatchObject({ hookEventName: 'Stop' })
    let work = register(root, 'result-finalization')
    work = receipt(root, work, { runStatus: 'completed' })
    expect(stop(root, { stop_hook_active: true }).hookSpecificOutput).toMatchObject({ hookEventName: 'Stop' })
    work = updateWork(root, work, {
      action: 'confirm-stop',
      runStatus: 'completed',
      stopConfirmation: {
        reference: 'fixture:stopped-writes',
        hostStopped: true,
        writesStopped: true,
        childrenStopped: true,
      },
    })
    expect(stop(root, { stop_hook_active: true }).hookSpecificOutput).toMatchObject({ hookEventName: 'Stop' })
    expect(stop(root, { stop_hook_active: true })).toEqual({})
    updateWork(root, work, { action: 'complete', resultRef: 'fixture:completed-result' })
    expect(stop(root, { stop_hook_active: true }).hookSpecificOutput).toMatchObject({ hookEventName: 'Stop' })
  })

  it.each([{ stop_hook_active: true }, { agent_id: 'finished-worker' }, { permission_mode: 'plan' }])(
    'leaves host continuation controls intact: %j',
    async (input) => {
      const root = await createProject()
      begin(root, 'unattended')
      expect(stop(root, input)).toEqual({})
    }
  )

  it('does not turn one local blocker into whole-task waiting while the main task is ready', async () => {
    const root = await createProject()
    begin(root, 'unattended')
    checkpoint(root, { execution: { status: 'ready' } })
    const work = register(root, 'user-owned-input')
    updateWork(root, work, { blockedOn: 'The user holds the missing account identifier' })
    const before = savedRuntime(root, false)
    expect(stop(root).hookSpecificOutput).toMatchObject({ hookEventName: 'Stop' })
    expect(savedRuntime(root, false)).toEqual(before)
  })

  it('ends its own continuation naturally when authorized work enters waiting', async () => {
    const root = await createProject()
    begin(root, 'unattended')
    expect(stop(root).hookSpecificOutput).toMatchObject({ hookEventName: 'Stop' })
    const execution = {
      status: 'waiting',
      reason: 'Only the registered result remains',
      resumeCondition: 'The registered result arrives',
    }
    checkpoint(root, { execution })
    const before = savedRuntime(root, false)
    expect(stop(root, { stop_hook_active: true })).toEqual({})
    expect(savedRuntime(root, false)).toEqual(before)
    const receipt = await fs.readJson(join(root, '.ccg/context', `${DEFAULT_SESSION_KEY}.json`))
    expect(receipt.stopCheckpoint).toEqual(expect.any(String))
    expect(receipt.stopContinuation).toBeUndefined()
    expect(stop(root, { stop_hook_active: true })).toEqual({
      continue: false,
      stopReason: `${execution.reason}\nResume when: ${execution.resumeCondition}`,
    })
    checkpoint(root, { execution: { ...execution, reason: 'The same result is still pending' } })
    expect(stop(root, { stop_hook_active: true })).toMatchObject({ continue: false })
    checkpoint(root, { execution: { status: 'ready' } })
    expect(stop(root).hookSpecificOutput).toMatchObject({ hookEventName: 'Stop' })
  })

  it.each(['completed', 'interrupted'])('does not reuse a %s task continuation in another task', async (status) => {
    const root = await createProject()
    begin(root, 'unattended')
    expect(stop(root).hookSpecificOutput).toMatchObject({ hookEventName: 'Stop' })
    if (status === 'completed') {
      expectSuccess(control(root, 'finish', { expected: currentExpected(root, true), status }))
    }
    expectSuccess(
      control(root, 'start', {
        expected: currentExpected(root),
        mode: status === 'completed' ? 'activate' : 'interrupt',
        task: taskInput('another-task', { interactionMode: 'unattended' }),
        requirements,
      })
    )
    checkpoint(root, {
      execution: { status: 'waiting', reason: 'Another task is waiting', resumeCondition: 'Its own input arrives' },
    })
    const before = savedRuntime(root, false)
    expect(stop(root, { stop_hook_active: true })).toMatchObject({ continue: false })
    expect(savedRuntime(root, false)).toEqual(before)
  })

  it('does not reuse an already ended continuation in the same task', async () => {
    const root = await createProject()
    begin(root, 'unattended')
    expect(stop(root).hookSpecificOutput).toMatchObject({ hookEventName: 'Stop' })
    expect(stop(root, { stop_hook_active: true })).toEqual({})
    checkpoint(root, {
      execution: {
        status: 'waiting',
        reason: 'Later external input is missing',
        resumeCondition: 'That input arrives',
      },
    })
    expect(stop(root)).toEqual({})
    expect(stop(root, { stop_hook_active: true })).toMatchObject({ continue: false })
  })

  it('honors an explicit stop request after issuing its own continuation', async () => {
    const root = await createProject()
    begin(root, 'unattended')
    expect(stop(root).hookSpecificOutput).toMatchObject({ hookEventName: 'Stop' })
    checkpoint(root, {
      execution: {
        status: 'stop-requested',
        reason: 'The user requested a stop',
        resumeCondition: 'The user authorizes resumption',
      },
    })
    const before = savedRuntime(root, false)
    expect(stop(root, { stop_hook_active: true })).toEqual({
      continue: false,
      stopReason: 'The user requested a stop\nResume when: The user authorizes resumption',
    })
    expect(savedRuntime(root, false)).toEqual(before)
    const receipt = await fs.readJson(join(root, '.ccg/context', `${DEFAULT_SESSION_KEY}.json`))
    expect(receipt.stopContinuation).toBeUndefined()
  })

  it.each(['waiting', 'stop-requested'])('respects explicit execution %s with a resume condition', async (status) => {
    const root = await createProject()
    begin(root, 'unattended')
    checkpoint(root, {
      execution: {
        status,
        reason: 'User-only identifier or stop request',
        resumeCondition: 'The user supplies the identifier or authorizes resumption',
      },
    })
    const before = savedRuntime(root)
    expect(stop(root)).toEqual({})
    expect(stop(root)).toEqual({})
    expect(stop(root, { stop_hook_active: true })).toEqual({
      continue: false,
      stopReason:
        'User-only identifier or stop request\nResume when: The user supplies the identifier or authorizes resumption',
    })
    expect(savedRuntime(root)).toEqual(before)
    checkpoint(root, { execution: { status: 'ready' } })
    expect(stop(root).hookSpecificOutput).toMatchObject({ hookEventName: 'Stop' })
  })

  it.each(['completed', 'cancelled'])('does not reopen a %s task', async (status) => {
    const root = await createProject()
    begin(root, 'unattended')
    expectSuccess(control(root, 'finish', { expected: currentExpected(root, true), status }))
    expect(stop(root)).toEqual({})
  })

  it.each([undefined, 'interactive'])('keeps legacy and interactive stopping unchanged: %s', async (mode) => {
    const root = await createProject()
    expect(stop(root)).toEqual({})
    begin(root, mode)
    expect(stop(root)).toEqual({})
  })

  it('waits for background work only when the main task explicitly records waiting', async () => {
    const root = await createProject()
    begin(root, 'unattended')
    let background = register(root, 'background-inspection')
    expect(stop(root).hookSpecificOutput).toMatchObject({ hookEventName: 'Stop' })
    background = receipt(root, background, { runStatus: 'running', hostTaskId: 'fixture-background-task' })
    expect(stop(root).hookSpecificOutput).toMatchObject({ hookEventName: 'Stop' })
    checkpoint(root, {
      execution: {
        status: 'waiting',
        reason: 'Only the registered background review remains',
        resumeCondition: 'The background review returns its result',
      },
    })
    expect(stop(root)).toEqual({})
    expect(stop(root, { stop_hook_active: true })).toMatchObject({ continue: false })
    checkpoint(root, { execution: { status: 'ready' } })
    let independent = register(root, 'independent-inspection')
    expect(stop(root).hookSpecificOutput).toMatchObject({ hookEventName: 'Stop' })
    independent = updateWork(root, independent, { blockedOn: 'User-owned account is missing' })
    expect(stop(root).hookSpecificOutput).toMatchObject({ hookEventName: 'Stop' })
    independent = updateWork(root, independent, { blockedOn: null })
    expect(stop(root).hookSpecificOutput).toMatchObject({ hookEventName: 'Stop' })
    updateWork(root, independent, { blockedOn: 'The sole remaining local input is user-owned' })
    background = updateWork(root, background, {
      action: 'confirm-stop',
      runStatus: 'completed',
      stopConfirmation: { reference: 'fixture:exit', hostStopped: true, writesStopped: true, childrenStopped: true },
    })
    background = updateWork(root, background, { action: 'complete', resultRef: 'fixture:result' })
    expect(stop(root).hookSpecificOutput).toMatchObject({ hookEventName: 'Stop' })
    updateWork(root, background, { adoption: 'accepted' })
    expect(stop(root).hookSpecificOutput).toMatchObject({ hookEventName: 'Stop' })
    checkpoint(root, {
      execution: {
        status: 'waiting',
        reason: 'Only the user-owned local input remains',
        resumeCondition: 'The user supplies the missing input',
      },
    })
    expect(stop(root)).toEqual({})
    expect(stop(root, { stop_hook_active: true })).toMatchObject({ continue: false })
  })

  it.each(['waiting', 'stop-requested', 'unknown', 'failed'])(
    'handles background run state %s without inventing a running process',
    async (runStatus) => {
      const root = await createProject()
      begin(root, 'unattended')
      const work = register(root, 'background-inspection')
      receipt(root, work, { runStatus })
      expect(stop(root).hookSpecificOutput).toMatchObject({ hookEventName: 'Stop' })
    }
  )
})
