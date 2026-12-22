import fs from 'fs-extra'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { installLocalLinks, installWorkflows, syncRoutingTemplates } from '../installer'
import type { InstallOptions } from '../installer-context'

const fixture = vi.hoisted(() => ({ sourceRoot: '' }))
vi.mock('../installer-template', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../installer-template')>()),
  get PACKAGE_ROOT() {
    return fixture.sourceRoot
  },
}))

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const options: InstallOptions = {
  skillsMode: 'legacy',
  mcpProvider: 'skip',
  routing: {
    frontend: { models: ['claude'], primary: 'claude' },
    backend: { models: ['claude'], primary: 'claude' },
  },
}
let root: string
let installDir: string

async function write(path: string, content: string): Promise<void> {
  await fs.ensureDir(dirname(path))
  await fs.writeFile(path, content, 'utf-8')
}

beforeEach(async () => {
  root = await fs.mkdtemp(join(tmpdir(), 'ccg-local-links-'))
  fixture.sourceRoot = join(root, 'checkout')
  installDir = join(root, 'claude')
  const templates = join(fixture.sourceRoot, 'templates')
  await fs.copy(join(packageRoot, 'templates', 'hooks'), join(templates, 'hooks'))
  for (const directory of [
    'commands/agents',
    'commands-legacy',
    'engine/strategies',
    'rules',
    'prompts/claude',
    'prompts/grok',
  ]) {
    await fs.ensureDir(join(templates, directory))
  }
  await write(join(fixture.sourceRoot, 'package.json'), '{"type":"module"}\n')
  await write(join(fixture.sourceRoot, 'dist', 'index.mjs'), 'export const fixture = true\n')
  await write(
    join(templates, 'commands', 'go.md'),
    '---\ndescription: Local entry\n---\n{{BACKEND_PRIMARY}} ~/.claude/.ccg/engine/phase-guide.md\n'
  )
  await write(
    join(templates, 'commands', 'agents', 'planner.md'),
    '{{MCP_SEARCH_TOOL}} ~/.claude/bin/codeagent-wrapper\n'
  )
  await write(
    join(templates, 'engine', 'phase-guide.md'),
    '{{BACKEND_PRIMARY}} ~/.claude/.ccg/engine/strategies/default.md\n'
  )
  await write(
    join(templates, 'engine', 'strategies', 'default.md'),
    '{{LITE_MODE_FLAG}} ~/.claude/commands/ccg/go.md\n'
  )
  await write(join(templates, 'rules', 'ccg-skills.md'), 'Read ~/.claude/skills/ccg/SKILL.md\n')
  for (const model of ['claude', 'grok']) {
    await write(
      join(templates, 'prompts', model, 'analyzer.md'),
      `Read ~/.claude/.ccg/engine/phase-guide.md for ${model}\n`
    )
  }
  await write(join(templates, 'skills', 'package.json'), '{"type":"commonjs"}\n')
  await write(join(templates, 'skills', 'SKILL.md'), '---\nname: ccg-skills\ndescription: Local skills\n---\n')
  await write(join(templates, 'skills', 'check.js'), "module.exports = 'CJS skill';\n")
  await write(
    join(templates, 'skills', 'domains', 'development', 'SKILL.md'),
    '---\nname: development\ndescription: Visible domain\n---\n'
  )
  await write(
    join(templates, 'skills', 'domains', 'security', 'SKILL.md'),
    '---\nname: excluded-domain\ndescription: Excluded domain\nuser-invocable: true\n---\n'
  )
  await write(
    join(templates, 'skills', 'tools', 'local-skill', 'SKILL.md'),
    '---\nname: local-skill\ndescription: Local fixture\nuser-invocable: true\n---\n'
  )
  await write(
    join(installDir, '.ccg', 'config.toml'),
    '[workflows]\ninstalled = ["go"]\n[routing.frontend]\nmodels = ["claude"]\nprimary = "claude"\n[routing.backend]\nmodels = ["claude"]\nprimary = "claude"\n[performance]\nskillsMode = "legacy"\nliteMode = false\n[mcp]\nprovider = "skip"\n'
  )
})

afterEach(async () => {
  vi.restoreAllMocks()
  await fs.remove(root)
})

