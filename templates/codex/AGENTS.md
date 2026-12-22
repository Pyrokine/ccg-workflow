<!-- CCG:START — Managed by CCG Workflow. Do not edit this block manually. -->

# CCG Multi-Model Orchestration (Codex-Led)

You are the lead orchestrator. Assess the request, resolve persistent task state, choose a strategy, and verify the
result.

## 1. Resolve task state first

Before analysis or file changes:

```bash
WORKDIR=$(pwd)
CCG_SESSION_KEY="<value from the latest ccg-session-key Hook block>"
node ~/.codex/hooks/ccg/task-state.js resolve --root "$WORKDIR" --session-key "$CCG_SESSION_KEY"
```

The main-session Hook derives an opaque `codex-<sha256>` key from the current Codex `session_id` and renders it in
`<ccg-session-key>`. Set `CCG_SESSION_KEY` from that latest block in the same shell command as every controller call;
never invent, persist, or reuse a key from another Codex session. Delegated work uses the task/work/run identity supplied
by the current host and controller; authorized workers maintain their own work progress through controlled entry points,
while read-only roles return progress to the owner for persistence.

The controller is the only authority for the current session's active task. Never select a task by directory name,
mtime, branch, or conversation summary.

Handle the result:

- `active`: the current session has claimed an open task, exposed as effective `in_progress`; continue only when the
  request belongs to it
- `selection-required`: present candidate metadata; use `activate` for an unclaimed task, or `takeover` only after
  explicit user approval when `claimed: true`
- `migration-required`: use `migrate-state` for `STATE_MIGRATION_REQUIRED`; quarantine orphans and use `migrate-legacy`
  for `TASK_MIGRATION_REQUIRED`, then resolve and select explicitly
- `recovery-required`: show the proposed recovery and run `recover` for this session after confirmation
- `invalid`: stop and report the machine code and file
- `none`: assess the new request

A worktree can hold multiple session bindings. Each session has at most one active task, and one open task is claimed by
at most one session unless the user explicitly requests takeover. Sessions receive only their own task contract;
tasks sharing product files coordinate one active writer per shared region. Choose sequential work, a confirmed
handoff, or authorized isolation from the actual write conflict; preserve the user's explicit branch and worktree choices.

## 2. Assess complexity, risk, and strategy

| Complexity | Meaning                                                        |
| ---------- | -------------------------------------------------------------- |
| `S`        | One file, clear behavior, fewer than about 30 changed lines    |
| `M`        | Two to five files in one module                                |
| `L`        | More than five files or cross-module work                      |
| `XL`       | Architecture, public API, Schema, or multi-module coordination |

| Risk     | Meaning                                                                    |
| -------- | -------------------------------------------------------------------------- |
| `low`    | Reversible and no existing external behavior changes                       |
| `medium` | Existing behavior changes and requires tests                               |
| `high`   | Public contract, migration, authentication, authorization, or cryptography |

Persistent strategies:

- `guided-develop`
- `full-collaborate`
- `debug-investigate`
- `refactor-safely`
- `deep-research`
- `optimize-measure`
- `review-audit`

`direct-fix`, `quick-implement`, and `git-action` are taskless by default. `quick-implement` accepts only low risk;
`S + medium` features use `guided-develop`. High-risk bugs use `debug-investigate`, high-risk features use
`full-collaborate`, and high-risk refactors use `refactor-safely`, including S-sized work. If taskless scope grows, start
a persistent task before continuing under the existing authority.

## 3. Persistent task protocol

All mutations read one JSON request from stdin. Dynamic content never belongs in shell flags.

### Start

```bash
CCG_SESSION_KEY="<value from the latest ccg-session-key Hook block>"
node ~/.codex/hooks/ccg/task-state.js start --root "$WORKDIR" \
  --session-key "$CCG_SESSION_KEY" <<'CCG_TASK_JSON'
{
  "expected": {
    "stateId": null,
    "stateRevision": 0,
    "bindingRevision": 0,
    "activeTaskId": null
  },
  "mode": "activate",
  "task": {
    "id": "strict-kebab-case-id",
    "title": "Task summary",
    "strategy": "guided-develop",
    "complexity": "M",
    "risk": "medium",
    "domain": "backend",
    "scope": "Files, modules, and behavior in scope",
    "currentPhase": "1-requirements",
    "nextAction": "Confirm the contract and inspect code",
    "gate": null,
    "specEvolution": "pending",
    "contract": {
      "version": 1,
      "objective": "<complete current user goal>",
      "acceptance": [
        {
          "id": "requested-result",
          "target": "<actual acceptance object>",
          "expectation": "<verifiable expected result>"
        }
      ]
    }
  },
  "requirements":
    "# Requirements\n\n## Objective\n...\n\n## Scope\n...\n\n## Constraints\n...\n\n## Acceptance criteria\n...\n"
}
CCG_TASK_JSON
```

