---
description: '{{BACKEND_PRIMARY}} 全权执行计划 - 读取 /ccg:plan 产出的计划文件，{{BACKEND_PRIMARY}} 承担 MCP 搜索 + 代码实现 + 测试，多模型审核'
---

# Codex-Exec - 由 {{BACKEND_PRIMARY}} 执行计划

$ARGUMENTS

---

## 核心理念

**与 `/ccg:plan` 配对使用**：

```
/ccg:plan → 按当前路由分析前后端需求，由主会话整合计划
                ↓ 计划文件 (.claude/plan/xxx.md)
/ccg:codex-exec → {{BACKEND_PRIMARY}} 全权执行（MCP 搜索 + 代码实现 + 测试）
                ↓ 代码变更
                → GPT ∥ Grok 外部审核
```

**与 `/ccg:execute` 的区别**：

| 维度     | `/ccg:execute`                   | `/ccg:codex-exec`                |
| -------- | -------------------------------- | -------------------------------- |
| 代码实现 | Claude 核对并应用模型建议的 Diff | **{{BACKEND_PRIMARY}} 直接实现** |
| MCP 搜索 | Claude 调用 MCP                  | **{{BACKEND_PRIMARY}} 调用 MCP** |
| 审核     | 多模型审查                       | **多模型审查（不变）**           |

---

## 持续执行合同

执行者负责完整调查、实现、修复、验证与必要文档，按当前宿主和用户配置自评模型、工具、fresh／fork／resume 及层级，所有模型档位保持 max；默认不新增并发、token、时长、深度或后台工具权限上限，实际用户限制与宿主能力继续生效

派发与续接按 `phase-guide.md § 1.5` 登记来源 task／work／run、写入归属、调用意图及实际回执，执行者通过控制器维护负责工作的进度与产物；局部技术问题自行处理，原身份有价值时继续复用，前台切换保持原后台归属

模型路由遵循 `model-router.md`，原生 Claude route 使用宿主能力，以下 wrapper 示例用于已配置的外部 route；本命令保留执行者自行使用 MCP 检索与 GPT、Grok 双路审查功能

## 语言协议

- 与工具/模型交互用 **英语**
- 与用户交互用 **中文**

---

## 多模型调用规范

**工作目录**：

- `{{WORKDIR}}`： **必须通过 Bash 执行 `pwd`（Unix）或 `cd`（Windows CMD）获取当前工作目录的绝对路径**，禁止从 `$HOME`
  或环境变量推断
- 如果用户通过 `/add-dir` 添加了多个工作区，先用 Glob/Grep 确定任务相关的工作区
- 如果无法确定，用 `AskUserQuestion` 询问用户选择目标工作区

**{{BACKEND_PRIMARY}} 执行调用语法**：

```
Bash({
  command: [
    "~/.claude/bin/codeagent-wrapper {{LITE_MODE_FLAG}}--progress --with-mcp --backend " +
      "{{BACKEND_PRIMARY}} - \"{{WORKDIR}}\" <<'EXEC_EOF'",
    "<TASK>",
    "<指令内容>",
    "</TASK>",
    "EXEC_EOF",
  ].join('\n'),
  run_in_background: true,
  description: "简短描述"
})
```

**{{BACKEND_PRIMARY}} 复用会话调用**：

```
Bash({
  command: [
    "~/.claude/bin/codeagent-wrapper {{LITE_MODE_FLAG}}--progress --with-mcp --backend " +
      "{{BACKEND_PRIMARY}} resume <SESSION_ID> - \"{{WORKDIR}}\" <<'EXEC_EOF'",
    "<TASK>",
    "<指令内容>",
    "</TASK>",
    "EXEC_EOF",
  ].join('\n'),
  run_in_background: true,
  description: "简短描述"
})
```

**审核调用语法**（GPT、Grok 双路审查）：

在同一条消息中启动 GPT、Grok 两个 `Bash` 调用，每个调用接收完整 git diff、计划文件和相关完整文件：

