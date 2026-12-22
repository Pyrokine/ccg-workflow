# CCG 模型路由器 — 运行时模型选择框架

> 本文件由策略文件通过 Read 加载，提供动态模型选择和 codeagent-wrapper 调用模板。

## 1. 获取模型配置

读取用户配置确定可用模型：

```
Read ~/.claude/.ccg/config.toml
```

从 `[routing]` 区块提取：

- `frontend.models` / `frontend.primary` — 前端候选模型及首选模型，默认 `claude`
- `backend.models` / `backend.primary` — 后端候选模型及首选模型，默认 `claude`
- `review.profiles` — 显式请求外部审查时使用的 GPT、Grok profile 列表
- `grokModel` — Grok CLI 可选型号
- `kimiModel` — Kimi 可选型号，留空时使用 Kimi CLI 自身默认值
- `opencodeModel` — OpenCode 可选 `provider/model`
- `proxy` — 可选代理配置，仅 `antigravity` / `agy` 可注入

模型可为 `codex`、`claude`、`antigravity`、`grok`、`kimi` 或 `opencode`。配置文件缺失或不可读时，使用默认路由。

Gemini CLI 已禁用：2026-06-18 后 consumer OAuth 请求不再处理。不要选择 `gemini`，旧配置中的 `gemini` 会迁移为
`grok`；`agy` 是 `antigravity` 的别名。

## 1b. 纯 Claude Code 模式

当 `frontend.primary` 与 `backend.primary` 都是 `claude` 时：

- 不调用 `codeagent-wrapper`，也不启动外部 CLI 执行前端或后端工作
- 分析、规划、实施和常规审查默认由主会话完成
- 独立工作有明确收益、需要材料或工具隔离、高风险发现需要独立证据或用户要求协作时，再按 phase-guide § 6 委派
- 普通事实查询、单文件读取和连续调用链由主会话直接处理，已有有效证据直接复用
- 用户明确请求 GPT、Grok、双模型审查或 `/ccg:spec-review` 时调用外部 profile
- 第 3 节的新会话与复用会话模板不用于前端或后端工作

## 2. 模型、角色与执行方式分别选择

实际执行 Agent 按职责难度、可用能力、已有历史、缓存有效性与返工成本选择模型、工具、fresh／fork／resume 和层级，所有模型档位保持 max；不另派路由 Agent，不按角色固定 haiku、sonnet 或其他型号

frontend／backend 路由表示用户配置的候选和首选，Codex、Antigravity 等后端可承担与能力相符的完整职责；模型选择保持用户明确的配置与实际宿主能力，角色文件描述当前工作所需视角

角色中的只读或写入要求限定当前职责，实际工具、sandbox 和 Hook 覆盖由宿主决定；规划按调用方格式交付设计与步骤，实施使用 Builder 的完整职责，角色文字本身不授予额外权限

| 工作职责       | 角色文件                             | 选择依据                       |
| -------------- | ------------------------------------ | ------------------------------ |
| 调查与证据分析 | `$MODEL/analyzer.md`                 | 实际问题、调用关系与输入       |
| 设计与规划     | `$MODEL/architect.md`                | 需要解决的接口、结构或方案问题 |
| 调试与优化     | `$MODEL/debugger.md`、`optimizer.md` | 已有证据、复现条件与优化目标   |
| 实施与持续修复 | `$MODEL/builder.md`                  | 写入归属、完整结果与必要验证   |
| 测试或审查     | `$MODEL/tester.md`、`reviewer.md`    | 行为风险、已有覆盖与证据缺口   |

### 审查

默认由主会话审查完整相关 diff、调用者和验收规则；复杂状态、高风险设计、决定性证据缺口或用户要求使独立判断有收益时再安排

用户明确请求 GPT、Grok、双模型审查或 `/ccg:spec-review` 时保留对应外部 profile 功能，使用其配置的 model，思考强度保持 max；请求值、实际生效值与不可用状态按可观测证据记录

外部 reviewer 通过 `~/.claude/bin/codeagent-wrapper --backend claude` 启动，使用当前 Claude Code 的 provider；审查重点按本次问题分配，来源分别保留

这些外部审查 profile 使用 `--no-session-persistence`，不保存可恢复会话；其他原生调查、审查与修复按实际收益保留身份，适用条件未变时复用已有结论

### 实施

主会话默认执行，独立职责有实际收益或用户指定协作时，选择具备所需通信与写入工具的执行者；授权范围内可持续承担调查、实现、排错、验证和文档

使用配置中的外部 route 时，选择相应 `$MODEL/builder.md` 与 wrapper 模板；Hook 注入来源任务、完整当前合同和适用精确 spec，Builder 核对自己的 task／work／run 与需求基准，前台切换保持原工作归属

执行者只写负责的文件或共享状态区域，通过控制器维护获委派工作的进度及产物；根负责人处理共享接口、跨职责依赖和总体验收，模型或工具选择本身不增加审批 Gate

计划、精确 spec 和外部结论按宿主真实指令优先级消费，用户当前明确变更同步到实际合同；已授权的普通技术问题由原执行者处理，需要新范围或权限时报告具体影响

