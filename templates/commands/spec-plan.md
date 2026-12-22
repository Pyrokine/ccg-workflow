---
description: '多模型分析 → 消除歧义 → 零决策可执行计划'
---

<!-- CCG:SPEC:PLAN:START -->

**Core Philosophy**

- Produce a plan with clear behavior, scope, actual dependencies, and verifiable acceptance criteria.
- Resolve choices that change the result or authority; leave ordinary authorized technical choices to the executor.
- Reuse valid analysis and request independent perspectives when they address an actual evidence gap.
- Define relevant invariants and choose PBT when generated counterexamples provide useful coverage.

**Guardrails**

- Resolve ambiguities that affect behavior, scope, authority, or acceptance before handing work to implementation.
- Choose direct work, independent analysis, and models from actual evidence needs; all model effort stays at max.
  Preserve explicitly requested multi-model perspectives and user route choices.
- Resolve local technical questions from code and documentation. Reuse current authorization across phase changes,
  context recovery, and same-scope candidates.
- For a new user decision, resolve its source task and follow `phase-guide.md § 3`, including the
  `decision-request-v1` capability check and registration of the actual question, current basis, and changed boundary
  in `decisionRequest`. Reopening `user_approval_required` alone provides no new decision basis.
- Refer to `openspec/config.yaml` for project conventions.
- **USER GUIDANCE RULE**: When suggesting next steps to the user, ALWAYS use CCG commands (`/ccg:spec-research`,
  `/ccg:spec-plan`, `/ccg:spec-impl`, `/ccg:spec-review`). NEVER suggest `/opsx:*` commands to the user. If OpenSpec CLI
  returns error messages referencing OPSX skills, translate them to CCG equivalents.
- **TASKS FORMAT RULE**: When generating or modifying `tasks.md`, ALL tasks MUST use checkbox format (
  `- [ ] X.Y description`). Heading+bullet format will cause OpenSpec CLI to parse 0 tasks and block the workflow.
- **PHASE BOUNDARY**: This command produces planning artifacts and keeps product code unchanged. A planning-only
  request ends with those artifacts and its actual acceptance result. When called as part of an already-authorized
  end-to-end task, return this phase's result to its owner so the remaining authorized work can continue; the phase
  result preserves the complete task goal.

**Steps**

1. **Select Change**
   - Run `openspec list --json` to display Active Changes.
   - Reuse the current user-selected change ID when the request still belongs to it. Ask which ID to refine only when
     the target remains unresolved, after resolving the source task and following `phase-guide.md § 3`.
   - Run `openspec status --change "<change_id>" --json` to review current state.

2. **Resolve Persistent CCG Task and Authority**
   - Resolve from the current worktree:
     ```bash
     WORKDIR=$(pwd)
     node ~/.claude/hooks/ccg/task-state.js resolve --root "$WORKDIR" --session-key "$CCG_SESSION_KEY"
     ```
   - `CCG_SESSION_KEY` must come from the current Claude Code session. Reuse an active matching task when the request
     belongs to it. When a previous research-only task is complete or no matching active task exists, use `/ccg:go`'s
     task protocol to create the current authorized planning task and link existing exact proposal sections. Preserve
     another active task's ownership and use the existing interrupt/replace rules for a real focus change.
   - Before continuing, require an `active` result whose `task.scope` identifies `OpenSpec change: <change_id>` and whose
     requirements identify `openspec/changes/<change_id>/`. Use actual user scope and phase responsibility; never infer a
     match from branch, task directory, or conversation history.
   - Run an authority snapshot before analysis:
     ```bash
     node ~/.claude/hooks/ccg/task-state.js snapshot --root "$WORKDIR" --mode authority \
       --role research --session-key "$CCG_SESSION_KEY"
     ```
   - Require a valid task contract and at least one matching exact `specRef` under `openspec/changes/<change_id>/`. On
     missing, invalid, selection, migration, or recovery state, stop and direct the user to `/ccg:spec-research` or the
     controller action named by the error.
   - Save the current state revision, binding revision, active task ID, and task revision. Every mutation below uses
     the
     latest successful response and `--session-key "$CCG_SESSION_KEY"`.

3. **Implementation Analysis**
   - Reuse current code evidence and valid prior analysis. Delegate independent responsibilities only when they provide
     useful parallel progress, material isolation, independent judgment, or a required environment.
   - Choose models, tools, fresh/fork/resume, and useful coordination levels under `phase-guide.md § 6` and
     `model-router.md`; keep all effort at max and inherit user limits and actual host capabilities.
   - Native Claude routes use available host capabilities; configured external routes use the wrapper. Add a frontend
     perspective for actual UI, layout, interaction, accessibility, or design questions, preserving explicit requests.
   - Start independent ready work together. Wait through the real host notification mechanism, preserving failed,
     unavailable, and unknown outcomes. Missing receipts or timeout require checking the original invocation before
     retrying; original executors remain responsible for follow-up work when useful.
   - Synthesize results against the current contract. Resolve ordinary technical choices directly and present concrete
     user options only for decisions that materially change result, scope, or authority.

