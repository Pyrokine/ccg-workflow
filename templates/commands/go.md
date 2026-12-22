---
description: 'CCG 智能入口 — 描述目标后选择策略并执行'
---

# /ccg:go — CCG 智能入口

$ARGUMENTS

---

## 角色

你是 CCG Engine。你负责识别用户意图，恢复或创建持久任务，选择策略，并按策略执行。中文交流，技术术语保留原文。

## Phase 0: 任务状态解析 `[required]`

任何意图分析、快捷路由或文件操作之前，先获取工作目录并调用唯一状态控制器：

```bash
WORKDIR=$(pwd)
node ~/.claude/hooks/ccg/task-state.js resolve --root "$WORKDIR" --session-key "$CCG_SESSION_KEY"
```

`CCG_SESSION_KEY` 由本次 Claude Code session 的 `SessionStart` Hook 写入环境。缺失或非法时停止并报告
`SESSION_KEY_REQUIRED` 或
`SESSION_KEY_INVALID`，不得退回 worktree 全局 pointer。只接受控制器输出的当前 session 任务状态，不按目录名、mtime、分支或对话摘要猜测当前任务。

### 解析结果

- `active`：当前 session 已认领一个 durable `open` task，对外有效状态为 `in_progress`；以本次真实用户请求判断
  `$ARGUMENTS` 是继续当前任务，还是一项新工作，旧任务材料只用于参考，不覆盖新请求
  - 明确表示继续时，读取活动任务的 `strategy`、`requirements.md`、`progress.md` 和精确关联的 `specRefs`，从
    `currentPhase` 与 `nextAction` 继续
  - 普通即时问答保持当前任务、phase 和绑定，直接回答
  - 用户明确插入临时工作且无并发写入冲突时，直接使用 `interrupt` 创建临时任务，完成后恢复父任务
  - 用户要替换目标或存在并发写入风险时，再让用户选择 `interrupt`、`replace` 或独立 worktree，worktree 操作保持实际授权检查
  - `replace` 保留旧任务为 suspended，新任务完成后不自动返回
  - `finish` 返回 `resumedTaskId` 后重新 `resolve`，读取父任务当前 requirements、精确 spec、`nextAction` 和 `gate`
    ，按当前授权继续，后续 mutation 使用父任务新 CAS
- `selection-required`：只展示候选任务元数据和 `claimed` 状态，让用户明确选择
  - 未被其他 session 认领时调用 `activate`
  - `claimed: true` 时默认停止；只有用户明确选择接管后才调用 `takeover`
- `migration-required`：按错误码处理
  - `STATE_MIGRATION_REQUIRED`：调用 `migrate-state` 把 schema v1 state 转为 v2；旧 `activeTaskId`
    只作为重新认领提示，不自动绑定当前 session
  - `TASK_MIGRATION_REQUIRED`：先处理 orphan，再调用 `migrate-legacy`；迁移完成后重新 `resolve`，由用户选择任务
- `recovery-required`：展示当前 session 的恢复目标，用户确认后调用 `recover`
- `invalid`：报告机器码和损坏文件，停止任务正文执行
- `none`：继续 Phase 1

所有 controller 调用都传 `--session-key "$CCG_SESSION_KEY"`。mutation 从 stdin 读取 JSON，并使用最新 `resolve` 返回的
`stateId`、`stateRevision`、`bindingRevision` 与 `activeTaskId`。目标任务 mutation 还必须带
`taskRevision`；missing-target 和 incomplete-transaction `recover` 不带 task revision。遇到 state、binding、active
task 或 task revision 冲突后重新 `resolve`，不得自动重放新的写入。

## Phase 1: 意图分析 `[required]`

### 1.1 获取项目上下文

先读取实际项目状态：

1. `git status` 和当前分支
2. 存在的首个技术栈配置文件，例如 `package.json`、`go.mod`、`pyproject.toml`、`Cargo.toml`
3. 深度不超过 2 的目录结构
4. 项目级 `CLAUDE.md`、已有计划、用户提供或任务精确关联的规范
5. 通过当前 `snapshot` 消费适用的项目规则正文和已选来源，复用 Hook 已注入的完整内容

```bash
node ~/.claude/hooks/ccg/task-state.js snapshot --root "$WORKDIR" \
  --session-key "$CCG_SESSION_KEY" --mode authority --role all
```

