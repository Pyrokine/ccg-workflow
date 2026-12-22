---
description: 'Agent Teams 规划 - Lead 调用后端/前端模型 并行分析，产出零决策并行实施计划'
---

<!-- CCG:TEAM:PLAN:START -->

**Core Philosophy**

- 计划明确目标、行为、真实依赖与验收标准，普通技术判断由执行者在授权内处理
- 每个子任务的文件范围必须隔离，确保并行不冲突。
- 本命令保留配置中的双路分析，模型与视角分别选择，所有模型档位保持 max，意见按当前源码及证据核实

**Guardrails**

- 本命令保留配置中的双路分析，独立就绪分析同时启动；原生 route 使用宿主能力，外部 route 使用 wrapper，参数以真实 schema 为准
- 实际执行者自评工具、模型、fresh／fork／resume 与层级，默认不新增并发、token、时长、深度或后台工具权限上限，用户明确限制与宿主实际能力继续生效
- 不写产品代码，只做分析和规划。
- 计划文件必须包含 外部模型的实际分析摘要。
- 局部技术问题查源码与文档，缺失信息影响结果或授权时再请求用户具体决定

**Steps**

1. **上下文收集**
   - 用 Glob/Grep/Read 分析项目结构、技术栈、现有代码模式。
   - 如果 `{{MCP_SEARCH_TOOL}}` 可用，优先语义检索。
   - 整理出：技术栈、目录结构、关键文件、现有模式。

2. **多模型并行分析（PARALLEL）**
   - **CRITICAL**: 必须在一条消息中同时发起两个 Bash 调用，`run_in_background: true`。
   - **工作目录**：`{{WORKDIR}}` **必须通过 Bash 执行 `pwd`（Unix）或 `cd`（Windows
     CMD）获取当前工作目录的绝对路径**，禁止从 `$HOME` 或环境变量推断。

   **FIRST Bash call ({{BACKEND_PRIMARY}})**:

   ```
   Bash({
     command: [
       "~/.claude/bin/codeagent-wrapper {{LITE_MODE_FLAG}}--progress --backend " +
         "{{BACKEND_PRIMARY}} - \"{{WORKDIR}}\" <<'EOF'",
       "ROLE_FILE: ~/.claude/.ccg/prompts/{{BACKEND_PRIMARY}}/analyzer.md",
       "<TASK>",
       "需求：$ARGUMENTS",
       "上下文：<步骤1收集的项目结构和关键代码>",
       "</TASK>",
       "OUTPUT:",
       "1) 技术可行性评估",
       "2) 推荐架构方案（精确到文件和函数）",
       "3) 详细实施步骤",
       "4) 风险评估",
       "EOF",
     ].join('\n'),
     run_in_background: true,
     description: "{{BACKEND_PRIMARY}} 后端分析"
   })
   ```

   **SECOND Bash call ({{FRONTEND_PRIMARY}}) - IN THE SAME MESSAGE**:

   ```
   Bash({
     command: [
       "~/.claude/bin/codeagent-wrapper {{LITE_MODE_FLAG}}--progress --backend " +
         "{{FRONTEND_PRIMARY}} - \"{{WORKDIR}}\" <<'EOF'",
       "ROLE_FILE: ~/.claude/.ccg/prompts/{{FRONTEND_PRIMARY}}/analyzer.md",
       "<TASK>",
       "需求：$ARGUMENTS",
       "上下文：<步骤1收集的项目结构和关键代码>",
       "</TASK>",
       "OUTPUT:",
       "1) UI/UX 方案",
       "2) 组件拆分建议（精确到文件和函数）",
       "3) 详细实施步骤",
       "4) 交互设计要点",
       "EOF",
     ].join('\n'),
     run_in_background: true,
     description: "{{FRONTEND_PRIMARY}} 前端分析"
   })
   ```

   **等待结果**:

   ```
   TaskOutput({ task_id: "<codex_task_id>", block: true, timeout: 600000 })
   TaskOutput({ task_id: "<frontend_task_id>", block: true, timeout: 600000 })
   ```

   - 按当前宿主真实 schema 使用等待工具与完成通知，回执缺失或超时保留启动未知与认领，核对原调用后再决定恢复
   - 读取实际错误，修正可恢复原因，失败与不可用分别保留；独立就绪工作继续推进，跨项综合时再汇合所需结果

3. **综合分析 + 任务拆分**
   - 双方方案按当前用户要求、源码与证据判断，沿真实宿主及用户配置选择工具、模型、fresh／fork／resume 和层级
   - 拆分为独立子任务，每个子任务：
     - 文件范围不重叠（ **强制**）
     - 如果无法避免重叠 → 设为依赖关系
     - 有具体实施步骤和验收标准
   - 依赖图记录实际前置输入，下游只等待自己的依赖就绪；稳定接口下不同模块可并行，import 关系用于追踪影响

4. **写入计划文件**
   - 路径：`.claude/team-plan/<任务名>.md`（英文短横线命名）
   - 格式：

   ```markdown
   # Team Plan: <任务名>

   ## 概述

   <一句话描述>

   ## {{BACKEND_PRIMARY}} 分析摘要

   <后端模型实际返回的关键内容>

   ## {{FRONTEND_PRIMARY}} 分析摘要

   <前端模型实际返回的关键内容>

   ## 技术方案

   <综合最优方案，含关键技术决策>

   ## 子任务列表

   ### Task 1: <名称>

   - **类型**: 前端/后端
   - **文件范围**: <精确文件路径列表>
   - **依赖**: 无 / Task N
   - **实施步骤**:
     1. <具体步骤>
     2. <具体步骤>
   - **验收标准**: <怎么算完成>

   ### Task 2: <名称>

   ...

   ## 文件冲突检查

   ✅ 无冲突 / ⚠️ 已通过依赖关系解决

   ## 并行分组

   - Layer 1 (并行): Task 1, Task 2
   - Layer 2 (依赖 Layer 1): Task 3
   ```

5. **计划交付与授权**
   - 交付当前计划与真实依赖，审批遵循 phase-guide § 3，复用相同方案批准，普通技术选择由执行者处理
   - 需要新选择或权限时提供具体选项及推荐；本命令交付规划后结束，实施沿 `/ccg:team-exec` 的实际授权继续

6. **上下文检查点**
   - 保存当前合同、决定、下一动作和准确材料索引，原身份及有效证据供后续恢复复用

**Exit Criteria**

- [ ] {{BACKEND_PRIMARY}} + {{FRONTEND_PRIMARY}} 分析完成
- [ ] 子任务文件范围无冲突
- [ ] 计划文件已写入 `.claude/team-plan/`
- [ ] 需要用户决定的方案或授权已处理，已有批准保持有效

<!-- CCG:TEAM:PLAN:END -->
