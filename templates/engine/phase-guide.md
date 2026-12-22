# CCG 通用阶段指导

本文件定义持久策略共享的状态、Gate、Agent dispatch、Spec 和审查规则。

## 1. 状态控制器

唯一状态修改入口：

```bash
node ~/.claude/hooks/ccg/task-state.js <operation> --root "$WORKDIR" \
  --session-key "$CCG_SESSION_KEY" <<'CCG_TASK_JSON'
{...}
CCG_TASK_JSON
```

动态标题、正文、路径、角色和进度只能放在 stdin JSON 中，不放进 shell 参数。`CCG_SESSION_KEY` 由当前 Claude Code
session 的 `SessionStart` Hook 导出；所有 controller 调用都必须携带它。缺失或非法时停止，不得退回共享 active pointer。

SessionStart 连续使用相同的规范会话键时保持导出幂等，新键以追加方式保留其他 Hook 内容；CCG 使用环境文件旁的 `.ccg.lock`
序列化自身写入，锁文件只记录进程 PID；遇到 `CLAUDE_ENV_FILE_BUSY` 时，保留环境文件和锁，核实该次 `CLAUDE_ENV_FILE`
所对应锁的持有进程；持有进程已退出时，仅清理该 CCG 专用锁，再重新触发导出；`CLAUDE_ENV_FILE_LOCK_RELEASE_FAILED`
表示释放失败或锁身份变化，先核实文件归属

### 1.1 只读操作

```bash
node ~/.claude/hooks/ccg/task-state.js resolve --root "$WORKDIR" --session-key "$CCG_SESSION_KEY"
node ~/.claude/hooks/ccg/task-state.js snapshot --root "$WORKDIR" \
  --session-key "$CCG_SESSION_KEY" --mode session --role all
node ~/.claude/hooks/ccg/task-state.js snapshot --root "$WORKDIR" \
  --session-key "$CCG_SESSION_KEY" --mode authority --role implement
node ~/.claude/hooks/ccg/task-state.js list --root "$WORKDIR" --session-key "$CCG_SESSION_KEY"
node ~/.claude/hooks/ccg/task-state.js inspect-documents --root "$WORKDIR" --session-key "$CCG_SESSION_KEY"
```

这些只读操作直接读取参数，无需 stdin JSON；`inspect-documents` 的工作定向读取与完成证据见 § 10

`list.capabilities` 中的 `project-context-v1` 表示支持项目来源、`contextRefs` 与 `documentUpdates`；这些字段至少需要 task schema 2，已有 interactionMode 或 contract 时保留 schema 3 或 4，无新字段的旧任务保持 schema 1，全部参与写入的控制器均需支持所用能力

存在缺少 task.json 的目录时，`list` 仍返回能力和有效任务，并在 `orphans` 与 `diagnostics` 中报告 `ORPHAN_TASK_DIR`；目录内容保持原样，实际恢复与整理按授权执行

`resolve` 是当前 session active task 的唯一来源。`.ccg/state.json` 只保存 worktree
state 身份与 revision，`.ccg/sessions/<opaque-key>.json`
保存当前 session 的 binding；不得扫描任务目录或其他 binding 选择任务。`list` 只显示 task 元数据、effective status 和
`claimed`，不返回其他 session key 或任务正文。

### 1.2 CAS 字段

每个 mutation 都携带上一条成功响应中的值：

```json
{
  "expected": {
    "stateId": "uuid",
    "stateRevision": 3,
    "bindingRevision": 1,
    "activeTaskId": "task-id",
    "taskRevision": 7
  }
}
```

原 active-task mutation 校验 `stateId`、共享 `stateRevision`、当前 session 的 `bindingRevision` 和
`activeTaskId`；后台 target mutation 使用 § 1.5 的工作 CAS。`start`、`migrate-state`、`migrate-legacy`、`quarantine-orphans` 和 `restore-orphans` 不需要
`taskRevision`；`activate` 与 `takeover` 使用候选任务 revision。`recover` 在 active
target 已结束时校验该任务 revision，在 target 已丢失或存在未完成 transaction 时不带 task
revision。其他任务 mutation 都必须带 `taskRevision`。遇到
`STATE_ID_CONFLICT`、`STATE_REVISION_CONFLICT`、`BINDING_REVISION_CONFLICT`、`ACTIVE_TASK_CONFLICT`、
`TASK_REVISION_CONFLICT`
或 `REVISION_CONFLICT` 时，重新 `resolve` 并按当前合同判断下一动作，不自动重放新的写操作；需要新授权或用户决定时再说明具体变化

控制器从尝试获取 `.ccg/state.guard` 时开始计时，遇到可核实的存活进程时，每位持有者最多等待 2 秒，整个守卫队列最多等待 4 秒；超过等待时间仍被占用时，返回 `LOCK_TIMEOUT`，保留原持有者和事务，待释放后重新读取状态并核对修订

### 1.3 操作表

| 操作                        | 用途                                                                  | revision 变化                                 |
| --------------------------- | --------------------------------------------------------------------- | --------------------------------------------- |
| `start`                     | 创建持久任务，支持 `activate`、`interrupt`、`replace`、`inactive`     | 新 task 为 1；state +1；认领时当前 binding +1 |
| `activate`                  | 当前 session 认领未被占用的 open task                                 | 当前 binding +1                               |
| `takeover`                  | 用户明确要求后把 task claim 转移到当前 session                        | 被释放和当前 binding 各自 +1                  |
| `update-requirements`       | 更新任务契约                                                          | task +1                                       |
| `write-artifact`            | 写 analysis、plan、review 或 research Markdown                        | task +1                                       |
| `checkpoint`                | 更新 phase、nextAction、gate 与 progress                              | task +1                                       |
| `link-spec` / `unlink-spec` | 精确关联 tracked Markdown section                                     | task +1                                       |
| `set-spec-evolution`        | 记录规范演进结果                                                      | task +1                                       |
| `finish`                    | 标记 completed 或 cancelled，默认按 return 链恢复父任务               | task +1；当前 binding +1                      |
| `recover`                   | 重放未完成 transaction、清除当前 binding 的丢失 target，或恢复父任务  | 由恢复类型决定                                |
| `migrate-state`             | schema v1 state 备份后转换为不含 global pointer 的 schema v2          | state +1；不自动创建 session claim            |
| `migrate-legacy`            | 显式迁移旧 task；unfinished status 保持 open                          | task 集合变化时 state +1                      |
| `repair-status`             | 只修复有明确证据的 canonical `in_progress` 或旧 `superseded` 映射错误 | task +1                                       |
| `quarantine-orphans`        | 原子移动无 `task.json` 的目录到 historical artifacts                  | 有目录变更时 state +1                         |
| `restore-orphans`           | 按 manifest 原子恢复 historical artifact                              | state +1                                      |

`checkpoint` 省略 `gate` 时保留目标任务或工作的原值，传 `null` 清除已解决的检查点，传非空字符串设置检查点；工作检查点独立保留自身的 Gate，任务层检查点保留任务 Gate

一个 open task 默认只允许一个 session claim；`activate` 遇到其他 claim 时返回 `TASK_CLAIMED`，必须经用户明确选择后调用
`takeover`。open `returnToTaskId` 链也由当前 binding 保留，防止另一 session 同时认领父任务。

跨 artifact、task、state 和 session binding 的修改先写入 `.ccg/transaction.json`，全部目标原子替换后才删除 marker