async function prepareExistingInstall(): Promise<void> {
  await write(join(installDir, 'commands', 'ccg', 'go.md'), 'previous command\n')
  await write(join(installDir, 'hooks', 'ccg', 'workflow-state.js'), '// previous hook\n')
  await write(join(installDir, 'skills', 'ccg', 'SKILL.md'), 'previous skills\n')
  await write(join(installDir, 'bin', 'codeagent-wrapper'), 'preserve binary\n')
  await write(join(installDir, 'commands', 'ccg', 'personal.md'), 'preserve command\n')
  await write(join(installDir, 'rules', 'personal.md'), 'preserve rule\n')
  await write(join(installDir, 'hooks', 'personal.js'), '// preserve hook\n')
  await write(join(installDir, '.ccg', 'tasks', 'active.json'), '{"preserve":true}\n')
  await fs.writeJson(join(installDir, 'settings.json'), {
    permissions: { allow: ['Read'] },
    hooks: {
      SessionStart: [{ hooks: [{ type: 'command', command: 'node /tmp/personal-hook.js' }] }],
      Stop: [{ hooks: [{ type: 'command', command: 'node /tmp/personal-stop.js' }] }],
    },
  })
  await fs.chmod(join(installDir, 'settings.json'), 0o640)
}

async function expectPreservedFiles(): Promise<void> {
  for (const [path, content] of [
    ['bin/codeagent-wrapper', 'preserve binary\n'],
    ['commands/ccg/personal.md', 'preserve command\n'],
    ['rules/personal.md', 'preserve rule\n'],
    ['hooks/personal.js', '// preserve hook\n'],
    ['.ccg/tasks/active.json', '{"preserve":true}\n'],
  ]) {
    expect(await fs.readFile(join(installDir, path), 'utf-8')).toBe(content)
  }
}

