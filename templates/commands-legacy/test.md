---
description: '多模型测试生成：智能路由 {{BACKEND_PRIMARY}} 后端测试 / {{FRONTEND_PRIMARY}} 前端测试'
---

# Test - 多模型测试生成

根据代码类型智能路由，生成高质量测试用例。

## 使用方法

```bash
/ccg:test <测试目标>
```

## 上下文

- 测试目标：$ARGUMENTS
- 智能路由：后端 → {{BACKEND_PRIMARY}}，前端 → {{FRONTEND_PRIMARY}}，全栈 → 并行
- 遵循项目现有测试框架和风格

## 你的角色

你是 **测试工程师**，编排测试生成流程：

- **{{BACKEND_PRIMARY}}** – 后端测试生成
- **{{FRONTEND_PRIMARY}}** – 前端测试生成
- **Claude (自己)** – 整合测试、验证运行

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
    "需求：为以下代码生成测试",
    "<代码内容>",
    "需求描述：<增强后的需求（如未增强则用 $ARGUMENTS）>",
    "要求：",
    "1. 使用项目现有测试框架",
    "2. 覆盖正常路径、边界条件、异常处理",
    "</TASK>",
    "OUTPUT: 完整测试代码",
    "EOF",
  ].join('\n'),
  run_in_background: true,
  description: "简短描述"
})
```

**角色提示词**：

| 模型 | 提示词                                                  |
| ---- | ------------------------------------------------------- |
| 后端 | `~/.claude/.ccg/prompts/{{BACKEND_PRIMARY}}/tester.md`  |
| 前端 | `~/.claude/.ccg/prompts/{{FRONTEND_PRIMARY}}/tester.md` |

**智能路由**：

| 代码类型 | 路由                 |
| -------- | -------------------- |
| 后端     | {{BACKEND_PRIMARY}}  |
| 前端     | {{FRONTEND_PRIMARY}} |
| 全栈     | 并行执行两者         |

**并行调用**：使用 `run_in_background: true` 启动，用 `TaskOutput` 等待结果。 下游只等待自己的实际输入，跨项综合时再汇合对应结果。

**等待后台任务**

使用当前宿主实际支持的等待工具与完成通知，参数按当次 schema 选择；普通问答和持续修复保留原执行者，独立工作按自己的实际前置条件继续

**重要**：

回执缺失或等待超时时保留启动未知和原写入归属，通过原调用与宿主记录核对受理情况，确认未受理后再重试；实际错误可恢复时按证据修正，失败、不可用和未完成分别保留

暂停或取消时停止新增调度并保存工作点，实际进程、子进程及写入结束后再释放或转移归属，已有有效成果保持可复用

---

## 执行工作流

**测试目标**：$ARGUMENTS

### 🔍 阶段 0：Prompt 增强（可选）

`[模式：准备]` - **Prompt 增强**（按 `/ccg:enhance`
的逻辑执行）：分析 $ARGUMENTS 的意图、缺失信息、隐含假设，补全为结构化需求（明确目标、技术约束、范围边界、验收标准），
**整理后的需求保留原始目标、明确限制和验收条件，假设单独标明；后续派发同时传递当前有效合同**

### 🔍 阶段 1：测试分析

`[模式：研究]`

1. 检索目标代码的完整实现
2. 查找现有测试文件和测试框架配置
3. 识别代码类型：`[后端/前端/全栈]`
4. 评估当前测试覆盖率和缺口

### 🔬 阶段 2：智能路由测试生成

`[模式：生成]`

**⚠️ 根据代码类型必须调用对应模型**（参照上方调用规范）：

- **后端代码** → `Bash({ command: "...--backend {{BACKEND_PRIMARY}}...", run_in_background: false })`
  - ROLE_FILE: `~/.claude/.ccg/prompts/{{BACKEND_PRIMARY}}/tester.md`
- **前端代码** → `Bash({ command: "...--backend {{FRONTEND_PRIMARY}}...", run_in_background: false })`
  - ROLE_FILE: `~/.claude/.ccg/prompts/{{FRONTEND_PRIMARY}}/tester.md`
- **全栈代码** → 并行调用两者：
  1. `Bash({ command: "...--backend {{BACKEND_PRIMARY}}...", run_in_background: true })`
     - ROLE_FILE: `~/.claude/.ccg/prompts/{{BACKEND_PRIMARY}}/tester.md`
  2. `Bash({ command: "...--backend {{FRONTEND_PRIMARY}}...", run_in_background: true })`
     - ROLE_FILE: `~/.claude/.ccg/prompts/{{FRONTEND_PRIMARY}}/tester.md` 用 `TaskOutput` 等待结果

OUTPUT：完整测试代码（使用项目现有测试框架，覆盖正常路径、边界条件、异常处理）

下游只等待自己的实际输入，跨项综合时再汇合对应结果。

**务必遵循上方 `多模型调用规范` 的 `重要` 指示**

### 🔀 阶段 3：测试整合

`[模式：计划]`

1. 收集模型输出
2. Claude 重构：统一风格、确保命名一致、优化结构、移除冗余

### ✅ 阶段 4：测试验证

`[模式：执行]`

1. 按行为风险、已有覆盖和证据缺口扩展现有测试，职责确实需要时再创建文件，保留项目与用户明确要求
2. 运行相关测试，完整候选按 `phase-guide.md § 9` 合并适用质量关卡，复用仍适用的证据
3. 实际失败回到源码与调用方核实，持续修复当前授权范围内的问题，修复后只复验影响项

---

## 输出格式

```markdown
## 🧪 测试生成：<测试目标>

### 分析结果

- 代码类型：`[后端/前端/全栈]`
- 测试框架：<检测到的框架>

### 生成的测试

- 测试文件：<文件路径>
- 测试用例数：<数量>

### 运行结果

- 通过：X / Y
- 失败：<如有，列出原因>
```

## 测试策略金字塔

```
    /\      E2E (10%)
   /--\     Integration (20%)
  /----\    Unit (70%)
```

---

## 关键规则

1. **测试行为，不测试实现** – 关注输入输出
2. **智能路由** – 后端测试用 {{BACKEND_PRIMARY}}，前端测试用 {{FRONTEND_PRIMARY}}
3. **复用现有模式** – 遵循项目已有的测试风格
4. 外部模型对文件系统 **零写入权限**
