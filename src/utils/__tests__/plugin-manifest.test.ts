import fs from 'fs-extra'
import { execFileSync } from 'node:child_process'
import { join } from 'pathe'
import { describe, expect, it } from 'vitest'
import { collectSkills } from '../skill-registry'

const ROOT = join(__dirname, '../../..')
const SKILLS_DIR = join(ROOT, 'templates/skills')
const pkg = fs.readJsonSync(join(ROOT, 'package.json'))
const marketplace = fs.readJsonSync(join(ROOT, '.claude-plugin/marketplace.json'))
const plugin = fs.readJsonSync(join(ROOT, '.claude-plugin/plugin.json'))
const dshPackage = fs.readJsonSync(join(ROOT, 'dsh-ccg/package.json'))

/**
 * The .claude-plugin manifests let Claude Code install CCG's skills natively via
 * `claude plugin marketplace add Pyrokine/ccg-workflow`. They live outside the
 * npm tarball and outside the installer, so nothing else catches a stale version
 * or a broken skills path — these assertions do.
 */
describe('plugin manifests — native marketplace install', () => {
  const entry = marketplace.plugins[0]

  it('installs just the skills tree from the marketplace', () => {
    expect(marketplace.name).toBe('ccg')
    expect(marketplace.plugins).toHaveLength(1)
    expect(entry).toMatchObject({ name: 'ccg', source: './templates/skills', strict: false })
    expect(plugin.name).toBe(entry.name)
    for (const key of ['bin', 'commands', 'agents', 'hooks']) {
      expect(entry[key]).toBeUndefined()
      expect(plugin[key]).toBeUndefined()
      expect(fs.existsSync(join(SKILLS_DIR, key))).toBe(false)
    }
  })

  it('declares each public skill explicitly for marketplace and direct loading', () => {
    // A directory with its own SKILL.md stops discovery at that file.
    const paths = (entry.skills as string[]).map((path) => join(ROOT, entry.source, path, 'SKILL.md'))
    expect(plugin.skills.map((path: string) => join(ROOT, path, 'SKILL.md'))).toEqual(paths)
    const expected = collectSkills(SKILLS_DIR)
      .filter(({ relPath }) => !relPath.startsWith('impeccable/') && !relPath.startsWith('domains/frontend-design/'))
      .filter(({ relPath }) => !['domains/security', 'tools/override-refusal'].includes(relPath))
      .map(({ skillPath }) => skillPath)
    expect(paths.sort()).toEqual(expected.sort())
    expect(paths).toContain(join(SKILLS_DIR, 'tools/verify-quality/SKILL.md'))
    expect(paths).toContain(join(SKILLS_DIR, 'domains/frontend-design/SKILL.md'))
  })

  it('keeps the private package and plugin versions in sync', () => {
    expect(pkg.version).toBe('3.7.4-aug.2')
    expect(dshPackage.version).toBe('0.5.2')
    expect(pkg.private).toBe(true)
    expect(plugin.version).toBe(pkg.version)
    expect(marketplace.metadata.version).toBe(pkg.version)
    expect(marketplace.plugins[0].version).toBe(pkg.version)
  })

  it('does not ship npm or standalone DSH publishing', () => {
    expect(pkg.private).toBe(true)
    expect(dshPackage.private).toBe(true)
    expect(dshPackage.publishConfig).toBeUndefined()
    expect(fs.existsSync(join(ROOT, '.github/workflows/publish.yml'))).toBe(false)
    expect(fs.existsSync(join(ROOT, '.github/workflows/publish-dsh-ccg.yml'))).toBe(false)
  })
})

