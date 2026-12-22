# dsh-ccg 0.5.3

**把 CCG 的多模型角色矩阵搬进 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)
—— 七个角色委派工具，各自跑在自己的模型上，不依赖任何外部
CLI，任一角色都能挂多个模型同时作答，也能被雇成有自己文件的常驻队友，所有权与项目决策都是持久的**

[English](./README.md) · MIT · 支持 dsh `0.2.0-rc.2` / `0.2.1-alpha.2` / `0.2.1-rc.2` / `0.2.2-rc.1` /
`0.2.2-rc.3` / `0.2.2-rc.5` · 隶属 [CCG](https://github.com/Pyrokine/ccg-workflow)

---

## 快速上手

在仓库根目录构建 CCG，安装到已有的 dsh profile：

```sh
pnpm install --frozen-lockfile
pnpm build
node bin/ccg.mjs dsh install --profile web
```

升级 CCG 后，重新执行安装命令并重启 dsh，本 fork 从源码安装，`dsh-ccg` 随根项目分发；0.1.x 环境先升级到支持的 0.2 版本

打开 **设置 › 内置插件 › CCG 角色矩阵**，选择推理模型和快速模型，使用 harness 已配置的路由

配置就这些， **没有任何命令要记** 用自己的话说需求就行：

> **src/ 下三个 parser 是空壳，按 src/contract.md 实现**
>
> 三个 parser 分别使用独立文件，共同遵守 `src/contract.md`，每位 builder 负责一个 parser，编排者整合结果并检查完整样例集

普通分析、实施和审查默认由主会话完成，有独立收益的职责可以委派，现有授权范围内连续执行，常规技术安排由执行者决定

四件事，不用学任何命令：

| 你想要         | 你就说                      | 会发生什么                                                     |
| -------------- | --------------------------- | -------------------------------------------------------------- |
| 一个专家的意见 | _「审一下这个 diff」_       | 一个子代理跑在审查角色的模型上，带 CCG 的审查人设              |
| 好几个意见     | _「这个我想稳一点」_        | 在卡片里给某个角色挂两个模型 —— 同一份简报、独立作答、答案并排 |
| 并行干活       | _「把这四个模块实现掉」_    | `ccg_team` 每块雇一个同事，各自独占自己的文件                  |
| 让决定留下来   | _「记住我们定了用 SQLite」_ | 写进 `.ccg/memory.md`，之后每个会话自动加载                    |

未配置模型档位时，各角色使用部署的默认模型，独立简报可以提供不同视角，使用不同模型时再配置相应路由，是否委派按任务的实际收益判断

操作权限沿用宿主的当前策略，默认允许自主安排队友不会增加访问权限

**磁盘记录**：项目决策保存在工作区的 `.ccg/memory.md`，队友读取这份文件，不再适用的决定可以删除；所有权记录保存在仓库外的
`~/.dsh/storages/ccg_team.json`

Go 原生质量检查还会复用操作系统用户缓存目录下的 `ccg/go-build` 私有构建缓存，缓存失效、并发和清理由 Go 管理，模块资源与工作区副本继续隔离，原
GOCACHE 保持不变；私有缓存无法安全使用时，报告说明原因并采用临时缓存，质量关卡在完整功能阶段结束后集中执行，复用有效证据，修复后只复验受影响项

---

## 它做什么

一个模型很难同时胜任所有环节：审查要细，实现要快，设计要能推理，[CCG](https://github.com/Pyrokine/ccg-workflow)
在 Claude Code 上已经把这套「 **不同角色用不同模型**」的纪律跑了一年，代价是每个后端都得驱动一个厂商 CLI
—— 要装、要登录，每次调用还要付启动开销

在 dsh 上这一层直接消失，本插件给主代理七个委派工具：

| 工具           | 角色 | 默认档位 | 子代理干什么                                         |
| -------------- | ---- | -------- | ---------------------------------------------------- |
| `ccg_analyze`  | 分析 | strong   | 只读分析：方案对比、取舍、排序后的推荐               |
| `ccg_design`   | 架构 | strong   | 蓝图：边界划分、接口契约、迁移路径                   |
| `ccg_build`    | 实现 | worker   | 按既定方案写出完整可运行的代码 + 验证命令            |
| `ccg_debug`    | 调试 | strong   | 根因：证据、排序假设、修复方向                       |
| `ccg_optimize` | 优化 | worker   | 先测量、定位瓶颈、定向修复                           |
| `ccg_review`   | 审查 | strong   | 分级发现（含 `file:line`）+ PASS / NEEDS_IMPROVEMENT |
| `ccg_test`     | 测试 | worker   | 集成与契约测试、边界用例                             |

每个工具派出的子代理都跑在 **自己的模型**上，并带着 **自己的专家人设**（即 CCG 生产环境在用的角色提示词），你只配两个档位，七个角色自动归位

### 按目标和当前授权执行

主会话处理常规工作，按独立收益选择委派职责，用户明确选择的 Standard、Deep 和 Team 模式继续保留，模式菜单反映实际注册的工具，委派次数与模型轮次、最终费用分别计算，设置 `triage: false` 可关闭这份指导

长任务分别保留最终目标、有效限制、验收项和当前计划，简报写明结果服务的验收对象及实际输入，编排者在压缩恢复后读取这些记录，核对返回证据，局部诊断完成后继续整体任务；改变最终目标或验收标准时引用真实用户指令，技术步骤自主安排

DSH 使用原生子代理、文件归属表和项目记忆，本插件未安装 Claude／Codex 的任务状态控制器，详细进度和验收证据使用项目已有任务记录

### 子代理从什么开始

子代理默认 **看不到你的对话**，多数时候这是对的——一个意见只有在独立形成时才值得问——但这样一来全部重量都压在你写的简报上，而那些
**接着你的活往下做**的角色，本不该还要被告知刚刚商定了什么

所以每个角色自己选：

```yaml
roles:
  builder: { context: inherit } # 从当前对话开始
  reviewer: { context: brief } # 默认：只看你写的简报
```

`inherit` 走 dsh 的 `fork`
provider，把父会话 **已完成的每一轮**都种给子代理，对一个 fork 的 builder 问「我们用的哪个数据库」，简报里一个字没提，它照样答得出三轮之前商定的结论

**模型群不许继承**： 读过你推理过程的成员是回声，不是第二意见——所以「挂了两个以上模型 +
`context: inherit`」这种组合会在挂载时 **直接报错**，而不是悄悄产出一片附和

### 一个角色可以挂任意多个模型

给某个角色挂上多个模型，它就变成一个 **模型群**：它们拿到同一份任务、戴着同一套专家人设、各自独立作答，答案并排返回，这才是
CCG 的另一半 —— 它的
`analyze` / `review` / `debug` 一直在做的事：两个模型分别回答，你真正要处理的是 **它们分歧的地方**

```yaml
- id: ccg
  config:
    roles:
      analyzer:
        models: # 每个条目对应一个模型
          - { provider: gateway-a, model: a-reasoning-model }
          - { provider: gateway-b, model: a-rival-model }
          - { provider: gateway-c, model: a-third-opinion }
```

一个模型对应普通委派，两个及以上对应模型群，编排者逐份接收答案，依据证据处理分歧；保留子代理人设参数的运行时使用官方委派工具，采用 Agent Preset 的运行时通过原生 Subagent API 执行，将角色指导写入首次简报

`ccg_crosscheck` 是同一套机制、但不套角色人设的版本，适合那种不属于任何单一专业的问题，它问的是你配置的
`panel`，没配就问两个档位

每一跳都是 provider API 请求，没有二进制桥接，没有逐厂商登录，没有冷启动税

**答案并排显示**：模型群的调用会在对话流里渲染成每个模型一列 —— 名字、路由、各自被指定的视角，以及 **按它本来的样子渲染出来的
Markdown**
—— 而不是通用工具卡片给你的那一大坨滚动文本，跑的过程中，列里先列出正在被问的模型，所以不打开设置也看得见路由

只有真正以模型群作答的工具会被接管渲染，挂一个模型的角色仍然用官方那一行 —— 它本来就渲染得很好，答案通过工具的
`output.presentationMeta`（harness 自己的持久呈现通道）送到浏览器，因此刷新页面、重放 session
log 之后依然在，而不是只活在调用当时

### 也可以把角色雇成常驻队友

角色工具是问一个问题、拿一个答案，`ccg_team` 则是 **雇人**：同一个角色变成跨轮次存活的同事，可以用 `send_message`
继续派活，干完自己报回来

```
ccg_team(role: "builder", description: "parser rewrite",
         owns: ["src/parse/"], prompt: "…")
→ builder teammate hired: 776d6301-…  Running on claude / claude-sonnet-5
```

雇几个就是几个人同时干，并行到底是帮忙还是把代码库搅烂，取决于两条规矩，插件把两条都写进了提示词：

- **一个文件只能有一个写者**： 每个并行队友拿到互不重叠的
  `owns`，直接写进它的人设，两个 agent 改同一个文件会 **无声**地互相覆盖 —— 这条同样约束编排者本人：整合时发现某个活队友的文件有问题，要把修改派回去，而不是自己偷偷改掉
- **先确定契约**：队友之间互相看不见，任何两人交汇的接口都必须先定下来、写进双方的简报，否则各自会造一个都挺合理但对不上的版本

等待是免费的：报告会自己把编排者唤醒，所以 **结束当前轮次就是等待的正确姿势**
—— 不要 sleep，不要轮询，也不要去审查一个还没人写出来的文件凑数，发现某个队友明显在做错东西时，`interrupt_agent`
只停掉它当前那一轮、队友照样活着等你纠正，实测：被打断的队友转录里是 `turn 1 aborted (parent)`，然后 turn
2 干的是改正后的活

子代理工具隔离默认关闭，用户明确配置 `isolateChildren: true` 时，需要 provider 支持 `toolFilter`；将工具组成迁移到 Agent Preset 的运行时会在启动前拒绝不支持的隔离配置，应通过宿主预设设置子代理工具，原生权限和用户明确限制继续生效

`0.2.0-rc.2` 使用原生 `startContinuable`，受支持的 `0.2.1` 和 `0.2.2` 运行时使用 `startActivation` 自动交付完成通知
`send_message`、`interrupt_agent`、`list_agents` 仍是原生工具；使用 activation 的子代理通过 `send_message`
向直接父级发送提前进度，最终答复自动交付 CCG 提供角色人设、模型选择和文件所有权，设 `team: false` 则不注册 `ccg_team`

### 在现有授权内安排队友

`confirmHires` 默认 `false`，编排者可在当前任务范围内安排合适的队友，用户明确配置 `confirmHires: true` 时，工具通过宿主提问服务取得确认后启动；拒绝时不启动队友，提问服务不可用或调用失败时返回明确错误

缺少用户独有信息或新增权限时，仅暂停依赖该决定的工作，其他已授权职责继续执行

### 所有权是强制的，不是请求的

「一个文件一个写者」是整套东西赖以成立的前提，所以它没有被留给人设里的一段散文，每次雇人都记进 harness 自己的持久存储域，而
**伸手去碰别人文件的雇佣会在子代理启动之前就被拒**：

```
ccg: those files already belong to a teammate, and two writers on one file lose each
other's work with no error:
  builder (e9b3109d-abac) already owns memtest/src/parse.js
    — you asked for memtest/src, which overlaps their memtest/src/parse.js

Either give this teammate different files, or send the work to the owner with
send_message. To take the files back first, call ccg_roster with action "release".
```

判定刻意放宽 —— `src/`、`src/*.js`、`./src/a.js` 都会跟 `src/a.js`
判为相撞 —— 因为误报的代价是重写一次任务描述，漏报的代价是一次无声覆盖

`ccg_roster`
把这张地图读回来：队伍里有谁、跑在什么模型上、哪些文件是谁的、当前什么状态 —— 而且 **边读边清理**：harness
已经不再持有的队友，其记录会被退掉，免得一个被遗弃的队友永远占着没人能再写的文件，剪枝只依据服务自己的枚举、
绝不靠启发式：列举失败就一行不动，刚雇几秒的队友天然免疫（服务本来就会暂时略过 descriptor 还没落盘的子代理），
**它活得比对话长**，上下文一压缩，transcript 里那份就没了，这时它是唯一还知道谁管什么的东西，
同一工作区里 **别的会话**占着的文件会以警告形式出现而不是拒绝 —— 你没法给别人的队友发消息，一道你无从解除的锁只会变成死结

并发雇佣在启动前预留文件归属，持久写入完成后结束预留；启动后存储失败时，结果显示错误和子代理身份，当前运行时保留认领，并通过 `ccg_roster` 展示，重启前应恢复持久存储

`release` 在宿主确认队友及其后代已经停止执行后归还文件，常驻 Session 的 `running` 表示仍然驻留，实际 Agent 可以已经 `idle`，CCG 查询原生 Agent registry 区分这两种状态；中断回执后继续检查实际停止状态，恢复执行前重新分配文件归属

### 项目记忆

`ccg_remember`
把一件事写到下个会话找得到的地方 —— 一个决定和它凭什么赢过备选、两边都要遵守的契约、一条约定、一个坑，写入工作区内的
`.ccg/memory.md`：Markdown，人能读、能在 diff 里审、能把那条已经不成立的删掉

这个文件随后会自动装进编排者的提示词，有字节上限，超了保留最新的， **冷启动实测过**：一个会话写下的契约，被
**重启进程后的全新会话零工具调用**答了出来 —— 来自提示词，不是读文件

刻意做窄，它不是流水账 —— transcript 已经是了，而一份塞满流水账的记忆就不值得再加载

## 兼容性测试

测试覆盖官方 dsh `0.2.0-rc.2`、`0.2.1-alpha.2` 与 React 18，以及 `0.2.1-rc.2`、`0.2.2-rc.1`、`0.2.2-rc.3`、`0.2.2-rc.5` 与 React 19
覆盖 profile 版本冲突、volatile 配置、子代理交付与清理、归属及官方浏览器插槽注册，版本专有用例按实际宿主能力执行
Node 测试环境单独安装同版本的官方插槽库，宿主浏览器资源中已包含该库

### 0.1 历史验证

以下记录来自上游早期 `0.1.0-rc.6`
与 pi-ai 网关的验证，当前 0.2 的测试范围见上文，当时通过 session 存储识别各轮使用的模型：

```
父 session          model: glm-5.2            ← 编排者
ccg_review  子代理  model: deepseek-v4-pro    ← strong 档
ccg_build   子代理  model: deepseek-v4-flash  ← worker 档
```

一次会话，三个模型，按角色分流，子代理的记录里也带着它的角色人设，`provider: spawn`
证明它跑在进程内 —— 全程没有拉起任何 CLI，零配置安装时七个工具也全部可用

并排渲染也是同样的验法：一次三个模型的 `ccg_analyze`
调用渲染成三列，然后重启服务、刷新页面，渲染结果一模一样 —— 这才证明答案是走持久呈现通道来的，而不是靠任何活的东西撑着

队伍常驻条是跑完一整次雇人验的：轮次进行中人数从 1 变 2、新来的标成在跑，结算后落回去，交给它的那个文件（`add(a, b)`
，别人碰不到）事后确实在那儿，全部结算十秒后条子一个请求都没再发 —— 这是一个轮询式 UI
必须自己挣来的那部分

雇佣确认两条臂都验过，同意时渲染成 harness 自己的「计划待审」卡片（角色、模型、文件、简报俱全），队友随即启动、干活、结算，拒绝时
**一个都没起**：没有子代理、没有文件、所有权表里也没有多出一行；模型收到的是普通结果 "Not
hired"，然后就停下了，没有再试一次

团队也是同样的验法，用的是一个三份解析器、共用一份契约的活，编排者没被提示就自己选了 Team，报出怎么拆、等到确认才动手；雇了三个
builder，`owns`
分别是
`[src/nginx.js] / [src/json.js] / [src/apache.js]`，契约抄进了每一份简报；三人全部报回并结算，编排者把成品端到端跑了一遍 ——
六行样例解析出五行、第六行按约定拒绝、畸形输入没有一个抛异常，
第二次跑验证了反向通路：一个队友、两件任务，第二件是在第一份报告到达后通过
`send_message` 派下去的

## 自带的 skills

本包还通过官方 filesystem provider 发布六个 skill，用的是独立的 provider 名，你原有的 skill 根不受影响：

| Skill             | 用途                                | 执行方式                                    |
| ----------------- | ----------------------------------- | ------------------------------------------- |
| `ccg-workflow`    | 阶段、角色和任务分配指引            | 规划与协作                                  |
| `verify-change`   | diff、关联文档和测试变更检查        | 只读 Git 分析                               |
| `verify-quality`  | 项目 lint、类型、AST 阈值和文本指标 | 通过 `--language-checks` 调用适用的项目工具 |
| `verify-security` | 危险代码模式和脱敏发现              | 只读模式扫描                                |
| `verify-module`   | 模块结构与必备文档                  | 只读结构检查                                |
| `gen-docs`        | 模块 README 与 DESIGN 骨架          | 写入请求的文档                              |

扫描器和共享库与根 CCG 分发保持一致，质量 Skill 的执行指引默认使用语言检查；缺工具、配置错误和输入未覆盖时报告未完成，直接调用脚本且省略
`--language-checks` 时保留文本规则检查

语言检查增加 `--evidence <file>` 后，在输入、工具、参数、配置和覆盖仍适用时复用机器结果；外部输入和额外环境变量通过可重复的 `--evidence-input`、`--evidence-env` 声明，失败结果保持失败，输入变化或不可用时重新执行受影响检查，详见[质量检查证据说明](skills/verify-quality/SKILL.md)

语言检查按目标工程调用 ESLint、TypeScript、Ruff、clang-tidy、Go
vet 或 Cargo／Clippy，要求已有工具与项目配置，Go 和 Rust 离线执行并使用临时构建目录，通过原生文件清单确认覆盖，排除文件仍报告未完成；C／C++
安全规则检查凭证、动态命令和不限长输入，变更分析按所选 Git
模式检查关联文档，包含请求源码范围外的相关文档

Go 和 Rust 按工具／项目／配置组共享 120 s 总预算，其他原生检查保持 30
s，报告包含执行阶段耗时和支持的文件类型；Python 参数统计支持多行签名及嵌套默认值，TOML 权限、SSH 配置和 systemd 单元语义仍未覆盖

committed 变更分析支持成对传入
`--base <A> --target-ref <B>`，差异、模块边界、关联文档和 Rust 内联测试均取自所选提交，支持当前工作区中已不存在的历史路径

质量与安全扫描对照 Git `HEAD` 或 `--base`
区分新增和既有的内置规则发现；外部诊断没有实测基线时保留来源未判定，既有阻断问题仍参与结果，在 `ccg_review`
前执行检查，并将覆盖情况和发现交给审查模型

`skills: false` 可以一个都不发布；`skillDirs` 可以再加入你自己的 skill 根目录

## 安装

快速上手中的命令将插件复制到 `$DSH_HOME/ccg/dsh-ccg`，为所选 profile 写入 `link:` 依赖和 bundle 条目，再调用
`dsh plugin --profile web install` 安装依赖，默认 home 为 `~/.dsh`

未配置时七个角色使用部署默认模型，配置档位后按角色选择模型

想先试再装：

```sh
dsh --profile headless --patch ./cordis.dev.yml "你的任务"
```

（先改 `cordis.dev.yml` 里的绝对路径 —— 加载器需要真实的源码路径）

## 在界面里配置

插件自带的浏览器半边有三个界面

矩阵在 **设置 › 内置插件 › CCG 角色矩阵**
里有一张卡片：两个档位可直接编辑；被用户层覆盖的档位显示「已覆盖」标记；每个角色占一行，可以从 harness
已配置的路由中选择多个模型；另有「是否允许雇队友」开关，编辑是暂存的，点保存才落盘 —— 写设置是一次持久的文档变更，
不该由某个控件在失焦时替你完成，给某个角色加上第二个模型之后，它的调用从下一次起就按模型群渲染，不用刷新页面

第二个就是上面说的模型群并排视图，注册在对话流的 `tool.call.toolview` 插槽上，以每个模型群工具自己的名字为 key

三个界面都 **能借就借 harness 自己的组件库**（`dsh-client-ui-primitives`）—— 跟 app 其余部分同一套按钮、状态点和 Markdown
渲染器；借不到就退回本插件自己的那套，
两种情况下都不需要构建步骤

第三个是输入框上方的 **队伍常驻条**：谁被雇了、各自独占哪些文件、谁还在跑，只有真的有队伍时才出现，单干的会话永远看不到它，所有权是这个插件唯一一条机械保证，而在此之前想看一眼只能花一轮让模型去读
`ccg_roster` —— 去问 harness 一件它本来就知道的事，它读自己的 `/api/ccg/team`
路由， **只在有轮次在跑或还有队友在干活时轮询**，全部结算后一个请求都不发，读它永远不会改动名册：`ccg_roster`
会清理 harness 已经不认识的行，因为模型去读名册是一次有意识的动作，而浏览器后台的一个 GET 悄悄把文件解除占用不是

这张卡片读写走的是本插件自己的 `/api/ccg/config` 路由，而不是客户端 settings scope，这不是偷懒：`dsh-host-apiproxy`
用一份固定白名单决定哪些 settings
namespace 下发给浏览器，原则是「 **后来注册的 namespace 不会默认变成可远程读写**」，第三方 namespace 刻意不在其中，写入仍然由主机端通过
profile
patch 之下的同一个 settings scope 完成，且非本机的写入一律拒绝

## 手工配置

写进 profile 的 `cordis.patch.yml`：

```yaml
- id: ccg
  name: dsh-ccg
  config:
    strong:
      provider: my-gateway # llm-pi-ai.providers 下的路由名
      model: a-reasoning-model
    worker:
      provider: my-gateway
      model: a-fast-model
```

`provider` 指向同一 profile 的 `cordis.patch.yml` 中由 `llm-pi-ai` 声明的路由，使用已配置的厂商 API 或 OpenAI 兼容网关

CCG 卡片通过官方 settings 表单写入该 profile 的 patch；模型档位、角色覆盖和雇人开关使用 Loader 管理的 volatile
引用，改完实时生效，其他配置变化可触发重新挂载；发生版本冲突时，
卡片保留编辑内容并刷新配置，检查修改后再次保存；配置写入所选 profile，替代旧的 home 全局
`settings.yaml` 位置

单个角色的覆盖写在 `roles` 下：

```yaml
roles:
  builder: { tier: strong } # 把某个角色挪到另一档
  reviewer: { provider: other-gw, model: specialist } # 单独钉死某角色的模型
  optimizer: { enabled: false } # 关掉某个角色
  analyzer: { toolName: deep_think } # 重命名它的工具
```

| 配置项              | 默认               | 含义                                                                                                                           |
| ------------------- | ------------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| `strong` / `worker` | 未设               | 两个模型档位，未设时子代理走部署默认模型                                                                                       |
| `roles.<name>`      | —                  | 单角色的 `enabled`、`tier`、`provider`、`model`、`maxTokens`、`toolName`                                                       |
| `subagentProvider`  | `spawn`            | 原生委派 provider，`spawn` 使用独立简报，`context: inherit` 使用 `fork`                                                        |
| `maxDepth`          | `provider-managed` | 不增加 CCG 深度上限；显式非负数继续由 provider 执行                                                                            |
| `backgroundMode`    | `one-shot`         | `one-shot` 默认前台返回结果 —— 编排轮次通常要的就是这个                                                                        |
| `team`              | `true`             | 注册 `ccg_team`：把角色雇成常驻队友，需要 subagent provider 支持让子代理存活                                                   |
| `teamTool`          | `ccg_team`         | 给雇人工具改名                                                                                                                 |
| `confirmHires`      | `false`            | 显式启用每次雇佣前的用户确认；无法取得确认时在启动前报错                                                                       |
| `memory`            | `true`             | 通过存储域持久记录文件所有权、拒绝相撞的雇佣、注册 `ccg_roster`                                                                |
| `knowledge`         | `true`             | 注册 `ccg_remember`，并把工作区的 `.ccg/memory.md` 装进编排者提示词                                                            |
| `knowledgeMaxBytes` | `8192`             | 装进提示词的项目记忆字节上限；超出时保留最新的笔记                                                                             |
| `isolateChildren`   | `false`            | 显式要求过滤 CCG 工具，需要 provider 支持 `toolFilter`，不支持时在启动前报错；采用 Agent Preset 的运行时通过宿主配置子代理工具 |
| `routingPrompt`     | `true`             | 把路由约定（哪个工具干什么、跑在哪个模型上）写进系统提示词                                                                     |
| `skills`            | `true`             | 发布自带的 skill：工作流 playbook 与质量关卡                                                                                   |
| `skillDirs`         | `[]`               | 额外的 skill 根目录：指向 `<name>/SKILL.md` 集合的绝对路径                                                                     |

角色名或档位名写错会 **在挂载时响亮报错**并列出合法值，而不是静默把子代理降级到默认模型

## 工作原理

CCG 使用宿主原生的委派和生命周期 API，支持子代理人设参数的 SDK 使用官方角色工具；采用 Agent Preset 的 SDK 复用现有单成员结果或常驻队友路径，把角色指导写入首次简报，保留父级组成

模型路由、结果接收方、取消和准确运行的资源释放沿用原生执行，显式工具隔离按 provider 能力执行，不支持时在启动前返回错误，由部署通过原生 Agent Preset 配置子代理工具

写进系统提示词的各项约定由解析后的真实矩阵生成，因此 **不可能**宣称某个角色跑在它其实没绑定的模型上，它们还 **只发给正在跟你对话的那个
agent**
—— `systemPrompt`
注册是全局的，不做这层隔离的话，每个被委派的子代理都要为一份「怎么分诊」的约定付 token，还会被邀请在深度上限内自己去雇一支队伍

## 依赖要求

- DeepSeek Harness `>=0.2.0-rc.2 <0.2.1-0 || >=0.2.1-alpha.2 <0.2.2-0 || >=0.2.2-rc.1 <0.2.3-0`，兼容矩阵覆盖
  `0.2.0-rc.2`、`0.2.1-alpha.2`、`0.2.1-rc.2`、`0.2.2-rc.1`、`0.2.2-rc.3` 与 `0.2.2-rc.5`
- 至少配置一个 provider 路由，且凭据已存进 harness（网页 **设置 › 模型** 页会写入）—— `apiKeyEnv`
  没设的路由会在第一次请求时失败，而不是启动时
- 使用原生 subagent provider；子代理人设覆盖需要其 `persona` 能力，采用 Agent Preset 的 provider 通过简报接收角色指导

## 开发

在 `dsh-ccg/` 下执行：

```sh
npm install --ignore-scripts
npm test
npm run lint
```

在仓库根目录执行 `pnpm typecheck:dsh`，检查委派、归属和生命周期模块及其导入
JavaScript 配置保留严格检查，允许现有动态参数省略类型声明（`noImplicitAny: false`）

验证另一代运行时时，将 `DSH_CLIENT_TEST_RUNTIME` 指向隔离的 dsh npm 安装根，客户端契约测试会加载该版本的官方 browser
bundle 和插槽运行时；CI 会对[依赖要求](#依赖要求)中列出的每个版本分别执行测试

角色矩阵由纯函数 `resolveRoles` 解析，模型选择的单测无需启动 harness 或调用模型 provider

## 它是 CCG 的一部分

这个插件位于 [**CCG**](https://github.com/Pyrokine/ccg-workflow) 仓库的 `dsh-ccg/`
目录，仓库安装器把同一套角色提示词用于 Claude Code、Codex、Antigravity、Grok、Kimi 与 OpenCode，`dsh-ccg`
随根项目分发，issue、star 和 PR 都归 CCG

如果它对你有用，star 请点[仓库](https://github.com/Pyrokine/ccg-workflow)

MIT
