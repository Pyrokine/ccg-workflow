import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { Analyze } from './language-checks-fixtures'
import { fakeExecutable, limits, loadModule, root } from './language-checks-fixtures'
import { distributions, fixture, git, repository, run, write } from './quality-gates-fixtures'

describe.each(distributions)('%s confirmed feedback repairs', (distribution) => {
  it.each(['subprocess.Popen(args)', 'reopen(args.path)', 'bread(input.path)'])(
    'keeps function-name suffixes out of PATH_TRAVERSAL: %s',
    (source) => {
      const directory = fixture()
      const file = write(directory, 'source.py', source + '\n')
      const result = run(distribution, 'security', [file], directory)
      expect(result.output.findings?.some((entry) => entry.rule_id === 'PATH_TRAVERSAL')).toBe(false)
    }
  )

  it.each(['open(args.path)', 'read(input.path)', 'os.path.join(request.path)'])(
    'keeps actual path input calls visible: %s',
    (source) => {
      const directory = fixture()
      const file = write(directory, 'source.py', source + '\n')
      const result = run(distribution, 'security', [file], directory)
      expect(result.output.findings).toContainEqual(expect.objectContaining({ rule_id: 'PATH_TRAVERSAL' }))
    }
  )

  it('treats Python stdin writes as pipe data, not file paths', () => {
    const directory = fixture()
    const source = write(directory, 'tests/send.py', 'process.stdin.write(request)\nchild . stdin . write (request)\n')
    const result = run(distribution, 'security', [source], directory)
    expect(result.status).toBe(0)
    expect(result.output).toMatchObject({ complete: true, files_scanned: 1, passed: true, findings: [] })
  })

  it('keeps file access and other diagnostics beside Python stdin writes', () => {
    const directory = fixture()
    const source = write(
      directory,
      'send.py',
      [
        'process.stdin.write(request); open(args.path)',
        'process.stdin.write(read(request.path))',
        'write(input.path)',
        'file.write(request)',
        'process.other_stdin.write(request)',
        'process.stdin.write(request); breakpoint()',
      ].join('\n')
    )
    const result = run(distribution, 'security', [source], directory)
    expect(result.status).toBe(1)
    expect(result.output.findings).toEqual([
      ...[1, 2, 3, 4, 5].map((line_number) =>
        expect.objectContaining({ rule_id: 'PATH_TRAVERSAL', severity: 'high', line_number })
      ),
      expect.objectContaining({ rule_id: 'DEBUG_BREAKPOINT', line_number: 6 }),
    ])
  })

  it.each(['working', 'staged', 'committed'])('relates explicitly selected API docs to changed code in %s', (mode) => {
    const directory = repository()
    const doc = 'docs/management-api-v0.md'
    write(directory, 'README.md', '# Project\n')
    write(directory, doc, '# Management API\n')
    git(directory, 'add', '.')
    git(directory, 'commit', '-qm', 'test: document APIs')
    const source = write(directory, 'internal/api/handlers/management/usage.go', '// change\n'.repeat(60))
    const related = write(directory, doc, '# Management API\n\nUsage\n')
    const other = write(directory, 'docs/billing-api-v0.md', '# Billing API\n')
    const notes = write(directory, 'docs/management-notes.md', '# Notes\n')
    if (mode !== 'working') {
      git(directory, 'add', '.')
    }
    if (mode === 'committed') {
      git(directory, 'commit', '-qm', 'test: update APIs')
    }
    const args = [source, other, notes, '--mode', mode]
    const result = run(distribution, 'change', [related, ...args], directory)
    expect(result.status).toBe(0)
    expect(result.output.doc_sync).toEqual({
      'README.md': { exists: true, updated: false },
      [doc]: { exists: true, updated: true },
    })
    expect(result.output.issues?.some((issue) => issue.message.includes('相关文档未更新'))).toBe(false)
    for (const scope of [args, [directory, '--mode', mode]]) {
      const unrelated = run(distribution, 'change', scope, directory)
      expect(unrelated.output.doc_sync).toEqual({ 'README.md': { exists: true, updated: false } })
      expect(unrelated.output.issues).toContainEqual(
        expect.objectContaining({ severity: 'warning', message: expect.stringContaining('相关文档未更新') })
      )
    }
  })

  it.each(['ignored.local.ts', 'build/nested.ts'])(
    'includes an explicitly selected ignored file with a visible notice: %s',
    (target) => {
      const directory = repository()
      write(directory, '.gitignore', '*.local.ts\nbuild/\nsrc/clean.ts\n')
      write(directory, 'ignored.local.ts', 'const value = 1\n')
      write(directory, 'build/nested.ts', 'const value = 2\n')
      const result = run(distribution, 'change', [join(directory, target)], directory)
      expect(result.status).toBe(0)
      expect(result.output).toMatchObject({
        complete: true,
        passed: true,
        changes: [expect.objectContaining({ path: target, type: 'added', additions: 1, is_ignored: true })],
      })
      expect(result.output.issues).toContainEqual(
        expect.objectContaining({ severity: 'info', message: expect.stringContaining('显式指定的 Git 忽略文件') })
      )
      const tracked = run(distribution, 'change', [join(directory, 'src/clean.ts')], directory)
      expect(tracked.status).toBe(0)
      expect(tracked.output).toMatchObject({ complete: true, passed: true, changes: [] })
    }
  )

  it('reports an explicitly selected ignored directory as incomplete', () => {
    const directory = repository()
    write(directory, '.gitignore', 'build/\n')
    write(directory, 'build/nested.ts', 'const value = 2\n')
    const result = run(distribution, 'change', [join(directory, 'build')], directory)
    expect(result.status).toBe(2)
    expect(result.output).toMatchObject({
      complete: false,
      passed: false,
      error: expect.stringContaining('ignored by Git'),
    })
  })

  it.each([
    'self, first, second=(22, 24, 22), third="x,y", fourth={"key": (1, 2)}, fifth=None',
    'self, first, second, third, fourth, fifth=(22, 24, 22)',
    'self, first, second, third, fourth, fifth=lambda x, y: x + y',
    'self: "Owner", first, /, second=(1, 2), *, third=None, fourth=None, fifth=None',
    'cls: "Owner", first, second, third, *args, **kwargs',
    'self, first, second=lambda x, y: (x, y), third=None, fourth=None, fifth=None',
    [
      '',
      '    self,',
      '    first: tuple[int, int],',
      '    second=(1, 2), # default',
      '    third="x,y",',
      '    fourth=None,',
      '    fifth=None,',
      '',
    ].join('\n'),
  ])('counts Python syntax parameters without default-value separators: %s', (parameters) => {
    const directory = fixture()
    const source = write(directory, 'source.py', `def values(${parameters}):\n    return None\n`)
    const result = run(distribution, 'quality', [source], directory)
    expect(result.output.complete).toBe(true)
    expect(result.output.issues?.filter((entry) => entry.rule_id === 'FUNCTION_PARAMETERS')).toEqual([])
  })

  it('retains the Python six-parameter warning and reports incomplete signatures', () => {
    const directory = fixture()
    const source = write(directory, 'source.py', 'def values(self, a, b, c, d, e, f):\n    return None\n')
    const result = run(distribution, 'quality', [source], directory)
    expect(result.output.issues).toContainEqual(
      expect.objectContaining({
        rule_id: 'FUNCTION_PARAMETERS',
        message: expect.stringContaining('(6 > 5)'),
      })
    )
    write(directory, 'source.py', 'def values(first, second=(1, 2):\n    return None\n')
    const invalid = run(distribution, 'quality', [source], directory)
    expect(invalid.status).toBe(2)
    expect(invalid.output.complete).toBe(false)
  })

  it.each(['quality', 'security'] as const)('declares %s file type scopes without claiming TOML coverage', (gate) => {
    const directory = fixture()
    write(directory, 'source.ts', 'export const value = 1\n')
    const config = write(directory, 'permissions.toml', 'permissions = []\n')
    const supported = run(distribution, gate, [directory], directory)
    expect(supported.output).toMatchObject({
      complete: true,
      files_scanned: 1,
      supported_file_types: expect.arrayContaining(['.ts']),
    })
    const unsupported = run(distribution, gate, [config], directory)
    expect(unsupported.status).toBe(2)
    expect(unsupported.output.complete).toBe(false)
    expect(unsupported.output.scan_errors).toContainEqual(expect.objectContaining({ code: 'UNSUPPORTED_TYPE' }))
  })

  it.each(['metadata', 'clippy'])('preserves %s failure execution with sanitized Cargo stderr', (stage) => {
    const directory = fixture()
    const manifest = write(directory, 'Cargo.toml', '[package]\nname="checks"\nversion="0.1.0"\n')
    write(directory, 'Cargo.lock', 'version = 3\n')
    const source = write(directory, 'src/lib.rs', 'pub fn work() {}\n')
    const secret = randomUUID()
    const stderr = [
      `error: failed to download \`cache-entry\` from https://user:${secret}@example.com/cache`,
      secret,
      '',
    ].join('\n')
    const metadata = { workspace_root: directory, packages: [{ id: 'checks', manifest_path: manifest }] }
    fakeExecutable(
      directory,
      'cargo',
      `
      if (process.argv[2] === ${JSON.stringify(stage)}) {
        process.stderr.write(${JSON.stringify(stderr)});
        process.exit(101);
      }
      console.log(${JSON.stringify(JSON.stringify(metadata))});
    `
    )
    const { runLanguageChecks } = loadModule(join(root, distribution, 'lib/language-checks.js')) as {
      runLanguageChecks: Analyze
    }
    const result = runLanguageChecks([source], limits)
    expect(result.checks[0]).toMatchObject({
      tool: 'clippy',
      status: 'unavailable',
      execution: {
        command: join(directory, 'bin/cargo'),
        args: expect.arrayContaining([stage, '--manifest-path', manifest, '--offline', '--frozen']),
        exit_code: 101,
        signal: null,
        stderr: expect.stringContaining('error: failed to download'),
        stderr_redacted: true,
      },
    })
    expect(JSON.stringify(result)).not.toContain(secret)
    expect(JSON.stringify(result)).toContain('[redacted-url]')
  })
})
