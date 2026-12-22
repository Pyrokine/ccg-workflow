import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { execPath } from 'node:process'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { ESLint } from 'eslint'
import * as prettier from 'prettier'
import stylelint from 'stylelint'

const root = fileURLToPath(new URL('.', import.meta.url))
const eslint = new ESLint({ cwd: root, fix: true })
const lintOnly = new ESLint({ cwd: root, fix: false })
const layoutRules = [
  'no-multiple-empty-lines',
  'lines-between-class-members',
  'padding-line-between-statements',
  'keyword-spacing',
  'space-infix-ops',
  'space-before-blocks',
  'brace-style',
]

async function format(code, filepath) {
  assert.equal(await prettier.resolveConfigFile(filepath), join(root, '.prettierrc'))
  const options = await prettier.resolveConfig(filepath, { editorconfig: true })
  return prettier.format(code, { ...options, filepath })
}

async function roundTrip(code, filepath) {
  const formatted = await format(code, filepath)
  const [result] = await eslint.lintText(formatted, { filePath: filepath })
  assert.equal(result.errorCount, 0, JSON.stringify(result.messages))
  assert.equal(result.output ?? formatted, formatted, 'ESLint changed Prettier layout')
  assert.equal(await format(result.output ?? formatted, filepath), formatted)
  return formatted
}

test('the root configuration preserves the installed formatter and language styles', async () => {
  assert.equal(prettier.version, '3.10.1')
  const filepath = join(root, '.prettierrc')
  const code = await readFile(filepath, 'utf8')
  const config = JSON.parse(code)
  assert.equal((await prettier.resolveConfig(filepath)).parser, 'json')
  assert.equal(await format(code, filepath), code)
  assert.equal(config.proseWrap, 'preserve')
  assert.equal(config.embeddedLanguageFormatting, 'off')
  for (const filename of ['src/formatting-sample.ts', 'formatting.test.mjs', 'sample.js', 'sample.cjs']) {
    const options = await prettier.resolveConfig(join(root, filename), { editorconfig: true })
    assert.equal(options.tabWidth, 2)
    assert.equal(options.printWidth, 120)
    assert.equal(options.singleQuote, true)
    assert.equal(options.semi, filename.endsWith('.js'))
    assert.equal(options.endOfLine, 'lf')
  }
  const editorconfig = await readFile(join(root, '.editorconfig'), 'utf8')
  assert.match(editorconfig, /^root = true$/m)
  assert.match(editorconfig, /\[codeagent-wrapper\/\*\.go\]\nindent_style = tab\nindent_size = 4\ntab_width = 4/)
})

test('ESLint delegates layout while retaining quality rules and Node globals', async () => {
  for (const filename of ['src/formatting-sample.ts', 'formatting.test.mjs', 'templates/hooks/formatting-sample.js']) {
    const config = await eslint.calculateConfigForFile(join(root, filename))
    assert.ok(config, filename)
    for (const rule of layoutRules) {
      assert.equal(config.rules[rule]?.[0] ?? 0, 0, rule)
    }
    assert.deepEqual(config.rules.curly, [2, 'all'])
    assert.equal(config.rules['@typescript-eslint/no-unused-vars'][0], 1)
    assert.equal(config.rules['@typescript-eslint/member-ordering'][0], 1)
    assert.equal(config.languageOptions.globals.process, 'readonly')
  }
  const [globals] = await lintOnly.lintText('console.log(process.cwd(), new URL("file:///example"))', {
    filePath: join(root, 'formatting.test.mjs'),
  })
  assert.equal(globals.errorCount, 0, JSON.stringify(globals.messages))

  const filepath = join(root, 'src/formatting-sample.ts')
  const code = await format(
    'export function enabled(value: boolean) { if (value) return true; return false; }',
    filepath
  )
  const [before] = await lintOnly.lintText(code, { filePath: filepath })
  assert.ok(before.messages.some((message) => message.ruleId === 'curly' && message.severity === 2))
  const [fixed] = await eslint.lintText(code, { filePath: filepath })
  assert.equal(fixed.errorCount, 0, JSON.stringify(fixed.messages))
  assert.ok(fixed.output)
  await roundTrip(fixed.output, filepath)
  const [unused] = await lintOnly.lintText('export function value() { const unused = 1; return 42; }', {
    filePath: filepath,
  })
  assert.ok(unused.messages.some((message) => message.ruleId === '@typescript-eslint/no-unused-vars'))
})

