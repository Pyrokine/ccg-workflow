import ansis from 'ansis'
import cac, { type CAC } from 'cac'
import { homedir } from 'node:os'
import { join } from 'pathe'
import { version } from '../package.json'
import { configMcp } from './commands/config-mcp'
import { diagnoseMcp, fixMcp } from './commands/diagnose-mcp'
import { doctor, status } from './commands/doctor'
import { init } from './commands/init'
import { showMainMenu } from './commands/menu'
import { registerSkillCommands } from './commands/skills'
import { update } from './commands/update'
import { i18n, initI18n } from './i18n'
import type { CliOptions } from './types'
import { readCcgConfig } from './utils/config'
import { installCodexMode, uninstallCodexMode, uninstallWorkflows } from './utils/installer'
import { findDshProfiles, installDshPlugin, uninstallDshPlugin } from './utils/installer-dsh'

type HelpSection = { title?: string; body: string }

function customizeHelp(sections: HelpSection[]): HelpSection[] {
  sections.unshift({
    title: '',
    body: ansis.cyan.bold(`CCG - Claude Code + GPT + Grok v${version}`),
  })
  appendHelpCommands(sections)
  appendHelpOptions(sections)
  appendHelpExamples(sections)

  return sections
}

export async function runCli(argv: string[] = process.argv): Promise<void> {
  const cli = cac('ccg')
  await setupCommands(cli)
  try {
    cli.parse(argv, { run: false })
    await cli.runMatchedCommand()
  } catch (error) {
    if (!(error instanceof Error) || error.name !== 'CACError') {
      throw error
    }
    const unknown = !cli.matchedCommandName && cli.args.length > 0 && error.message.startsWith('Unused args:')
    const message = unknown ? i18n.t('common:unknownSubcommand', { subcommand: cli.args[0] }) : error.message
    console.error(ansis.red(message))
    console.error(ansis.gray(`ccg --help  ${i18n.t('cli:help.optionDescriptions.displayHelp')}`))
    process.exitCode = 1
  }
}

async function setupCommands(cli: CAC): Promise<void> {
  try {
    const config = await readCcgConfig()
    const defaultLang = config?.general?.language || 'zh-CN'
    await initI18n(defaultLang)
  } catch {
    await initI18n('zh-CN')
  }

  registerSkillCommands(cli)
  registerMenuCommand(cli)
  registerInitCommand(cli)
  registerUpdateCommand(cli)
  registerMcpDiagnosticCommands(cli)
  registerConfigCommand(cli)
  registerHealthCommands(cli)
  registerOrchestratorCommands(cli)
  registerUninstallCommand(cli)

  cli.help((sections) => customizeHelp(sections))
  cli.version(version)
}

function appendHelpCommands(sections: HelpSection[]): void {
  sections.push({
    title: ansis.yellow(i18n.t('cli:help.commands')),
    body: [
      `  ${ansis.cyan('ccg')} | ${ansis.cyan('ccg menu')}   ${i18n.t('cli:help.commandDescriptions.showMenu')}`,
      `  ${ansis.cyan('ccg init')} | ${ansis.cyan('i')}     ${i18n.t('cli:help.commandDescriptions.initConfig')}`,
      `  ${ansis.cyan('ccg update')}       ${i18n.t('menu:options.update')}`,
      `  ${ansis.cyan('ccg config mcp')}   ${i18n.t('cli:help.commandDescriptions.configMcp')}`,
      `  ${ansis.cyan('ccg diagnose-mcp')} ${i18n.t('cli:help.commandDescriptions.diagnoseMcp')}`,
      `  ${ansis.cyan('ccg fix-mcp')}      ${i18n.t('cli:help.commandDescriptions.fixMcp')}`,
      `  ${ansis.cyan('ccg doctor')}       Check installation health`,
      `  ${ansis.cyan('ccg status')}       Show installation overview`,
      `  ${ansis.cyan('ccg skills')}       List, install, update or remove native skills`,
      `  ${ansis.cyan('ccg codex-mode')}   Install or uninstall Codex-led mode`,
      `  ${ansis.cyan('ccg dsh')}          Install CCG into DeepSeek Harness`,
      `  ${ansis.cyan('ccg uninstall')}    Uninstall CCG without prompts`,
      '',
      ansis.gray(`  ${i18n.t('cli:help.shortcuts')}`),
      `  ${ansis.cyan('ccg i')}            ${i18n.t('cli:help.shortcutDescriptions.quickInit')}`,
    ].join('\n'),
  })
}

