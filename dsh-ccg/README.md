# dsh-ccg 0.5.2

**CCG's multi-model role matrix for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) — seven
role-pinned delegation tools, each on its own model, with no external CLI. Any role can answer as a panel of models, or
be hired as a live teammate with files of its own. Ownership and project decisions are durable.**

[中文](./README.zh-CN.md) · MIT · supports dsh `0.2.0-rc.2` / `0.2.1-alpha.2` / `0.2.1-rc.2` / `0.2.2-rc.1` /
`0.2.2-rc.3` / `0.2.2-rc.5` · part of [CCG](https://github.com/Pyrokine/ccg-workflow)

---

## Quick start

From the repository root, build CCG and install it into an existing dsh profile:

```sh
pnpm install --frozen-lockfile
pnpm build
node bin/ccg.mjs dsh install --profile web
```

After upgrading CCG, repeat the installation command and restart dsh. This fork ships from source; `dsh-ccg` is bundled
with it. Upgrade a 0.1.x harness to a supported 0.2 version before installing.

Open **Settings › Built-in plugins › CCG role matrix** and set the two tiers, a reasoning model and a fast one, picked
from routes the harness can already reach.

That is the whole setup. **There is nothing to invoke.** Say what you want in your own words:

> **the three parsers in `src/` are stubs — implement them against `src/contract.md`**
>
> The parsers have independent files and share `src/contract.md`. Each builder will receive the contract and own one
> parser; the coordinator will integrate the results and verify the complete sample set.

Ordinary analysis, implementation and review stay in the main session. Independent responsibilities can be delegated
when that improves the result. Work within the current authorization continues without routine approval prompts.

Four things you can then do without learning any commands:

| You want               | Say                                    | What happens                                                                                |
| ---------------------- | -------------------------------------- | ------------------------------------------------------------------------------------------- |
| a specialist's opinion | _"review this diff"_                   | one child on the reviewer's model, with CCG's reviewer instructions                         |
| several opinions       | _"I want to be sure about this"_       | give a role two models in the card — they answer the same brief independently, side by side |
| parallel work          | _"implement these four modules"_       | `ccg_team` hires a colleague per part, each owning its own files                            |
| decisions to stick     | _"remember that we settled on SQLite"_ | written to `.ccg/memory.md`, loaded automatically in every later session                    |

Without configured tiers, every role uses the deployment's default model. Separate briefs can provide independent
perspectives; distinct models require explicit routes. Delegation should still earn its cost for the actual task.

Operations follow the host's selected permission policy. The default staffing policy does not grant additional access.

**What it writes to disk.** Project decisions are stored in `.ccg/memory.md` in the workspace; teammates read this
file, and you can remove decisions that no longer apply. The ownership map is stored outside the repository in
`~/.dsh/storages/ccg_team.json`.

Native Go quality checks also reuse a CCG-private build cache at `ccg/go-build` under the operating system's user cache
directory. Go manages cache validity, concurrent access, and cleanup. Module resources and workspace copies remain
isolated, and the original GOCACHE stays unchanged. If the private cache cannot be used safely, the report states the
reason and the check uses a temporary build cache. Collect applicable quality gates after the complete feature stage;
reuse valid evidence and rerun only checks affected by a repair.

---

## What it does

One model rarely fits every turn. Review wants care; implementation wants speed; design wants reasoning depth.
[CCG](https://github.com/Pyrokine/ccg-workflow) has run that discipline on Claude Code for a year — **different roles,
different models** — at the cost of driving one vendor CLI per backend: an installation, a login, and a startup tax on
every call.

On dsh that layer disappears. This plugin gives the agent seven delegation tools:

| Tool           | Role      | Default tier | What the child does                                                      |
| -------------- | --------- | ------------ | ------------------------------------------------------------------------ |
| `ccg_analyze`  | analyzer  | strong       | read-only analysis: options, trade-offs, a ranked recommendation         |
| `ccg_design`   | architect | strong       | blueprint: boundaries, interface contracts, migration path               |
| `ccg_build`    | builder   | worker       | implement an agreed plan, complete and runnable, plus its verify command |
| `ccg_debug`    | debugger  | strong       | root cause: evidence, ranked hypotheses, fix direction                   |
| `ccg_optimize` | optimizer | worker       | measure, locate the bottleneck, targeted fix                             |
| `ccg_review`   | reviewer  | strong       | graded findings with `file:line`, PASS / NEEDS_IMPROVEMENT               |
| `ccg_test`     | tester    | worker       | integration and contract tests, edge cases                               |

Each tool starts a child on **its own model**, carrying **its own expert persona** — the role prompts CCG uses in
production. You configure two tiers; the seven roles resolve from them.

### Work follows the goal and current authorization

The main session handles routine work and selects independent responsibilities for delegation. User-selected Standard,
Deep and Team modes remain available. Their menus describe the mounted tools; the number of delegations does not
predict the number of model turns or the final bill. Set `triage: false` to remove this guidance.

Long tasks retain the final objective, active constraints and acceptance criteria separately from the current plan.
Briefs identify the acceptance object and actual inputs their results cover. The coordinator restores these records
after compaction, verifies returned evidence and continues the whole task after a local diagnosis finishes. Changes to
the final objective or acceptance standard cite genuine user instructions; technical steps remain autonomous.

DSH uses native children, the ownership table and project memory. The Claude/Codex task-state controller is not installed
by this plugin. Use the project's existing task records for detailed progress and acceptance evidence.

### What a child starts from

A delegated child sees none of your conversation by default. That is usually right — an opinion is only worth asking for
if it was formed independently — but it puts the whole burden on the brief you write. A role that is _continuing_ your
work should not have to be told what you just agreed.

So each role chooses:

```yaml
roles:
  builder: { context: inherit } # starts from the conversation so far
  reviewer: { context: brief } # default: only the brief you write
```

`inherit` runs the child through the dsh `fork` provider, which seeds it with every completed turn of the parent
session. Ask a forked builder "which database are we using?" without saying so in the brief, and it answers from what
you agreed three turns ago.

**A panel may not inherit.** Members that have read your reasoning are echoes, not second opinions, so a role holding
two or more models with `context: inherit` is refused at mount rather than quietly producing agreement.

### A role can hold any number of models

Give one role several models, and it becomes a **panel**: they all receive the same brief, wearing the same expert
persona, answering independently — and the answers come back side by side. That is the other half of CCG, the part its
`analyze` / `review` / `debug` commands have always done: two models answer, and what you act on is **where they
disagree**.

```yaml
- id: ccg
  config:
    roles:
      analyzer:
        models: # as many as you like
          - { provider: gateway-a, model: a-reasoning-model }
          - { provider: gateway-b, model: a-rival-model }
          - { provider: gateway-c, model: a-third-opinion }
```

One model is a plain delegation; two or more make the role a panel. The coordinator receives every answer and resolves
disagreements against the evidence. On runtimes that retain per-child personas, single roles use the official subagent
tool. Preset-based runtimes use the native Subagent API with the role instructions in the first brief.

`ccg_crosscheck` is the same machine with no role persona, for a question that belongs to no single specialism. It asks
the `panel` you configure, or the two tiers when you configure none.

Every hop is a provider API request. No binary bridge, no per-vendor login, no cold-start tax.

**And you read them side by side.** A panel call renders in the conversation as one column per model — names, routes,
the lens each was given, and each answer rendered as Markdown. A generic tool card would combine them into one scrolling
view. While it runs, the columns name the models being asked, so the routing is visible without opening settings.

The plugin claims that rendering only for the tools that actually answer as a panel; a role holding one model keeps the
standard row it already renders well. Answers are carried to the browser through the tool's `output.presentationMeta`,
the harness's own durable presentation seam, so they survive a reload and a replay of the session log rather than
existing only while the call is live.

### Or hire a role as a teammate

A role tool asks a question and gets an answer. `ccg_team` **hires** the same role instead: a colleague that stays alive
across turns, takes more work through `send_message`, and reports back on its own as it finishes.

```
ccg_team(role: "builder", description: "parser rewrite",
         owns: ["src/parse/"], prompt: "…")
→ builder teammate hired: 776d6301-…  Running on claude / claude-sonnet-5
```

Hire several and they work at once. Two rules decide whether that helps or corrupts the tree, and the plugin states both
in the prompt:

- **One writer per file.** Every concurrent teammate gets a disjoint `owns` set, written into its persona. Two agents
  editing one file lose each other's work with no error — and this binds the coordinator too: when integration finds a
  fault in a live teammate's file, it sends the fix back rather than making it quietly.
- **Settle the contracts first.** Teammates cannot see each other, so any interface two of them meet at has to be
  decided and written into both briefs, or each invents a reasonable version and neither fits.

Waiting is free: a report wakes the coordinator by itself, so ending the turn _is_ how you wait — no sleeping, no
polling, and no inventing filler work over files nobody has written yet. When one is visibly building the wrong thing,
`interrupt_agent` stops that turn and only that turn; the teammate stays alive for the correction. Verified: an
interrupted teammate's transcript shows `turn 1 aborted (parent)`, then turn 2 doing the corrected work.

Child tool isolation is off by default. Explicit `isolateChildren: true` filters CCG tools only on providers that support
`toolFilter`. Runtimes that move composition into Agent Presets reject unsupported isolation before startup; configure
child tools through the host's preset system. Native permissions and explicit user limits remain in force.

The `0.2.0-rc.2` runtime uses native `startContinuable`. The supported `0.2.1` and `0.2.2` runtimes use
`startActivation` with automatic completion delivery. `send_message`, `interrupt_agent` and `list_agents` remain native.
On activation-based runtimes, a child sends early progress to its direct parent with `send_message`, and its final
answer arrives automatically. CCG supplies the role persona, model selection and file ownership. Set `team: false` to
leave `ccg_team` unregistered.

### Hire within the existing authorization

`confirmHires` defaults to `false`. The coordinator can start appropriate teammates within the current task scope
without another staffing approval. Explicit `confirmHires: true` requests confirmation through the host's user-question
service before startup. A decline starts nobody; an unavailable or failed confirmation produces a visible pre-start
error. Missing user-only information or new authority pauses the dependent work while independent authorized work continues.

### Ownership is enforced, not requested

One writer per file is the claim the whole feature rests on, so it is not left to a paragraph in a persona. Every hire
is recorded in the harness's own durable storage domain, and a hire that would reach into a teammate's files is
**refused before the child starts**:

```
ccg: those files already belong to a teammate, and two writers on one file lose each
other's work with no error:
  builder (e9b3109d-abac) already owns memtest/src/parse.js
    — you asked for memtest/src, which overlaps their memtest/src/parse.js

Either give this teammate different files, or send the work to the owner with
send_message. To take the files back first, call ccg_roster with action "release".
```

The check is deliberately generous — `src/`, `src/*.js` and `./src/a.js` all collide with `src/a.js` — because a false
positive costs one reworded assignment and a false negative costs a silent overwrite.

`ccg_roster` reads that map back: who is on the team, what they run on, which files are theirs, and their live status —
and it tidies as it reads, retiring rows for teammates the harness no longer holds so an abandoned one stops claiming
files nothing can write again. It prunes only from the service's own enumeration, never a heuristic: a listing that
fails keeps every row, and a teammate hired moments ago is immune, because the service legitimately omits a child whose
descriptor is not appended yet. **It outlives the conversation.** After a compaction — the point at which the
transcript's copy is gone — it is the only thing that still knows who owns what. Files claimed by a _different_
conversation in the same workspace appear as a warning rather than a refusal: you cannot message someone else's
teammates, and a guard you have no way to lift would be a deadlock.

Concurrent hires reserve their paths before starting and retain the reservation until the ownership write completes.
If storage fails after startup, the result reports the error and child identity; the current runtime retains the claim
and exposes it through `ccg_roster`. Restore durable memory before restarting.

`release` returns paths only after the host reports the teammate and its descendants stopped. A resident Session can
still be listed as `running` while its actual Agent is `idle`; CCG reads the native Agent registry to distinguish them.
An interrupt acknowledgement alone does not establish that writes stopped. Assign ownership again before resuming work.

### Project memory

`ccg_remember` writes one thing down where the next session will find it — a decision and why it beat the alternatives,
a contract two parts must honor, a convention, a trap. It lands in `.ccg/memory.md` in the workspace: Markdown, so a
human reads it, reviews it in a diff, and deletes the line that stopped being true.

The file is then loaded into the coordinator's prompt automatically, capped, newest notes first when it overflows.
Verified cold: a note written in one session was answered correctly by a **new session in a restarted process, with zero
tool calls** — it came from the prompt, not from a file read.

Deliberately narrow. It is not a log of what happened — the transcript is that already, and a memory that fills up with
narration stops being worth loading.

## Compatibility tests

The test suite covers official dsh `0.2.0-rc.2` and `0.2.1-alpha.2` with React 18, plus `0.2.1-rc.2`, `0.2.2-rc.1`,
`0.2.2-rc.3` and `0.2.2-rc.5` with React 19. It checks profile revision conflicts, volatile configuration, subagent delivery and teardown,
ownership and official browser slot registration. Version-specific cases run on runtimes that provide the corresponding
API. The Node test runtime installs the matching official slot library separately; the harness browser assets already include it.

### Historical 0.1 validation

The following records describe the upstream project's earlier `0.1.0-rc.6` validation with a pi-ai gateway, rather than
current 0.2 test results. That validation read the session store to identify the model serving each turn:

```
parent session      model: glm-5.2            ← the orchestrator
ccg_review  child   model: deepseek-v4-pro    ← strong tier
ccg_build   child   model: deepseek-v4-flash  ← worker tier
```

Three models, one session, split by role. The child's transcript also carries its role persona, and `provider: spawn`
confirms it ran in-process — no CLI was launched. All seven tools register out of the box with no configuration.

The side-by-side rendering was checked the same way: a three-model `ccg_analyze` call rendered as three columns, then
rendered identically after the server was restarted and the page reloaded — which is what proves the answers are carried
by the durable presentation seam and not by anything live.

The team strip was checked over a whole hire: the count went from one teammate to two mid-turn with the new one marked
live, dropped back as it settled, and the file it was given (`add(a, b)`, nobody else's) was there afterward. Ten
seconds after everything settled the strip had made no further requests, which is the part a polling UI has to earn.

The hire confirmation was checked on both arms. Approving rendered as the harness's own plan-review card — role, model,
files, brief — and the teammate started, worked and settled. Declining started nobody: no child, no file, and no row in
the ownership map; the model received "Not hired" as a normal result and stopped rather than trying again.

Teams were checked the same way, on a job with three independent parsers behind one contract. The agent picked Team
unprompted, quoted the split, and waited for a yes; hired three builders with
`owns: [src/nginx.js] / [src/json.js] / [src/apache.js]` and the contract copied into every brief; all three reported
back and settled; the coordinator ran the assembled result end to end. Five of six sample lines parsed, the sixth
correctly rejected, and no parser threw on malformed input. A second run confirmed the follow-up direction: one
teammate, two assignments, the second delivered through `send_message` after the first report landed.

## Bundled skills

The package also publishes six skills through the official filesystem provider, under its own provider name so your
existing skill roots keep theirs:

| Skill             | Purpose                                              | Execution                                        |
| ----------------- | ---------------------------------------------------- | ------------------------------------------------ |
| `ccg-workflow`    | Phase, role and delegation guidance                  | Planning and coordination                        |
| `verify-change`   | Diff, related documentation and test-change checks   | Read-only Git analysis                           |
| `verify-quality`  | Project lint, types, AST thresholds and text metrics | `--language-checks` with available project tools |
| `verify-security` | Dangerous code patterns and redacted findings        | Read-only pattern scan                           |
| `verify-module`   | Module structure and required documentation          | Read-only structure scan                         |
| `gen-docs`        | Module README and DESIGN scaffolding                 | Writes requested documentation                   |

Scanner and shared-library files match the root CCG distribution. Quality Skill guidance requests language checks;
missing tools, configuration failures and uncovered inputs are reported as incomplete. Direct script calls without
`--language-checks` retain text-only behavior.

Add `--evidence <file>` to a language-check invocation to reuse machine results when the inputs, tools, arguments,
configuration, and coverage remain applicable. Declare external inputs and extra environment variables with repeatable
`--evidence-input` and `--evidence-env`. Failed results stay failed; changed or unavailable inputs require the affected
check to execute again. See the [quality-check evidence contract](skills/verify-quality/SKILL.md).

Language checks use ESLint, TypeScript, Ruff, clang-tidy, Go vet, and Cargo/Clippy when the target project provides
their required tools and metadata. Go and Rust run offline with temporary build output and use native file inventories
to verify coverage; excluded files remain incomplete. C/C++ security rules check credentials, dynamic shell commands,
and unbounded input. Change analysis checks related documentation in the selected Git mode, including documents outside
the requested source paths.

Go and Rust share a 120 s budget per tool/project/configuration group; other native checks retain 30 s. Reports include
phase timings and supported file types. Python parameter counts handle multiline signatures and nested defaults. TOML
permissions, SSH configuration and systemd unit semantics remain outside the scanners' coverage.

Committed change analysis accepts paired `--base <A> --target-ref <B>` arguments. Changes, module boundaries, linked
documents and Rust inline tests all use the selected commits, including paths absent from the current checkout.

Quality and security scans distinguish new and existing built-in findings against Git `HEAD` or `--base`. External
diagnostics without a measured baseline remain unclassified, and existing blocking issues still count. Run the checks
before `ccg_review` and pass their coverage and findings to the reviewer.

Set `skills: false` to publish none of them, or add your own roots with `skillDirs`.

## Install

The quick-start command copies the plugin to `$DSH_HOME/ccg/dsh-ccg`, adds a `link:` dependency and bundle entry to the
chosen profile, then asks `dsh plugin --profile web install` to link it. The default home is `~/.dsh`.

With no configuration every role registers and runs on your deployment's default model. Add tiers to select models by
role.

To try it before installing:

```sh
dsh --profile headless --patch ./cordis.dev.yml "your task"
```

(Edit the absolute path inside `cordis.dev.yml` first — the loader needs a real path to the source.)

## Configure from the UI

The plugin ships a browser half with three surfaces.

The matrix has a card in **Settings › Built-in plugins › CCG role matrix**: both tiers as editable fields, a badge on
each tier the user layer overrides, a row per role where you add as many models as you like from the routes the harness
can actually reach, and a switch for hiring. Edits are staged and written only on save — a settings write is a durable
document mutation, not something a control should perform as it settles. Adding a second model to a role also makes that
role's calls render as a panel from the next call on, without a reload.

The second is the panel view described above, registered into the conversation's `tool.call.toolview` slot under each
panel tool's own name.

All three borrow the harness's own component kit (`dsh-client-ui-primitives`) where the shell lends it — the same
buttons, state dots and Markdown renderer the rest of the app uses — and fall back to this plugin's own HTML where it
does not. Nothing here needs a build step either way.

The third is the **team strip** above the composer: who is hired, what each one exclusively owns, and who is still
working. It appears only when a team exists, so a solo session never sees it. Ownership is the plugin's one mechanical
guarantee, and until now the only way to see it was to spend a turn asking the model to read `ccg_roster` — something
the harness already knew. It reads its own `/api/ccg/team` route and polls only while a turn is running or a teammate is
still working; once everything settles it makes no requests at all. Reading it never mutates the roster: `ccg_roster`
prunes rows the harness no longer holds, because a model reading the roster is a considered act, but a background GET
that quietly unclaimed files would not be.

The card reads and writes through this plugin's own `/api/ccg/config` route rather than the client settings scope. That
is not a shortcut: `dsh-host-apiproxy` serves settings namespaces to the browser from a fixed allowlist, on the
principle that _"a future registration does not become remotely readable or writable by default"_, so a third-party
namespace is deliberately not on it. The Host still owns every write, through the same settings scope the profile patch
layers under, and writes from anywhere but this machine are refused.

## Configure by hand

In your profile's `cordis.patch.yml`:

```yaml
- id: ccg
  name: dsh-ccg
  config:
    strong:
      provider: my-gateway # a route under llm-pi-ai.providers
      model: a-reasoning-model
    worker:
      provider: my-gateway
      model: a-fast-model
```

`provider` names a route declared by `llm-pi-ai` in the same profile's `cordis.patch.yml`. Use a configured vendor API
or OpenAI-compatible gateway route.

The CCG card writes that profile patch through the official settings forms. Tier choices, role overrides and the hiring
switch use Loader-owned volatile references and apply live; other configuration changes can remount the plugin. A
revision conflict preserves the edits in the card and refreshes the configuration. Review those edits and save again.
Configuration belongs to the selected profile, replacing the old home-wide `settings.yaml` destination.

Per-role overrides sit under `roles`:

```yaml
roles:
  builder: { tier: strong } # move one role to the other tier
  reviewer: { provider: other-gw, model: specialist } # pin one role outright
  optimizer: { enabled: false } # drop a role
  analyzer: { toolName: deep_think } # rename its tool
```

| Key                 | Default            | Meaning                                                                                                                                                                                |
| ------------------- | ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `strong` / `worker` | unset              | The two model tiers. Unset → children use the deployment default model.                                                                                                                |
| `roles.<name>`      | —                  | Per-role `enabled`, `tier`, `provider`, `model`, `maxTokens`, `toolName`.                                                                                                              |
| `subagentProvider`  | `spawn`            | The native delegation provider; `spawn` creates an independent brief, while `context: inherit` uses `fork`.                                                                            |
| `maxDepth`          | `provider-managed` | No additional CCG depth cap; an explicit non-negative number remains enforced by the provider.                                                                                         |
| `backgroundMode`    | `one-shot`         | `one-shot` answers in the foreground by default — usually what an orchestrating turn wants.                                                                                            |
| `team`              | `true`             | Register `ccg_team`: hire a role as a live teammate. Needs a subagent provider that can keep children alive.                                                                           |
| `teamTool`          | `ccg_team`         | Rename the hiring tool.                                                                                                                                                                |
| `confirmHires`      | `false`            | Explicitly request user confirmation before each hire; unavailable confirmation fails before startup                                                                                   |
| `memory`            | `true`             | Record file ownership durably through the storage domain, refuse colliding hires, and register `ccg_roster`.                                                                           |
| `knowledge`         | `true`             | Register `ccg_remember` and load the workspace's `.ccg/memory.md` into the coordinator's prompt.                                                                                       |
| `knowledgeMaxBytes` | `8192`             | Byte cap on the loaded project memory; over it, the newest notes win.                                                                                                                  |
| `isolateChildren`   | `false`            | Opt in to filtering CCG tools on providers with `toolFilter`; unsupported isolation fails before startup. Configure child tools through native Agent Presets on preset-based runtimes. |
| `routingPrompt`     | `true`             | Publish the routing convention (which tool for what, on which model) to the system prompt.                                                                                             |
| `skills`            | `true`             | Publish the bundled skills — the workflow playbook and the quality gates.                                                                                                              |
| `skillDirs`         | `[]`               | Extra skill roots to publish: absolute paths to directories of `<name>/SKILL.md` bundles.                                                                                              |

A typo in a role name or tier is **refused at mount** with the valid names listed, rather than silently downgrading a
child to the default model.

## How it works

CCG uses the host's native delegation and lifecycle APIs. SDKs with per-child persona support use the official role
tool. Preset-based SDKs reuse CCG's existing single-member result path or resident teammate path, putting role guidance
in the first brief and preserving the parent's composition. Model routes, caller/parent delivery, cancellation and
exact-run cleanup remain attached to the native execution.

Explicit child isolation is applied only when the provider supports it. Unsupported isolation returns an error before
startup so the deployment can configure its native Agent Preset.

The conventions published to the system prompt are generated from the resolved matrix, so they can never advertise a
model a role is not actually pinned to. They are also **shown only to the agent talking to you**. A `systemPrompt`
registration is global. Filtering it by delegation depth keeps children from reading an unrelated triage convention or
being invited to hire another team.

## Requirements

- DeepSeek Harness `>=0.2.0-rc.2 <0.2.1-0 || >=0.2.1-alpha.2 <0.2.2-0 || >=0.2.2-rc.1 <0.2.3-0`; the compatibility
  matrix covers `0.2.0-rc.2`, `0.2.1-alpha.2`, `0.2.1-rc.2`, `0.2.2-rc.1`, `0.2.2-rc.3` and `0.2.2-rc.5`
- At least one configured provider route, with its credential stored through the harness (the web **Settings › Models**
  page writes it) — a route whose `apiKeyEnv` is unset fails at the first request, not at boot
- A native subagent provider; per-child persona overrides require its `persona` capability, while preset-based providers receive role guidance in the brief

## Development

From `dsh-ccg/`:

```sh
npm install --ignore-scripts
npm test
npm run lint
```

From the repository root, run `pnpm typecheck:dsh` to check the delegation, ownership and lifecycle modules and their imports.
The JavaScript configuration keeps strict checks enabled and permits unannotated dynamic parameters (`noImplicitAny: false`).

Set `DSH_CLIENT_TEST_RUNTIME` to an isolated dsh npm installation root to load that version's official browser bundles
and slot runtime. CI runs the suite once for each version listed under [Requirements](#requirements).

The role matrix resolves through one pure function (`resolveRoles`), so model selection is unit-tested without booting a
harness or calling a model provider.

## Part of CCG

This plugin lives in the [**CCG**](https://github.com/Pyrokine/ccg-workflow) repository under `dsh-ccg/`. The repository
installer brings the same role prompts to Claude Code, Codex, Antigravity, Grok, Kimi and OpenCode. `dsh-ccg` ships with
the root project, so issues, stars and pull requests all belong to CCG.

If this was useful, the star goes on [the repository](https://github.com/Pyrokine/ccg-workflow).

MIT.