`snapshot` 先在锁外读取项目与规范引用，再核对任务来源、要求及工作代次；遇到活动写入或读取冲突时，持锁读取任务状态和正文，使用同一套引用。与当前任务无关的登记和回执继续并行；任务来源、引用选择或引用内容发生变化时，重新读取当前上下文

锁释放后仍存在 marker 时，`resolve` 返回 `INCOMPLETE_TRANSACTION`，`snapshot`、`list` 和其他 mutation 保留恢复诊断；用户确认后调用 `recover` 重放 marker 中的目标内容

任务目录完成后仍保留原路径。`task.json.status` 只允许 `open`、`completed` 和 `cancelled`；当前 session
binding 指向一个 open task 时，resolver 对外显示 `in_progress`，其他 open task 显示
`suspended`；该值表示会话焦点，后台执行、等待、停止待确认与终态分别读取工作记录，活动 workClaims 继续保留来源任务认领

`.ccg`、tasks、sessions、migrations、historical artifacts、research、work、tmp 和 `.turns` 的父链中出现 symlink 时，控制器拒绝读写

### 1.4 迁移、修复与认领顺序

1. `STATE_MIGRATION_REQUIRED`：使用 resolver 返回的 `stateId`、`stateRevision`、`legacyActiveTaskId`，并固定
   `bindingRevision: 0`、`activeTaskId: null` 调用
   `migrate-state`。原 state 按字节备份；旧 pointer 只写入 manifest，不分配给当前 session
2. `ORPHAN_TASK_DIR`：使用最新 state/binding CAS 调用 `quarantine-orphans`。目录通过同文件系统 rename 移到
   `.ccg/historical-artifacts/orphans/`，不读取内容、不生成 task、不推断 lifecycle
3. `TASK_MIGRATION_REQUIRED`：先调用 `preflight-legacy`；blocked contract 需要人工修复。其余使用最新 state/binding
   CAS 调用 `migrate-legacy`，迁移后重新 `resolve`
4. `selection-required`：展示 ID、title、revision、durable status 和 `claimed`。未占用任务调用
   `activate`；被占用任务只有在用户明确选择接管后调用 `takeover`
5. canonical task 持久化了 `in_progress` 时，只能在 `finishedAt: null` 且 revision 匹配时调用 `repair-status` 的
   `canonical-in-progress`；有 legacy backup 明确证明原状态为 `superseded` 时，才可调用 `superseded-completed`

迁移、修复和 quarantine 后都必须重新 `resolve`，使用新 revision 继续。不得把旧 global
pointer 自动认领给当前 session，不得把 unfinished task 改成 terminal status，也不得从 orphan 内容推断任务状态。

### 1.5 后台工作与定向更新

新后台状态统一由支持 `background-work-v1` 的当前 `task-state.js` 写入，安装时核对所有实际写入入口与驻留版本；旧 active-task 请求保持原格式，不让旧控制器写入新工作状态

前台派发使用 active-task 的完整 CAS 调用 `register-work`；已登记后台工作继续委派时，传入父工作的 `target` 和 `expected: {stateId, workRevision}`，新工作保留来源任务及协调者，前台绑定保持

请求包含 `workId`、`responsibility`、`sharedWritePaths`、`callId` 和 `intentRef`；路径为规范的项目相对路径，调用标识使用宿主已提供的 ID 或可追溯的派发引用，原生 Agent 的 Hook 按已登记的 agentId 查找来源工作

同批手动登记由协调者有序提交，每项使用最新响应对应的修订；手动登记、自动登记和恢复运行都在锁外读取项目规则和关联规范，写入前核对当前任务、来源版本和归属；共享状态写入串行，互不冲突的业务工作继续并行，`sharedWritePaths` 有值时检查路径冲突和所有权

原生 Agent 的 `SubagentStart` 和 `SubagentStop` 通过父会话 `transcript_path`、`agent_id` 和 metadata 中的 `toolUseId` 匹配登记调用；收到停止事件后，当前运行显示 `completed`，保留写入归属；确认停写前，同一 Agent 在该次运行中再次启动，状态恢复为 `running`，连续重复的同一事件保持原修订；已请求停止时保留停止状态，确认停写后按 `resume` 创建新代次，迟到回执归原运行

Workflow 按已登记 `hostRunId` 对应 journal 的完整 `started.agentId` 关联子执行者；父回执或 metadata 晚到时，在下一真实事件再次关联，Workflow 父回执可一次登记已存在的多个子身份；子执行者的启动和停止只更新其关联记录，父运行的状态和停写确认单独处理

全新 `hostRunId` 从对应 journal 起点关联；恢复相同 `hostRunId` 前，在旧运行确认停止后记录完整行字节边界，并核对相同文件及原有内容；新代次只消费该边界之后的启动，缺失恢复基线、日志被替换或改写、来源冲突时保留未确认状态，按真实调用回执继续处理

已知时登记 `agentName`、`agentId`、`consumer` 和 `reportTo`，请求模型与思考强度分别放入 `requestedModel`、`requestedEffort`；响应保存 `work.revision` 与 `target: {taskId, workId, runId}`，初始运行状态为 `launch-unknown`

已登记的 Agent prompt、SendMessage message 或 wrapper heredoc 使用单行 `CCG_WORK: {"taskId":"...","workId":"...","runId":"..."}` 传入真实 target，Hook 关联原工作；Workflow 使用 § 6 的 args.ccgWork，消息参数仍以当前宿主真实 schema 为准

后台 mutation 在 stdin JSON 中传入明确 `target`，使用 `expected: {stateId, workRevision}`；更新工作不比较前台 `stateRevision` 或 `bindingRevision`，工作修订冲突时读取原工作并按当前动作重新判断，保持无关前台任务的绑定

```json
{
  "target": { "taskId": "source-task", "workId": "module-owner", "runId": "registered-run-id" },
  "expected": { "stateId": "state-id", "workRevision": 1 },
  "action": "checkpoint",
  "nextAction": "完成负责模块的验证",
  "blockedOn": null
}
```

此示例用于 `update-work`，所有 ID 与修订均替换为真实响应值；查看原工作上下文使用 `snapshot --mode agent --role implement --task-id <taskId> --work-id <workId> --run-id <runId>`，继续携带本工作合法的 session key

| 入口             | 请求与效果                                                                                                                                          |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `checkpoint`     | 带 target 时默认写工作 phase、nextAction、gate 和 progress；更新任务顶层时显式 `updateTask: true` 并增加 `expected.taskRevision`                    |
| `write-artifact` | 带 target 与工作 CAS，analysis、plan、review 及安全命名的 research 写入本工作 `work/<workId>/` 目录，短索引提供准确原件入口                         |
| `update-work`    | action 为 `checkpoint`、`request-stop`、`confirm-stop`、`complete`、`cancel` 或 `resume`                                                            |
| `work-receipt`   | 带 target、`expected.stateId`、`reference` 和 `event`，关联已观察到的 agentId、hostRunId、runStatus、resultRef；按 reference 去重，迟到回执归原 run |
| `handoff-work`   | 带工作 CAS、`ownerSessionKey` 与 reference，核对原执行停止后转移到实际已有会话                                                                      |
| `cleanup-work`   | 带工作 CAS，仅处理本控制器创建、归属明确、可重建、无活动消费者且保存 evidenceRef 的临时文件                                                         |
| `finish`         | 仍表示业务任务终态，定向请求增加 taskRevision；必需工作均 completed 且 adoption=accepted 后才可完成任务，A 非当前焦点时保持 B 绑定                  |

