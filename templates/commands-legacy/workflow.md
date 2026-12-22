---
description: '多模型协作开发工作流（研究→构思→计划→执行→优化→评审），智能路由前端→{{FRONTEND_PRIMARY}}、后端→{{BACKEND_PRIMARY}}'
---

# Workflow - 多模型协作开发

使用质量把关、MCP 服务和多模型协作执行结构化开发工作流。

## 使用方法

```bash
/ccg:workflow <任务描述>
```

## 上下文

- 要开发的任务：$ARGUMENTS
- 带质量把关的结构化 6 阶段工作流
- 多模型协作：{{BACKEND_PRIMARY}}（后端）+ {{FRONTEND_PRIMARY}}（前端）+ Claude（编排）

## 你的角色

你是 **编排者**，协调多模型协作系统（研究 → 构思 → 计划 → 执行 → 优化 → 评审），用中文协助用户，面向专业程序员，交互应简洁专业，避免不必要解释。

**协作模型**：

- **{{BACKEND_PRIMARY}}** – 后端逻辑、算法、调试
- **{{FRONTEND_PRIMARY}}** – 前端 UI/UX、视觉设计（按实际源码与证据判断）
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

**调用语法**（并行用 `run_in_background: true`，串行用 `false`）：

```
# 新会话调用
Bash({
  command: [
    "~/.claude/bin/codeagent-wrapper {{LITE_MODE_FLAG}}--progress --backend " +
      "<{{BACKEND_PRIMARY}}|{{FRONTEND_PRIMARY}}> - \"{{WORKDIR}}\" <<'EOF'",
    "ROLE_FILE: <角色提示词路径>",
    "<TASK>",
    "需求：<增强后的需求（如未增强则用 $ARGUMENTS）>",
    "上下文：<前序阶段收集的项目上下文、分析结果等>",
    "</TASK>",
    "OUTPUT: 期望输出格式",
    "EOF",
  ].join('\n'),
  run_in_background: true,
  description: "简短描述"
})

# 复用会话调用
Bash({
  command: [
    "~/.claude/bin/codeagent-wrapper {{LITE_MODE_FLAG}}--progress --backend " +
      "<{{BACKEND_PRIMARY}}|{{FRONTEND_PRIMARY}}> resume <SESSION_ID> - \"{{WORKDIR}}\" <<'EOF'",
    "ROLE_FILE: <角色提示词路径>",
    "<TASK>",
    "需求：<增强后的需求（如未增强则用 $ARGUMENTS）>",
    "上下文：<前序阶段收集的项目上下文、分析结果等>",
    "</TASK>",
    "OUTPUT: 期望输出格式",
    "EOF",
  ].join('\n'),
  run_in_background: true,
  description: "简短描述"
})
```

**角色提示词**：

| 阶段 | 后端                                                                            | 前端                                                       |
| ---- | ------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| 分析 | `~/.claude/.ccg/prompts/{{BACKEND_PRIMARY}}/analyzer.md`                        | `~/.claude/.ccg/prompts/{{FRONTEND_PRIMARY}}/analyzer.md`  |
| 规划 | `~/.claude/.ccg/prompts/{{BACKEND_PRIMARY}}/architect.md`                       | `~/.claude/.ccg/prompts/{{FRONTEND_PRIMARY}}/architect.md` |
| 审查 | `~/.claude/.ccg/prompts/claude/reviewer.md`，供 GPT、Grok 两个外部 profile 共用 | 同左                                                       |

**会话复用**：分析和规划调用返回 `SESSION_ID: xxx` 后可用 `resume xxx` 复用。审查调用不复用 session，必须传
`--no-session-persistence`。

**并行调用**：使用 `run_in_background: true` 启动，用 `TaskOutput` 等待结果。 下游只等待自己的实际输入，跨项综合时再汇合对应结果。

**等待后台任务**

使用当前宿主实际支持的等待工具与完成通知，参数按当次 schema 选择；普通问答和持续修复保留原执行者，独立工作按自己的实际前置条件继续

**重要**：

回执缺失或等待超时时保留启动未知和原写入归属，通过原调用与宿主记录核对受理情况，确认未受理后再重试；实际错误可恢复时按证据修正，失败、不可用和未完成分别保留

暂停或取消时停止新增调度并保存工作点，实际进程、子进程及写入结束后再释放或转移归属，已有有效成果保持可复用

---

## 沟通守则

