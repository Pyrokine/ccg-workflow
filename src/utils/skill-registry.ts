/**
 * Skill Registry — SKILL.md frontmatter 驱动的技能发现与命令生成
 *
 * 移植自 code-abyss skill-registry.js，TypeScript 化。
 * 核心功能：
 * 1. 递归扫描 templates/skills/ 下所有 SKILL.md
 * 2. 解析 frontmatter 提取 name/description/user-invocable 等元数据
 * 3. 为 user-invocable=true 的技能自动生成 slash commands
 */

import fs from 'fs-extra'
import { join, relative, sep } from 'pathe'
import { parse } from 'yaml'

// ═══════════════════════════════════════════════════════
// Types
// ═══════════════════════════════════════════════════════

export type SkillCategory = 'tool' | 'domain' | 'orchestration' | 'impeccable' | 'root'
export type SkillRuntimeType = 'scripted' | 'knowledge'

export interface SkillMeta {
  /** kebab-case slug, e.g. 'red-team' */
  name: string
  /** Human-readable description */
  description: string
  /** Whether to auto-generate a slash command */
  userInvocable: boolean
  /** Allowed Claude tools for this skill */
  allowedTools: string[]
  /** Argument hint shown to user, e.g. '[target]' */
  argumentHint: string
  /** Optional aliases for the skill name */
  aliases: string[]
  /** Inferred from directory: tool/domain/orchestration/impeccable/root */
  category: SkillCategory
  /** scripted (has scripts/) or knowledge (no scripts) */
  runtimeType: SkillRuntimeType
  /** Relative path from skills root, e.g. 'domains/security' */
  relPath: string
  /** Absolute path to the SKILL.md file */
  skillPath: string
  /** Absolute path to the script .js file (if scripted) */
  scriptPath: string | null
}

// ═══════════════════════════════════════════════════════
// Constants
// ═══════════════════════════════════════════════════════

const DEFAULT_ALLOWED_TOOLS = ['Read']
const NAME_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const TOOL_NAME_RE = /^[A-Z][A-Za-z0-9]*$/
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const SKIP_NAMES = new Set(['__pycache__', '.DS_Store', 'Thumbs.db', '.git', 'node_modules', 'scripts', 'agents'])
const NATIVE_SKIP_NAMES = new Set([...SKIP_NAMES, 'references', 'refs'])

// ═══════════════════════════════════════════════════════
// Frontmatter parsing
// ═══════════════════════════════════════════════════════

/**
 * Parse YAML frontmatter from a Markdown file.
 * Returns a plain key-value object, or null if no frontmatter found.
 */