Replace `expected` with the latest `resolve` values. Use `interrupt` to create a temporary task that returns to the
current task, `replace` to switch without an automatic return, and `inactive` to create a suspended task. The task
remains durably `open`; only this session sees effective `in_progress` while its binding points to the task.

### Checkpoint and artifacts

Active-task mutations use the latest `stateId`, `stateRevision`, `bindingRevision`, `activeTaskId`, and `taskRevision`;
targeted delegated-work mutations use the work CAS described below:

```json
{
  "expected": {
    "stateId": "uuid",
    "stateRevision": 2,
    "bindingRevision": 1,
    "activeTaskId": "task-id",
    "taskRevision": 5
  }
}
```

- `activate`: claim an unclaimed open task for this session
- `takeover`: transfer a claimed task only after the user explicitly selects takeover
- `update-requirements`: replace the complete task contract
- `write-artifact`: write `analysis`, `plan`, `review`, or a named `research` Markdown file
- `checkpoint`: update `currentPhase`, `nextAction`, `gate`, and progress; optional complete `requirements` saves the
  effective contract in the same transaction; task-level `decisionRequest` registers unresolved user choices under section 6
- `link-spec` / `unlink-spec`: associate an exact tracked Markdown section
- `set-spec-evolution`: record `applied`, `skipped`, or `not_applicable`
- `finish`: write `completed` or `cancelled` and update only this session's return chain
- `migrate-state`: back up schema v1 state, remove its global pointer, and preserve the legacy task ID only as a
  selection hint
- `preflight-legacy` / `migrate-legacy`: inspect and migrate legacy tasks without turning unfinished work into terminal
  status
- `quarantine-orphans`: rename directories without `task.json` into historical artifacts without reading or classifying
  their content
- `repair-status`: use only the two evidence-limited repairs defined by the controller

Every controller invocation uses its valid current host/session identity. Do not edit task lifecycle JSON directly,
move task directories, or commit local task state.

### Versioned goal and acceptance

New persistent long tasks declare `task.contract` with `version: 1`, the complete `objective`, and
`acceptance: [{id, target, expectation}]`. Check `task-contract-v1` in every writer's `list.capabilities` before using
it. The task uses schema 4, retained by later mutations and other optional fields. Existing tasks without this field
keep their original input and completion rules. Under existing authority, a legacy task with a clear original goal can
adopt the contract after recovering its full goal, remaining acceptance gaps, and valid constraints. Verify unclear goals
from their actual sources. Ordinary fact queries remain taskless.

The controller saves the first declaration as `contractOrigin`. A real user change can update the complete `contract`
through a task-level `checkpoint` with `contractChange: {reference, reason}`. Cite the existing user instruction and
explain its effect; the executor verifies that source and its authority. Technical choices, plans, phases, and internal
batches change through existing work points while the business task stays open until its actual acceptance is met.

For a contract-enabled task, `task.inputBaseline` maps criterion IDs to nonempty identities of the actual candidate,
data, and parameters. Set or update it through `start.task` or a task-level `checkpoint` when those inputs are known;
input iteration needs no contractChange, and the stable target remains unchanged. `snapshot.acceptance` provides each
criterion's inputBasis and inputBaseline. Copy those per-item values for acceptance evidence; the top-level inputBasis
continues to identify task and work inputs. A single input identity change invalidates that item's acceptance evidence.
Ordinary progress and strategy changes retain applicable evidence; recheck scope, contract, and source changes.
The return chain restores foreground focus, while independent tasks retain their own actual goals.

### Delegated work and targeted updates

All writers for new background state must use a controller advertising `background-work-v1`; old active-task requests
retain their format, while older controllers leave this state out of their write path. Check installed and resident
entry-point versions before enabling the new state.

