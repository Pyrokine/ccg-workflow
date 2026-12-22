import fs from 'fs-extra'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { describe, expect, it, vi } from 'vitest'
import type { JsonObject } from './task-state-fixtures'
import {
  CODEX_SESSION_KEY,
  createProject,
  currentExpected,
  DEFAULT_SESSION_ID,
  DEFAULT_SESSION_KEY,
  expectFailure,
  expectSuccess,
  finishActive,
  git,
  hookOutput,
  hooksDir,
  installCodexHookRuntime,
  resolve,
  runCodexHook,
  runController,
  runHook,
  startTask,
  taskInput,
} from './task-state-fixtures'

const require = createRequire(import.meta.url)

async function registry(root: string, sources: JsonObject[], local = false) {
  await fs.outputJson(join(root, local ? '.context/current/project.json' : '.context/project.json'), {
    schemaVersion: 1,
    sources,
  })
}

function inspected(root: string): JsonObject[] {
  return expectSuccess(runController(root, 'inspect-documents')).documents as JsonObject[]
}

function finishDocuments(root: string, documentEvidence: JsonObject[]) {
  return runController(root, 'finish', {
    expected: currentExpected(root, true),
    status: 'completed',
    documentEvidence,
  })
}

function evidence(document: JsonObject, outcome = 'updated'): JsonObject {
  return {
    ...(document.source ? { source: document.source } : { path: document.path }),
    section: document.section,
    version: document.version,
    outcome,
    evidence: 'Read the complete formal section and checked the declared criteria',
  }
}

function registerWork(root: string, workId: string) {
  return expectSuccess(
    runController(root, 'register-work', {
      expected: currentExpected(root, true),
      workId,
      responsibility: 'Check source contract',
      callId: `intent-${workId}`,
      intentRef: `dispatch:${workId}`,
    })
  ).work as JsonObject
}

function target(work: JsonObject) {
  return { taskId: work.taskId, workId: work.id, runId: work.currentRunId }
}

