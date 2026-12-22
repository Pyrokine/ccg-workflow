import fs from 'fs-extra'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createInstallContext, workflowInstallConfig } from '../installer-context'
import { copyMdTemplates, installEngineFiles } from '../installer-files'
import { installHookScripts } from '../installer-hooks'
import {
  createProject,
  DEFAULT_SESSION_ID,
  DEFAULT_SESSION_KEY,
  expectSuccess,
  hookOutput,
  runScript,
  startTask,
} from './task-state-fixtures'

const templates = join(__dirname, '../../../templates')
const strategies = [
  'direct-fix',
  'quick-implement',
  'optimize-measure',
  'debug-investigate',
  'deep-research',
  'guided-develop',
  'full-collaborate',
  'refactor-safely',
  'review-audit',
]
let home: string
let installDir: string

function installed(path: string): Promise<string> {
  return fs.readFile(join(installDir, path), 'utf8')
}

beforeEach(async () => {
  home = await fs.mkdtemp(join(tmpdir(), 'ccg-workflow-policy-'))
  installDir = join(home, '.claude')
  const context = createInstallContext(installDir, true, workflowInstallConfig())
  await installEngineFiles(context)
  for (const [source, target] of [
    ['commands', 'commands/ccg'],
    ['commands/agents', 'agents/ccg'],
    ['commands-legacy', 'commands/ccg'],
    ['rules', 'rules'],
    ['skills', 'skills/ccg'],
    ['skills/domains/orchestration', 'skills/ccg/domains/orchestration'],
    ['skills/orchestration/multi-agent', 'skills/ccg/orchestration/multi-agent'],
    ['skills/tools/verify-quality', 'skills/ccg/tools/verify-quality'],
    ['skills/tools/verify-security', 'skills/ccg/tools/verify-security'],
    ['skills/tools/verify-change', 'skills/ccg/tools/verify-change'],
  ]) {
    await copyMdTemplates(context, join(templates, source), join(installDir, target), { inject: true })
  }
  expect(context.result.errors).toEqual([])
})

afterEach(async () => {
  await fs.remove(home)
})

