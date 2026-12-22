---
description: '多模型协作执行 - 根据计划取得实现建议 → 验证并实施 → 多模型审计交付'
---

# Execute - 多模型协作执行

$ARGUMENTS

---

## 核心协议

- **语言协议**：与工具/模型交互用 **英语**，与用户交互用 **中文**
- **代码主权**：外部模型对文件系统 **零写入权限**，所有修改由 Claude 执行
- **成果消费**：外部建议回到当前源码、调用方和验收条件核对，复用有效代码与证据，再修正已确认差异
- **依赖处理**：下游只等待自己的实际前置条件，独立工作继续，失败和未完成状态分别保留
- **授权处理**：复用当前已批准方案，已授权的普通技术判断与阶段转换自主继续，需要新选择、新权限或未获批准的不可逆操作时等待具体决定
- **执行选择**：模型、工具、fresh／fork／resume 和层级由执行 Agent 自评，所有模型档位保持 max，沿实际宿主及用户边界执行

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
# 复用会话调用（推荐）- 原型生成（Implementation Prototype）
Bash({
  command: [
    "~/.claude/bin/codeagent-wrapper {{LITE_MODE_FLAG}}--progress --backend " +
      "<{{BACKEND_PRIMARY}}|{{FRONTEND_PRIMARY}}> resume <SESSION_ID> - \"{{WORKDIR}}\" <<'EOF'",
    "ROLE_FILE: <角色提示词路径>",
    "<TASK>",
    "需求：<任务描述>",
    "上下文：<计划内容 + 目标文件>",
    "</TASK>",
    "OUTPUT: Unified Diff Patch ONLY. Strictly prohibit any actual modifications.",
    "EOF",
  ].join('\n'),
  run_in_background: true,
  description: "简短描述"
})

