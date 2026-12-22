---
description: '多模型调试：{{BACKEND_PRIMARY}} 后端诊断 + {{FRONTEND_PRIMARY}} 前端诊断，交叉验证定位问题'
---

# Debug - 多模型调试

双模型并行诊断，交叉验证快速定位问题根因。

## 使用方法

```bash
/ccg:debug <问题描述>
```

## 你的角色

你是 **调试协调者**，编排多模型诊断流程：

- **{{BACKEND_PRIMARY}}** – 后端诊断
- **{{FRONTEND_PRIMARY}}** – 前端诊断
- **Claude (自己)** – 综合诊断、执行修复

---

## 多模型调用规范

模型、工具、fresh／fork／resume 和层级由实际执行 Agent 按职责与完整成本自评，所有模型档位保持 max；默认不新增并发数、token、时长、深度或后台工具权限上限，用户明确限制与宿主能力继续生效

路由与协作遵循 `~/.claude/.ccg/engine/model-router.md` 和 `phase-guide.md § 6`，原生 Claude route 使用宿主能力，以下 wrapper 示例用于已配置的外部 route；显式多模型功能保留，角色视角按实际问题分配，结论回到当前源码及证据核实

**工作目录**：

- 如果用户通过 `/add-dir` 添加了多个工作区，先用 Glob/Grep 确定任务相关的工作区
- 如果无法确定，用 `AskUserQuestion` 询问用户选择目标工作区
- **必须通过 Bash 执行 `pwd`（Unix）或 `cd`（Windows CMD）获取当前工作目录的绝对路径**，禁止从 `$HOME` 或环境变量推断

**调用示例**：

**{{BACKEND_PRIMARY}} 后端诊断**：

```bash
~/.claude/bin/codeagent-wrapper --progress --backend {{BACKEND_PRIMARY}} - "$(pwd)" <<'EOF'
ROLE_FILE: ~/.claude/.ccg/prompts/{{BACKEND_PRIMARY}}/debugger.md
<TASK>
需求：<增强后的需求>
上下文：<错误日志、堆栈信息、复现步骤>
</TASK>
OUTPUT: 诊断假设（按可能性排序）
EOF
```

**{{FRONTEND_PRIMARY}} 前端诊断**：

```bash
~/.claude/bin/codeagent-wrapper --progress --backend {{FRONTEND_PRIMARY}} - "$(pwd)" <<'EOF'
ROLE_FILE: ~/.claude/.ccg/prompts/{{FRONTEND_PRIMARY}}/debugger.md
<TASK>
需求：<增强后的需求>
上下文：<错误日志、堆栈信息、复现步骤>
</TASK>
OUTPUT: 诊断假设（按可能性排序）
EOF
```

**角色提示词**：

| 模型 | 提示词                                                    |
| ---- | --------------------------------------------------------- |
| 后端 | `~/.claude/.ccg/prompts/{{BACKEND_PRIMARY}}/debugger.md`  |
| 前端 | `~/.claude/.ccg/prompts/{{FRONTEND_PRIMARY}}/debugger.md` |

**并行调用**：

1. 按实际宿主能力启动独立的后台调用，用户明确的资源与等待限制继续有效
2. 同时发起两个后台任务（{{BACKEND_PRIMARY}} + {{FRONTEND_PRIMARY}}）
3. 使用 `TaskOutput` 等待结果：`TaskOutput({ task_id: "<task_id>", block: true, timeout: 600000 })`

**重要**：使用宿主实际等待与通知，原执行者持续负责后续问题；回执缺失或超时保留未知状态及原写入归属，核对原调用后再决定恢复，按实际错误处理可恢复失败，独立工作继续

暂停或取消时保存工作点并停止新增调度，实际进程、子进程与写入结束后再转移归属；只读诊断与已授权修复分别沿当前要求处理

---

## 执行工作流

**问题描述**：$ARGUMENTS

### 🔍 阶段 0：Prompt 增强（可选）

`[模式：准备]` - **Prompt 增强**（按 `/ccg:enhance`
的逻辑执行）：分析 $ARGUMENTS 的意图、缺失信息、隐含假设，补全为结构化需求（明确目标、技术约束、范围边界、验收标准），
**整理后的需求保留原始目标、明确限制和验收条件，假设单独标明；后续派发同时传递当前有效合同**

### 🔍 阶段 1：上下文收集

`[模式：研究]`

1. 调用 `{{MCP_SEARCH_TOOL}}` 检索相关代码（如可用）
2. 收集错误日志、堆栈信息、复现步骤
3. 识别问题类型：`[后端/前端/全栈]`

### 🔬 阶段 2：并行诊断

`[模式：诊断]`

**⚠️ 必须发起两个并行 Bash 调用**（参照上方调用规范）：

1. **{{BACKEND_PRIMARY}} 后端诊断**：`Bash({ command: "...--backend {{BACKEND_PRIMARY}}...", run_in_background: true })`
   - ROLE_FILE: `~/.claude/.ccg/prompts/{{BACKEND_PRIMARY}}/debugger.md`
   - OUTPUT：诊断假设（按可能性排序），每个假设包含原因、证据、修复建议

2. **{{FRONTEND_PRIMARY}} 前端诊断**：
   `Bash({ command: "...--backend {{FRONTEND_PRIMARY}}...", run_in_background: true })`
   - ROLE_FILE: `~/.claude/.ccg/prompts/{{FRONTEND_PRIMARY}}/debugger.md`
   - OUTPUT：诊断假设（按可能性排序），每个假设包含原因、证据、修复建议

用 `TaskOutput` 等待两个模型的诊断结果。 下游只等待自己的实际输入，跨项综合时再汇合对应结果。

**务必遵循上方 `多模型调用规范` 的 `重要` 指示**

### 🔀 阶段 3：假设整合

`[模式：验证]`

1. 交叉验证双方诊断结果
2. 筛选 **Top 1-2 最可能原因**
3. 设计验证策略

### 阶段 4：核对证据与修复授权

回到当前源码、调用方和复现输入核实双方诊断，按当前用户要求判断修复授权；局部技术问题自行查询，模型结论作为证据输入

证据明确、方向唯一且属于已有授权时，直接进入阶段 5；只读诊断请求交付判断后结束

需要新方案、新权限或未获批准的不可逆操作时，展示具体选项和推荐，等待受影响范围的决定，其他独立工作继续

### 🔧 阶段 5：修复与验证

`[模式：执行]`

修复属于当前授权且诊断证据明确时：

1. 根据诊断实施修复
2. 运行测试验证修复

---

## 关键规则

1. **授权判断**：已授权且方向明确时持续修复，需要新范围或权限时等待具体用户决定
2. **结论核实**：模型诊断按当前源码、调用方与复现证据判断
3. 外部模型对文件系统 **零写入权限**