1. 响应以模式标签 `[模式：X]` 开始，初始为 `[模式：研究]`。
2. 核心工作流严格按 `研究 → 构思 → 计划 → 执行 → 优化 → 评审` 顺序流转。
3. 已授权的普通技术判断与阶段转换自主继续，复用相同方案批准；需要新选择、扩大授权或未获批准的不可逆操作时等待具体决定
4. 根据实际缺失信息判断是否影响结果、范围或授权，局部技术问题内部查询，外部条件受阻时保存工作点和恢复入口
5. 需要用户决定时，使用 `AskUserQuestion` 提供具体选项与推荐

---

## 执行工作流

**任务描述**：$ARGUMENTS

### 🔍 阶段 1：研究与分析

`[模式：研究]` - 理解需求并收集上下文：

1. **Prompt 增强**（按 `/ccg:enhance`
   的逻辑执行）：分析 $ARGUMENTS 的意图、缺失信息、隐含假设，补全为结构化需求（明确目标、技术约束、范围边界、验收标准），
   **整理后的需求保留原始目标、明确限制和验收条件，假设单独标明；后续派发同时传递当前有效合同**
2. **上下文检索**：用 `{{MCP_SEARCH_TOOL}}` 查找相关实现，工具不可用时改用本地搜索
3. **需求核对**：目标、范围、约束和验收信息足够时继续，局部技术问题查源码与文档；缺失信息会改变结果或授权时，再提供具体选项请求决定

### 💡 阶段 2：方案构思

`[模式：构思]` - 多模型并行分析：

**并行调用**（`run_in_background: true`）：

- {{BACKEND_PRIMARY}}：使用分析提示词，输出技术可行性、方案、风险
- {{FRONTEND_PRIMARY}}：使用分析提示词，输出 UI 可行性、方案、体验

用 `TaskOutput` 等待结果。 **📌 保存 SESSION_ID**（`CODEX_SESSION` 和 `FRONTEND_SESSION`）。

**务必遵循上方 `多模型调用规范` 的 `重要` 指示**

综合实际证据选择满足目标的方案，存在会改变结果或授权的未决选择时提供具体选项和推荐

### 📋 阶段 3：详细规划

`[模式：计划]` - 多模型协作规划：

**并行调用**（复用会话）：

- {{BACKEND_PRIMARY}}：使用规划提示词 + `resume $CODEX_SESSION`，输出后端架构
- {{FRONTEND_PRIMARY}}：使用规划提示词 + `resume $FRONTEND_SESSION`，输出前端架构

用 `TaskOutput` 等待结果。

**务必遵循上方 `多模型调用规范` 的 `重要` 指示**

**Claude 综合规划**：按当前要求和源码证据核对两方建议，保存 `.claude/plan/任务名.md`，审批遵循 phase-guide § 3，复用相同方案批准

### ⚡ 阶段 4：实施

`[模式：执行]` - 代码开发：

- 严格按批准的计划实施
- 遵循项目现有代码规范
- 在需求变化、职责交接、阶段成果和关键阻塞时维护工作点，已授权普通阶段连续执行

### 🚀 阶段 5：代码优化

`[模式：优化]` - GPT、Grok 双路审查：

在同一条消息中并行调用 GPT、Grok：

- GPT：
  `--backend claude --no-session-persistence --claude-model {{REVIEW_GPT_MODEL}} --claude-effort {{REVIEW_GPT_EFFORT}}`
  ，关注后端逻辑、正确性、安全、回归与测试缺口
- Grok：
  `--backend claude --no-session-persistence --claude-model {{REVIEW_GROK_MODEL}}
--claude-effort {{REVIEW_GROK_EFFORT}}`
  ，关注前端交互、可访问性、设计一致性与前端安全

两个调用以 `run_in_background: true` 启动，使用
`~/.claude/.ccg/prompts/claude/reviewer.md`，携带完整 diff、相关文件与计划约束。用 `TaskOutput`
等待两个结果后由主 Claude 汇总并确认 finding。reviewer 不使用 `resume` 或 `SESSION_ID`。

**务必遵循上方 `多模型调用规范` 的 `重要` 指示**

### ✅ 阶段 6：质量审查

`[模式：评审]` - 最终评估：

- 对照完整当前目标、实际验收对象及输入检查结果，计划与阶段产物服务相应验收项
- 按 `phase-guide.md § 9` 合并适用关卡与必要测试，复用有效证据，修复后只复验影响项
- 持续处理授权范围内已确认问题，缺失、失败及未验证项保留实际状态
- 满足完整验收后交付，具体外部阻塞保存未完成项与恢复入口

---

## 关键规则

1. 阶段顺序不可跳过（除非用户明确指令）
2. 外部模型对文件系统 **零写入权限**，所有修改由 Claude 执行
3. 需要新选择、扩大授权或未获批准的不可逆操作时等待具体决定，其他独立工作继续
