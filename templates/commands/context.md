---
description: '管理项目共享规范、当前会话备注和提交级决策历史'
---

# Context - 项目上下文管理

管理 `.context/` 中的团队规范、已登记来源和本地会话备注；来源正文按下文规则恢复，持久任务的创建、选择与修改仍通过 task controller，当前 session 的 active task 由 `.ccg/sessions/` binding 决定

来源登记保存长期约束，任务记录保存本次目标与正式文档验收要求；用户当前指令和宿主权限决定执行范围，旧任务的一次性写入、发布或远端授权留在原任务中

## 存储边界

| 路径                                               | 性质                             | 用途                                                                   |
| -------------------------------------------------- | -------------------------------- | ---------------------------------------------------------------------- |
| `.ccg/state.json`、`.ccg/sessions/`、`.ccg/tasks/` | 当前 worktree 本地运行态，不提交 | state 身份、session task binding、任务契约、阶段、计划、进度、审查记录 |
| `.context/current/`                                | 本地会话信息，不提交             | 当前分支的临时备注和提交前摘要                                         |
| `.context/project.json`                            | 可选，Git 跟踪，团队共享         | 项目相对 Markdown 来源及其适用范围                                     |
| `.context/current/project.json`                    | 可选，本机未跟踪，不提交         | 本机来源登记，包含明确授权的外部绝对 Markdown 路径                     |
| `.context/prefs/`                                  | Git 跟踪，团队共享               | 编码规范和开发流程                                                     |
| `.context/history/`                                | Git 跟踪，团队共享               | 已脱敏的提交级决策历史                                                 |
| 项目文档、OpenSpec                                 | Git 跟踪，团队共享               | 成熟规范；持久任务通过 exact `path#section` 关联                       |

`.context/` 不替代 `requirements.md`，也不从目录名、分支或历史记录推断 active
task。每个 session 只自动加载自己的 binding；独立 worktree 各自拥有 `.ccg/`
运行态，共享 Git 跟踪的 prefs、history 和规范文档。

## 使用方法

```bash
/ccg:context <init|log|show|compress|history|squash> [options]
```

## 子命令

| 子命令            | 说明                                    |
| ----------------- | --------------------------------------- |
| `init`            | 初始化 `.context/` 目录和共享模板       |
| `log <message>`   | 向当前分支的本地 `session.log` 追加备注 |
| `show`            | 查看当前分支的本地备注                  |
| `compress`        | 生成本地提交前摘要 `uncommit.md`        |
| `history [file]`  | 查看提交级决策历史，或按文件过滤        |
| `squash <ids...>` | 合并多条 ContextEntry                   |

通常只需执行一次 `init`。`/ccg:commit` 根据 diff 生成 ContextEntry；`log` 仅记录 diff 无法表达的决策理由。

## init

1. 从当前目录向上查找 `.git` 文件或目录，确定当前 worktree 根
2. 已存在的文件保持不变，只创建缺失项
3. 创建：

```text
.context/
├── .gitignore
├── .gitattributes
├── prefs/
│   ├── coding-style.md
│   └── workflow.md
├── current/
│   └── branches/
│       └── .gitkeep
└── history/
    ├── commits.jsonl
    ├── commits.md
    └── archives/
        └── .gitkeep
```

`.context/.gitignore`：

```gitignore
# Worktree-local session material
current/

# Raw interaction logs
**/session.log
**/session.raw.log
**/*.session.log
**/*.raw.log

# Temporary files
**/*.tmp
**/*.bak
**/*.swp
```

`.context/.gitattributes`：

```gitattributes
history/commits.jsonl merge=union
history/archives/*.jsonl merge=union
```

`.context/prefs/coding-style.md`：

```markdown
# Coding style guide

This tracked file defines team coding rules for humans and development agents.

## General

- Keep changes reviewable and avoid unrelated refactors
- Use explicit names and explicit error handling
- Follow the repository's language-specific conventions

## Testing

- Add or update tests for changed behavior
- Record the commands actually run

## Security

- Do not store secrets in source, logs, or ContextEntry records
- Validate data at trust boundaries
```

`.context/prefs/workflow.md`：

```markdown
# Development workflow rules

This tracked file defines the team's development and verification process.

## Feature

1. Confirm requirements and scope
2. Read affected code and authoritative specs
3. Implement the approved plan
4. Add or update tests
5. Run the required checks
6. Update tracked documentation when behavior or contracts change

## Fix

1. Reproduce the symptom
2. Establish the cause with code or runtime evidence
3. Add a failing regression test when practical
4. Fix the shared cause
5. Run targeted and regression tests

## Refactor

1. Record a passing baseline
2. Preserve public behavior unless the task contract says otherwise
3. Refactor in independently verifiable steps
4. Compare final results with the baseline
```