describe('project rules and document obligations', () => {
  it('loads project rule text before task creation and preserves taskless state', async () => {
    const root = await createProject()
    await fs.outputFile(join(root, '.context/prefs/workflow.md'), '# Workflow\n\nKeep the formal ledger current.\n')
    for (const hook of ['session-start.js', 'workflow-state.js']) {
      const output = hookOutput(runHook(root, hook, { cwd: root, source: 'compact' }))
      expect(output.additionalContext).toContain('Keep the formal ledger current')
    }
    expect(resolve(root)).toMatchObject({ kind: 'none', activeTaskId: null })
    expect(await fs.pathExists(join(root, '.ccg/state.json'))).toBe(false)
    const output = hookOutput(
      runHook(root, 'subagent-context.js', {
        cwd: root,
        tool_name: 'Agent',
        tool_input: { prompt: 'Inspect the project', description: 'Inspect' },
      })
    )
    expect((output.updatedInput as JsonObject).prompt).toContain('Keep the formal ledger current')
  })

  it('refreshes taskless ordinary tools after rule changes and deduplicates unchanged project text', async () => {
    const root = await createProject()
    const file = join(root, '.context/prefs/workflow.md')
    await fs.outputFile(file, '# Workflow\n\nOriginal taskless project rule\n')
    const input = { cwd: root, tool_name: 'Bash', tool_input: { command: 'git status --short' } }
    expect(hookOutput(runHook(root, 'subagent-context.js', input)).additionalContext).toContain(
      'Original taskless project rule'
    )
    const repeated = runHook(root, 'subagent-context.js', input).output.hookSpecificOutput as JsonObject | undefined
    expect(repeated?.additionalContext || '').not.toContain('Original taskless project rule')
    for (const tool_name of ['Bash', 'Edit', 'Write']) {
      await fs.writeFile(file, `# Workflow\n\nChanged taskless project rule for ${tool_name}\n`)
      const output = hookOutput(runHook(root, 'subagent-context.js', { ...input, tool_name }))
      expect(output.additionalContext).toContain(`Changed taskless project rule for ${tool_name}`)
    }
    expect(resolve(root).activeTaskId).toBeNull()
    expect(await fs.pathExists(join(root, '.ccg/state.json'))).toBe(false)
    expect(git(root, ['status', '--porcelain', '--', '.ccg'])).toBe('')
  })

  it('rejects a truncated formal source before treating an unread section as a new document', async () => {
    const root = await createProject()
    await fs.outputFile(
      join(root, 'docs/large-ledger.md'),
      '# Ledger\n' + 'x'.repeat(4 * 1024 * 1024) + '\n## Current\n\nAlready recorded\n'
    )
    expectFailure(
      runController(root, 'start', {
        expected: currentExpected(root),
        mode: 'activate',
        task: taskInput('large-source', {
          documentUpdates: [
            { path: 'docs/large-ledger.md', section: 'Current', expectation: 'Update the formal current record' },
          ],
        }),
        requirements: '# Requirements\nUpdate the formal record\n',
      }),
      'SPEC_SOURCE_TOO_LARGE'
    )
    expect(resolve(root).activeTaskId).toBeNull()
    expect(await fs.pathExists(join(root, '.ccg/tasks/large-source/task.json'))).toBe(false)
  })

  it('provides reference-only project discovery without reading unselected bodies', async () => {
    const root = await createProject()
    await registry(root, [
      {
        id: 'project-guide',
        kind: 'reference',
        path: 'docs/integration.md',
        section: 'Shared rules',
        purpose: 'Project maintenance guide',
      },
    ])
    const output = hookOutput(runHook(root, 'workflow-state.js', { cwd: root }))
    expect(output.additionalContext).toContain('Project source: project-guide')
    expect(output.additionalContext).not.toContain('Only module-alpha merges')
    expect(resolve(root).activeTaskId).toBeNull()
  })

  it('injects project bodies into serial and each parallel wrapper request without creating a task', async () => {
    const root = await createProject()
    await fs.outputFile(join(root, '.context/prefs/workflow.md'), '# Workflow\n\nPreserve the formal project ledger\n')
    for (const parallel of [false, true]) {
      const bodies = parallel
        ? ['first', 'second']
            .map(
              (id) => `---TASK---\nid: ${id}\nworkdir: ${root}\n---CONTENT---\nCCG_ROLE: implement\nInspect the project`
            )
            .join('\n')
        : 'CCG_ROLE: implement\nInspect the project'
      const command = `codeagent-wrapper ${parallel ? '--parallel ' : ''}- "${root}" <<'CCG_EOF'\n${bodies}\nCCG_EOF`
      const output = hookOutput(
        runHook(root, 'subagent-context.js', { cwd: root, tool_name: 'Bash', tool_input: { command } })
      )
      expect(output.permissionDecision).toBeUndefined()
      expect(
        ((output.updatedInput as JsonObject).command as string).match(/Preserve the formal project ledger/g)
      ).toHaveLength(parallel ? 2 : 1)
    }
    expect(resolve(root).activeTaskId).toBeNull()
    expect(await fs.pathExists(join(root, '.ccg/state.json'))).toBe(false)
  })

  it('rejects a taskless dispatch when complete escaped project rules exceed the context budget', async () => {
    const root = await createProject()
    const sources = []
    for (const id of ['first', 'second', 'third']) {
      await fs.outputFile(join(root, `docs/${id}.md`), '# Rule\n' + '&'.repeat(3000))
      sources.push({ id, kind: 'rule', path: `docs/${id}.md`, purpose: 'Required project constraints' })
    }
    await registry(root, sources)
    const output = hookOutput(
      runHook(root, 'subagent-context.js', {
        cwd: root,
        tool_name: 'Agent',
        tool_input: { prompt: 'Inspect', description: 'Inspect' },
      })
    )
    expect(output.permissionDecision).toBe('deny')
    expect(output.permissionDecisionReason).toContain('PROJECT_CONTEXT_TOO_LARGE')
    expect(output.updatedInput).toBeUndefined()
  })

  it('selects registered rules by task domain and role and resolves references explicitly', async () => {
    const root = await createProject()
    await registry(root, [
      { id: 'shared', kind: 'rule', path: 'docs/integration.md', section: 'Shared rules', purpose: 'Common rules' },
      {
        id: 'review',
        kind: 'rule',
        path: 'docs/integration.md',
        section: 'Review rules',
        purpose: 'Review checks',
        roles: ['review'],
        domains: ['test'],
      },
      {
        id: 'implementation',
        kind: 'reference',
        path: 'docs/integration.md',
        section: 'Implementation rules',
        purpose: 'Detailed implementation',
      },
    ])
    startTask(root, 'scoped-project', 'activate', { contextRefs: ['implementation'] })
    const snapshot = expectSuccess(
      runController(root, 'snapshot', undefined, ['--mode', 'agent', '--role', 'implement'])
    )
    const project = snapshot.projectContext as { rules: Array<{ content: string }> }
    expect(project.rules.map((rule) => rule.content).join('\n')).toContain('module-beta is referenced')
    expect(project.rules.map((rule) => rule.content).join('\n')).not.toContain('Reject any plan')
    expect((resolve(root).task as JsonObject).schemaVersion).toBe(2)
    const review = expectSuccess(runController(root, 'snapshot', undefined, ['--mode', 'agent', '--role', 'review']))
    expect(JSON.stringify(review.projectContext)).toContain('Reject any plan')
    expect(snapshot.inputBasis).toBe(review.inputBasis)
    expect(snapshot.totalBytes as number).toBeGreaterThan(
      (snapshot.documents as { requirements: string }).requirements.length
    )
  })

  it('refreshes project text and work applicability without a task revision change', async () => {
    const root = await createProject()
    const file = join(root, '.context/prefs/workflow.md')
    await fs.outputFile(file, '# Workflow\n\nOriginal project contract\n')
    startTask(root, 'live-project')
    const work = registerWork(root, 'project-reader')
    const input = { cwd: root, tool_name: 'Bash', tool_input: { command: 'git status --short' } }
    const first = hookOutput(runHook(root, 'subagent-context.js', input))
    expect(first.additionalContext).toContain('Original project contract')
    const second = hookOutput(runHook(root, 'subagent-context.js', input))
    expect(second.additionalContext).not.toContain('Original project contract')
    await fs.writeFile(file, '# Workflow\n\nChanged project contract\n')
    const third = hookOutput(runHook(root, 'subagent-context.js', input))
    expect(third.additionalContext).toContain('Changed project contract')
    const snapshot = expectSuccess(runController(root, 'snapshot', undefined, ['--mode', 'agent']))
    expect(snapshot.inputBasis).not.toBe(work.inputBasis)
    expect(snapshot.workIndex).toEqual(
      expect.arrayContaining([expect.objectContaining({ applicability: 'requirements-changed' })])
    )
    expect(resolve(root).taskRevision).toBe(1)
  })

  it('reads only locally approved external Markdown sections and rejects tracked external registries', async () => {
    const root = await createProject()
    const external = await createProject()
    const path = join(external, 'docs/integration.md')
    const source = {
      id: 'external-contract',
      path,
      section: 'Shared rules',
      purpose: 'External contract',
      kind: 'rule',
      external: true,
    }
    await registry(root, [source])
    const invalid = runController(root, 'start', {
      expected: currentExpected(root),
      mode: 'activate',
      task: taskInput('invalid-external'),
      requirements: '# Task\n',
    })
    expectFailure(invalid, 'PROJECT_CONTEXT_INVALID')
    await fs.remove(join(root, '.context/project.json'))
    await registry(root, [source], true)
    startTask(root, 'external-contract')
    const context = hookOutput(runHook(root, 'session-start.js', { cwd: root })).additionalContext
    expect(context).toContain('Only module-alpha merges')
    expect(context).not.toContain('Reject any plan')
    git(root, ['add', '-f', '.context/current/project.json'])
    const rejected = expectSuccess(runController(root, 'snapshot', undefined, ['--mode', 'session']))
    expect(rejected).toMatchObject({ kind: 'invalid', code: 'PROJECT_CONTEXT_INVALID' })
  })

  it('rejects path escapes, symlinks, duplicate headings and incomplete mandatory context', async () => {
    const root = await createProject()
    startTask(root, 'invalid-sources')
    const cases: Array<{ path: string; section?: string; content?: string }> = [
      { path: '../outside.md' },
      { path: 'package.json' },
      { path: 'docs/duplicate.md', section: 'Rules', content: '# Rules\nfirst\n# Rules\nsecond\n' },
      { path: 'docs/large.md', content: '# Rules\n' + '&'.repeat(9000) },
    ]
    for (const entry of cases) {
      if (entry.content) {
        await fs.outputFile(join(root, entry.path), entry.content)
      }
      await registry(root, [
        {
          id: 'invalid',
          kind: 'rule',
          purpose: 'Required rules',
          path: entry.path,
          ...(entry.section ? { section: entry.section } : {}),
        },
      ])
      const output = hookOutput(
        runHook(root, 'subagent-context.js', {
          cwd: root,
          tool_name: 'Agent',
          tool_use_id: `call-${cases.indexOf(entry)}`,
          tool_input: { prompt: 'Check', description: 'Check' },
        })
      )
      expect(output.permissionDecision).toBe('deny')
    }
    await fs.symlink(join(root, 'docs/integration.md'), join(root, 'docs/linked.md'))
    await registry(root, [{ id: 'linked', kind: 'rule', path: 'docs/linked.md', purpose: 'Reject link' }])
    expect(expectSuccess(runController(root, 'snapshot', undefined, ['--mode', 'session']))).toMatchObject({
      kind: 'invalid',
      code: 'PATH_INVALID',
    })
  })

  it('requires changes to the declared formal section, current receipts and actual criteria', async () => {
    const root = await createProject()
    const file = join(root, 'docs/status.md')
    await fs.outputFile(file, '# Status\n\n## Current\n\nold\n\n## Other\n\nold\n')
    startTask(root, 'formal-update', 'activate', {
      documentUpdates: [
        {
          path: 'docs/status.md',
          section: 'Current',
          expectation: 'Record release-x and its pending items',
          requiredText: ['release-x', 'pending'],
        },
      ],
    })
    expectFailure(finishDocuments(root, []), 'DOCUMENT_UPDATE_PENDING')
    await fs.outputFile(join(root, 'draft.md'), '# Current\nrelease-x pending\n')
    let doc = inspected(root)[0]
    expectFailure(finishDocuments(root, [evidence(doc)]), 'DOCUMENT_REQUIREMENT_UNMET')
    await fs.writeFile(file, '# Status\n\n## Current\n\nold\n\n## Other\n\nrelease-x pending\n')
    doc = inspected(root)[0]
    expectFailure(finishDocuments(root, [evidence(doc)]), 'DOCUMENT_REQUIREMENT_UNMET')
    await fs.writeFile(file, '# Status\n\n## Current\n\nrelease-x pending\n\n## Other\n\nold\n')
    doc = inspected(root)[0]
    await fs.writeFile(file, '# Status\n\n## Current\n\nrelease-x pending with evidence\n')
    expectFailure(finishDocuments(root, [evidence(doc)]), 'DOCUMENT_EVIDENCE_STALE')
    doc = inspected(root)[0]
    expectSuccess(finishDocuments(root, [evidence(doc)]))
    expect((await fs.readJson(join(root, '.ccg/tasks/formal-update/task.json'))).documentChecks[0]).toMatchObject({
      outcome: 'updated',
      version: doc.version,
    })
  })

  it('accepts a reviewed current document without rewriting it and an already satisfied unchanged update', async () => {
    const root = await createProject()
    const file = join(root, 'docs/integration.md')
    const before = await fs.readFile(file, 'utf8')
    startTask(root, 'read-only-project', 'activate', {
      documentUpdates: [
        {
          path: 'docs/integration.md',
          section: 'Shared rules',
          expectation: 'Review current contract',
          mode: 'review',
        },
      ],
    })
    const taskPath = join(root, '.ccg/tasks/read-only-project/task.json')
    const taskBefore = await fs.readFile(taskPath, 'utf8')
    const doc = inspected(root)[0]
    expect(await fs.readFile(taskPath, 'utf8')).toBe(taskBefore)
    expectSuccess(finishDocuments(root, [evidence(doc, 'reviewed')]))
    expect(await fs.readFile(file, 'utf8')).toBe(before)
    startTask(root, 'already-current', 'activate', {
      documentUpdates: [
        {
          path: 'docs/integration.md',
          section: 'Shared rules',
          expectation: 'Ensure current rule is preserved',
          requiredText: ['Only module-alpha merges.'],
        },
      ],
    })
    const current = inspected(root)[0]
    expectFailure(finishDocuments(root, [evidence(current)]), 'DOCUMENT_NOT_UPDATED')
    expectSuccess(
      finishDocuments(root, [
        { ...evidence(current, 'unchanged'), reason: 'The current formal section already satisfies the required text' },
      ])
    )
  })

  it('supports a new section in a large external ledger while preserving the rest of the file', async () => {
    const root = await createProject()
    const external = await createProject()
    const file = join(external, 'docs/ledger.md')
    const prefix = '# Ledger\n\n' + 'Historical record\n'.repeat(22000)
    await fs.writeFile(file, prefix)
    await registry(
      root,
      [{ id: 'ledger', kind: 'reference', path: file, purpose: 'Formal ledger', external: true }],
      true
    )
    startTask(root, 'new-section', 'activate', {
      documentUpdates: [
        { source: 'ledger', section: 'New release', expectation: 'Record current review', requiredText: ['pending'] },
      ],
    })
    await fs.appendFile(file, '\n## New release\n\npending\n')
    const doc = inspected(root)[0]
    expect(doc.content).toContain('pending')
    expectSuccess(finishDocuments(root, [evidence(doc)]))
    expect((await fs.readFile(file, 'utf8')).startsWith(prefix)).toBe(true)
  })

  it('requires every target and preserves cancellation when a registered source disappears', async () => {
    const root = await createProject()
    startTask(root, 'multiple-documents', 'activate', {
      documentUpdates: [
        { path: 'docs/integration.md', section: 'Shared rules', expectation: 'Inspect rules', mode: 'review' },
        { path: 'docs/integration.md', section: 'Review rules', expectation: 'Inspect review rules', mode: 'review' },
      ],
    })
    const documents = inspected(root)
    expectFailure(finishDocuments(root, [evidence(documents[0], 'reviewed')]), 'DOCUMENT_UPDATE_PENDING')
    await fs.remove(join(root, 'docs/integration.md'))
    expect((finishActive(root, 'cancelled').task as JsonObject).status).toBe('cancelled')
  })

  it('propagates the new fields through checkpoint while preserving existing task behavior', async () => {
    const root = await createProject()
    startTask(root, 'old-task')
    expect((resolve(root).task as JsonObject).schemaVersion).toBe(1)
    expectSuccess(
      runController(root, 'checkpoint', {
        expected: currentExpected(root, true),
        currentPhase: 'review',
        nextAction: 'Inspect formal rule',
        gate: null,
        documentUpdates: [
          { path: 'docs/integration.md', section: 'Shared rules', expectation: 'Inspect formal rule', mode: 'review' },
        ],
      })
    )
    expect((resolve(root).task as JsonObject).schemaVersion).toBe(2)
    expectSuccess(
      runController(root, 'checkpoint', {
        expected: currentExpected(root, true),
        currentPhase: 'verification',
        nextAction: 'Finish document review',
        gate: null,
      })
    )
    expect((resolve(root).task as JsonObject).schemaVersion).toBe(2)
    expect(
      (expectSuccess(finishDocuments(root, [evidence(inspected(root)[0], 'reviewed')])).task as JsonObject)
        .schemaVersion
    ).toBe(2)
    startTask(root, 'unmodified-legacy-contract')
    expect((finishActive(root).task as JsonObject).status).toBe('completed')
  })

  it('passes project rules through an executed Workflow prompt and associates multiple child identities with the source', async () => {
    const root = await createProject()
    await fs.outputFile(join(root, '.context/prefs/workflow.md'), '# Workflow\n\nCurrent project rule\n')
    startTask(root, 'workflow-original')
    const work = registerWork(root, 'workflow-owner')
    startTask(root, 'different-foreground', 'replace')
    const script =
      'export const meta = {name:"fixture",description:"fixture"}; return await agent(args.ccgContext.prompt + "\\nCheck source", {});'
    const launch = hookOutput(
      runHook(root, 'subagent-context.js', {
        cwd: root,
        tool_name: 'Workflow',
        tool_use_id: 'project-workflow-call',
        tool_input: { script, args: { custom: ['preserved'], ccgWork: target(work) } },
      })
    )
    const updated = launch.updatedInput as { script: string; args: JsonObject }
    expect(updated.script).toBe(script)
    expect(updated.args.custom).toEqual(['preserved'])
    const prompts: string[] = []
    await runInNewContext(`(async () => { ${updated.script.replace('export const meta', 'const meta')} })()`, {
      args: updated.args,
      agent: async (prompt: string) => {
        prompts.push(prompt)
        return 'reviewed'
      },
    })
    expect(prompts[0]).toContain('Current project rule')
    expect(prompts[0]).toContain('Complete workflow-original')
    expect(prompts[0]).not.toContain('Complete different-foreground')
    const transcript = join(root, 'host', `${DEFAULT_SESSION_ID}.jsonl`)
    await fs.outputFile(
      join(transcript.slice(0, -6), 'subagents/workflows/wf_project_fixture/journal.jsonl'),
      ['child-one', 'child-two']
        .map((agentId) => `${JSON.stringify({ type: 'started', key: agentId, agentId })}\n`)
        .join('')
    )
    hookOutput(
      runHook(root, 'workflow-state.js', {
        cwd: root,
        hook_event_name: 'PostToolUse',
        transcript_path: transcript,
        tool_name: 'Workflow',
        tool_use_id: 'project-workflow-call',
        tool_response: 'Workflow launched in background. Task ID: task-project-fixture\nRun ID: wf_project_fixture',
      })
    )
    for (const agent of ['child-one', 'child-two']) {
      const output = hookOutput(
        runHook(root, 'workflow-state.js', {
          cwd: root,
          transcript_path: transcript,
          hook_event_name: 'SubagentStart',
          agent_id: agent,
        })
      )
      expect(output.additionalContext).toContain('Complete workflow-original')
      expect(output.additionalContext).not.toContain('WORK_ASSOCIATION_REQUIRED')
    }
    const record = await fs.readJson(join(root, '.ccg/tasks/workflow-original/work/workflow-owner.json'))
    expect(record.runs[0]).toMatchObject({
      status: 'running',
      agentIds: ['child-one', 'child-two'],
      stopConfirmation: null,
    })
    expect(resolve(root).activeTaskId).toBe('different-foreground')
  })

  it('includes project text in the installed Codex consumer with and without an active task', async () => {
    const root = await createProject()
    const runtime = await installCodexHookRuntime()
    await fs.outputFile(join(root, '.context/prefs/workflow.md'), '# Project\n\nCodex project obligation\n')
    expect(hookOutput(runCodexHook(root, runtime)).additionalContext).toContain('Codex project obligation')
    startTask(root, 'codex-project', 'activate', { contextRefs: [] }, CODEX_SESSION_KEY)
    expect(hookOutput(runCodexHook(root, runtime)).additionalContext).toContain('Codex project obligation')
  })

  it('rejects an opened-file replacement instead of reading a substituted target', async () => {
    const root = await createProject()
    const file = join(root, 'docs/integration.md')
    const other = join(root, 'docs/replacement.md')
    await fs.writeFile(other, '# Replacement\n')
    const nodeFs = require('fs') as typeof import('node:fs')
    const originalOpen = nodeFs.openSync
    const open = vi.spyOn(nodeFs, 'openSync').mockImplementation(((
      targetPath: fs.PathLike,
      flags: string | number,
      mode?: fs.Mode
    ) => {
      if (String(targetPath) === file) {
        nodeFs.renameSync(file, join(root, 'docs/saved.md'))
        nodeFs.symlinkSync(other, file)
      }
      return originalOpen(targetPath, flags, mode)
    }) as typeof nodeFs.openSync)
    try {
      const { readFileBounded } = require(join(hooksDir, 'task-utils.js')) as {
        readFileBounded: (path: string, size: number) => { ok: boolean }
      }
      expect(readFileBounded(file, 8192).ok).toBe(false)
    } finally {
      open.mockRestore()
    }
  })
})