# 新会话调用 - 原型生成（Implementation Prototype）
Bash({
  command: [
    "~/.claude/bin/codeagent-wrapper {{LITE_MODE_FLAG}}--progress --backend " +
      "<{{BACKEND_PRIMARY}}|{{FRONTEND_PRIMARY}}> - \"{{WORKDIR}}\" <<'EOF'",
    "ROLE_FILE: <角色提示词路径>",
    "<TASK>",
    "需求：<任务描述>",
    "上下文：<计划内容 + 目标文件>",
    "</TASK>",
    "OUTPUT: Unified Diff Patch ONLY. Strictly prohibit any actual modifications.",
    "EOF",
  ].join('\n'),
  run_in_background: true,
  description: "简短描述"
})
```

**审计调用语法**（Code Review / Audit）：

在同一条消息中并行启动 GPT、Grok 两个 `Bash` 调用，每个调用接收完整 diff、完整相关文件和计划验收规则：

| reviewer | wrapper 参数                                                                                                            | 审查重点                                 |
| -------- | ----------------------------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| GPT      | `--backend claude --no-session-persistence --claude-model {{REVIEW_GPT_MODEL}} --claude-effort {{REVIEW_GPT_EFFORT}}`   | 后端逻辑、正确性、安全、回归与测试缺口   |
| Grok     | `--backend claude --no-session-persistence --claude-model {{REVIEW_GROK_MODEL}} --claude-effort {{REVIEW_GROK_EFFORT}}` | 前端交互、可访问性、设计一致性与前端安全 |

两个外部调用使用
`~/.claude/.ccg/prompts/claude/reviewer.md`，输出按 Critical/Warning/Info 分级的 findings。外部 reviewer 不使用 `resume`
或 `SESSION_ID`。

**角色提示词**：

| 阶段 | 后端                                                                            | 前端                                                      |
| ---- | ------------------------------------------------------------------------------- | --------------------------------------------------------- |
| 实施 | `~/.claude/.ccg/prompts/{{BACKEND_PRIMARY}}/architect.md`                       | `~/.claude/.ccg/prompts/{{FRONTEND_PRIMARY}}/frontend.md` |
| 审查 | `~/.claude/.ccg/prompts/claude/reviewer.md`，供 GPT、Grok 两个外部 profile 共用 | 同左                                                      |

**会话复用**：如果 `/ccg:plan` 提供了 SESSION_ID，原型生成可以使用 `resume <SESSION_ID>`。审计调用不复用会话。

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
   - 计划文件路径（如 `.claude/plan/xxx.md`）
   - 直接的任务描述

2. **读取计划内容**：
   - 若提供了计划文件路径，读取并解析
   - 提取：任务类型、实施步骤、关键文件、SESSION_ID

3. **核对当前授权**：
   - 从当前请求、有效合同及源码确认目标、范围和方案，复用相同方案批准，信息足够时直接继续
   - 缺少 SESSION_ID 时按实际背景与成本选择新身份，关键文件沿源码定位；需要新目标、新权限或未获批准的不可逆操作时再提供具体选项

4. **任务类型判断**：

   | 任务类型 | 判断依据 | 路由 | |----------|----------|------| | **前端** | 页面、组件、UI、样式、布局 |
   {{FRONTEND_PRIMARY}} | | **后端** | API、接口、数据库、逻辑、算法 | {{BACKEND_PRIMARY}} | | **全栈**
   | 同时包含前后端 | {{BACKEND_PRIMARY}} ∥ {{FRONTEND_PRIMARY}} 并行 |

---

### 🔍 Phase 1：上下文快速检索

`[模式：检索]`

沿计划中的实际路径、函数和调用关系取得必要上下文，已知文件直接读取，跨模块定位时按收益选择 MCP 或 CLI 搜索；已有有效证据直接复用

需要语义检索且工具可用时，调用 `{{MCP_SEARCH_TOOL}}`：

```
{{MCP_SEARCH_TOOL}}({
  {{MCP_SEARCH_PARAM}}: "<基于计划内容构建的语义查询，包含关键文件、模块、函数名>",
  {{MCP_SEARCH_ROOT}}: "{{WORKDIR}}"
})
```

**检索策略**：

- 从计划的"关键文件"表格提取目标路径
- 构建语义查询覆盖：入口文件、依赖模块、相关类型定义
- 若检索结果不足，可追加 1-2 次递归检索
- **禁止**使用 Bash + find/ls 手动探索项目结构

**检索完成后**：

- 整理检索到的代码片段
- 确认已获取实施所需的完整上下文
- 进入 Phase 3

---

### 🎨 Phase 3：原型获取

`[模式：原型]`

**根据任务类型路由**：

#### Route A: 前端/UI/样式 → {{FRONTEND_PRIMARY}}

按本职责提供必要上下文及完整当前合同，长材料使用准确索引，体量由真实宿主能力判断

1. 调用 {{FRONTEND_PRIMARY}}（使用 `~/.claude/.ccg/prompts/{{FRONTEND_PRIMARY}}/frontend.md`）
2. 输入：计划内容 + 检索到的上下文 + 目标文件
3. OUTPUT: `Unified Diff Patch ONLY. Strictly prohibit any actual modifications.`
4. 前端建议按用户要求、项目设计规范和实际界面行为核对
5. 跨领域建议按当前源码、调用方和证据判断，模型与职责分别选择
6. 若计划包含 `FRONTEND_SESSION`：优先 `resume <FRONTEND_SESSION>`

#### Route B: 后端/逻辑/算法 → {{BACKEND_PRIMARY}}

1. 调用 {{BACKEND_PRIMARY}}（使用 `~/.claude/.ccg/prompts/{{BACKEND_PRIMARY}}/architect.md`）
2. 输入：计划内容 + 检索到的上下文 + 目标文件
3. OUTPUT: `Unified Diff Patch ONLY. Strictly prohibit any actual modifications.`
4. 后端建议按实际源码、接口约束和复现证据核对
5. 使用计划中真实的 `BACKEND_SESSION`，兼容旧计划的 `CODEX_SESSION`；确认原运行结束且该身份仍适用后按实际宿主续接，缺失时使用当前必要上下文创建新身份

#### Route C: 全栈 → 并行调用

1. **并行调用**（`run_in_background: true`）：
   - {{FRONTEND_PRIMARY}}：处理前端部分
   - {{BACKEND_PRIMARY}}：处理后端部分
2. 用 `TaskOutput` 等待两个模型的完整结果
3. 各自使用计划中对应的 `SESSION_ID` 进行 `resume`（若缺失则创建新会话）

**务必遵循上方 `多模型调用规范` 的 `重要` 指示**

---

### ⚡ Phase 4：编码实施

`[模式：实施]`

**Claude 作为代码主权者执行以下步骤**：

1. **读取 Diff**：解析外部模型返回的 Unified Diff Patch

2. **思维沙箱**：
   - 模拟应用 Diff 到目标文件
   - 检查逻辑一致性
   - 识别潜在冲突或副作用

3. **核对与复用**：
   - 阅读实际源码、调用方和 Diff，核对行为、接口、数据与权限影响
   - 复用满足当前要求及项目规范的代码，按证据修正已确认问题
   - 完成当前职责需要的文档与工作点，保留有效既有注释

4. **最小作用域**：
   - 变更仅限需求范围
   - **强制审查**变更是否引入副作用
   - 做针对性修正

5. **应用变更**：
   - 使用 Edit/Write 工具执行实际修改
   - **仅修改必要的代码**，严禁影响用户现有的其他功能
6. **定向验证**：
   - 保留复现问题、区分原因及验证中间行为所需的检查
   - 读取实际错误并修复当前范围内的问题，独立工作继续；完整候选的验收在 Phase 5 合并执行

---

### ✅ Phase 5：审计与交付

`[模式：审计]`

#### 5.1 集中验收与审计

完整候选形成后，按 `phase-guide.md § 9` 合并适用质量关卡和必要测试，核对当前完整目标、实际验收对象与输入；复用有效证据，独立检查继续，失败、超时、不可用和未完成分别保留

本命令保留 GPT、Grok 双路审计，按实际候选与输入核对已有评审；需要调用时并行启动两个 reviewer，输入完整相关 Diff、文件、当前合同和验收规则：

1. **GPT**（`run_in_background: true`）：
   -

   `--backend claude --no-session-persistence --claude-model {{REVIEW_GPT_MODEL}} --claude-effort {{REVIEW_GPT_EFFORT}}`
   - ROLE_FILE: `~/.claude/.ccg/prompts/claude/reviewer.md`
   - 关注：后端逻辑、正确性、安全、回归与测试缺口

2. **Grok**（`run_in_background: true`）：
   -
   `--backend claude --no-session-persistence --claude-model {{REVIEW_GROK_MODEL}}