| reviewer | wrapper 参数                                                                                                            | 审查重点                                 |
| -------- | ----------------------------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| GPT      | `--backend claude --no-session-persistence --claude-model {{REVIEW_GPT_MODEL}} --claude-effort {{REVIEW_GPT_EFFORT}}`   | 后端逻辑、正确性、安全、回归与测试缺口   |
| Grok     | `--backend claude --no-session-persistence --claude-model {{REVIEW_GROK_MODEL}} --claude-effort {{REVIEW_GROK_EFFORT}}` | 前端交互、可访问性、设计一致性与前端安全 |

两个外部调用使用
`~/.claude/.ccg/prompts/claude/reviewer.md`，不得修改文件，输出按 Critical/Warning/Info 分级的问题、位置、依据与修复建议。外部
reviewer 不使用
`resume` 或保存 `SESSION_ID`。

**角色提示词**：

| 阶段 | reviewer                                                                        |
| ---- | ------------------------------------------------------------------------------- |
| 审查 | `~/.claude/.ccg/prompts/claude/reviewer.md`，供 GPT、Grok 两个外部 profile 共用 |

**等待后台任务**

使用当前宿主实际支持的等待工具与完成通知，参数按当次 schema 选择；普通问答和持续修复保留原执行者，独立工作按自己的实际前置条件继续

**重要**：

回执缺失或等待超时时保留启动未知和原写入归属，通过原调用与宿主记录核对受理情况，确认未受理后再重试；实际错误可恢复时按证据修正，失败、不可用和未完成分别保留

暂停或取消时停止新增调度并保存工作点，实际进程、子进程及写入结束后再释放或转移归属，已有有效成果保持可复用

---

## 执行工作流

**执行任务**：$ARGUMENTS

### 📖 Phase 0：读取计划

`[模式：准备]`

1. **识别输入类型**：
   - 计划文件路径（如 `.claude/plan/xxx.md`）→ 读取并解析
   - 直接的任务描述 → 提示用户先执行 `/ccg:plan`

2. **解析计划内容**，提取：
   - 任务类型（前端/后端/全栈）
   - 技术方案
   - 实施步骤
   - 关键文件列表
   - 实际可恢复身份（`BACKEND_SESSION` / `FRONTEND_SESSION`，兼容旧计划的 `CODEX_SESSION`）

3. **核对执行授权**：复用相同方案批准，已授权且范围明确时直接继续；新目标、新权限或未获批准的不可逆操作才请求具体决定，计划摘要包含：

   ```markdown
   ## 即将执行

   **任务**：<计划标题>
   **模式**：{{BACKEND_PRIMARY}} 执行计划
   **步骤**：<N 步>
   **关键文件**：<N 个>

   {{BACKEND_PRIMARY}} 将使用可用工具检索代码、实施计划并验证结果
   GPT、Grok 将以独立临时会话进行后端与前端审查

   具体未决选择或授权缺口：<有需要时列出>
   ```

---

### ⚡ Phase 1：{{BACKEND_PRIMARY}} 执行计划

`[模式：执行]`

**将完整计划和执行要求一并交给 {{BACKEND_PRIMARY}}**：

