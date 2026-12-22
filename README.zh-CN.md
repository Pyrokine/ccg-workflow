# CCG Workflow

<img align="right" src="assets/logo/ccg-logo-cropped.png" alt="CCG Workflow" width="120">

简体中文 · [English](./README.md) · [快速开始](#快速开始) · [仅安装技能](#仅安装技能) · [Codex 与 DSH](#codex-与-deepseek-harness) · [更新记录](./CHANGELOG.md)

[![CI](https://github.com/Pyrokine/ccg-workflow/actions/workflows/ci.yml/badge.svg)](https://github.com/Pyrokine/ccg-workflow/actions/workflows/ci.yml)
[![GitHub Release](https://img.shields.io/github/v/release/Pyrokine/ccg-workflow)](https://github.com/Pyrokine/ccg-workflow/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://opensource.org/licenses/MIT)
[![GitHub stars](https://img.shields.io/github/stars/Pyrokine/ccg-workflow?style=social)](https://github.com/Pyrokine/ccg-workflow)

CCG 为 [Claude Code](https://claude.ai/code) 保存开发任务的目标、进度和检查结果，换个会话也能从上次停下的地方继续

用 `/ccg:go` 描述需求和验收条件，日常工作由主会话完成，也可以指定多个 Agent 分工，或请 GPT 和 Grok 独立审查

## 快速开始

### 1. 在终端安装工作流

准备 Git、可正常使用的 Claude Code CLI、Node.js（22.x 从 22.13.0 起，或 24.19.0 及以上）和 [pnpm 12.21.0](./package.json)

本仓库通过 GitHub 分发源码，npm 的 `ccg-workflow@latest` 属于[上游项目](https://github.com/fengshao1227/ccg-workflow)

```bash
git clone https://github.com/Pyrokine/ccg-workflow.git
cd ccg-workflow
pnpm install --frozen-lockfile
pnpm build
node bin/ccg.mjs init --skip-mcp
```

沿用现有登录时，API 配置选「跳过」，前后端都选 Claude，保留轻量模式、v3 新版和「保留兼容安装」，核对摘要后确认

`--skip-mcp` 跳过 MCP 工具配置和向 Codex 的同步，首次使用无需安装其他模型的 CLI

### 2. 在 Claude Code 里试用

留在刚克隆的 `ccg-workflow` 目录，执行 `claude` 启动新会话，在对话框输入：

```text
/ccg:go 只读分析源码：doctor --json 只有警告时返回什么退出码？在哪里判断？
```

[`doctor()`](./src/commands/doctor.ts) 根据 `failureCount` 设置退出码，只有警告时返回 `0`，有失败项时返回 `1`

### 3. 在自己的项目里改代码

在目标 Git 仓库中启动 `claude`，用实际问题替换下面的例子：

```text
/ccg:go 删除末页最后一条记录后，列表变成了空白页
先写测试复现，再让列表返回上一页，保留筛选条件，运行相关测试，不提交
```

查看结果时，除了页码变化，还要核对测试是否覆盖了筛选条件的保留

> **找不到 `/ccg:go`？** 仅安装技能插件时，按第 1 步安装工作流；已安装工作流时，在 CCG 源码目录执行 `node bin/ccg.mjs doctor` 检查命令和 Hook，再新开 Claude Code 会话

## 继续未完成的任务

普通问答和小修改通常无需建任务，跨阶段的工作会在当前 Git 工作树的 `.ccg/` 下保存进度

如果分页修复已有任务记录，回到同一工作树，在 Claude Code 中输入：

```text
/ccg:go 继续上次的分页修复，说明哪些测试已经通过，再完成剩余验证
```

恢复原会话时，CCG 会读取当前任务的进度；新会话列出待选任务时，按任务名或 ID 选择

每个会话各自选择当前任务，即使你开始处理另一件事，后台结果仍归入原任务

<details>
<summary>项目规范、任务记录和验收依据</summary>

任务目录 `.ccg/tasks/<id>/` 中的 `requirements.md` 记录目标和约束，`progress.md` 记录已完成的工作和下一步

任务可以引用项目文档或 OpenSpec 的具体章节，计划、历史记录与其他模型的建议供参考，操作范围以当前授权为准

`.ccg/` 和 `.context/current/` 留在本机，团队通过 Git 共享 `.context/prefs/` 中的规范和 `.context/history/` 中已脱敏的决策

用 `/ccg:context show` 查看当前分支的本地备注，共享规范和本机参考资料可通过[项目来源登记](templates/commands/context.md#项目来源登记)

需要逐项验收时，用[任务合同](templates/engine/phase-guide.md#版本化任务合同)关联目标与检查结果，输入变化后只需复查受影响的部分

必需项未验证时，任务保持未完成，详见[完成与取消](templates/engine/phase-guide.md#10-完成与取消)和[设计说明](DESIGN.md)

</details>

<details>
<summary>无人值守执行</summary>

在 `~/.claude/.ccg/config.toml` 的 `[general]` 下设置默认交互方式：

```toml
[general]
interactionMode = "unattended"
```

未单独指定模式的任务继承此设置，单个任务可以选择 `interactive` 或 `unattended`

无人值守时，Claude 在已授权范围内自行处理技术选择；遇到只有你能提供的信息或需要新权限时，说明缺少什么，继续其他独立工作

你设置的次数限制、停止和撤回要求始终有效

Claude Code 的 `Stop` Hook 可以让主会话继续尚有可执行步骤的任务

Codex 共用任务记录，自动延续由 Claude Code 提供；进程重启和定时调度由宿主负责

</details>

## 检查改动

一项功能完成后，CCG 集中执行适用的检查，修复后只复查受影响的部分

也可以在 Claude Code 中单独调用技能：

| 目标           | 示例                               | 结果                               |
| -------------- | ---------------------------------- | ---------------------------------- |
| 查看待提交内容 | `/ccg:verify-change --mode staged` | 暂存区变更及关联文档提示           |
| 检查代码质量   | `/ccg:verify-quality src`          | 语言工具诊断、复杂度和实际覆盖范围 |
| 检查安全问题   | `/ccg:verify-security src`         | 按严重程度列出需要复核的位置       |
| 检查模块文档   | `/ccg:verify-module .`             | 模块结构与缺失的说明文件           |
| 生成文档草稿   | `/ccg:gen-docs .`                  | 为缺失的 README 和 DESIGN 生成初稿 |

以上名称适用于兼容安装和 Claude Code 插件，[按需安装的原生技能](#按需选择技能)使用 `/ccg-verify-quality` 这样的名称

<details>
<summary>比较两个提交，或复用语言检查结果</summary>

```text
/ccg:verify-change src --mode committed --base HEAD~1 --target-ref HEAD
```

[变更检查](templates/skills/tools/verify-change/SKILL.md)按指定提交读取代码和关联文档；质量与安全检查默认以 `HEAD` 区分新增和既有问题，可用 `--base` 指定比较点

```text
/ccg:verify-quality src --evidence .ccg/quality-evidence.json
```

兼容安装生成的质量检查命令默认启用 `--language-checks`，直接调用脚本时需显式传入该选项

复查时沿用同一份证据文件，只有输入、工具、配置、参数和覆盖范围仍然匹配，才会复用通过或失败的结果

缺少工具、检查超时或遗漏目标文件时，报告标明未完成

项目外输入和相关环境变量可用 `--evidence-input`、`--evidence-env` 声明，支持的语言和检查条件见 [verify-quality](templates/skills/tools/verify-quality/SKILL.md)

</details>

## 按需协作

以分页问题为例，可以明确要求两个 Agent 并行调查：

```text
/ccg:go 请两个 Agent 只读调查，一个追踪删除后的页码变化，另一个检查现有测试遗漏了哪些场景
```

主会话负责汇总和验证，Claude Code Agent 或 Agent Teams 分担独立工作，每份共享文件由一个执行者修改，详见[任务分工](templates/engine/phase-guide.md#6-team-dispatch)

**使用其他模型执行任务**：在 CCG 源码目录运行 `node bin/ccg.mjs menu`，选择 Codex、Antigravity、Grok、Kimi Code 或 OpenCode，并安装对应的 CLI

前后端路由表示优先选择的模型，Codex 和 Antigravity 都能独立承担完整任务

**请其他模型审查**：在 `/ccg:go` 中点名 GPT 或 Grok，或用 `/ccg:spec-review` 让两者交叉审查指定的 OpenSpec 提案

外部审查需要 `codeagent-wrapper`，每个模型通过当前 Claude Code 服务商启动独立的临时会话，服务商需支持所选型号

<details>
<summary>模型、并行执行和 wrapper 设置</summary>

在 `~/.claude/.ccg/config.toml` 的 `routing.review.profiles` 中查看审查型号和推理强度，首次安装写入 `gpt-5.6-sol`（`xhigh`）和 `grok-4.6`（`high`），更新时沿用已保存的配置

Grok CLI 的型号独立配置；`agy` 是 Antigravity 的别名，Gemini CLI 已停用，旧 `gemini` 路由迁移到 `grok`

CCG 默认不另设 Agent 数量、token、时长或层级上限，实际执行遵循宿主能力和用户指定的限制

wrapper 在声明的依赖成功后启动对应工作，无需等待无关任务，已有并发设置继续生效

| 环境变量                               | 默认值  | 用途                                                       |
| -------------------------------------- | ------- | ---------------------------------------------------------- |
| `CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS` | 未设置  | 设为 `1` 启用 Claude Code Agent Teams                      |
| `CODEX_TIMEOUT`                        | 7200 秒 | 1 至 10000 按秒计算，更大的值按毫秒换算为整秒              |
| `CODEAGENT_POST_MESSAGE_DELAY`         | 5 秒    | 后端完成后的等待时间，范围 0 至 60 秒，轻量模式固定为 1 秒 |

安装器复用版本匹配的 `codeagent-wrapper`，新下载的文件先按 `preset` 的 `SHA256SUMS` 校验，再检查版本

旧发布缺少清单时，安装器使用 GitHub 发布文件的 SHA-256 摘要；摘要缺失或不匹配时，保留原文件并提示 wrapper 安装失败

更多选项见[模型路由](templates/engine/model-router.md)和[阶段指南](templates/engine/phase-guide.md)

</details>

## 常用命令

v3 默认安装 12 个工作流命令，在 Claude Code 会话中使用，旧版兼容模式另提供 [18 个旧命令](templates/commands-legacy/)

| 任务          | 命令                                                     | 何时使用                          |
| ------------- | -------------------------------------------------------- | --------------------------------- |
| 日常开发      | `/ccg:go`                                                | 描述需求、排查问题或继续任务      |
| 项目说明      | `/ccg:init`、`/ccg:context`                              | 生成 `CLAUDE.md` 或管理项目上下文 |
| Git 操作      | `/ccg:commit`、`/ccg:rollback`                           | 准备提交或交互式回滚              |
| 分支管理      | `/ccg:worktree`、`/ccg:clean-branches`                   | 管理工作树或预览可清理的分支      |
| OpenSpec 规划 | `/ccg:spec-init`、`/ccg:spec-research`、`/ccg:spec-plan` | 初始化环境、整理约束、制定计划    |
| OpenSpec 实施 | `/ccg:spec-impl`、`/ccg:spec-review`                     | 按提案实施或发起交叉审查          |

终端里的 `node bin/ccg.mjs init` 安装 CCG，项目里的 `/ccg:init` 生成项目说明，详见[命令说明](templates/commands/)和[执行策略](templates/engine/strategies/)

## 仅安装技能

只想在 Claude Code 中使用质量检查、文档生成或前端设计时，可直接安装技能插件：

```bash
claude plugin marketplace add Pyrokine/ccg-workflow
claude plugin install ccg@ccg
```

也可以在本仓库根目录执行 `claude --plugin-dir .` 加载同一套技能

插件提供 `/ccg:verify-quality`、`/ccg:gen-docs` 等入口，`/ccg:go`、任务 Hook 和 wrapper 由[完整工作流](#快速开始)提供

[技能目录](templates/skills/)还包括 `/ccg:frontend-design`、`/ccg:bt-panel`、`/ccg:seo-page-builder` 和 `/ccg:adsense-site-auditor`

### 按需选择技能

按[快速开始](#快速开始)执行到 `pnpm build` 即可，选择技能时可以运行 `node bin/ccg.mjs menu` 并选 `S`

也可以在 CCG 源码目录直接为 Claude Code 安装指定技能：

```bash
node bin/ccg.mjs skills catalog --json
node bin/ccg.mjs skills install verify-quality verify-change
node bin/ccg.mjs skills list --installed --json
```

Claude Code 使用 `~/.claude/skills/ccg-*`，例如 `/ccg-verify-quality`

安装到 Codex 的 `~/.agents/skills/ccg-*` 时指定目标：

```bash
node bin/ccg.mjs skills install verify-quality --target codex
```

<details>
<summary>更新、移除或清空技能选择</summary>

`node bin/ccg.mjs skills update` 更新已选技能，`node bin/ccg.mjs skills remove verify-quality` 移除指定入口，管理 Codex 时追加 `--target codex`

Claude Code 和 Codex 分别保存选择和资源快照，更新只替换受管链接，移除入口时保留快照和其他技能；链接或快照已被修改时，CCG 会报告冲突并保留文件

使用 `node bin/ccg.mjs init` 安装工作流时，`--skills none` 表示不选原生技能，`--skills all` 选择全部，也可以传入逗号分隔的名称

已有 Claude 工作流时，为 Claude 安装原生技能会启用原生模式，按需加载所选技能，停用关键词自动注入；重新安装时明确选择兼容模式，优先使用本次选择

</details>

## Codex 与 DeepSeek Harness

以下命令在构建好的 CCG 源码目录执行，两个工具都可以独立于 Claude Code 工作流安装

**Codex CLI**：准备好 `python3` 后，运行 `node bin/ccg.mjs codex-mode install`，让 Codex 主导任务，详见 [Codex 工作流](templates/codex/AGENTS.md)

安装器先备份要修改的文件，再将 CCG 说明合并到 `~/.codex/AGENTS.md`，保留已有 Hook 和模型服务商配置；安装失败时尝试恢复备份

**DeepSeek Harness**：用 `node bin/ccg.mjs dsh list` 查看已有 profile，以下命令只安装到 `web`，省略 `--profile web` 会安装到全部已发现的 profile：

```bash
node bin/ccg.mjs dsh install --profile web
```

重启 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 后在插件设置中选择模型，`DSH_HOME` 默认是 `~/.dsh`，角色、模型面板和常驻队友见 [dsh-ccg 中文指南](./dsh-ccg/README.zh-CN.md)

## 检查安装

在 CCG 源码目录执行 `node bin/ccg.mjs doctor`，检查安装版本、命令、技能、Hook 注册和已选模型所需的 CLI，脚本使用 `node bin/ccg.mjs doctor --json` 获取报告

使用快速开始的配置时，`doctor` 会提示正在使用兼容技能；如果没有配置 MCP 服务，还会报告服务数量为零，这两项警告都不影响 `/ccg:go` 的使用

`node bin/ccg.mjs status` 显示安装概况，其中 `Task state` 读取当前目录的 `.ccg/`

普通终端显示汇总，有 `CCG_SESSION_KEY` 和已安装的任务控制器时，可以看到该会话的活动任务 ID

<details>
<summary>工作流安装到了哪里？</summary>

默认安装目录是 `~/.claude/`，工作流命令在 `commands/ccg/`，兼容技能在 `skills/ccg/`，路由和执行设置在 `.ccg/config.toml`

安装器把 `hooks/ccg/` 下的处理脚本注册到 `settings.json` 的八类事件中，并为 `bin/codeagent-wrapper` 添加执行许可，交互安装取得 wrapper 后会尝试将其目录加入 `PATH`

通过 `node bin/ccg.mjs menu` 调整 API、模型路由和 MCP 工具，使用第三方 API 时填写服务地址和密钥

</details>

## 更新工作流

在已有的 CCG 源码目录执行以下命令，最后按提示确认更新：

```bash
git pull --ff-only
pnpm install --frozen-lockfile
pnpm build
node bin/ccg.mjs update
```

`update` 需要交互式终端，自动化脚本可将最后一行替换为 `node bin/ccg.mjs init --force --skip-prompt --skip-mcp`，沿用已保存的路由和安装偏好，保留 MCP 配置

<details>
<summary>开发 CCG 时直接使用本地源码</summary>

源码链接适用于已安装工作流、使用兼容技能且未选用 Claude 原生技能的环境，在本仓库执行：

```bash
pnpm build
node bin/link-local.mjs
```

Hook 和兼容技能直接链接到源码，脚本修改在下次调用时生效

依赖安装路径和路由的 Markdown 在用户目录生成，启动会话和发送新消息时检查模板变化；会话已加载的指令需重新加载

修改 TypeScript CLI 后执行 `pnpm build`，同时刷新指向本仓库的链接

`~/.claude/.ccg/local-source.json` 记录源码位置，替换前的文件保存在 `~/.claude/.ccg/backup/`，现有路由、第三方 Hook 和任务记录保留

排版与检查命令见[贡献指南](./CONTRIBUTING.md#formatting)

</details>

## 卸载工作流

**卸载命令会直接执行**，请先将要保留的配置和备份复制到 `~/.claude/.ccg/` 之外

卸载会删除 Claude Code 中的 CCG 命令、受管技能入口、Hook、wrapper 和整个 `~/.claude/.ccg/` 目录，项目里的 `.ccg/` 任务记录留在原处

```bash
node bin/ccg.mjs uninstall
```

卸载会保留 `settings.json` 中的 wrapper 执行许可和 `PATH` 设置

Codex 主导模式和 DSH 插件各自卸载，分别使用 `node bin/ccg.mjs codex-mode uninstall` 和 `node bin/ccg.mjs dsh uninstall`

## 致谢

- [fengshao1227/ccg-workflow](https://github.com/fengshao1227/ccg-workflow) — 上游项目
- [cexll/myclaude](https://github.com/cexll/myclaude) — codeagent-wrapper 灵感
- [UfoMiao/zcf](https://github.com/UfoMiao/zcf) — Git 工具参考
- [mindfold-ai/Trellis](https://github.com/mindfold-ai/Trellis) — Hook 工作流状态模式
- [ace-tool](https://linux.do/t/topic/1344562) — MCP 代码检索

## 贡献者

<!-- readme: contributors -start -->
<table>
<tr>
    <td align="center">
      <a href="https://github.com/fengshao1227">
        <img src="https://avatars.githubusercontent.com/fengshao1227?v=4&s=100"
          width="100" alt="fengshao1227" /><br />
        <sub><b>fengshao1227</b></sub>
      </a>
    </td>
    <td align="center">
      <a href="https://github.com/SXP-Simon">
        <img src="https://avatars.githubusercontent.com/SXP-Simon?v=4&s=100"
          width="100" alt="SXP-Simon" /><br />
        <sub><b>SXP-Simon</b></sub>
      </a>
    </td>
    <td align="center">
      <a href="https://github.com/RebornQ">
        <img src="https://avatars.githubusercontent.com/RebornQ?v=4&s=100"
          width="100" alt="RebornQ" /><br />
        <sub><b>RebornQ</b></sub>
      </a>
    </td>
    <td align="center">
      <a href="https://github.com/Sakuranda">
        <img src="https://avatars.githubusercontent.com/Sakuranda?v=4&s=100"
          width="100" alt="Sakuranda" /><br />
        <sub><b>Sakuranda</b></sub>
      </a>
    </td>
    <td align="center">
      <a href="https://github.com/Mriris">
        <img src="https://avatars.githubusercontent.com/Mriris?v=4&s=100"
          width="100" alt="Mriris" /><br />
        <sub><b>Mriris</b></sub>
      </a>
    </td>
    <td align="center">
      <a href="https://github.com/23q3">
        <img src="https://avatars.githubusercontent.com/23q3?v=4&s=100"
          width="100" alt="23q3" /><br />
        <sub><b>23q3</b></sub>
      </a>
    </td>
    <td align="center">
      <a href="https://github.com/MrNine-666">
        <img src="https://avatars.githubusercontent.com/MrNine-666?v=4&s=100"
          width="100" alt="MrNine-666" /><br />
        <sub><b>MrNine-666</b></sub>
      </a>
    </td>
</tr>
<tr>
    <td align="center">
      <a href="https://github.com/GGzili">
        <img src="https://avatars.githubusercontent.com/GGzili?v=4&s=100"
          width="100" alt="GGzili" /><br />
        <sub><b>GGzili</b></sub>
      </a>
    </td>
</tr>
</table>
<!-- readme: contributors -end -->

## License

[MIT](./LICENSE)

---

v3.8.4-aug.1 | [Issues](https://github.com/Pyrokine/ccg-workflow/issues) | [Contributing](./CONTRIBUTING.md) |
[Releasing](./RELEASING.md)