--claude-effort {{REVIEW_GROK_EFFORT}}`
   - ROLE_FILE: `~/.claude/.ccg/prompts/claude/reviewer.md`
   - 关注：前端交互、可访问性、设计一致性与前端安全

用 `TaskOutput` 等待两个审查结果。reviewer 不使用 `resume` 或保存 `SESSION_ID`。

#### 5.2 整合修复

1. 合并 GPT、Grok 的审查意见并去重
2. 每项 finding 回到当前源码确认，再按 Critical / Warning / Info 分级
3. 执行必要的修复
4. 修复后按需重复 Phase 5.1

#### 5.3 交付确认

审计通过后，向用户报告：

```markdown
## ✅ 执行完成

### 变更摘要

| 文件            | 操作 | 说明 |
| --------------- | ---- | ---- |
| path/to/file.ts | 修改 | 描述 |

### 审计结果

- GPT：<通过/发现 N 个问题>
- Grok：<通过/发现 N 个问题>

### 实际验证与未完成项

<已执行检查、适用输入及覆盖；未完成项的具体原因与恢复条件>
```

---

## 关键规则

1. **代码主权** – 所有文件修改由 Claude 执行，外部模型零写入权限
2. **成果复用**：核对当前源码、调用方及验收条件后复用有效代码，修正已确认问题
3. **结论依据**：模型建议与计划按当前用户要求、源码及证据判断
4. **最小变更** – 仅修改必要的代码，不引入副作用
5. **强制审计** – 变更后必须进行多模型 Code Review

---

## 使用方法

```bash
# 执行计划文件
/ccg:execute .claude/plan/功能名.md

# 直接执行任务（适用于已在上下文中讨论过的计划）
/ccg:execute 根据之前的计划实施用户认证功能
```

---

## 与 /ccg:plan 的关系

1. `/ccg:plan` 生成计划 + SESSION_ID
2. 当前目标和方案已获授权后
3. `/ccg:execute` 读取计划，复用 SESSION_ID，执行实施
