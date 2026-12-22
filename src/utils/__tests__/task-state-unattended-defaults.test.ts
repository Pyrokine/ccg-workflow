import fs from 'fs-extra'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createDefaultRouting, readCcgConfig } from '../config'
import { installWorkflows, syncRoutingTemplates } from '../installer'
import type { JsonObject } from './task-state-fixtures'
import {
  cleanupPaths,
  createProject,
  currentExpected,
  DEFAULT_SESSION_ID,
  DEFAULT_SESSION_KEY,
  expectSuccess,
  hookOutput,
  runScript,
  startTask,
} from './task-state-fixtures'

const question = 'Which technical inspection candidate should run next?'
const toolInput = {
  questions: [
    {
      question,
      header: 'Candidate',
      options: [
        { label: 'A', description: 'Inspect A' },
        { label: 'B', description: 'Inspect B' },
      ],
      multiSelect: false,
    },
  ],
}
const decisionRequest = {
  questions: [{ question, basis: 'Follow the linked specification.', change: 'Select the next inspection candidate.' }],
}
const installOptions = { mcpProvider: 'skip', skipBinary: true, skipImpeccable: true, skillsProfile: [] }

async function installation(mode?: string) {
  const dir = await fs.mkdtemp(join(tmpdir(), 'ccg-global-interaction-'))
  cleanupPaths.add(dir)
  if (mode) {
    await fs.outputFile(join(dir, '.ccg/config.toml'), `[general]\ninteractionMode = "${mode}"\n`)
  }
  const result = await installWorkflows(['go'], dir, true, installOptions)
  expect(result.success, result.errors.join('\n')).toBe(true)
  return dir
}

function hook(installDir: string, root: string, script: string, input: JsonObject = {}) {
  return runScript(
    join(installDir, 'hooks/ccg', script),
    [],
    { cwd: root, session_id: DEFAULT_SESSION_ID, permission_mode: 'bypassPermissions', ...input },
    root
  )
}

function ask(installDir: string, root: string, input: JsonObject = {}) {
  return hookOutput(
    hook(installDir, root, 'subagent-context.js', {
      tool_name: 'AskUserQuestion',
      tool_use_id: 'candidate-call',
      tool_input: toolInput,
      ...input,
    })
  )
}

function ordinary(installDir: string, root: string) {
  return hookOutput(
    hook(installDir, root, 'subagent-context.js', { tool_name: 'Bash', tool_input: { command: 'true' } })
  )
}