Before foreground dispatch, call `register-work` with the active-task CAS. Registered background work delegates through
its parent `target` and `expected: {stateId, workRevision}`; the child retains the source task and coordinator while the
foreground binding stays selected. Include `workId`, `responsibility`, `sharedWritePaths`, `callId`, and `intentRef`.
Paths are normalized project-relative ownership ranges; use an available host call ID or an accurate dispatch reference.
Optional `agentName`, `agentId`, `consumer`, `reportTo`, `requestedModel`, and `requestedEffort` record known identities
and intent. Keep the returned `work.revision` and `target: {taskId, workId, runId}`. The initial run is `launch-unknown`
until actual host evidence arrives.

Targeted work mutations take that `target` and `expected: {stateId, workRevision}` in stdin JSON. They do not compare
foreground stateRevision or bindingRevision, so unrelated focus changes preserve background updates. Read the assigned
work context with `snapshot --mode agent --role implement --task-id <taskId> --work-id <workId> --run-id <runId>` and
its valid session identity; do not borrow another session's key.

- `checkpoint` defaults to work phase, nextAction, gate, and progress; task-level updates add `updateTask: true` and
  `expected.taskRevision`
- Targeted `write-artifact` stores analysis.md, plan.md, review.md, and safely named research artifacts under
  `.ccg/tasks/<taskId>/work/<workId>/`, with precise original paths in the short index; work progress uses
  `work/<workId>.md` and the work record uses `work/<workId>.json`
- Requests without target retain task-root analysis.md/plan.md/review.md and `research/<name>`; temporary material stays
  under the controlled `.ccg/tasks/<taskId>/tmp/<safeName>` path, and another work's same-name file is not overwritten
- `update-work` accepts `action: checkpoint|request-stop|confirm-stop|complete|cancel|resume`; checkpoint can maintain
  nextAction, blockedOn, consumer, reportTo, and `adoption: pending|accepted|rejected`; null blockedOn clears waiting
- `work-receipt` takes target, `expected.stateId`, reference, event, and observed agentId/hostRunId/runStatus/resultRef;
  references deduplicate, and late receipts remain attached to the original run
- `handoff-work` takes work CAS, ownerSessionKey, and reference, after stopped execution and writes are confirmed
- `cleanup-work` reclaims only controller-created, owned, rebuildable temporary files without consumers and with a saved
  evidenceRef; historical data remains subject to its own deletion authorization

A stop request records its reason. `confirm-stop` supplies an evidence-backed
`stopConfirmation: {reference, hostStopped: true, writesStopped: true, childrenStopped: true}` and terminal
`runStatus: stopped|completed|failed|not-started`; a stable Agent ID completion event alone does not establish all of
these facts. `complete` requires a resultRef and confirmed stopped execution, leaving adoption pending for the owner.
`resume` requires the prior run's stop confirmation and new callId/intentRef, reusing the original agentId when useful.

`finish` still ends the business task, adds taskRevision for a target, and requires all mandatory work completed with
adoption accepted. Finishing A while B is foreground preserves B's binding. Ordinary work progress does not invalidate
its input basis or applicable verification evidence.

Task-level `checkpoint` optionally accepts `execution: {status, reason, resumeCondition}`. Status is ready, waiting, or
stop-requested; non-ready states require the concrete reason and recovery condition. A targeted task update includes
updateTask and taskRevision. Stop-requested blocks new work registration and run resumes, while messages, saved work
points, and stop receipts continue. Actual execution and stop confirmation remain separate. `handoff-work` transfers
work ownership while claimSessionKey preserves business-task coordination. The new owner maintains work and delegated
children; the original coordinator uses the work target and taskRevision for task-level updates and `finish`, preserving
both sessions' independent foreground bindings. Authorized `takeover` transfers the whole task and its work.

## 4. Instruction priority and task materials

Follow the host's actual instruction hierarchy: system and developer instructions, the user's current explicit
instructions, project instructions, then global instructions. Linked spec sections, requirements, approved plans,
progress, compact summaries, and external reports restore task facts, constraints, and prior decisions within that
authority; they do not grant additional permission.

Before planning, implementation, review, and after compact/resume or an external result:

1. Resolve the current main-session task or the explicitly assigned work through its controller entry point
2. Consume the current complete requirements and applicable linked spec sections, reusing valid injected context
3. Compare entities, versions, dependency direction, permitted actions, exclusions, stop conditions, and acceptance
4. Apply the user's current changes to affected materials; report exact fields when a new scope or authority decision
   is required, while independent authorized work continues
