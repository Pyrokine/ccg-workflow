// 支持的语言
export type SupportedLang = 'zh-CN' | 'en'

// 模型类型
export type ModelType = 'codex' | 'claude' | 'antigravity' | 'grok' | 'kimi' | 'opencode'

// 协作模式
export type CollaborationMode = 'parallel' | 'smart' | 'sequential'

// 路由策略
export type RoutingStrategy = 'parallel' | 'fallback' | 'round-robin'

export type ReviewProfileId = 'gpt' | 'grok'

export type ReviewEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max'

export interface ReviewProfile {
  id: ReviewProfileId
  model?: string
  effort?: ReviewEffort
}

// 模型路由配置
export interface ModelRouting {
  frontend: {
    models: ModelType[]
    primary: ModelType
    strategy: RoutingStrategy
  }
  backend: {
    models: ModelType[]
    primary: ModelType
    strategy: RoutingStrategy
  }
  review: {
    profiles: ReviewProfile[]
    strategy: 'parallel' | 'fallback' | 'single'
  }
  proxy?: {
    models: Extract<ModelType, 'antigravity'>[]
    http: string
    https: string
  }
  grokModel?: string
  kimiModel?: string
  opencodeModel?: string
  mode: CollaborationMode
}

// CCG 配置
export interface CcgConfig {
  general: {
    version: string
    language: SupportedLang
    createdAt: string
    interactionMode?: 'interactive' | 'unattended'
  }
  routing: ModelRouting
  workflows: {
    installed: string[]
  }
  paths: {
    commands: string
    prompts: string
    backup: string
  }
  mcp: {
    provider: string
    setup_url: string
  }
  performance?: {
    liteMode?: boolean // 轻量模式：禁用 Web UI，更快响应
    skipImpeccable?: boolean // 跳过 frontend-design 及 Impeccable playbook 安装
    skillsProfile?: string[] // undefined = 兼容安装，[] = 不启用可选原生 Skills
    skillsMode?: 'legacy' | 'native' // 显式 legacy 优先于旧的 native manifest
  }
}

// 工作流定义
export interface WorkflowConfig {
  id: string
  name: string
  nameEn: string
  category: string
  commands: string[]
  defaultSelected: boolean
  order: number
  description?: string
  descriptionEn?: string
}

// 初始化选项
export interface InitOptions {
  lang?: SupportedLang
  skipPrompt?: boolean
  skipMcp?: boolean // 更新时跳过 MCP 配置
  force?: boolean
  // 非交互模式参数
  frontend?: string
  backend?: string
  mode?: CollaborationMode
  workflows?: string
  installDir?: string
  skills?: string // all / none / 逗号分隔的原生 Skill 名称
}

// 安装结果
export interface InstallResult {
  success: boolean
  installedCommands: string[]
  installedPrompts: string[]
  installedSkills?: number
  installedSkillCommands?: number
  installedRules?: boolean
  errors: string[]
  configPath: string
  binPath?: string
  binInstalled?: boolean
  binChecksum?: 'verified' | 'unverified'
  backupPath?: string
  backedUpFiles?: string[]
}

// ace-tool 配置
export interface AceToolConfig {
  baseUrl: string
  token: string
}

// fast-context (Windsurf Fast Context) 配置
export interface FastContextConfig {
  apiKey?: string // WINDSURF_API_KEY (本地装 Windsurf 登录后可自动提取)
  includeSnippets?: boolean // FC_INCLUDE_SNIPPETS — true 返回完整代码片段
}

// Re-export CLI types
export * from './cli'
