# CCG Workflow

<img align="right" src="assets/logo/ccg-logo-cropped.png" alt="CCG Workflow" width="120">

[简体中文](./README.zh-CN.md) · English · [Quick start](#quick-start) · [Skills only](#skills-only) · [Codex and DSH](#codex-and-deepseek-harness) · [Changelog](./CHANGELOG.md)

[![CI](https://github.com/Pyrokine/ccg-workflow/actions/workflows/ci.yml/badge.svg)](https://github.com/Pyrokine/ccg-workflow/actions/workflows/ci.yml)
[![GitHub Release](https://img.shields.io/github/v/release/Pyrokine/ccg-workflow)](https://github.com/Pyrokine/ccg-workflow/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://opensource.org/licenses/MIT)
[![GitHub stars](https://img.shields.io/github/stars/Pyrokine/ccg-workflow?style=social)](https://github.com/Pyrokine/ccg-workflow)

CCG saves your goal, progress and check results in your project so you can resume a task in a new
[Claude Code](https://claude.ai/code) session.

Use `/ccg:go` to describe a change and how to verify it. Claude handles routine work in the main session. You can
split independent work across agents or ask GPT and Grok for separate reviews.

## Quick start

### 1. Install the workflow in a terminal

You'll need Git, a working Claude Code CLI, Node.js (22.x starting at 22.13.0, or 24.19.0 and later) and
[pnpm 12.21.0](./package.json).

Install this fork from GitHub. The npm package `ccg-workflow@latest` belongs to the
[upstream project](https://github.com/fengshao1227/ccg-workflow).

```bash
git clone https://github.com/Pyrokine/ccg-workflow.git
cd ccg-workflow
pnpm install --frozen-lockfile
pnpm build
node bin/ccg.mjs init --skip-mcp
```

To keep your current Claude Code login, select **Skip** at the API prompt. Choose Claude for both frontend and
backend, Lite mode, v3 and **Keep legacy Skills installation**. Review the summary and confirm.

`--skip-mcp` skips MCP setup and synchronization to Codex. You can get started with Claude Code alone.

### 2. Try it in Claude Code

Stay in `ccg-workflow` and run `claude` to start a new session. Enter this at the Claude Code prompt:

```text
/ccg:go Read the source only. What exit code does doctor --json return
for warnings alone? Show me where the code makes that decision.
```

Check the answer against [`doctor()`](./src/commands/doctor.ts). It uses `failureCount` to set the exit code: `0`
for warnings alone, `1` if any check failed.

### 3. Make a change in your project

Start `claude` in the Git repository you want to change. Here's an example of a bug report with a testable outcome:

```text
/ccg:go Deleting the last item on the final page leaves the list blank.
Add a failing test. Make the list return to the previous page with the same filters.
Run the relevant tests. Don't commit.
```

Check whether the regression test covers the filters as well as the page number.

> **Can't find `/ccg:go`?** Run `node bin/ccg.mjs doctor` in the CCG checkout to check commands and hooks,
> then open a fresh Claude Code session. If you installed only the skills plugin, follow step 1 for the workflow commands.

## Resume a task

Quick questions and small fixes can finish in the main session without creating a task record. For work that spans
multiple stages, CCG saves progress under `.ccg/` in the current Git worktree.

If the pagination fix has a task record, return to the same worktree and ask Claude Code to continue:

```text
/ccg:go Resume the pagination fix. Tell me which tests passed and finish the remaining checks.
```

Resuming a session restores its active task. If a new session lists open tasks, choose one by name or ID. Each
session has its own selection. Background results go back to the task that started the work.

<details>
<summary>Project rules, task records and acceptance criteria</summary>

Inside `.ccg/tasks/<id>/`, `requirements.md` holds the goal and constraints. `progress.md` records completed work
and the next step. A task can refer to exact sections of project docs or an OpenSpec proposal. Plans, old decisions
and model suggestions are reference material. Your current authorization determines what can run.

Keep `.ccg/` and `.context/current/` local. Share conventions in `.context/prefs/` and sanitized decisions in
`.context/history/` through Git. Use `/ccg:context show` to view local notes for the current branch.
You can also [register additional project sources](templates/commands/context.md#项目来源登记).

A [task contract](templates/engine/phase-guide.md#版本化任务合同) ties each acceptance criterion to a result. When an input
changes, CCG rechecks the affected items. Required items that still lack verification keep the task open. See
[completion rules](templates/engine/phase-guide.md#10-完成与取消) and [design decisions](DESIGN.md).

</details>

<details>
<summary>Run unattended</summary>

Set the default under `[general]` in `~/.claude/.ccg/config.toml`:

```toml
[general]
interactionMode = "unattended"
```

Tasks inherit this setting unless you select `interactive` or `unattended` for an individual task.

Claude makes technical decisions within the scope you've authorized. If a step needs your input or new permission,
Claude explains what's missing and continues independent work. Your limits, stop requests and withdrawals still
apply.

The Claude Code `Stop` hook can prompt the main session to continue while there's work ready to do. Codex shares
task records. Automatic continuation is specific to Claude Code. The host handles restarts and scheduling.

</details>

## Check your changes

CCG runs applicable checks together when a feature is ready. After a fix, it reruns only the checks affected by that
fix. You can also call individual skills in Claude Code:

| Goal                      | Example                            | Result                                             |
| ------------------------- | ---------------------------------- | -------------------------------------------------- |
| Inspect a pending commit  | `/ccg:verify-change --mode staged` | Staged changes and related documentation reminders |
| Check code quality        | `/ccg:verify-quality src`          | Language diagnostics, complexity and coverage      |
| Check for security issues | `/ccg:verify-security src`         | Locations to review, grouped by severity           |
| Check module docs         | `/ccg:verify-module .`             | Module structure and missing documentation         |
| Draft module docs         | `/ccg:gen-docs .`                  | Outlines for missing README and DESIGN files       |

These names work with the legacy Skills installation and the Claude Code plugin. [Individually selected native skills](#select-individual-skills) use names like `/ccg-verify-quality`.

<details>
<summary>Compare commits or reuse language check results</summary>

```text
/ccg:verify-change src --mode committed --base HEAD~1 --target-ref HEAD
```

[Change analysis](templates/skills/tools/verify-change/SKILL.md) reads code and related docs from the selected commits.
Quality and security checks compare findings with `HEAD` by default. Use `--base` to choose another baseline.

```text
/ccg:verify-quality src --evidence .ccg/quality-evidence.json
```

The generated command enables `--language-checks` by default. Pass that flag explicitly when running the script
directly. Keep the same evidence file on rechecks. CCG reuses passing and failing results only while inputs, tools,
configuration, arguments and coverage still match.

Missing tools, timeouts and uncovered files leave a check incomplete. Declare external inputs with
`--evidence-input` and relevant environment variable names with `--evidence-env`. See [supported languages and requirements](templates/skills/tools/verify-quality/SKILL.md).

</details>

## Work with other agents and models

For the pagination bug, you can ask two agents to investigate in parallel:

```text
/ccg:go Ask two agents to investigate without editing files.
Have one trace the page number after deletion and the other look for missing test cases.
```

Claude Code Agents or Agent Teams take independent assignments, with one writer per shared file. The main session
integrates and verifies the results. See [team dispatch](templates/engine/phase-guide.md#6-team-dispatch).

**Choose another model.** Run `node bin/ccg.mjs menu` in the CCG checkout, choose Codex, Antigravity, Grok,
Kimi Code or OpenCode and install the corresponding CLI. Frontend and backend routes express preferences. Codex and
Antigravity can each handle an entire assignment.

**Get a second review.** Ask for GPT or Grok by name in `/ccg:go`, or use `/ccg:spec-review` to have both review a
specific OpenSpec proposal. External reviews require `codeagent-wrapper` and a Claude Code provider that supports
the selected models. Each review runs in a separate temporary session.

<details>
<summary>Model profiles, parallel work and wrapper settings</summary>

In `~/.claude/.ccg/config.toml`, `routing.review.profiles` controls review models and effort. A fresh installation
writes `gpt-5.6-sol` (`xhigh`) and `grok-4.6` (`high`). Updates reuse saved profiles.

The Grok CLI uses a separate model setting. `agy` is an alias for Antigravity. Old `gemini` routes migrate to
`grok`; the Gemini CLI is disabled.

CCG adds no default caps on agent count, tokens, duration or depth. Host and user limits apply. The wrapper starts a
job as soon as its declared dependencies succeed, without waiting for unrelated jobs. Configured concurrency limits
still apply.

| Environment variable                   | Default | Purpose                                                                                         |
| -------------------------------------- | ------- | ----------------------------------------------------------------------------------------------- |
| `CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS` | Unset   | Set to `1` to enable Claude Code Agent Teams                                                    |
| `CODEX_TIMEOUT`                        | 7200 s  | Values from 1 to 10000 are seconds. Larger values are milliseconds, truncated to whole seconds. |
| `CODEAGENT_POST_MESSAGE_DELAY`         | 5 s     | Wait after completion, from 0 to 60 seconds. Lite mode always waits 1 second.                   |

The installer reuses a matching `codeagent-wrapper`. For downloads, it checks `SHA256SUMS` from the `preset` release
before running the version check. For older releases without a manifest, it uses the GitHub asset's SHA-256 digest.
A missing or mismatched digest stops the wrapper installation and leaves the old file in place.

See [model routing](templates/engine/model-router.md) and the [phase guide](templates/engine/phase-guide.md).

</details>

## Commands

The v3 installer adds 12 workflow commands to Claude Code. Legacy mode adds [18 more](templates/commands-legacy/).

| Task              | Commands                                                 | When to use them                                      |
| ----------------- | -------------------------------------------------------- | ----------------------------------------------------- |
| Development       | `/ccg:go`                                                | Describe a change, debug a problem or resume work     |
| Project context   | `/ccg:init`, `/ccg:context`                              | Generate `CLAUDE.md` or manage project context        |
| Git history       | `/ccg:commit`, `/ccg:rollback`                           | Prepare a commit or roll back interactively           |
| Branches          | `/ccg:worktree`, `/ccg:clean-branches`                   | Manage worktrees or preview branch cleanup            |
| OpenSpec planning | `/ccg:spec-init`, `/ccg:spec-research`, `/ccg:spec-plan` | Set up OpenSpec, identify constraints and make a plan |
| OpenSpec delivery | `/ccg:spec-impl`, `/ccg:spec-review`                     | Implement a proposal or request a cross-review        |

Run `node bin/ccg.mjs init` in a terminal to install CCG. Use `/ccg:init` in a project to generate project
instructions. See [command definitions](templates/commands/) and [workflow strategies](templates/engine/strategies/).

## Skills only

For quality checks, documentation or frontend design in Claude Code, install the skills plugin directly:

```bash
claude plugin marketplace add Pyrokine/ccg-workflow
claude plugin install ccg@ccg
```

You can also load the same skills from the repository root with `claude --plugin-dir .`. The plugin provides
`/ccg:verify-quality`, `/ccg:gen-docs` and other skills. Use the [full installation](#quick-start) for `/ccg:go`,
task hooks and the wrapper.

The [skills directory](templates/skills/) also includes `/ccg:frontend-design`, `/ccg:bt-panel`,
`/ccg:seo-page-builder` and `/ccg:adsense-site-auditor`.

### Select individual skills

Follow the [quick start](#quick-start) through `pnpm build`. To select skills interactively,
run `node bin/ccg.mjs menu` and choose `S`.

To install specific skills for Claude Code from the checkout:

```bash
node bin/ccg.mjs skills catalog --json
node bin/ccg.mjs skills install verify-quality verify-change
node bin/ccg.mjs skills list --installed --json
```

Claude Code loads entries such as `/ccg-verify-quality` from `~/.claude/skills/ccg-*`. To install into
`~/.agents/skills/ccg-*` for Codex, specify the target:

```bash
node bin/ccg.mjs skills install verify-quality --target codex
```

<details>
<summary>Update, remove or select no skills</summary>

Run `node bin/ccg.mjs skills update` to refresh your selection or `node bin/ccg.mjs skills remove verify-quality` to
remove one entry. Append `--target codex` for Codex.

Each host keeps its own selection and resource snapshots. Updates replace managed links only. Removing an entry
keeps snapshots and unrelated skills. If a link or snapshot has changed, CCG reports the conflict and preserves the
files.

With `node bin/ccg.mjs init`, `--skills none` selects no native skills, `--skills all` selects the full catalog, and
a comma-separated list selects specific names. Installing native skills for Claude Code also puts an existing workflow into
native mode. Claude loads selected skills on demand and disables keyword injection. Choosing legacy skills during
installation takes precedence over an old native manifest.

</details>

## Codex and DeepSeek Harness

Run these commands from a built CCG checkout. Each host can run independently of the Claude Code workflow.

**Codex CLI.** The Codex hook requires `python3`. Run `node bin/ccg.mjs codex-mode install` to put Codex in charge
of the task. See the [Codex workflow](templates/codex/AGENTS.md).

The installer backs up the files it changes, merges CCG instructions into `~/.codex/AGENTS.md` and keeps existing
hooks. It leaves your model providers unchanged. If installation fails, it attempts to restore the backup.

**DeepSeek Harness.** Check existing profiles with `node bin/ccg.mjs dsh list`. This example targets `web` only.
Omitting `--profile web` installs the plugin into every discovered profile:

```bash
node bin/ccg.mjs dsh install --profile web
```

Restart [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) and select models in the plugin
settings. `DSH_HOME` defaults to `~/.dsh`. See the [dsh-ccg guide](./dsh-ccg/README.md) for roles, model panels and
persistent teammates.

## Check your installation

Run `node bin/ccg.mjs doctor` in the CCG checkout to check the installed version, commands, skills, hook
registration and CLIs for your selected models. For scripts, use `node bin/ccg.mjs doctor --json`.

With the quick start settings, `doctor` warns about legacy skills. If you have no MCP servers configured,
it also reports that the server count is zero. Neither warning blocks `/ccg:go`.

`node bin/ccg.mjs status` shows an installation overview. Its `Task state` line reads `.ccg/` in the current directory.
An ordinary terminal shows a summary. With `CCG_SESSION_KEY` and the installed controller, it can show the active task ID for that session.

<details>
<summary>Where the workflow is installed</summary>

Under `~/.claude/`, you'll find workflow commands in `commands/ccg/`, legacy skills in `skills/ccg/` and routing and
execution settings in `.ccg/config.toml`.

The installer registers handlers from `hooks/ccg/` for eight events in `settings.json` and adds permission to run
`bin/codeagent-wrapper`. An interactive installation also tries to add the wrapper directory to `PATH` when the
binary is available.

Use `node bin/ccg.mjs menu` to configure API access, model routing and MCP tools. For a third-party API, enter
its base URL and API key.

</details>

## Update the workflow

In your existing CCG checkout, pull and build the latest source, then confirm the installation refresh:

```bash
git pull --ff-only
pnpm install --frozen-lockfile
pnpm build
node bin/ccg.mjs update
```

`update` requires an interactive terminal. For automation, replace the last line with
`node bin/ccg.mjs init --force --skip-prompt --skip-mcp`. It reuses saved routes and installation preferences and
leaves MCP settings in place.

<details>
<summary>Develop against a local checkout</summary>

Use local links with an existing Claude Code workflow, legacy skills and no selected Claude native skills. From the
repository, run:

```bash
pnpm build
node bin/link-local.mjs
```

Hooks and legacy skills link directly to the source. CCG renders Markdown that depends on paths or model settings in
a private directory. Script edits take effect on the next call. Session startup and new messages trigger template
checks. After editing the TypeScript CLI, run `pnpm build` to rebuild it and refresh links to this checkout. Reload
instructions already in the session to pick up changes.

`~/.claude/.ccg/local-source.json` records the source location. Replaced files go to `~/.claude/.ccg/backup/`.
Existing routes, third-party hooks and task records stay in place. See the
[contributing guide](./CONTRIBUTING.md#formatting) for formatting and checks.

</details>

## Uninstall the workflow

**Uninstall runs without confirmation.** It removes CCG commands, managed skill entries, hooks, the wrapper and the
entire `~/.claude/.ccg/` directory. Copy any configuration and backups you want to keep outside that directory
first. Each project's `.ccg/` task records stay in place.

```bash
node bin/ccg.mjs uninstall
```

The wrapper permission in `settings.json` and any `PATH` entries remain in place.

For separate host installations, use `node bin/ccg.mjs codex-mode uninstall` for Codex-led mode
or `node bin/ccg.mjs dsh uninstall` for the DSH plugin.

## Credits

- [fengshao1227/ccg-workflow](https://github.com/fengshao1227/ccg-workflow) — upstream project
- [cexll/myclaude](https://github.com/cexll/myclaude) — codeagent-wrapper inspiration
- [UfoMiao/zcf](https://github.com/UfoMiao/zcf) — Git tools reference
- [mindfold-ai/Trellis](https://github.com/mindfold-ai/Trellis) — Hook-based workflow state patterns
- [ace-tool](https://linux.do/t/topic/1344562) — MCP code retrieval

## Contributors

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

<details>
<summary>Star history</summary>

[![Star History Chart](https://api.star-history.com/svg?repos=Pyrokine/ccg-workflow&type=timeline&legend=top-left)](https://www.star-history.com/#Pyrokine/ccg-workflow&type=timeline&legend=top-left)

</details>

## License

[MIT](./LICENSE)

---

v3.8.4-aug.1 | [Issues](https://github.com/Pyrokine/ccg-workflow/issues) | [Contributing](./CONTRIBUTING.md) |
[Releasing](./RELEASING.md)