test('JS, TS, MJS and CJS formatting is stable through ESLint fixes', async () => {
  for (const filename of ['sample.js', 'src/formatting-sample.ts', 'formatting.test.mjs', 'sample.cjs']) {
    const code = await roundTrip('function value() { return "example" } value()', join(root, filename))
    assert.ok(code.includes("return 'example'"))
    assert.equal(code.includes(';'), filename.endsWith('.js'))
  }
  const code = await roundTrip(
    'export class Example { first = "value"; second = this.first; getValue() { return this.second; } }',
    join(root, 'src/formatting-sample.ts')
  )
  assert.ok(code.indexOf("first = 'value'") < code.indexOf('second = this.first'))
})

test('documents and styles share the root rules while Markdown fences retain their content', async () => {
  const examples = [
    ['sample.html', "<button class='example'>Save</button>", 'class="example"'],
    ['sample.css', '.example { color: red; font-family: "Example Font", sans-serif; }', "'Example Font'"],
    ['sample.json', '{"example":true}', '"example": true'],
    ['sample.yaml', 'example: [one,two]', 'example: [one, two]'],
    [
      'sample.md',
      'A paragraph\nwith an intentional break.\n\n```js\nconst value="sample"\n```\n',
      'const value="sample"',
    ],
  ]
  for (const [filename, code, expected] of examples) {
    const filepath = join(root, filename)
    const formatted = await format(code, filepath)
    assert.ok(formatted.includes(expected), filename)
    assert.equal(await format(formatted, filepath), formatted)
    if (filename.endsWith('.md')) {
      assert.equal(formatted, code)
    }
  }
})

test('Stylelint preserves formatted CSS and still detects unknown properties', async () => {
  const codeFilename = join(root, 'templates/formatting-sample.css')
  const code = await format('.example { color: red; font-family: "Example Font", sans-serif; }', codeFilename)
  const options = { cwd: root, codeFilename, configFile: join(root, '.stylelintrc.json') }
  const first = await stylelint.lint({ ...options, code, fix: true })
  assert.equal(first.errored, false, first.report)
  assert.equal(first.code, code)
  const second = await stylelint.lint({ ...options, code: await format(first.code, codeFilename), fix: true })
  assert.equal(second.errored, false, second.report)
  assert.equal(second.code, code)
  const invalid = await stylelint.lint({ ...options, code: '.example { colro: red; }', fix: false })
  assert.equal(invalid.errored, true)
  assert.ok(invalid.results[0].warnings.some((warning) => warning.rule === 'property-no-unknown'))
})

const fixtures = new Map([
  ['package.json', '{"private":true}'],
  ['eslint.config.js', 'export default []'],
  ['src/formatting-sample.ts', 'export const value="sample";'],
  ['templates/hooks/formatting-sample.js', 'module.exports={value:"sample"}'],
  ['templates/skills/tools/example/SKILL.md', '# Example\n\n```js\nconst value="sample"\n```\n'],
  ['.agents/skills/example/SKILL.md', '# Example\n'],
  ['.claude-plugin/plugin.json', '{"name":"example"}'],
  ['docs/.vitepress/config.mts', 'export default {}'],
  ['.github/workflows/formatting-sample.yml', 'name:   sample\n'],
])
const ignored = [
  'node_modules',
  'dist',
  'target',
  'out',
  'coverage',
  'test-output',
  '.nyc_output',
  '.ruff_cache',
  '__pycache__',
  '.ccg',
  '.claude',
  '.vendor-cc',
  '.idea',
  '.vscode',
  '.ace-tool',
  '.magi',
  '.spec-workflow',
  'openspec',
].flatMap((directory) => [`${directory}/invalid.json`, `src/${directory}/invalid.ts`])
ignored.push('docs/.vitepress/cache/invalid.json', 'docs/.vitepress/dist/invalid.json')
for (const directory of ['.', 'dsh-ccg']) {
  for (const filename of ['pnpm-lock.yaml', 'package-lock.json']) {
    ignored.push(join(directory, filename))
  }
}