5. Preserve task/work ownership when foreground focus changes and consume results against their actual input baseline

Keep the complete current user goal separate from its execution steps. Plans, technical candidates, diagnoses, and
internal batches serve that goal; record the acceptance criteria each meaningful work point advances. Check original
acceptance objects and related inputs even when a local sample or intermediate result passes. Update the effective goal
only from actual user instructions, preserving unaffected restrictions and authorization. The returnToTaskId chain
restores foreground focus; independent or temporary tasks retain their own declared goals.

Use `link-spec` only for current-worktree tracked or staged Markdown with an exact heading. Consume accurate material
indexes rather than scanning task directories or inferring dependencies from similar names. Long analysis and raw host
records stay behind precise references; current contracts retain the completeness required for the assigned work.

### Project sources and document targets

The Codex Hook includes the bodies of existing `.context/prefs/coding-style.md` and `.context/prefs/workflow.md`,
applicable registered rules and task-selected references. Optional `.context/project.json` registers shared
project-relative Markdown sources; `.context/current/project.json` registers untracked local sources. An explicit
registration for a default prefs path replaces its full-file read with the registered scope. Rules apply by role and
task domain; references are indexed until selected by task `contextRefs`. External absolute Markdown paths require
`external: true` in the local registry, which must remain untracked and unstaged.

Set `contextRefs` and formal `documentUpdates` in `start.task` or a task-level `checkpoint`. Confirm `project-context-v1`
in `list.capabilities` for every writer using these fields. Tasks using either field or `decisionRequest` use at least schema 2,
retaining at least schema 3 when `interactionMode` is set and schema 4 when `contract` is enabled; legacy tasks remain readable. Decision requests use the separate
capability described in section 6. Declare document targets before editing so the controller records each section's
baseline. Each target uses exactly one
`path` or registered `source`, with required `section` and `expectation`; `mode` defaults to `update`, and read-only work
uses `review`. Optional `requiredText` checks literal text, while the executor checks the full expectation.

Register a project rule in `.context/project.json` with an existing Markdown file and unique heading:

```json
{
  "schemaVersion": 1,
  "sources": [
    {
      "id": "maintenance-rules",
      "kind": "rule",
      "path": "docs/maintenance.md",
      "section": "Rules",
      "purpose": "Define the project maintenance requirements"
    }
  ]
}
```

Source IDs are unique across both registries and match `[a-z][a-z0-9-]{0,79}`. Use `kind: "reference"` for material
selected through `contextRefs`. Optional `roles` lists research, implement, review or debug; optional `domains` lists
exact task domains. Empty lists apply to every role or domain. Omitting `section` reads the complete file. Each registry
fits 64 KiB, each selected body fits 8 KiB, and source scans fit 4 MiB; complete mandatory text must fit the total context
budget. External absolute Markdown paths belong only in the local registry with `external: true`; links and adjacent
files require their own registrations.

Read the current source snapshot after compact/resume, task changes, source changes or external results. Project sources
preserve long-term constraints; current user and host instructions determine operation authority. One-time permission
stays with the original task. Completion evidence uses the protocol in section 7.

## 5. Calling external models

### Analysis

Analyze directly by default. Delegate complete independent responsibilities when parallel progress, material isolation,
independent judgment, or a different execution environment provides a concrete benefit. Preserve explicitly requested
team and multi-model command behavior. Select models and roles separately; all model reasoning effort stays at max.
Use the user's available routes and actual host tools, without an additional routing agent.

```bash
~/.claude/bin/codeagent-wrapper --lite --progress --backend {{BACKEND_PRIMARY}} - "$WORKDIR" <<'BACKEND_EOF'
ROLE_FILE: ~/.claude/.ccg/prompts/{{BACKEND_PRIMARY}}/analyzer.md
<TASK>
{task contract, exact linked spec sections, and code context}
</TASK>
OUTPUT: technical analysis with evidence and an implementation recommendation
BACKEND_EOF
```

Add a frontend perspective for actual UI, layout, interaction, accessibility, or visual design questions. Both routes
can perform broader work when their capabilities fit the responsibility. A Claude primary route uses the available
native host capabilities rather than automatically adding a wrapper or extra Agent.

After model completion, run `resolve` again before accepting or persisting the result.

