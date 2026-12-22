import { describe, expect, it } from 'vitest'
import {
  createDefaultConfig,
  createDefaultRouting,
  normalizeRoutingForInstall,
  validateInteractionMode,
} from '../config'

describe('interaction configuration', () => {
  it.each([undefined, 'interactive', 'unattended'] as const)(
    'preserves the explicit global mode %s',
    (interactionMode) => {
      const config = createDefaultConfig({
        language: 'zh-CN',
        routing: createDefaultRouting(),
        installedWorkflows: ['go'],
        interactionMode,
      })
      expect(config.general.interactionMode).toBe(interactionMode)
      expect(Object.hasOwn(config.general, 'interactionMode')).toBe(interactionMode !== undefined)
    }
  )

  it.each([null, 'automatic', false])('rejects invalid global mode %s', (value) => {
    expect(() => validateInteractionMode(value)).toThrow('general.interactionMode')
  })
})

describe('createDefaultRouting', () => {
  it('returns Claude Code as frontend primary', () => {
    const routing = createDefaultRouting()
    expect(routing.frontend.primary).toBe('claude')
    expect(routing.frontend.models).toEqual(['claude'])
    expect(routing.frontend.strategy).toBe('fallback')
  })

  it('returns Claude Code as backend primary', () => {
    const routing = createDefaultRouting()
    expect(routing.backend.primary).toBe('claude')
    expect(routing.backend.models).toEqual(['claude'])
    expect(routing.backend.strategy).toBe('fallback')
  })

  it('returns GPT and Grok external review profiles', () => {
    const routing = createDefaultRouting()
    expect(routing.review.profiles).toEqual([
      { id: 'gpt', model: 'gpt-5.6-sol', effort: 'max' },
      { id: 'grok', model: 'grok-4.6', effort: 'max' },
    ])
    expect(routing.review.strategy).toBe('parallel')
  })

  it('does not inject proxy by default', () => {
    const routing = createDefaultRouting()
    expect(routing.proxy).toBeUndefined()
  })

  it('defaults to smart mode', () => {
    const routing = createDefaultRouting()
    expect(routing.mode).toBe('smart')
  })
})

describe('normalizeRoutingForInstall', () => {
  it('keeps antigravity frontend routing active', () => {
    const routing = normalizeRoutingForInstall({
      frontend: {
        models: ['antigravity', 'codex'],
        primary: 'antigravity',
        strategy: 'fallback',
      },
      backend: {
        models: ['codex'],
        primary: 'codex',
        strategy: 'fallback',
      },
      review: {
        models: ['codex', 'antigravity'],
        strategy: 'parallel',
      },
      proxy: {
        models: ['antigravity'],
        http: 'http://legacy.invalid:8891',
        https: 'http://legacy.invalid:8891',
      },
      mode: 'smart',
    })

    expect(routing.frontend).toEqual({
      models: ['antigravity', 'codex'],
      primary: 'antigravity',
      strategy: 'fallback',
    })
    expect(routing.backend).toEqual({
      models: ['codex'],
      primary: 'codex',
      strategy: 'fallback',
    })
    expect(routing.review.profiles).toEqual([
      { id: 'gpt', model: 'gpt-5.6-sol', effort: 'max' },
      { id: 'grok', model: 'grok-4.6', effort: 'max' },
    ])
    expect(routing.proxy).toEqual({
      models: ['antigravity'],
      http: 'http://legacy.invalid:8891',
      https: 'http://legacy.invalid:8891',
    })
  })

  it('preserves configured Codex and Antigravity routes', () => {
    const routing = normalizeRoutingForInstall({
      frontend: { models: ['antigravity', 'codex'], primary: 'antigravity', strategy: 'fallback' },
      backend: { models: ['codex'], primary: 'codex', strategy: 'fallback' },
    })

    expect(routing.frontend).toEqual({
      models: ['antigravity', 'codex'],
      primary: 'antigravity',
      strategy: 'fallback',
    })
    expect(routing.backend).toEqual({ models: ['codex'], primary: 'codex', strategy: 'fallback' })
  })

  it('migrates Gemini to Grok and preserves agy as an Antigravity alias', () => {
    const routing = normalizeRoutingForInstall({
      frontend: {
        models: ['gemini'],
        primary: 'gemini',
        strategy: 'fallback',
      },
      backend: {
        models: ['agy'],
        primary: 'agy',
        strategy: 'fallback',
      },
      review: {
        models: ['agy', 'gemini'],
        strategy: 'parallel',
      },
      mode: 'smart',
    })

    expect(routing.frontend.primary).toBe('grok')
    expect(routing.backend).toEqual({
      models: ['antigravity'],
      primary: 'antigravity',
      strategy: 'fallback',
    })
    expect(routing.review.profiles).toEqual([
      { id: 'gpt', model: 'gpt-5.6-sol', effort: 'max' },
      { id: 'grok', model: 'grok-4.6', effort: 'max' },
    ])
  })

  it('keeps explicitly configured agy proxy as antigravity proxy', () => {
    const routing = normalizeRoutingForInstall({
      proxy: {
        models: ['agy'],
        http: 'http://proxy.invalid:8891',
      },
    })

    expect(routing.proxy).toEqual({
      models: ['antigravity'],
      http: 'http://proxy.invalid:8891',
      https: 'http://proxy.invalid:8891',
    })
  })

  it('does not migrate legacy gemini proxy to antigravity', () => {
    const routing = normalizeRoutingForInstall({
      proxy: {
        models: ['gemini'],
        http: 'http://legacy.invalid:8891',
        https: 'http://legacy.invalid:8891',
      },
    })

    expect(routing.proxy).toBeUndefined()
  })

  it('ignores the retired Claude profile and fills missing external profiles', () => {
    const routing = normalizeRoutingForInstall({
      review: {
        profiles: [{ id: 'claude' }, { id: 'grok', model: 'grok-4.6', effort: 'high' }],
        strategy: 'parallel',
      },
    })

    expect(routing.review.profiles).toEqual([
      { id: 'gpt', model: 'gpt-5.6-sol', effort: 'max' },
      { id: 'grok', model: 'grok-4.6', effort: 'high' },
    ])
  })

  it('uses explicit review profile model and effort overrides', () => {
    const routing = normalizeRoutingForInstall({
      review: {
        profiles: [
          { id: 'gpt', model: 'gpt-5.6-sol', effort: 'max' },
          { id: 'grok', model: 'grok-4.6', effort: 'xhigh' },
        ],
      },
    })

    expect(routing.review.profiles).toEqual([
      { id: 'gpt', model: 'gpt-5.6-sol', effort: 'max' },
      { id: 'grok', model: 'grok-4.6', effort: 'xhigh' },
    ])
  })

  it('migrates the exact Grok 4.5 defaults and preserves the configured effort', () => {
    const routing = normalizeRoutingForInstall({
      review: {
        profiles: [
          { id: 'gpt', model: 'gpt-5.6-sol', effort: 'xhigh' },
          { id: 'grok', model: 'grok-4.5', effort: 'xhigh' },
        ],
      },
      grokModel: 'grok-4.5',
    })

    expect(routing.review.profiles).toEqual([
      { id: 'gpt', model: 'gpt-5.6-sol', effort: 'xhigh' },
      { id: 'grok', model: 'grok-4.6', effort: 'xhigh' },
    ])
    expect(routing.grokModel).toBe('grok-4.6')
  })

  it('preserves custom Grok model names', () => {
    const routing = normalizeRoutingForInstall({
      review: {
        profiles: [{ id: 'grok', model: 'grok-4.5-preview', effort: 'high' }],
      },
      grokModel: 'provider/grok-custom',
    })

    expect(routing.review.profiles).toContainEqual({
      id: 'grok',
      model: 'grok-4.5-preview',
      effort: 'high',
    })
    expect(routing.grokModel).toBe('provider/grok-custom')
  })

  it('keeps active additional backends and their model overrides', () => {
    const routing = normalizeRoutingForInstall({
      frontend: {
        models: ['grok', 'opencode'],
        primary: 'grok',
        strategy: 'fallback',
      },
      backend: {
        models: ['kimi'],
        primary: 'kimi',
        strategy: 'fallback',
      },
      review: {
        models: ['grok', 'kimi', 'opencode'],
        strategy: 'parallel',
      },
      grokModel: 'grok-4.6',
      kimiModel: 'kimi-code',
      opencodeModel: 'anthropic/claude-opus-5',
    })

    expect(routing.frontend.models).toEqual(['grok', 'opencode'])
    expect(routing.backend.models).toEqual(['kimi'])
    expect(routing.review.profiles).toEqual([
      { id: 'gpt', model: 'gpt-5.6-sol', effort: 'max' },
      { id: 'grok', model: 'grok-4.6', effort: 'max' },
    ])
    expect(routing.grokModel).toBe('grok-4.6')
    expect(routing.kimiModel).toBe('kimi-code')
    expect(routing.opencodeModel).toBe('anthropic/claude-opus-5')
  })
})

