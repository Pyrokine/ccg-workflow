import { test } from 'node:test'
import assert from 'node:assert/strict'
import { assertChildInactive, collectSubagentResult, directChildActivity, startTeammate } from '../src/subagent.js'

const parent = { id: 'parent-1' }
const request = () => ({
  label: 'review',
  signal: new AbortController().signal,
  parent,
  prompt: [{ type: 'text', text: 'Review this' }],
  agentOptions: { provider: 'gw', model: 'm', maxTokens: 800 },
  toolFilter: { deny: ['ccg_team'] },
})
const completed = { stopReason: 'completed', output: [{ type: 'text', text: 'answer' }] }

test('rc caller delivery uses start and disposes after collection', async () => {
  const spec = request()
  let disposed = 0
  const subagents = {
    async start(provider, received) {
      assert.equal(provider, 'spawn')
      assert.equal(received, spec)
      return {
        result: Promise.resolve(completed),
        async dispose() {
          disposed++
        },
      }
    },
  }
  assert.equal(await collectSubagentResult(subagents, 'spawn', spec), completed)
  assert.equal(disposed, 1)
})

test('activation caller delivery keeps shared request identity for both SDKs and disposes', async () => {
  const spec = request()
  let disposed = 0
  const subagents = {
    async startActivation(received) {
      const { label, signal, ...body } = spec
      assert.deepEqual(received, { ...body, provider: 'spawn', label, signal, request: body, delivery: 'caller' })
      for (const key of Object.keys(body)) {
        assert.equal(received[key], spec[key])
        assert.equal(received.request[key], spec[key])
      }
      assert.ok(!('signal' in received.request))
      assert.ok(!('label' in received.request))
      return {
        childId: 'child',
        result: Promise.resolve(completed),
        async dispose() {
          disposed++
        },
      }
    },
  }
  assert.equal(await collectSubagentResult(subagents, 'spawn', spec), completed)
  assert.equal(disposed, 1)
})

test('result rejection still disposes; teardown failure keeps original error', async () => {
  const failure = new Error('provider failed')
  let disposed = 0
  const subagents = {
    async startActivation() {
      return {
        result: Promise.reject(failure),
        async dispose() {
          disposed++
          throw new Error('teardown failed')
        },
      }
    },
  }
  await assert.rejects(collectSubagentResult(subagents, 'spawn', request()), (error) => error === failure)
  assert.equal(disposed, 1)
})

test('teardown failure is reported when result collection succeeded', async () => {
  const subagents = {
    async startActivation() {
      return {
        result: Promise.resolve(completed),
        async dispose() {
          throw new Error('teardown failed')
        },
      }
    },
  }
  await assert.rejects(collectSubagentResult(subagents, 'spawn', request()), /teardown failed/)
})

test('cancellation after alpha publication disposes exactly once and rejects', async () => {
  const controller = new AbortController()
  const cancelled = new Error('cancelled by caller')
  let published
  const ready = new Promise((resolve) => {
    published = resolve
  })
  let resolveResult
  let disposed = 0
  const subagents = {
    async startActivation() {
      published()
      return {
        result: new Promise((resolve) => {
          resolveResult = resolve
        }),
        async dispose() {
          disposed++
          resolveResult({ stopReason: 'aborted', output: [] })
        },
      }
    },
  }
  const collecting = collectSubagentResult(subagents, 'spawn', { ...request(), signal: controller.signal })
  await ready
  controller.abort(cancelled)
  await assert.rejects(collecting, (error) => error === cancelled)
  assert.equal(disposed, 1)
})

test('an already cancelled request starts no child', async () => {
  const controller = new AbortController()
  controller.abort(new Error('stop before start'))
  await assert.rejects(
    collectSubagentResult(
      {
        startActivation() {
          assert.fail('started')
        },
      },
      'spawn',
      {
        ...request(),
        signal: controller.signal,
      }
    ),
    /stop before start/
  )
})