export function parseFrontmatter(content: string): Record<string, string> | null {
  const match = content.match(/^---\r?\n(?<frontmatter>[\s\S]*?)\r?\n---/)
  if (!match) {
    return null
  }

  const meta: Record<string, string> = Object.create(null)
  const lines = match[1].split(/\r?\n/)
  for (let index = 0; index < lines.length; index++) {
    const rawLine = lines[index]
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) {
      continue
    }

    const m = rawLine.match(/^(?<key>\w[\w-]*)\s*:\s*(?<value>.+)$/)
    if (!m) {
      continue
    } // Skip malformed lines instead of throwing

    if (!UNSAFE_KEYS.has(m[1])) {
      const value = m[2].trim()
      if (value === '>-') {
        const scalar = [value]
        while (index + 1 < lines.length && (/^[ \t]/.test(lines[index + 1]) || !lines[index + 1].trim())) {
          scalar.push(lines[++index])
        }
        meta[m[1]] = parse(`${scalar.join('\n')}\n`) as string
      } else {
        meta[m[1]] = value.replace(/^["']|["']$/g, '')
      }
    }
  }
  return Object.keys(meta).length > 0 ? meta : null
}

// ═══════════════════════════════════════════════════════
// Skill normalization
// ═══════════════════════════════════════════════════════

function inferCategory(relPath: string): SkillCategory {
  const normalized = relPath.split(sep).join('/')
  const head = normalized.split('/')[0]
  if (head === 'tools') {
    return 'tool'
  }
  if (head === 'domains') {
    return 'domain'
  }
  if (head === 'orchestration') {
    return 'orchestration'
  }
  if (head === 'impeccable') {
    return 'impeccable'
  }
  return 'root'
}

function listScriptEntries(skillDir: string): string[] {
  const scriptsDir = join(skillDir, 'scripts')
  try {
    return fs
      .readdirSync(scriptsDir)
      .filter((name: string) => name.endsWith('.js'))
      .sort()
      .map((name: string) => join(scriptsDir, name))
  } catch {
    return []
  }
}

function commaSeparated(value: string | undefined): string[] {
  return value
    ? value
        .split(',')
        .map((entry) => entry.trim())
        .filter(Boolean)
    : []
}

function normalizeAllowedTools(value: string | undefined): string[] {
  const tools = commaSeparated(value)
  if (tools.length === 0) {
    return [...DEFAULT_ALLOWED_TOOLS]
  }

  // Validate tool names but don't throw — just filter invalid ones
  return tools.filter((t) => TOOL_NAME_RE.test(t))
}

function skillIdentity(meta: Record<string, string>) {
  const name = meta.name?.trim()
  if (!name || !NAME_SLUG_RE.test(name)) {
    return null
  }
  const description = meta.description?.trim()
  return description ? { name, description } : null
}

function normalizeSkillRecord(
  skillsDir: string,
  skillDir: string,
  meta: Record<string, string>,
  native = false
): SkillMeta | null {
  const relPath = relative(skillsDir, skillDir)
  const scriptEntries = listScriptEntries(skillDir)

  // Skip if more than 1 script (ambiguous)
  if (scriptEntries.length > 1 && !native) {
    return null
  }

  const identity = skillIdentity(meta)
  if (!identity) {
    return null
  }

  // user-invocable defaults to false if missing
  const userInvocable = String(meta['user-invocable'] || 'false').toLowerCase() === 'true'

  return {
    ...identity,
    userInvocable,
    allowedTools: normalizeAllowedTools(meta['allowed-tools']),
    argumentHint: meta['argument-hint'] || '',
    aliases: commaSeparated(meta.aliases),
    category: inferCategory(relPath),
    runtimeType: scriptEntries.length === 1 ? 'scripted' : 'knowledge',
    relPath,
    skillPath: join(skillDir, 'SKILL.md'),
    scriptPath: scriptEntries[0] || null,
  }
}

function readNativeSkill(skillsDir: string, dir: string): SkillMeta | null {
  const path = join(dir, 'SKILL.md')
  if (!relative(skillsDir, dir) || !fs.existsSync(path)) {
    return null
  }
  if (fs.lstatSync(path).isSymbolicLink()) {
    throw new Error(`Template symlink is not supported: ${path}`)
  }
  const meta = parseFrontmatter(fs.readFileSync(path, 'utf8'))
  const skill = meta && normalizeSkillRecord(skillsDir, dir, meta, true)
  if (!skill) {
    throw new Error(`Invalid skill metadata: ${path}`)
  }
  return skill
}

/** Native catalog excludes the aggregate root and optional security notes. */
export function collectNativeSkills(skillsDir: string): SkillMeta[] {
  const skills: SkillMeta[] = []
  const names = new Set<string>()
  function walk(dir: string): void {
    const rel = relative(skillsDir, dir).split(sep).join('/')
    if (rel === 'domains/security' || rel.startsWith('domains/security/')) {
      return
    }
    const stat = fs.lstatSync(dir)
    if (stat.isSymbolicLink()) {
      throw new Error(`Template symlink is not supported: ${dir}`)
    }
    const skill = readNativeSkill(skillsDir, dir)
    if (skill) {
      if (names.has(skill.name)) {
        throw new Error(`Duplicate skill slug: ${skill.name}`)
      }
      names.add(skill.name)
      skills.push(skill)
    }
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (NATIVE_SKIP_NAMES.has(entry.name)) {
        continue
      }
      if (entry.isSymbolicLink()) {
        throw new Error(`Template symlink is not supported: ${join(dir, entry.name)}`)
      }
      if (entry.isDirectory()) {
        walk(join(dir, entry.name))
      }
    }
  }
  walk(skillsDir)
  return skills.sort((a, b) => a.name.localeCompare(b.name))
}

// ═══════════════════════════════════════════════════════
// Skill collection
// ═══════════════════════════════════════════════════════

function readLegacySkill(skillsDir: string, dir: string): SkillMeta | null {
  const skillMd = join(dir, 'SKILL.md')
  if (!fs.existsSync(skillMd)) {
    return null
  }
  try {
    const content = fs.readFileSync(skillMd, 'utf8')
    const meta = parseFrontmatter(content)
    return meta ? normalizeSkillRecord(skillsDir, dir, meta) : null
  } catch {
    // Skip unparseable skills
    return null
  }
}

/**
 * Recursively scan a skills directory and collect all valid skill definitions.
 */
