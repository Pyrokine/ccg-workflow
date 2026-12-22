---
description: '多模型协作规划 - 上下文检索 + 双模型分析 → 生成 Step-by-step 实施计划'
---

# Plan - 多模型协作规划

$ARGUMENTS

---

## 核心协议

- **语言协议**：与工具/模型交互用 **英语**，与用户交互用 **中文**
- **强制并行**：后端/前端模型调用必须使用 `run_in_background: true`（包含单模型调用，避免阻塞主线程）
- **代码主权**：外部模型对文件系统 **零写入权限**，所有修改由 Claude 执行
- **止损机制**：当前阶段输出通过验证前，不进入下一阶段
- **仅规划**：本命令允许读取上下文与写入 `.claude/plan/*` 计划文件，但 **禁止修改产品代码**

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
    "需求：<增强后的需求>",
    "上下文：<检索到的项目上下文>",
    "</TASK>",
    "OUTPUT: Step-by-step implementation plan with pseudocode. DO NOT modify any files.",
    "EOF",
  ].join('\n'),
  run_in_background: true,
  description: "简短描述"
})
```

**角色提示词**：

| 阶段 | 后端                                                      | 前端                                                       |
| ---- | --------------------------------------------------------- | ---------------------------------------------------------- |
| 分析 | `~/.claude/.ccg/prompts/{{BACKEND_PRIMARY}}/analyzer.md`  | `~/.claude/.ccg/prompts/{{FRONTEND_PRIMARY}}/analyzer.md`  |
| 规划 | `~/.claude/.ccg/prompts/{{BACKEND_PRIMARY}}/architect.md` | `~/.claude/.ccg/prompts/{{FRONTEND_PRIMARY}}/architect.md` |

**会话复用**：记录实际宿主返回的可续接身份及来源，wrapper 的后端身份使用 `BACKEND_SESSION`，兼容读取旧计划中的 `CODEX_SESSION`；原生调用按宿主实际身份续接，无可恢复身份时保持缺失，后续执行使用必要上下文创建新身份

**等待后台任务**

使用当前宿主实际支持的等待工具与完成通知，参数按当次 schema 选择；普通问答和持续修复保留原执行者，独立工作按自己的实际前置条件继续

**重要**：

回执缺失或等待超时时保留启动未知和原写入归属，通过原调用与宿主记录核对受理情况，确认未受理后再重试；实际错误可恢复时按证据修正，失败、不可用和未完成分别保留

暂停或取消时停止新增调度并保存工作点，实际进程、子进程及写入结束后再释放或转移归属，已有有效成果保持可复用

---

## 执行工作流

**规划任务**：$ARGUMENTS

### 🔍 Phase 1：上下文全量检索

`[模式：研究]`

#### 1.1 Prompt 增强（必须首先执行）

**Prompt 增强**（按 `/ccg:enhance`
的逻辑执行）：分析 $ARGUMENTS 的意图、缺失信息、隐含假设，补全为结构化需求（明确目标、技术约束、范围边界、验收标准），
**整理后的需求保留原始目标、明确限制和验收条件，假设单独标明；后续派发同时传递当前有效合同**

#### 1.2 上下文检索

**调用 `{{MCP_SEARCH_TOOL}}` 工具**：

```
{{MCP_SEARCH_TOOL}}({
  {{MCP_SEARCH_PARAM}}: "<基于增强后需求构建的语义查询>",
  {{MCP_SEARCH_ROOT}}: "{{WORKDIR}}"
})
```

- 使用自然语言构建语义查询（Where/What/How）
- **禁止基于假设回答**
- 若 MCP 不可用：回退到 Glob + Grep 进行文件发现与关键符号定位

#### 1.3 完整性检查

- 必须获取相关类、函数、变量的 **完整定义与签名**
- 若上下文不足，触发 **递归检索**
- 优先输出：入口文件 + 行号 + 关键符号名；必要时补充最小代码片段（仅用于消除歧义）

#### 1.4 需求对齐

- 若需求仍有模糊空间， **必须**向用户输出引导性问题列表
- 直至需求边界清晰（无遗漏、无冗余）

### 💡 Phase 2：多模型协作分析

`[模式：分析]`

#### 2.1 分发输入

**并行调用** {{BACKEND_PRIMARY}} 和 {{FRONTEND_PRIMARY}}（`run_in_background: true`）：

将 **原始需求**（不带预设观点）分发给两个模型：

1. **{{BACKEND_PRIMARY}} 后端分析**：
   - ROLE_FILE: `~/.claude/.ccg/prompts/{{BACKEND_PRIMARY}}/analyzer.md`
   - 关注：技术可行性、架构影响、性能考量、潜在风险
   - OUTPUT: 多角度解决方案 + 优劣势分析

2. **{{FRONTEND_PRIMARY}} 前端分析**：
   - ROLE_FILE: `~/.claude/.ccg/prompts/{{FRONTEND_PRIMARY}}/analyzer.md`
   - 关注：UI/UX 影响、用户体验、视觉设计
   - OUTPUT: 多角度解决方案 + 优劣势分析

使用实际宿主的等待与完成机制取得两路结果，记录真实可续接身份；wrapper 后端记录为 `BACKEND_SESSION`，前端记录为 `FRONTEND_SESSION`，无可恢复身份时注明缺失

#### 2.2 交叉验证

整合各方思路，进行迭代优化：

1. **识别一致观点**（强信号）
2. **识别分歧点**（需权衡）
3. **结论核实**：双方建议回到当前要求、源码与证据判断，模型与职责分别选择
4. **逻辑推演**：消除方案中的逻辑漏洞

#### 2.3（可选但推荐）双模型产出“计划草案”

为降低 Claude 合成计划的遗漏风险，可并行让两个模型输出“计划草案”（仍然 **不允许**修改文件）：

1. **{{BACKEND_PRIMARY}} 计划草案**（当前后端视角）：
   - ROLE_FILE: `~/.claude/.ccg/prompts/{{BACKEND_PRIMARY}}/architect.md`
   - OUTPUT: Step-by-step plan + pseudocode（重点：数据流/边界条件/错误处理/测试策略）

2. **{{FRONTEND_PRIMARY}} 计划草案**（当前前端视角）：
   - ROLE_FILE: `~/.claude/.ccg/prompts/{{FRONTEND_PRIMARY}}/architect.md`
   - OUTPUT: Step-by-step plan + pseudocode（重点：信息架构/交互/可访问性/视觉一致性）

用 `TaskOutput` 等待两个模型的完整结果，并记录其建议的关键差异点。

#### 2.4 生成实施计划（Claude 最终版）

综合双方分析，生成 **Step-by-step 实施计划**：

```markdown
## 📋 实施计划：<任务名称>

