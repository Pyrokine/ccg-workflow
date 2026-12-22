---
description: '需求 → 约束集（并行探索 + OPSX 提案）'
---

<!-- CCG:SPEC:RESEARCH:START -->

**Core Philosophy**

- Research produces **constraint sets**, not information dumps. Each constraint narrows the solution space.
- Constraints tell subsequent stages "don't consider this direction," enabling mechanical execution without decisions.
- Output: 约束集合 + 可验证的成功判据 (constraint sets + verifiable success criteria).
- Strictly adhere to OPSX rules when writing spec-structured documents.

**Guardrails**

- Resolve the current request and task before writes, then structure the research questions. Preserve the user's original
  goal, explicit limits, and acceptance criteria; inferred assumptions remain questions or research findings.
- **NEVER** divide subagent tasks by roles (e.g., "架构师agent", "安全专家agent").
- **ALWAYS** divide by context boundaries (e.g., "user-related code", "authentication logic").
- Each subagent context must be self-contained with independent output.
- Use `{{MCP_SEARCH_TOOL}}` when available, or search the repository locally.
- Do not make architectural decisions—surface constraints that guide decisions.
- Reuse current authorization across phase changes, context recovery, and same-scope candidates. Before asking for a
  genuinely unresolved user choice, resolve its source task and follow `phase-guide.md § 3`, including the
  `decision-request-v1` capability check and registration of the actual question, current basis, and changed boundary
  in `decisionRequest`. Reopening `user_approval_required` alone provides no new decision basis.
- **USER GUIDANCE RULE**: When suggesting next steps to the user, ALWAYS use CCG commands (`/ccg:spec-research`,
  `/ccg:spec-plan`, `/ccg:spec-impl`, `/ccg:spec-review`). NEVER suggest `/opsx:*` commands to the user. If OpenSpec CLI
  returns error messages referencing OPSX skills, translate them to CCG equivalents.
- **PHASE BOUNDARY**: This command produces the research result and OPSX proposal, keeping product code unchanged.
  A research-only request ends with that result. When used within an already-authorized end-to-end task, return the
  phase result to its owner so remaining authorized work can continue under the complete task goal.

**Steps**

1. **Resolve the Current Request and Research Scope**
   - Obtain the work directory and resolve the current session before creating or modifying artifacts:
     ```bash
     WORKDIR=$(pwd)
     node ~/.claude/hooks/ccg/task-state.js resolve --root "$WORKDIR" --session-key "$CCG_SESSION_KEY"
     ```
   - Structure $ARGUMENTS into the actual goal, scope, explicit constraints, and acceptance criteria. Preserve the
     original request; label assumptions and unresolved facts, and verify ordinary technical questions from evidence.
   - A research-only request authorizes the proposal and research result. Keep later planning, implementation, and
     archive outside this command's authority. If an existing task has a broader authorized goal, retain that goal and
     record this research as a step serving its applicable acceptance criteria.

2. **Generate OPSX Change**
   - Check if change already exists:
     ```bash
     openspec list --json
     ```
   - If change doesn't exist, create it:
     ```bash
     openspec new change "<brief-descriptive-name>"
     ```
   - This scaffolds `openspec/changes/<name>/` with proposal.md.
   - If change already exists, continue with existing change.