describe('Claude local source installation', () => {
  it('links CommonJS runtimes and rendered templates, with private backups and third-party settings intact', async () => {
    await prepareExistingInstall()
    const sourcePath = join(fixture.sourceRoot, 'templates', 'commands', 'go.md')
    const original = await fs.readFile(sourcePath, 'utf-8')
    const result = await installLocalLinks(['go'], installDir, options)
    expect(result.success, result.errors.join('\n')).toBe(true)
    expect(await fs.readlink(join(installDir, 'hooks', 'ccg'))).toBe(join(fixture.sourceRoot, 'templates', 'hooks'))
    expect(await fs.readlink(join(installDir, 'skills', 'ccg'))).toBe(
      join(installDir, '.ccg', 'local-source', 'skills')
    )
    expect(await fs.readlink(join(installDir, 'skills', 'ccg', 'tools'))).toBe(
      join(fixture.sourceRoot, 'templates', 'skills', 'tools')
    )
    expect(await fs.readlink(join(installDir, 'skills', 'ccg', 'domains', 'development'))).toBe(
      join(fixture.sourceRoot, 'templates', 'skills', 'domains', 'development')
    )
    expect(await fs.pathExists(join(installDir, 'skills', 'ccg', 'domains', 'security'))).toBe(false)
    expect(await fs.pathExists(join(installDir, 'commands', 'ccg', 'excluded-domain.md'))).toBe(false)
    expect(result.installedSkills).toBe(2)
    const rendered = join(installDir, '.ccg', 'local-source', 'rendered', 'commands', 'ccg', 'go.md')
    expect(await fs.readlink(join(installDir, 'commands', 'ccg', 'go.md'))).toBe(rendered)
    expect(await fs.readFile(rendered, 'utf-8')).toContain(
      `claude ${join(installDir, '.ccg', 'engine', 'phase-guide.md')}`
    )
    expect(await fs.readFile(join(installDir, 'commands', 'ccg', 'local-skill.md'), 'utf-8')).toContain(
      join(installDir, 'skills', 'ccg', 'tools', 'local-skill', 'SKILL.md')
    )
    expect(await fs.readFile(sourcePath, 'utf-8')).toBe(original)
    expect((await fs.stat(result.backupPath!)).mode & 0o777).toBe(0o700)
    expect(await fs.readFile(join(result.backupPath!, 'commands', 'ccg', 'go.md'), 'utf-8')).toBe('previous command\n')
    expect(await fs.readFile(join(result.backupPath!, 'hooks', 'ccg', 'workflow-state.js'), 'utf-8')).toBe(
      '// previous hook\n'
    )
    expect((await fs.stat(rendered)).mode & 0o777).toBe(0o600)
    const settings = await fs.readJson(join(installDir, 'settings.json'))
    expect(settings.permissions).toEqual({ allow: ['Read'] })
    expect(JSON.stringify(settings.hooks.SessionStart)).toContain('/tmp/personal-hook.js')
    expect(settings.hooks.Stop).toEqual([
      { hooks: [{ type: 'command', command: 'node /tmp/personal-stop.js' }] },
      {
        hooks: [
          { type: 'command', command: `node "${join(installDir, 'hooks', 'ccg', 'workflow-state.js')}"`, timeout: 10 },
        ],
      },
    ])
    expect((await fs.stat(join(installDir, 'settings.json'))).mode & 0o777).toBe(0o640)
    await expectPreservedFiles()
    const manifest = await fs.readJson(join(installDir, '.ccg', 'local-source.json'))
    expect(manifest).toMatchObject({
      schemaVersion: 1,
      sourceRoot: fixture.sourceRoot,
      hookConfig: { installDir, nativeSkills: false },
    })
    expect(manifest.refreshPending).toBeUndefined()
    for (const path of [
      sourcePath,
      join(fixture.sourceRoot, 'templates', 'commands', 'agents'),
      join(installDir, '.ccg', 'config.toml'),
      join(fixture.sourceRoot, 'dist', 'index.mjs'),
    ]) {
      const stat = await fs.stat(path)
      expect(manifest.inputs).toContainEqual({ path, mtimeMs: stat.mtimeMs, size: stat.size })
    }
    const loaded = spawnSync(
      process.execPath,
      [
        '-e',
        'const hook = require(process.argv[1]); const skill = require(process.argv[2]); process.stdout.write(JSON.stringify({ hook: typeof hook, skill }));',
        join(installDir, 'hooks', 'ccg', 'project-context.js'),
        join(installDir, 'skills', 'ccg', 'check.js'),
      ],
      { encoding: 'utf-8' }
    )
    expect(loaded.status, loaded.stderr).toBe(0)
    expect(JSON.parse(loaded.stdout)).toEqual({ hook: 'object', skill: 'CJS skill' })
  })

  it('inherits the saved interaction default through linked runtime metadata and updates it on refresh', async () => {
    await prepareExistingInstall()
    const configPath = join(installDir, '.ccg', 'config.toml')
    const original = await fs.readFile(configPath, 'utf8')
    await fs.writeFile(configPath, `${original}\n[general]\ninteractionMode = "unattended"\n`)
    const installed = await installLocalLinks(['go'], installDir, options)
    expect(installed.success, installed.errors.join('\n')).toBe(true)
    const manifestPath = join(installDir, '.ccg/local-source.json')
    expect((await fs.readJson(manifestPath)).hookConfig.interactionMode).toBe('unattended')
    const ask = () => {
      const result = spawnSync(process.execPath, [join(installDir, 'hooks/ccg/subagent-context.js')], {
        cwd: fixture.sourceRoot,
        input: JSON.stringify({
          cwd: fixture.sourceRoot,
          session_id: 'linked-default-session',
          tool_name: 'AskUserQuestion',
          tool_use_id: 'linked-choice',
          tool_input: { questions: [] },
        }),
        encoding: 'utf8',
      })
      expect(result.status, result.stderr).toBe(0)
      return result.stdout.trim() ? JSON.parse(result.stdout).hookSpecificOutput : undefined
    }
    expect(ask().permissionDecisionReason).toContain('UNATTENDED_INTERACTION')
    await fs.writeFile(configPath, `${original}\n[general]\ninteractionMode = "interactive"\n`)
    const refreshed = await installWorkflows(['go'], installDir, true, options)
    expect(refreshed.success, refreshed.errors.join('\n')).toBe(true)
    expect((await fs.readJson(manifestPath)).hookConfig.interactionMode).toBe('interactive')
    expect(ask()?.permissionDecision).not.toBe('deny')
    const manifest = await fs.readJson(manifestPath)
    manifest.hookConfig.interactionMode = 'invalid'
    await fs.writeJson(manifestPath, manifest)
    expect(ask().permissionDecisionReason).toContain('INTERACTION_MODE_INVALID')
    const before = await fs.readFile(manifestPath, 'utf8')
    await fs.writeFile(configPath, `${original}\n[general]\ninteractionMode = "invalid"\n`)
    const rejected = await installLocalLinks(['go'], installDir, options)
    expect(rejected.success).toBe(false)
    expect(rejected.errors.join('\n')).toContain('general.interactionMode')
    expect(await fs.readFile(manifestPath, 'utf8')).toBe(before)
    await expectPreservedFiles()
  })

  it('refreshes changed and added templates through both existing installer entry points without rewriting source or settings', async () => {
    await prepareExistingInstall()
    const plainRule = join(fixture.sourceRoot, 'templates', 'rules', 'plain.md')
    await write(plainRule, 'Plain rule\n')
    expect((await installLocalLinks(['go'], installDir, options)).success).toBe(true)
    expect(await fs.readlink(join(installDir, 'rules', 'plain.md'))).toBe(plainRule)
    const commandPath = join(installDir, 'commands', 'ccg', 'go.md')
    const linkInode = (await fs.lstat(commandPath)).ino
    const settingsPath = join(installDir, 'settings.json')
    const settingsTime = (await fs.stat(settingsPath)).mtimeMs
    const backups = await fs.readdir(join(installDir, '.ccg', 'backup'))
    const sourcePath = join(fixture.sourceRoot, 'templates', 'commands', 'go.md')
    await fs.appendFile(sourcePath, 'new template content\n')
    await fs.appendFile(plainRule, 'Read ~/.claude/.ccg/engine/phase-guide.md\n')
    const addedDomain = join(fixture.sourceRoot, 'templates', 'skills', 'domains', 'added-domain')
    await write(join(addedDomain, 'SKILL.md'), '---\nname: added-domain\ndescription: New visible domain\n---\n')
    await write(
      join(fixture.sourceRoot, 'templates', 'commands', 'agents', 'added.md'),
      'Read ~/.claude/.ccg/engine/phase-guide.md\n'
    )
    const refreshed = await installWorkflows(['go'], installDir, true, options)
    expect(refreshed.success, refreshed.errors.join('\n')).toBe(true)
    expect(await fs.readFile(commandPath, 'utf-8')).toContain('new template content')
    expect(await fs.readlink(join(installDir, 'rules', 'plain.md'))).toBe(
      join(installDir, '.ccg', 'local-source', 'rendered', 'rules', 'plain.md')
    )
    expect((await fs.lstat(join(installDir, 'agents', 'ccg', 'added.md'))).isSymbolicLink()).toBe(true)
    expect(await fs.readlink(join(installDir, 'skills', 'ccg', 'domains', 'added-domain'))).toBe(addedDomain)
    expect(await fs.pathExists(join(installDir, 'skills', 'ccg', 'domains', 'security'))).toBe(false)
    const rerouted = await syncRoutingTemplates(['go'], installDir, {
      ...options,
      routing: { ...options.routing, backend: { models: ['grok'], primary: 'grok' } },
    } as Parameters<typeof syncRoutingTemplates>[2])
    expect(rerouted.success, rerouted.errors.join('\n')).toBe(true)
    expect(await fs.readFile(commandPath, 'utf-8')).toContain(
      `grok ${join(installDir, '.ccg', 'engine', 'phase-guide.md')}`
    )
    expect((await fs.lstat(commandPath)).ino).toBe(linkInode)
    expect((await fs.stat(settingsPath)).mtimeMs).toBe(settingsTime)
    expect(await fs.readdir(join(installDir, '.ccg', 'backup'))).toEqual(backups)
    expect(await fs.readFile(sourcePath, 'utf-8')).toContain('{{BACKEND_PRIMARY}} ~/.claude')
    expect(await fs.readlink(join(installDir, 'hooks', 'ccg'))).toBe(join(fixture.sourceRoot, 'templates', 'hooks'))
    await expectPreservedFiles()
    const concurrent = await Promise.all([
      installLocalLinks(['go'], installDir, options),
      installLocalLinks(['go'], installDir, options),
    ])
    expect(concurrent.map((result) => result.errors)).toEqual([[], []])
    expect((await fs.readJson(join(installDir, '.ccg', 'local-source.json'))).refreshPending).toBeUndefined()
  })

  it.each([
    'native configuration',
    'foreign source',
    'foreign installation',
    'invalid inputs',
    'invalid settings',
    'unmanaged directory file',
    'symlinked parent',
  ])('preserves the existing installation before rejecting %s', async (reason) => {
    await prepareExistingInstall()
    const manifestPath = join(installDir, '.ccg', 'local-source.json')
    let input = options
    if (reason === 'native configuration') {
      input = { ...options, skillsMode: 'native', skillsProfile: [] }
    } else if (reason === 'foreign source' || reason === 'foreign installation' || reason === 'invalid inputs') {
      await fs.writeJson(manifestPath, {
        schemaVersion: 1,
        sourceRoot: reason === 'foreign source' ? join(root, 'another-checkout') : fixture.sourceRoot,
        hookConfig: { installDir: reason === 'foreign installation' ? join(root, 'other-claude') : installDir },
        inputs: reason === 'invalid inputs' ? [{ path: 'relative', mtimeMs: 1, size: 1 }] : [],
      })
    } else if (reason === 'invalid settings') {
      await fs.writeFile(join(installDir, 'settings.json'), '{invalid', 'utf-8')
    } else if (reason === 'unmanaged directory file') {
      await write(join(installDir, 'hooks', 'ccg', 'personal.js'), '// custom runtime\n')
    } else {
      await fs.move(join(installDir, 'commands'), join(root, 'external-commands'))
      await fs.symlink(join(root, 'external-commands'), join(installDir, 'commands'), 'dir')
    }
    const settings = await fs.readFile(join(installDir, 'settings.json'), 'utf-8')
    const result = await installLocalLinks(['go'], installDir, input)
    expect(result.success).toBe(false)
    expect(result.errors.length).toBeGreaterThan(0)
    expect(await fs.readFile(join(installDir, 'commands', 'ccg', 'go.md'), 'utf-8')).toBe('previous command\n')
    expect(await fs.readFile(join(installDir, 'hooks', 'ccg', 'workflow-state.js'), 'utf-8')).toBe('// previous hook\n')
    expect(await fs.readFile(join(installDir, 'settings.json'), 'utf-8')).toBe(settings)
    expect(await fs.pathExists(join(installDir, '.ccg', 'backup'))).toBe(false)
  })

  it('restores a directory when replacing its link fails and leaves an interrupted migration refreshable', async () => {
    await prepareExistingInstall()
    const hooksPath = join(installDir, 'hooks', 'ccg')
    const rename = fs.rename.bind(fs)
    let fail = true
    vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (fail && String(from).endsWith('.tmp') && to === hooksPath) {
        fail = false
        throw new Error('injected link rename failure')
      }
      await rename(from, to)
    })
    const result = await installLocalLinks(['go'], installDir, options)
    expect(result.success).toBe(false)
    expect(result.errors.join('\n')).toContain('injected link rename failure')
    expect((await fs.lstat(hooksPath)).isDirectory()).toBe(true)
    expect(await fs.readFile(join(hooksPath, 'workflow-state.js'), 'utf-8')).toBe('// previous hook\n')
    expect((await fs.readJson(join(installDir, '.ccg', 'local-source.json'))).refreshPending).toBe(true)
    vi.restoreAllMocks()
    const retried = await installWorkflows(['go'], installDir, true, options)
    expect(retried.success, retried.errors.join('\n')).toBe(true)
    expect((await fs.lstat(hooksPath)).isSymbolicLink()).toBe(true)
    expect((await fs.readJson(join(installDir, '.ccg', 'local-source.json'))).refreshPending).toBeUndefined()
  })
})

