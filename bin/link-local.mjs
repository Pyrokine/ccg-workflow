#!/usr/bin/env node
import console from 'node:console'
import { lstat, readFile } from 'node:fs/promises'
import process from 'node:process'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parse } from 'smol-toml'

const sourceRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function installationOptions(config) {
  const section = (name) => {
    const value = config[name]
    if (value !== undefined && (!value || typeof value !== 'object' || Array.isArray(value))) {
      throw new Error(`Invalid config.toml section: ${name}`)
    }
    return value ?? {}
  }
  const workflows = section('workflows').installed
  if (!Array.isArray(workflows) || !workflows.every((id) => typeof id === 'string')) {
    throw new Error('config.toml must contain workflows.installed as a string array')
  }
  const routing = section('routing')
  if (!config.routing) {
    throw new Error('config.toml must contain the existing routing configuration')
  }
  const interactionMode = section('general').interactionMode
  if (interactionMode !== undefined && !['interactive', 'unattended'].includes(interactionMode)) {
    throw new Error('Invalid config.toml general.interactionMode: expected interactive or unattended')
  }
  const performance = section('performance')
  for (const name of ['liteMode', 'skipImpeccable']) {
    if (performance[name] !== undefined && typeof performance[name] !== 'boolean') {
      throw new Error(`Invalid config.toml performance.${name}`)
    }
  }
  if (performance.skillsMode !== undefined && !['legacy', 'native'].includes(performance.skillsMode)) {
    throw new Error('Invalid config.toml performance.skillsMode')
  }
  if (
    performance.skillsProfile !== undefined &&
    (!Array.isArray(performance.skillsProfile) || !performance.skillsProfile.every((name) => typeof name === 'string'))
  ) {
    throw new Error('Invalid config.toml performance.skillsProfile')
  }
  const mcpProvider = section('mcp').provider
  if (mcpProvider !== undefined && typeof mcpProvider !== 'string') {
    throw new Error('Invalid config.toml mcp.provider')
  }
  return {
    workflows,
    options: {
      routing,
      interactionMode,
      liteMode: performance.liteMode,
      skipImpeccable: performance.skipImpeccable,
      skillsMode: performance.skillsMode,
      skillsProfile: performance.skillsProfile,
      mcpProvider,
      skipBinary: true,
    },
  }
}

async function main() {
  let installDir = join(homedir(), '.claude')
  let refresh = false
  const args = process.argv.slice(2)
  for (let index = 0; index < args.length; ++index) {
    if (args[index] === '--refresh-if-linked') {
      refresh = true
    } else if (args[index] === '--install-dir' && args[index + 1] && !args[index + 1].startsWith('--')) {
      installDir = args[++index]
    } else {
      throw new Error(`Unknown or incomplete argument: ${args[index]}`)
    }
  }
  installDir = resolve(installDir)
  if (refresh) {
    const manifestPath = join(installDir, '.ccg', 'local-source.json')
    let current
    try {
      current = await lstat(manifestPath)
    } catch (error) {
      if (error.code === 'ENOENT') {
        return
      }
      throw error
    }
    if (!current.isFile() || current.isSymbolicLink()) {
      throw new Error('Local source manifest must be a regular file; preserved')
    }
    const manifest = JSON.parse(await readFile(manifestPath, 'utf-8'))
    if (typeof manifest?.sourceRoot !== 'string' || !isAbsolute(manifest.sourceRoot)) {
      throw new Error('Invalid local source manifest; preserved')
    }
    if (resolve(manifest.sourceRoot) !== sourceRoot) {
      return
    }
  }
  const configPath = join(installDir, '.ccg', 'config.toml')
  const { workflows, options } = installationOptions(parse(await readFile(configPath, 'utf-8')))
  const { installLocalLinks } = await import(pathToFileURL(join(sourceRoot, 'dist', 'index.mjs')).href)
  if (typeof installLocalLinks !== 'function') {
    throw new Error('Build this checkout before installing local source links')
  }
  const result = await installLocalLinks(workflows, installDir, options)
  if (!result.success) {
    throw new Error(result.errors.join('\n'))
  }
  console.log(`[CCG] Local source links ${refresh ? 'refreshed' : 'installed'}: ${installDir}`)
}

try {
  await main()
} catch (error) {
  console.error(`[CCG] Local source linking failed: ${error.message}`)
  process.exitCode = 1
}