export function collectSkills(skillsDir: string): SkillMeta[] {
  const results: SkillMeta[] = []
  const seenNames = new Set<string>()

  function scan(dir: string): void {
    const skill = readLegacySkill(skillsDir, dir)
    if (skill && !seenNames.has(skill.name)) {
      seenNames.add(skill.name)
      results.push(skill)
    }

    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true }) as fs.Dirent[]
    } catch {
      return
    }

    for (const entry of entries) {
      if (!entry.isDirectory()) {
        continue
      }
      if (SKIP_NAMES.has(entry.name)) {
        continue
      }
      scan(join(dir, entry.name))
    }
  }

  scan(skillsDir)
  return results.sort((a, b) => a.name.localeCompare(b.name))
}

/**
 * Collect only user-invocable skills.
 */
export function collectInvocableSkills(skillsDir: string): SkillMeta[] {
  return collectSkills(skillsDir).filter((s) => s.userInvocable)
}

// ═══════════════════════════════════════════════════════
// Command generation
// ═══════════════════════════════════════════════════════

/**
 * Generate slash command content for a user-invocable skill.
 *
 * For knowledge skills: instructs Claude to read the SKILL.md and follow its guidance.
 * For scripted skills: runs the script via run_skill.js.
 */
export function generateCommandContent(skill: SkillMeta, skillsInstallDir: string): string {
  const skillMdPath = join(skillsInstallDir, skill.relPath, 'SKILL.md')
  const runSkillPath = join(skillsInstallDir, 'run_skill.js')

  // Frontmatter is REQUIRED — CC command parser fails on files without it,
  // cascading to break ALL commands in the same directory (and beyond).
  const frontmatter = ['---', `description: '${skill.description.replace(/'/g, "''")}'`, '---'].join('\n')

  if (skill.runtimeType === 'scripted') {
    return [
      frontmatter,
      '',
      `# ${skill.name}`,
      '',
      skill.description,
      '',
      `## 执行`,
      '',
      '参数为自然语言时，复用当前上下文中仍适用的 Skill 说明，缺少或版本变化时读取相关章节，核实文件或目录后将范围转换为独立路径参数；代码块中的参数仅接受路径与已支持选项',
      '',
      '执行以下命令：',
      '',
      '```bash',
      ...(skill.name === 'verify-quality'
        ? [
            'set -- $ARGUMENTS',
            'language_checks=',
            'for argument do',
            '  [ "$argument" = -- ] && break',
            '  [ "$argument" = --language-checks ] && language_checks=1',
            'done',
            '[ -n "$language_checks" ] || set -- --language-checks "$@"',
            `node "${runSkillPath}" ${skill.name} "$@"`,
          ]
        : [`node "${runSkillPath}" ${skill.name} $ARGUMENTS`]),
      '```',
      '',
      `如需了解此技能的详细说明，请读取: ${skillMdPath}`,
    ].join('\n')
  }

  // Knowledge skill
  return [
    frontmatter,
    '',
    `# ${skill.name}`,
    '',
    skill.description,
    '',
    `## 指令`,
    '',
    `读取技能秘典文件 \`${skillMdPath}\`，按照其中的指导完成魔尊的任务。`,
    '',
    `\`\`\``,
    `$ARGUMENTS`,
    `\`\`\``,
  ].join('\n')
}

/**
 * Install auto-generated commands for all user-invocable skills.
 *
 * @param skillsTemplateDir - Path to templates/skills/ (source)
 * @param skillsInstallDir - Path to ~/.claude/skills/ccg/ (installed destination)
 * @param commandsDir - Path to ~/.claude/commands/ccg/ (command output)
 * @param existingCommandNames - Existing command names from installer-data.ts
 * @param skipCategories - Skill categories excluded from command generation
 * @returns List of generated command names
 */
export async function installSkillCommands(
  skillsTemplateDir: string,
  skillsInstallDir: string,
  commandsDir: string,
  existingCommandNames: Set<string>,
  skipCategories: SkillCategory[] = []
): Promise<string[]> {
  const invocableSkills = collectInvocableSkills(skillsTemplateDir).filter((s) => !skipCategories.includes(s.category))
  const generated: string[] = []

  await fs.ensureDir(commandsDir)

  for (const skill of invocableSkills) {
    // Skip if a command with this name already exists in installer-data.ts
    if (existingCommandNames.has(skill.name)) {
      continue
    }

    const content = generateCommandContent(skill, skillsInstallDir)
    const cmdPath = join(commandsDir, `${skill.name}.md`)
    await fs.writeFile(cmdPath, content, 'utf-8')
    generated.push(skill.name)
  }

  return generated
}