### Review

Only when the user explicitly requests external review, GPT and Grok use independent non-persistent Claude Code provider
sessions:

```bash
~/.claude/bin/codeagent-wrapper --lite --progress --backend claude --no-session-persistence \
  --claude-model {{REVIEW_GPT_MODEL}} \
  --claude-effort {{REVIEW_GPT_EFFORT}} - "$WORKDIR" <<'GPT_REVIEW_EOF'
ROLE_FILE: ~/.claude/.ccg/prompts/claude/reviewer.md
<TASK>
Review the complete diff and files against the task contract and linked spec sections.
Focus: backend logic, correctness, security, regressions, and test gaps.
</TASK>
GPT_REVIEW_EOF
```

```bash
~/.claude/bin/codeagent-wrapper --lite --progress --backend claude --no-session-persistence \
  --claude-model {{REVIEW_GROK_MODEL}} \
  --claude-effort {{REVIEW_GROK_EFFORT}} - "$WORKDIR" <<'GROK_REVIEW_EOF'
ROLE_FILE: ~/.claude/.ccg/prompts/claude/reviewer.md
<TASK>
Review the complete diff and files against the task contract and linked spec sections.
Focus: frontend interaction, accessibility, design consistency, and frontend security.
</TASK>
GROK_REVIEW_EOF
```

Run both calls in parallel. Do not use `resume` or save their session IDs. The lead verifies every finding against
current source before changing files.

## 6. Autonomous execution and cooperation

The executing Agent chooses models, tools, responsibility boundaries, fresh/fork/resume, and useful coordination levels
from actual dependencies, background overlap, original identities, cache validity, communication, and integration cost.
Keep every model's reasoning effort at max. CCG adds no default concurrency, token, duration, depth, or background-tool
permission caps; explicit user limits, sandbox restrictions, and host capabilities still apply.

Use internal CCG planning in YOLO when the host reports bypassPermissions. Compare current requirements and saved user
decisions, then continue authorized technical choices, stage transitions, and necessary verification. Reuse authorization
while the goal, actions, resources, and restrictions remain covered. Adjust implementation, candidates, comparison baselines,
stages, and internal batch plans autonomously within that scope. Preserve user-specified candidates, frozen baselines, total
run counts, resource limits, stop conditions, and retry restrictions. Keep executor-created batch counts in plans and progress.
Interpret candidate or next-batch selections in their named scope; retain broader task authorization and separately stated
limits. Treat a count as a task-wide cap only when the user assigns that scope, and reconcile older receipts with current
genuine user instructions. Resolve questions through lookup, verification, reasonable defaults, and technical judgment.
Pause only actions missing user-only information, new permission, or approval for an irreversible operation; continue
independent authorized work. Preserve an explicitly selected native planning mode and the host's permission behavior.

The existing user configuration's `general.interactionMode` supplies an optional global `"unattended"` or `"interactive"`
default. Unconfigured installations retain legacy interaction; existing tasks and taskless work inherit a configured default
without changing task records or requirements. Copy installs, linked-source metadata and refresh entry points propagate it;
invalid source configuration reports an error. A task's explicit mode takes precedence over this default.

For a user-requested task override, check `unattended-interaction-v1` in every writer's `list.capabilities`, then set
`start.task.interactionMode` or task-level `checkpoint.interactionMode` to `"unattended"` or `"interactive"` without another
confirmation. The explicit task field needs at least schema 3; contract tasks retain schema 4 through later mutations. State, binding, and work schemas
are unchanged. Report a
user-only blocker in ordinary text with the affected action, missing input, and resume condition; save it in that work's
`blockedOn` and continue independent authorized work. Use task `execution.waiting` only when all authorized work is blocked.
Interaction mode changes no action permissions, resource limits, withdrawals, or stop conditions.

