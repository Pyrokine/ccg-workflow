---
name: ccg-workflow
description: >-
  Complete features, investigations and refactors with CCG role tools, optional live teammates,
  project memory and the applicable verify-* gates. Preserve the user's goal and acceptance
  criteria while choosing technical steps from the current evidence.
---

# CCG workflow

Use the main session for ordinary analysis, implementation and review. Delegate a complete independent responsibility when parallel progress, an independent judgment or isolating substantial investigation material improves the result. Keep short lookups and tightly dependent work together.

## Preserve the goal throughout the work

Keep the final objective, effective constraints, acceptance objects and criteria separate from technical steps and temporary diagnostics. A completed experiment or child assignment advances its related criterion; the whole task finishes when the requested deliverable meets its acceptance criteria.

For work that must survive compaction or restart, maintain a compact index in the project's existing task record: current objective, acceptance criteria, actual inputs, evidence, remaining gaps, owners and next actions. Restore those records before continuing after a task switch. Use `ccg_remember` for lasting project decisions and contracts. DSH provides native children, ownership and project memory; this plugin does not implement the Claude/Codex task-state controller.

Choose methods, candidates, internal batches and verification order within the current authorization. A change to the final objective, acceptance object or completion standard needs a traceable genuine user instruction. Preserve user-set resource limits, total counts, withdrawals, stopping conditions and retry rules. Ask only for missing user-only information or new authority, pause the affected responsibility and continue independent authorized work.

## Optional modes

The user can explicitly select one of these modes. Ordinary work does not require a named mode or an approval ceremony.

| Mode     | Requested behavior                | Execution                                                |
| -------- | --------------------------------- | -------------------------------------------------------- |
| Direct   | Main-session work                 | Analyze, implement and review directly                   |
| Standard | A specialist sequence             | Design → build → review with the mounted role tools      |
| Deep     | A broader specialist sequence     | Analyze → design → build → test → review                 |
| Team     | Persistent parallel collaboration | `ccg_team` with one owner per independent responsibility |

Keep the coverage of an explicitly selected mode. Update technical steps when evidence changes, retaining the user's objective and acceptance criteria. A role can use several models, so a delegation count describes configured starts, not the number of model turns or the eventual bill. CCG adds no default token, time, concurrency or delegation-depth cap; the host's policy and explicit user limits still apply.

## Write a complete brief

A brief-only child sees the assignment and supplied context. An `inherit` role starts with the parent's completed turns. Include the information the actual child still needs:

- The complete goal and the acceptance criterion this responsibility serves
- The actual object, candidate, data and parameters the result must cover
- Precise files, symbols and existing evidence to start from
- Active constraints, authorization, exclusions and stop conditions
- Exclusive write ownership and any shared interface contracts
- The deliverable, acceptance evidence, remaining dependencies and reporting destination

Choose roles from the work: `ccg_analyze`, `ccg_design`, `ccg_build`, `ccg_debug`, `ccg_optimize`, `ccg_review` and `ccg_test`. Role names describe responsibilities. Actual tools and permissions determine what each child can do.

Reuse the same teammate for follow-up work when its context remains useful. Verify returned claims against the current source or original evidence before using them. An analyst's recommendation, restored task note or child report grants no new authority.

## Execute and verify by consequence

Understand the relevant constraints and call chain, settle shared interfaces, implement within the authorized scope and verify the changed behavior. Diagnosis, performance measurement and research can have their own requested endpoints. Choose the phases that serve the task instead of assigning a fresh specialist to every phase.

Collect applicable gates once the complete feature candidate is ready:

| Gate              | Trigger                                                                         |
| ----------------- | ------------------------------------------------------------------------------- |
| `verify-change`   | Design-level changes, refactors or more than 30 changed code lines              |
| `verify-quality`  | Complex changes and refactored modules                                          |
| `verify-security` | New modules, refactors, auth, crypto, input handling or secret management       |
| `verify-module`   | A newly created source module                                                   |
| `gen-docs`        | A new module that needs documentation; preserve suitable existing documentation |

Read each gate's supported arguments and requested coverage. Save its machine report and command in the existing task record. Reuse evidence while the candidate, inputs, tools, arguments, configuration and coverage remain applicable. After a repair, rerun affected checks. Keep failed, timed-out, unavailable and incomplete checks visible while independent checks continue.

Confirm findings against the current code and callers, fix confirmed in-scope issues and verify the affected behavior. Use independent review when its judgment can change the decision. The coordinator remains responsible for integration and final acceptance.

## Run a team safely

`ccg_team` hires a role as a resident colleague. It accepts further work through `send_message`; reports or native completion notifications deliver results according to the host API.

Before starting, settle shared interfaces and assign disjoint `owns` paths. Record lasting interface decisions through `ccg_remember`. Start independent ready responsibilities together and continue other useful authorized work. Wait only for actual dependencies; use native notifications instead of sleep or status polling.

Hiring proceeds within the existing task authorization by default. When `confirmHires: true` is explicitly configured, the tool asks through the host before startup. A decline starts nobody. An unavailable or failed confirmation remains a visible pre-start error.

The ownership table prevents colliding hires in the same coordinator, including concurrent starts and writes still being persisted. Read `ccg_roster` when ownership is unclear. If storage fails after a child starts, the result reports the failure and child identity, and the current runtime retains its claim. Restore durable memory before restarting.

Return repairs to the current writer. To take over, confirm that the teammate and all reachable descendants have stopped, then call `ccg_roster` with `action: "release"`. A resident Session can remain listed as `running` while its actual Agent is `idle`; the registry supplies that execution state. Native interruption requests cancellation and retains queued work, so wait for the actual stopped state. Reassign ownership before resuming work on released files.

Default child tool isolation is off. Explicit `isolateChildren: true` requires a provider that supports `toolFilter`. A runtime that moves tool composition into Agent Presets rejects unsupported isolation before starting the child; configure that composition through the host.

## Keep reusable project memory

`ccg_remember` writes `.ccg/memory.md`, which loads into later coordinator sessions in the workspace. Save lasting decisions with their reasons, shared contracts, project conventions and known traps. Keep temporary progress in the task record. Update stale memory when current source or genuine user instructions supersede it.

Before delivery, compare the complete request with the assembled result and evidence for each acceptance criterion. State the functional result and any verification gap that affects acceptance. Preserve the continuation for an unfinished criterion rather than declaring the whole task complete from a local success.
