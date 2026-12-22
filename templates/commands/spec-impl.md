---
description: '按规范执行 + 多模型协作 + 归档'
---

<!-- CCG:SPEC:IMPL:START -->

**Core Philosophy**

- Execute the approved behavior and scope; resolve ordinary technical choices within current authority.
- Reuse valid code and evidence from any executor after checking the current source, callers, and acceptance criteria.
- Keep one writer per shared region and review actual interface, data, and permission effects.
- Maintain the work points and documentation needed for recovery and delivery.

**Guardrails**

- Executor output is reviewed against current source and acceptance criteria; valid work is reused without mandatory
  rewriting. Read-only consultations return patches or evidence, while authorized Builders write only their owned scope.
- Select models, tools, fresh/fork/resume, and useful cooperation from actual host capabilities; all model effort stays
  at max, with no additional default concurrency, token, duration, depth, or background-tool permission caps.
- Use `tasks.md` as the implementation path within the current user-authorized goal. Update stale steps when actual
  source or user changes require it, preserving scope, exclusions, and every applicable acceptance criterion.
- Reuse current authorization across phase changes, context recovery, and same-scope candidates. For a genuinely new
  scope, unresolved choice, or permission gap, resolve its source task and follow `phase-guide.md § 3`, including the
  `decision-request-v1` capability check and registration of the actual question, current basis, and changed boundary
  in `decisionRequest`. Reopening `user_approval_required` alone provides no new decision basis.
- Refer to `openspec/config.yaml` for conventions.
- **USER GUIDANCE RULE**: When suggesting next steps to the user, ALWAYS use CCG commands (`/ccg:spec-research`,
  `/ccg:spec-plan`, `/ccg:spec-impl`, `/ccg:spec-review`). NEVER suggest `/opsx:*` commands to the user. If OpenSpec CLI
  returns error messages referencing OPSX skills, translate them to CCG equivalents.
- **TASKS FORMAT RULE**: When generating or modifying `tasks.md`, ALL tasks MUST use checkbox format (
  `- [ ] X.Y description`). Heading+bullet format will cause OpenSpec CLI to parse 0 tasks and block the workflow.

**Steps**

1. **Select Change**
   - Run `openspec list --json` to inspect Active Changes.
   - Reuse the current user-selected change ID when the request still belongs to it. Ask which ID to implement only when
     the target remains unresolved, after resolving the source task and following `phase-guide.md § 3`.
   - Run `openspec status --change "<change_id>" --json` to review tasks.

2. **Resolve Persistent CCG Task and Authority**
   - Resolve from the current worktree:
     ```bash
     WORKDIR=$(pwd)
     node ~/.claude/hooks/ccg/task-state.js resolve --root "$WORKDIR" --session-key "$CCG_SESSION_KEY"
     ```
   - `CCG_SESSION_KEY` must come from the current Claude Code session. Reuse an active matching task when the request
     belongs to it. If the planning-only task is complete or no matching active task exists, create the current authorized
     implementation task under `/ccg:go`'s protocol and link the existing exact change sections. Preserve another active
     task's ownership and the existing interrupt/replace rules.
   - Before continuing, require an `active` result whose `task.scope` identifies `OpenSpec change: <change_id>` and whose
     requirements identify `openspec/changes/<change_id>/`. Preserve the full actual goal and current limits; never infer
     task identity from branch, directory name, mtime, prior plan, or conversation summary.
   - Load current implementation authority:
     ```bash
     node ~/.claude/hooks/ccg/task-state.js snapshot --root "$WORKDIR" --mode authority \
       --role implement --session-key "$CCG_SESSION_KEY"
     ```
   - Require a valid non-empty task contract and at least one matching exact `specRef` under
     `openspec/changes/<change_id>/`. Stop on missing, oversized, changed, ambiguous, selection, migration, or recovery
     state. Direct the user to `/ccg:spec-plan` when artifacts or links are missing.
   - Before every Agent or `codeagent-wrapper` dispatch, rebuild this authority snapshot. PreToolUse injects the same
     current authority into the real prompt or heredoc. After a foreground Agent, wrapper, or TaskOutput result, the
     PostToolUse Hook refreshes authority for the next model decision; then re-run `resolve` with the same session key
     and verify the task identity, binding revision, and task revision before any controller mutation. Every mutation
     uses `--session-key "$CCG_SESSION_KEY"`.

3. **Apply OPSX Change (Pre-flight Check)**
   - Call `/opsx:apply` internally to enter implementation mode:
     ```
     /opsx:apply
     ```
   - This will load the change context and guide you through the tasks defined in `tasks.md`.
   - **Note**: This is an internal call. If this step fails, guide the user to re-run `/ccg:spec-impl`.
   - **HARD GATE**: Check the returned `state` field:
     - If `state: "blocked"` → STOP immediately. Inform the user which artifacts are missing and suggest: "Run
       `/ccg:spec-plan` to generate missing artifacts first."
     - If `progress.total === 0` → STOP immediately. Inform: "tasks.md has no parseable tasks. Run `/ccg:spec-plan`
       to
       regenerate."
     - Only proceed to Step 4 when `state: "ready"` and `progress.total > 0`.

4. **Organize Complete Responsibilities**
   - Read `tasks.md`, current requirements, relevant specs, existing changes, and verification evidence.
   - Group work by complete responsibility and actual prerequisites; stable interfaces support parallel modules.
   - Save meaningful work points and continue authorized phases without a per-phase user confirmation.