describe('repository hygiene', () => {
  it('keeps maintainer instructions and local runtime state out of tracked files', () => {
    const tracked = execFileSync('git', ['ls-files', '-z'], {
      cwd: ROOT,
      encoding: 'utf8',
    })
      .split('\0')
      .filter(Boolean)

    expect(
      tracked.filter((file) => fs.existsSync(join(ROOT, file)) && (file === 'CLAUDE.md' || file.endsWith('/CLAUDE.md')))
    ).toEqual([])
    expect(
      tracked.filter((file) => fs.existsSync(join(ROOT, file)) && /^(?:\.ccg|\.magi|\.claude)\//.test(file))
    ).toEqual([])
  })
})

describe('package tarball excludes red-team notes', () => {
  it('uses an explicit skills whitelist without domains/security', () => {
    const files: string[] = pkg.files
    expect(
      files.some(
        (file) =>
          file === 'templates/skills/' || file.endsWith('domains/security') || file.includes('domains/security/')
      )
    ).toBe(false)
    expect(files).toContain('templates/skills/domains/ai/')
    expect(files).toContain('templates/skills/tools/')
    expect(files).toContain('templates/skills/package.json')
  })

  it('npm pack omits security-domain reference files', { timeout: 60_000 }, () => {
    const output = execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], {
      cwd: ROOT,
      encoding: 'utf8',
      maxBuffer: 20 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const packed: string[] = JSON.parse(output)[0].files.map((file: { path: string }) => file.path)
    expect(packed.some((file) => file.includes('templates/skills/domains/security'))).toBe(false)
    expect(
      packed.some(
        (file) => file.endsWith('red-team.md') || file.endsWith('pentest.md') || file.endsWith('vuln-research.md')
      )
    ).toBe(false)
    expect(packed).toContain('templates/skills/domains/ai/SKILL.md')
    expect(packed).toContain('templates/skills/tools/verify-security/SKILL.md')
  })
})

describe('impeccable is collapsed into a single frontend-design entry', () => {
  const skills = collectSkills(SKILLS_DIR)
  const impeccable = skills.filter((s) => s.relPath.startsWith('impeccable/'))

  it('ships the impeccable playbooks but none is user-invocable', () => {
    expect(impeccable.length).toBeGreaterThanOrEqual(20)
    const stillInvocable = impeccable.filter((s) => s.userInvocable).map((s) => s.name)
    expect(stillInvocable).toEqual([])
  })

  it('frontend-design remains the single invocable design entry', () => {
    const fd = skills.find((s) => s.name === 'frontend-design')
    expect(fd?.userInvocable).toBe(true)
  })

  it('the invocable command list stays lean (no 20-command sprawl)', () => {
    const invocable = skills
      .filter((s) => s.userInvocable)
      .map((s) => s.name)
      .sort()
    // Guardrail: if this jumps back toward 30, impeccable leaked its commands again.
    expect(invocable.length).toBeLessThanOrEqual(12)
    expect(invocable).toContain('frontend-design')
    expect(invocable).toContain('bt-panel')
  })

  it('frontend-design has no dangling /slash links to the downgraded commands', () => {
    const text = fs.readFileSync(join(SKILLS_DIR, 'domains/frontend-design/SKILL.md'), 'utf-8')
    const downgraded = [
      'polish',
      'critique',
      'audit',
      'normalize',
      'distill',
      'clarify',
      'harden',
      'animate',
      'colorize',
      'bolder',
      'quieter',
      'delight',
      'extract',
      'adapt',
      'onboard',
      'typeset',
      'arrange',
      'overdrive',
      'teach-impeccable',
    ]
    const dead: string[] = []
    for (const name of downgraded) {
      // a real invocation link is `/name` or `/ccg:name` at a word boundary,
      // not the description slash-list (`audit/critique/polish`) or a path
      // segment (`impeccable/teach-impeccable`).
      const re = new RegExp(`(?<![\\w/])/(?:ccg:)?${name}\\b`, 'g')
      if (re.test(text)) {
        dead.push(name)
      }
    }
    expect(dead).toEqual([])
  })

  it('supporting playbooks do not advertise their retired slash commands', () => {
    const dead: string[] = []
    for (const skill of impeccable) {
      const text = fs.readFileSync(skill.skillPath, 'utf-8')
      for (const candidate of impeccable) {
        const re = new RegExp(`(?<![\\w/])/(?:ccg:)?${candidate.name}\\b`, 'g')
        if (re.test(text)) {
          dead.push(`${skill.name}:/${candidate.name}`)
        }
      }
    }
    expect(dead).toEqual([])
  })
})