function appendHelpOptions(sections: HelpSection[]): void {
  sections.push({
    title: ansis.yellow(i18n.t('cli:help.options')),
    body: [
      `  ${ansis.green('--lang, -l')} <lang>         ` +
        `${i18n.t('cli:help.optionDescriptions.displayLanguage')} (zh-CN, en)`,
      `  ${ansis.green('--force, -f')}               ${i18n.t('cli:help.optionDescriptions.forceOverwrite')}`,
      `  ${ansis.green('--help, -h')}                ${i18n.t('cli:help.optionDescriptions.displayHelp')}`,
      `  ${ansis.green('--version, -v')}             ${i18n.t('cli:help.optionDescriptions.displayVersion')}`,
      '',
      ansis.gray(`  ${i18n.t('cli:help.nonInteractiveMode')}`),
      `  ${ansis.green('--skip-prompt, -s')}         ${i18n.t('cli:help.optionDescriptions.skipAllPrompts')}`,
      `  ${ansis.green('--frontend, -F')} <models>   ${i18n.t('cli:help.optionDescriptions.frontendModels')}`,
      `  ${ansis.green('--backend, -B')} <models>    ${i18n.t('cli:help.optionDescriptions.backendModels')}`,
      `  ${ansis.green('--mode, -m')} <mode>         ${i18n.t('cli:help.optionDescriptions.collaborationMode')}`,
      `  ${ansis.green('--workflows, -w')} <list>    ${i18n.t('cli:help.optionDescriptions.workflows')}`,
      `  ${ansis.green('--install-dir, -d')} <path>  ${i18n.t('cli:help.optionDescriptions.installDir')}`,
    ].join('\n'),
  })
}

function appendHelpExamples(sections: HelpSection[]): void {
  sections.push({
    title: ansis.yellow(i18n.t('cli:help.examples')),
    body: [
      ansis.gray(`  # ${i18n.t('cli:help.exampleDescriptions.showInteractiveMenu')}`),
      `  ${ansis.cyan('npx ccg')}`,
      '',
      ansis.gray(`  # ${i18n.t('cli:help.exampleDescriptions.runFullInitialization')}`),
      `  ${ansis.cyan('npx ccg init')}`,
      `  ${ansis.cyan('npx ccg i')}`,
      '',
      ansis.gray(`  # ${i18n.t('cli:help.exampleDescriptions.customModels')}`),
      `  ${ansis.cyan('npx ccg i --frontend claude --backend claude')}`,
      '',
      ansis.gray(`  # ${i18n.t('cli:help.exampleDescriptions.parallelMode')}`),
      `  ${ansis.cyan('npx ccg i --mode parallel')}`,
      '',
    ].join('\n'),
  })
}

async function handleCodexAction(action: string): Promise<void> {
  if (action === 'install') {
    const result = await installCodexMode()
    if (result.success) {
      console.log(ansis.green('✓ Codex mode installed'))
      console.log(result.message)
    } else {
      console.error(ansis.red(`✗ ${result.message}`))
      process.exitCode = 1
    }
    return
  }

  if (action === 'uninstall') {
    const result = await uninstallCodexMode()
    if (result.success) {
      console.log(ansis.green('✓ Codex mode uninstalled'))
      if (result.removed.length > 0) {
        console.log(ansis.gray(`  Removed: ${result.removed.join(', ')}`))
      }
    } else {
      console.error(ansis.red('✗ Codex mode uninstall failed'))
      process.exitCode = 1
    }
    return
  }

  console.error(ansis.red(`Unknown action: ${action}`))
  console.log(ansis.gray('Usage: ccg codex-mode <install|uninstall>'))
  process.exitCode = 1
}

async function listDshProfiles(): Promise<void> {
  const found = await findDshProfiles()
  if (found.length === 0) {
    console.log(ansis.yellow('No DeepSeek Harness profile found'))
    return
  }
  for (const profile of found) {
    console.log(
      `  ${profile.installed ? ansis.green('✓') : ansis.gray('○')} ${profile.name} ${ansis.gray(profile.dir)}`
    )
  }
  return
}

async function installDshProfiles(profiles?: string[]): Promise<void> {
  const result = await installDshPlugin({ profiles })
  if (result.success) {
    console.log(ansis.green(`✓ dsh-ccg installed into: ${result.profiles.join(', ')}`))
    console.log(ansis.gray('  Restart dsh to load it, then configure the model tiers in Settings › Plugins › CCG'))
  } else {
    console.error(ansis.red(`✗ ${result.message ?? 'Installation failed'}`))
    process.exitCode = 1
  }
  for (const warning of result.warnings) {
    console.warn(ansis.yellow(`  ! ${warning}`))
  }
  return
}

async function removeDshProfiles(profiles?: string[]): Promise<void> {
  if (profiles !== undefined) {
    console.error(ansis.red('--profile is only supported with `ccg dsh install`'))
    process.exitCode = 1
    return
  }
  const result = await uninstallDshPlugin()
  if (result.success) {
    console.log(ansis.green(`✓ dsh-ccg removed from: ${result.profiles.join(', ') || '(no profile carried it)'}`))
  } else {
    console.error(ansis.red(`✗ ${result.message ?? 'Uninstall failed'}`))
    process.exitCode = 1
  }
  for (const warning of result.warnings) {
    console.warn(ansis.yellow(`  ! ${warning}`))
  }
  return
}