5. **Choose Executors and Tools**
   - Use the main session for short or tightly coupled work. Delegate independent responsibilities when they improve
     completion time, material isolation, independent judgment, or access to the required environment.
   - Follow `phase-guide.md § 6` and `model-router.md`: roles and models are chosen separately, all effort stays at max,
     and actual native tool schemas determine fresh/fork/resume and communication behavior.
   - Claude primary routes use available native capabilities rather than automatically adding an Agent per task;
     configured external routes use their wrapper. Preserve explicit user route and collaboration choices.
   - Register source task/work/run identity, current contract, inputs, writable ownership, acceptance, and consumer.
     Workers may maintain delegated progress and artifacts through the controller; shared lifecycle JSON has one writer.
   - Reuse the original executor for follow-up repairs and validation when useful. Step 8 external review profiles retain
     their explicit non-persistent session contract.

6. **Consume and Verify Implementation**
   - Review executor changes against current source, callers, scope, project conventions, and acceptance criteria.
   - Reuse valid code and applicable evidence, then correct verified gaps within the authorized responsibility.
   - Resolve local technical choices directly and reuse current authorization. Register genuinely missing user decisions
     under `phase-guide.md § 3`; send owner-level technical questions through the existing work communication path.

7. **Side-Effect Review** Verify the complete candidate:
   - [ ] Current user scope, exclusions, and acceptance criteria are preserved
   - [ ] Necessary caller changes are covered and unrelated behavior remains unchanged
   - [ ] Dependency and interface changes follow actual requirements and current authority
   - [ ] Failures and unresolved acceptance gaps retain their actual status

   Verify findings against current source and correct confirmed in-scope issues, updating stale task steps as needed.

8. **Concentrated Acceptance and Review**
   - After the complete feature candidate is ready, combine applicable quality gates and relevant checks under
     `phase-guide.md § 9`. Keep necessary intermediate reproduction checks.
   - Select tests and independent review from changed behavior, existing coverage, complex state, high-risk design,
     decisive evidence gaps, or explicit user requirements; new unit-test files may be zero.
   - Reuse evidence tied to applicable candidate inputs, tools, arguments, configuration, and coverage; rerun affected
     checks after repair. Keep independent checks moving and preserve failed, unavailable, timed-out, and incomplete
     states. Ordinary progress revisions keep valid evidence.
   - When explicitly requested, GPT, Grok, dual-model review, or `/ccg:spec-review` retains its external profile workflow.
     Those external profiles use `--no-session-persistence` and do not retain a resumable `SESSION_ID`.
   - Verify findings against current source and callers. The original owner continuously repairs confirmed in-scope
     issues; Critical and High findings are resolved before delivery, with targeted re-review when evidence requires it.

9. **Update Task Status**
   - Mark completed task in `tasks.md`: `- [x] Task description`.
   - Rebuild `snapshot --mode authority --role implement` after changing a linked section. If its exact heading moved,
     duplicated, disappeared, or exceeded the budget, stop and repair the spec link before another dispatch.
   - Use `checkpoint` with the latest state/binding/task revision to record the completed phase, verification evidence,
     current OpenSpec progress, and next task. Do not edit `.ccg/tasks/*/task.json` or `progress.md` directly.
   - Commit changes only when the user has authorized that Git operation.

10. **Context Checkpoint**

- At meaningful stage results, blockers, handoffs, or requirement changes, save the current work point, next action,
  evidence, and accurate material references through the controller.
- Continue ordinary authorized phases; when host context recovery is needed, preserve the original work identity and
  restore the current complete contract before continuing. Ask only for a concrete new scope or authority decision.

11. **Archive on Completion**
    - When ALL tasks in `tasks.md` are marked `[x]`, save the current exact refs under `openspec/changes/<change_id>/`,
      then unlink them one at a time with `unlink-spec` and the latest task revision. This prevents the archive move
      from leaving the active task with missing authoritative paths.
    - Call `/opsx:archive` internally to archive the change:
      ```
      /opsx:archive
      ```
    - This merges spec deltas to `openspec/specs/` and moves change to archive. If archiving fails, relink the saved
      original refs before stopping and guide the user to re-run `/ccg:spec-impl`.
    - After a successful archive, identify the new literal Markdown paths and their unique exact headings. Link the
      canonical or archived sections that preserve the completed task's constraints. Reuse existing tracking decisions;
      if current user authorization explicitly covers staging these exact files, perform the authorized
      `git add -- <exact-files>` and continue. When a tracking choice remains unresolved, checkpoint with gate
      `spec_artifacts_must_be_tracked` and register the actual `decisionRequest` under `phase-guide.md § 3`. Name only the
      exact untracked files in the question and `change`, quote the current contract as `basis`, and use `AskUserQuestion`:
      - `Stage listed artifacts` — tell the user to run `git add -- <exact-files>` and rerun `/ccg:spec-impl`
      - `Keep untracked and stop` — leave the task open and stop
        Without staging authorization, the command must never run `git add` automatically.
    - Rebuild the authority snapshot, record `specEvolution`, clear the gate, and call `finish` only after archive links
      are valid and all exit criteria are satisfied.

**Reference**

- Check task status: `openspec status --change "<id>" --json`
- View active changes: `openspec list --json`
- Search existing patterns: `rg -n "function|class" <file>`

**Exit Criteria** Implementation is complete when:

- [ ] The complete current user goal and each applicable acceptance criterion are satisfied for their actual targets
- [ ] All applicable tasks in `tasks.md` marked `[x]`, with stale steps reconciled against current authority
- [ ] Required verification and review complete, with actual execution evidence and applicable input baselines
- [ ] Side-effect review confirmed no regressions
- [ ] Change archived successfully

<!-- CCG:SPEC:IMPL:END -->
