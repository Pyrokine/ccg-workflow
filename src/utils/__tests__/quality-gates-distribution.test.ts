import { spawnSync } from 'node:child_process'
import { chmodSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { collectInvocableSkills, generateCommandContent } from '../skill-registry'
import {
  completeModule,
  distributions,
  fixture,
  lintProject,
  packageRoot,
  repository,
  scripts,
  write,
} from './quality-gates-fixtures'

const bundledResources = [
  'lib/shared.js',
  'lib/git-baseline.js',
  'lib/language-checks.js',
  'lib/quality-evidence.js',
  'lib/language-checks-runtime.js',
  'lib/language-checks-native.js',
  'lib/language-checks-go.js',
  'lib/language-checks-rust.js',
  'lib/language-checks-typescript.js',
  'lib/change-tests.js',
  'gen-docs/scripts/doc_generator.js',
  ...Object.values(scripts),
]

it('executes language checks through the generated command and runner', () => {
  const root = lintProject()
  const source = write(
    root,
    'source.js',
    `export const url = 'https://example.com/${'segment/'.repeat(25)}';\ndebugger;\n`
  )
  const skills = join(packageRoot, 'templates', 'skills')
  const catalog = collectInvocableSkills(skills)
  const quality = catalog.find((skill) => skill.name === 'verify-quality')
  if (!quality) {
    throw new Error('Quality skill is missing')
  }
  const text = generateCommandContent(quality, skills)
  expect(text).toContain('范围转换为独立路径参数')
  const command = /```bash\n(?<command>[\s\S]*?)\n```/m.exec(text)?.[1]
  if (!command) {
    throw new Error('Generated quality command is missing')
  }
  const capture = join(root, 'arguments.txt')
  const wrapper = write(
    root,
    'bin/node',
    `#!/bin/sh\nprintf '%s\\n' "$@" > ${JSON.stringify(capture)}\nexec ${JSON.stringify(process.execPath)} "$@"\n`
  )
  chmodSync(wrapper, 0o755)
  for (const flag of ['', '--language-checks', '--skip-line-length', '--language-checks --skip-line-length']) {
    const result = spawnSync(
      'bash',
      ['-c', command.replace('$ARGUMENTS', `${JSON.stringify(source)} ${flag} --json`)],
      {
        cwd: root,
        env: { ...process.env, PATH: `${join(root, 'bin')}:${process.env.PATH}`, SAGE_SKILLS_DIR: skills },
        encoding: 'utf8',
      }
    )
    expect(result.status, result.stderr).toBe(1)
    const output = JSON.parse(result.stdout)
    expect(output).toMatchObject({
      complete: true,
      passed: false,
      analysis_mode: 'language',
      files_scanned: 1,
      disabled_rules: flag.includes('--skip-line-length') ? ['LINE_LENGTH'] : [],
    })
    expect(output.issues).toContainEqual(expect.objectContaining({ rule_id: 'no-debugger' }))
    const argumentsList = readFileSync(capture, 'utf8').split('\n')
    expect(argumentsList.filter((arg) => arg === '--language-checks')).toHaveLength(1)
    expect(argumentsList.filter((arg) => arg === '--skip-line-length')).toHaveLength(
      flag.includes('--skip-line-length') ? 1 : 0
    )
    expect(output.issues.filter((issue: { rule_id: string }) => issue.rule_id === 'LINE_LENGTH')).toHaveLength(
      flag.includes('--skip-line-length') ? 0 : 1
    )
  }
  const direct = spawnSync(process.execPath, [join(skills, 'run_skill.js'), 'verify-quality', source, '--json'], {
    cwd: root,
    env: { ...process.env, SAGE_SKILLS_DIR: skills },
    encoding: 'utf8',
  })
  expect(direct.status, direct.stderr).toBe(0)
  expect(JSON.parse(direct.stdout)).toMatchObject({ complete: true, analysis_mode: 'text', disabled_rules: [] })
  const selected = spawnSync(
    process.execPath,
    [join(skills, 'run_skill.js'), 'verify-quality', source, '--skip-line-length', '--json'],
    {
      cwd: root,
      env: { ...process.env, SAGE_SKILLS_DIR: skills },
      encoding: 'utf8',
    }
  )
  expect(selected.status, selected.stderr).toBe(0)
  expect(JSON.parse(selected.stdout)).toMatchObject({
    complete: true,
    analysis_mode: 'text',
    disabled_rules: ['LINE_LENGTH'],
    issues: [],
    files_scanned: 1,
  })
  const security = catalog.find((skill) => skill.name === 'verify-security')
  if (!security) {
    throw new Error('Security skill is missing')
  }
  expect(generateCommandContent(security, skills)).not.toContain('--language-checks')
})

it('executes change analysis through the generated command and runner with shared helpers', () => {
  const root = repository()
  const source = write(root, 'src/clean.ts', 'export const value = 2\n')
  const skills = join(packageRoot, 'templates', 'skills')
  const change = collectInvocableSkills(skills).find((skill) => skill.name === 'verify-change')
  if (!change) {
    throw new Error('Change skill is missing')
  }
  const command = /^node "(?<runnerPath>[^"]+)" verify-change \$ARGUMENTS$/m.exec(
    generateCommandContent(change, skills)
  )
  if (!command) {
    throw new Error('Generated change command is missing')
  }
  const result = spawnSync(process.execPath, [command[1], 'verify-change', source, '--json'], {
    cwd: root,
    env: { ...process.env, SAGE_SKILLS_DIR: skills },
    encoding: 'utf8',
  })
  expect(result.status, result.stderr).toBe(0)
  expect(JSON.parse(result.stdout)).toMatchObject({
    complete: true,
    passed: true,
    changes: [{ path: 'src/clean.ts', type: 'modified' }],
  })
})

it('ships the same shared libraries, scanners and document generator in both distributions', () => {
  for (const file of bundledResources) {
    expect(readFileSync(join(packageRoot, distributions[0], file), 'utf8')).toBe(
      readFileSync(join(packageRoot, distributions[1], file), 'utf8')
    )
  }
})

it.each(distributions)('executes %s resources from an independent installation', (distribution) => {
  const installed = fixture()
  write(installed, 'package.json', '{"type":"commonjs"}\n')
  for (const file of bundledResources) {
    write(installed, file, readFileSync(join(packageRoot, distribution, file), 'utf8'))
  }
  const input = completeModule(repository(), 'module')
  for (const file of bundledResources.filter((resource) => resource.includes('/scripts/'))) {
    const result = spawnSync(process.execPath, [join(installed, file), input, '--json'], {
      cwd: input,
      encoding: 'utf8',
    })
    expect(result.error).toBeUndefined()
    expect(result.status, result.stderr).toBe(0)
    expect(JSON.parse(result.stdout)).toMatchObject(
      file.startsWith('gen-docs/') ? { status: 'success' } : { complete: true, passed: true }
    )
  }
})