Create an empty `.context/history/commits.jsonl` and this human-readable view:

```markdown
# Commit decision history

Canonical store: `commits.jsonl`

| Date | Context-Id | Commit | Summary | Decisions | Bugs | Risk |
| ---- | ---------- | ------ | ------- | --------- | ---- | ---- |
```

If the project has `CLAUDE.md`, append the following block only when it is absent:

```markdown
## .context project knowledge

- Team coding rules: `.context/prefs/coding-style.md`
- Team workflow rules: `.context/prefs/workflow.md`
- Sanitized decision history: `.context/history/commits.md`
- Local session notes: `.context/current/`, never commit
- Persistent task runtime: `.ccg/`, never commit and never edit directly
```

Report created, preserved, and skipped files separately.

## 项目来源登记

存在的 `.context/prefs/coding-style.md` 与 `.context/prefs/workflow.md` 默认直接读取正文；新任务、SessionStart、压缩恢复和任务转换都会取得当前适用内容，taskless 工作也能使用项目规则

按需创建以下登记文件，`init` 保留已有内容，来源登记为可选配置；示例路径与章节替换为项目中实际存在的 Markdown

共享 `.context/project.json`：

```json
{
  "schemaVersion": 1,
  "sources": [
    {
      "id": "workflow-rules",
      "kind": "rule",
      "path": ".context/prefs/workflow.md",
      "section": "Feature",
      "purpose": "实施与审查使用的功能开发流程",
      "roles": ["implement", "review"],
      "domains": ["backend", "frontend"]
    },
    {
      "id": "project-guide",
      "kind": "reference",
      "path": "docs/project-guide.md",
      "section": "Configuration",
      "purpose": "核对配置说明并维护正式使用文档"
    }
  ]
}
```

本机 `.context/current/project.json`：

```json
{
  "schemaVersion": 1,
  "sources": [
    {
      "id": "companion-guide",
      "kind": "reference",
      "path": "/path/to/companion/docs/guide.md",
      "section": "Compatibility",
      "purpose": "核对已授权的另一个本机仓库的兼容要求",
      "external": true
    }
  ]
}
```

| 字段       | 要求                                                            | 读取方式                                               |
| ---------- | --------------------------------------------------------------- | ------------------------------------------------------ |
| `id`       | 必填，匹配 `[a-z][a-z0-9-]{0,79}`，两个登记文件中的 ID 全部唯一 | 任务通过此 ID 选择来源                                 |
| `kind`     | 必填，`rule` 或 `reference`                                     | `rule` 自动按适用范围读取；`reference` 先提供索引      |
| `path`     | 必填，Markdown 路径                                             | 相对路径以当前 worktree 为根；外部绝对路径仅放本机登记 |
| `section`  | 可选，fenced code block 外唯一、精确的 heading 文本             | 指定后读取完整章节，省略时读取全文                     |
| `purpose`  | 必填，说明使用该来源的目的                                      | 与正文或索引一起提供                                   |
| `roles`    | 可选，`research`、`implement`、`review`、`debug` 数组           | 省略或空数组适用于全部角色                             |
| `domains`  | 可选，任务 `domain` 的精确值数组                                | 限定 `rule` 自动应用的领域，省略或空数组适用于全部领域 |
| `external` | 外部绝对路径必须为 `true`                                       | 仅允许 `.context/current/project.json` 登记            |

同一路径显式登记后，默认 prefs 全文读取由登记的章节与适用范围替代；上例中的 workflow 规则仅自动应用于 backend／frontend 的 implement／review 角色

外部来源使用前，控制器验证本机登记未被 Git tracked 或 staged；通过 `link-spec` 关联的规范仍遵守当前 worktree 的 tracked／staged 限制，跨仓及本机外部正文使用上述显式登记

只读取登记目标，文内链接和相邻目录保持原状；未知字段、重复 ID、符号链接、无效路径或本次必需正文缺失会返回诊断，修正来源后再派发

每份登记最多 64 KiB，源 Markdown 扫描最多 4 MiB，每个必需正文最多 8 KiB，并计入现有总上下文预算；正文超限时登记精确章节，必需上下文恢复完整后再派发

## 任务选择与正式文档目标

`reference` 需要由任务的 `contextRefs` 明确选择后读取正文；在 `start.task` 中设置以下可选字段，或通过任务层 `checkpoint` 更新，省略字段保留现有值

```json
{
  "contextRefs": ["project-guide"],
  "documentUpdates": [
    {
      "source": "project-guide",
      "section": "Configuration",
      "expectation": "记录本次配置项的名称、默认值和验证方法",
      "mode": "update",
      "requiredText": ["request_timeout_ms"]
    }
  ]
}
```

