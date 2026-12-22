import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createVolatile, updateVolatile } from '@deepseek-ai/cosmokit'
import { Context } from '@deepseek-ai/cordis'
import NativeSubagents from '@deepseek-ai/dsh-subagent'
import * as NativeRoleTool from '@deepseek-ai/dsh-tool-subagent'
import { apply, Config, readConfig } from '../src/index.js'

const modernRoleTools = NativeRoleTool.Config?.dict?.persona === undefined

test('the real schema exposes all card fields as profile-editable references', () => {
  const config = Config({ strong: { provider: 'gw', model: 'reasoner' }, team: false })
  for (const key of ['strong', 'worker', 'roles', 'team']) {
    assert.equal(Config.dict[key].meta.volatile, true)
    assert.equal(typeof config[key].get, 'function')
  }
  const snapshot = readConfig(config)
  assert.equal(snapshot.team, false)
  assert.deepEqual(snapshot.strong, { provider: 'gw', model: 'reasoner' })
  assert.equal(snapshot.maxDepth, 'provider-managed')
  assert.equal(snapshot.confirmHires, false)
  assert.equal(snapshot.isolateChildren, false)
})

test('a Loader commit is read on the next operation without losing ordinary config', () => {
  const config = Config({ team: true, maxDepth: 4 })
  const before = readConfig(config)
  updateVolatile(config.team, createVolatile(false))
  updateVolatile(config.worker, createVolatile({ provider: 'gw', model: 'fast' }))
  const after = readConfig(config)
  assert.equal(before.team, true)
  assert.equal(after.team, false)
  assert.equal(after.maxDepth, 4)
  assert.deepEqual(after.worker, { provider: 'gw', model: 'fast' })
})

test('Loader validation rejects an invalid matrix before retiring the live tools', () => {
  const listeners = new Map()
  const fiber = {}
  const ctx = {
    fiber,
    on: (event, handler) => listeners.set(event, handler),
    plugin: () => ({ dispose: async () => {} }),
    effect: () => {},
    inject: () => {},
  }
  apply(ctx, Config({}))
  const validate = (raw) => listeners.get('internal/config').call(fiber, raw, () => raw)
  assert.throws(() => validate({ roles: { typo: {} } }), /unknown role/)
  assert.throws(
    () =>
      validate({
        roles: {
          reviewer: {
            context: 'inherit',
            models: [
              { provider: 'gw', model: 'a' },
              { provider: 'gw', model: 'b' },
            ],
          },
        },
      }),
    /panel/
  )
  assert.deepEqual(validate({ team: false }), { team: false })
})

/** Real apply/matrix registration with in-memory host services and no model calls. */
function mountedPlugin(config, services) {
  const delegations = []
  const tools = new Map()
  const prompts = new Map()
  const ctx = {
    fiber: {},
    on() {},
    inject() {},
    effect(setup) {
      return setup()
    },
    plugin(plugin, options) {
      if (plugin.name === 'ccg-matrix') {
        plugin.apply(ctx)
      } else if (options?.toolName) {
        if (modernRoleTools) {
          assert.equal(Object.hasOwn(options, 'persona'), false, 'native role-tool mount rejects persona')
          assert.equal(Object.hasOwn(options, 'toolFilter'), false, 'native role-tool mount rejects toolFilter')
        }
        delegations.push(options)
      }
      return { async dispose() {} }
    },
    get(name) {
      return name === 'systemPrompt'
        ? {
            context(section) {
              prompts.set(section.name, section)
              return () => {}
            },
          }
        : services[name]
    },
    tools: {
      register(definition) {
        tools.set(definition.name, definition)
        return () => {}
      },
    },
  }
  apply(ctx, config)
  return { delegations, tools, prompts }
}

const ROUTES = {
  strong: { provider: 'gw', model: 'strong' },
  worker: { provider: 'gw', model: 'worker' },
  roles: {
    analyzer: {
      models: [
        { provider: 'gw', model: 'first' },
        { provider: 'gw', model: 'second' },
      ],
    },
  },
}

function childRequest(spec) {
  return spec.request ?? spec
}