test('a resident activation shares request identity with parent delivery and is not disposed', async () => {
  const spec = { provider: 'spawn', label: 'builder', request: { parent, prompt: [] }, signal: request().signal }
  const receipt = { childId: 'stable-child', messageId: 'accepted' }
  const subagents = {
    async startActivation(received) {
      assert.deepEqual(received, { ...spec.request, ...spec, delivery: 'parent' })
      for (const key of Object.keys(spec.request)) {
        assert.equal(received[key], spec.request[key])
        assert.equal(received.request[key], spec.request[key])
      }
      return receipt
    },
  }
  assert.equal(await startTeammate(subagents, spec), receipt)
})

test('live discovery includes direct children and excludes descendant rows and diagnostics', async () => {
  const direct = { kind: 'child', id: 'direct', parentId: 'p', depth: 1, activity: 'running' }
  const signal = new AbortController().signal
  const subagents = {
    async listDescendants(parentId, received) {
      assert.equal(parentId, 'p')
      assert.equal(received, signal)
      return [
        direct,
        { kind: 'child', id: 'nested', depth: 2, activity: 'running' },
        { kind: 'unsupported', id: 'unknown', depth: 1 },
      ]
    },
  }
  assert.deepEqual(await directChildActivity(subagents, 'p', signal), [direct])
})

test('stopped-child verification reads all descendants and preserves caller cancellation', async () => {
  const controller = new AbortController()
  const calls = []
  const subagents = {
    async listChildren(id, signal) {
      assert.equal(signal, controller.signal)
      calls.push(id)
      if (id === 'parent') {
        return [{ kind: 'child', id: 'child', activity: 'inactive' }]
      }
      return id === 'child' ? [{ kind: 'child', id: 'nested', activity: 'idle' }] : []
    },
  }
  await assertChildInactive(subagents, 'parent', 'child', controller.signal)
  assert.deepEqual(calls, ['parent', 'child', 'nested'])
  controller.abort(new Error('stop checking'))
  await assert.rejects(assertChildInactive(subagents, 'parent', 'child', controller.signal), /stop checking/)
  assert.equal(calls.length, 3)
})

test('provider capabilities preserve legacy persona fields or carry guidance in the first prompt', async (t) => {
  for (const legacy of [true, false]) {
    await t.test(legacy ? 'legacy provider' : 'modern provider', async () => {
      const received = []
      let disposed = 0
      const subagents = {
        getProvider: () => ({
          capabilities: { agentOptions: true, depthLimit: true, ...(legacy ? { persona: true } : {}) },
        }),
        async startActivation(spec) {
          received.push(spec.request ?? spec)
          return {
            childId: 'child',
            result: Promise.resolve(completed),
            async dispose() {
              disposed += 1
            },
          }
        },
      }
      const { toolFilter: _toolFilter, ...spec } = request()
      const input = { ...spec, persona: 'Keep the assigned role and ownership boundaries.', maxDepth: 4 }
      await collectSubagentResult(subagents, 'spawn', input)
      await startTeammate(subagents, { provider: 'spawn', label: input.label, signal: input.signal, request: input })
      assert.equal(received.length, 2)
      assert.equal(disposed, 1)
      for (const body of received) {
        assert.equal(body.parent, input.parent)
        assert.equal(body.maxDepth, 4)
        assert.deepEqual(body.agentOptions, input.agentOptions)
        if (legacy) {
          assert.equal(body.persona, input.persona)
          assert.deepEqual(body.prompt, input.prompt)
        } else {
          assert.equal(Object.hasOwn(body, 'persona'), false)
          assert.match(body.prompt[0].text, /assigned role and ownership boundaries/)
          assert.equal(body.prompt.at(-1).text, 'Review this')
        }
      }
      assert.equal(input.prompt.length, 1)
      assert.equal(input.persona, 'Keep the assigned role and ownership boundaries.')
    })
  }
})

test('unsupported explicit tool filtering rejects both one-shot and resident starts', async () => {
  let starts = 0
  const subagents = {
    getProvider: () => ({ capabilities: { agentOptions: true, depthLimit: true } }),
    async startActivation() {
      starts += 1
    },
  }
  await assert.rejects(collectSubagentResult(subagents, 'spawn', request()), /toolFilter|isolat|preset/i)
  await assert.rejects(
    async () =>
      startTeammate(subagents, {
        provider: 'spawn',
        label: 'builder',
        signal: request().signal,
        request: request(),
      }),
    /toolFilter|isolat|preset/i
  )
  assert.equal(starts, 0)
})