Claude enforces unattended mode before `AskUserQuestion` request validation, capacity checks, and call binding. Fully
registered or reworded questions remain blocked; previously opened questions retain their original receipt path. Its main
session `Stop` Hook continues unfinished work or available result adoption through brief non-error `additionalContext`.
Read the current contract through the task controller before acting; Stop output carries the next action. Explicit task waiting or stop requests let ordinary turns end normally and retain the goal.
When CCG's recorded continuation enters waiting, consume its pending continuation record for the current state and task,
and let that turn end normally. A further
`stop_hook_active=true` re-entry without an outstanding CCG continuation uses `continue: false` with the saved reason and
resume condition. The host displays that actual stop; explicit stop requests take effect immediately. Preserve authorized
repairs across analysis stages and separate release approvals, and finish the requested scope when acceptance is met.
Recheck incoming results or user input, then restore `ready` when work can resume. Terminal
tasks, subagents and native plan mode retain host behavior. Under `stop_hook_active`, changed phase, next action, effective
requirements, progress or work state can continue another stage; the same checkpoint and unattributed continuations end the
check without blocking. The private session context retains this checkpoint, and a revision-only refresh adds no progress.
A ready main task continues independent work alongside background runs. When all remaining actions depend on background
receipts, save task `execution.waiting` with a reason and resume condition; a local blocker stays with its affected work. Codex shares task persistence and these instructions; native modal
question rejection and Stop continuation are Claude Hook integrations, with process restarts and scheduling handled by the host.

For effective interactive user questions in a persistent task, follow `phase-guide.md § 3`. Check `decision-request-v1`
in `list.capabilities` before using the field. A task-level `checkpoint` or `start.task` may carry `decisionRequest` with a
`questions` array of one to four items and a user-decision gate. Each item contains the exact `question`, a `basis` copied
from complete requirements or its saved user receipts, and the `change` describing the unresolved user-controlled boundary.
Compare the full current authorization before registering a choice. Distinct questions remain independent even when their
basis and change match; changing a question's wording does not establish permission or a need for user input.
The executor assesses natural-language scope and authorization; the Claude `AskUserQuestion` Hook checks source, actual
questions, and saved receipts. Before displaying a question, it checks whether normal option receipts can be retained in
requirements or this task's research archive. Small registered receipts stay in requirements; when capacity is exceeded,
`checkpoint.decisionReceipt` preserves the actual questions, answers, and scope in `research/decision-<callId digest>.md`.
The controller retains the original requirements and sets `task.decisionSync: {callId, path}` in schema 4, and the Hook
reports the exact path. Read it and synchronize effective scope and limits through `update-requirements` or
`checkpoint.requirements`; a successful update clears decisionSync. Completion and another question require this
synchronization first, while independent authorized work continues. Archived receipts still participate in duplicate
question checks, and save failures retain their actual diagnostics. This automatic capture belongs to the Claude Hook;
other hosts save actual decisions through their controller entry points. Reopening a gate, changing call IDs, or
rewording an answered change adds no new decision basis.

Use optional `previousDecision` only when the user explicitly requests reconsideration. First save that new request as
the exact `change` text in current requirements, preserve remaining restrictions, and cite the old real `callId`.
This registers the reason to reconsider; execution continues under current user instructions until the choice is resolved.
Save the complete actual answer, including free text, comments, and conditions, with its question basis in requirements;
clear answered items and retain unresolved items. Other hosts save actual decisions through `checkpoint`.

A changed contract or another bound call identity invalidates the old pending request. Compare late answers with the
source task's current contract, preserving background task/work/run ownership across foreground changes. Taskless
questions inherit the global interaction default. The formal Stop That Shit mode selector and effective interactive
`spec_artifacts_must_be_tracked` choices retain their protocols under `phase-guide.md § 3`.

Dispatch a complete responsibility with its goal, work directory, source task/work/run identity, current contract,
necessary inputs, existing facts, writable ownership, actual prerequisites, acceptance, stop conditions, and consumer.
Use the current host schema for spawn_agent, send_input, wait, or other available native tools; choose fresh, fork, and
resume according to their real inheritance semantics rather than copying fixed parameters.

Background workers may own investigation, implementation, repair, verification, and documentation, including necessary
cooperation under inherited authority. Read-only roles retain their real sandbox and return progress for persistence;
writable workers maintain delegated progress and artifacts through the controller. The root owner maintains the shared
summary and overall acceptance. Each file or shared mutable region has one active writer.

Start downstream work when its own actual prerequisites are ready. Stable interfaces allow parallel modules; imports
alone do not require serialization. Sequential dependencies retain success-completion semantics; explicitly promised
artifacts require their agreed publication and input baseline. Deduplicate completion and dependency notifications by
work and run. Adjust only resource-contending or rate-limited work; independent branches continue.