async function handleDshAction(action = 'install', options: { profile?: string | string[] }): Promise<void> {
  const profiles =
    options.profile === undefined ? undefined : Array.isArray(options.profile) ? options.profile : [options.profile]

  if (action === 'list') {
    await listDshProfiles()
    return
  }

  if (action === 'install') {
    await installDshProfiles(profiles)
    return
  }

  if (action === 'uninstall') {
    await removeDshProfiles(profiles)
    return
  }

  console.error(ansis.red(`Unknown action: ${action}`))
  console.log(ansis.gray('Usage: ccg dsh <install|uninstall|list> [--profile <name>]'))
  process.exitCode = 1
}

function registerMenuCommand(cli: CAC): void {
  cli
    .command('', i18n.t('cli:help.commandDescriptions.showMenu'))
    .alias('menu')
    .option('--lang, -l <lang>', `${i18n.t('cli:help.optionDescriptions.displayLanguage')} (zh-CN, en)`)
    .action(async (options: CliOptions) => {
      if (options.lang) {
        await initI18n(options.lang)
      }
      await showMainMenu()
    })
}

function registerInitCommand(cli: CAC): void {
  cli
    .command('init', i18n.t('cli:help.commandDescriptions.initConfig'))
    .alias('i')
    .option('--lang, -l <lang>', `${i18n.t('cli:help.optionDescriptions.displayLanguage')} (zh-CN, en)`)
    .option('--force, -f', i18n.t('cli:help.optionDescriptions.forceOverwrite'))
    .option('--skip-prompt, -s', i18n.t('cli:help.optionDescriptions.skipAllPrompts'))
    .option('--skip-mcp', 'Skip MCP configuration (used during update)')
    .option('--frontend, -F <models>', i18n.t('cli:help.optionDescriptions.frontendModels'))
    .option('--backend, -B <models>', i18n.t('cli:help.optionDescriptions.backendModels'))
    .option('--mode, -m <mode>', i18n.t('cli:help.optionDescriptions.collaborationMode'))
    .option('--workflows, -w <workflows>', i18n.t('cli:help.optionDescriptions.workflows'))
    .option('--skills <names>', 'Native skills: comma-separated names, all, or none')
    .option('--install-dir, -d <path>', i18n.t('cli:help.optionDescriptions.installDir'))
    .action(async (options: CliOptions) => {
      if (options.lang) {
        await initI18n(options.lang)
      }
      await init(options)
    })
}

function registerUpdateCommand(cli: CAC): void {
  cli.command('update', i18n.t('menu:options.update')).action(async () => {
    if (!process.stdin.isTTY) {
      console.error(ansis.red(`${i18n.t('update:runInNewTerminal')} ccg update`))
      process.exitCode = 1
      return
    }
    await update()
  })
}

function registerMcpDiagnosticCommands(cli: CAC): void {
  cli.command('diagnose-mcp', i18n.t('cli:help.commandDescriptions.diagnoseMcp')).action(async () => {
    await diagnoseMcp()
  })
  cli.command('fix-mcp', i18n.t('cli:help.commandDescriptions.fixMcp')).action(async () => {
    await fixMcp()
  })
}

function registerHealthCommands(cli: CAC): void {
  cli
    .command('doctor', 'Check CCG installation health')
    .option('--json', 'Print machine-readable diagnostic report')
    .action(async (options: { json?: boolean }) => {
      await doctor(options)
    })
  cli.command('status', 'Show CCG installation status').action(async () => {
    await status()
  })
}

function registerConfigCommand(cli: CAC): void {
  cli
    .command('config <subcommand>', i18n.t('cli:help.commandDescriptions.configMcp'))
    .action(async (subcommand: string) => {
      if (subcommand === 'mcp') {
        await configMcp()
      } else {
        console.error(ansis.red(i18n.t('common:unknownSubcommand', { subcommand })))
        console.error(ansis.gray(i18n.t('common:availableSubcommands', { list: 'mcp' })))
        process.exitCode = 1
      }
    })
}

function registerOrchestratorCommands(cli: CAC): void {
  cli.command('codex-mode <action>', 'Install or uninstall Codex-led mode').action(handleCodexAction)
  cli
    .command('dsh [action]', 'Install or uninstall CCG for DeepSeek Harness')
    .option('--profile <name>', 'Install only into this profile; repeat to select multiple profiles')
    .action(handleDshAction)
}

function registerUninstallCommand(cli: CAC): void {
  cli.command('uninstall', 'Uninstall CCG from ~/.claude without prompts').action(async () => {
    const result = await uninstallWorkflows(join(homedir(), '.claude'))
    if (result.success) {
      console.log(ansis.green('✓ CCG uninstalled'))
      if (result.removedCommands.length > 0) {
        console.log(ansis.gray(`  Commands: ${result.removedCommands.length} removed`))
      }
      if (result.removedHooks) {
        console.log(ansis.gray('  Hooks: removed'))
      }
      if (result.removedBin) {
        console.log(ansis.gray('  Binary: removed'))
      }
      return
    }

    console.error(ansis.red('✗ Uninstall failed'))
    for (const error of result.errors) {
      console.error(ansis.gray(`  ${error}`))
    }
    process.exitCode = 1
  })
}