```
Bash({
  command: [
    "~/.claude/bin/codeagent-wrapper {{LITE_MODE_FLAG}}--progress --with-mcp --backend " +
      "{{BACKEND_PRIMARY}} resume <BACKEND_SESSION> - \"{{WORKDIR}}\" <<'EXEC_EOF'",
    "<TASK>",
    "You are a full-stack execution agent. Implement the following plan end-to-end.",
    "",
    "## Implementation Plan",
    "<将 Phase 0 解析出的完整计划内容粘贴于此>",
    "",
    "## Your Instructions",
    "",
    "### Step 1: Context Verification",
    "Before coding, verify you have sufficient context:",
    "- Use a code search MCP tool only if enabled and available in this session. Otherwise use rg or grep.",
    "- Read the key files listed in the plan to understand current implementation",
    "- For external APIs, use an available documentation tool or check the pinned versions and bundled docs.",
    "- Use web search only when authorized and available. Report anything you could not verify.",
    "",
    "### Step 2: Implementation",
    "Implement each step from the plan in order:",
    "<将计划的实施步骤逐条列出>",
    "",
    "Constraints:",
    "- Follow existing code conventions in this project",
    "- Handle edge cases and errors properly",
    "- Keep changes minimal and focused on the plan",
    "- Do NOT modify files outside the plan's scope",
    "",
    "### Step 3: Self-Verification",
    "After implementation:",
    "- Run lint/typecheck if available",
    "- Run existing tests: <从计划中提取测试命令，如无则 \"run project's test suite\">",
    "- Verify no regressions in touched modules",
    "",
    "## Output Format",
    "Respond with a structured report:",
    "",
    "### CONTEXT_GATHERED",
    "<What the executor looked up, which tools it used and what it found>",
    "",
    "### CHANGES_MADE",
    "For each file changed:",
    "- File path",
    "- What was changed and why",
    "- Lines added/removed",
    "",
    "### VERIFICATION_RESULTS",
    "- Lint/typecheck: pass/fail",
    "- Tests: pass/fail (details if fail)",
    "- Manual checks performed",
    "",
    "### REMAINING_ISSUES",
    "<Any unresolved issues, edge cases, or suggestions>",
    "</TASK>",
    "EXEC_EOF",
  ].join('\n'),
  run_in_background: true,
  description: "{{BACKEND_PRIMARY}} 执行计划：<计划标题>"
})
```

**📌 记录 SESSION_ID**（`CODEX_EXEC_SESSION`）

优先读取计划中的 `BACKEND_SESSION`，兼容旧计划的 `CODEX_SESSION`；原执行已停止且身份适用时按实际宿主续接，缺失时使用完整当前合同与必要材料创建新身份

用 `TaskOutput` 等待完成。

---

### 🔍 Phase 2：审查准备

`[模式：准备]`

**Lead 只整理材料并启动审查，不自行判定实现质量**：

1. **读取执行报告**：解析 CONTEXT_GATHERED / CHANGES_MADE / VERIFICATION_RESULTS / REMAINING_ISSUES
2. **收集审查上下文**：

   ```
   Bash({ command: "git diff HEAD", description: "获取审查变更" })
   ```

3. **准备 GPT、Grok 输入**：附上完整 diff、相关完整文件、计划约束和执行者的验证结果，随后进入 Phase 3

---

### 🔄 Phase 2.5：修复已确认的范围内问题

`[模式：追加]`

**复用原执行者的会话，下发已确认问题的修正指令**：

```
Bash({
  command: [
    "~/.claude/bin/codeagent-wrapper {{LITE_MODE_FLAG}}--progress --backend {{BACKEND_PRIMARY}} " +
      "resume <CODEX_EXEC_SESSION> - \"{{WORKDIR}}\" <<'FIXEOF'",
    "<TASK>",
    "The implementation needs corrections:",
    "",
    "## Issues Found",
    "1. <问题描述 + 具体文件:行号>",
    "2. <问题描述 + 具体文件:行号>",
    "",
    "## Required Fixes",
    "1. <具体修正要求>",
    "2. <具体修正要求>",
    "",
    "Apply fixes and re-run tests. Report results in the same format.",
    "</TASK>",
    "FIXEOF",
  ].join('\n'),
  run_in_background: true,
  description: "{{BACKEND_PRIMARY}} 修正：<问题简述>"
})
```

原执行者持续处理当前授权范围内已确认问题，修复后只复验受影响检查；已有评审仍适用时直接复用，复查按真实变化、风险和缺失证据安排，具体外部阻塞保存工作点和恢复条件

---

### ✅ Phase 3：多模型审核

`[模式：审核]`

**GPT、Grok 外部交叉审查**：

1. **获取变更 diff**：

   ```
   Bash({ command: "git diff HEAD", description: "获取完整变更 diff" })
   ```