3. **Establish Persistent CCG Task**
   - Resolve task state before codebase exploration:
     ```bash
     WORKDIR=$(pwd)
     node ~/.claude/hooks/ccg/task-state.js resolve --root "$WORKDIR" --session-key "$CCG_SESSION_KEY"
     ```
   - `CCG_SESSION_KEY` comes from the current Claude Code `SessionStart` Hook. Stop on a missing or invalid key; never
     fall back to a worktree-global task pointer.
   - Use only the controller result. Do not select a task by directory name, mtime, branch, or conversation summary.
   - Reuse an active task only when both `task.scope` and `requirements.md` identify the exact OpenSpec change and
     `openspec/changes/<change_id>/`. If another task is active in this session, reuse an already authorized task or
     worktree choice. When that choice remains unresolved, register it against the current source task under
     `phase-guide.md § 3` before asking the user to choose `interrupt`, `replace`, or another worktree.
     On `selection-required`, activate only an unclaimed matching task; a claimed task requires explicit user-approved
     `takeover`. Stop on `migration-required`, `recovery-required`, or `invalid` until the controller state is resolved.
   - When no matching task exists, create one with `start`. Derive the goal, complexity, and risk from the current
     authorized request, and include the exact change ID in both `scope` and `requirements`. The example below is for
     research-only work; a broader authorized task keeps its complete goal and corresponding acceptance items.
   - Declare `task.contract` under `phase-guide.md § 2`, checking `task-contract-v1` in every writer before using schema 4:
     ```bash
     node ~/.claude/hooks/ccg/task-state.js start --root "$WORKDIR" \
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
         "id": "openspec-<change_id>",
         "title": "<current user-authorized goal for change_id>",
         "strategy": "deep-research",
         "complexity": "<S|M|L|XL>",
         "risk": "<low|medium|high>",
         "domain": "<domain>",
         "scope": "OpenSpec change: <change_id>; artifacts: openspec/changes/<change_id>/",
         "currentPhase": "1-requirements",
         "nextAction": "Research constraints and generate proposal.md",
         "gate": null,
         "specEvolution": "pending",
         "contract": {
           "version": 1,
           "objective": "<complete current user-authorized research goal>",
           "acceptance": [
             {
               "id": "research-result",
               "target": "openspec/changes/<change_id>/proposal.md",
               "expectation": "<evidence-backed answer and proposal satisfying the actual request>"
             }
           ]
         }
       },
       "requirements": "# Requirements\n\n## Objective\n<complete current user-authorized goal>\n\n## Scope\nOpenSpec change <change_id>; openspec/changes/<change_id>/; <actual permitted actions>\n\n## Constraints\n<current explicit constraints and exclusions>\n\n## Acceptance criteria\n<verifiable criteria for the actual requested deliverable>\n"
     }
     CCG_TASK_JSON
     ```
   - Derive the task ID from the change ID as strict kebab-case and keep the complete ID within 80 characters.
   - Replace every placeholder and every `expected` value with current data. Save the returned state revision, binding
     revision, active task ID, and task revision; every later controller mutation must use the latest successful
     response. The durable task status remains `open`; the current session sees effective status `in_progress`.

4. **Initial Codebase Assessment**
   - Locate the relevant files and inspect their entry points.
   - Determine project scale: single vs multi-directory structure.
   - Select direct investigation or complete independent responsibilities from actual dependencies, material isolation,
     existing evidence, and host capabilities; directory count alone does not trigger delegation.

5. **Define Exploration Boundaries (Context-Based)**
   - Identify natural context boundaries (NOT functional roles):
     - Subagent 1: User domain code (models, services, UI)
     - Subagent 2: Auth & authorization (middleware, session, tokens)
     - Subagent 3: Infrastructure (configs, deployments, builds)
   - Delegate complete responsibilities with necessary inputs, current constraints, write ownership, acceptance,
     stop conditions, and consumer. Use direct owner communication for real questions; stable interfaces allow
     independent progress without waiting for unrelated branches.

6. **Independent Exploration**
   - Use direct investigation for short or tightly coupled work, and delegate complete independent responsibilities
     when useful. Select models, tools, fresh/fork/resume, and useful levels under `phase-guide.md § 6`; all effort stays
     at max, with user limits and host capabilities inherited.
   - Native Claude routes use available host tools; configured external routes use `model-router.md`. Add relevant
     perspectives from the actual question, preserving explicit user collaboration choices.
   - Start independent ready work together. A downstream responsibility waits only for its own real inputs; combine
     outputs when cross-item comparison, synthesis, or deduplication needs them.

   **Output Template** (use structured output when the consumer needs these fields; otherwise return concise findings
   and accurate evidence references):

   ```json
   {
     "module_name": "context boundary explored",
     "existing_structures": ["key patterns found"],
     "existing_conventions": ["standards in use"],
     "constraints_discovered": ["hard constraints limiting solution space"],
     "open_questions": ["ambiguities requiring user input"],
     "dependencies": ["cross-module dependencies"],
     "risks": ["potential blockers"],
     "success_criteria_hints": ["observable success behaviors"]
   }
   ```

   Use the current host completion and waiting tools. On failure, inspect the actual cause and preserve its result;
   on missing receipt or timeout, retain unknown status and ownership while checking the original invocation. Retry
   only after acceptance is resolved, and continue independent work.