`update-work checkpoint` 可维护 nextAction、blockedOn、consumer、reportTo 和 `adoption: pending|accepted|rejected`；清除 blockedOn 使用 null，普通问答保留当前运行

停止请求使用 `request-stop` 并记录 reason；实际停止后用 `confirm-stop` 传入 `stopConfirmation: {reference, hostStopped: true, writesStopped: true, childrenStopped: true}` 与终态 `runStatus: stopped|completed|failed|not-started`，布尔值由真实宿主、子进程及停写证据支持

工作完成使用 `complete` 并传入 resultRef，首次交付默认 adoption=pending，负责人核对后登记采用；重复提交相同结果及输入基准时保留采用状态和 revision，结果或输入基准变化时重新采用；当前运行的新结果回执将待采用引用更新到新交付，历史运行回执保留原代次；`resume` 要求旧执行已确认停止，并提供新的 callId、intentRef，原 agentId 可继续复用

定向产物目录为 `.ccg/tasks/<taskId>/work/<workId>/`，analysis、plan、review 分别使用 analysis.md、plan.md、review.md，research 使用请求中的安全 name；工作进度 checkpoint 写 `work/<workId>.md`，工作记录保存在 `work/<workId>.json`

无 target 的旧 active-task 请求继续写任务根 analysis.md、plan.md、review.md 及 `research/<name>`，调用合同保持原值；短产物索引提供准确原件入口

`write-artifact kind=temporary` 仅用于显式工作 target，写入受控 `.ccg/tasks/<taskId>/tmp/<safeName>`，登记 name、purpose、rebuildable、consumers 与 evidenceRef；同名文件属于其他工作时拒绝覆盖，活动引用、不可重建交付及历史数据按其所有者与实际删除授权保留

## 2. 阶段检查点

### 目标、执行路径与验收

requirements 保存当前有效的用户目标、范围、限制与验收条件；计划、阶段、候选和内部批次描述实现这些结果的方法，技术步骤变化通过现有 plan、progress 与 checkpoint 维护

每项必需验收保留实际对象、相关输入及判断依据，使用现有记录关联命令、观察结果和证据引用；每个有意义的工作点注明服务的验收项、当前结果与下一动作，诊断样例、局部指标及阶段产物按其用途消费，原始验收对象仍逐项检查

用户真实变更及时更新受影响合同与材料，保留仍有效的限制和已有授权；普通技术选择由执行者处理，真实用户阻塞仅暂停依赖部分，独立已授权工作继续

完成时从当前完整目标核对结果，缺失、失败和未验证项保留实际状态；Hook 和控制器校验其支持的身份、结构与引用，结果是否满足用户要求由执行者结合实际来源和证据判断

### 版本化任务合同

新长任务按真实用户目标声明 `task.contract: {version: 1, objective, acceptance: [{id, target, expectation}]}`，启用前核对全部写入控制器的 `list.capabilities` 包含 `task-contract-v1`；任务采用 schema 4，后续写入及其他可选字段保留该版本

旧任务未启用时沿用原入口、输入基准与完成规则；已有授权且原始目标足够明确时，可以整理完整目标及原验收缺项后启用合同，保留仍有效的约束和已有证据，目标不明时先核对实际来源

`objective` 保存完整结果，`target` 标识实际验收对象，`expectation` 说明该对象的预期行为；requirements 保存当前有效细节，技术步骤、候选及内部批次继续使用现有 plan、progress 与 work，普通事实查询保持 taskless

首次声明时控制器自动保存 `contractOrigin`；真实用户变更需要调整目标或验收项时，任务层 `checkpoint` 同时传入完整 `contract` 和 `contractChange: {reference, reason}`，准确引用已有用户指令并说明影响，执行者回到原文核对真实性及授权，无需为已授权的真实变更新增审批

计划或方法变化保持当前合同，独立任务和临时插入按各自真实目标声明，`returnToTaskId` 仅用于恢复前台任务

`task.inputBaseline` 是验收项 ID 到真实候选、数据与参数身份的映射，只在启用 contract 时使用；实际输入明确后，在 `start.task` 或任务层 `checkpoint` 保存相应非空身份，迭代时自主更新该项输入，稳定验收对象保持原值，输入更新无需 contractChange

当前 `snapshot.acceptance` 提供每项实际 `inputBasis` 与 `inputBaseline`，记录证据时复制对应项，顶层 inputBasis 继续用于任务与工作输入核对；单项输入变化只使该项验收证据失效，普通进度和执行方法变化继续复用适用证据，scope、合同或相关来源变化后核对适用性

### 保存工作点

任务等待、暂停或停止请求复用 `checkpoint` 的可选 `execution`：`status` 为 `ready`、`waiting` 或 `stop-requested`；非 ready 时同时提供具体 `reason` 与 `resumeCondition`，定向修改任务时带 `updateTask: true` 与 taskRevision

stop-requested 阻止新工作登记和运行续接，已有消息、工作点保存与停止回执继续处理；实际运行状态和停写证据单独记录，条件未变的外部阻塞保留任务及恢复入口，等待实际新输入后继续

`handoff-work` 交接工作职责，claimSessionKey 保留业务任务协调归属；交接后的执行者维护工作与后代，原协调者使用工作 target 和 task revision 维护任务层及执行 `finish`，双方独立的前台绑定保持；整个业务任务及其工作转移使用已授权的 `takeover`

每个持久策略阶段结束后：

1. 核对本阶段实际产物，需要保存时使用 `write-artifact` 登记 analysis、plan、review 或 research
2. 使用 `checkpoint` 写入新的 `currentPhase`、`nextAction`、`gate` 和 `progress`
3. 保存响应中的新 `task.revision`
4. 需要用户决定或存在阻塞时，说明具体下一动作；已有授权的工作继续执行

普通事实查询保持 taskless，无需创建阶段文件

`checkpoint` 从 stdin 读取一个 JSON 请求。前台更新使用当前 `resolve` 返回的修订与 `activeTaskId`，保留值的字符串或 JSON `null` 类型；定向更新使用 § 1.5 的工作 CAS

请求必填 `currentPhase` 和 `nextAction`，UTF-8 上限分别为 64 和 1024 字节。`gate` 使用最多 256 字节的简短标识，说明写入 `nextAction` 或 `progress`

progress 最多 256 KiB，包含末尾换行，保留当前结果、下一动作和证据链接；详细历史按以下顺序保存：

1. 将已有历史按每份最多 256 KiB 分段，通过 `write-artifact` 的 `kind=research` 写入未占用的 `progress-001.md` 等文件名
2. 确认历史保存成功，再调用 `resolve` 取得最新 CAS
3. 使用最新 CAS 提交 `checkpoint`，progress 写入当前摘要及 `research/progress-001.md` 等历史链接，requirements 保留全部有效要求

阶段名或 progress 超限时，控制器在写入前拒绝请求，原记录与 revision 保持原值；按提示缩短阶段标签或保存历史后重新提交检查点

合同已写明“用户已批准本地验证，发布目标尚未决定”时，可登记尚未解决的选择：