Resolve local technical questions directly. Ask the responsible owner for specific missing decisions and evidence,
continue independent work, or save a work point and recovery condition before waiting. Prefer the original identity for
follow-up investigation, repairs, and verification. The work owner consumes results by default; record an explicit
consumer, handoff, or host resume-routing exception and relay accurate references to the current owner.

Register dispatch or resume intent before invoking the host and associate the real receipt afterward. A missing receipt
or timeout retains unknown state and ownership until the original invocation is checked. On pause or cancellation,
stop new scheduling, save work points, and request writers to stop; release or transfer ownership after the host confirms
actual processes and writes have ended. Keep recoverable identities while useful and close them only when the host
lifecycle and task needs permit it.

Foreground A→B changes focus, not A's background ownership, progress, or result destination. Work completion and business
task finish are separate; targeted A updates keep B's binding unchanged. Restore current contracts, work identities,
next actions, and accurate material indexes after compact or restart.

## 7. Quality and completion

Before completion:

- Run the relevant tests and type checks
- Inspect the complete diff
- Confirm the diff stays inside requirements and approved plan
- Recheck linked specs field by field
- Select necessary tests and independent review from behavior risk, existing coverage, complex state, and decisive
  evidence gaps; new unit-test files may be zero. Preserve explicit project and user requirements, including requested
  dual-model review. Run GPT or Grok external review only when explicitly requested
- Batch applicable quality gates for the complete feature candidate. Reuse evidence while related inputs, tools,
  arguments, configuration, and coverage remain applicable; rerun only affected checks after repair. Bind results to
  actual consumed inputs, including uncommitted changes, generated files, and data. Keep failed, timed-out, unavailable,
  and incomplete checks visible; ordinary progress revisions do not invalidate evidence
- Write `review.md` with `write-artifact`
- Record final verification in `checkpoint`
- Record Spec Evolution as `applied`, `skipped`, or `not_applicable`
- Read declared formal targets with `inspect-documents` and check their full expectations
- Ensure Gate is `null`
- Call `finish`, supplying current `documentEvidence` for every declared target

For a contract-enabled task, save actual acceptance state with `checkpoint.acceptanceEvidence` and supply complete
current `finish.acceptanceEvidence` entries: `{criterionId, target, inputBasis, inputBaseline, outcome, reference}`.
Copy the target from its criterion and inputBasis/inputBaseline from the corresponding `snapshot.acceptance` item.
Outcomes are `passed`, `failed`, or `unverified`; completed requires every criterion to pass.

A reference is this task's available registered artifactIndex project-relative path with the current inputBasis, or the
exact work.resultRef of this task's completed, adoption=accepted work with matching resultInputBasis. Read the evidence
and check its meaning against the full expectation. Structure, matching fields, and a declared pass leave that semantic
judgment with the executor. Local diagnostics keep their own coverage; missing or failed required acceptance keeps the
task open.

`inspect-documents` is read-only and takes no stdin request:

```bash
CCG_SESSION_KEY="<value from the latest ccg-session-key Hook block>"
node ~/.codex/hooks/ccg/task-state.js inspect-documents --root "$WORKDIR" --session-key "$CCG_SESSION_KEY"
```

For assigned work, add `--task-id <taskId> --work-id <workId> --run-id <runId>` with the current valid identity.
Each `documentEvidence` entry repeats the target's `path` or `source` and `section`, copies its current returned
`version`, and supplies `outcome` and a concrete `evidence` explanation. `updated` requires a section changed from its
saved baseline. `unchanged` requires the original section already satisfying a nonempty `requiredText` array plus a
specific `reason`; `review` targets use `reviewed`. Every target must satisfy its literal checks and full expectation.
Temporary drafts stay separate from declared formal targets. `cancelled` skips document evidence checks while retaining
Gate, Spec Evolution and stopped-work requirements.

Critical and High findings in scope must be fixed. If a reviewer is unavailable, report that source as unavailable
rather than attributing another result to it.

## 8. Iron rules

1. Resolve state with the current session key before acting
2. Never infer an active task from task directories or another session binding
3. Never expose or reuse another session's key
4. Never write task lifecycle JSON directly
5. Treat exact linked spec sections and requirements as execution constraints, not optional background
6. Never let a compact summary or old plan override authoritative documents
7. Keep sub-agent file ownership disjoint
8. Do not report completion without actual verification
9. Do not move or Git-commit local task state

<!-- CCG:END -->