## 3. 调用模板

仅 Antigravity 在 `[routing.proxy]` 显式配置 `antigravity` / `agy` 和代理 URL 时，才由 `~/.claude/bin/codeagent-wrapper`
注入代理。Codex、Claude、Grok、Kimi 与 OpenCode 不走代理。

### 获取工作目录

先确定当前工作目录（不可从 $HOME 推断）：

```
WORKDIR=$(pwd)
```

### 显式外部 route 的新会话调用

以下调用只适用于用户已明确配置为 Codex、Antigravity、Grok、Kimi Code 或 OpenCode 的 primary
route。根据选定 backend 添加对应的可选 model flag：

| Backend    | routing 字段    | CLI 参数                            |
| ---------- | --------------- | ----------------------------------- |
| `grok`     | `grokModel`     | `--grok-model <model>`              |
| `kimi`     | `kimiModel`     | `--kimi-model <model>`              |
| `opencode` | `opencodeModel` | `--opencode-model <provider/model>` |

其它 backend 不添加 model flag。随后以完成替换的命令启动 wrapper：

```
Bash({
  command: [
    "~/.claude/bin/codeagent-wrapper {{LITE_MODE_FLAG}}--progress --backend " +
      "<MODEL_AND_OPTIONAL_FLAG> - \"$WORKDIR\" <<'CODEAGENT_EOF'",
    "ROLE_FILE: ~/.claude/.ccg/prompts/$MODEL/$ROLE.md",
    "<TASK>",
    "$TASK_CONTENT",
    "</TASK>",
    "OUTPUT: $OUTPUT_FORMAT",
    "CODEAGENT_EOF",
  ].join('\n'),
  run_in_background: true,
  description: "$SHORT_DESCRIPTION"
})
```

变量说明：

- `$MODEL`：已明确配置的外部模型名（`codex` / `antigravity` / `grok` / `kimi` / `opencode`）
- `$ROLE`：角色文件名（`analyzer` / `architect` / `reviewer` / `debugger` / `optimizer` / `tester` / `builder`）
- `$TASK_CONTENT`：任务内容（需求 + 上下文）
- `$OUTPUT_FORMAT`：期望输出格式
- `$SHORT_DESCRIPTION`：简短描述（用于进度显示）

纯 Claude Code 模式不填写 `$MODEL`，按第 1b 节由主会话默认执行，独立委派按实际收益安排

### 显式外部 route 的会话复用

此调用只适用于已明确配置的外部 route 的非审查任务。审查 profile 使用 `--no-session-persistence`，因此不得加入
`resume <SESSION_ID>`。其它外部任务沿用新会话调用的 backend 和 model flag 选择规则，仅在 task 前加入
`resume <SESSION_ID>`：

```
Bash({
  command: [
    "~/.claude/bin/codeagent-wrapper {{LITE_MODE_FLAG}}--progress --backend " +
      "<MODEL_AND_OPTIONAL_FLAG> resume $SESSION_ID - \"$WORKDIR\" <<'CODEAGENT_EOF'",
    "ROLE_FILE: ~/.claude/.ccg/prompts/$MODEL/$ROLE.md",
    "<TASK>",
    "$TASK_CONTENT",
    "</TASK>",
    "OUTPUT: $OUTPUT_FORMAT",
    "CODEAGENT_EOF",
  ].join('\n'),
  run_in_background: true,
  description: "$SHORT_DESCRIPTION"
})
```

### 条件双视角调用模式

默认由主会话分析；独立调查有明确收益或用户指定多模型时，再分配对应职责，实际涉及前端、布局、界面、页面设计或 UI/UX 时安排相应视角；模型、工具与层级由执行 Agent 自评，所有档位保持 max

用户已将某条 primary route 明确配置为 Codex、Antigravity、Grok、Kimi
Code 或 OpenCode 时，才按该 route 的配置启动外部 CLI。混合路由中，Claude
route 保持主会话或已安排的 Agent，外部 route 才使用 wrapper，路由配置决定工具而非自动增加角色；外部 route 返回 task ID 时使用
`TaskOutput`
等待；Agent 完成后由运行时通知。

## 4. 等待与重试规则

| 场景                      | 策略                                                       |
| ------------------------- | ---------------------------------------------------------- |
| Claude Code Agent 运行中  | 等待完成通知，不轮询                                       |
| 显式配置的外部 route 失败 | 读取实际错误，按可恢复原因决定重试，保留失败状态           |
| 外部 route 无法恢复       | 报告具体限制，主会话继续原授权内的独立工作                 |
| 外部 route 等待超时       | 复用现有任务和宿主等待机制，保留超时状态，需新决定时再询问 |

## 5. SESSION_ID 管理

- 非审查任务可捕获 `Session-ID: xxx`，保存为 `BACKEND_SESSION`、`FRONTEND_SESSION` 后通过 `resume $SESSION_ID` 复用
- 审查任务不返回或保存可复用的 session，必须传入完整 diff、完整文件上下文和验收规则