describe('local link script', () => {
  async function prepareScript(): Promise<string> {
    const script = join(fixture.sourceRoot, 'bin', 'link-local.mjs')
    await fs.ensureDir(dirname(script))
    await fs.copy(join(packageRoot, 'bin', 'link-local.mjs'), script)
    await fs.symlink(join(packageRoot, 'node_modules'), join(fixture.sourceRoot, 'node_modules'), 'dir')
    await write(
      join(fixture.sourceRoot, 'dist', 'index.mjs'),
      "import { writeFile } from 'node:fs/promises'\nimport { join } from 'node:path'\nexport async function installLocalLinks(workflows, installDir, options) { await writeFile(join(installDir, 'invocation.json'), JSON.stringify({workflows, installDir, options})); return {success:true, errors:[]}; }\n"
    )
    return script
  }

  it('reads only the requested installation configuration and calls the current checkout export', async () => {
    const script = await prepareScript()
    const execution = spawnSync(process.execPath, [script, '--install-dir', installDir], { encoding: 'utf-8' })
    expect(execution.status, execution.stderr).toBe(0)
    expect(await fs.readJson(join(installDir, 'invocation.json'))).toMatchObject({
      workflows: ['go'],
      installDir,
      options: { skillsMode: 'legacy', liteMode: false, mcpProvider: 'skip', skipBinary: true },
    })
    await fs.writeJson(join(installDir, '.ccg', 'local-source.json'), {
      schemaVersion: 1,
      sourceRoot: fixture.sourceRoot,
    })
    const refreshed = spawnSync(process.execPath, [script, '--refresh-if-linked', '--install-dir', installDir], {
      encoding: 'utf-8',
    })
    expect(refreshed.status, refreshed.stderr).toBe(0)
    expect(refreshed.stdout).toContain('Local source links refreshed')
  })

  it('propagates the global default from config and rejects an invalid value before invoking the export', async () => {
    const script = await prepareScript()
    const configPath = join(installDir, '.ccg/config.toml')
    const original = await fs.readFile(configPath, 'utf8')
    await fs.writeFile(configPath, `${original}\n[general]\ninteractionMode = "unattended"\n`)
    const installed = spawnSync(process.execPath, [script, '--install-dir', installDir], { encoding: 'utf8' })
    expect(installed.status, installed.stderr).toBe(0)
    expect((await fs.readJson(join(installDir, 'invocation.json'))).options.interactionMode).toBe('unattended')
    await fs.remove(join(installDir, 'invocation.json'))
    await fs.writeFile(configPath, `${original}\n[general]\ninteractionMode = "invalid"\n`)
    const rejected = spawnSync(process.execPath, [script, '--install-dir', installDir], { encoding: 'utf8' })
    expect(rejected.status).toBe(1)
    expect(rejected.stderr).toContain('general.interactionMode')
    expect(await fs.pathExists(join(installDir, 'invocation.json'))).toBe(false)
  })

  it('does not import a build or read config during conditional refresh without a matching manifest', async () => {
    const script = await prepareScript()
    await fs.remove(join(fixture.sourceRoot, 'dist'))
    await fs.remove(join(installDir, '.ccg', 'config.toml'))
    let execution = spawnSync(process.execPath, [script, '--refresh-if-linked', '--install-dir', installDir], {
      encoding: 'utf-8',
    })
    expect(execution.status, execution.stderr).toBe(0)
    await fs.writeJson(join(installDir, '.ccg', 'local-source.json'), {
      schemaVersion: 1,
      sourceRoot: join(root, 'foreign-checkout'),
    })
    execution = spawnSync(process.execPath, [script, '--refresh-if-linked', '--install-dir', installDir], {
      encoding: 'utf-8',
    })
    expect(execution.status, execution.stderr).toBe(0)
    expect(await fs.pathExists(join(installDir, 'invocation.json'))).toBe(false)
  })

  it('rejects malformed selection input before invoking the installer', async () => {
    const script = await prepareScript()
    await fs.writeFile(
      join(installDir, '.ccg', 'config.toml'),
      '[workflows]\ninstalled = "go"\n[routing]\nmode = "smart"\n',
      'utf-8'
    )
    const execution = spawnSync(process.execPath, [script, '--install-dir', installDir], { encoding: 'utf-8' })
    expect(execution.status).toBe(1)
    expect(execution.stderr).toContain('workflows.installed as a string array')
    expect(await fs.pathExists(join(installDir, 'invocation.json'))).toBe(false)
  })
})