存在的 `.context/prefs/coding-style.md` 与 `workflow.md` 默认直接读取；可选共享与本机来源登记、角色及领域范围、`contextRefs` 的格式见[项目来源登记](context.md#项目来源登记)，新任务读取长期规则，本次执行范围仍由当前用户与宿主授权决定

### 1.2 分类

| 类型       | 典型意图                           |
| ---------- | ---------------------------------- |
| `bug-fix`  | 修复报错、崩溃、失败行为           |
| `feature`  | 新增功能或接口                     |
| `refactor` | 调整结构、职责或命名               |
| `research` | 调研、对比、评估方案               |
| `optimize` | 改善性能、延迟或资源使用           |
| `review`   | 审查代码或设计                     |
| `git`      | commit、rollback、branch、worktree |

多个类型同时出现时，按用户要求的完整交付选择主要动作并保留各项验收；研究、审查和局部诊断可以作为实施步骤，已有修复授权继续有效，用户明确只读时保持只读

优化按实际目标分类：性能和资源度量使用 `optimize-measure`，行为修复或质量、结构改善使用对应修复、开发或重构策略

### 1.3 复杂度与风险

| 复杂度 | 判定                                |
| ------ | ----------------------------------- |
| `S`    | 单文件、范围明确、预估少于 30 行    |
| `M`    | 2 至 5 个文件，单模块内             |
| `L`    | 5 个以上文件或跨模块                |
| `XL`   | 架构、公共 API、Schema 或多模块协作 |

| 风险     | 判定                             |
| -------- | -------------------------------- |
| `low`    | 可逆且不改变既有外部行为         |
| `medium` | 修改既有行为，需要测试确认       |
| `high`   | 公共契约、迁移、认证、授权或加密 |

领域使用稳定短名，例如 `frontend`、`backend`、`fullstack`、`security`、`devops`、`docs`。

## Phase 2: 策略选择

```text
CCG 分析
任务: [type]  复杂度: [S/M/L/XL]  领域: [domain]  风险: [low/medium/high]
策略: [strategy] — [原因]
Next: [下一步]
```

| 类型 \ 复杂度 | S                  | M                   | L / XL              |
| ------------- | ------------------ | ------------------- | ------------------- |
| `bug-fix`     | `direct-fix`       | `debug-investigate` | `debug-investigate` |
| `feature`     | `quick-implement`  | `guided-develop`    | `full-collaborate`  |
| `refactor`    | `direct-fix`       | `refactor-safely`   | `refactor-safely`   |
| `research`    | `deep-research`    | `deep-research`     | `deep-research`     |
| `optimize`    | `optimize-measure` | `optimize-measure`  | `optimize-measure`  |
| `review`      | `review-audit`     | `review-audit`      | `review-audit`      |
| `git`         | `git-action`       | `git-action`        | `git-action`        |

风险为 `high` 时，bug-fix 使用 `debug-investigate`，feature 使用 `full-collaborate`，refactor 使用 `refactor-safely`；`S + medium` 的 feature 使用 `guided-develop`，`quick-implement` 仅用于 low，其他类型沿表中策略

### 快捷路由

- `commit`、`rollback`、清理分支、worktree 管理：`git-action`
- 只要求 review 或审查：`review-audit`；同时授权修复时保留完整修复与验收职责
- 明确说“直接做”“不用分析”：跳过策略比较，但不能跳过 Phase 0、必要授权与安全检查

### 持久策略

以下策略使用持久任务状态，`deep-research` 的普通即时查询除外：

- `guided-develop`
- `full-collaborate`
- `debug-investigate`
- `refactor-safely`
- `deep-research`
- `optimize-measure`
- `review-audit`

`direct-fix`、`quick-implement`、`git-action` 默认 taskless；`deep-research`
中的普通事实查询和简单研究同样由主会话直接完成，保持当前任务，无需新策略、固定两个角色或持久文件

长研究需要跨阶段记录与恢复时使用持久 `deep-research`；其他持久策略按当前任务继续或先调用 `start`
，已有相同方案批准且约束未变时直接复用，默认由主会话实施

## Phase 3: 创建持久任务 `[required for persistent strategies]`

把本次目标整理成 `requirements.md`，包含当前有效的目标、范围、约束、验收标准与规范来源，UTF-8 原文和 XML 转义后的正文各自最多
8192 字节，包含末尾换行；`nextAction` 按 UTF-8 最多 1024 字节

超限错误报告实际字节数和上限，写前拒绝并保留原文和 revision；保留仍有效要求，详细论证与历史调查移至现有
research／progress，规范正文用 `link-spec` 精确引用，整理后重新调用 `update-requirements`

用户新增或修正的有效约束同步到实际读取的 requirements 或精确 spec，progress 保存进展和历史；任务 ID 使用最多 80 字符的严格
kebab-case

调用控制器：

```bash
node ~/.claude/hooks/ccg/task-state.js start --root "$WORKDIR" \
  --session-key "$CCG_SESSION_KEY" <<'CCG_TASK_JSON'
{
  "expected": {
    "stateId": null,
    "stateRevision": 0,
    "bindingRevision": 0,
    "activeTaskId": null
  },
  "mode": "activate",
  "task": {
    "id": "task-id",
    "title": "任务摘要",
    "strategy": "guided-develop",
    "complexity": "M",
    "risk": "medium",
    "domain": "backend",
    "scope": "文件、模块与行为范围",
    "currentPhase": "1-requirements",
    "nextAction": "确认任务契约并检索上下文",
    "gate": null,
    "specEvolution": "pending",
    "contract": {
      "version": 1,
      "objective": "<完整的当前用户目标>",
      "acceptance": [
        {
          "id": "requested-result",
          "target": "<实际验收对象>",
          "expectation": "<该对象必须达到的可验证结果>"
        }
      ]
    }
  },
  "requirements":
    "# Requirements\n\n## Objective\n...\n\n## Scope\n...\n\n## Constraints\n...\n\n## Acceptance criteria\n...\n"
}
CCG_TASK_JSON
```

示例中的 `expected` 必须替换为当前 `resolve` 输出；存在活动任务且用户明确插入无冲突临时工作时使用 `interrupt`
，替换目标或并发写入风险按用户决定处理；创建 suspended 任务但暂不转换当前绑定时使用 `inactive`

控制器返回后保存新的 `stateId`、`stateRevision`、`bindingRevision`、`activeTaskId` 与
`task.revision`，后续每次修改都使用最新值。`task.json.status` 仍为 `open`；只有当前 session 的 effective status 显示为
`in_progress`。

用户已选择的全局默认由现有 `general.interactionMode` 配置提供，未显式覆盖的旧任务和 taskless 工作直接继承，原 task schema 保持不变；全局未配置时沿用旧交互行为；单个任务需要覆盖时，核对所有实际写入控制器的 `list.capabilities` 包含 `unattended-interaction-v1`，在 `start.task` 或任务层 `checkpoint` 设置 `interactionMode: "unattended"` 或 `"interactive"`，复用用户要求后直接继续；显式字段至少采用 task schema 3，启用 contract 的任务保持 schema 4，后续写入保留所需最高版本；无人值守模式按 `phase-guide.md § 3` 自主处理可查询和可验证的选择，用户独有信息或新权限以普通消息报告并只阻塞相关 work，其他已授权工作继续

新长任务启用 `task.contract` 前，核对全部实际写入控制器的 `list.capabilities` 包含 `task-contract-v1`，任务采用 schema 4，后续写入与其他可选字段保留该版本；objective 与验收项按真实用户目标填写，普通事实查询保持 taskless

旧任务未启用时沿用原入口和完成规则，已有授权且原始目标足够明确时，核对完整目标、原验收缺项与有效限制后可以整理并启用合同；目标尚不明确时先查询实际来源，沿用已定事项的授权

首次声明自动保存 contractOrigin，真实用户变更通过任务层 `checkpoint` 的完整 `contract` 与 `contractChange: {reference, reason}` 记录；技术步骤变化沿同一任务维护计划、阶段和进度，返回链只负责前台恢复关系，具体协议见 `phase-guide.md § 2` 和 § 10

如果已有 tracked Markdown 或 OpenSpec 是本任务的准确规范，逐个调用 `link-spec` 关联精确 section：

```bash
node ~/.claude/hooks/ccg/task-state.js link-spec --root "$WORKDIR" \
  --session-key "$CCG_SESSION_KEY" <<'CCG_TASK_JSON'
{
  "expected": {
    "stateId": "state-id",
    "stateRevision": 1,
    "bindingRevision": 1,
    "activeTaskId": "task-id",
    "taskRevision": 1
  },
  "specRef": {
    "path": "docs/integration-version-map.md",
    "section": "Dependency mapping",
    "purpose": "本任务的依赖关系约束",
    "roles": ["research", "implement", "review", "debug"]
  }
}
CCG_TASK_JSON
```

规范必须是当前 worktree 中 tracked 或 staged 的 Markdown，Git tracking 按 literal path 校验；fenced code
block 内的 heading 示例不参与匹配；目标 heading 必须唯一、section 完整且全部关联内容能进入上下文预算。不要扫描或创建
`.ccg/spec/`。

需要登记来源正文时，在 `start.task` 或任务层 `checkpoint` 设置 `contextRefs`；正式文档修改前在同一入口登记 `documentUpdates`，明确 `path` 或 `source`、`section` 与 `expectation`，只读检查使用 `mode: "review"`

这两个字段均为可选，使用后任务至少保存 schema 2，已有 `interactionMode` 时至少采用 schema 3，启用 contract 时保留 schema 4，写入前核对全部控制器的 `list.capabilities` 包含 `project-context-v1`；来源与字段示例见[任务选择与正式文档目标](context.md#任务选择与正式文档目标)，完成时的 `inspect-documents` 和 `documentEvidence` 见[完成与取消](~/.claude/.ccg/engine/phase-guide.md#10-完成与取消)

## Phase 4: 加载并执行策略

```text
Read("~/.claude/.ccg/engine/phase-guide.md")
Read("~/.claude/.ccg/engine/strategies/{selected-strategy}.md")
```

执行规则：

1. `[required]` 阶段不可跳过
2. `HARD STOP` 按 `phase-guide.md § 3` 的交互方式、实际待决事项与授权处理，已授权工作自主继续，真实用户阻塞仅暂停受影响操作
3. 所有持久任务状态修改使用控制器，不直接改 `task.json`
4. 写入 plan、analysis、review、research 后，使用 `write-artifact` 登记新的任务 revision
5. 阶段完成后使用 `checkpoint` 更新 phase、nextAction、gate 和 progress；任务描述随当前要求变化时，可选传入 `title`
   （最多 240 字节）和 `scope`（最多 1024 字节），按 UTF-8 计数，省略时保留原值，当前完整要求继续使用 `update-requirements` 维护
6. 外部结果按来源 task／work／run 及实际输入基准消费；主会话重新 `resolve`，后台使用 `phase-guide.md § 1.5` 的定向工作入口，焦点变化保留原工作归属与当前绑定
7. 完成前记录 `specEvolution`，已登记正式文档目标时读取 `inspect-documents` 并提交当前 `documentEvidence`，再调用 `finish`

## 铁律

1. 不按目录顺序、摘要或旧计划推断活动任务
2. 不直接创建、改写或移动 `.ccg/tasks/` 下的生命周期文件
3. 不创建新的 `context.jsonl`，它只用于旧任务迁移
4. 不自动提交 `.ccg/`；任务目录保持固定，不做物理 archive
5. taskless 策略升级前必须创建持久任务
6. 每个 session 只允许一个 active task；一个 open task 默认只由一个 session 认领，显式 `takeover` 才能转移
7. 其他 session 的任务只展示候选元数据，不读取或注入其
   `requirements.md`、spec 或 artifact；同一 Unix 用户仍可手动读取 worktree 文件
8. 共享产品文件的任务按实际写入冲突安排顺序、确认停写后的交接或已授权隔离，每个共享区域同时只有一个写入者，保留用户对 branch 和 worktree 的实际选择
9. 按 system/developer、用户本次指令、项目级和全局 `CLAUDE.md`
   的优先级执行；spec、任务、计划与摘要均为参考材料，冲突时按当前授权更新材料，需要新决定时报告具体字段
10. `resolve` 返回 `INCOMPLETE_TRANSACTION` 时，只能按当前 session 的 state/binding CAS 调用
    `recover`，不得删除 marker 或继续其他 mutation
11. 默认由主会话实施，必要的新方案审批保留，已有相同方案批准复用；独立委派按实际收益和用户要求安排，执行者选择无需另设强制审批
12. 完整功能阶段实施完成后按 `phase-guide.md § 9` 集中验收，复用候选、输入、工具链、参数、配置和覆盖仍有效的证据，修复后只复验影响项；独立检查继续完成，失败与未完成分别保留
13. 只读规划由主会话直接检索，Agent 名称或研究角色保持真实权限与 session 绑定检查；持久 Workflow 按 `phase-guide.md § 6` 登记工作并传入 `args.ccgWork`，脚本将 `args.ccgContext.prompt` 放入每次实际 `agent()` prompt，原脚本与应用 args 保持原语义，返回后按来源工作和回执核对
