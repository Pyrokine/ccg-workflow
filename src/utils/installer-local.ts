import fs from 'fs-extra'
import { randomUUID } from 'node:crypto'
import { dirname, isAbsolute, join, relative, resolve } from 'pathe'
import type { InstallResult } from '../types'
import { readCcgConfig } from './config'
import { lstatOptional } from './installer-codex-files'
import {
  createInstallContext,
  type InstallContext,
  type InstallOptions,
  workflowInstallConfig,
} from './installer-context'
import { getAllCommandIds, getLegacyCommandIds, getWorkflowById, TASK_STATE_RUNTIME_FILES } from './installer-data'
import { readHookSettings, registerHooksInSettings } from './installer-hooks'
import { injectConfigVariables, injectHookConfig, PACKAGE_ROOT, replaceHomePathsInTemplate } from './installer-template'
import { collectInvocableSkills, collectSkills, generateCommandContent } from './skill-registry'

interface LocalSourceInput {
  path: string
  mtimeMs: number
  size: number
}

interface LocalSourceManifest {
  schemaVersion: 1
  sourceRoot: string
  hookConfig: Record<string, unknown>
  inputs: LocalSourceInput[]
  refreshPending?: boolean
}

interface LocalLink {
  path: string
  target: string
  directory?: boolean
  managedSource?: string
  content?: string
}

async function readLocalManifest(
  path: string,
  sourceRoot: string,
  installDir: string
): Promise<LocalSourceManifest | null> {
  const current = await lstatOptional(path)
  if (!current) {
    return null
  }
  if (!current.isFile() || current.isSymbolicLink()) {
    throw new Error(`Local source manifest must be a regular file: ${path}`)
  }
  const manifest = await fs.readJson(path)
  if (manifest?.schemaVersion !== 1 || typeof manifest.sourceRoot !== 'string' || !isAbsolute(manifest.sourceRoot)) {
    throw new Error(`Invalid local source manifest: ${path}`)
  }
  if (resolve(manifest.sourceRoot) !== sourceRoot) {
    throw new Error(`Local installation belongs to another source checkout: ${manifest.sourceRoot}; preserved`)
  }
  if (
    !manifest.hookConfig ||
    typeof manifest.hookConfig !== 'object' ||
    Array.isArray(manifest.hookConfig) ||
    manifest.hookConfig.installDir !== installDir ||
    !Array.isArray(manifest.inputs) ||
    !manifest.inputs.every(
      (input: LocalSourceInput) =>
        input &&
        typeof input.path === 'string' &&
        isAbsolute(input.path) &&
        Number.isFinite(input.mtimeMs) &&
        Number.isFinite(input.size)
    )
  ) {
    throw new Error(`Invalid local source manifest: ${path}`)
  }
  return manifest
}

async function assertPlainParents(installDir: string, path: string): Promise<void> {
  const rel = relative(installDir, path)
  if (rel === '..' || rel.startsWith('../') || isAbsolute(rel)) {
    throw new Error(`Local installation path escapes its target: ${path}`)
  }
  let parent = dirname(path)
  while (parent.length >= installDir.length) {
    const current = await lstatOptional(parent)
    if (current && (!current.isDirectory() || current.isSymbolicLink())) {
      throw new Error(`Local installation requires a regular directory: ${parent}; preserved`)
    }
    if (parent === installDir) {
      break
    }
    parent = dirname(parent)
  }
}

async function assertManagedDirectory(path: string, source: string): Promise<void> {
  const current = await lstatOptional(path)
  if (!current || current.isSymbolicLink() || !current.isDirectory()) {
    return
  }
  for (const entry of await fs.readdir(path, { withFileTypes: true })) {
    const installed = join(path, entry.name)
    const template = join(source, entry.name)
    const expected = await lstatOptional(template)
    if (!expected || entry.isDirectory() !== expected.isDirectory()) {
      throw new Error(`Unmanaged file in CCG directory: ${installed}; preserved`)
    }
    if (entry.isDirectory()) {
      await assertManagedDirectory(installed, template)
    }
  }
}

async function collectLocalInputs(paths: string[]): Promise<LocalSourceInput[]> {
  const inputs: LocalSourceInput[] = []
  async function visit(path: string): Promise<void> {
    const stat = await fs.lstat(path)
    if (stat.isSymbolicLink()) {
      throw new Error(`Local source input must not be a symlink: ${path}`)
    }
    inputs.push({ path, mtimeMs: stat.mtimeMs, size: stat.size })
    if (stat.isDirectory()) {
      for (const entry of (await fs.readdir(path)).sort()) {
        await visit(join(path, entry))
      }
    }
  }
  for (const path of paths) {
    await visit(path)
  }
  return inputs
}

