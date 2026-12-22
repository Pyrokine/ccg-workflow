---
description: 'Agent Teams 需求研究 - 并行探索代码库，产出约束集 + 可验证成功判据'
---

<!-- CCG:TEAM:RESEARCH:START -->

**Core Philosophy**

- Research 产出的是 **约束集**，不是信息堆砌。每条约束缩小解决方案空间。
- 约束告诉后续阶段"不要考虑这个方向"，使 plan 阶段能产出零决策计划。
- 输出：约束集合 + 可验证的成功判据，写入 `.claude/team-plan/<任务名>-research.md`。

**Guardrails**

- **STOP! BEFORE ANY OTHER ACTION**: 必须先做 Prompt 增强。
- 按上下文边界（context boundaries）划分探索范围，不按角色划分。
- 本命令保留配置中的双路研究，模型、工具、fresh／fork／resume 和层级按完整职责自评，原生 route 使用宿主能力，外部 route 使用 wrapper，参数以实际 schema 为准
- 默认不新增并发、token、时长、深度或后台工具权限上限，用户明确限制与宿主实际能力继续生效
- 不做架构决策——只发现约束。
- 局部技术问题内部查询，缺失信息改变结果或授权时请求具体用户决定；模型、工具与协作方式自评，所有档位保持 max

**Steps**

1. **MANDATORY: Prompt 增强**
   - **立即执行，不可跳过。**
   - 分析 $ARGUMENTS 的意图、缺失信息、隐含假设，补全为结构化需求（明确目标、技术约束、范围边界、验收标准）。
   - 整理后的需求保留原始目标、明确限制和验收条件，假设单独标明，后续派发同时传递当前有效合同

2. **代码库评估**
   - 用 Glob/Grep/Read 扫描项目结构。
   - 判断项目规模：单目录 vs 多目录。
   - 识别技术栈、框架、现有模式。

3. **定义探索边界（按上下文划分）**
   - 识别自然的上下文边界（不是功能角色）：
     - 边界 1：用户域代码（models, services, UI）
     - 边界 2：认证与授权（middleware, session, tokens）
     - 边界 3：基础设施（configs, builds, deployments）
   - 按完整独立职责组织边界，必要问题按真实宿主协议与负责人直接沟通，保持原工作归属

4. **多模型并行探索（PARALLEL）**
   - **CRITICAL**: 必须在一条消息中同时发起两个 Bash 调用。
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
       "需求：<增强后的需求>",
       "探索范围：后端相关上下文边界",
       "</TASK>",
       "OUTPUT (JSON):",
       "{",
       "  \"module_name\": \"探索的上下文边界\",",
       "  \"existing_structures\": [\"发现的关键模式\"],",
       "  \"existing_conventions\": [\"使用中的规范\"],",
       "  \"constraints_discovered\": [\"限制解决方案空间的硬约束\"],",
       "  \"open_questions\": [\"需要用户确认的歧义\"],",
       "  \"dependencies\": [\"跨模块依赖\"],",
       "  \"risks\": [\"潜在阻碍\"],",
       "  \"success_criteria_hints\": [\"可观测的成功行为\"]",
       "}",
       "EOF",
     ].join('\n'),
     run_in_background: true,
     description: "{{BACKEND_PRIMARY}} 后端探索"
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
       "需求：<增强后的需求>",
       "探索范围：前端相关上下文边界",
       "</TASK>",
       "OUTPUT (JSON):",
       "{",
       "  \"module_name\": \"探索的上下文边界\",",
       "  \"existing_structures\": [\"发现的关键模式\"],",
       "  \"existing_conventions\": [\"使用中的规范\"],",
       "  \"constraints_discovered\": [\"限制解决方案空间的硬约束\"],",
       "  \"open_questions\": [\"需要用户确认的歧义\"],",
       "  \"dependencies\": [\"跨模块依赖\"],",
       "  \"risks\": [\"潜在阻碍\"],",
       "  \"success_criteria_hints\": [\"可观测的成功行为\"]",
       "}",
       "EOF",
     ].join('\n'),
     run_in_background: true,
     description: "{{FRONTEND_PRIMARY}} 前端探索"
   })
   ```

   **等待结果**:

   ```
   TaskOutput({ task_id: "<codex_task_id>", block: true, timeout: 600000 })
   TaskOutput({ task_id: "<frontend_task_id>", block: true, timeout: 600000 })
   ```

   按当前宿主真实 schema 使用等待工具与完成通知，回执缺失或超时保留启动未知和认领，核对原调用后再决定恢复；按实际错误修正可恢复原因，独立工作继续，失败与不可用分别保留

5. **聚合与综合**
   - 合并所有探索输出为统一约束集：
     - **硬约束**：技术限制、不可违反的模式
     - **软约束**：惯例、偏好、风格指南
     - **依赖**：影响实施顺序的跨模块关系
     - **风险**：需要缓解的阻碍

6. **处理实际未决事项**
   - 普通技术问题沿源码、文档和已有证据处理，已有决定直接复用
   - 用户独有信息、新权限或未获批准的不可逆操作按 `phase-guide.md § 3` 处理，独立已授权工作继续
   - 保存真实回答与附加限制，未取得的事实写明其对当前判断的影响

7. **写入研究文件**
   - 路径：`.claude/team-plan/<任务名>-research.md`
   - 格式：

   ```markdown
   # Team Research: <任务名>

   ## 增强后的需求

   <结构化需求描述>

   ## 约束集

   ### 硬约束

   - `[HC-1]` <约束描述> — 来源：<后端/前端模型/用户>
   - `[HC-2]` ...

   ### 软约束

   - `[SC-1]` <约束描述> — 来源：<后端/前端模型/用户>
   - `[SC-2]` ...

   ### 依赖关系

   - `[DEP-1]` <模块A> → <模块B>：<原因>

   ### 风险

   - `[RISK-1]` <风险描述> — 缓解：<策略>

   ## 成功判据

   - `[OK-1]` <可验证的成功行为>
   - `[OK-2]` ...

   ## 开放问题（已解决）

   - Q1: <问题> → A: <用户回答> → 约束：`[HC/SC-N]`
   ```

8. **上下文检查点与交付**
   - 保存当前目标、服务的验收项、证据与准确材料引用，后续按实际宿主恢复原工作身份
   - 仅研究请求交付当前结论后结束本命令；作为已授权长任务的研究阶段时，将产物交负责人继续余下工作

**Exit Criteria**

- [ ] {{BACKEND_PRIMARY}} + {{FRONTEND_PRIMARY}} 探索完成
- [ ] 影响结果、范围及授权的未决选择已解决，普通技术判断由执行者处理
- [ ] 约束集 + 成功判据已写入研究文件
- [ ] 零开放问题残留

<!-- CCG:TEAM:RESEARCH:END -->