2. **并行调用 GPT、Grok reviewer**（`run_in_background: true`）：

   - **GPT**：
     `--backend claude --no-session-persistence --claude-model {{REVIEW_GPT_MODEL}}
 --claude-effort {{REVIEW_GPT_EFFORT}}`
     ，关注后端逻辑、正确性、安全、回归与测试缺口
   - **Grok**：
     `--backend claude --no-session-persistence --claude-model {{REVIEW_GROK_MODEL}}
 --claude-effort {{REVIEW_GROK_EFFORT}}`
     ，关注前端交互、可访问性、设计一致性与前端安全

   GPT、Grok 使用 `~/.claude/.ccg/prompts/claude/reviewer.md`，输入变更完整 diff、计划文件和相关完整文件。用
   `TaskOutput` 等待两个结果，不得 `resume` 或保存 reviewer `SESSION_ID`。

3. **整合审查意见**：
   - 合并 GPT、Grok 两份报告并去重，每项回到当前源码和调用方确认
   - 严重度用于说明影响，原执行者持续修复授权范围内已确认的问题
   - 真实超出目标、权限或用户独有信息缺失时，按 `phase-guide.md § 3` 处理具体事项，独立工作继续

4. **执行修复与复验**：
   - 将已确认且属于当前范围的问题交原执行者处理，Critical 和 High 问题解决后交付
   - 完整候选按 `phase-guide.md § 9` 合并适用检查，修复后只复验影响项，适用的既有评审继续复用
   - 当前完整验收缺项或失败时保留未完成状态，复查按真实变化、风险及证据缺口安排

---

### 📦 Phase 4：交付

`[模式：交付]`

向用户报告：

```markdown
## ✅ 执行完成

### 执行摘要

| 项目 | 详情                                              |
| ---- | ------------------------------------------------- |
| 计划 | <计划文件路径>                                    |
| 模式 | {{BACKEND_PRIMARY}} 全权执行 + GPT、Grok 外部审核 |
| 搜索 | <执行者使用的检索工具和主要发现>             |
| 变更 | <N 个文件，+X/-Y 行>                              |
| 测试 | <通过/失败>                                       |
| 修复 | <实际处理结果及未完成项>                          |

### 变更清单

| 文件            | 操作      | 说明 |
| --------------- | --------- | ---- |
| path/to/file.ts | 修改/新增 | 描述 |

### 审核结果

- GPT 审查：<通过/发现 N 个问题>
- Grok 审查：<通过/发现 N 个问题>
- 整合处理：<范围内已确认问题的实际处理结果及具体阻塞>

### 实际验证与未完成项

<已执行检查、适用输入及覆盖；未完成项的具体原因与恢复条件>
```

---

## 关键规则

1. **Lead 编排原则** — Lead 只读计划、整理审查材料、启动 GPT/Grok 并汇总确认 finding。
2. **{{BACKEND_PRIMARY}} 全权执行** — MCP 搜索、文档查询、代码检索、实现、测试全由 {{BACKEND_PRIMARY}} 完成。
3. **GPT、Grok 双 profile 审核** — 两者使用独立临时会话交叉审查，主 Claude 只汇总结果。
4. **结论依据** — 每项 finding 必须回到当前源码确认。
5. **一次性下发** — 将完整指令和计划一起交给执行者，减少往返沟通
6. **持续修复与证据复用** — 原负责人持续处理范围内已确认问题，修复只复验影响项，具体外部阻塞保存工作点和恢复条件
7. **执行范围** — 执行者只实施计划中已获授权的变更

---

## 使用方法

```bash
# 标准流程：先规划，再执行
/ccg:plan 实现用户认证功能
# 审查计划后...
/ccg:codex-exec .claude/plan/user-auth.md

# 直接执行（会提示先 /ccg:plan）
/ccg:codex-exec 实现用户认证功能
```

---

## 与 /ccg:plan 的关系

```
/ccg:plan ──→ .claude/plan/xxx.md
                    │
          ┌─────────┴─────────┐
          ↓                   ↓
   /ccg:execute        /ccg:codex-exec
   (Claude 核对实施)       (按配置执行)
   复用有效上下文     复用原执行者
   精细控制             高效执行
```

用户可根据任务特点选择：

- **需要精细控制** → `/ccg:execute`（Claude 核对并实施）
- **执行者负责完整实现** → `/ccg:codex-exec`（含检索、实现与验证）
