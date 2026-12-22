---
name: ccg-skills
description: >-
  CCG Skills - Quality gates, documentation generator, and multi-agent orchestration. Auto-installed
  by CCG workflow system.
license: MIT
user-invocable: false
disable-model-invocation: false
---

# CCG Skills

## Directory Structure

```
skills/
├── tools/            # Quality gate tools
│   ├── verify-security/   # Security vulnerability scanning
│   ├── verify-quality/    # Code quality checking
│   ├── verify-change/     # Change analysis & doc sync
│   ├── verify-module/     # Module completeness validation
│   ├── gen-docs/          # README.md & DESIGN.md generator
│   └── lib/               # Shared utilities
├── orchestration/    # Multi-agent coordination
│   └── multi-agent/       # Responsibility-based coordination
├── run_skill.js      # Unified skill runner
└── SKILL.md          # This file
```

## Quick Navigation

| Category          | Description                                               | Entry                                     |
| ----------------- | --------------------------------------------------------- | ----------------------------------------- |
| **Quality Gates** | Module completeness, security, quality, change validation | [Quality Gates](#quality-gates)           |
| **Multi-Agent**   | Multi-agent coordination and task decomposition           | [Multi-Agent](#multi-agent-orchestration) |

---

## Quality Gates

Apply all matching triggers to the complete feature stage and combine them into one acceptance pass after
implementation.
Keep targeted checks needed to reproduce a problem or validate intermediate behavior.

Reuse evidence while the candidate, inputs, toolchain, arguments, configuration, and coverage remain applicable. After a
repair, rerun only affected checks. Continue independent checks when another fails, and preserve failed, timed-out,
unavailable, unsupported, and incomplete results. Confirm findings against source and callers, fix confirmed issues
within
the authorized repair scope, and finish when acceptance criteria are met. Read-only reviews report findings without
edits.

| Skill                  | Trigger                                                     | Description                                   |
| ---------------------- | ----------------------------------------------------------- | --------------------------------------------- |
| `/ccg:verify-module`   | New module completed                                        | Module structure & documentation completeness |
| `/ccg:verify-security` | New module / security changes / refactoring                 | Security vulnerability scanning               |
| `/ccg:verify-change`   | Code changes >30 lines / design-level changes / refactoring | Document sync & change impact analysis        |
| `/ccg:verify-quality`  | Code changes >30 lines / complex modules / refactoring      | Code quality metrics checking                 |
| `/ccg:gen-docs`        | New module created                                          | README.md & DESIGN.md skeleton generator      |

The table lists CCG commands. In native Skills mode, use the entries enabled for this project, such as
`/ccg-gen-docs` and `/ccg-verify-module`.

Language checks use the target project's ESLint and TypeScript, Ruff, clang-tidy, Go vet, or Cargo/Clippy. Native file
inventories determine coverage; platform or cfg exclusions remain incomplete. Go and Rust run offline and require
existing
project metadata and cached dependencies. Go reuses a CCG-only private persistent build cache, keeps the original user
GOCACHE unchanged, and isolates temporary workspace and module resources. If that cache cannot be used safely, the
report
explains why and the check uses its temporary cache path. Rust uses temporary build output; each Go or Rust check group
keeps its 120 s budget. C/C++ security rules cover credentials, dynamic shell commands, and unbounded input. Related
documentation is checked in the selected Git mode even when it is outside the requested source paths.

For repeated language checks, `--evidence <file>` saves machine results for reuse against the same inputs, tools,
configuration, arguments, and coverage. Declare external inputs with repeatable `--evidence-input` and `--evidence-env`.
Failed results stay failed; unavailable or changed inputs require the affected check to execute again. See the
[quality-check options and evidence contract](tools/verify-quality/SKILL.md).

### Auto-trigger Rules

```
New module:     /ccg:gen-docs → develop → /ccg:verify-module → /ccg:verify-security
Code changes:   develop → /ccg:verify-change → /ccg:verify-quality
Security tasks: execute → /ccg:verify-security
Refactoring:    refactor → /ccg:verify-change → /ccg:verify-quality → /ccg:verify-security
```

### Running Skills

For a plugin install, use the `run_skill.js` next to this file. The examples use the legacy installer path.

```bash
# Unified runner
node ~/.claude/skills/ccg/run_skill.js <skill-name> [args...]

# Examples
node ~/.claude/skills/ccg/run_skill.js verify-security ./src
node ~/.claude/skills/ccg/run_skill.js verify-quality ./src --language-checks --evidence .ccg/quality-evidence.json -v
node ~/.claude/skills/ccg/run_skill.js verify-change --mode staged
node ~/.claude/skills/ccg/run_skill.js verify-change src --mode committed --base v1 --target-ref v2
node ~/.claude/skills/ccg/run_skill.js verify-module ./my-module
node ~/.claude/skills/ccg/run_skill.js gen-docs ./new-module --force
```

---

## Multi-Agent Orchestration

| Skill         | Trigger                                 | Description                                          |
| ------------- | --------------------------------------- | ---------------------------------------------------- |
| `multi-agent` | TeamCreate, parallel tasks, multi-agent | Task ownership, communication, and result acceptance |

The main session is the default executor. Delegate independent responsibilities when parallel progress, material or tool
isolation, or independent judgment provides a benefit. Select the model and fresh, fork, or resume context for the work;
reasoning effort stays at max. CCG adds no default Agent count, token, duration, or depth limit. User-defined limits and
the host's actual capabilities continue to apply.

Define the goal, inputs, write ownership, dependencies, acceptance, stop and recovery conditions, and result consumer
before dispatch. Background workers maintain their assigned progress and artifacts, retain source-task ownership across
foreground changes, and continue through questions and repairs under the existing authorization. See the
[multi-agent coordination guide](orchestration/multi-agent/SKILL.md).

---

## Installed by CCG

These skills are automatically installed during `npx ccg-workflow` initialization. To update: run
`npx ccg-workflow update` or `npx ccg-workflow` again.