```bash
node ~/.claude/hooks/ccg/task-state.js checkpoint --root "$WORKDIR" \
  --session-key "$CCG_SESSION_KEY" <<'CCG_TASK_JSON'
{
  "expected": {
    "stateId": "uuid",
    "stateRevision": 3,
    "bindingRevision": 1,
    "activeTaskId": "task-id",
    "taskRevision": 7
  },
  "currentPhase": "decision",
  "nextAction": "选择发布目标及资源范围",
  "gate": "user_approval_required",
  "decisionRequest": {
    "questions": [
      {
        "question": "本次发布使用哪个目标？",
        "basis": "用户已批准本地验证，发布目标尚未决定",
        "change": "选择尚未获批的发布目标及资源范围"
      }
    ]
  },
  "progress": "# Progress\n\n本地验证已获批准，发布目标等待用户选择\n"
}
CCG_TASK_JSON
```

`checkpoint` 可同时传入完整 `requirements` 和当前 `progress`，控制器在同一事务保存有效授权、限制与进展，沿用 `update-requirements` 的容量和 CAS 检查；定向工作更新任务合同时同时传入 `updateTask:true` 和任务 revision

用户新增的自主执行授权、范围变化或撤回同步到有效 requirements，保留停用项、资源范围及重试限制，阶段和范围内候选变化继续使用已有批准

Claude 在弹出 `AskUserQuestion` 前按所有选项检查完整回执的 UTF-8 和 XML 转义容量，使用与实际保存相同的格式；requirements 容量不足时，继续核对本任务独立回执的可保存性，超限或保存错误保留实际诊断与原合同

已登记的选项式回答由 PostToolUse 保存，小记录继续写入来源 requirements；容量不足时，控制器通过 `checkpoint.decisionReceipt` 原样保存问题、答案和 scope 到本任务的 `research/decision-<callId 摘要>.md`，同时设置 `task.decisionSync: {callId, path}` 并保留原 requirements，任务采用 schema 4，Hook 提示准确保存路径

出现 decisionSync 时，执行者读取回执并整理当前有效授权与限制，通过 `update-requirements` 或 `checkpoint.requirements` 成功保存后清除待同步标记；归档继续参与防重复提问，`finish completed` 和下一次提问要求先完成同步，独立已授权工作继续

自由输入、附注、预览、整条回答的附加文本、追问要求或缺少调用身份时，按诊断通过 `checkpoint requirements` 保存实际回执中的授权及限制，认证材料和无关内容继续使用各自的配置入口，回执同步使用现有真实回答

正常关闭问题卡片时，Hook 清理本次明确未回答的项；同一回执含已答项时只保存这些实际回答，同批未问项继续保留，问题弹出后前台任务发生变化时，回答及取消沿提问时保存的来源 task/work/run 处理，当前前台绑定保持原值

自动通知、其他工具结果和普通数据问答保持原来源，任务确认保存失败时保留原合同，处理实际诊断后继续

用户通过该工具回答后，Hook 保存实际提问对应的依据并清除已答项；同批仍有未问项时保留待决请求，Gate 恢复为 `user_approval_required`，其他调用的 Gate 保持原值，其他宿主通过 `checkpoint` 保存实际决定并清除已解决项，生命周期数据继续通过控制器维护

## 3. Gate

Gate 是阶段间的检查点：

- 数据 Gate：确认前序产物存在且内容完整
- 确认 Gate：必须等待用户明确确认
- 质量 Gate：确认测试、审查或验收结果满足要求

`finish` 会拒绝仍有 Gate 的任务。Gate 失败时说明缺失内容，不跳过。

当前 Hook 报告 `permission_mode: bypassPermissions`（YOLO）时，使用 CCG 内部规划；目标与范围明确且已获授权时，保存必要计划后连续实施与验收，复杂度本身不新增审批 Gate
各策略中的方案审批按实际用户决定处理，目标、动作、资源和限制仍被现有授权覆盖时，执行者自主调整技术方案、候选、对照基准、阶段和内部批次安排，记录结果后继续；已有 Gate 按其实际待决事项和授权处理
用户明确指定的候选、冻结基准、总次数、设备范围、停止和重试条件继续有效；执行者自行安排的批次和次数保存在计划及进度中，一批结束后按已授权目标判断下一步；用户对某个候选或下一批的选择按其指定范围生效，持续任务的已有授权继续有效，只有明确指定为任务总量的数值才作为全任务上限；执行前结合用户最新真实指令解释历史回执
能通过查询、验证、合理默认值或技术判断解决的问题由执行者处理，真实新增权限、用户独有信息和未获批准的不可逆操作按对应交互方式处理，仅暂停受影响的操作，独立的已授权工作继续
用户通过权限模式选择进入原生 `plan` 时遵守原生规划流程；其他模式和缺少该字段时沿用策略现有约定

用户已选择的全局交互方式保存在现有用户配置 `~/.claude/.ccg/config.toml` 的 `general.interactionMode`，可设为 `"unattended"` 或 `"interactive"`；全局未配置时保留旧交互行为，复制安装、源码软链 manifest 与刷新入口传播该值，配置无效时保留错误诊断；快照按任务显式值优先、全局默认其次确定有效方式；旧任务和 taskless 工作可直接继承无人值守默认，原任务 schema 与授权正文保持不变

单个任务明确需要覆盖全局方式时，在 `start.task` 或任务层 `checkpoint` 设置 `interactionMode: "unattended"` 或 `"interactive"`，复用用户已有要求后直接继续，无需新增确认；使用前核对全部实际写入控制器的 `list.capabilities` 包含 `unattended-interaction-v1`，该字段至少需要 task schema 3，使旧控制器明确拒绝，后续检查点、文档字段、回执、产物和完成操作保留所需最高版本，contract 任务保持 schema 4，state、binding 和 work 协议保持原版本

无人值守模式下，Claude 的 `AskUserQuestion` 在登记校验、容量计算和调用绑定前被拒，完整登记、换措辞和归档历史都保持该交互方式；权限继续由用户与宿主决定，执行者保留资源、总量、零重试、停止和撤回限制；用户独有信息或新权限确实缺失时，以普通消息报告受影响动作、缺少内容和恢复条件，在对应 work 的 `blockedOn` 保存局部阻塞，继续其他已授权工作；全部授权动作均无法继续时才设置 `execution: {"status":"waiting","reason":"具体阻塞","resumeCondition":"恢复条件"}`，用户要求停止时保留 `stop-requested`；已有已显示问题的回答、取消、附注、自由输入和迟到回执继续沿原来源处理

Claude 的 `Stop` Hook 检查主会话未完成的无人值守任务，有下一步或可处理的工作时，通过 `hookSpecificOutput.additionalContext` 返回简短的下一动作提示，宿主据此继续执行；正常推进使用非错误上下文，完整授权仍通过任务控制器及日常工具上下文读取；明确的 `execution.waiting` 或 `stop-requested` 在普通回合结束时直接成功返回，任务与未完成目标保留，后续正常问答同样自然结束；CCG 自己发出的延续转入等待时消费属于当前 state 和 task 的待处理延续记录，历史进度指纹继续用于无进展判断，让该回合自然结束；等待期间再次发生 `stop_hook_active=true` 且已无待消费的 CCG 延续时，返回顶层 `continue: false`，`stopReason` 使用已保存的原因与恢复条件，阻止重复等待，宿主会显示这次实际停止，`stop-requested` 立即生效；已授权修复跨分析阶段和独立发版审批继续有效，可执行修复保持 ready，当前请求范围满足验收后完成任务；异步回执或用户输入到达后重新核对条件，恢复 ready 再继续；终态、子 Agent 和用户原生 `plan` 保持宿主流程；`stop_hook_active=true` 时，有效需求、授权、结果与工作状态的变化可触发继续；主会话还有独立工作时，阶段、下一动作和进度变化也参与判断，原有私有会话上下文记录上次继续时的有效检查点，重复保存相同正文或单独增加 revision 保持原判断，相同检查点及尚未归属于本 Hook 的继续响应直接结束本次检查，避免无进展循环；主任务保持 ready 时继续独立工作，全部剩余动作依赖后台回执时，保存任务的 `execution.waiting`、具体原因与恢复条件后等待；单个 `blockedOn` 保持局部阻塞，整体等待使用明确的 `execution.waiting`；用户中断由宿主处理，CCG 使用当前会话的 Stop 事件，服务重启与跨宿主调度沿各宿主自身能力；Codex 共享任务字段与执行指导，原生提问拒绝和 Stop 延续由 Claude Hook 提供

