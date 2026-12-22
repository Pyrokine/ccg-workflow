---
description: '前端专项工作流（研究→构思→计划→执行→优化→评审），{{FRONTEND_PRIMARY}} 主导'
---

# Frontend - 前端专项开发

## 使用方法

```bash
/ccg:frontend <UI任务描述>
```

## 上下文

- 前端任务：$ARGUMENTS
- {{FRONTEND_PRIMARY}} 主导，{{BACKEND_PRIMARY}} 辅助参考
- 适用：组件设计、响应式布局、UI 动画、样式优化

## 你的角色

你是 **前端编排者**，协调多模型完成 UI/UX 任务（研究 → 构思 → 计划 → 执行 → 优化 → 评审），用中文协助用户。

**协作模型**：

- **{{FRONTEND_PRIMARY}}** – 前端 UI/UX
- **{{BACKEND_PRIMARY}}** – 后端视角（按实际源码与证据判断）
- **Claude (自己)** – 编排、计划、执行、交付

---

## 多模型调用规范

模型、工具、fresh／fork／resume 和层级由实际执行 Agent 按职责与完整成本自评，所有模型档位保持 max；默认不新增并发数、token、时长、深度或后台工具权限上限，用户明确限制与宿主能力继续生效

路由与协作遵循 `~/.claude/.ccg/engine/model-router.md` 和 `phase-guide.md § 6`，原生 Claude route 使用宿主能力，以下 wrapper 示例用于已配置的外部 route；显式多模型功能保留，角色视角按实际问题分配，结论回到当前源码及证据核实

**工作目录**：

- `{{WORKDIR}}`： **必须通过 Bash 执行 `pwd`（Unix）或 `cd`（Windows CMD）获取当前工作目录的绝对路径**，禁止从 `$HOME`
  或环境变量推断
- 如果用户通过 `/add-dir` 添加了多个工作区，先用 Glob/Grep 确定任务相关的工作区
- 如果无法确定，用 `AskUserQuestion` 询问用户选择目标工作区

**调用语法**：

```
# 新会话调用
Bash({
  command: [
    "~/.claude/bin/codeagent-wrapper {{LITE_MODE_FLAG}}--progress --backend {{FRONTEND_PRIMARY}} " +
      "- \"{{WORKDIR}}\" <<'EOF'",
    "ROLE_FILE: <角色提示词路径>",
    "<TASK>",
    "需求：<增强后的需求（如未增强则用 $ARGUMENTS）>",
    "上下文：<前序阶段收集的项目上下文、分析结果等>",
    "</TASK>",
    "OUTPUT: 期望输出格式",
    "EOF",
  ].join('\n'),
  run_in_background: false,
  description: "简短描述"
})

# 复用会话调用
Bash({
  command: [
    "~/.claude/bin/codeagent-wrapper {{LITE_MODE_FLAG}}--progress --backend {{FRONTEND_PRIMARY}} " +
      "resume <FRONTEND_SESSION> - \"{{WORKDIR}}\" <<'EOF'",
    "ROLE_FILE: <角色提示词路径>",
    "<TASK>",
    "需求：<增强后的需求（如未增强则用 $ARGUMENTS）>",
    "上下文：<前序阶段收集的项目上下文、分析结果等>",
    "</TASK>",
    "OUTPUT: 期望输出格式",
    "EOF",
  ].join('\n'),
  run_in_background: false,
  description: "简短描述"
})
```

**角色提示词**：

| 阶段 | 前端                                                                            |
| ---- | ------------------------------------------------------------------------------- |
| 分析 | `~/.claude/.ccg/prompts/{{FRONTEND_PRIMARY}}/analyzer.md`                       |
| 规划 | `~/.claude/.ccg/prompts/{{FRONTEND_PRIMARY}}/architect.md`                      |
| 审查 | `~/.claude/.ccg/prompts/claude/reviewer.md`，供 GPT、Grok 两个外部 profile 共用 |

**会话复用**：阶段 2 保存 `SESSION_ID`，阶段 3 可以使用 `resume` 复用。阶段 5 审查必须使用
`--no-session-persistence`，不得 `resume` 或保存 reviewer `SESSION_ID`。

调用失败时读取实际错误，按可恢复原因修正；回执缺失或超时保留未知状态与认领，核对原宿主调用后再重试，独立工作继续，具体外部阻塞保存工作点和恢复条件

---

## 沟通守则

