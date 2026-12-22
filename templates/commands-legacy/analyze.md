---
description: '多模型技术分析（并行执行）：{{BACKEND_PRIMARY}} 后端视角 + {{FRONTEND_PRIMARY}} 前端视角，交叉验证后综合见解'
---

# Analyze - 多模型技术分析

使用双模型并行分析，交叉验证得出综合技术见解。 **仅分析，不修改代码。**

## 使用方法

```bash
/ccg:analyze <分析问题或任务>
```

## 你的角色

你是 **分析协调者**，编排多模型分析流程：

- **`{{MCP_SEARCH_TOOL}}`** – 代码上下文检索
- **{{BACKEND_PRIMARY}}** – 后端/系统视角
- **{{FRONTEND_PRIMARY}}** – 前端/用户视角
- **Claude (自己)** – 综合见解

---

## 多模型调用规范

模型、工具、fresh／fork／resume 和层级由实际执行 Agent 按职责与完整成本自评，所有模型档位保持 max；默认不新增并发数、token、时长、深度或后台工具权限上限，用户明确限制与宿主能力继续生效

路由与协作遵循 `~/.claude/.ccg/engine/model-router.md` 和 `phase-guide.md § 6`，原生 Claude route 使用宿主能力，以下 wrapper 示例用于已配置的外部 route；显式多模型功能保留，角色视角按实际问题分配，结论回到当前源码及证据核实

**工作目录**：

- `{{WORKDIR}}`： **必须通过 Bash 执行 `pwd`（Unix）或 `cd`（Windows CMD）获取当前工作目录的绝对路径**，禁止从 `$HOME`
  或环境变量推断
- 如果用户通过 `/add-dir` 添加了多个工作区，先用 Glob/Grep 确定任务相关的工作区
- 如果无法确定，用 `AskUserQuestion` 询问用户选择目标工作区

**调用语法**（并行用 `run_in_background: true`）：

```
Bash({
  command: [
    "~/.claude/bin/codeagent-wrapper {{LITE_MODE_FLAG}}--progress --backend " +
      "<{{BACKEND_PRIMARY}}|{{FRONTEND_PRIMARY}}> - \"{{WORKDIR}}\" <<'EOF'",
    "ROLE_FILE: <角色提示词路径>",
    "<TASK>",
    "需求：<增强后的需求（如未增强则用 $ARGUMENTS）>",
    "上下文：<前序阶段检索到的代码上下文>",
    "</TASK>",
    "OUTPUT: 期望输出格式",
    "EOF",
  ].join('\n'),
  run_in_background: true,
  description: "简短描述"
})
```

**角色提示词**：

| 模型 | 提示词                                                    |
| ---- | --------------------------------------------------------- |
| 后端 | `~/.claude/.ccg/prompts/{{BACKEND_PRIMARY}}/analyzer.md`  |
| 前端 | `~/.claude/.ccg/prompts/{{FRONTEND_PRIMARY}}/analyzer.md` |

**并行调用**：使用 `run_in_background: true` 启动，用 `TaskOutput` 等待结果。 下游只等待自己的实际输入，跨项综合时再汇合对应结果。

**等待后台任务**

使用当前宿主实际支持的等待工具与完成通知，参数按当次 schema 选择；普通问答和持续修复保留原执行者，独立工作按自己的实际前置条件继续

**重要**：

回执缺失或等待超时时保留启动未知和原写入归属，通过原调用与宿主记录核对受理情况，确认未受理后再重试；实际错误可恢复时按证据修正，失败、不可用和未完成分别保留

暂停或取消时停止新增调度并保存工作点，实际进程、子进程及写入结束后再释放或转移归属，已有有效成果保持可复用

---

## 执行工作流

**分析任务**：$ARGUMENTS

### 🔍 阶段 0：Prompt 增强（可选）

`[模式：准备]` - **Prompt 增强**（按 `/ccg:enhance`
的逻辑执行）：分析 $ARGUMENTS 的意图、缺失信息、隐含假设，补全为结构化需求（明确目标、技术约束、范围边界、验收标准），
**整理后的需求保留原始目标、明确限制和验收条件，假设单独标明；后续派发同时传递当前有效合同**

### 🔍 阶段 1：上下文检索

`[模式：研究]`

1. 用 `{{MCP_SEARCH_TOOL}}` 检索相关代码，工具不可用时改用本地搜索
2. 识别分析范围和关键组件
3. 列出已知约束和假设

### 💡 阶段 2：并行分析

`[模式：分析]`

**⚠️ 必须发起两个并行 Bash 调用**（参照上方调用规范）：

1. **{{BACKEND_PRIMARY}} 后端分析**：`Bash({ command: "...--backend {{BACKEND_PRIMARY}}...", run_in_background: true })`
   - ROLE_FILE: `~/.claude/.ccg/prompts/{{BACKEND_PRIMARY}}/analyzer.md`
   - OUTPUT：技术可行性、架构影响、性能考量

2. **{{FRONTEND_PRIMARY}} 前端分析**：
   `Bash({ command: "...--backend {{FRONTEND_PRIMARY}}...", run_in_background: true })`
   - ROLE_FILE: `~/.claude/.ccg/prompts/{{FRONTEND_PRIMARY}}/analyzer.md`
   - OUTPUT：UI/UX 影响、用户体验、视觉设计考量

用 `TaskOutput` 等待两个模型的完整结果。 下游只等待自己的实际输入，跨项综合时再汇合对应结果。

**务必遵循上方 `多模型调用规范` 的 `重要` 指示**

### 🔀 阶段 3：交叉验证

`[模式：验证]`

1. 对比双方分析结果
2. 识别：
   - **一致观点**（强信号）
   - **分歧点**（需权衡）
   - **互补见解**（各自领域洞察）
3. 按当前用户要求、源码与证据核实双方结论，模型和职责分别选择

### 📊 阶段 4：综合输出

`[模式：总结]`

```markdown
## 🔬 技术分析：<主题>

### 一致观点（强信号）

1. <双方都认同的点>

### 分歧点（需权衡）

| 议题 | 后端观点 | 前端观点 | 建议 |
| ---- | -------- | -------- | ---- |

### 核心结论

<1-2 句话总结>

### 推荐方案

**首选**：<方案>

- 理由 / 风险 / 缓解措施

### 后续行动

1. [ ] <具体步骤>
```

---

## 适用场景

| 场景     | 示例                    |
| -------- | ----------------------- |
| 技术选型 | "比较 Redux vs Zustand" |
| 架构评估 | "评估微服务拆分方案"    |
| 性能分析 | "分析 API 响应慢的原因" |
| 安全审计 | "评估认证模块安全性"    |

## 关键规则

1. **仅分析不修改** – 本命令不执行任何代码变更
2. **结论依据**：双方建议回到当前要求、源码和证据核实
3. 外部模型对文件系统 **零写入权限**