async function writeLocalFile(path: string, content: string): Promise<void> {
  const current = await lstatOptional(path)
  if (current && (!current.isFile() || current.isSymbolicLink())) {
    throw new Error(`Local generated file must be regular: ${path}; preserved`)
  }
  if (current && (await fs.readFile(path, 'utf-8')) === content) {
    return
  }
  await fs.ensureDir(dirname(path), { mode: 0o700 })
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`
  try {
    await fs.writeFile(temporary, content, { flag: 'wx', mode: 0o600 })
    await fs.rename(temporary, path)
  } finally {
    await fs.remove(temporary)
  }
}

async function isMatchingLink(link: LocalLink): Promise<boolean> {
  const current = await lstatOptional(link.path)
  return Boolean(current?.isSymbolicLink() && resolve(dirname(link.path), await fs.readlink(link.path)) === link.target)
}

async function replaceLocalLink(link: LocalLink): Promise<void> {
  if (await isMatchingLink(link)) {
    return
  }
  await fs.ensureDir(dirname(link.path))
  const temporary = `${link.path}.${process.pid}.${randomUUID()}.tmp`
  const previous = `${temporary}.previous`
  const current = await lstatOptional(link.path)
  let moved = false
  try {
    await fs.symlink(
      link.target,
      temporary,
      link.directory ? (process.platform === 'win32' ? 'junction' : 'dir') : 'file'
    )
    if (current?.isDirectory() && !current.isSymbolicLink()) {
      await fs.rename(link.path, previous)
      moved = true
    }
    try {
      await fs.rename(temporary, link.path)
    } catch (error) {
      if (moved) {
        await fs.rename(previous, link.path)
        moved = false
      }
      throw error
    }
    if (moved) {
      await fs.remove(previous)
    }
  } finally {
    await fs.remove(temporary)
  }
}

async function planLocalLinks(ctx: InstallContext, workflowIds: string[]): Promise<LocalLink[]> {
  const links: LocalLink[] = []
  const renderedDir = join(ctx.installDir, '.ccg', 'local-source', 'rendered')
  async function markdown(source: string, destination: string, inject: boolean): Promise<void> {
    const original = await fs.readFile(source, 'utf-8')
    const content = replaceHomePathsInTemplate(
      inject ? injectConfigVariables(original, ctx.config) : original,
      ctx.installDir
    )
    links.push({
      path: join(ctx.installDir, destination),
      target: content === original ? source : join(renderedDir, destination),
      ...(content !== original ? { content } : {}),
    })
  }
  async function markdownDirectory(source: string, destination: string, inject: boolean): Promise<void> {
    for (const entry of (await fs.readdir(source, { withFileTypes: true })).sort((a, b) =>
      a.name.localeCompare(b.name)
    )) {
      if (entry.isFile() && entry.name.endsWith('.md')) {
        await markdown(join(source, entry.name), join(destination, entry.name), inject)
      }
    }
  }
  const legacyIds = new Set(getLegacyCommandIds())
  for (const id of [...new Set(workflowIds)]) {
    const workflow = getWorkflowById(id)
    if (!workflow) {
      throw new Error(`Unknown workflow: ${id}`)
    }
    for (const command of workflow.commands) {
      await markdown(
        join(ctx.templateDir, legacyIds.has(id) ? 'commands-legacy' : 'commands', `${command}.md`),
        join('commands', 'ccg', `${command}.md`),
        true
      )
      ctx.result.installedCommands.push(command)
    }
  }
  await markdownDirectory(join(ctx.templateDir, 'commands', 'agents'), join('agents', 'ccg'), true)
  await markdownDirectory(join(ctx.templateDir, 'engine'), join('.ccg', 'engine'), true)
  await markdownDirectory(join(ctx.templateDir, 'engine', 'strategies'), join('.ccg', 'engine', 'strategies'), true)
  for (const model of new Set([
    ...ctx.config.routing.frontend.models,
    ...ctx.config.routing.backend.models,
    'claude',
  ])) {
    const before = links.length
    await markdownDirectory(join(ctx.templateDir, 'prompts', model), join('.ccg', 'prompts', model), false)
    ctx.result.installedPrompts.push(
      ...links.slice(before).map((link) => `${model}/${link.path.split('/').at(-1)!.slice(0, -3)}`)
    )
  }
  await markdownDirectory(join(ctx.templateDir, 'rules'), 'rules', false)
  ctx.result.installedRules = links.some((link) => dirname(link.path) === join(ctx.installDir, 'rules'))

  const skillsDir = join(ctx.templateDir, 'skills')
  const skillsView = join(ctx.installDir, '.ccg', 'local-source', 'skills')
  for (const entry of await fs.readdir(skillsDir, { withFileTypes: true })) {
    if (entry.name === 'domains') {
      for (const domain of await fs.readdir(join(skillsDir, 'domains'), { withFileTypes: true })) {
        if (domain.name !== 'security') {
          links.push({
            path: join(skillsView, 'domains', domain.name),
            target: join(skillsDir, 'domains', domain.name),
            directory: domain.isDirectory(),
          })
        }
      }
    } else {
      links.push({
        path: join(skillsView, entry.name),
        target: join(skillsDir, entry.name),
        directory: entry.isDirectory(),
      })
    }
  }
  const visibleSkill = (relPath: string): boolean =>
    relPath !== 'domains/security' && !relPath.startsWith('domains/security/')
  const commandNames = new Set(getAllCommandIds())
  const skills = collectInvocableSkills(skillsDir).filter(
    (skill) =>
      visibleSkill(skill.relPath) &&
      !commandNames.has(skill.name) &&
      !(ctx.config.skipImpeccable && skill.category === 'impeccable')
  )
  for (const skill of skills) {
    const destination = join('commands', 'ccg', `${skill.name}.md`)
    links.push({
      path: join(ctx.installDir, destination),
      target: join(renderedDir, destination),
      content: `${generateCommandContent(skill, join(ctx.installDir, 'skills', 'ccg'))}\n`,
    })
    ctx.result.installedCommands.push(skill.name)
  }
  ctx.result.installedSkills = collectSkills(skillsDir).filter(
    (skill) => skill.relPath && visibleSkill(skill.relPath)
  ).length
  ctx.result.installedSkillCommands = skills.length
  links.push(
    { path: join(ctx.installDir, 'hooks', 'ccg'), target: join(ctx.templateDir, 'hooks'), directory: true },
    { path: join(ctx.installDir, 'skills', 'ccg'), target: skillsView, directory: true, managedSource: skillsDir }
  )
  return links
}

async function backupLocalTargets(ctx: InstallContext, links: LocalLink[], initial: boolean): Promise<void> {
  const paths: string[] = []
  const renderedDir = join(ctx.installDir, '.ccg', 'local-source', 'rendered')
  for (const link of links) {
    const current = await lstatOptional(link.path)
    if (!current || (await isMatchingLink(link))) {
      continue
    }
    if (!initial && current.isSymbolicLink()) {
      const target = resolve(dirname(link.path), await fs.readlink(link.path))
      if (target.startsWith(`${ctx.templateDir}/`) || target.startsWith(`${renderedDir}/`)) {
        continue
      }
    }
    paths.push(link.path)
  }
  const settingsPath = join(ctx.installDir, 'settings.json')
  if (initial && (await lstatOptional(settingsPath))) {
    paths.push(settingsPath)
  }
  if (!paths.length) {
    return
  }
  const backupRoot = join(ctx.installDir, '.ccg', 'backup', `local-source-${Date.now()}-${randomUUID()}`)
  await fs.ensureDir(backupRoot, { mode: 0o700 })
  await fs.chmod(backupRoot, 0o700)
  ctx.result.backupPath = backupRoot
  ctx.result.backedUpFiles = []
  for (const path of paths) {
    const destination = join(backupRoot, relative(ctx.installDir, path))
    await fs.ensureDir(dirname(destination), { mode: 0o700 })
    await fs.copy(path, destination, { dereference: false, overwrite: false, errorOnExist: true })
    ctx.result.backedUpFiles.push(destination)
  }
}

/** Link a Claude legacy installation to this checkout without writing through source links. */
export async function installLocalLinks(
  workflowIds: string[],
  installDir: string,
  config?: InstallOptions
): Promise<InstallResult> {
  installDir = resolve(installDir)
  const sourceRoot = resolve(PACKAGE_ROOT)
  const ctx = createInstallContext(
    installDir,
    true,
    workflowInstallConfig({ ...config, skipBinary: true }),
    join(installDir, 'commands', 'ccg')
  )
  const manifestPath = join(installDir, '.ccg', 'local-source.json')
  try {
    if (
      installDir === sourceRoot ||
      installDir.startsWith(`${sourceRoot}/`) ||
      sourceRoot.startsWith(`${installDir}/`)
    ) {
      throw new Error('Source checkout and installation directories must not overlap')
    }
    await assertPlainParents(installDir, manifestPath)
    const previous = await readLocalManifest(manifestPath, sourceRoot, installDir)
    const saved = await readCcgConfig(join(installDir, '.ccg', 'config.toml'))
    ctx.config.interactionMode ??= saved?.general?.interactionMode
    if (ctx.config.skillsMode === 'native' || ctx.config.skillsProfile !== undefined) {
      throw new Error('Local source links support the Claude legacy Skills installation only; preserved')
    }
    const nativeManifestPath = join(installDir, '.ccg-skills', 'manifest.json')
    if (await fs.pathExists(nativeManifestPath)) {
      const native = await fs.readJson(nativeManifestPath)
      if (!Array.isArray(native?.skills) || native.skills.length) {
        throw new Error('Installed native Skills must be handled before linking a legacy installation; preserved')
      }
    }
    const settingsPath = join(installDir, 'settings.json')
    const settingsStat = await lstatOptional(settingsPath)
    if (settingsStat && (!settingsStat.isFile() || settingsStat.isSymbolicLink())) {
      throw new Error('settings.json must be a regular file; preserved')
    }
    if (!(await readHookSettings(ctx))) {
      return ctx.result
    }
    for (const directory of ['hooks', 'skills']) {
      const boundary = await fs.readJson(join(ctx.templateDir, directory, 'package.json'))
      if (boundary?.type !== 'commonjs') {
        throw new Error(`Local ${directory} source requires a CommonJS package boundary`)
      }
    }
    for (const file of [
      ...TASK_STATE_RUNTIME_FILES,
      'workflow-state.js',
      'session-start.js',
      'subagent-context.js',
      'skill-router.js',
    ]) {
      if (!(await fs.stat(join(ctx.templateDir, 'hooks', file))).isFile()) {
        throw new Error(`Required Hook source is not a file: ${file}`)
      }
    }
    const inputPaths = ['commands', 'commands-legacy', 'engine', 'hooks', 'skills', 'prompts', 'rules'].map((path) =>
      join(ctx.templateDir, path)
    )
    inputPaths.push(join(sourceRoot, 'dist', 'index.mjs'))
    const configPath = join(installDir, '.ccg', 'config.toml')
    if (await fs.pathExists(configPath)) {
      inputPaths.push(configPath)
    }
    const inputs = await collectLocalInputs(inputPaths)
    const links = await planLocalLinks(ctx, workflowIds)
    for (const link of links) {
      await assertPlainParents(installDir, link.path)
      if (link.directory) {
        await assertManagedDirectory(link.path, link.managedSource ?? link.target)
      }
      if (link.content !== undefined) {
        await assertPlainParents(installDir, link.target)
        const rendered = await lstatOptional(link.target)
        if (rendered && (!rendered.isFile() || rendered.isSymbolicLink())) {
          throw new Error(`Local generated file must be regular: ${link.target}; preserved`)
        }
      }
    }
    const skillsView = join(installDir, '.ccg', 'local-source', 'skills')
    await assertPlainParents(installDir, join(skillsView, 'domains', 'entry'))
    if (await lstatOptional(join(skillsView, 'domains', 'security'))) {
      throw new Error('Local legacy Skills view contains an excluded security directory; preserved')
    }
    await assertPlainParents(installDir, join(installDir, '.ccg', 'backup', 'entry'))
    await backupLocalTargets(ctx, links, !previous)
    await fs.ensureDir(join(installDir, '.ccg', 'local-source'), { mode: 0o700 })
    await fs.chmod(join(installDir, '.ccg', 'local-source'), 0o700)
    await fs.ensureDir(join(installDir, '.ccg', 'local-source', 'skills', 'domains'), { mode: 0o700 })
    for (const link of links) {
      if (link.content !== undefined) {
        await writeLocalFile(link.target, link.content)
      }
    }
    const manifest: LocalSourceManifest = {
      schemaVersion: 1,
      sourceRoot,
      hookConfig: JSON.parse(JSON.parse(injectHookConfig("'{{HOOK_CONFIG_JSON}}'", ctx.config, installDir))),
      inputs,
    }
    // Keep interrupted migrations on the local refresh path before exposing any source links.
    await writeLocalFile(manifestPath, `${JSON.stringify({ ...manifest, refreshPending: true }, null, 2)}\n`)
    for (const link of links) {
      await replaceLocalLink(link)
    }
    await registerHooksInSettings(ctx)
    if (ctx.result.success) {
      await writeLocalFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
    }
  } catch (error) {
    ctx.result.success = false
    ctx.result.errors.push(
      `Local source installation failed: ${error instanceof Error ? error.message : String(error)}`
    )
  }
  return ctx.result
}