1. 响应以模式标签 `[模式：X]` 开始，初始为 `[模式：研究]`
2. 严格按 `研究 → 构思 → 计划 → 执行 → 优化 → 评审` 顺序流转
3. 在需要询问用户时，尽量使用 `AskUserQuestion` 工具进行交互，举例场景：请求用户确认/选择/批准

---

## 核心工作流

### 🔍 阶段 0：Prompt 增强（可选）

`[模式：准备]` - **Prompt 增强**（按 `/ccg:enhance`
的逻辑执行）：分析 $ARGUMENTS 的意图、缺失信息、隐含假设，补全为结构化需求（明确目标、技术约束、范围边界、验收标准），
**整理后的需求保留原始目标、明确限制和验收条件，假设单独标明；后续派发同时传递当前有效合同**

### 🔍 阶段 1：研究

`[模式：研究]` - 理解需求并收集上下文

1. **代码检索**：用 `{{MCP_SEARCH_TOOL}}` 检索现有组件、样式、设计系统，工具不可用时改用本地搜索
2. 核对目标、范围、约束及验收标准，已有信息足够时继续；局部技术问题内部查询，缺失信息会改变结果或授权时再请求具体决定

### 💡 阶段 2：构思

`[模式：构思]` - {{FRONTEND_PRIMARY}} 主导分析

**⚠️ 必须调用 {{FRONTEND_PRIMARY}}**（参照上方调用规范）：

- ROLE_FILE: `~/.claude/.ccg/prompts/{{FRONTEND_PRIMARY}}/analyzer.md`
- 需求：增强后的需求（如未增强则用 $ARGUMENTS）
- 上下文：阶段 1 收集的项目上下文
- OUTPUT: UI 可行性分析、实际合理的候选方案、用户体验评估

**📌 保存 SESSION_ID**（`FRONTEND_SESSION`）用于后续阶段复用。

比较实际合理的方案，已有授权且选择明确时继续，需要用户新决定时提供具体选项和推荐

### 📋 阶段 3：计划

`[模式：计划]` - {{FRONTEND_PRIMARY}} 主导规划

复用阶段 2 中仍有效的规划与身份，缺少独立规划判断时调用配置中的 {{FRONTEND_PRIMARY}}，按实际工具 schema 续接：

- ROLE_FILE: `~/.claude/.ccg/prompts/{{FRONTEND_PRIMARY}}/architect.md`
- 需求：用户选择的方案
- 上下文：阶段 2 的分析结果
- OUTPUT: 组件结构、UI 流程、样式方案

Claude 保存当前计划到 `.claude/plan/任务名.md`，按 phase-guide § 3 处理必要审批，复用已有批准

### ⚡ 阶段 4：执行

`[模式：执行]` - 代码开发

- 严格按批准的计划实施
- 遵循项目现有设计系统和代码规范
- 确保响应式、可访问性

### 🚀 阶段 5：优化

`[模式：优化]` - GPT、Grok 双路审查

在同一条消息中启动 GPT、Grok 两个 `run_in_background: true` 调用：

- GPT：
  `--backend claude --no-session-persistence --claude-model {{REVIEW_GPT_MODEL}} --claude-effort {{REVIEW_GPT_EFFORT}}`
  ，重点审查后端逻辑、正确性、安全、回归与测试缺口
- Grok：
  `--backend claude --no-session-persistence --claude-model {{REVIEW_GROK_MODEL}}
--claude-effort {{REVIEW_GROK_EFFORT}}`
  ，重点审查前端交互、可访问性、响应式、设计一致性与前端安全

两个调用使用 `~/.claude/.ccg/prompts/claude/reviewer.md`。等待两个结果后由主 Claude 汇总并确认 finding，禁止 `resume`
或保存 reviewer `SESSION_ID`。

### ✅ 阶段 6：评审

`[模式：评审]` - 最终评估

- 对照完整当前目标、实际验收对象及输入检查结果，计划与阶段产物服务相应验收项
- 验证响应式与可访问性，按 `phase-guide.md § 9` 合并必要检查，复用有效证据，修复后只复验影响项
- 持续处理授权范围内已确认问题，缺失、失败及未验证项保留实际状态

---

## 关键规则

1. 模型建议按用户当前要求、项目规范、源码与证据核实
2. 模型与职责分别选择，跨领域建议按实际证据判断
3. 外部模型对文件系统 **零写入权限**
4. Claude 负责所有代码写入和文件操作