describe('createDefaultConfig', () => {
  const baseOptions = {
    language: 'zh-CN' as const,
    routing: createDefaultRouting(),
    installedWorkflows: ['workflow', 'plan'],
  }

  it('sets version from package.json', () => {
    const config = createDefaultConfig(baseOptions)
    // version should be a semver string
    expect(config.general.version).toMatch(/^\d+\.\d+\.\d+/)
  })

  it('sets language correctly', () => {
    const config = createDefaultConfig(baseOptions)
    expect(config.general.language).toBe('zh-CN')
  })

  it('sets createdAt as ISO string', () => {
    const config = createDefaultConfig(baseOptions)
    // Should parse without error
    expect(() => new Date(config.general.createdAt)).not.toThrow()
    expect(new Date(config.general.createdAt).toISOString()).toBe(config.general.createdAt)
  })

  it('stores installed workflows', () => {
    const config = createDefaultConfig(baseOptions)
    expect(config.workflows.installed).toEqual(['workflow', 'plan'])
  })

  it('defaults mcpProvider to fast-context', () => {
    const config = createDefaultConfig(baseOptions)
    expect(config.mcp.provider).toBe('fast-context')
  })

  it('respects custom mcpProvider', () => {
    const config = createDefaultConfig({ ...baseOptions, mcpProvider: 'contextweaver' })
    expect(config.mcp.provider).toBe('contextweaver')
  })

  it('defaults liteMode to true', () => {
    const config = createDefaultConfig(baseOptions)
    expect(config.performance?.liteMode).toBe(true)
  })

  it('respects liteMode = false', () => {
    const config = createDefaultConfig({ ...baseOptions, liteMode: false })
    expect(config.performance?.liteMode).toBe(false)
  })

  it('sets paths with home directory', () => {
    const config = createDefaultConfig(baseOptions)
    expect(config.paths.commands).toContain('.claude')
    expect(config.paths.prompts).toContain('.ccg')
    expect(config.paths.backup).toContain('.ccg')
  })

  it('preserves routing config exactly', () => {
    const routing = createDefaultRouting()
    const config = createDefaultConfig({ ...baseOptions, routing })
    expect(config.routing).toEqual(routing)
  })
})