function delegationServices(legacyCapabilities = false) {
  const starts = []
  const questions = []
  const disposed = []
  return {
    starts,
    questions,
    disposed,
    subagents: {
      getProvider(name) {
        return {
          name,
          inheritsParentContext: name === 'fork',
          capabilities: {
            agentOptions: true,
            agentPreset: true,
            outputSchema: true,
            depthLimit: true,
            ...(legacyCapabilities ? { persona: true, toolFilter: true } : {}),
          },
        }
      },
      async startActivation(spec) {
        if (!legacyCapabilities) {
          assert.equal(Object.hasOwn(childRequest(spec), 'persona'), false, 'native SDK removed persona')
          assert.equal(Object.hasOwn(childRequest(spec), 'toolFilter'), false, 'native SDK removed toolFilter')
        }
        starts.push(spec)
        const childId = `child-${starts.length}`
        return {
          childId,
          result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'Done' }] }),
          async dispose() {
            disposed.push(childId)
          },
        }
      },
    },
    userQuestions: {
      async ask(request) {
        questions.push(request)
        return { answers: [{ id: 'ccg-hire', selected: ['Not now'] }] }
      },
    },
  }
}

const invocation = { agent: { id: 'parent-1' }, signal: new AbortController().signal }
const brief = { description: 'parser', prompt: 'Inspect the parser' }