未声明 execution 的旧任务继续按 ready 处理，后台工作运行期间仍可推进独立的前台动作；全部授权动作都在等待时，通过 `checkpoint` 保存 `execution: {"status":"waiting","reason":"具体阻塞","resumeCondition":"恢复条件"}` 后结束当前响应，等待期间的阶段或进度文字更新继续保持该状态

Claude Code 原生 `/goal` 按会话目标单独评估是否续行。使用 `/goal` 时，在目标中写明外部等待条件，例如「完成已授权的验收；只剩外部权限或现场材料时，报告缺项和恢复条件，结束本次自动续行」。业务任务仍保持未完成，收到实际输入后再恢复

有效交互方式为 interactive 的 YOLO 活动任务发起 `AskUserQuestion` 前，读取有效合同、关联项目要求及已有用户决定，范围已经覆盖时继续执行；确有未决用户选择时，通过 `checkpoint` 登记 `decisionRequest.questions` 并设置 `user_approval_required`，执行者判断授权范围，Hook 核对来源、实际问题和已记录的回答，普通执行工具继续可用

每项包含实际问题 `question`、完整 requirements 或其中真实已存回执的原文依据 `basis`、本次新增选择 `change`；登记前比较完整当前授权，技术候选变化及内部批次安排写入进度，用户主动重选时按下一条引用真实回执

一次登记一至四项，实际提问可以使用其中的未答子集，Hook 自动保存登记身份及来源，问题、依据和变化相同的已答项复用原决定，不同问题即使依据与变化相同也独立处理，相同提问文字用于不同依据或合同明确记载的新选择时按对应范围处理，单独重设 Gate 或更换调用 ID 保持已答状态，混合问题中删除已答项后只询问剩余选择

用户主动要求重新选择时，先将新要求和保留限制写回 requirements，在对应项填写旧真实回执的 `previousDecision`，`change` 引用这条新要求的原文；该变化须尚未回答，实际新选择以用户回执保存

仅更新阶段、下一动作、进度或重复保存相同合同时，待决请求继续有效；requirements 内容改变或更换已绑定的问题调用身份时，旧请求失效，替换选择使用未绑定的 `user_approval_required` 并重新登记，已绑定调用的请求及合同同时替换会在写入前被拒，迟到回执按当前合同处理，取消仅清除本次提问对应项并保留既有授权和其他待决项

`list.capabilities` 中的 `decision-request-v1` 标识该协议，使用待决字段的任务至少采用 schema 2，设置 `interactionMode` 的任务至少采用 schema 3，启用 contract 时保留 schema 4；旧任务及交互式任务的 `spec_artifacts_must_be_tracked` 选择路径保持可用，Stop That Shit 的正式任务模式选择保持其自身权限协议，无活动任务时继承全局默认，全局未配置时沿原提问行为处理

## 4. 策略升级

执行中发现当前 taskless 策略不足时：

1. 记录需要升级的实际原因
2. 已授权目标与方案保持时直接调用 `start` 创建持久任务，需要新选择、扩大授权或未获批准的不可逆操作时等待用户决定
3. 把当前有效目标写入 `requirements.md`
4. 从目标策略第一个未完成阶段开始，复用仍适用的成果与验证

持久任务的 strategy 记录创建时的执行指导，当前控制器不提供任意 strategy patch；同一用户目标下调整方法时，通过 `checkpoint` 更新阶段、下一动作及必要计划，保留任务身份、当前合同、工作归属和有效证据

方法或策略名称变化保持业务任务为 open，当前完整验收满足后才 `finish`；用户真实替换或插入目标时，按已有 `replace` 或 `interrupt` 合同处理

## 5. 指令优先级与任务材料

执行时依次遵守 system 和 developer 指令、用户本次明确指令、项目级 `CLAUDE.md`、全局 `CLAUDE.md`

精确关联的 tracked spec section、`requirements.md`、已审批计划、进度和摘要用于恢复任务事实与已有决定，执行权限以当前指令为准

存在的 `.context/prefs/coding-style.md` 与 `workflow.md` 默认读取正文；可选 `.context/project.json` 和本机未跟踪的 `.context/current/project.json` 登记长期来源，`rule` 按角色和任务领域自动应用，`reference` 通过 task `contextRefs` 选择后读取