describe('installed global interaction defaults', () => {
  it.each([1, 2])(
    'applies unattended mode to existing schema %s tasks without changing their records or requirements',
    async (schema) => {
      const dir = await installation('unattended')
      const root = await createProject()
      startTask(root, 'existing-task', 'activate', schema === 2 ? { contextRefs: [] } : {})
      const taskPath = join(root, '.ccg/tasks/existing-task/task.json')
      const contractPath = join(root, '.ccg/tasks/existing-task/requirements.md')
      const before = [
        await fs.readFile(taskPath, 'utf8'),
        await fs.readFile(contractPath, 'utf8'),
        currentExpected(root, true),
      ]
      const denied = ask(dir, root)
      expect(denied.permissionDecisionReason).toContain('UNATTENDED_INTERACTION')
      expect(denied.additionalContext).toContain('Interaction mode: unattended')
      expect([
        await fs.readFile(taskPath, 'utf8'),
        await fs.readFile(contractPath, 'utf8'),
        currentExpected(root, true),
      ]).toEqual(before)
      const snapshot = expectSuccess(
        runScript(
          join(dir, 'hooks/ccg/task-state.js'),
          ['snapshot', '--root', root, '--session-key', DEFAULT_SESSION_KEY, '--mode', 'authority'],
          undefined,
          root
        )
      )
      expect(snapshot.interactionMode).toBe('unattended')
      expect((snapshot.task as JsonObject).schemaVersion).toBe(schema)
      expect((snapshot.task as JsonObject).interactionMode).toBeUndefined()
      expect(ordinary(dir, root).additionalContext).toContain('technical choices autonomously')
      const stop = expectSuccess(
        hook(dir, root, 'workflow-state.js', { hook_event_name: 'Stop', stop_hook_active: false })
      )
      expect(stop.hookSpecificOutput).toMatchObject({ hookEventName: 'Stop' })
      expect(stop.decision).toBeUndefined()
      expect(stop.continue).toBeUndefined()
    }
  )

  it('blocks taskless modal questions inside and outside a repository without creating task state', async () => {
    const dir = await installation('unattended')
    const project = await createProject()
    const outside = await fs.mkdtemp(join(tmpdir(), 'ccg-taskless-unattended-'))
    cleanupPaths.add(outside)
    for (const root of [project, outside]) {
      expect(ask(dir, root).permissionDecisionReason).toContain('UNATTENDED_INTERACTION')
      expect(ordinary(dir, root).additionalContext).toContain('Interaction mode: unattended')
      expect(
        hookOutput(
          hook(dir, root, 'workflow-state.js', {
            hook_event_name: 'UserPromptSubmit',
            prompt: 'Continue the authorized inspection',
          })
        ).additionalContext
      ).toContain('Interaction mode: unattended')
      expect(hookOutput(hook(dir, root, 'session-start.js', { source: 'compact' })).additionalContext).toContain(
        'Interaction mode: unattended'
      )
      expect(await fs.pathExists(join(root, '.ccg/state.json'))).toBe(false)
      expect(await fs.pathExists(join(root, '.ccg/tasks'))).toBe(false)
      expect(expectSuccess(hook(dir, root, 'workflow-state.js', { hook_event_name: 'Stop' })).decision).toBeUndefined()
    }
  })

  it('uses explicit interactive task mode over an unattended global default', async () => {
    const dir = await installation('unattended')
    const root = await createProject()
    startTask(root, 'interactive-task', 'activate', {
      interactionMode: 'interactive',
      gate: 'user_approval_required',
      decisionRequest,
    })
    expect(ask(dir, root).permissionDecision).not.toBe('deny')
    expect(ordinary(dir, root).additionalContext).toContain('Interaction mode: interactive')
    expect(expectSuccess(hook(dir, root, 'workflow-state.js', { hook_event_name: 'Stop' })).decision).toBeUndefined()
  })

  it.each([undefined, 'interactive'])(
    'preserves legacy taskless interaction when the global mode is %s',
    async (mode) => {
      const dir = await installation(mode)
      const root = await createProject()
      expect(ask(dir, root).permissionDecision).not.toBe('deny')
      startTask(root, 'legacy-task')
      expect(ask(dir, root).permissionDecisionReason).toContain('USER_DECISION_REQUIRED')
      expect(expectSuccess(hook(dir, root, 'workflow-state.js', { hook_event_name: 'Stop' })).decision).toBeUndefined()
    }
  )

  it('retains explicitly selected native planning and the formal Guard selector', async () => {
    const dir = await installation('unattended')
    const root = await createProject()
    expect(ask(dir, root, { permission_mode: 'plan' })).toBeUndefined()
    expect(
      ask(dir, root, { tool_input: { ...toolInput, metadata: { source: 'stop-that-shit:mode-choice-v1' } } })
    ).toBeUndefined()
  })

  it('refreshes copied runtime configuration and invalidates prior authority context when the default changes', async () => {
    const dir = await installation()
    const root = await createProject()
    startTask(root, 'existing-task')
    ordinary(dir, root)
    expect(ordinary(dir, root).additionalContext).not.toContain('## Task contract')
    await fs.outputFile(join(dir, '.ccg/config.toml'), '[general]\ninteractionMode = "unattended"\n')
    const refreshed = await syncRoutingTemplates(['go'], dir, { routing: createDefaultRouting() })
    expect(refreshed.success, refreshed.errors.join('\n')).toBe(true)
    expect(ordinary(dir, root).additionalContext).toContain('Interaction mode: unattended')
    expect(ask(dir, root).permissionDecisionReason).toContain('UNATTENDED_INTERACTION')
    await fs.outputFile(join(dir, '.ccg/config.toml'), '[general]\ninteractionMode = "interactive"\n')
    const repeated = await installWorkflows(['go'], dir, true, installOptions)
    expect(repeated.success, repeated.errors.join('\n')).toBe(true)
    expect(ask(dir, root).permissionDecisionReason).toContain('USER_DECISION_REQUIRED')
    expect((await fs.readJson(join(root, '.ccg/tasks/existing-task/task.json'))).schemaVersion).toBe(1)
  })

  it.each([
    '[general]\ninteractionMode = "sometimes"\n',
    '[general\ninteractionMode = "unattended"\n',
    'general = "unattended"\n',
    '[[general]]\ninteractionMode = "unattended"\n',
  ])('reports invalid source configuration instead of installing an interactive default: %s', async (content) => {
    const dir = await installation('unattended')
    const runtimePath = join(dir, 'hooks/ccg/task-utils.js')
    const before = await fs.readFile(runtimePath, 'utf8')
    await fs.outputFile(join(dir, '.ccg/config.toml'), content)
    await expect(readCcgConfig(join(dir, '.ccg/config.toml'))).rejects.toThrow(/interactionMode|CCG_CONFIG_INVALID/)
    await expect(installWorkflows(['go'], dir, true, installOptions)).rejects.toThrow(
      /interactionMode|CCG_CONFIG_INVALID/
    )
    expect(await fs.readFile(runtimePath, 'utf8')).toBe(before)
  })
})
