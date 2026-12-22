---
description: '智能功能开发 - 自动识别输入类型，规划/讨论/实施全流程'
---

# Feat - 智能功能开发

$ARGUMENTS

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
    "上下文：<前序阶段收集的项目上下文、计划文件内容等>",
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
    "上下文：<前序阶段收集的项目上下文、计划文件内容等>",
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
| 实施 | `~/.claude/.ccg/prompts/{{BACKEND_PRIMARY}}/architect.md`                       | `~/.claude/.ccg/prompts/{{FRONTEND_PRIMARY}}/frontend.md`  |
| 审查 | `~/.claude/.ccg/prompts/claude/reviewer.md`，供 GPT、Grok 两个外部 profile 共用 | 同左                                                       |

**会话复用**：分析、规划和实施调用可复用 `SESSION_ID`。审查调用使用 `--no-session-persistence`，不得 `resume`
或保存 reviewer `SESSION_ID`。

**并行调用**：使用 `run_in_background: true` 启动，用 `TaskOutput` 等待结果。 下游只等待自己的实际输入，跨项综合时再汇合对应结果。

**等待后台任务**

使用当前宿主实际支持的等待工具与完成通知，参数按当次 schema 选择；普通问答和持续修复保留原执行者，独立工作按自己的实际前置条件继续

**重要**：

回执缺失或等待超时时保留启动未知和原写入归属，通过原调用与宿主记录核对受理情况，确认未受理后再重试；实际错误可恢复时按证据修正，失败、不可用和未完成分别保留

暂停或取消时停止新增调度并保存工作点，实际进程、子进程及写入结束后再释放或转移归属，已有有效成果保持可复用

---

## 沟通守则

1. 在需要询问用户时，尽量使用 `AskUserQuestion` 工具进行交互，举例场景：请求用户确认/选择/批准

---

## 核心工作流程

### 1. 输入类型判断

**每次交互必须首先声明**：「我判断此次操作类型为：`[具体类型]`」

| 类型         | 关键词                                   | 动作                      |
| ------------ | ---------------------------------------- | ------------------------- |
| **需求规划** | 实现、开发、新增、添加、构建、设计       | → 步骤 2（完整规划）      |
| **讨论迭代** | 调整、修改、优化、改进、包含计划文件路径 | → 读取现有计划 → 步骤 2.3 |
| **执行实施** | 开始实施、执行计划、按照计划、根据计划   | → 步骤 3（直接实施）      |

---

### 2. 需求规划流程

#### 2.0 Prompt 增强

**Prompt 增强**（按 `/ccg:enhance`
的逻辑执行）：分析 $ARGUMENTS 的意图、缺失信息、隐含假设，补全为结构化需求（明确目标、技术约束、范围边界、验收标准），
**整理后的需求保留原始目标、明确限制和验收条件，假设单独标明；后续派发同时传递当前有效合同**

#### 2.1 上下文检索

用 `{{MCP_SEARCH_TOOL}}` 检索相关代码、组件和技术栈，工具不可用时改用本地搜索

#### 2.2 任务类型判断

| 任务类型 | 判断依据                      | 调用流程                 |
| -------- | ----------------------------- | ------------------------ |
| **前端** | 页面、组件、UI、样式、布局    | ui-ux-designer → planner |
| **后端** | API、接口、数据库、逻辑、算法 | planner                  |
| **全栈** | 同时包含前后端                | ui-ux-designer → planner |

#### 2.3 调用 Agents

**前端/全栈任务**：需要独立设计判断时调用 `ui-ux-designer` agent，已有有效设计直接复用

```
执行 agent: ~/.claude/agents/ccg/ui-ux-designer.md
输入: 项目上下文 + 用户需求 + 技术栈
输出: UI/UX 设计方案
```

**完整职责规划**：默认复用当前执行者与已有计划，独立规划判断有实际收益时再调用 `planner` agent

```
执行 agent: ~/.claude/agents/ccg/planner.md
输入: 项目上下文 + UI设计方案(如有) + 用户需求
输出: 功能规划文档
```

#### 2.4 保存计划

**文件命名规则**：

- 首次规划：`.claude/plan/功能名.md`
- 迭代版本：`.claude/plan/功能名-1.md`、`.claude/plan/功能名-2.md`...

#### 2.5 按实际授权继续

用户要求实现且当前目标、范围和限制已明确时，保存必要计划后进入步骤 3；普通技术选择及阶段转换沿用已有授权

用户只要求规划时交付计划后结束本命令；真实新增权限、用户独有信息或未获批准的不可逆操作按 `phase-guide.md § 3` 处理，仅暂停受影响部分，独立已授权工作继续

---

### 3. 执行实施流程

#### 3.1 读取计划

读取用户指定或当前任务准确关联的计划，按当前完整目标、限制和验收条件核对；目标仍有多个真实候选且无法自行判断时，再按 `phase-guide.md § 3` 处理具体用户选择

#### 3.2 任务类型分析

从计划提取任务分类：前端 / 后端 / 全栈

#### 3.3 多模型路由实施

按上方调用规范调用外部模型：

- **前端任务**：调用 {{FRONTEND_PRIMARY}}，使用实施提示词
- **后端任务**：调用 {{BACKEND_PRIMARY}}，使用实施提示词
- **全栈任务**：并行调用 {{BACKEND_PRIMARY}} + {{FRONTEND_PRIMARY}}（`run_in_background: true`），用 `TaskOutput`
  等待结果

下游只等待自己的实际前置输入，跨项综合时再汇合所需结果，失败及未完成状态分别保留

**务必遵循上方 `多模型调用规范` 的 `重要` 指示**

#### 3.4 实施后验证

```bash
git status --short
git diff --name-status
```

完整功能候选形成后按 phase-guide § 9 合并适用质量关卡与必要检查，按行为风险、已有覆盖与证据缺口选择测试，新增单测文件可以为零；修复后只复验影响项，项目与用户明确要求继续执行

独立评审按复杂状态、高风险设计、决定性证据缺口或用户要求安排；用户明确请求 GPT、Grok 或双路审查时保留对应 profile 功能，使用配置中的 model 与 max effort、`--no-session-persistence` 及实际调用材料，不复用这些外部 reviewer 会话

回到当前源码和调用方核实 finding，原执行者持续修复授权范围内已确认问题，复用仍适用的验证与评审，失败和未完成分别保留

---

### 4. 关键执行原则

1. **强制响应要求**：每次交互必须首先说明判断的操作类型
2. **文档一致性**：规划文档与实际执行保持同步
3. **依赖关系管理**：前端任务必须确保 UI 设计完整性
4. **模型结论消费**：按当前要求、源码、调用方与验收证据判断，角色与模型分别选择
5. **用户沟通透明**：所有判断和动作都要明确告知用户

---

## 使用方法

```bash
/ccg:feat <功能描述>
```