test('raw and schema-backed apply use provider-managed depth and unrestricted child tools by default', async () => {
  for (const config of [ROUTES, Config(ROUTES)]) {
    const services = delegationServices()
    const { delegations, tools, prompts } = mountedPlugin(config, services)
    assert.equal(delegations.length > 0, !modernRoleTools)
    for (const options of delegations) {
      assert.equal(options.maxDepth, 'provider-managed')
      assert.equal(options.toolFilter, undefined)
    }
    for (const name of ['ccg_analyze', 'ccg_crosscheck']) {
      const result = await tools.get(name).execute(brief, invocation)
      assert.equal(result.answered, 2)
    }
    if (modernRoleTools) {
      const result = await tools.get('ccg_build').execute(brief, invocation)
      assert.equal(result.answered, 1)
      assert.match(childRequest(services.starts.at(-1)).prompt[0].text, /CCG's implementation engineer/)
    }
    const hired = await tools.get('ccg_team').execute({ ...brief, role: 'builder' }, invocation)
    assert.equal(hired.hired, true)
    assert.equal(services.questions.length, 0)
    assert.equal(services.starts.length, modernRoleTools ? 6 : 5)
    assert.equal(services.disposed.length, modernRoleTools ? 5 : 4)
    for (const start of services.starts) {
      assert.equal(childRequest(start).maxDepth, undefined)
      assert.equal(childRequest(start).toolFilter, undefined)
      assert.equal(childRequest(start).parent, invocation.agent)
      assert.equal(start.signal, invocation.signal)
    }
    const assembled = [...prompts.values()].map((entry) => entry.text({})).join('\n')
    assert.match(assembled, /main session by default/)
    assert.match(assembled, /Continue authorized work without routine approval prompts/)
    assert.doesNotMatch(assembled, /wait for a yes|Each hire asks the user to approve it/)
    const child = { options: { subagentDepth: 1 }, session: { header: { delegationDepth: 1 } } }
    for (const entry of prompts.values()) {
      assert.equal(entry.text({ agent: child }), '')
    }
  }
})

test('explicit depth, supported isolation and confirmation reach every mounted delegation path', async () => {
  const services = delegationServices(true)
  const { delegations, tools } = mountedPlugin(
    Config({ ...ROUTES, maxDepth: 0, isolateChildren: true, confirmHires: true }),
    services
  )
  for (const options of delegations) {
    assert.equal(options.maxDepth, 0)
    assert.ok(options.toolFilter.deny.includes('ccg_team'))
    assert.ok(options.toolFilter.deny.includes('ccg_roster'))
  }
  for (const name of ['ccg_analyze', 'ccg_crosscheck', ...(modernRoleTools ? ['ccg_build'] : [])]) {
    const result = await tools.get(name).execute(brief, invocation)
    assert.equal(result.answered, name === 'ccg_build' ? 1 : 2)
  }
  const answered = modernRoleTools ? 5 : 4
  const declined = await tools.get('ccg_team').execute({ ...brief, role: 'builder' }, invocation)
  assert.equal(declined.hired, false)
  assert.equal(services.questions.length, 1)
  assert.equal(services.starts.length, answered)
  services.userQuestions.ask = async () => ({ answers: [{ id: 'ccg-hire', selected: ['Hire'] }] })
  const hired = await tools.get('ccg_team').execute({ ...brief, role: 'builder' }, invocation)
  assert.equal(hired.hired, true)
  assert.equal(services.starts.length, answered + 1)
  for (const start of services.starts) {
    assert.equal(childRequest(start).maxDepth, 0)
    assert.ok(childRequest(start).toolFilter.deny.includes('ccg_team'))
    assert.ok(childRequest(start).toolFilter.deny.includes('ccg_roster'))
  }
})

test('removed native isolation capability produces visible failures before starting any child', async () => {
  const services = delegationServices()
  const { tools } = mountedPlugin(Config({ ...ROUTES, isolateChildren: true }), services)
  for (const name of ['ccg_analyze', 'ccg_crosscheck', ...(modernRoleTools ? ['ccg_build'] : [])]) {
    const result = await tools.get(name).execute(brief, invocation)
    assert.equal(result.answered, 0)
    for (const answer of result.answers) {
      assert.equal(answer.ok, false)
      assert.match(answer.error, /toolFilter|isolat|preset/i)
    }
  }
  await assert.rejects(
    tools.get('ccg_team').execute({ ...brief, role: 'builder' }, invocation),
    /toolFilter|isolat|preset/i
  )
  assert.equal(services.starts.length, 0)
})

test(
  'modern one-shot roles keep fork context, route, parent preset and caller lifecycle',
  {
    skip: !modernRoleTools,
  },
  async () => {
    const services = delegationServices()
    const config = Config({ ...ROUTES, roles: { ...ROUTES.roles, builder: { context: 'inherit' } } })
    const { tools, delegations } = mountedPlugin(config, services)
    assert.equal(delegations.length, 0)
    const agent = { id: 'parent-1', session: { header: { agentPreset: 'existing-parent-preset' } } }
    const result = await tools.get('ccg_build').execute(
      { ...brief, context: 'Keep the public parser API.' },
      {
        agent,
        signal: invocation.signal,
      }
    )
    assert.equal(result.answered, 1)
    const [start] = services.starts
    assert.equal(start.provider, 'fork')
    assert.equal(start.delivery, 'caller')
    assert.equal(childRequest(start).parent, agent)
    assert.equal(childRequest(start).agentPreset, undefined)
    assert.deepEqual(childRequest(start).agentOptions, { provider: 'gw', model: 'worker' })
    assert.match(childRequest(start).prompt[0].text, /CCG's implementation engineer/)
    assert.match(childRequest(start).prompt[0].text, /Keep the public parser API/)
    assert.equal(childRequest(start).persona, undefined)
    assert.equal(childRequest(start).toolFilter, undefined)
    assert.deepEqual(services.disposed, ['child-1'])
  }
)

test(
  'modern continuable role tools keep a fixed role and include ownership rules in the actual brief',
  {
    skip: !modernRoleTools,
  },
  async () => {
    const services = delegationServices()
    const config = Config({
      ...ROUTES,
      roles: { ...ROUTES.roles, builder: { context: 'inherit', backgroundMode: 'continuable' } },
    })
    const { tools } = mountedPlugin(config, services)
    const builder = tools.get('ccg_build')
    assert.equal(builder.parameters.properties.role, undefined)
    assert.ok(!builder.parameters.required.includes('role'))
    const result = await builder.execute({ ...brief, owns: ['src/parser.js'] }, invocation)
    assert.equal(result.hired, true)
    assert.equal(result.role, 'builder')
    const [start] = services.starts
    assert.equal(start.provider, 'fork')
    assert.equal(start.delivery, 'parent')
    assert.deepEqual(childRequest(start).agentOptions, { provider: 'gw', model: 'worker' })
    assert.equal(childRequest(start).agentPreset, undefined)
    assert.equal(childRequest(start).persona, undefined)
    assert.equal(childRequest(start).toolFilter, undefined)
    const text = childRequest(start)
      .prompt.map((block) => block.text)
      .join('\n')
    assert.match(text, /CCG's implementation engineer/)
    assert.match(text, /You own these paths/)
    assert.match(text, /src\/parser\.js/)
    assert.match(text, /Inspect the parser/)
    assert.equal(services.disposed.length, 0)
  }
)

test(
  'resident role ownership keeps its release tool when team hiring is disabled',
  {
    skip: !modernRoleTools,
  },
  async (t) => {
    for (const scenario of [
      { name: 'all resident roles', config: { backgroundMode: 'continuable' }, roster: true },
      { name: 'one resident role', config: { roles: { builder: { backgroundMode: 'continuable' } } }, roster: true },
      { name: 'memory disabled', config: { backgroundMode: 'continuable', memory: false }, roster: false },
      { name: 'only one-shot roles', config: {}, roster: false },
    ]) {
      await t.test(scenario.name, async () => {
        const services = delegationServices(true)
        const { tools } = mountedPlugin(
          Config({ ...ROUTES, team: false, isolateChildren: true, ...scenario.config }),
          services
        )
        assert.equal(tools.has('ccg_team'), false)
        assert.equal(tools.has('ccg_roster'), scenario.roster)
        await tools.get('ccg_build').execute(brief, invocation)
        const filter = childRequest(services.starts[0]).toolFilter
        assert.equal(filter.deny.includes('ccg_roster'), scenario.roster)
        assert.equal(filter.deny.includes('ccg_team'), false)
      })
    }
  }
)

test(
  'the installed native service consumes CCG role and panel requests and enforces capability rejection',
  {
    skip: !modernRoleTools,
  },
  async (t) => {
    const ctx = new Context()
    const agent = {
      id: 'native-parent',
      options: {},
      status: 'idle',
      ctx,
      session: { header: { id: 'native-parent', agentPreset: 'existing-parent-preset' } },
    }
    ctx.provide('workingDirectory', { ensure: async () => '/virtual-native-test' })
    ctx.provide('sessionProjections', { register: async () => ({ stateOf: () => ({ identity: null }) }) })
    ctx.provide('agents', { get: (id) => (id === agent.id ? agent : undefined) })
    const native = ctx.plugin(NativeSubagents, {})
    t.after(async () => {
      await native.dispose()
    })
    await native.await()
    const subagents = ctx.get('subagents')
    const received = []
    const disposed = []
    subagents.registerProvider({
      name: 'offline-test',
      inheritsParentContext: false,
      capabilities: { agentOptions: true, agentPreset: false, outputSchema: false, depthLimit: true },
      async start(request) {
        received.push(request)
        const id = `native-child-${received.length}`
        return {
          id,
          result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'Verified offline' }] }),
          async dispose() {
            disposed.push(id)
          },
        }
      },
    })
    const config = Config({ ...ROUTES, subagentProvider: 'offline-test', maxDepth: 4 })
    const { tools } = mountedPlugin(config, { subagents })
    const exec = { agent, signal: new AbortController().signal }
    assert.equal((await tools.get('ccg_build').execute(brief, exec)).answered, 1)
    assert.equal((await tools.get('ccg_analyze').execute(brief, exec)).answered, 2)
    assert.equal(received.length, 3)
    assert.equal(disposed.length, 3)
    assert.deepEqual(received[0].agentOptions, { provider: 'gw', model: 'worker' })
    assert.match(received[0].prompt.map((block) => block.text).join('\n'), /CCG's implementation engineer/)
    for (const request of received) {
      assert.equal(request.parent, agent)
      assert.equal(request.cwd, '/virtual-native-test')
      assert.equal(request.maxDepth, 4)
      assert.equal(request.persona, undefined)
      assert.equal(request.toolFilter, undefined)
      assert.equal(request.agentPreset, undefined)
      assert.match(request.prompt.map((block) => block.text).join('\n'), /Inspect the parser/)
    }
    const unconfigured = mountedPlugin(Config({ subagentProvider: 'offline-test' }), { subagents })
    assert.equal((await unconfigured.tools.get('ccg_build').execute(brief, exec)).answered, 1)
    assert.equal(received.at(-1).agentOptions, undefined)
    assert.equal(received.length, 4)
    assert.equal(disposed.length, 4)
    const rejected = mountedPlugin(Config({ ...ROUTES, subagentProvider: 'offline-test', isolateChildren: true }), {
      subagents,
    })
    const failure = await rejected.tools.get('ccg_build').execute(brief, exec)
    assert.equal(failure.answered, 0)
    assert.match(failure.answers[0].error, /toolFilter|isolat|preset/i)
    assert.equal(received.length, 4)
    for (const capability of ['depthLimit', 'agentOptions']) {
      const provider = `without-${capability}`
      subagents.registerProvider({
        name: provider,
        inheritsParentContext: false,
        capabilities: {
          agentOptions: true,
          agentPreset: false,
          outputSchema: false,
          depthLimit: true,
          [capability]: false,
        },
        async start() {
          assert.fail('unsupported capability reached the provider')
        },
      })
      const unsupported = mountedPlugin(Config({ ...ROUTES, subagentProvider: provider, maxDepth: 4 }), { subagents })
      const result = await unsupported.tools.get('ccg_build').execute(brief, exec)
      assert.equal(result.answered, 0)
      assert.match(result.answers[0].error, new RegExp(capability))
    }
  }
)
