import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, symlinkSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { fakeExecutable } from './language-checks-fixtures'
import { deny, distributions, fixture, lintProject, packageRoot, run, scripts, write } from './quality-gates-fixtures'

describe.each(distributions)('%s quality gates', (distribution) => {
  describe('language mode integration', () => {
    it('关闭文本行长后保留类型、语义、AST 阈值和项目行长规则', () => {
      const root = lintProject()
      for (const name of ['typescript', 'typescript-eslint']) {
        symlinkSync(join(packageRoot, 'node_modules', name), join(root, 'node_modules', name), 'junction')
      }
      write(
        root,
        'eslint.config.cjs',
        'const ts = require("typescript-eslint"); module.exports=[{files:["**/*.ts"],' +
          'languageOptions:{parser:ts.parser},rules:{"no-debugger":"error","max-len":["error",120]}}];\n'
      )
      write(root, 'tsconfig.json', '{"compilerOptions":{"strict":true,"types":[]},"include":["*.ts"]}')
      const source = write(
        root,
        'source.ts',
        `export const url = 'https://example.com/${'segment/'.repeat(25)}';\n` +
          'export const value: number = "synthetic_typecheck_value";\n' +
          'export function work(a:number,b:number,c:number,d:number,e:number,f:number) {\n' +
          '  if (a) { debugger; }\n'.repeat(11) +
          '  a += b;\n'.repeat(55) +
          '}\n'
      )
      const defaults = run(distribution, 'quality', [source, '--language-checks'], root)
      const selected = run(distribution, 'quality', [source, '--language-checks', '--skip-line-length'], root)
      expect(defaults.status).toBe(1)
      expect(defaults.output.issues).toContainEqual(expect.objectContaining({ rule_id: 'LINE_LENGTH' }))
      expect(selected.status).toBe(1)
      expect(selected.output).toMatchObject({
        complete: true,
        passed: false,
        analysis_mode: 'language',
        files_scanned: 1,
        disabled_rules: ['LINE_LENGTH'],
        uncovered: [],
        scan_errors: [],
      })
      expect(selected.output.checks).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ tool: 'eslint', status: 'failed', files: [source] }),
          expect.objectContaining({ tool: 'typescript', status: 'failed', files: [source] }),
        ])
      )
      for (const rule of ['TS2322', 'no-debugger', 'complexity', 'max-lines-per-function', 'max-params', 'max-len']) {
        expect(selected.output.issues).toContainEqual(expect.objectContaining({ rule_id: rule }))
      }
      expect(selected.output.issues).toEqual(defaults.output.issues?.filter((issue) => issue.rule_id !== 'LINE_LENGTH'))
      expect(selected.stdout + selected.stderr).not.toContain('synthetic_typecheck_value')
    }, 20000)

    it('keeps the text-only contract and maps actual lint errors to exit 1', () => {
      const root = lintProject()
      const source = write(root, 'source.js', 'debugger;\n')
      const text = run(distribution, 'quality', [source], root)
      expect(text.status).toBe(0)
      expect(text.output).toMatchObject({ complete: true, analysis_mode: 'text', checks: [] })
      const language = run(distribution, 'quality', [source, '--language-checks'], root)
      expect(language.status).toBe(1)
      expect(language.output).toMatchObject({ complete: true, passed: false, analysis_mode: 'language' })
      expect(language.output.checks).toContainEqual(
        expect.objectContaining({ tool: 'eslint', status: 'failed', files: [source] })
      )
      expect(language.output.issues).toContainEqual(
        expect.objectContaining({ rule_id: 'no-debugger', origin: 'unclassified' })
      )
    })

    it('keeps Python parse failures separate while Ruff checks every readable file', () => {
      const root = fixture()
      const invalid = write(root, 'legacy.py', '# legacy signature\ndef legacy((left, right)):\n    pass\n')
      const clean = write(root, 'clean.py', 'answer = 42\n')
      const unreadable = write(root, 'unreadable.py', 'answer = 42\n')
      const diagnostics = [{ filename: invalid, location: { row: 2 }, code: 'invalid-syntax' }]
      fakeExecutable(
        root,
        'ruff',
        `if (process.argv.includes('--show-files')) {
        console.log(process.argv.slice(process.argv.indexOf('--') + 1).join('\\n'));
      } else { console.log(JSON.stringify(${JSON.stringify(diagnostics)})); process.exit(1); }`
      )
      const result = run(
        distribution,
        'quality',
        [invalid, clean, unreadable, '--language-checks'],
        root,
        deny(root, 'readFileSync', unreadable)
      )
      expect(result.status).toBe(2)
      expect(result.output).toMatchObject({ complete: false, passed: false, files_scanned: 1 })
      expect(result.output.scan_errors).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: invalid,
            code: 'PARSE_FAILED',
            message: expect.stringContaining('legacy at line 2'),
          }),
          expect.objectContaining({ path: unreadable, code: 'EACCES' }),
        ])
      )
      expect(result.output.checks).toContainEqual(
        expect.objectContaining({ tool: 'ruff', status: 'failed', files: [invalid, clean] })
      )
      expect(result.output.issues).toContainEqual(
        expect.objectContaining({ rule_id: 'invalid-syntax', severity: 'error' })
      )
    })

    it.each([false, true])('passes an external compilation database through the public CLI, equals=%s', (equals) => {
      const root = fixture()
      const source = write(root, 'source.cpp', 'int value = 1;\n')
      const missing = write(root, 'header.hpp', '// Header\n')
      write(root, 'compile_commands.json', '{invalid nearest database')
      const external = fixture()
      const database = write(
        external,
        'compile_commands.json',
        JSON.stringify([{ directory: root, file: 'source.cpp', command: 'c++ -c source.cpp' }])
      )
      const capture = join(root, 'argv.json')
      fakeExecutable(
        root,
        'clang-tidy',
        `require('node:fs').writeFileSync(${JSON.stringify(capture)}, JSON.stringify(process.argv.slice(2)));`
      )
      const args = equals ? ['--compilation-database=' + database] : ['--compilation-database', database]
      const result = run(distribution, 'quality', [source, missing, '--language-checks', ...args], root)
      expect(result.status).toBe(2)
      expect(result.output.checks).toContainEqual(
        expect.objectContaining({ tool: 'clang-tidy', status: 'passed', files: [source] })
      )
      expect(result.output.uncovered).toContainEqual(expect.objectContaining({ path: missing }))
      expect(JSON.parse(readFileSync(capture, 'utf8'))).toEqual(['-p', external, '--quiet', source])
    })

    it.each([false, true])(
      'passes explicit clang-tidy checks and configuration without enabling defaults, equals=%s',
      (equals) => {
        const root = fixture()
        const source = write(root, 'source.cpp', 'int value = 1;\n')
        const database = write(
          root,
          'compile_commands.json',
          JSON.stringify([{ directory: root, file: source, command: 'c++ -c' }])
        )
        const config = write(fixture(), 'custom-clang.yaml', 'Checks: "-*"\n')
        const checks = '-*,clang-analyzer-*,bugprone-*'
        const capture = join(root, '.ccg/clang-args.json')
        write(root, '.ccg/placeholder', '')
        fakeExecutable(
          root,
          'clang-tidy',
          `
        const fs = require('node:fs');
        fs.writeFileSync(${JSON.stringify(capture)}, JSON.stringify(process.argv.slice(2)));
        if (!process.argv.includes(${JSON.stringify('--checks=' + checks)})) {
          console.error('no checks enabled'); process.exit(1);
        }
      `
        )
        const args = equals
          ? ['--clang-tidy-checks=' + checks, '--clang-tidy-config=' + config]
          : ['--clang-tidy-checks', checks, '--clang-tidy-config', config]
        const result = run(
          distribution,
          'quality',
          [source, '--language-checks', ...args, '--evidence', join(root, '.ccg/evidence.json')],
          root
        )
        expect(result.status, result.stdout).toBe(0)
        expect(JSON.parse(readFileSync(capture, 'utf8'))).toEqual([
          '-p',
          root,
          '--quiet',
          '--config-file=' + config,
          '--checks=' + checks,
          source,
        ])
        expect(result.output.checks).toContainEqual(expect.objectContaining({ tool: 'clang-tidy', status: 'passed' }))
        expect(readFileSync(config, 'utf8')).toBe('Checks: "-*"\n')
        expect(readFileSync(database, 'utf8')).toContain('c++ -c')
      }
    )

    it.each([
      ['--clang-tidy-checks'],
      ['--clang-tidy-checks='],
      ['--clang-tidy-checks', '*', '--clang-tidy-checks', 'bugprone-*'],
      ['--clang-tidy-checks', '*,--fix'],
      ['--clang-tidy-config'],
      ['--clang-tidy-config', 'missing.yaml'],
      ['--clang-tidy-config', '.'],
      ['--clang-tidy-config', '.', '--clang-tidy-config', '.'],
    ])('rejects invalid clang-tidy options %j', (...args) => {
      const root = fixture()
      const source = write(root, 'source.cpp', 'int value = 1;\n')
      write(root, 'compile_commands.json', JSON.stringify([{ directory: root, file: source, command: 'c++ -c' }]))
      fakeExecutable(root, 'clang-tidy', 'throw new Error("unexpected invocation");')
      expect(run(distribution, 'quality', [source, '--language-checks', ...args], root).status).toBe(2)
    })

    it.each(['--clang-tidy-checks=*', '--clang-tidy-config=.'])('requires language checks for %s', (arg) => {
      const root = fixture()
      const source = write(root, 'source.cpp', 'int value = 1;\n')
      const result = run(distribution, 'quality', [source, arg], root)
      expect(result.status).toBe(2)
      expect(result.output.error).toContain('require --language-checks')
    })

    it.each(['clean', 'warning', 'error', 'warnings-as-errors', 'failed', 'no-checks', 'unknown'])(
      'separates clang-tidy progress from %s diagnostics',
      (kind) => {
        const root = fixture()
        const source = write(root, 'source file.cpp', 'int value = 1;\n')
        write(root, 'compile_commands.json', JSON.stringify([{ directory: root, file: source, command: 'c++ -c' }]))
        const diagnostic = ['warning', 'error', 'warnings-as-errors'].includes(kind)
          ? `${source}:1:1: ${kind === 'error' ? 'error' : 'warning'}: synthetic_clang_diagnostic ` +
            `[fixture-check${kind === 'warnings-as-errors' ? ',-warnings-as-errors' : ''}]\n`
          : kind === 'no-checks'
            ? 'no checks enabled\n'
            : kind === 'unknown'
              ? 'unexpected diagnostic output\n'
              : ''
        fakeExecutable(
          root,
          'clang-tidy',
          `process.stderr.write(${JSON.stringify(`[1/4] Processing file ${source}.\n[4/4] Processing file ${source}.\n`)});
          process.stdout.write(${JSON.stringify(diagnostic)});
          process.exit(${['error', 'warnings-as-errors', 'failed', 'no-checks'].includes(kind) ? 1 : 0});`
        )
        const result = run(distribution, 'quality', [source, '--language-checks'], root)
        const incomplete = ['failed', 'no-checks', 'unknown'].includes(kind)
        const failed = ['error', 'warnings-as-errors'].includes(kind)
        expect(result.status).toBe(incomplete ? 2 : failed ? 1 : 0)
        expect(result.output).toMatchObject({ complete: !incomplete, passed: !incomplete && !failed })
        expect(result.output.checks).toContainEqual(
          expect.objectContaining({
            tool: 'clang-tidy',
            status: incomplete ? 'unavailable' : failed ? 'failed' : 'passed',
            files: incomplete ? [] : [source],
          })
        )
        if (kind === 'warning' || failed) {
          expect(result.output.issues).toContainEqual(
            expect.objectContaining({ rule_id: 'fixture-check', severity: failed ? 'error' : 'warning' })
          )
        } else {
          expect(result.output.issues).toEqual([])
        }
        expect(result.stdout + result.stderr).not.toContain('synthetic_clang_diagnostic')
      }
    )

    it('keeps an unreadable explicit compilation database incomplete without using the nearest database', () => {
      const root = fixture()
      const source = write(root, 'source.cpp', 'int value = 1;\n')
      const entry = JSON.stringify([{ directory: root, file: source, command: 'c++ -c source.cpp' }])
      write(root, 'compile_commands.json', entry)
      const external = fixture()
      const database = write(external, 'compile_commands.json', entry)
      fakeExecutable(root, 'clang-tidy', 'throw new Error("unexpected clang-tidy invocation");')
      const result = run(
        distribution,
        'quality',
        [source, '--language-checks', '--compilation-database', database],
        root,
        deny(root, 'readFileSync', database)
      )
      expect(result.status).toBe(2)
      expect(result.output).toMatchObject({ complete: false, passed: false })
      expect(result.output.checks).toContainEqual(
        expect.objectContaining({
          tool: 'clang-tidy',
          status: 'unavailable',
          reason: 'Compilation database could not be read or parsed',
        })
      )
      expect(result.output.uncovered).toContainEqual(expect.objectContaining({ path: source }))
    })

    it.each(['missing', 'directory', 'basename', 'duplicate', 'no-value', 'no-language-checks'])(
      'rejects an invalid compilation database CLI option: %s',
      (kind) => {
        const root = fixture()
        const source = write(root, 'source.cpp', 'int value = 1;\n')
        const database = write(root, 'compile_commands.json', '[]')
        if (kind === 'directory') {
          mkdirSync(join(root, 'directory/compile_commands.json'), { recursive: true })
        }
        const selected =
          kind === 'missing'
            ? join(root, 'missing/compile_commands.json')
            : kind === 'directory'
              ? join(root, 'directory/compile_commands.json')
              : kind === 'basename'
                ? write(root, 'custom.json', '[]')
                : database
        const args = [source, ...(kind === 'no-language-checks' ? [] : ['--language-checks']), '--compilation-database']
        if (kind !== 'no-value') {
          args.push(selected)
        }
        if (kind === 'duplicate') {
          args.push('--compilation-database', database)
        }
        const result = run(distribution, 'quality', args, root)
        expect(result.status).toBe(2)
        expect(result.output).toMatchObject({ complete: false, passed: false })
        expect(result.output.error).toBeTruthy()
      }
    )

    it('summarizes multiple targets and puts JSON results before the full path inventory', () => {
      const root = fixture()
      const sources = ['one.py', 'nested/two.py', 'nested/three.py'].map((name) => write(root, name, 'value = 1\n'))
      const result = run(distribution, 'quality', sources, root)
      expect(result.status).toBe(0)
      expect(result.output).toMatchObject({ scan_path: '3 个目标', requested_paths: sources })
      for (const key of ['complete', 'passed', 'issues', 'scan_errors']) {
        expect(result.stdout.indexOf('"' + key + '"')).toBeLessThan(result.stdout.indexOf('"requested_paths"'))
      }
      expect(run(distribution, 'quality', [sources[0]], root).output).toMatchObject({ scan_path: sources[0] })
    })

    it.each(['passed', 'failed', 'unavailable'] as const)(
      'separates %s Ruff execution from missing phase timings',
      (status) => {
        const root = fixture()
        write(root, 'ruff.toml', '')
        const source = write(root, 'source.py', 'print(1)\n')
        const exitCode = { passed: 0, failed: 1, unavailable: 2 }[status]
        const diagnostics = status === 'failed' ? [{ filename: source, location: { row: 1 }, code: 'F821' }] : []
        fakeExecutable(
          root,
          'ruff',
          `if (${exitCode} === 2) { process.exit(2); }
          if (process.argv.includes('--show-files')) {
            console.log(${JSON.stringify(source)});
          } else {
            console.log(JSON.stringify(${JSON.stringify(diagnostics)}));
            process.exit(${exitCode});
          }`
        )
        const text = spawnSync(
          process.execPath,
          [join(packageRoot, distribution, scripts.quality), source, '--language-checks'],
          { cwd: root, encoding: 'utf8' }
        )
        expect(text.error).toBeUndefined()
        expect(text.status).toBe(exitCode)
        expect(text.stdout).toContain(`ruff (${root}): ${status}`)
        expect(text.stdout).toMatch(/阶段耗时:\s+未记录/u)
        expect(text.stdout).not.toContain('未执行原生工具')
      }
    )

    it('uses an explicit ESLint config across sibling directories without changing default boundaries', () => {
      const common = fixture()
      const project = join(common, 'workbench')
      write(project, 'package.json', '{"type":"module"}\n')
      const config = write(
        project,
        'eslint.config.cjs',
        'module.exports=[{files:["**/*.js"],rules:{"no-debugger":"error"}}];\n'
      )
      write(project, 'node_modules/.marker', '')
      symlinkSync(join(packageRoot, 'node_modules', 'eslint'), join(project, 'node_modules', 'eslint'), 'junction')
      const inside = write(project, 'scripts/driver.js', 'export const value = 1;\n')
      const outside = write(common, 'docs/atlas/world.js', 'debugger;\n')
      const defaults = run(distribution, 'quality', [inside, outside, '--language-checks'], common)
      expect(defaults.status).toBe(2)
      expect(defaults.output.uncovered).toContainEqual(expect.objectContaining({ path: outside }))
      const explicit = run(
        distribution,
        'quality',
        [inside, outside, '--language-checks', '--eslint-config', config],
        common
      )
      expect(explicit.status).toBe(1)
      expect(explicit.output).toMatchObject({ complete: true, passed: false, uncovered: [] })
      expect(explicit.output.checks).toContainEqual(
        expect.objectContaining({ tool: 'eslint', files: [inside, outside] })
      )
      expect(explicit.output.issues).toContainEqual(expect.objectContaining({ rule_id: 'no-debugger' }))
      write(common, 'docs/atlas/world.js', 'export const value = 2;\n')
      expect(
        run(distribution, 'quality', [inside, outside, '--language-checks', '--eslint-config=' + config], common).status
      ).toBe(0)
      expect(run(distribution, 'quality', [outside, '--language-checks'], common).status).toBe(2)
    })

    it.each(['missing', 'directory', 'duplicate', 'no-language-checks'])(
      'keeps an invalid explicit ESLint request incomplete: %s',
      (kind) => {
        const root = lintProject()
        const source = write(root, 'source.js')
        const config = join(root, 'eslint.config.cjs')
        const selected = kind === 'missing' ? join(root, 'missing.cjs') : kind === 'directory' ? root : config
        const args = [
          source,
          ...(kind === 'no-language-checks' ? [] : ['--language-checks']),
          '--eslint-config',
          selected,
        ]
        if (kind === 'duplicate') {
          args.push('--eslint-config', config)
        }
        expect(run(distribution, 'quality', args, root).output).toMatchObject({ complete: false, passed: false })
      }
    )

    it('reports every error and rule in default output while keeping JSON complete', () => {
      const root = lintProject()
      const source = write(root, 'source.js', 'debugger;\n'.repeat(12))
      const json = run(distribution, 'quality', [source, '--language-checks'], root)
      const text = spawnSync(
        process.execPath,
        [join(packageRoot, distribution, scripts.quality), source, '--language-checks'],
        {
          cwd: root,
          encoding: 'utf8',
        }
      )
      expect(json.status).toBe(1)
      expect(json.output.issues?.filter((entry) => entry.severity === 'error')).toHaveLength(12)
      expect(text.status).toBe(1)
      for (let line = 1; line <= 12; line++) {
        expect(text.stdout).toContain(`${source}:${line}`)
      }
      expect(text.stdout.match(/no-debugger/g)?.length).toBeGreaterThanOrEqual(12)
    })

    it('shows existing errors and limits warnings in grouped and ungrouped reports', () => {
      const require = createRequire(import.meta.url)
      const { buildReport } = require(join(packageRoot, distribution, 'lib/shared.js')) as {
        buildReport: (title: string, fields: object, issues: object[], verbose: boolean, group?: string) => string
      }
      const issues = [
        ...Array.from({ length: 15 }, (_, index) => ({
          severity: 'warning',
          category: 'lint',
          origin: 'new',
          file_path: `warn-${index}`,
          line_number: 1,
          rule_id: 'warn-rule',
          message: 'warning',
        })),
        ...Array.from({ length: 12 }, (_, index) => ({
          severity: 'error',
          category: 'lint',
          origin: index === 0 ? 'existing' : 'new',
          file_path: `error-${index}`,
          line_number: index + 1,
          rule_id: `error-rule-${index}`,
          message: 'failure',
        })),
      ]
      const report = buildReport('test', {}, issues, false, 'category')
      for (let index = 0; index < 12; index++) {
        expect(report).toContain(`error-${index}:${index + 1}`)
        expect(report).toContain(`error-rule-${index}`)
      }
      expect(report).toContain('既有问题')
      expect(report).toContain('warn-9')
      expect(report).not.toContain('warn-10')
      const ungrouped = buildReport('test', {}, [issues[15]], false)
      expect(ungrouped).toContain('error-0:1')
      expect(ungrouped).toContain('error-rule-0')
    })

    it('keeps AST threshold warnings non-blocking', () => {
      const root = lintProject()
      const source = write(
        root,
        'source.js',
        'export function work(a,b,c,d,e,f) {\n' + '  doWork();\n'.repeat(55) + '}\n'
      )
      const result = run(distribution, 'quality', [source, '--language-checks'], root)
      expect(result.status).toBe(0)
      expect(result.output).toMatchObject({ complete: true, passed: true })
      expect(result.output.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ rule_id: 'max-params', severity: 'warning' }),
          expect.objectContaining({ rule_id: 'max-lines-per-function', severity: 'warning' }),
        ])
      )
    })

    it.each(['missing-tool', 'ignored'])('maps %s analysis to incomplete exit 2', (kind) => {
      const root = kind === 'ignored' ? lintProject() : fixture()
      if (kind === 'ignored') {
        write(root, 'eslint.config.cjs', 'module.exports = [{ignores:["source.js"]}];\n')
      }
      const source = write(root, 'source.js', 'debugger;\n')
      const result = run(distribution, 'quality', [source, '--language-checks'], root)
      expect(result.status).toBe(2)
      expect(result.output).toMatchObject({ complete: false, passed: false, files_scanned: 1 })
      expect(result.output.checks).toContainEqual(expect.objectContaining({ status: 'unavailable', files: [] }))
      expect(result.output.uncovered).toContainEqual(expect.objectContaining({ path: source }))
    })

    it.each(['relative-root', 'missing-project'])(
      'separates %s parser configuration errors from source errors',
      (kind) => {
        const root = lintProject()
        for (const name of ['typescript', 'typescript-eslint']) {
          symlinkSync(join(packageRoot, 'node_modules', name), join(root, 'node_modules', name), 'junction')
        }
        const parserOptions =
          kind === 'relative-root'
            ? { project: true, tsconfigRootDir: '.' }
            : { project: './missing.json', tsconfigRootDir: root }
        write(
          root,
          'eslint.config.cjs',
          "const ts = require('typescript-eslint'); module.exports=[{files:['**/*.ts']," +
            'languageOptions:{parser:ts.parser,parserOptions:' +
            JSON.stringify(parserOptions) +
            '}}];\n'
        )
        write(root, 'tsconfig.json', '{"compilerOptions":{"strict":true,"types":[]},"include":["*.ts"]}')
        const source = write(root, 'source.ts', 'export const value: number = 42;\n')
        const result = run(distribution, 'quality', [source, '--language-checks'], root)
        expect(result.status).toBe(2)
        expect(result.output).toMatchObject({ complete: false, passed: false })
        expect(result.output.checks).toContainEqual(
          expect.objectContaining({ tool: 'eslint', status: 'unavailable', files: [] })
        )
        expect(result.output.issues?.filter((issue) => issue.rule_id === 'parse-error')).toEqual([])
      },
      20000
    )

    it('overrides Ruff target version through the public CLI only when requested', ({ skip }) => {
      if (spawnSync('ruff', ['--version']).error) {
        return skip()
      }
      const root = fixture()
      write(root, 'ruff.toml', 'target-version = "py311"\nlint.select = ["UP017"]\n')
      const source = write(
        root,
        'source.py',
        'from datetime import datetime, timezone\nvalue = datetime.now(timezone.utc)\n'
      )
      expect(run(distribution, 'quality', [source, '--language-checks'], root).status).toBe(1)
      for (const args of [['--target-version', 'py38'], ['--target-version=py38']]) {
        const result = run(distribution, 'quality', [source, '--language-checks', ...args], root)
        expect(result.status).toBe(0)
        expect(result.output).toMatchObject({ complete: true, passed: true })
      }
      const invalid = run(distribution, 'quality', [source, '--language-checks', '--target-version'], root)
      expect(invalid.status).toBe(2)
      expect(invalid.output.error).toContain('--target-version requires')
    })

    it.each(['quality', 'security'] as const)('groups %s baseline hints only in text output', (gate) => {
      const root = fixture()
      for (const name of ['one.js', 'nested/two.js', 'nested/three.js']) {
        write(root, name, 'export const value = 1;\n')
      }
      const json = run(distribution, gate, [root], root)
      expect(json.status).toBe(0)
      expect(json.output.baseline).toHaveLength(3)
      const text = spawnSync(process.execPath, [join(packageRoot, distribution, scripts[gate]), root], {
        cwd: root,
        encoding: 'utf8',
      })
      expect(text.status).toBe(json.status)
      expect(text.stdout.match(/Git repository is unavailable/g)).toHaveLength(1)
    })

    it('groups missing compilation databases by project and preserves JSON coverage', () => {
      const root = fixture()
      const sources = ['one.cpp', 'two.cpp', 'three.cpp'].map((name) => write(root, name, 'int value = 1;\n'))
      const json = run(distribution, 'quality', [...sources, '--language-checks'], root)
      expect(json.status).toBe(2)
      expect(json.output.uncovered).toHaveLength(3)
      const text = spawnSync(
        process.execPath,
        [join(packageRoot, distribution, scripts.quality), ...sources, '--language-checks'],
        {
          cwd: root,
          encoding: 'utf8',
        }
      )
      expect(text.status).toBe(2)
      expect(text.stdout.match(/No compilation database was found/g)).toHaveLength(1)
      expect(text.stdout).toContain('(3 个文件)')
    })

    it('retains real JavaScript syntax errors as completed failed analysis', () => {
      const root = lintProject()
      const source = write(root, 'source.js', 'const = ;\n')
      for (const flags of [[], ['--skip-line-length']]) {
        const result = run(distribution, 'quality', [source, '--language-checks', ...flags], root)
        expect(result.status).toBe(1)
        expect(result.output).toMatchObject({ complete: true, passed: false })
        expect(result.output.issues).toContainEqual(
          expect.objectContaining({ rule_id: 'parse-error', severity: 'error' })
        )
      }
    })

    it('maps real compiler diagnostics without exposing source literals', () => {
      const root = lintProject()
      for (const name of ['typescript', 'typescript-eslint']) {
        symlinkSync(join(packageRoot, 'node_modules', name), join(root, 'node_modules', name), 'junction')
      }
      write(
        root,
        'eslint.config.cjs',
        'const ts = require("typescript-eslint"); module.exports=[{files:["**/*.ts"],' +
          'languageOptions:{parser:ts.parser}}];\n'
      )
      write(root, 'tsconfig.json', '{"compilerOptions":{"strict":true,"types":[]},"include":["*.ts"]}')
      const secret = 'synthetic_typecheck_credential_123456'
      const source = write(root, 'source.ts', `export const value: number = '${secret}';\n`)
      const result = run(distribution, 'quality', [source, '--language-checks'], root)
      expect(result.status).toBe(1)
      expect(result.output).toMatchObject({ complete: true, passed: false })
      expect(result.output.checks).toContainEqual(expect.objectContaining({ tool: 'typescript', status: 'failed' }))
      expect(result.output.issues).toContainEqual(
        expect.objectContaining({ rule_id: 'TS2322', origin: 'unclassified', change_scope: 'unknown' })
      )
      expect(result.stdout + result.stderr).not.toContain(secret)
    }, 20000)
  })
})