新任务继承适用的长期规则，当前只读要求和一次性授权边界继续由本次用户与宿主指令决定；登记格式、默认 prefs 范围替代及外部路径限制见[项目来源登记](~/.claude/commands/ccg/context.md#项目来源登记)

普通即时问答保持当前任务与绑定；用户明确插入临时工作且没有并发写入冲突时，使用 `start` 的 `interrupt`
，完成后恢复父任务，无需再询问模式；替换目标或存在并发写入风险时再让用户选择处理方式，worktree 操作仍需实际授权

当前请求改变目标、范围或约束时，按当前指令判断继续、更新或新建任务，通过控制器更新受影响材料；其他 session
的任务保持原有认领和内容隔离，只读规划由主会话直接检索，Agent 名称或研究角色不改变权限和绑定检查

在当前授权范围内，用精确 spec 和有效需求核对计划、进度与摘要；发现材料冲突时报告具体字段并更新过时材料，需要新授权或方案决定时等待确认；计划中的简称保持
spec 定义的实体、版本和依赖方向

SessionStart 在 startup、compact、resume、clear 和 fork 时从 Hook payload 的 `session_id` 派生 opaque
key，并恢复该 binding 的完整 snapshot。startup、compact、resume 和 clear 只有在 Claude Code 保持同一 session
ID 时继续同一 task；fork 使用新 ID，不自动继承父 session claim。UserPromptSubmit 每个用户回合重新读取
`mode=authority, role=all`，注入当前 session task header、state/binding/task revision、exact spec sections、项目规则与已选来源正文、正式文档目标和
`requirements.md`，不带旧 plan、progress、analysis、review 或 research。foreground
Agent、wrapper、TaskOutput 成功返回，以及 Agent 或 wrapper 失败后，PostToolUse/PostToolUseFailure 会使用同一父 session
key 重新读取 authority；后台启动只返回 task ID 时不刷新，等待 TaskOutput 的实际结果。

标准 Bash、Edit 和 Write 每次调用都在 PreToolUse 重新读取并验证当前 session 的完整 authority，原始命令、路径与写入内容保持不变；主会话的普通前台 Bash 返回时跳过工作回执查找，wrapper、后台启动及子执行者的归属核对照常执行

连续调用时，当前任务与已输出的合同正文和任务身份相同才显示简短状态，保留最新修订、工作状态、执行状态和等待或停止请求；仅登记另一项工作时更新修订，结果接收方或汇报路径发生变化时刷新全文

当前要求、精确 spec 或适用项目规则变化、前台任务变更、compact／resume、用户新回合及子执行者启动时输出完整合同；同 revision 下的来源正文变化同样刷新，新 Agent 和 wrapper 取得完整角色上下文

`SendMessage` 按接收方自己的上下文记录判断复用：同一执行者、同一运行且通用角色的合同仍适用时，发送最新状态、可用进度和原消息；角色有明确要求、记录缺失或合同变化时发送完整上下文，发送操作本身不更新接收方的记录

项目来源参与工作输入基准与短上下文有效性检查，相关来源变化后按当前 snapshot 重新核对结果适用性；登记或正文无效、必需上下文超限时保留诊断，修正精确来源后再派发，容量限制见[项目来源登记](~/.claude/commands/ccg/context.md#项目来源登记)

去重仅使用当前 session 有界私有记录中最近已输出的正文，直接比较正文，运行记录独立于生命周期和授权；首次建立记录时输出全文，记录失效或读写失败时显示诊断并输出全文，恢复事件重新建立记录；无需读取大型转录或计算内容哈希

没有活动任务时普通工具保持可用，适用项目正文变化后刷新，连续调用复用同一 session 的有效正文，不创建持久任务；任务状态、契约预算或关联 spec 异常保留实际诊断和已有机器校验；执行者写入或删除前按最新
requirements 核对用户修正和交付保留要求，其他 MCP 写工具保持其实际覆盖范围

取得更新的 authority 后，使用当前已注入的合同核对下一动作：

1. 核对当前 task ID、state／binding／task revision 与角色；父任务恢复、外部结果返回或出现状态冲突时重新 `resolve`
2. 消费完整 `requirements.md` 和匹配当前角色的精确 spec；普通调用的简短状态表示正文沿用最近一次全文，Hook 仍在每次调用时读取并验证
   authority
3. 对实体、版本、依赖方向、允许动作、禁止动作、排除项、停止条件和验收标准逐字段核对
4. 发现冲突时停止受影响的实施，报告 `文档路径#section`、冲突字段、旧值和正确值
5. 按当前指令同步实际合同与受影响材料；需要新授权时等待用户决定

`requirements.md` 保存当前仍有效的目标、范围、约束与验收标准，UTF-8 原文和 XML 转义后的正文各自最多 8192 字节，包含末尾换行；
`nextAction` 按 UTF-8 最多 1024 字节

超限错误报告实际 UTF-8 字节数及对应上限，写前拒绝并保留原文和 revision；保留全部有效要求，详细论证和历史调查移至现有
research／progress，规范正文通过 `link-spec` 精确引用，整理后重新调用 `update-requirements`

用户新增或修正的有效约束同步到 requirements 或精确关联的规范，progress 记录进展与历史，恢复执行仍读取实际合同；CAS
冲突后重新读取状态，由当前请求决定下一次写入，不自动重放

Spec 必须通过 `link-spec` 精确关联 tracked 或 staged Markdown section。Git tracking 按 literal path 校验，fenced code
block 内的 heading 示例不参与 section 匹配。重复 heading、单 section 超限、spec 文件扫描不完整或全部关联 section
超出上下文预算时，控制器拒绝关联。不要扫描
`.ccg/spec/`，不要把整个目录隐式关联给所有任务。

OpenSpec change 必须写入 task scope 和 `requirements.md`。`spec-research`、`spec-plan`、`spec-impl`
只关联当前 change 下用户选定的 exact headings，当前用户授权明确覆盖这些精确 artifact 的暂存时，执行已授权的 `git add` 后继续关联；新 artifact 尚未 tracked 或 staged 且暂存授权未定时，以 `spec_artifacts_must_be_tracked` 和具体 `decisionRequest` 登记待决选择，保留“Stage listed artifacts”及“Keep untracked and stop”路径，无覆盖这些文件的暂存授权时由用户选择后执行

archive 移动 change 前先 unlink 旧路径，成功后关联新的 canonical 或 archive section，避免 active task 保留失效路径

## 6. Team Dispatch

默认由主会话执行；独立工作有明确收益、需要材料或工具隔离、高风险发现需要独立证据，或用户指定协作时再委派，文件数与策略名称本身不触发派发

实际执行 Agent 自评模型、工具、分工、fresh／fork／resume 与层级，所有模型档位保持 max；短操作直接使用工具，相同输入与验收条件的有效结果直接复用

默认不新增并发数、token、执行时长、层级深度或后台工具权限上限，用户明确设置的限制与宿主实际能力继续生效

派发前明确完整职责、必要输入、已有事实、当前合同、写入归属、实际依赖、验收标准、停止条件和回报对象；后台执行者可以持续负责调查、实现、排错、验证及文档，需要独立协调时再安排层级

并行实施的前提：

- 任务已经按文件范围分组
- 方案已获授权，需要审批的计划已批准，已有相同方案批准可复用
- 每个子任务的写文件范围互不重叠
- 当前 snapshot 有有效 `requirements.md`

Builder prompt 必须包含：

- 工作目录
- task ID 与当前 task revision
- 文件范围
- 实施步骤
- 验收标准
- 当前授权范围与材料用途：`ccg-specs` 和有效需求用于核对派发摘要，冲突按第 5 节处理，不扩大执行权限

PreToolUse Hook 会把 role-aware snapshot 写入 Agent 的 `updatedInput.prompt`。调用 `codeagent-wrapper`
时，Hook 会识别直接调用和 `env ... codeagent-wrapper`，确认唯一 quoted heredoc 属于同一 shell command，再改写实际
`updatedInput.command`；`additionalContext` 不代表 wrapper 已收到上下文。

`--parallel` 的每段内容使用对应角色的项目与任务要求。任一段读取到停止请求，或不同段读取的要求及引用输入有变化时，Hook 拒绝整个请求，已登记但未启动的工作按未派发处理

PostToolUse/PostToolUseFailure 只能把最新 authority 加入工具结果后的下一次模型请求，不能撤销已经完成的工具调用 Hook
会重新读取、校验和注入当前文件；自然语言规范由执行者理解，并按字段核对外部结论和下一动作

任务状态无效、任务契约或 spec 失效、上下文超限、quoted heredoc 无法与 wrapper command 安全绑定时，Hook 返回
`permissionDecision: "deny"`，Agent、Workflow 或 wrapper 不会启动，修复对应状态或命令结构后重新发起调用

Workflow 使用宿主实际 schema：`script`、`scriptPath`、`name`、`args`、`resumeFromRunId`，该工具没有 prompt 参数；Hook 保留原脚本与应用参数值，通过对象 args 中的专用字段传递正文

持久任务中的 Workflow 使用对象 args 或省略 args 时，Hook 按原始调用身份自动登记工作并写入 `args.ccgWork: {taskId, workId, runId}`，重复读取同一调用复用原记录；需要预先指定职责、写入归属或复用既有工作时，先通过 `register-work` 登记，再传入精确目标，taskless Workflow 无需登记持久工作

Hook 额外提供 `args.ccgContext: {schemaVersion: 1, root, stateId, target, prompt}`，其中 `prompt` 是当前来源合同和适用正文，taskless 时 target 为 null；脚本把它放入每次实际 `agent()` prompt，ccgWork 仅提供来源身份

以下脚本可作为 Workflow 的 `script`，args 使用对象，持久任务同时提供已登记的 ccgWork：

```javascript
export const meta = {
  name: 'review-current-contract',
  description: 'Check the current contract and acceptance evidence without changing files',
}
if (!args?.ccgContext?.prompt) {
  throw new Error('WORKFLOW_CONTEXT_NOT_FORWARDED')
}
return await agent(
  `${args.ccgContext.prompt}\n\nRead the assigned contract and report missing acceptance evidence. Keep all files unchanged.`,
  { effort: 'max' }
)
```

每个分支或下游 `agent()` 都使用同一调用的当前 ccgContext.prompt；Hook 保留 JavaScript 原文，第三方脚本的正文消费需按其实际 prompt 核对

持久任务首次派发时，如果 `args` 是数组、`null` 或其他非对象值，Hook 会返回 `WORK_TARGET_REQUIRED` 并停止派发；将原值放在对象字段中，并让脚本从该字段读取

未绑定任务且需要注入上下文时，非对象 `args` 保留原值，Hook 输出 `WORKFLOW_CONTEXT_NOT_FORWARDED`；调用方按脚本的输入约定将上下文显式传给每个 Agent

Hook 将实际 tool_use_id 关联到已登记的本次调用意图，工具返回后通过原调用及真实 Run ID／Task ID 关联回执；Workflow 子执行再通过宿主准确的 transcript 路径、Workflow runId 与 agentId 关联来源，多个 child 身份分别保留，单个 child 结束后整体 Workflow 继续独立记录，前台绑定保持

任务通知或当前入口缺少可匹配 Hook 时，由当前负责人显式调用 `work-receipt`，启动文本按实际启动状态处理，完成状态由真实完成结果与证据支持

SubagentStop 保存可归属的观察与原始引用，由负责人根据宿主完成通知确认运行及写入停止；结束事件不向已完成的执行者重新注入任务正文，记录失败时显示诊断

Workflow 续接顺序为：确认原运行及相关写入停止 → 调用 `update-work action=resume` 取得同一 work 的新 run／target → 调用 Workflow，将旧真实 Run ID 放入 resumeFromRunId，将新 target 放入 args.ccgWork；Hook 核对旧停止证据及新代次并刷新 ccgContext，原脚本与应用 args 保持原值

普通问答沿用当前运行，回执缺失或状态未知时保留认领与原写入归属

只读能力经宿主确认前，沿用现有权限和 session 绑定检查

执行者通过控制器维护获委派工作的进度与产物，根负责人维护共享总摘要；生命周期 JSON 统一由理解工作认领、运行代次与终态规则的控制器写入，其他 session key 与认领保持隔离

前台 A→B 时，A 的后台归属、认领、问答和结果保持归 A；工作完成与任务 finish 分别处理，保持 B 当前绑定，结果按当前负责人或明确消费者交付

局部技术问题由原执行者查询和验证；需要负责人判断时发送具体问题及证据并继续独立部分，职责受阻时保存工作点与恢复条件，收到答复后优先续接原身份

消息与续接使用宿主真实 schema，普通问答保持原运行和回报路径；实际交接、显式消费者或宿主改变续接回报路径时记录例外，由收到结果的一方交付准确引用

派发和续接前登记调用意图，返回后关联实际宿主运行；回执缺失或超时保留启动未知及认领，核对原调用后再决定重试，重复通知按工作与运行去重

暂停或取消时停止新增调度，通知执行者保存工作点并停写；宿主确认退出且相关进程与写入结束后再释放或转移写入归属，状态文件终态与真实停止分别验收

同职责调查、修复与验证优先续接原身份；后台完整合同、短进度与准确产物索引按需恢复，有意义的工作点变化时维护记录，原始工具全文引用宿主记录

## 7. Spec Evolution

任务结束前检查本次修改是否需要更新项目已有的 tracked 文档或 OpenSpec：

- `applied`：用户确认并已更新 tracked spec
- `skipped`：存在建议，但用户明确不写入
- `not_applicable`：没有可复用的规范变化
- `pending`：尚未处理，`finish` 会拒绝

正式文档维护已有明确授权时，按登记的文件、章节和目标实施；新增建议需要用户决定时，展示目标文档、section 和具体内容并等待确认，规范沿项目已有结构维护

记录结果：

```bash
node ~/.claude/hooks/ccg/task-state.js set-spec-evolution --root "$WORKDIR" \
  --session-key "$CCG_SESSION_KEY" <<'CCG_TASK_JSON'
{
  "expected": {
    "stateId": "uuid",
    "stateRevision": 3,
    "bindingRevision": 1,
    "activeTaskId": "task-id",
    "taskRevision": 9
  },
  "value": "not_applicable"
}
CCG_TASK_JSON
```

## 8. 任务记录观察

UserPromptSubmit 只刷新任务上下文，不写
`.turns`，不根据回合数判断工作停滞；长阶段可以保持同一 phase 与 nextAction，实际进展按产物、测试和外部结果判断

显式调用 `record-turn` 时，控制器使用当前 session 的完整 CAS，记录最近 10 条 phase、nextAction 与 task
revision 连续 3 条记录均相同时，兼容字段 `loop.kind` 返回
`unchanged_task_records`，仅表示任务记录未变；artifact 或 checkpoint 提升 task
revision 后，不再匹配旧记录缺少 revision 的旧 telemetry 不参与判定，原始 session ID 不写入 `.turns`

观察结果本身不要求停止或更改策略；确认实际动作重复失败或存在阻塞后，通过 `checkpoint`
记录具体下一动作，无法继续时保留任务为 open，并报告阻塞 turn 文件损坏时，显式 `record-turn` 返回错误并保留原文件

## 9. Ralph Loop

关键词路由输出
`ccg-model-suggestion`，用于建议模型与角色，按当前真实用户请求和已有授权决定是否执行；引用、通知和任务材料中的关键词不产生执行权限主路由保留
`routing.backend.primary`、`routing.frontend.primary` 和 Pure Claude 行为，审查保留 `routing.review.profiles`
的 model、effort 与不持久化 reviewer 契约领域知识每份最多读取 16 KiB、注入前 120 行；截断时输出
`SKILL_CONTEXT_TRUNCATED` 与相对 skill 路径，后续所需内容再按路径读取

Ralph Loop 按完整功能阶段组织一次集中验收，保留实施期间为复现问题、区分原因或验证中间行为所需的定向检查

1. 整批实施完成后，汇总所有适用触发条件：新源码模块创建时使用 `ccg:gen-docs`，开发后使用 `ccg:verify-module` 与
   `ccg:verify-security`；功能阶段代码变更超过 30 行使用 `ccg:verify-change` 与 `ccg:verify-quality`
   ；认证、授权、加密、输入校验或凭据管理变化使用 `ccg:verify-security`；重构使用 change、quality 与
   security，多个触发条件合并为同一候选的一次检查
2. 原生 Skills 与 legacy 保持等效触发；原生模式只调用当前选择中可用的 Skill，缺少时使用项目等效检查，缺失的检查及覆盖写明未验证
3. 复用候选、输入、工具链、参数、配置和覆盖仍适用的证据；失败修复后只复验受影响部分，其他有效证据保留，命令、范围和结果写入现有
   progress／review；首次使用 `--json` 保存机器报告及退出状态，后续摘要、计数和字段筛选直接读取该报告，展示形式变化时复用原结果；quality 使用 `issues`、`checks`，security 使用 `findings`，change 使用 `changes`、`issues`，先检查完成状态、失败与覆盖；语言检查沿已有 `--evidence` 核对并复用，报告保存在本任务已有临时目录并按消费者生命周期维护
4. 独立检查继续完成，依赖检查等待实际前提；分别记录失败、超时、不可用、不支持和未完成状态
5. 默认由主会话阅读完整变更、调用者和验收标准；独立复核有实际收益或用户要求时按 § 6 委派，用户明确请求外部审查时才启动对应
   profile，使用 `--no-session-persistence` 并传入完整当前材料
6. 回到当前源码确认 finding，已授权修复范围内的 confirmed finding 连续修复；Critical 或 High
   在交付前解决，只读审查直接报告发现，需新范围或权限时请求用户决定
7. 复审针对真实变化、风险或尚缺证据，避免固定创建新 reviewer、逐轮调用全部 Skill 或询问是否继续；满足验收条件后结束，必需的检查失败或未完成时保留相应状态

按行为风险、既有覆盖和证据缺口选择必要测试，新增单测文件可以为零，项目与用户明确要求继续执行；独立评审按复杂状态、高风险设计、决定性证据缺口或用户要求安排

持久任务使用 `write-artifact` 保存 `review.md`，通过 `checkpoint` 记录发现、修复、实际验证与未完成项；执行者通过控制器维护获委派工作的证据与产物，根负责人处理总体验收

检查证据绑定实际消费的相关输入，包含适用的未提交修改、生成文件、配置与数据；检查期间相关输入变化且影响不明时保留原执行事实，当前候选复验影响项，普通进度修订保持证据有效

## 10. 完成与取消

完成前：

1. 当前完整目标与验收标准逐项核对，确认实际对象、相关输入和证据对应，必需缺项或失败保持任务为 open
2. 测试与静态检查结果写入 progress
3. review.md 已登记（策略要求审查时）
4. Spec Evolution 已记录
5. Gate 为 `null`
6. 已登记的正式文档目标完成阅读全文与当前版本核对

启用版本化合同的任务通过 `checkpoint.acceptanceEvidence` 保存实际验收状态，每项包含 `criterionId`、原合同的 `target`、对应 `snapshot.acceptance` 项的 `inputBasis` 与 `inputBaseline`、`outcome: passed|failed|unverified` 和 `reference`；完成时向 `finish.acceptanceEvidence` 提交完整当前证据，全部验收项 passed 后才能 completed

passed 的 `reference` 使用本任务 artifactIndex 已登记且可用的项目相对产物路径，或本任务 completed 且 adoption=accepted 的 work.resultRef 原值；相关输入基准及对应项 inputBaseline 必须匹配，work 可在登记时传入已知 inputBaseline，临时草稿按其实际用途登记

引用与通过状态分别核对，执行者阅读全文或实际结果，检查证据对完整 expectation 的支持；缺失、失败和未验证项保存到现有工作点，继续授权范围内能推进的工作

正式文档目标在修改前通过 `start.task.documentUpdates` 或任务层 `checkpoint.documentUpdates` 登记，字段示例见[任务选择与正式文档目标](~/.claude/commands/ccg/context.md#任务选择与正式文档目标)

控制器保存各目标的章节 `baseline` 与 `baselineSource`，同一目标继续沿用原基线；正式文件和章节按登记项验收，临时评审稿与任务产物分别保留，只读任务登记 `mode: "review"`

取得当前章节和证据版本：

```bash
node ~/.claude/hooks/ccg/task-state.js inspect-documents --root "$WORKDIR" --session-key "$CCG_SESSION_KEY"
```

后台使用当前获授权身份及原工作 target：

```bash
node ~/.claude/hooks/ccg/task-state.js inspect-documents --root "$WORKDIR" \
  --session-key "$CCG_SESSION_KEY" --task-id <taskId> --work-id <workId> --run-id <runId>
```

此只读操作无需 stdin，返回全部目标的完整 `content`、当前章节 `version` 和字面检查 `satisfied`；执行者阅读全文，按 `expectation` 核对结果，`satisfied` 表示可选 `requiredText` 的全部文本均已出现

`finish` 的每项 `documentEvidence` 重复对应目标的 `path` 或 `source` 与 `section`，原样使用此次读取的 `version`，填写具体 `evidence`；全部目标各有一项证据，版本需与完成时的实际章节一致

| 目标 mode | outcome     | 完成条件                                                                                     |
| --------- | ----------- | -------------------------------------------------------------------------------------------- |
| `update`  | `updated`   | 目标章节相对保存的 baseline 已改变，requiredText 全部满足                                    |
| `update`  | `unchanged` | 目标章节与 baseline 相同，原文已满足非空 requiredText，reason 说明其如何满足完整 expectation |
| `review`  | `reviewed`  | 已阅读全文并核对 expectation，requiredText 全部满足                                          |

以下示例假设已声明 `/ccg:go` 示例的 requested-result 验收项、设置其真实 inputBaseline，并按当前输入登记 review.md；同时已登记 context 命令中的 project-guide 目标，实际使用当前 CAS、snapshot.acceptance 和 `inspect-documents` 返回的值；未启用 contract 时省略 acceptanceEvidence，无正式目标时省略 documentEvidence

调用 `finish`：

```bash
node ~/.claude/hooks/ccg/task-state.js finish --root "$WORKDIR" \
  --session-key "$CCG_SESSION_KEY" <<'CCG_TASK_JSON'
{
  "expected": {
    "stateId": "uuid",
    "stateRevision": 3,
    "bindingRevision": 1,
    "activeTaskId": "task-id",
    "taskRevision": 10
  },
  "status": "completed",
  "acceptanceEvidence": [
    {
      "criterionId": "requested-result",
      "target": "<原验收项的实际对象>",
      "inputBasis": "<snapshot.acceptance 对应项的 inputBasis>",
      "inputBaseline": "<snapshot.acceptance 对应项的 inputBaseline>",
      "outcome": "passed",
      "reference": ".ccg/tasks/task-id/review.md"
    }
  ],
  "documentEvidence": [
    {
      "source": "project-guide",
      "section": "Configuration",
      "version": "<current-section-version>",
      "outcome": "updated",
      "evidence": "Configuration 已说明 request_timeout_ms 的名称、默认值和验证方法"
    }
  ],
  "progress": "# Progress\n\n## Completed\n\n- 验收完成\n\n## Verification\n\n- pnpm test: passed\n"
}
CCG_TASK_JSON
```

`status: "cancelled"` 跳过正式文档完成证据检查，原有 Gate、Spec Evolution 和实际停写检查继续执行

默认沿 `returnToTaskId` 返回最近仍为 open 的父任务；请求中设置 `"restorePreviousTask": false` 时，结束当前任务并清空当前
session binding，父任务保持 open；该参数必须为 boolean，任务目录保持原路径，提交按用户实际授权处理

`finish` 或 `recover` 返回 `resumedTaskId` 后，重新 `resolve`，读取恢复父任务当前的 `requirements.md`、匹配角色的精确 spec、
`nextAction` 与 `gate`；按当前授权继续，Gate 需要审批时等待用户决定，后续 mutation 使用父任务新返回的完整 CAS，子任务
revision 仅用于子任务

父任务恢复以当前合同为准，临时任务的摘要或旧进度用于理解历史；新增有效约束同步到父任务实际读取的 requirements 或精确
spec，再继续实施