describe('installed workflow policies', () => {
  it.each(['commands/ccg/go.md', 'commands/ccg/spec-research.md', 'codex/AGENTS.md'])(
    'starts a contract-enabled task from the documented %s request through the installed controller',
    async (path) => {
      const command = path.startsWith('codex/')
        ? await fs.readFile(join(templates, path), 'utf8')
        : await installed(path)
      const body = command.match(/task-state\.js start[\s\S]*?<<'CCG_TASK_JSON'\n([\s\S]*?)\n\s*CCG_TASK_JSON/)
      expect(body).not.toBeNull()
      const request = JSON.parse(body![1]) as { task: Record<string, unknown>; requirements: string }
      Object.assign(request.task, { id: 'documented-task', complexity: 'M', risk: 'low', domain: 'workflow' })
      const context = createInstallContext(installDir, true, workflowInstallConfig())
      expect(await installHookScripts(context)).toBe(true)
      const root = await createProject()
      const output = expectSuccess(
        runScript(
          join(installDir, 'hooks/ccg/task-state.js'),
          ['start', '--root', root, '--session-key', DEFAULT_SESSION_KEY],
          request,
          root
        )
      )
      expect(output.task).toMatchObject({ schemaVersion: 4, contractOrigin: request.task.contract })
      expect(request.task.contract).toMatchObject({ version: 1, acceptance: expect.any(Array) })
    }
  )

  it('keeps task identity and complete acceptance while execution methods change', async () => {
    const phase = await installed('.ccg/engine/phase-guide.md')
    const direct = await installed('.ccg/engine/strategies/direct-fix.md')
    const optimize = await installed('.ccg/engine/strategies/optimize-measure.md')
    expect(phase).toContain('同一用户目标下调整方法')
    expect(phase).not.toContain('完成或取消旧任务，再创建目标策略任务')
    expect(phase).toContain('snapshot.acceptance')
    expect(phase).toContain('inputBaseline')
    expect(phase).toContain('contractOrigin')
    expect(phase).toContain('contractChange')
    expect(phase).toContain('task-contract-v1')
    expect(phase).toContain('旧任务未启用时沿用原入口')
    expect(direct).toContain('运行相关测试')
    expect(direct).toContain('phase-guide.md § 9')
    expect(direct).toContain('缺失或失败的必需验收保持未完成')
    expect(optimize).toContain('原始验收对象')
    expect(optimize).toContain('相互独立且可验证的工作可以并行')
    expect(optimize).not.toMatch(/一次只优化一个瓶颈|效果不明显必须回退/)
  })

  it('preserves request scope through prompt enhancement and phase-only commands', async () => {
    for (const name of ['analyze', 'backend', 'debug', 'feat', 'frontend', 'optimize', 'plan', 'test', 'workflow']) {
      const command = await installed(`commands/ccg/${name}.md`)
      expect(command).toContain('保留原始目标、明确限制和验收条件')
      expect(command).not.toContain('用增强结果替代原始')
    }
    const research = (await installed('commands/ccg/spec-research.md')).replace(/\s+/g, ' ')
    expect(research).not.toContain('Research, plan, implement, review, and archive OpenSpec change')
    expect(research).toContain('research-only')
    expect(research).toContain('current authorized request')
    expect(research).toContain("return this phase's result to its owner")
    const feat = await installed('commands/ccg/feat.md')
    expect(feat).toContain('保存必要计划后进入步骤 3')
    expect(feat).not.toContain('否则读取最新的计划文件')
    const codex = await installed('commands/ccg/codex-exec.md')
    expect(codex).not.toContain('仅在存在已确认 Critical finding 时')
    expect(codex).not.toContain('Warning** → 建议修复，报告给用户决定')
    expect(codex).toContain('原执行者持续修复授权范围内已确认的问题')
  })

  it('keeps architect output caller-selected and communication within available tools', async () => {
    for (const model of ['codex', 'grok', 'kimi', 'opencode', 'claude']) {
      const prompt = await fs.readFile(join(templates, 'prompts', model, 'architect.md'), 'utf8')
      expect(prompt).toContain("caller's requested output format")
      expect(prompt).not.toContain('Unified Diff Patch ONLY')
      expect(prompt).not.toContain('horizontal scaling from day one')
    }
    const reviewer = await installed('agents/ccg/team-reviewer.md')
    expect(reviewer).not.toContain('通过 `TaskUpdate`')
    const policy = await installed('skills/ccg/domains/orchestration/multi-agent.md')
    expect(policy).toContain('args.ccgContext.prompt')
  })

  it('executes installed Hooks with full startup context and short repeated tool context', async () => {
    const context = createInstallContext(installDir, true, workflowInstallConfig())
    expect(await installHookScripts(context)).toBe(true)
    expect(context.result.errors).toEqual([])
    const root = await createProject()
    startTask(root, 'installed-context')
    const input = {
      cwd: root,
      session_id: DEFAULT_SESSION_ID,
      tool_name: 'Write',
      tool_input: { file_path: join(root, 'example.txt'), content: 'Example' },
    }
    const hook = join(installDir, 'hooks/ccg/subagent-context.js')
    const first = hookOutput(runScript(hook, [], input, root))
    const second = hookOutput(runScript(hook, [], input, root))
    expect(first.additionalContext).toContain('Complete installed-context')
    expect(second.additionalContext).toContain('<ccg-state>')
    expect(second.additionalContext).not.toContain('## Task contract')
    expect(Buffer.byteLength(second.additionalContext as string)).toBeLessThan(
      Buffer.byteLength(first.additionalContext as string)
    )
    const startup = hookOutput(
      runScript(
        join(installDir, 'hooks/ccg/session-start.js'),
        [],
        {
          cwd: root,
          session_id: DEFAULT_SESSION_ID,
          source: 'compact',
        },
        root,
        { CLAUDE_ENV_FILE: join(home, 'session.env') }
      )
    )
    expect(startup.additionalContext).toContain('Complete installed-context')
    expect(startup.additionalContext).not.toContain('CCG_HOOK_ERROR')
  })

  it('requires direct worktree lock checks before listing, removal and pruning', async () => {
    const command = await installed('commands/ccg/worktree.md')
    const locks = command.slice(command.indexOf('## 核对锁定状态'), command.indexOf('## list')).replace(/\s+/g, ' ')
    for (const required of [
      'git rev-parse --git-common-dir',
      'worktrees/<id>/gitdir',
      '`locked`',
      '空文件也表示锁定',
      '确认文件不存在时显示未锁定',
      '即使 porcelain 未报告锁定也保留该状态',
      '锁状态未验证',
      '用户明确授权后才执行',
      'git worktree unlock <path>',
    ]) {
      expect(locks).toContain(required)
    }
    for (const section of ['list', 'remove', 'prune']) {
      const body = command.split(`## ${section}\n`)[1]?.split('\n## ')[0]
      expect(body).toContain('按“核对锁定状态”')
    }
  })

  it('combines feature-stage triggers and keeps failure and coverage evidence', async () => {
    const rules = (await installed('rules/ccg-skills.md')).replace(/\s+/g, ' ')
    expect(rules).toContain('Code changes exceeding 30 lines in the feature stage')
    expect(rules).toContain('Authentication, authorization, encryption, input validation, or secrets management')
    expect(rules).toContain('Refactoring existing code')
    expect(rules).toContain('New module/package/directory with source code')
    expect(rules).toContain('candidate, inputs, toolchain, arguments, configuration, and coverage')
    expect(rules).toContain('rerun only affected checks')
    expect(rules).toContain('Run independent checks even if another check fails')
    expect(rules.replace(/\s+/g, ' ')).toContain('failed, unavailable, timed-out, unsupported, and incomplete results')
    expect(rules).toContain('targeted checks needed to reproduce a problem')
    expect(rules).toContain('Save the first result as JSON with `--json`')
    expect(rules).toContain('Read that report for summaries, counts, and field selection')
    const phase = await installed('.ccg/engine/phase-guide.md')
    expect(phase).toContain('首次使用 `--json` 保存机器报告及退出状态')
    expect(phase).toContain('最新响应对应的修订')
    expect(rules).not.toContain('skip if previous gate fails')

    for (const name of ['verify-quality', 'verify-security', 'verify-change']) {
      const skill = await installed(`skills/ccg/tools/${name}/SKILL.md`)
      expect(skill).toContain('完整功能阶段')
      expect(skill).toContain('候选、输入、工具链、参数、配置和覆盖')
      expect(skill).toContain('只复验受影响部分')
      expect(skill).toContain('独立检查继续完成')
      expect(skill).toContain('只读审查交付发现')
    }
  })

  it('removes fixed reviewer and confirmation loops from every applicable strategy', async () => {
    for (const name of strategies) {
      const strategy = await installed(`.ccg/engine/strategies/${name}.md`)
      expect(strategy).not.toMatch(/必须逐个调用 Skill|每轮默认创建|每轮新 reviewer/)
      expect(strategy).not.toMatch(/修复后再审一轮|需要再审一轮|Round N\+1|最多 3 轮/)
      expect(strategy).not.toMatch(/第一个动作必须是 TeamCreate|所有代码由 Team Builder 写/)
      expect(strategy).not.toContain('计划审批 + 执行模式选择')
    }
    const phase = await installed('.ccg/engine/phase-guide.md')
    expect(phase).toContain('Ralph Loop 按完整功能阶段组织一次集中验收')
    expect(phase).toContain('confirmed finding 连续修复')
    expect(phase).toContain('复审针对真实变化')
    expect(phase).toContain('只读审查直接报告发现')
  })

  it('retains explicit legacy team and dual-review features without fixed execution quotas', async () => {
    const team = await installed('commands/ccg/team.md')
    expect(team).toContain('TeamCreate')
    expect(team.match(/^## Phase \d:/gm)).toHaveLength(9)
    expect(team).toContain('GPT、Grok 双路审查')
    for (const name of ['team', 'team-exec', 'codex-exec', 'execute', 'workflow', 'feat']) {
      const command = await installed(`commands/ccg/${name}.md`)
      expect(command).not.toMatch(/最多 [23] 轮|FIX_ROUND|脏原型|model:\s*"(?:sonnet|opus|haiku)"/)
      expect(command).toContain('max')
    }
  })

  it('continues approved work and registers only unresolved user choices', async () => {
    const command = await installed('commands/ccg/go.md')
    const guided = await installed('.ccg/engine/strategies/guided-develop.md')
    expect(command).toContain('`S + medium` 的 feature 使用 `guided-develop`')
    expect(guided).toContain('S + medium')
    const quick = await installed('.ccg/engine/strategies/quick-implement.md')
    expect(quick).toContain('需求明确且低风险时直接进入实施')
    expect(quick).not.toContain('等待用户确认或调整')
    const debug = await installed('.ccg/engine/strategies/debug-investigate.md')
    expect(debug).toContain('修复属于已有授权且没有需要用户决定的事项')
    expect(debug).toContain('应用证据支持的修复')
    expect(debug).toContain('存在新增权限或用户独有信息缺口时')
    expect(debug).toContain('技术候选和内部批次由执行者判断')
    expect(debug).toContain('decisionRequest')
    expect(debug).toContain('user_approval_required')
    const phase = await installed('.ccg/engine/phase-guide.md')
    expect(phase).toContain('目标、动作、资源和限制仍被现有授权覆盖时')
    expect(phase).toContain('执行者自行安排的批次和次数保存在计划及进度中')
    expect(phase).toContain('完整 requirements 或其中真实已存回执的原文依据')
    expect(phase).toContain('decisionSync')
    expect(phase).toContain('用户明确指定的候选、冻结基准、总次数、设备范围、停止和重试条件继续有效')
    const codex = await fs.readFile(join(templates, 'codex/AGENTS.md'), 'utf8')
    expect(codex).toContain('from complete requirements or its saved user receipts')
    expect(codex).toContain('Keep executor-created batch counts in plans and progress')
    for (const name of ['guided-develop', 'full-collaborate']) {
      const strategy = (await installed(`.ccg/engine/strategies/${name}.md`)).replace(/\s+/g, ' ')
      expect(strategy).toContain('当前授权覆盖方案、范围和限制')
      expect(strategy).toContain('同范围候选变化继续复用授权')
      expect(strategy).toMatch(/默认由主会话(?:实施|执行)/)
      expect(strategy).toContain('decisionRequest')
      expect(strategy).toContain('user_approval_required')
      expect(strategy).toContain('HARD STOP')
    }
  })

  it('answers simple research without changing tasks or requiring fixed roles and files', async () => {
    const research = await installed('.ccg/engine/strategies/deep-research.md')
    const command = await installed('commands/ccg/go.md')
    expect(research).toContain('普通事实查询无需持久任务')
    expect(research).toContain('无需创建研究文件')
    expect(research).not.toContain('双模型探索必须并行')
    expect(command).toContain('普通即时问答保持当前任务、phase 和绑定')
    expect(command).toContain('用户明确插入临时工作且无并发写入冲突时，直接使用 `interrupt`')
    expect(command).toContain('用户要替换目标或存在并发写入风险时')
  })

  it('reads the resumed parent contract and uses fresh CAS after finish', async () => {
    const phase = await installed('.ccg/engine/phase-guide.md')
    const continuation = phase.slice(phase.indexOf('`finish` 或 `recover` 返回 `resumedTaskId`'))
    for (const required of [
      '重新 `resolve`',
      '`requirements.md`',
      '精确 spec',
      '`nextAction`',
      '`gate`',
      '父任务新返回的完整 CAS',
    ]) {
      expect(continuation).toContain(required)
    }
    expect(phase).toContain('UTF-8 原文和 XML 转义后的正文各自最多 8192 字节')
    expect(phase).toContain('`nextAction` 按 UTF-8 最多 1024 字节')
    expect(phase).toContain('写前拒绝并保留原文和 revision')
    expect(phase).toContain('用户新增或修正的有效约束同步到 requirements 或精确关联的规范')
  })

  it('deduplicates displayed contracts without weakening authority or delegation', async () => {
    const phase = await installed('.ccg/engine/phase-guide.md')
    expect(phase).toContain('每次调用都在 PreToolUse 重新读取并验证')
    expect(phase).toContain('已输出的合同正文和任务身份相同')
    expect(phase).toContain('同 revision 下的来源正文变化同样刷新')
    expect(phase).toContain('新 Agent 和 wrapper 取得完整角色上下文')
    expect(phase).toContain('args.ccgContext.prompt')
    expect(phase).toContain('inspect-documents')
    const guidePath = join(installDir, '.ccg/engine/phase-guide.md').replace(/\\/g, '/')
    const contextPath = join(installDir, 'commands/ccg/context.md').replace(/\\/g, '/')
    expect(phase).toContain(`${contextPath}#项目来源登记`)
    expect(await installed('commands/ccg/context.md')).toContain(`${guidePath}#10-完成与取消`)
    expect(await installed('commands/ccg/go.md')).toContain(`${guidePath}#10-完成与取消`)
    expect(phase).toContain('首次建立记录时输出全文，记录失效或读写失败时显示诊断并输出全文')
    expect(phase).toContain('Workflow 使用宿主实际 schema')
    expect(phase).toContain('args.ccgWork: {taskId, workId, runId}')
    expect(phase).toContain('只读能力经宿主确认前，沿用现有权限和 session 绑定检查')
    const codex = await fs.readFile(join(templates, 'codex/AGENTS.md'), 'utf8')
    expect(codex).toContain('Choose sequential work, a confirmed')
    expect(codex).not.toContain('still use separate worktrees')

    const index = (await installed('skills/ccg/SKILL.md')).replace(/\s+/g, ' ')
    expect(index).toContain('reasoning effort stays at max')
    expect(index).not.toMatch(/ordinary subagents remain leaves|total agents, maximum depth, budget/)
    expect(index).toContain('orchestration/multi-agent/SKILL.md')

    const routing = await installed('.ccg/engine/model-router.md')
    expect(routing).toContain('分析、规划、实施和常规审查默认由主会话完成')
    for (const path of [
      'skills/ccg/domains/orchestration/multi-agent.md',
      'skills/ccg/orchestration/multi-agent/SKILL.md',
    ]) {
      const policy = await installed(path)
      expect(policy).toContain('默认由主会话直接完成')
      expect(policy).toContain('所有模型档位保持 max')
      expect(policy).toContain('实际 schema')
      expect(policy).not.toMatch(/常规 subagent 为叶子|最大深度、token 或时间预算|当犹豫时，优先 TeamCreate/)
    }
  })
})