const deliveryContract = {
  version: 1,
  objective: 'Deliver the complete requested behavior and supporting analysis',
  acceptance: [
    {
      id: 'behavior',
      target: 'public behavior across the declared scope',
      expectation: 'Verify the requested behavior',
    },
    {
      id: 'analysis',
      target: 'the complete source analysis',
      expectation: 'Explain the result using the source evidence',
    },
  ],
}
const deliveryInputs = { behavior: 'candidate:A; data:fixture-1; args:default', analysis: 'sources:A; query:all' }

function deliverySnapshot(root: string) {
  return expectSuccess(runController(root, 'snapshot', undefined, ['--mode', 'session', '--role', 'all']))
}

function deliveryEvidence(snapshot: JsonObject, reference: string): JsonObject[] {
  return (snapshot.acceptance as JsonObject[]).map((item) => ({
    criterionId: item.id,
    target: item.target,
    inputBasis: item.inputBasis,
    inputBaseline: item.inputBaseline,
    outcome: 'passed',
    reference,
  }))
}

function checkpointDelivery(root: string, patch: JsonObject = {}) {
  return runController(root, 'checkpoint', {
    expected: currentExpected(root, true),
    currentPhase: 'implementation',
    nextAction: 'Continue the complete requested deliverable',
    gate: null,
    ...patch,
  })
}

