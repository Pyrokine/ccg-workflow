import fs from 'fs-extra'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'pathe'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { installBinaryFile } from '../installer-binary'
import { createInstallContext, workflowInstallConfig } from '../installer-context'

const exec = vi.hoisted(() => vi.fn())
vi.mock('node:child_process', async (load) => ({
  ...(await load<typeof import('node:child_process')>()),
  execFileSync: exec,
}))

const os = process.platform === 'win32' ? 'windows' : process.platform
const ext = os === 'windows' ? '.exe' : ''
const asset = `codeagent-wrapper-${os}-${process.arch === 'arm64' ? 'arm64' : 'amd64'}${ext}`
const release = 'https://github.com/Pyrokine/ccg-workflow/releases/download/preset'
const metadata = 'https://api.github.com/repos/Pyrokine/ccg-workflow/releases/tags/preset'
const binary = 'new wrapper'
const digest = createHash('sha256').update(binary).digest('hex')
const sums = `${digest.toUpperCase()} *${asset}\r\n`
let root: string
let installed: string
let responses: Map<string, string>
let version: string
const probe = vi.fn()

beforeEach(async () => {
  root = await fs.mkdtemp(join(tmpdir(), 'ccg wrapper '))
  installed = join(root, 'bin', `codeagent-wrapper${ext}`)
  await fs.outputFile(installed, 'previous wrapper')
  responses = new Map([
    [`${release}/SHA256SUMS`, sums],
    [`${release}/${asset}`, binary],
  ])
  version = '5.16.0-aug.2'
  probe.mockClear()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(null, { status: 404 }))
  )
  exec.mockImplementation((file: string, args: string[]) => {
    if (file === installed) {
      return 'codeagent-wrapper version 0.0.1'
    }
    if (file !== 'curl') {
      probe(fs.readFileSync(file, 'utf8'), args)
      return `codeagent-wrapper version ${version}`
    }
    const body = responses.get(args.at(-1)!)
    if (body === undefined) {
      return '404'
    }
    fs.writeFileSync(args[args.indexOf('-o') + 1], body)
    return '200'
  })
})

afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  exec.mockReset()
  await fs.remove(root)
})

async function install() {
  const ctx = createInstallContext(root, true, workflowInstallConfig())
  await installBinaryFile(ctx)
  expect(await fs.readdir(join(root, 'bin'))).toEqual([`codeagent-wrapper${ext}`])
  expect(await fs.readFile(installed, 'utf8')).toBe(ctx.result.binInstalled ? binary : 'previous wrapper')
  return ctx.result
}

describe('preset wrapper integrity', () => {
  it('checks the download before probing its version and replacing the old wrapper', async () => {
    expect(await install()).toMatchObject({ binInstalled: true, binChecksum: 'verified', errors: [] })
    expect(probe).toHaveBeenCalledWith(binary, ['--version'])
    expect(fetch).not.toHaveBeenCalled()
  })

  it('checks a legacy preset with its exact GitHub asset digest only on a missing manifest', async () => {
    responses.delete(`${release}/SHA256SUMS`)
    responses.set(metadata, JSON.stringify({ assets: [{ name: asset, digest: `sha256:${digest}` }] }))
    expect(await install()).toMatchObject({ binChecksum: 'verified', binInstalled: true })
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('GitHub asset digest'))
  })

  it.each([
    [sums.replace(asset, `${asset}-other`), 'no entry'],
    ['invalid', 'Invalid'],
    [sums + sums, 'ambiguous'],
    [`${'0'.repeat(64)}  ${asset}`, 'mismatch'],
    [undefined, 'metadata unavailable'],
  ])('keeps invalid or unverifiable downloads out of the version probe (%s)', async (manifest, error) => {
    if (manifest === undefined) {
      responses.delete(`${release}/SHA256SUMS`)
    } else {
      responses.set(`${release}/SHA256SUMS`, manifest)
      responses.set(metadata, JSON.stringify({ assets: [{ name: asset, digest: `sha256:${digest}` }] }))
    }
    const result = await install()
    expect(result.errors[0]).toContain(error)
    expect(result.binInstalled).toBeUndefined()
    expect(result.binChecksum).toBeUndefined()
    expect(probe).not.toHaveBeenCalled()
  })

  it('rejects oversized manifests and missing legacy digests before downloading a wrapper', async () => {
    responses.set(`${release}/SHA256SUMS`, sums + '\n'.repeat(65536))
    expect((await install()).errors[0]).toContain('exceeds')
    responses.delete(`${release}/SHA256SUMS`)
    responses.set(metadata, JSON.stringify({ assets: [{ name: `${asset}-other`, digest: `sha256:${digest}` }] }))
    expect((await install()).errors[0]).toContain('Missing or invalid')
    expect(probe).not.toHaveBeenCalled()
  })

  it('preserves the previous file on a missing download or an unexpected version', async () => {
    responses.delete(`${release}/${asset}`)
    expect((await install()).errors[0]).toContain('no binary')
    expect(probe).not.toHaveBeenCalled()
    responses.set(`${release}/${asset}`, binary)
    version = '0.0.2'
    expect((await install()).errors[0]).toContain('Binary verification failed')
    expect(probe).toHaveBeenCalledOnce()
  })

  it('applies the same checks when curl is unavailable', async () => {
    exec
      .mockImplementationOnce(() => 'old')
      .mockImplementationOnce(() => {
        throw new Error('curl unavailable')
      })
    vi.mocked(fetch).mockResolvedValueOnce(new Response(`${digest}  ${asset}\n`))
    expect(await install()).toMatchObject({ binInstalled: true, binChecksum: 'verified' })
    expect(fetch).toHaveBeenCalledWith(`${release}/SHA256SUMS`, expect.anything())
  })
})
