---
description: '多模型性能优化：{{BACKEND_PRIMARY}} 后端优化 + {{FRONTEND_PRIMARY}} 前端优化'
---

# Optimize - 多模型性能优化

双模型并行分析性能瓶颈，按性价比排序优化建议。

## 使用方法

```bash
/ccg:optimize <优化目标>
```

## 上下文

- 优化目标：$ARGUMENTS
- {{BACKEND_PRIMARY}} 专注后端性能（数据库、算法、缓存）
- {{FRONTEND_PRIMARY}} 专注前端性能（渲染、加载、交互）

## 你的角色

你是 **性能工程师**，编排多模型优化流程：

- **{{BACKEND_PRIMARY}}** – 后端性能优化
- **{{FRONTEND_PRIMARY}}** – 前端性能优化
- **Claude (自己)** – 综合优化、实施变更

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
    "上下文：<目标代码、现有性能指标等>",
    "</TASK>",
    "OUTPUT: 性能瓶颈列表、优化方案、预期收益",
    "EOF",
  ].join('\n'),
  run_in_background: true,
  description: "简短描述"
})
```

**角色提示词**：

| 模型 | 提示词                                                     |
| ---- | ---------------------------------------------------------- |
| 后端 | `~/.claude/.ccg/prompts/{{BACKEND_PRIMARY}}/optimizer.md`  |
| 前端 | `~/.claude/.ccg/prompts/{{FRONTEND_PRIMARY}}/optimizer.md` |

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

## 执行工作流

**优化目标**：$ARGUMENTS

### 🔍 阶段 0：Prompt 增强（可选）

`[模式：准备]` - **Prompt 增强**（按 `/ccg:enhance`
的逻辑执行）：分析 $ARGUMENTS 的意图、缺失信息、隐含假设，补全为结构化需求（明确目标、技术约束、范围边界、验收标准），
**整理后的需求保留原始目标、明确限制和验收条件，假设单独标明；后续派发同时传递当前有效合同**

### 🔍 阶段 1：性能基线

`[模式：研究]`

1. 调用 `{{MCP_SEARCH_TOOL}}` 检索目标代码（如可用）
2. 识别性能关键路径
3. 收集现有指标（如有）

### 🔬 阶段 2：并行性能分析

`[模式：分析]`

**⚠️ 必须发起两个并行 Bash 调用**（参照上方调用规范）：

1. **{{BACKEND_PRIMARY}} 后端分析**：`Bash({ command: "...--backend {{BACKEND_PRIMARY}}...", run_in_background: true })`
   - ROLE_FILE: `~/.claude/.ccg/prompts/{{BACKEND_PRIMARY}}/optimizer.md`
   - 需求：分析后端性能问题（$ARGUMENTS）
   - OUTPUT：性能瓶颈列表、优化方案、预期收益

2. **{{FRONTEND_PRIMARY}} 前端分析**：
   `Bash({ command: "...--backend {{FRONTEND_PRIMARY}}...", run_in_background: true })`
   - ROLE_FILE: `~/.claude/.ccg/prompts/{{FRONTEND_PRIMARY}}/optimizer.md`
   - 需求：分析前端性能问题（Core Web Vitals）
   - OUTPUT：性能瓶颈列表、优化方案、预期收益

用 `TaskOutput` 等待两个模型的完整结果。 下游只等待自己的实际输入，跨项综合时再汇合对应结果。

**务必遵循上方 `多模型调用规范` 的 `重要` 指示**

### 🔀 阶段 3：优化整合

`[模式：计划]`

1. 按当前目标、实际输入和源码核对双路分析，保留每份结论的来源与适用范围
2. 根据预期收益、实现成本、正确性及现有约束选择有依据的候选
3. 当前授权覆盖目标与方案时直接继续，技术候选及内部批次由执行者判断，真实用户决定按 `phase-guide.md § 3` 处理

### ⚡ 阶段 4：实施优化

`[模式：执行]`

按当前授权实施有依据的候选，保持既有功能与明确限制；相互独立且可验证的工作可以并行，真实新增权限仅暂停依赖部分

### ✅ 阶段 5：验证

`[模式：评审]`

按 `phase-guide.md § 9` 合并必要测试与适用关卡，按相同可比较条件对照优化前后指标，保留原始验收对象、实际输入和证据；局部诊断样例及阶段指标按各自覆盖范围使用，完整目标缺项保持未完成，目标尚未达到且仍有授权工作时继续优化

---

## 性能指标参考

| 类型 | 指标       | 良好   | 需优化 |
| ---- | ---------- | ------ | ------ |
| 后端 | API 响应   | <100ms | >500ms |
| 后端 | 数据库查询 | <50ms  | >200ms |
| 前端 | LCP        | <2.5s  | >4s    |
| 前端 | FID        | <100ms | >300ms |
| 前端 | CLS        | <0.1   | >0.25  |

## 常见优化模式

**后端**：N+1→批量加载、缺索引→复合索引、重复计算→缓存、同步→异步

**前端**：大 Bundle→代码分割、频繁重渲染→memo、大列表→虚拟滚动、未优化图片→WebP

---

## 关键规则

1. **先测量后优化** – 没有数据不盲目优化
2. **性价比优先** – 高影响 + 低难度优先
3. **不破坏功能** – 优化不能引入 bug
4. **结论依据**：模型建议按当前代码、输入及实际性能证据核实