async function createFormattingSandbox(t) {
  const sandbox = await mkdtemp(join(tmpdir(), 'ccg-format-'))
  t.after(() => rm(sandbox, { recursive: true, force: true }))
  for (const filename of ['.prettierrc', '.editorconfig', '.gitignore', '.prettierignore']) {
    await copyFile(join(root, filename), join(sandbox, filename))
  }
  for (const [filename, code] of [...fixtures, ...ignored.map((filename) => [filename, '{ intentionally invalid'])]) {
    await mkdir(dirname(join(sandbox, filename)), { recursive: true })
    await writeFile(join(sandbox, filename), code)
  }
  return sandbox
}

test('formatter coverage includes public skills and ignores generated and private content at any depth', async (t) => {
  const sandbox = await createFormattingSandbox(t)
  const ignorePath = [join(sandbox, '.gitignore'), join(sandbox, '.prettierignore')]
  for (const filename of fixtures.keys()) {
    const info = await prettier.getFileInfo(join(sandbox, filename), { ignorePath })
    assert.equal(info.ignored, false, filename)
    assert.ok(info.inferredParser, filename)
  }
  for (const filename of ignored) {
    assert.equal((await prettier.getFileInfo(join(sandbox, filename), { ignorePath })).ignored, true, filename)
  }
})

test('CLI coverage stays unchanged and repeated formatting preserves excluded files', async (t) => {
  const sandbox = await createFormattingSandbox(t)
  const { scripts } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
  for (const action of ['write', 'check']) {
    assert.equal(
      scripts[action === 'write' ? 'format' : 'format:check'],
      `prettier --${action} "src/**/*.{ts,tsx}" "*.{json,js}"`
    )
  }
  const run = (action) => {
    const result = spawnSync(
      execPath,
      [join(root, 'node_modules/prettier/bin/prettier.cjs'), `--${action}`, 'src/**/*.{ts,tsx}', '*.{json,js}'],
      { cwd: sandbox, encoding: 'utf8', timeout: 30000 }
    )
    assert.ifError(result.error)
    return result
  }
  const before = run('check')
  assert.equal(before.status, 1, before.stdout + before.stderr)
  for (const filename of ['package.json', 'eslint.config.js', 'src/formatting-sample.ts']) {
    assert.ok((before.stdout + before.stderr).replaceAll('\\', '/').includes(filename), filename)
  }
  const written = run('write')
  assert.equal(written.status, 0, written.stdout + written.stderr)
  const selected = ['package.json', 'eslint.config.js', 'src/formatting-sample.ts']
  const formatted = await Promise.all(selected.map((filename) => readFile(join(sandbox, filename), 'utf8')))
  const checked = run('check')
  assert.equal(checked.status, 0, checked.stdout + checked.stderr)
  const repeated = run('write')
  assert.equal(repeated.status, 0, repeated.stdout + repeated.stderr)
  assert.deepEqual(await Promise.all(selected.map((filename) => readFile(join(sandbox, filename), 'utf8'))), formatted)
  for (const [filename, code] of fixtures) {
    if (!selected.includes(filename)) {
      assert.equal(await readFile(join(sandbox, filename), 'utf8'), code, filename)
    }
  }
  for (const filename of ignored) {
    assert.equal(await readFile(join(sandbox, filename), 'utf8'), '{ intentionally invalid', filename)
  }
})