contextRefs 与 documentUpdates 至少需要 task schema 2，已有 interactionMode 或 contract 时保留 schema 3 或 4；未使用新字段的旧任务保持 schema 1，写入前用 `list.capabilities` 核对 `project-context-v1`，全部参与写入的控制器均使用支持所用能力的版本

完整目标与逐项验收使用可选版本化 contract，能力与旧任务启用规则见[版本化任务合同](~/.claude/.ccg/engine/phase-guide.md#版本化任务合同)，技术步骤继续使用现有计划和进度

`documentUpdates` 在正式文件修改前登记，控制器保存目标章节的 `baseline` 和来源路径 `baselineSource`；每项使用 `path` 或已登记的 `source`，两者选一，`section` 和 `expectation` 必填，`mode` 默认 `update`，只读任务使用 `review`

`requiredText` 是可选的字面文本数组，检查章节是否包含每项文本；执行者仍需阅读全文，核对 `expectation` 的实际内容，临时评审稿和任务产物单独保留，正式维护以登记文件和章节为准

完成时先使用只读 `inspect-documents` 取得当前章节、`version` 和 `satisfied`，再向 `finish` 提交覆盖全部目标的 `documentEvidence`；完整请求与 outcome 规则见[阶段指南的完成与取消](~/.claude/.ccg/engine/phase-guide.md#10-完成与取消)

正文通过 Agent prompt、wrapper quoted heredoc 和 Codex Hook 消费；Workflow 脚本需把 `args.ccgContext.prompt` 放入每次实际 `agent()` prompt，示例见[Team Dispatch](~/.claude/.ccg/engine/phase-guide.md#6-team-dispatch)

## log

1. Get the current branch with `git branch --show-current`; use `detached-head` when empty
2. Create `.context/current/branches/<branch>/`
3. Append to `session.log`:

```markdown
## <ISO-8601 timestamp>

<message>
```

Do not copy task contracts, full model transcripts, secrets, or linked spec bodies into this log.

## show

Read `.context/current/branches/<branch>/session.log`. If it does not exist, report that the current branch has no local
notes.

## compress

1. Read the current branch's `session.log`
2. Stop when it is empty
3. Redact tokens, keys, passwords, cookies, Authorization headers, internal credentials, and personal data
4. Extract decisions, rejected alternatives, bugs, and verification results
5. Write `.context/current/branches/<branch>/uncommit.md`
6. Do not update `history/` and do not modify `.ccg/`

## history

Read `.context/history/commits.md`. When a file path is supplied, filter `commits.jsonl` entries whose `changes.files`
contain that path.

## squash

1. Read the requested Context-Ids from `commits.jsonl`
2. Refuse missing or duplicate IDs
3. Create one new UUIDv7 ContextEntry with `Context-Refs` pointing to the source IDs
4. Merge decisions, bugs, file changes, and verification records without duplicating identical entries
5. Redact before appending to `commits.jsonl`
6. Regenerate `commits.md`

## ContextEntry schema

```json
{
  "schema_version": "1.0.0",
  "context_id": "<UUIDv7>",
  "created_at": "<ISO-8601>",
  "producer": {
    "tool": "<tool-name>",
    "llm": { "provider": "<provider>", "model": "<model>" }
  },
  "git": {
    "branch": "<branch>",
    "commit_sha": "<short-sha>",
    "trailers": { "Context-Id": "<uuid>" }
  },
  "summary": "<one-line summary>",
  "decisions": [
    {
      "title": "<decision>",
      "rationale": "<reason>",
      "tradeoffs": ["<tradeoff>"],
      "assumptions": ["<assumption>"],
      "rejected_alternatives": [{ "option": "<alternative>", "reason": "<reason>" }],
      "side_effects": ["<effect>"]
    }
  ],
  "bugs": [
    {
      "symptom": "<symptom>",
      "root_cause": "<cause>",
      "fix": "<fix>",
      "lesson": "<lesson>"
    }
  ],
  "changes": { "files": ["<path>"] },
  "tests": [{ "command": "<command>", "result": "<pass|fail>", "coverage": "<optional>" }],
  "privacy": { "classification": "internal", "redactions_applied": true }
}
```

## Rules

1. Commit `.context/prefs/` and `.context/history/`
2. Never commit `.context/current/` or `.ccg/`
3. `commits.jsonl` is the canonical decision history; `commits.md` is derived
4. Active task identity comes only from the task controller
5. Exact linked tracked specs and the active task's `requirements.md` outrank summaries and historical notes
6. Redact before writing shared history
