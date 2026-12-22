# CCG Quality Gates — Auto-trigger Rules

Apply these triggers to the complete feature stage. After its implementation is ready, combine all applicable gates into
one acceptance pass. Skills are installed at `~/.claude/skills/ccg/` and exposed as namespaced Skill names.

Use exactly `ccg:verify-security`, `ccg:verify-quality`, `ccg:verify-change`, `ccg:verify-module`, and `ccg:gen-docs`.
Slash commands use `/ccg:*`, for example `/ccg:verify-change`.

## Trigger Rules

| Scenario                                                                                   | When                                                                       | Required skills                                                      |
| ------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| New module/package/directory with source code                                              | Start documentation when the module is created; validate after development | `ccg:gen-docs`, then `ccg:verify-module` and `ccg:verify-security`   |
| Code changes exceeding 30 lines in the feature stage                                       | After implementation                                                       | `ccg:verify-change` and `ccg:verify-quality`                         |
| Authentication, authorization, encryption, input validation, or secrets management changes | After implementation                                                       | `ccg:verify-security`                                                |
| Refactoring existing code                                                                  | After refactoring                                                          | `ccg:verify-change`, `ccg:verify-quality`, and `ccg:verify-security` |

## Execution Rules

1. Collect triggers across the complete feature stage, not individual edits, files, findings, or review rounds. Run each
   applicable gate once for the final candidate and its requested coverage. Keep targeted checks needed to reproduce a
   problem or validate an intermediate behavior.
2. Reuse results while the candidate, inputs, toolchain, arguments, configuration, and coverage remain applicable. After
   a repair, rerun only affected checks; retain valid results for unaffected areas. Reuse current skill instructions and
   read only missing or changed sections. Save the first result as JSON with `--json`, its command, scope, exit status
   and any incomplete coverage in the task record. Read that report for summaries, counts, and field selection. Quality
   reports use `issues` and `checks`, security uses `findings`, and change uses `changes` and `issues`. Keep the same
   quality `--evidence` file for rechecks even when saving separate reports.
3. Run independent checks even if another check fails. A dependent check waits for its actual prerequisite. Keep failed,
   unavailable, timed-out, unsupported, and incomplete results visible. In a batch, capture each exit status immediately,
   check each report's `complete` and `passed` fields, and return failure if any required check failed or was incomplete.
4. Confirm reported findings against the current source and its callers. Continue fixing confirmed issues within the
   authorized repair scope, then verify the affected behavior. Critical or High findings require resolution before
   delivery; a read-only review reports them without changing code. New scope or authority needs a user decision.
5. End acceptance when the required evidence supports the candidate and the acceptance criteria are met. Report relevant
   findings and incomplete coverage without a separate success message for every gate. Required checks that remain
   incomplete stay unverified.

## Multi-Agent Coordination

The main session is the default executor. Delegate when independent work has a clear benefit, substantial intermediate
material needs isolation, separate tool or permission boundaries require it, a high-risk finding needs independent
verification, or the user requests collaboration. File count alone does not require delegation.

When delegation is justified, use `~/.claude/skills/ccg/orchestration/multi-agent/SKILL.md` for complete responsibility,
necessary inputs, current constraints, write ownership, actual prerequisites, acceptance, stop conditions, and result
consumption. The executing Agent chooses models, tools, fresh/fork/resume, and useful coordination levels; keep every
model's reasoning effort at max. CCG adds no default concurrency, token, duration, depth, or background-tool permission
caps. Explicit user limits and actual host capabilities still apply.

Background workers may own investigation, implementation, repair, verification, and documentation. Maintain delegated
work progress and artifact references through the current controller; one writer owns each file or shared mutable
region. Keep task/work/run ownership when foreground focus changes and transfer ownership only after actual writes
have stopped. Prefer the original identity and valid results for follow-up work. Preserve the current authorization,
read-only roles, user-selected collaboration mode, and session task isolation.
