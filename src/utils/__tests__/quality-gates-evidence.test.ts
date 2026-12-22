import { spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, lstatSync, readdirSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { fakeEslint, fakeExecutable } from './language-checks-fixtures'
import { deny, distributions, fixture, packageRoot, type Report, run, write } from './quality-gates-fixtures'

interface EvidenceCheck {
  tool: string
  status: string
  files: string[]
  evidence?: {
    kind: string
    status: string
    current: boolean
    reason?: string
    recorded_at: string
    changes?: Array<{ kind: string; path?: string; name?: string; change: string }>
  }
  executions?: Array<{
    command: string
    args: string[]
    cwd: string
    exit_code: number | null
    outcome: string
    report_sha256?: string
  }>
}

type EvidenceReport = Omit<Report, 'checks'> & { checks: EvidenceCheck[]; evidence_store?: { status: string } }

function lintFixture(body = '') {
  const root = fixture()
  const counter = write(root, '.ccg/invocations.txt', '')
  fakeEslint(root, `fs.appendFileSync(${JSON.stringify(counter)}, 'x'); ${body}`)
  const source = write(root, 'source.js', 'export const value = 1;\n')
  return { root, source, counter }
}

function check(distribution: string, root: string, args: string[], preload?: string) {
  const result = run(distribution, 'quality', [...args, '--language-checks'], root, preload)
  return { ...result, output: result.output as EvidenceReport }
}

function entries(file: string) {
  return Object.values(JSON.parse(readFileSync(file, 'utf8')).entries) as Array<{
    kind: string
    reusable: boolean
    current: boolean
    result: { checks: EvidenceCheck[] }
  }>
}

describe.each(distributions)('%s check evidence', (distribution) => {
  it('reuses direct language-library evidence through the gate and ignores ordinary progress', () => {
    const { root, source, counter } = lintFixture()
    const evidence = join(root, 'evidence.json')
    const direct = write(
      root,
      'direct.cjs',
      `
const { runLanguageChecks } = require(${JSON.stringify(join(packageRoot, distribution, 'lib/language-checks.js'))});
console.log(JSON.stringify(runLanguageChecks([${JSON.stringify(source)}],
  { maxComplexity: 10, maxFunctionLength: 50, maxParameters: 5 }, undefined, undefined, undefined,
  { evidenceFile: ${JSON.stringify(evidence)} })));
`
    )
    const result = spawnSync(process.execPath, [direct], { cwd: root, encoding: 'utf8' })
    expect(result.status, result.stderr).toBe(0)
    const original = JSON.parse(result.stdout).checks[0] as EvidenceCheck
    expect(original.evidence).toMatchObject({ kind: 'machine', status: 'executed', current: true })
    expect(original.executions).toEqual([
      expect.objectContaining({
        command: process.execPath,
        args: [join(packageRoot, distribution, 'lib/language-checks.js'), '--language-check-worker'],
        cwd: root,
        exit_code: 0,
        outcome: 'exited',
        report_sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
      }),
    ])
    write(root, '.ccg/tasks/current/progress.md', 'Next: continue implementation\n')
    for (const flags of [[], ['--skip-line-length']]) {
      const cached = check(distribution, root, [source, '--evidence', evidence, ...flags])
      expect(cached.status, cached.stdout).toBe(0)
      expect(cached.output.checks[0].evidence).toMatchObject({
        kind: 'machine',
        status: 'reused',
        current: true,
        recorded_at: original.evidence?.recorded_at,
      })
      expect(cached.output.checks[0].executions).toEqual(original.executions)
      expect(cached.stdout).not.toContain('"manifest"')
    }
    expect(Object.values(JSON.parse(readFileSync(evidence, 'utf8')).entries)).toContainEqual(
      expect.objectContaining({ input: expect.objectContaining({ manifest: expect.any(Object) }) })
    )
    expect(readFileSync(counter, 'utf8')).toBe('x')
  })

  it.each(['.cache', '.vite', '.vite-temp', '.vitest-cache'])(
    'ignores generated node_modules/%s outputs unless explicitly declared as inputs',
    (directory) => {
      const root = fixture()
      const counter = write(root, '.ccg/invocations.txt', '')
      const cached = write(root, `node_modules/${directory}/results.json`, '{}\n')
      fakeEslint(
        root,
        `fs.appendFileSync(${JSON.stringify(counter)}, 'x'); fs.appendFileSync(${JSON.stringify(cached)}, ' ');`
      )
      const source = write(root, 'source.js', 'export const value = 1;\n')
      const args = [source, '--evidence', join(root, '.ccg/checks.json')]
      const initial = check(distribution, root, args)
      expect(initial.status, initial.stdout).toBe(0)
      expect(initial.output.checks[0].evidence).toMatchObject({ status: 'executed', current: true })
      appendFileSync(cached, ' ')
      const reused = check(distribution, root, args)
      expect(reused.status, reused.stdout).toBe(0)
      expect(reused.output.checks[0].evidence).toMatchObject({ status: 'reused', current: true })
      expect(readFileSync(counter, 'utf8')).toBe('x')
      const explicit = check(distribution, root, [...args, '--evidence-input', join(root, 'node_modules', directory)])
      expect(explicit.status, explicit.stdout).toBe(2)
      expect(explicit.output.checks[0].evidence).toMatchObject({
        status: 'invalidated',
        current: false,
        changes: expect.arrayContaining([
          expect.objectContaining({ kind: 'content', path: cached, change: 'modified' }),
        ]),
      })
    }
  )

  it('invalidates only the affected project for source, config, generated data and tool changes', () => {
    const left = lintFixture('require("fixture-options");')
    const right = lintFixture()
    const dependency = fixture()
    const entry = write(dependency, 'index.js', 'module.exports = true;\n')
    symlinkSync(dependency, join(left.root, 'node_modules/fixture-options'), 'junction')
    const evidence = join(fixture(), 'checks.json')
    const args = [left.source, right.source, '--evidence', evidence]
    write(left.root, 'generated/options.json', '{}\n')
    const initial = check(distribution, left.root, args)
    expect(initial.status, initial.stdout).toBe(0)
    const mutations = [
      { path: left.source, mutate: () => appendFileSync(left.source, '\nexport const next = 2;\n') },
      {
        path: join(left.root, 'eslint.config.cjs'),
        mutate: () => appendFileSync(join(left.root, 'eslint.config.cjs'), '\n// Configuration revision\n'),
      },
      {
        path: join(left.root, 'generated/options.json'),
        mutate: () => write(left.root, 'generated/options.json', '{"enabled":true}\n'),
      },
      {
        path: join(left.root, 'node_modules/eslint/index.cjs'),
        mutate: () => appendFileSync(join(left.root, 'node_modules/eslint/index.cjs'), '\n// Tool revision\n'),
      },
      { path: entry, mutate: () => appendFileSync(entry, '\n// Linked dependency revision\n') },
    ]
    for (const { path, mutate } of mutations) {
      mutate()
      const result = check(distribution, left.root, args)
      expect(result.status, result.stdout).toBe(0)
      expect(result.output.checks.map((entry) => entry.evidence?.status)).toEqual(['executed', 'reused'])
      expect(result.output.checks[0].evidence).toMatchObject({
        reason: expect.stringContaining(path),
        changes: expect.arrayContaining([expect.objectContaining({ path, change: 'modified' })]),
      })
    }
    expect(readFileSync(left.counter, 'utf8')).toBe('xxxxxx')
    expect(readFileSync(right.counter, 'utf8')).toBe('x')
  })

  it('names added and removed inputs when a fresh check replaces prior evidence', () => {
    const { root, source } = lintFixture()
    const evidence = join(root, '.ccg/checks.json')
    const args = [source, '--evidence', evidence]
    expect(check(distribution, root, args).status).toBe(0)
    const generated = write(root, 'generated.json', '{}\n')
    const added = check(distribution, root, args)
    expect(added.output.checks[0].evidence?.changes).toContainEqual({
      kind: 'content',
      path: generated,
      change: 'added',
    })
    rmSync(generated)
    const removed = check(distribution, root, args)
    expect(removed.output.checks[0].evidence?.changes).toContainEqual({
      kind: 'content',
      path: generated,
      change: 'removed',
    })
    expect(removed.status).toBe(0)
  })

  it('rechecks an earlier subcheck when a later subcheck changes its configuration', () => {
    const left = lintFixture()
    const marker = write(left.root, '.ccg/changed.txt', '')
    const configuration = join(left.root, 'eslint.config.cjs')
    const right = lintFixture(`if (!fs.readFileSync(${JSON.stringify(marker)}, 'utf8')) {
      fs.writeFileSync(${JSON.stringify(marker)}, 'done');
      fs.appendFileSync(${JSON.stringify(configuration)}, '\\n// changed by a later check\\n');
    }`)
    const evidence = join(fixture(), 'checks.json')
    const args = [left.source, right.source, '--evidence', evidence]
    const changed = check(distribution, left.root, args)
    expect(changed.status, changed.stdout).toBe(2)
    expect(changed.output.checks.map((entry) => entry.evidence?.status)).toEqual(['invalidated', 'executed'])
    expect(changed.output.checks.map((entry) => entry.status)).toEqual(['passed', 'passed'])
    expect(changed.output.checks[0].evidence).toMatchObject({
      reason: expect.stringContaining(configuration),
      changes: [{ kind: 'content', path: configuration, change: 'modified' }],
    })
    expect(entries(evidence).map((entry) => entry.reusable)).toEqual([false, true])
    expect(check(distribution, left.root, args).status).toBe(0)
  })

  it('invalidates evidence when a symlink directory target changes without changing the link', () => {
    const base = fixture()
    const root = join(base, 'a-project')
    const external = join(base, 'z-data')
    const counter = write(root, '.ccg/invocations.txt', '')
    fakeEslint(root, `fs.appendFileSync(${JSON.stringify(counter)}, 'x');`)
    const source = write(root, 'source.js')
    write(external, 'options.json', '{}\n')
    symlinkSync(external, join(root, 'linked-options'), 'junction')
    const args = [source, '--evidence', join(root, '.ccg/checks.json'), '--evidence-input', external]
    expect(check(distribution, root, args).status).toBe(0)
    expect(check(distribution, root, args).output.checks[0].evidence?.status).toBe('reused')
    write(external, 'options.json', '{"enabled":true}\n')
    const changed = check(distribution, root, args)
    expect(changed.status, changed.stdout).toBe(0)
    expect(changed.output.checks[0].evidence?.status).toBe('executed')
    expect(readFileSync(counter, 'utf8')).toBe('xx')
  })

  it('keeps undeclared external linked directories outside content reads', () => {
    const { root, source } = lintFixture()
    const external = fixture()
    const data = write(external, 'data.json', 'SYNTHETIC_UNDECLARED_DATA\n')
    symlinkSync(external, join(root, 'linked-data'), 'junction')
    const result = check(
      distribution,
      root,
      [source, '--evidence', join(root, '.ccg/checks.json')],
      deny(root, 'readFileSync', data)
    )
    expect(result.status, result.stdout).toBe(0)
    expect(result.output).toMatchObject({ complete: true, passed: true })
    expect(result.output.checks[0].evidence).toMatchObject({
      status: 'unavailable',
      current: true,
      reason: expect.stringContaining('--evidence-input'),
    })
    expect(result.stdout).not.toContain('SYNTHETIC_UNDECLARED_DATA')
  })

  it('reuses Ruff defaults without spawning and detects config added during analysis', ({ skip }) => {
    if (process.platform !== 'linux') {
      return skip()
    }
    const root = fixture()
    const home = fixture()
    vi.stubEnv('HOME', home)
    vi.stubEnv('XDG_CONFIG_HOME', join(home, 'config'))
    const source = write(root, 'source.py', 'answer = 42\n')
    const counter = write(root, '.ccg/calls', '')
    const config = join(home, 'config/ruff/ruff.toml')
    fakeExecutable(
      root,
      'ruff',
      `
const fs = require('node:fs');
fs.appendFileSync(${JSON.stringify(counter)}, 'x');
if (process.argv.includes('--show-files')) { console.log(${JSON.stringify(source)}); }
else {
  if (fs.readFileSync(${JSON.stringify(source)}, 'utf8').includes('43')) {
    fs.writeFileSync(${JSON.stringify(config)}, 'lint.select = ["F821"]');
  }
  console.log('[]');
}`
    )
    const args = [source, '--target-version', 'py38', '--evidence', join(root, '.ccg/checks.json')]
    expect(check(distribution, root, args).output.checks[0].evidence?.status).toBe('executed')
    write(home, 'config/ruff/notes.txt', 'unrelated\n')
    expect(check(distribution, root, args).output.checks[0].evidence?.status).toBe('reused')
    expect(readFileSync(counter, 'utf8')).toBe('xx')
    write(root, 'source.py', 'answer = 43\n')
    const changed = check(distribution, root, args)
    expect(changed.status, changed.stdout).toBe(2)
    expect(changed.output.checks[0].evidence).toMatchObject({
      status: 'invalidated',
      current: false,
      changes: expect.arrayContaining([expect.objectContaining({ path: config, change: 'added' })]),
    })
  })

  it('tracks Ruff user and ancestor settings past a plain pyproject and a repository boundary', ({ skip }) => {
    if (process.platform !== 'linux' || spawnSync('ruff', ['--version']).status !== 0) {
      return skip()
    }
    const parent = fixture()
    const root = join(parent, 'project')
    const home = fixture()
    vi.stubEnv('HOME', home)
    vi.stubEnv('XDG_CONFIG_HOME', undefined)
    const source = write(root, 'source.py', 'answer = missing_name\n')
    write(root, '.git/HEAD', 'ref: refs/heads/main\n')
    write(root, 'pyproject.toml', '[project]\nrequires-python = ">=3.8"\n')
    const args = [source, '--evidence', join(root, '.ccg/checks.json')]
    const verify = (status: number, evidence: string) => {
      const result = check(distribution, root, args)
      expect(result.status, result.stdout).toBe(status)
      expect(result.output.checks[0].evidence).toMatchObject({ current: true, status: evidence })
      if (status === 1) {
        expect(result.output.issues).toContainEqual(expect.objectContaining({ rule_id: 'F821' }))
      }
      return result.output.checks[0].evidence?.changes
    }
    verify(1, 'executed')
    verify(1, 'reused')
    const ignore = 'lint.ignore = ["F821"]\n'
    const select = 'lint.select = ["F821"]\n'
    const user = write(home, '.config/ruff/ruff.toml', ignore)
    expect(verify(0, 'executed')).toContainEqual(expect.objectContaining({ path: user, change: 'added' }))
    verify(0, 'reused')
    write(home, '.config/ruff/ruff.toml', select)
    expect(verify(1, 'executed')).toContainEqual(expect.objectContaining({ path: user, change: 'modified' }))
    const hidden = write(home, '.config/ruff/.ruff.toml', ignore)
    verify(0, 'executed')
    rmSync(hidden)
    expect(verify(1, 'executed')).toContainEqual(expect.objectContaining({ path: hidden, change: 'removed' }))
    write(parent, 'ruff.toml', ignore)
    verify(0, 'executed')
    write(parent, 'ruff.toml', select)
    verify(1, 'executed')
    write(root, 'ruff.toml', ignore)
    verify(0, 'executed')
    write(parent, 'ruff.toml', ignore)
    verify(0, 'reused')
  })

  it('checks ancestor Python requirements independently of the selected Ruff rules', ({ skip }) => {
    if (spawnSync('ruff', ['--version']).status !== 0) {
      return skip()
    }
    const parent = fixture()
    const root = join(parent, 'project')
    const source = write(root, 'source.py', 'match 1:\n    case 1: pass\n')
    write(root, 'ruff.toml', 'lint.select = ["F"]\n')
    write(root, '.git/HEAD', 'ref: refs/heads/main\n')
    const manifest = write(parent, 'pyproject.toml', '[project]\nrequires-python = ">=3.11"\n')
    const args = [source, '--evidence', join(root, '.ccg/checks.json')]
    expect(check(distribution, root, args).status).toBe(0)
    const pinned = [...args, '--target-version', 'py311']
    expect(check(distribution, root, pinned).status).toBe(0)
    write(parent, 'pyproject.toml', '[project]\nrequires-python = ">=3.8"\n')
    const changed = check(distribution, root, args)
    expect(changed.status, changed.stdout).toBe(1)
    expect(changed.output.checks[0].evidence?.changes).toContainEqual(
      expect.objectContaining({ path: manifest, change: 'modified' })
    )
    expect(changed.output.issues).toContainEqual(expect.objectContaining({ rule_id: 'invalid-syntax' }))
    expect(check(distribution, root, pinned).output.checks[0].evidence?.status).toBe('reused')
  })

  it('checks the resolved Ruff base when a user configuration redirects to another declared file', ({ skip }) => {
    if (process.platform !== 'linux' || spawnSync('ruff', ['--version']).status !== 0) {
      return skip()
    }
    const root = fixture()
    const home = fixture()
    const rules = fixture()
    vi.stubEnv('HOME', home)
    vi.stubEnv('XDG_CONFIG_HOME', join(home, 'config'))
    const source = write(root, 'source.py', 'answer = missing_name\n')
    const first = write(rules, 'a.toml', 'lint.ignore = ["F821"]\n')
    const second = write(rules, 'b.toml', 'lint.select = ["F821"]\n')
    write(home, 'config/ruff/ruff.toml', 'extend = "base.toml"\n')
    const link = join(home, 'config/ruff/base.toml')
    symlinkSync(first, link)
    const args = [source, '--evidence', join(root, '.ccg/checks.json')]
    const undeclared = check(distribution, root, args, deny(root, 'readFileSync', first))
    expect(undeclared.status, undeclared.stdout).toBe(0)
    expect(undeclared.output.checks[0].evidence).toMatchObject({
      status: 'unavailable',
      current: true,
      reason: expect.stringContaining('--evidence-input'),
    })
    args.push('--evidence-input', rules)
    expect(check(distribution, root, args).output.checks[0].evidence?.status).toBe('executed')
    expect(check(distribution, root, args).output.checks[0].evidence?.status).toBe('reused')
    rmSync(link)
    symlinkSync(second, link)
    const changed = check(distribution, root, args)
    expect(changed.status, changed.stdout).toBe(1)
    expect(changed.output.checks[0].evidence).toMatchObject({
      current: true,
      status: 'executed',
      changes: expect.arrayContaining([expect.objectContaining({ path: link, change: 'modified' })]),
    })
    expect(changed.output.issues).toContainEqual(expect.objectContaining({ rule_id: 'F821' }))
  })

  it('does not invalidate a two-file Ruff result for an unrelated external link', ({ skip }) => {
    if (spawnSync('ruff', ['--version']).status !== 0) {
      return skip()
    }
    const root = fixture()
    const external = fixture()
    const first = write(root, 'src/first.py', 'value = missing_name\n')
    const second = write(root, 'src/second.py', 'value = 1\n')
    const destination = write(external, 'fixture.txt', 'not a Ruff input\n')
    const evidence = join(root, '.ccg/checks.json')
    write(root, 'ruff.toml', 'lint.select = ["F821"]\n')
    write(root, 'history/.placeholder', '')
    symlinkSync(external, join(root, 'history/linked'), 'junction')
    const args = [first, second, '--evidence', evidence]
    const original = check(distribution, root, args, deny(root, 'readFileSync', destination))
    expect(original.status, original.stdout).toBe(1)
    expect(original.output).toMatchObject({ complete: true, passed: false })
    expect(original.output.checks[0]).toMatchObject({
      tool: 'ruff',
      status: 'failed',
      files: [first, second],
      evidence: { current: true },
      executions: [expect.objectContaining({ exit_code: 0 }), expect.objectContaining({ exit_code: 1 })],
    })
    expect(original.output.issues).toContainEqual(expect.objectContaining({ rule_id: 'F821' }))
    write(external, 'fixture.txt', 'still not a Ruff input\n')
    write(root, 'src/first.py', 'value = 2\n')
    const fixed = check(distribution, root, args)
    expect(fixed.status, fixed.stdout).toBe(0)
    expect(fixed.output.checks[0]).toMatchObject({ status: 'passed', evidence: { current: true } })
  })

  it('invalidates reusable Ruff diagnostics when a declared external configuration changes', ({ skip }) => {
    if (spawnSync('ruff', ['--version']).status !== 0) {
      return skip()
    }
    const root = fixture()
    const external = fixture()
    const config = write(external, 'base.toml', 'lint.select = ["F821"]\n')
    const source = write(root, 'source.py', 'value = missing_name\n')
    symlinkSync(external, join(root, 'rules'), 'junction')
    write(root, 'ruff.toml', 'extend = "rules/base.toml"\n')
    const args = [source, '--evidence', join(root, '.ccg/checks.json')]
    const undeclared = check(distribution, root, args)
    expect(undeclared.status, undeclared.stdout).toBe(1)
    expect(undeclared.output.checks[0].evidence).toMatchObject({ current: true, status: 'unavailable' })
    args.push('--evidence-input', external)
    expect(check(distribution, root, args).output.checks[0].evidence?.status).toBe('executed')
    expect(check(distribution, root, args).output.checks[0].evidence?.status).toBe('reused')
    write(external, 'base.toml', 'lint.select = ["F401"]\n')
    const changed = check(distribution, root, args)
    expect(changed.status, changed.stdout).toBe(0)
    expect(changed.output.checks[0].evidence).toMatchObject({
      current: true,
      status: 'executed',
      changes: expect.arrayContaining([expect.objectContaining({ path: config, change: 'modified' })]),
    })
  })

  it('keeps similarly named project inputs outside the temporary-output exclusion', () => {
    const { root, source, counter } = lintFixture()
    write(root, 'checks.json.tmp-settings.json', '{}\n')
    const args = [source, '--evidence', join(root, 'checks.json')]
    expect(check(distribution, root, args).status).toBe(0)
    write(root, 'checks.json.tmp-settings.json', '{"enabled":true}\n')
    expect(check(distribution, root, args).output.checks[0].evidence?.status).toBe('executed')
    expect(readFileSync(counter, 'utf8')).toBe('xx')
  })

  it('binds explicitly declared external data and configuration environment without exposing values', () => {
    const { root, source, counter } = lintFixture()
    const external = fixture()
    const input = write(external, 'settings.json', '{"enabled":false}\n')
    const second = write(external, 'other.json', '{}\n')
    const evidence = join(root, '.ccg/checks.json')
    const args = [
      source,
      '--evidence',
      evidence,
      '--evidence-input',
      input,
      '--evidence-input',
      second,
      '--evidence-env',
      'CCG_EVIDENCE_TEST_MODE',
    ]
    vi.stubEnv('CCG_EVIDENCE_TEST_MODE', 'synthetic-initial-environment')
    expect(check(distribution, root, args).status).toBe(0)
    write(external, 'settings.json', '{"enabled":true}\n')
    expect(check(distribution, root, args).output.checks[0].evidence?.status).toBe('executed')
    vi.stubEnv('CCG_EVIDENCE_TEST_MODE', 'synthetic-updated-environment')
    const changed = check(distribution, root, args)
    expect(changed.output.checks[0].evidence).toMatchObject({
      status: 'executed',
      reason: expect.stringContaining('CCG_EVIDENCE_TEST_MODE'),
      changes: [{ kind: 'environment', name: 'CCG_EVIDENCE_TEST_MODE', change: 'modified' }],
    })
    expect(check(distribution, root, args).output.checks[0].evidence?.status).toBe('reused')
    expect(readFileSync(counter, 'utf8')).toBe('xxx')
    expect(changed.stdout + readFileSync(evidence, 'utf8')).not.toContain('synthetic-updated-environment')
  })

  it.each(['source', 'generated', 'coverage'])(
    'keeps actual receipts but rejects %s changes during analysis',
    (kind) => {
      const root = fixture()
      const source = write(root, 'source.js', 'export const value = 1;\n')
      const generated = write(root, 'generated/options.json', '{}\n')
      const marker = write(root, '.ccg/once.txt', '')
      const target = kind === 'generated' ? generated : kind === 'coverage' ? join(root, 'added.js') : source
      fakeEslint(
        root,
        `if (!fs.readFileSync(${JSON.stringify(marker)}, 'utf8')) {
      fs.writeFileSync(${JSON.stringify(marker)}, 'done');
      fs.writeFileSync(${JSON.stringify(target)}, 'export const changed = 2;\\n');
    }`
      )
      const evidence = join(root, '.ccg/checks.json')
      const args = [kind === 'coverage' ? root : source, '--evidence', evidence]
      const changed = check(distribution, root, args)
      expect(changed.status, changed.stdout).toBe(2)
      expect(changed.output).toMatchObject({ complete: false, passed: false })
      const eslint = changed.output.checks.find((entry) => entry.tool === 'eslint')
      expect(eslint).toMatchObject({ status: 'passed', evidence: { status: 'invalidated', current: false } })
      expect(eslint?.evidence).toMatchObject({
        reason: expect.stringContaining(target),
        changes: expect.arrayContaining([
          expect.objectContaining({ path: target, change: kind === 'coverage' ? 'added' : 'modified' }),
        ]),
      })
      expect(eslint?.executions?.[0]).toMatchObject({ exit_code: 0, outcome: 'exited' })
      if (kind !== 'generated') {
        expect(changed.output.scan_errors).toContainEqual(
          expect.objectContaining({
            code: kind === 'coverage' ? 'COVERAGE_CHANGED' : 'INPUT_CHANGED',
          })
        )
      }
      expect(entries(evidence).find((entry) => entry.result.checks[0].tool === 'eslint')).toMatchObject({
        reusable: false,
        current: false,
      })
      expect(check(distribution, root, args).status).toBe(0)
    }
  )

  it('reuses missing TypeScript lookups only until an ancestor dependency directory appears', () => {
    const parent = fixture()
    const root = join(parent, 'project')
    fakeEslint(root)
    symlinkSync(join(packageRoot, 'node_modules/typescript'), join(root, 'node_modules/typescript'), 'junction')
    const source = write(root, 'src/source.ts', 'import { id } from "fixture-types";\nexport const value = id;\n')
    write(
      root,
      'tsconfig.json',
      JSON.stringify({
        compilerOptions: { module: 'NodeNext', lib: ['ES2020'], skipLibCheck: true },
        files: ['src/source.ts'],
      })
    )
    const args = [source, '--evidence', join(root, '.ccg/checks.json')]
    const verify = (status: number) => {
      const result = check(distribution, root, args)
      expect(result.status, result.stdout).toBe(status)
      if (status === 1) {
        expect(result.output.issues).toContainEqual(expect.objectContaining({ rule_id: 'TS2307' }))
      }
      return result.output.checks.find((entry) => entry.tool === 'typescript')?.evidence
    }
    expect(verify(1)?.status).toBe('executed')
    expect(verify(1)?.status).toBe('reused')
    write(parent, 'node_modules/fixture-types/index.d.ts', 'export declare const id: number;\n')
    expect(verify(0)).toMatchObject({
      current: true,
      status: 'unavailable',
      reason: expect.stringContaining('--evidence-input'),
      changes: expect.arrayContaining([
        expect.objectContaining({ path: join(parent, 'node_modules'), change: 'added' }),
      ]),
    })
  }, 20000)

  it.each(['external', 'generated-cache'])(
    'keeps compiler results valid with undeclared %s inputs',
    (location) => {
      const { root } = lintFixture()
      symlinkSync(join(packageRoot, 'node_modules/typescript'), join(root, 'node_modules/typescript'), 'junction')
      const shared = location === 'external' ? fixture() : join(root, 'node_modules/.vite/types')
      write(shared, 'shape.d.ts', 'export type Shape = number;\n')
      const source = write(
        root,
        'source.ts',
        `import type { Shape } from ${JSON.stringify(join(shared, 'shape.js'))};\nexport const value: Shape = 1;\n`
      )
      write(
        root,
        'tsconfig.json',
        JSON.stringify({
          compilerOptions: {
            strict: true,
            types: [],
            lib: ['ES2020'],
            skipLibCheck: true,
            module: 'NodeNext',
            moduleResolution: 'NodeNext',
          },
          include: ['source.ts'],
        })
      )
      const evidence = join(root, '.ccg/checks.json')
      const args = [source, '--evidence', evidence]
      const completed = check(distribution, root, args)
      expect(completed.status, completed.stdout).toBe(0)
      expect(completed.output).toMatchObject({ complete: true, passed: true })
      expect(completed.output.checks.find((entry) => entry.tool === 'typescript')).toMatchObject({
        status: 'passed',
        evidence: { current: true, status: 'unavailable', reason: expect.stringContaining('--evidence-input') },
      })
      expect(entries(evidence).find((entry) => entry.result.checks[0].tool === 'typescript')?.reusable).toBe(false)
      const repeated = check(distribution, root, args)
      expect(repeated.status).toBe(0)
      expect(repeated.output.checks.find((entry) => entry.tool === 'typescript')?.evidence?.status).toBe('unavailable')
      args.push('--evidence-input', shared)
      const covered = check(distribution, root, args)
      expect(covered.status, covered.stdout).toBe(0)
      write(shared, 'shape.d.ts', 'export type Shape = string;\n')
      const changed = check(distribution, root, args)
      expect(changed.status, changed.stdout).toBe(1)
      expect(changed.output.issues).toContainEqual(expect.objectContaining({ rule_id: 'TS2322' }))
      expect(changed.output.checks.find((entry) => entry.tool === 'typescript')?.evidence?.status).not.toBe('reused')
    },
    20000
  )

  it.each([false, true])(
    'checks a linked TypeScript search directory, enumerate=%s',
    (enumerate) => {
      const { root } = lintFixture()
      const external = fixture()
      symlinkSync(join(packageRoot, 'node_modules/typescript'), join(root, 'node_modules/typescript'), 'junction')
      symlinkSync(external, join(root, 'linked-types'), 'junction')
      const source = write(root, 'source.ts', 'export const value: number = 1;\n')
      write(
        root,
        'tsconfig.json',
        JSON.stringify({
          compilerOptions: { strict: true, types: [], lib: ['ES2020'], skipLibCheck: true },
          ...(enumerate ? { include: ['source.ts', 'linked-types/**/*.ts'] } : { files: ['source.ts'] }),
        })
      )
      const args = [source, '--evidence', join(root, '.ccg/checks.json')]
      const run = () => {
        const result = check(distribution, root, args)
        const ts = result.output.checks.find((entry) => entry.tool === 'typescript')
        expect(ts?.evidence?.current, result.stdout).toBe(true)
        return { ...result, ts }
      }
      const initial = run()
      expect(initial.status, initial.stdout).toBe(0)
      expect(initial.ts?.evidence?.status, initial.stdout).toBe(enumerate ? 'unavailable' : 'executed')
      const externalSource = write(external, 'outside.ts', 'export const invalid: number = "wrong";\n')
      const changed = run()
      expect(changed.status, changed.stdout).toBe(enumerate ? 1 : 0)
      expect(changed.ts?.evidence?.status, changed.stdout).toBe(enumerate ? 'unavailable' : 'reused')
      if (enumerate) {
        expect(changed.output.issues).toContainEqual(expect.objectContaining({ rule_id: 'TS2322' }))
        args.push('--evidence-input', external)
        expect(run().ts?.evidence?.status).toBe('executed')
        expect(run().ts?.evidence?.status).toBe('reused')
        appendFileSync(externalSource, '// New revision\n')
        expect(run().ts?.evidence).toMatchObject({
          status: 'executed',
          changes: expect.arrayContaining([expect.objectContaining({ path: externalSource, change: 'modified' })]),
        })
      }
    },
    20000
  )

  it('checks text input identity even when result persistence was not requested', () => {
    const root = fixture()
    const source = write(root, 'source.js', 'export const value = 1;\n')
    fakeEslint(root, `fs.appendFileSync(${JSON.stringify(source)}, '\\n');`)
    const result = check(distribution, root, [source])
    expect(result.status).toBe(2)
    expect(result.output.scan_errors).toContainEqual(expect.objectContaining({ path: source, code: 'INPUT_CHANGED' }))
    expect(result.output.checks[0]).toMatchObject({
      status: 'passed',
      executions: [expect.objectContaining({ exit_code: 0 })],
    })
  })

  it('reuses a real failed result and retries unavailable runs while retaining their machine facts', () => {
    const root = fixture()
    const source = write(root, 'source.py', 'value = 1\n')
    const counter = write(root, '.ccg/commands.txt', '')
    write(root, 'ruff.toml', '')
    fakeExecutable(
      root,
      'ruff',
      `
const fs = require('node:fs');
fs.appendFileSync(${JSON.stringify(counter)}, 'x');
if (process.env.CCG_EVIDENCE_RUFF_MODE === 'unavailable') { process.exit(2); }
if (process.argv.includes('--show-files')) { console.log(${JSON.stringify(source)}); }
else { console.log(JSON.stringify([{filename:${JSON.stringify(source)},location:{row:1},code:'F821'}])); process.exit(1); }
`
    )
    const evidence = join(root, '.ccg/checks.json')
    const args = [source, '--evidence', evidence, '--evidence-env', 'CCG_EVIDENCE_RUFF_MODE']
    vi.stubEnv('CCG_EVIDENCE_RUFF_MODE', 'failed')
    expect(check(distribution, root, args).status).toBe(1)
    const failed = check(distribution, root, args)
    expect(failed.status).toBe(1)
    expect(failed.output.checks[0]).toMatchObject({ status: 'failed', evidence: { status: 'reused', current: true } })
    expect(failed.output.checks[0].executions?.map((execution) => execution.exit_code)).toEqual([0, 1])
    vi.stubEnv('CCG_EVIDENCE_RUFF_MODE', 'unavailable')
    for (let attempt = 0; attempt < 2; ++attempt) {
      const unavailable = check(distribution, root, args)
      expect(unavailable.status).toBe(2)
      expect(unavailable.output.checks[0]).toMatchObject({ status: 'unavailable', evidence: { status: 'unavailable' } })
      expect(unavailable.output.checks[0].executions).toEqual([
        expect.objectContaining({ exit_code: 2, outcome: 'exited' }),
      ])
    }
    expect(readFileSync(counter, 'utf8')).toBe('xxxx')
    expect(entries(evidence)[0]).toMatchObject({
      kind: 'machine',
      reusable: false,
      result: { checks: [{ status: 'unavailable' }] },
    })
  })

  it('retains a timeout receipt instead of accepting a success summary', () => {
    const { root, source } = lintFixture()
    const evidence = join(root, '.ccg/checks.json')
    const preload = write(
      root,
      'timeout.cjs',
      `
const cp = require('node:child_process');
const original = cp.spawnSync;
cp.spawnSync = (command, args, options) => args.includes('--language-check-worker') ? {
  status: null, signal: 'SIGKILL', error: Object.assign(new Error('Synthetic timeout'), {code:'ETIMEDOUT'}),
  stdout: '', stderr: '', output: [null, '', '', '']
} : original(command, args, options);
`
    )
    const first = check(distribution, root, [source, '--evidence', evidence], preload)
    expect(first.status).toBe(2)
    expect(first.output.checks[0]).toMatchObject({
      status: 'unavailable',
      executions: [
        expect.objectContaining({
          exit_code: null,
          outcome: 'timed_out',
        }),
      ],
    })
    const artifact = JSON.parse(readFileSync(evidence, 'utf8'))
    artifact.summary = { passed: true, complete: true }
    write(root, '.ccg/checks.json', JSON.stringify(artifact))
    const repeated = check(distribution, root, [source, '--evidence', evidence], preload)
    expect(repeated.status).toBe(2)
    expect(repeated.output.checks[0].evidence?.status).toBe('unavailable')
    expect(entries(evidence)[0].reusable).toBe(false)
  })

  it.each(['invalid', 'locked', 'symlink', 'dangling-symlink'])(
    'reports an %s evidence store without replacing other materials',
    (kind) => {
      const { root, source } = lintFixture()
      const evidence = join(root, '.ccg/checks.json')
      const preserved = write(root, '.ccg/preserved.json', '{"unrelated":true}\n')
      if (kind === 'invalid') {
        write(root, '.ccg/checks.json', '{"summary":"old material"}\n')
      } else if (kind === 'locked') {
        write(root, '.ccg/checks.json.lock', 'another writer\n')
      } else {
        symlinkSync(kind === 'dangling-symlink' ? join(root, '.ccg/missing.json') : preserved, evidence)
      }
      const result = check(distribution, root, [source, '--evidence', evidence])
      expect(result.status).toBe(2)
      expect(result.output).toMatchObject({ complete: false, passed: false, evidence_store: { status: 'unavailable' } })
      expect(result.output.checks[0].status).toBe('passed')
      expect(result.output.scan_errors).toContainEqual(expect.objectContaining({ code: 'EVIDENCE_UNAVAILABLE' }))
      expect(readFileSync(preserved, 'utf8')).toBe('{"unrelated":true}\n')
      if (kind === 'locked') {
        expect(readFileSync(evidence + '.lock', 'utf8')).toBe('another writer\n')
        expect(existsSync(evidence)).toBe(false)
      } else if (kind === 'invalid') {
        expect(readFileSync(evidence, 'utf8')).toBe('{"summary":"old material"}\n')
      } else {
        expect(lstatSync(evidence).isSymbolicLink()).toBe(true)
      }
      expect(readdirSync(join(root, '.ccg')).some((name) => name.includes('.tmp-'))).toBe(false)
    }
  )

  it('preserves native execution while explicitly leaving external-dependency result reuse unavailable', () => {
    const root = fixture()
    const source = write(root, 'source.cpp', 'int value = 1;\n')
    const counter = write(root, '.ccg/commands.txt', '')
    write(
      root,
      'compile_commands.json',
      JSON.stringify([{ directory: root, file: source, command: 'c++ -c source.cpp' }])
    )
    fakeExecutable(root, 'clang-tidy', `require('node:fs').appendFileSync(${JSON.stringify(counter)}, 'x');`)
    const evidence = join(root, '.ccg/checks.json')
    for (let attempt = 0; attempt < 2; ++attempt) {
      const result = check(distribution, root, [source, '--evidence', evidence])
      expect(result.status, result.stdout).toBe(0)
      expect(result.output.checks[0]).toMatchObject({
        status: 'passed',
        evidence: {
          current: true,
          status: 'unavailable',
          reason: expect.stringContaining('External native dependency'),
        },
      })
      expect(result.output.checks[0].executions).toEqual([
        expect.objectContaining({
          args: ['-p', root, '--quiet', source],
          exit_code: 0,
        }),
      ])
    }
    expect(readFileSync(counter, 'utf8')).toBe('xx')
  })

  it('omits private configuration content and explains why its result is not reused', () => {
    const { root, source } = lintFixture()
    const privateFile = write(root, '.env', 'SYNTHETIC_PRIVATE_FIXTURE\n')
    const evidence = join(root, '.ccg/checks.json')
    const result = check(distribution, root, [source, '--evidence', evidence], deny(root, 'readFileSync', privateFile))
    expect(result.status, result.stdout).toBe(0)
    expect(result.output.checks[0].evidence).toMatchObject({
      status: 'unavailable',
      reason: expect.stringContaining('Private input files'),
    })
    expect(result.stdout + readFileSync(evidence, 'utf8')).not.toContain('SYNTHETIC_PRIVATE_FIXTURE')
  })

  it.each([
    ['--evidence'],
    ['--evidence-input', 'data.json'],
    ['--evidence-env', 'PROJECT_MODE'],
    ['--evidence', 'one.json', '--evidence', 'two.json'],
    ['--evidence', 'one.json', '--evidence-env', 'INVALID-NAME'],
  ])('rejects invalid evidence options %j', (...flags) => {
    const { root, source } = lintFixture()
    const result = check(distribution, root, [source, ...flags])
    expect(result.status).toBe(2)
    expect(result.output).toMatchObject({ complete: false, passed: false, error: expect.any(String) })
  })
})
