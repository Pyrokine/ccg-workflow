import fs from 'fs-extra'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { cleanupPaths, createProject, hookOutput, resolve, runHook, startTask } from './task-state-fixtures'

const otherModes = [
  undefined,
  'default',
  'plan',
  'acceptEdits',
  'auto',
  'dontAsk',
  null,
  '',
  true,
  {},
  ['bypassPermissions'],
]

async function nonProject(): Promise<string> {
  const root = await fs.mkdtemp(join(tmpdir(), 'ccg-planning-'))
  cleanupPaths.add(root)
  return root
}

function enterPlan(root: string, permissionMode: unknown) {
  return runHook(root, 'subagent-context.js', {
    cwd: root,
    hook_event_name: 'PreToolUse',
    tool_name: 'EnterPlanMode',
    tool_input: {},
    permission_mode: permissionMode,
  })
}

describe('permission-aware CCG planning', () => {
  it.each(['no-project', 'no-task', 'invalid-state'])(
    'keeps YOLO entry checks independent of %s',
    async (condition) => {
      const root = condition === 'no-project' ? await nonProject() : await createProject()
      if (condition === 'invalid-state') {
        await fs.outputFile(join(root, '.ccg', 'state.json'), '{invalid')
      }
      const before = (await fs.pathExists(join(root, '.ccg', 'state.json')))
        ? await fs.readFile(join(root, '.ccg', 'state.json'), 'utf8')
        : undefined
      const output = hookOutput(enterPlan(root, 'bypassPermissions'))
      expect(output).toMatchObject({
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: expect.stringContaining('CCG_YOLO_PLANNING'),
        additionalContext: expect.stringContaining('Use CCG planning'),
      })
      expect(output.permissionDecisionReason).toContain('user permission-mode control')
      expect(output.updatedInput).toBeUndefined()
      expect(await fs.pathExists(join(root, '.ccg', 'state.json'))).toBe(before !== undefined)
      if (before !== undefined) {
        expect(await fs.readFile(join(root, '.ccg', 'state.json'), 'utf8')).toBe(before)
      }
    }
  )

  it.each(otherModes.map((mode) => [mode]))('preserves native entry for other or missing modes: %j', async (mode) => {
    const root = await nonProject()
    const result = enterPlan(root, mode)
    expect(result.status).toBe(0)
    expect(result.stderr).toBe('')
    expect(result.stdout).toBe('')
  })

  it('uses the current event mode after a user mode change', async () => {
    const root = await createProject()
    expect(hookOutput(enterPlan(root, 'bypassPermissions')).permissionDecision).toBe('deny')
    expect(enterPlan(root, 'plan').stdout).toBe('')
    expect(enterPlan(root, 'default').stdout).toBe('')
    expect(hookOutput(enterPlan(root, 'bypassPermissions')).permissionDecision).toBe('deny')
    const legacy = runHook(root, 'subagent-context.js', {
      cwd: root,
      tool_name: 'EnterPlanMode',
      permissionMode: 'bypassPermissions',
      prompt: 'bypassPermissions YOLO',
      tool_input: {},
    })
    expect(legacy.stdout).toBe('')
  })

  it.each(['SessionStart', 'UserPromptSubmit'])('injects YOLO planning without creating a task: %s', async (event) => {
    const root = await nonProject()
    const script = event === 'SessionStart' ? 'session-start.js' : 'workflow-state.js'
    const output = hookOutput(
      runHook(root, script, {
        cwd: root,
        hook_event_name: event,
        permission_mode: 'bypassPermissions',
        source: 'startup',
      })
    )
    expect(output.hookEventName).toBe(event)
    expect(output.additionalContext).toContain('<ccg-planning-policy>')
    expect(output.additionalContext).toContain('Reuse approved plans')
    expect(output.additionalContext).toContain('user-only input or permission gaps')
    expect(output.additionalContext).toContain('continue independent authorized work')
    expect(await fs.pathExists(join(root, '.ccg'))).toBe(false)
  })

  it.each(['startup', 'resume', 'clear', 'compact', 'fork'])(
    'restores YOLO planning and task authority on %s',
    async (source) => {
      const root = await createProject()
      startTask(root, 'planning-task')
      const before = resolve(root)
      const output = hookOutput(
        runHook(root, 'session-start.js', {
          cwd: root,
          source,
          permission_mode: 'bypassPermissions',
        })
      )
      expect(output.additionalContext).toContain('YOLO: use CCG planning')
      expect(output.additionalContext).toContain('Complete planning-task')
      expect(Buffer.byteLength(output.additionalContext as string)).toBeLessThanOrEqual(32 * 1024)
      expect(resolve(root)).toEqual(before)
    }
  )

  it('refreshes the policy with task requirements and leaves normal tools available after denial', async () => {
    const root = await createProject()
    startTask(root, 'planning-task')
    const before = resolve(root)
    const prompt = hookOutput(
      runHook(root, 'workflow-state.js', {
        cwd: root,
        hook_event_name: 'UserPromptSubmit',
        permission_mode: 'bypassPermissions',
      })
    )
    expect(prompt.additionalContext).toContain('<ccg-planning-policy>')
    expect(prompt.additionalContext).toContain('Complete planning-task')
    expect(hookOutput(enterPlan(root, 'bypassPermissions')).permissionDecision).toBe('deny')
    for (const [tool, input] of [
      ['Bash', { command: 'true' }],
      ['Edit', { file_path: 'example.txt', old_string: 'before', new_string: 'after' }],
      ['Write', { file_path: 'example.txt', content: 'value' }],
    ] as const) {
      const output = hookOutput(
        runHook(root, 'subagent-context.js', {
          cwd: root,
          tool_name: tool,
          tool_input: input,
          permission_mode: 'bypassPermissions',
        })
      )
      expect(output.permissionDecision).toBeUndefined()
      expect(output.updatedInput).toBeUndefined()
      expect(output.additionalContext).toContain('planning-task')
    }
    const agent = hookOutput(
      runHook(root, 'subagent-context.js', {
        cwd: root,
        tool_name: 'Agent',
        tool_input: { prompt: 'CCG_ROLE: research\nRead the existing contract' },
        permission_mode: 'bypassPermissions',
      })
    )
    expect(agent.permissionDecision).toBeUndefined()
    expect(agent.updatedInput).toMatchObject({ prompt: expect.stringContaining('Complete planning-task') })
    expect(resolve(root)).toEqual(before)
  })

  it.each(otherModes.map((mode) => [mode]))(
    'keeps taskless prompt behavior for other or missing modes: %j',
    async (mode) => {
      const root = await createProject()
      const result = runHook(root, 'workflow-state.js', {
        cwd: root,
        hook_event_name: 'UserPromptSubmit',
        permission_mode: mode,
      })
      expect(result.status).toBe(0)
      expect(result.stderr).toBe('')
      expect(result.stdout).toBe('')
    }
  )
})
