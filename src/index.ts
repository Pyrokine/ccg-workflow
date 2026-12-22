// CCG - Claude + Codex + Antigravity Multi-Model Collaboration System
export * from './types'
export { doctor, status } from './commands/doctor'
export { init } from './commands/init'
export { showMainMenu } from './commands/menu'
export { update } from './commands/update'
export { i18n, initI18n, changeLanguage } from './i18n'
export {
  readCcgConfig,
  writeCcgConfig,
  createDefaultConfig,
  createDefaultRouting,
  getCcgDir,
  getConfigPath,
} from './utils/config'
export {
  SPONSORS,
  configureAllSponsorsForCodex,
  configureApiMartForCodex,
  configurePackyCodeForCodex,
  configureSponsorForCodex,
  getSponsor,
  getWorkflowConfigs,
  getWorkflowById,
  installWorkflows,
  installLocalLinks,
  syncRoutingTemplates,
  installAceTool,
  installAceToolRs,
  installCodexMode,
  removeAllSponsorsFromCodex,
  removeApiMartFromCodex,
  removePackyCodeFromCodex,
  removeSponsorFromCodex,
  uninstallCodexMode,
  uninstallWorkflows,
  uninstallAceTool,
} from './utils/installer'
export type {
  CodexApiResult,
  CodexProviderSpec,
  CodexProviderStatus,
  CodexSponsorResult,
  CodexSponsorsResult,
  SponsorGateway,
} from './utils/installer'
export {
  DSH_PLUGIN_NAME,
  defaultDshHome,
  dshPluginDir,
  findDshProfiles,
  hasDshHome,
  installDshPlugin,
  uninstallDshPlugin,
} from './utils/installer-dsh'
export { migrateToV1_4_0, needsMigration } from './utils/migration'
export { getCurrentVersion, getLatestVersion, checkForUpdates, compareVersions } from './utils/version'
export { collectDoctorReport } from './utils/doctor-checks'
export type { DoctorReport, DoctorDependencies, DoctorCheck } from './utils/doctor-checks'
export {
  getSkillCatalog,
  listSkills,
  installedNames,
  installSkills,
  updateSkills,
  removeSkills,
  syncSkills,
  resolveSkillPaths,
} from './utils/skill-manager'
export type { SkillManagerOptions, SkillTarget, SkillListEntry } from './utils/skill-manager'