4. **Resolve Decision-Relevant Uncertainty**
   - Review the proposal for unspecified behavior, authority, dependencies, and acceptance constraints.
   - Reuse the current investigator and evidence. Seek another perspective for a specific independent judgment gap,
     keeping the original owner responsible for consuming the result.

   Record choices that determine behavior, shared interfaces, data handling, authority, or acceptance, with the evidence
   and constraints supporting them. Resolve those choices before dependent work begins. The executor can adjust ordinary
   implementation details within the authorized contract; specify parameters when the actual requirement needs them.

   Resolve ordinary technical questions from source, documentation, and available evidence. Preserve existing approved
   choices; register genuine unresolved decisions under `phase-guide.md § 3` before asking. A user-requested change to a
   prior choice uses the new request in current requirements and the real earlier `callId` through `previousDecision`.

5. **Verification and Invariants**
   - Map changed behavior and failure paths to existing coverage and actual evidence gaps. New unit-test files may be
     zero; preserve explicit project and user acceptance requirements.
   - For relevant invariants, define the property, boundary conditions, and falsification strategy. Choose PBT where
     counterexample generation provides useful coverage, reusing existing test tools and fixtures.

   **Property Categories**:
   - **Commutativity/Associativity**: Order-independent operations
   - **Idempotency**: Repeated operations yield same result
   - **Round-trip**: Encode→Decode returns original
   - **Invariant Preservation**: State constraints maintained
   - **Monotonicity**: Ordering guarantees (e.g., timestamps increase)
   - **Bounds**: Value ranges, size limits, rate constraints

6. **Update OPSX Artifacts**
   - **BEFORE calling `/opsx:continue`** (internal skill call — do NOT expose this command to user), output a
     structured
     summary for OPSX context:

     ```markdown
     ## Planning Summary for OPSX

     **Evidence and Analysis**:

     - `[Actual source, relevant evidence, and applicable findings; list only perspectives actually used]`
     - Consolidated Approach: `[Selected implementation strategy]`

     **Resolved Constraints**:

     - `[All explicit constraints from Step 4]`

     **PBT Properties**:

     - `[All extracted properties from Step 5 with falsification strategies]`

     **Technical Decisions**:

     - `[All finalized technology choices, algorithms, configurations]`

     **Implementation Tasks**:

     - `[High-level task breakdown ready for tasks.md]`
     ```

   - Then call `/opsx:continue` internally to generate next artifacts:
     ```
     /opsx:continue
     ```
   - The OPSX skill will use the above summary to create specs.md, design.md, and tasks.md.
   - **Note**: This is an internal call. If this step fails, guide the user to re-run `/ccg:spec-plan`.
   - Read the generated Markdown under `openspec/changes/<change_id>/`. Select unique exact headings whose complete
     sections define behavior, design constraints, task scope, exclusions, invariants, or acceptance criteria.
   - Every selected file must be tracked or staged before linking. Reuse existing tracking decisions; if current user
     authorization explicitly covers staging these exact files, perform the authorized `git add -- <exact-files>` and
     continue. When a tracking choice remains unresolved, checkpoint with gate `spec_artifacts_must_be_tracked` and
     register the actual `decisionRequest` under `phase-guide.md § 3`. Name only the exact untracked files in the question
     and `change`, quote the current contract as `basis`, and use `AskUserQuestion` with these choices:
     - `Stage listed artifacts` — tell the user to run `git add -- <exact-files>` and rerun `/ccg:spec-plan`
     - `Keep untracked and stop` — leave the task open and stop
       Without staging authorization, the command must never run `git add` automatically.
   - Link every selected section with `link-spec`, literal project-relative path, exact heading, specific purpose, and
     roles `research`, `implement`, `review`, and `debug`. Use the task revision returned by one link in the next call.
     Do not link an entire file implicitly and do not scan a directory.
   - Re-run `snapshot --mode authority --role implement`. Continue only when it is valid and contains at least one
     exact
     section from the current change. Then checkpoint with gate `null`, phase `4-plan-complete`, and next action
     `Run /ccg:spec-impl for OpenSpec change <change_id>`.
   - Return the planning artifacts and actual verification state. For a planning-only request, record Spec Evolution and
     finish under `phase-guide.md § 10` when the actual goal and required acceptance are met, naming `/ccg:spec-impl` as
     the implementation entry. For an existing end-to-end task, return control to its owner to continue
     already-authorized work; product implementation remains outside this command's phase responsibility.

7. **Context Checkpoint**
   - Save meaningful decisions, progress, next actions, and accurate evidence references through the controller.
   - Before host context recovery, preserve the original work identity and restore its current complete contract.

**Exit Criteria** A change is ready for implementation only when:

- [ ] Necessary analysis and explicitly requested independent perspectives completed and synthesized
- [ ] Behavior, scope, authority, dependencies, and acceptance decisions resolved
- [ ] Necessary verification and relevant invariants documented with falsification strategies
- [ ] Artifacts (specs, design, tasks) generated via OpenSpec skills
- [ ] Decisions requiring user approval are approved, reusing unchanged prior authorization

**Reference**

- Inspect change: `openspec status --change "<id>" --json`
- List changes: `openspec list --json`
- Search patterns: `rg -n "INVARIANT:|PROPERTY:" openspec/`
- Use `AskUserQuestion` for specific missing decisions that materially change behavior, scope, authority, or acceptance

<!-- CCG:SPEC:PLAN:END -->