### 任务类型

- [ ] 前端 (→ {{FRONTEND_PRIMARY}})
- [ ] 后端 (→ {{BACKEND_PRIMARY}})
- [ ] 全栈 (→ 并行)

### 技术方案

<综合双模型分析的最优方案>

### 实施步骤

1. <步骤 1> - 预期产物
2. <步骤 2> - 预期产物
   ...

### 关键文件

| 文件                    | 操作 | 说明 |
| ----------------------- | ---- | ---- |
| path/to/file.ts:L10-L50 | 修改 | 描述 |

### 风险与缓解

| 风险 | 缓解措施 |
| ---- | -------- |

### SESSION_ID（供 /ccg:execute 使用）

- BACKEND_SESSION: <实际返回的可续接身份，缺失时注明>
- FRONTEND_SESSION: <实际返回的可续接身份，缺失时注明>
```

### ⛔ Phase 2 结束：计划交付（非执行）

**`/ccg:plan` 的职责到此结束，必须执行以下动作**：

1. 向用户展示完整实施计划（含伪代码）
2. 将计划保存至 `.claude/plan/<功能名>.md`（功能名从需求中提取，如 `user-auth`、`payment-module` 等）
3. 以 **加粗文本**输出提示（必须使用实际保存的文件路径）：

   ***

   **📋 计划已生成并保存至 `.claude/plan/实际功能名.md`**

   **请审查上述计划，您可以：**
   - 🔧 **修改计划**：告诉我需要调整的部分，我会更新计划
   - ▶️ **执行计划**：复制以下命令到新会话执行

   ```
   /ccg:execute .claude/plan/实际功能名.md
   ```

   ***

   **⚠️ 注意**：上面的 `实际功能名.md` 必须替换为你实际保存的文件名！

4. **立即终止当前回复**（Stop here. No more tool calls.）

**⚠️ 绝对禁止**：

- ❌ 问用户 "Y/N" 然后自动执行（执行是 `/ccg:execute` 的职责）
- ❌ 对产品代码进行任何写操作
- ❌ 自动调用 `/ccg:execute` 或任何实施动作
- ❌ 在用户未明确要求修改时继续触发模型调用

---

## 计划保存

规划完成后，将计划保存至：

- **首次规划**：`.claude/plan/<功能名>.md`
- **迭代版本**：`.claude/plan/<功能名>-v2.md`、`.claude/plan/<功能名>-v3.md`...

计划文件写入应在向用户展示计划前完成。

---

## 计划修改流程

如果用户要求修改计划：

1. 根据用户反馈调整计划内容
2. 更新 `.claude/plan/<功能名>.md` 文件
3. 重新展示修改后的计划
4. 再次提示用户审查或执行

---

## 后续步骤

用户审查满意后， **手动**执行：

```bash
/ccg:execute .claude/plan/<功能名>.md
```

---

## 关键规则

1. **仅规划不实施** – 本命令不执行任何代码变更
2. **不问 Y/N** – 只展示计划，让用户决定下一步
3. **结论依据**：模型建议按当前要求、源码与证据核实
4. 外部模型对文件系统 **零写入权限**
5. **执行身份交接**：记录可用的 `BACKEND_SESSION` / `FRONTEND_SESSION` 或真实原生身份，缺失时注明；旧计划的 `CODEX_SESSION` 继续兼容，执行时按实际宿主续接