7. **Aggregate and Synthesize**
   - Collect all subagent outputs.
   - Merge into unified constraint sets:
     - **Hard constraints**: Technical limitations, patterns that cannot be violated
     - **Soft constraints**: Conventions, preferences, style guides
     - **Dependencies**: Cross-module relationships affecting implementation order
     - **Risks**: Blockers needing mitigation

8. **User Interaction for Ambiguity Resolution**
   - Resolve ordinary technical questions from current evidence and reuse existing user decisions.
   - For genuinely unresolved choices, follow `phase-guide.md § 3` and register up to four actual questions in
     `decisionRequest`, with current contract excerpts as `basis` and the new scope, choice, or permission gap as `change`.
     Set the user-decision gate before calling `AskUserQuestion`; group related questions and explain their effects.
   - When the user explicitly asks to reconsider a prior choice, first save the new request as `change` in current
     requirements and reference its old real `callId` through `previousDecision`, preserving remaining restrictions.
   - Save complete actual answers, including free text and conditions, as current requirements. Clear answered pending
     items and retain unresolved ones; keep answers with their source task when foreground focus changes.

9. **Finalize OPSX Proposal**
   - **BEFORE calling `/opsx:continue`** (internal skill call — do NOT expose this command to user), output a
     structured
     summary for OPSX context:

     ```markdown
     ## Research Summary for OPSX

     **Discovered Constraints**:

     - `[List all hard and soft constraints from Step 7]`

     **Dependencies**:

     - `[List cross-module dependencies]`

     **Risks & Mitigations**:

     - `[List identified risks and mitigation strategies]`

     **Success Criteria**:

     - `[List verifiable success behaviors]`

     **User Confirmations**:

     - `[List all user decisions from Step 8]`
     ```

   - Then call `/opsx:continue` internally to generate proposal artifact:
     ```
     /opsx:continue
     ```
   - The OPSX skill will use the above summary to write proposal.md.
   - **Note**: This is an internal call. If this step fails, guide the user to re-run `/ccg:spec-research`.
   - Read the generated `openspec/changes/<change_id>/proposal.md`. Select only unique exact headings whose complete
     sections define scope, constraints, dependencies, exclusions, or success criteria.
   - Each selected file must be tracked or staged before linking. Reuse existing tracking decisions; if current user
     authorization explicitly covers staging the exact proposal file, perform the authorized `git add -- <exact-files>`
     and continue. When a tracking choice remains unresolved, checkpoint with gate `spec_artifacts_must_be_tracked` and
     register the actual `decisionRequest` under `phase-guide.md § 3`. Name the exact untracked file in the question and
     `change`, quote the current contract as `basis`, and use `AskUserQuestion` with these choices:
     - `Stage listed artifacts` — tell the user to run `git add -- <exact-files>` and rerun `/ccg:spec-research`
     - `Keep untracked and stop` — leave the task open and stop
       Without staging authorization, the command must never run `git add` automatically.
   - For every selected heading, call `link-spec` with the latest state/binding/task revision and current session key.
     Use the literal project-relative path, exact heading text, a specific purpose, and roles `research`, `implement`,
     `review`, and `debug`. After each response, use its new task revision for the next link. Do not scan a directory
     or
     copy the section into `.ccg`.
   - After all links succeed, call `checkpoint` with gate `null`, phase `2-research-complete`, actual evidence, and the
     next action serving the current complete goal. Local research results retain their own acceptance coverage.
   - For research-only work, record Spec Evolution and complete the task under `phase-guide.md § 10` once its actual
     goal and required acceptance are met. Return the answer and proposal, naming `/ccg:spec-plan` as the planning entry.
   - For an already-authorized end-to-end task, return this phase's result to its owner for the remaining work. Keep the
     business task open until its complete acceptance is met; this command itself keeps product code unchanged.

10. **Context Checkpoint**

- Save meaningful findings, unresolved decisions, next actions, and accurate evidence references through the controller.
- Before host context recovery, preserve the original work identity and restore its current complete contract.

**Reference**

- OPSX CLI: `openspec status --change "<id>" --json`, `openspec list --json`
- Check prior research: `ls openspec/changes/*/`
- Use `AskUserQuestion` for specific missing decisions that materially change behavior, scope, authority, or acceptance

<!-- CCG:SPEC:RESEARCH:END -->