function deliveryArtifact(root: string, name = 'validation.md') {
  return expectSuccess(
    runController(root, 'write-artifact', {
      expected: currentExpected(root, true),
      kind: 'research',
      name,
      summary: 'Source-backed behavior and analysis evidence',
      content: '# Evidence\n\nActual fixture results\n',
    })
  ).path as string
}

function finishDelivery(root: string, acceptanceEvidence?: JsonObject[]) {
  return runController(root, 'finish', {
    expected: currentExpected(root, true),
    status: 'completed',
    ...(acceptanceEvidence === undefined ? {} : { acceptanceEvidence }),
  })
}

describe('optional delivery contracts and acceptance evidence', () => {
  it.each(['contextRefs', 'documentUpdates', 'decisionRequest', 'decisionContext'])(
    'keeps schema 4 when first enabling a contract together with %s',
    async (field) => {
      const root = await createProject()
      startTask(root, 'delivery-task')
      const decisionRequest = {
        questions: [
          {
            question: 'Which source should the validation use?',
            basis: 'Follow the linked specification.',
            change: 'The user must select the source.',
          },
        ],
      }
      let patch: JsonObject = { [field]: [] }
      if (field === 'decisionRequest') {
        patch = { decisionRequest, gate: 'user_approval_required' }
      } else if (field === 'decisionContext') {
        expectSuccess(checkpointDelivery(root, { decisionRequest, gate: 'user_approval_required' }))
        const task = resolve(root).task as { decisionContext: { revision: number } }
        patch = {
          gate: 'user_approval_required:contract-question',
          decisionContext: {
            revision: task.decisionContext.revision,
            sessionKey: DEFAULT_SESSION_KEY,
            callId: 'contract-question',
          },
        }
      }
      const updated = expectSuccess(
        checkpointDelivery(root, {
          ...patch,
          contract: deliveryContract,
          inputBaseline: deliveryInputs,
        })
      )
      const current = resolve(root)
      expect({
        schema: (updated.task as JsonObject).schemaVersion,
        readKind: current.kind,
        readCode: current.code,
      }).toEqual({ schema: 4, readKind: 'active', readCode: undefined })
      expect(deliverySnapshot(root).task).toMatchObject({ contractOrigin: deliveryContract })
    }
  )

  it.each(['start', 'checkpoint'])(
    'preserves a usable task when %s receives an XML-heavy contract within field limits',
    async (operation) => {
      const root = await createProject()
      if (operation === 'checkpoint') {
        startTask(root, 'delivery-task')
      }
      const expected = currentExpected(root, operation === 'checkpoint')
      const contract = {
        version: 1,
        objective: '&'.repeat(2048),
        acceptance: [
          { id: 'complete', target: '&'.repeat(1024), expectation: '&'.repeat(2048) },
          { id: 'analysis', target: '&'.repeat(1024), expectation: '&'.repeat(1500) },
        ],
      }
      expect(Buffer.byteLength(JSON.stringify(contract))).toBeLessThan(8192)
      const result =
        operation === 'start'
          ? runController(root, 'start', {
              expected,
              mode: 'activate',
              task: taskInput('delivery-task', { contract }),
              requirements: '# Task\n',
            })
          : checkpointDelivery(root, { contract })
      if (result.output.ok === false) {
        expect(result.output.code).toMatch(/^(?:TASK_CONTRACT_INVALID|TASK_CONTEXT_TOO_LARGE)$/)
        expect(currentExpected(root, operation === 'checkpoint')).toEqual(expected)
        if (operation === 'start') {
          expect(await fs.pathExists(join(root, '.ccg/tasks/delivery-task'))).toBe(false)
        }
        return
      }
      expectSuccess(result)
      for (const mode of ['session', 'authority', 'agent']) {
        const snapshot = expectSuccess(runController(root, 'snapshot', undefined, ['--mode', mode, '--role', 'all']))
        expect({ mode, kind: snapshot.kind, code: snapshot.code }).toEqual({ mode, kind: 'ok', code: undefined })
      }
      const restored = hookOutput(runHook(root, 'session-start.js', { cwd: root, source: 'compact' }))
      expect(restored.additionalContext).not.toContain('TASK_CONTEXT_TOO_LARGE')
    }
  )

  it('preserves usable snapshots after changing an XML-heavy original contract', async () => {
    const root = await createProject()
    const contract = {
      version: 1,
      objective: '&'.repeat(2048),
      acceptance: [{ id: 'complete', target: '&'.repeat(1024), expectation: '&'.repeat(2048) }],
    }
    const beforeStart = currentExpected(root)
    const started = runController(root, 'start', {
      expected: beforeStart,
      mode: 'activate',
      task: taskInput('delivery-task', { contract }),
      requirements: '# Task\n',
    })
    if (started.output.ok === false) {
      expect(started.output.code).toMatch(/^(?:TASK_CONTRACT_INVALID|TASK_CONTEXT_TOO_LARGE)$/)
      expect(currentExpected(root)).toEqual(beforeStart)
      return
    }
    expectSuccess(started)
    const beforeChange = currentExpected(root, true)
    const changed = checkpointDelivery(root, {
      contract: { ...contract, objective: `Current goal ${'&'.repeat(2000)}` },
      contractChange: { reference: 'user-message:changed-goal', reason: 'The user changed the requested result' },
    })
    if (changed.output.ok === false) {
      expect(changed.output.code).toMatch(/^(?:TASK_CONTRACT_INVALID|TASK_CONTEXT_TOO_LARGE)$/)
      expect(currentExpected(root, true)).toEqual(beforeChange)
    } else {
      expectSuccess(changed)
    }
    for (const mode of ['session', 'authority', 'agent']) {
      const snapshot = expectSuccess(runController(root, 'snapshot', undefined, ['--mode', mode, '--role', 'all']))
      expect({ mode, kind: snapshot.kind, code: snapshot.code }).toEqual({ mode, kind: 'ok', code: undefined })
      expect((snapshot.task as JsonObject).contractOrigin).toEqual(contract)
    }
  })

  it.each(['update-requirements', 'link-spec'])(
    'checks the complete delivery context before writing %s',
    async (operation) => {
      const root = await createProject()
      startTask(root, 'delivery-task', 'activate', {
        contract: {
          version: 1,
          objective: '&'.repeat(2048),
          acceptance: [{ id: 'complete', target: '&'.repeat(1024), expectation: '&'.repeat(2048) }],
        },
      })
      const before = await fs.readFile(join(root, '.ccg/tasks/delivery-task/requirements.md'), 'utf8')
      const specRef = { path: 'docs/capacity.md', section: 'First', purpose: 'Validate the declared source' }
      if (operation === 'link-spec') {
        await fs.writeFile(
          join(root, 'docs/capacity.md'),
          `# Capacity\n\n## First\n\n${'s'.repeat(3500)}\n\n## Second\n\n${'s'.repeat(3500)}\n`
        )
        git(root, ['add', 'docs/capacity.md'])
        const linked = runController(root, 'link-spec', { expected: currentExpected(root, true), specRef })
        expect(linked.status, linked.stdout).toBe(0)
      }
      const expected = currentExpected(root, true)
      const rejected =
        operation === 'update-requirements'
          ? runController(root, operation, { expected, content: 'x'.repeat(7500) })
          : runController(root, operation, { expected, specRef: { ...specRef, section: 'Second' } })
      expectFailure(rejected, 'TASK_CONTEXT_TOO_LARGE')
      expect(currentExpected(root, true)).toEqual(expected)
      expect(await fs.readFile(join(root, '.ccg/tasks/delivery-task/requirements.md'), 'utf8')).toBe(before)
      expect(await fs.pathExists(join(root, '.ccg/transaction.json'))).toBe(false)
      if (operation === 'link-spec') {
        expect((resolve(root).task as { specRefs: JsonObject[] }).specRefs).toEqual([specRef])
        expectSuccess(
          runController(root, 'unlink-spec', {
            expected,
            path: specRef.path,
            section: specRef.section,
          })
        )
      }
      expect(deliverySnapshot(root).kind).toBe('ok')
    }
  )

  it.each(['guided-develop', 'smart-debug', 'deep-research'])(
    'requires complete current evidence through the real %s task entry',
    async (strategy) => {
      const root = await createProject()
      const started = startTask(root, 'delivery-task', 'activate', {
        strategy,
        contract: deliveryContract,
        inputBaseline: deliveryInputs,
      })
      expect(started.task).toMatchObject({ schemaVersion: 4, contractOrigin: deliveryContract })
      expectFailure(finishDelivery(root), 'ACCEPTANCE_PENDING')
      const before = deliverySnapshot(root)
      const report = deliveryArtifact(root)
      const records = deliveryEvidence(before, report)
      expectFailure(finishDelivery(root, [records[0]]), 'ACCEPTANCE_PENDING')
      expectFailure(
        finishDelivery(root, [{ ...records[0], target: 'an easier local diagnostic' }, records[1]]),
        'ACCEPTANCE_TARGET_CHANGED'
      )
      expectFailure(
        finishDelivery(
          root,
          records.map((item) => ({ ...item, reference: 'invented:passed' }))
        ),
        'ACCEPTANCE_REFERENCE_UNAVAILABLE'
      )
      const result = expectSuccess(finishDelivery(root, records))
      expect(result.task).toMatchObject({ status: 'completed', acceptanceChecks: records })
    }
  )

  it('records failed and unverified evidence and keeps the task open', async () => {
    const root = await createProject()
    startTask(root, 'delivery-task', 'activate', { contract: deliveryContract, inputBaseline: deliveryInputs })
    const records = deliveryEvidence(deliverySnapshot(root), 'diagnostic:failure').map((item, index) => ({
      ...item,
      outcome: index ? 'unverified' : 'failed',
    }))
    expectSuccess(checkpointDelivery(root, { acceptanceEvidence: records }))
    expect((deliverySnapshot(root).acceptance as JsonObject[]).map((item) => item.outcome)).toEqual([
      'failed',
      'unverified',
    ])
    expectFailure(finishDelivery(root), 'ACCEPTANCE_PENDING')
    expect(resolve(root).task).toMatchObject({ status: 'open' })
  })

  it('preserves origin while requiring an explicit trace for changed goals or acceptance', async () => {
    const root = await createProject()
    startTask(root, 'delivery-task', 'activate', { contract: deliveryContract, inputBaseline: deliveryInputs })
    const changed = { ...deliveryContract, objective: 'The user requested an updated complete result' }
    expectFailure(checkpointDelivery(root, { contract: changed }), 'TASK_CONTRACT_CHANGE_REQUIRED')
    expectSuccess(
      checkpointDelivery(root, {
        contract: changed,
        contractChange: {
          reference: 'user-message:changed-goal',
          reason: 'The current user request changes the result',
        },
      })
    )
    const task = resolve(root).task as JsonObject
    expect(task.contractOrigin).toEqual(deliveryContract)
    expect(task.contract).toEqual(changed)
    expect(task.contractChanges).toEqual([expect.objectContaining({ reference: 'user-message:changed-goal' })])
    expectFailure(checkpointDelivery(root, { contract: null }), 'TASK_CONTRACT_INVALID')
  })

  it('keeps progress and strategy changes independent from evidence applicability', async () => {
    const root = await createProject()
    startTask(root, 'delivery-task', 'activate', { contract: deliveryContract, inputBaseline: deliveryInputs })
    const report = deliveryArtifact(root)
    const before = deliverySnapshot(root)
    const records = deliveryEvidence(before, report)
    expectSuccess(checkpointDelivery(root, { acceptanceEvidence: records }))
    expectSuccess(
      checkpointDelivery(root, { strategy: 'refactor-safely', progress: '# Progress\n\nUse a different method\n' })
    )
    const after = deliverySnapshot(root)
    expect(after.inputBasis).toBe(before.inputBasis)
    expect((after.acceptance as JsonObject[]).map((item) => item.applicability)).toEqual(['current', 'current'])
    expectSuccess(finishDelivery(root))
  })

  it('invalidates only the criterion whose declared candidate, data or parameters changed', async () => {
    const root = await createProject()
    startTask(root, 'delivery-task', 'activate', { contract: deliveryContract, inputBaseline: deliveryInputs })
    const firstReport = deliveryArtifact(root)
    const first = deliverySnapshot(root)
    const records = deliveryEvidence(first, firstReport)
    expectSuccess(checkpointDelivery(root, { acceptanceEvidence: records }))
    expectSuccess(
      checkpointDelivery(root, {
        inputBaseline: { ...deliveryInputs, behavior: 'candidate:B; data:fixture-2; args:strict' },
      })
    )
    const updated = deliverySnapshot(root)
    expect(updated.inputBasis).toBe(first.inputBasis)
    expect((updated.acceptance as JsonObject[]).map((item) => item.applicability)).toEqual(['stale', 'current'])
    expectFailure(finishDelivery(root), 'ACCEPTANCE_INPUT_CHANGED')
    const wrongReport = deliveryEvidence(updated, firstReport)
    expectFailure(
      checkpointDelivery(root, { acceptanceEvidence: [wrongReport[0]] }),
      'ACCEPTANCE_REFERENCE_UNAVAILABLE'
    )
    const secondReport = deliveryArtifact(root, 'candidate-b.md')
    const replacement = deliveryEvidence(updated, secondReport)[0]
    expectSuccess(checkpointDelivery(root, { acceptanceEvidence: [replacement] }))
    expectSuccess(finishDelivery(root))
  })

  it('requires declared input identity and current available task artifacts', async () => {
    const root = await createProject()
    startTask(root, 'delivery-task', 'activate', { contract: deliveryContract })
    expectFailure(finishDelivery(root, deliveryEvidence(deliverySnapshot(root), 'unknown')), 'ACCEPTANCE_INPUT_CHANGED')
    expectSuccess(checkpointDelivery(root, { inputBaseline: deliveryInputs }))
    const report = deliveryArtifact(root)
    const records = deliveryEvidence(deliverySnapshot(root), report)
    await fs.remove(join(root, report))
    expectFailure(finishDelivery(root, records), 'ACCEPTANCE_REFERENCE_UNAVAILABLE')
  })

  it.each([
    { kind: 'unknown criterion', field: 'criterionId', value: 'unknown', code: 'ACCEPTANCE_EVIDENCE_INVALID' },
    { kind: 'different candidate', field: 'inputBaseline', value: 'candidate:B', code: 'ACCEPTANCE_INPUT_CHANGED' },
    { kind: 'outdated inputs', field: 'inputBasis', value: 'old-input-digest', code: 'ACCEPTANCE_EVIDENCE_STALE' },
    { kind: 'invented outcome', field: 'outcome', value: 'complete', code: 'ACCEPTANCE_EVIDENCE_INVALID' },
  ])('rejects $kind evidence without changing task state', async ({ field, value, code }) => {
    const root = await createProject()
    startTask(root, 'delivery-task', 'activate', { contract: deliveryContract, inputBaseline: deliveryInputs })
    const report = deliveryArtifact(root)
    const records = deliveryEvidence(deliverySnapshot(root), report)
    const expected = currentExpected(root, true)
    expectFailure(checkpointDelivery(root, { acceptanceEvidence: [{ ...records[0], [field]: value }] }), code)
    expect(currentExpected(root, true)).toEqual(expected)
    expect(await fs.pathExists(join(root, '.ccg/transaction.json'))).toBe(false)
    expectFailure(finishDelivery(root), 'ACCEPTANCE_PENDING')
    expectSuccess(finishDelivery(root, records))
  })

  it('rejects duplicate criteria and foreign task artifacts even when their inputs match', async () => {
    const root = await createProject()
    startTask(root, 'evidence-source', 'activate', {
      scope: 'Complete source behavior and analysis',
      contract: deliveryContract,
      inputBaseline: deliveryInputs,
    })
    const source = deliverySnapshot(root)
    const foreign = deliveryArtifact(root)
    expectSuccess(
      runController(root, 'start', {
        expected: currentExpected(root),
        mode: 'replace',
        task: taskInput('delivery-task', {
          scope: 'Complete source behavior and analysis',
          contract: deliveryContract,
          inputBaseline: deliveryInputs,
        }),
        requirements: (source.documents as { requirements: string }).requirements,
      })
    )
    const current = deliverySnapshot(root)
    expect(current.inputBasis).toBe(source.inputBasis)
    const records = deliveryEvidence(current, foreign)
    expectFailure(finishDelivery(root, records), 'ACCEPTANCE_REFERENCE_UNAVAILABLE')
    const own = deliveryEvidence(current, deliveryArtifact(root))
    expectFailure(checkpointDelivery(root, { acceptanceEvidence: [own[0], own[0]] }), 'ACCEPTANCE_EVIDENCE_INVALID')
    expectSuccess(finishDelivery(root, own))
  })

  it('invalidates source evidence when the declared delivery scope changes', async () => {
    const root = await createProject()
    startTask(root, 'delivery-task', 'activate', { contract: deliveryContract, inputBaseline: deliveryInputs })
    const previous = deliverySnapshot(root)
    const oldReport = deliveryArtifact(root)
    expectSuccess(checkpointDelivery(root, { acceptanceEvidence: deliveryEvidence(previous, oldReport) }))
    expectSuccess(
      checkpointDelivery(root, { scope: 'The user added another source to the complete requested delivery' })
    )
    const current = deliverySnapshot(root)
    expect(current.inputBasis).not.toBe(previous.inputBasis)
    expect((current.acceptance as JsonObject[]).map((item) => item.applicability)).toEqual(['stale', 'stale'])
    expectFailure(finishDelivery(root), 'ACCEPTANCE_EVIDENCE_STALE')
    expectFailure(
      checkpointDelivery(root, { acceptanceEvidence: deliveryEvidence(current, oldReport) }),
      'ACCEPTANCE_REFERENCE_UNAVAILABLE'
    )
    expectSuccess(finishDelivery(root, deliveryEvidence(current, deliveryArtifact(root, 'expanded-scope.md'))))
  })

  it('retains the legacy input digest until a task explicitly enables its delivery contract', async () => {
    const root = await createProject()
    startTask(root, 'legacy-inputs')
    const previous = deliverySnapshot(root)
    const requirements = (previous.documents as { requirements: string }).requirements
    expect(previous.inputBasis).toBe(
      createHash('sha256')
        .update(JSON.stringify([requirements, []]))
        .digest('hex')
    )
    expectSuccess(
      checkpointDelivery(root, { scope: 'Clarify the existing legacy task scope', strategy: 'refactor-safely' })
    )
    expect(deliverySnapshot(root).inputBasis).toBe(previous.inputBasis)
    expectSuccess(checkpointDelivery(root, { contract: deliveryContract, inputBaseline: deliveryInputs }))
    const current = deliverySnapshot(root)
    expect(current.task).toMatchObject({ schemaVersion: 4, contractOrigin: deliveryContract, contractChanges: [] })
    expect(current.inputBasis).not.toBe(previous.inputBasis)
    expectFailure(finishDelivery(root), 'ACCEPTANCE_PENDING')
    expectSuccess(finishDelivery(root, deliveryEvidence(current, deliveryArtifact(root))))
  })

  it('accepts an adopted current work result with its declared input identities', async () => {
    const root = await createProject()
    startTask(root, 'delivery-task', 'activate', { contract: deliveryContract, inputBaseline: deliveryInputs })
    let work = expectSuccess(
      runController(root, 'register-work', {
        expected: currentExpected(root, true),
        workId: 'verifier',
        responsibility: 'Check the declared deliverables',
        callId: 'verification-call',
        intentRef: 'fixture:verification',
        inputBaseline: deliveryInputs,
      })
    ).work as JsonObject
    work = expectSuccess(
      runController(root, 'update-work', {
        target: target(work),
        expected: { stateId: work.stateId, workRevision: work.revision },
        action: 'confirm-stop',
        runStatus: 'completed',
        stopConfirmation: {
          reference: 'fixture:host-ended',
          hostStopped: true,
          writesStopped: true,
          childrenStopped: true,
        },
      })
    ).work as JsonObject
    work = expectSuccess(
      runController(root, 'update-work', {
        target: target(work),
        expected: { stateId: work.stateId, workRevision: work.revision },
        action: 'complete',
        resultRef: 'fixture:verified-result',
        adoption: 'accepted',
      })
    ).work as JsonObject
    expectSuccess(finishDelivery(root, deliveryEvidence(deliverySnapshot(root), work.resultRef as string)))
  })

  it('restores the overall contract and input identities after a temporary interruption and compaction', async () => {
    const root = await createProject()
    startTask(root, 'delivery-task', 'activate', { contract: deliveryContract, inputBaseline: deliveryInputs })
    const before = deliverySnapshot(root)
    startTask(root, 'inserted-task', 'interrupt')
    expect(finishActive(root).resumedTaskId).toBe('delivery-task')
    const after = deliverySnapshot(root)
    expect(after.inputBasis).toBe(before.inputBasis)
    const restored = hookOutput(runHook(root, 'session-start.js', { cwd: root, source: 'compact' }))
      .additionalContext as string
    expect(restored).toContain(deliveryContract.objective)
    expect(restored).toContain(deliveryInputs.behavior)
    expect(restored).toContain('public behavior across the declared scope')
  })
})
