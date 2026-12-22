import ansis from 'ansis'
import fs from 'fs-extra'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { rename, writeFile } from 'node:fs/promises'
import { join } from 'pathe'
import type { InstallContext } from './installer-context'

/**
 * Expected codeagent-wrapper binary version.
 * Must match the `version` constant in codeagent-wrapper/main.go.
 * When this differs from the installed binary, update triggers re-download.
 */
const EXPECTED_BINARY_VERSION = '5.16.0-aug.2'

const GITHUB_REPO = 'Pyrokine/ccg-workflow'
const RELEASE_TAG = 'preset'
const RELEASE_URL = `https://github.com/${GITHUB_REPO}/releases/download/${RELEASE_TAG}`
const WRAPPER_NAME = process.platform === 'win32' ? 'codeagent-wrapper.exe' : 'codeagent-wrapper'
const MAX_METADATA_BYTES = 64 * 1024

async function fetchFile(url: string, destPath: string, timeoutMs: number, maxBytes?: number): Promise<number> {
  const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })
  const body = response.body
  if (response.url && !response.url.startsWith('https://')) {
    await body?.cancel()
    throw new Error('Expected an HTTPS release download')
  }
  if (response.status !== 200 || !body) {
    await body?.cancel()
    if (response.status === 404) {
      return 404
    }
    throw new Error(`HTTP ${response.status} or empty response from ${url}`)
  }
  async function* chunks(stream: AsyncIterable<Uint8Array>) {
    let bytes = 0
    for await (const chunk of stream) {
      bytes += chunk.length
      if (maxBytes && bytes > maxBytes) {
        throw new Error(`Release metadata exceeds ${maxBytes} bytes`)
      }
      yield chunk
    }
  }
  await writeFile(destPath, chunks(body))
  return 200
}

async function downloadFromUrl(url: string, destPath: string, timeoutMs: number, maxBytes?: number): Promise<number> {
  // curl 支持系统代理，参数数组保留安装路径中的空格和特殊字符
  const args = ['-q', '-sSL', '--proto', '=https', '--max-time', String(Math.ceil(timeoutMs / 1000))]
  if (maxBytes) {
    args.push('--max-filesize', String(maxBytes))
  }
  args.push('-o', destPath, '-w', '%{http_code}', url)
  for (let attempt = 1; ; attempt++) {
    let status: number
    try {
      status = Number(execFileSync('curl', args, { stdio: 'pipe', timeout: timeoutMs + 5000 }))
    } catch {
      status = 0
    }
    if (status === 200 || status === 404) {
      return status
    }
    console.warn(`curl could not download ${url}; retrying with Node.js`)
    try {
      return await fetchFile(url, destPath, timeoutMs, maxBytes)
    } catch (error) {
      if (attempt >= 2) {
        throw error
      }
      await new Promise((resolve) => setTimeout(resolve, 2000))
    }
  }
}

async function releaseMetadata(url: string, path: string): Promise<string | undefined> {
  if ((await downloadFromUrl(url, path, 20_000, MAX_METADATA_BYTES)) === 404) {
    return undefined
  }
  if ((await fs.stat(path)).size > MAX_METADATA_BYTES) {
    throw new Error(`Release metadata exceeds ${MAX_METADATA_BYTES} bytes`)
  }
  return fs.readFile(path, 'utf8')
}

// 旧版 preset 没有清单，使用 GitHub 为同一发布文件记录的摘要
async function githubAssetChecksum(binaryName: string, path: string): Promise<string> {
  const url = `https://api.github.com/repos/${GITHUB_REPO}/releases/tags/${RELEASE_TAG}`
  const metadata = await releaseMetadata(url, path)
  if (!metadata) {
    throw new Error('GitHub release metadata unavailable')
  }
  const assets = JSON.parse(metadata)?.assets
  if (!Array.isArray(assets)) {
    throw new Error('Invalid GitHub release metadata')
  }
  const matches = assets.filter((asset) => asset?.name === binaryName)
  const digest = matches[0]?.digest
  if (matches.length !== 1 || typeof digest !== 'string' || !/^sha256:[0-9a-f]{64}$/i.test(digest)) {
    throw new Error(`Missing or invalid GitHub SHA-256 digest for ${binaryName}`)
  }
  console.warn(`SHA256SUMS not published; verifying ${binaryName} against the GitHub asset digest`)
  return digest.slice(7).toLowerCase()
}

async function expectedChecksum(binaryName: string, directory: string): Promise<string> {
  const path = join(directory, 'SHA256SUMS')
  const manifest = await releaseMetadata(`${RELEASE_URL}/SHA256SUMS`, path)
  if (manifest === undefined) {
    return githubAssetChecksum(binaryName, path)
  }
  const lines = manifest.split(/\r?\n/)
  let expected = ''
  for (const line of lines) {
    if (!line) {
      continue
    }
    const match = /^([0-9a-f]{64}) [ *](\S+)$/i.exec(line)
    if (!match || (match[2] === binaryName && expected)) {
      throw new Error('Invalid or ambiguous SHA256SUMS')
    }
    if (match[2] === binaryName) {
      expected = match[1].toLowerCase()
    }
  }
  if (!expected) {
    throw new Error(`SHA256SUMS has no entry for ${binaryName}`)
  }
  return expected
}

/** Download codeagent-wrapper binary from the fork GitHub Release. */
async function downloadBinaryFromRelease(binaryName: string, directory: string): Promise<string> {
  const expected = await expectedChecksum(binaryName, directory)
  const path = join(directory, WRAPPER_NAME)
  if ((await downloadFromUrl(`${RELEASE_URL}/${binaryName}`, path, 120_000)) !== 200) {
    throw new Error(`GitHub Release has no binary: ${binaryName}`)
  }
  const hash = createHash('sha256')
  for await (const chunk of fs.createReadStream(path)) {
    hash.update(chunk)
  }
  if (hash.digest('hex') !== expected) {
    throw new Error(`SHA-256 mismatch for ${binaryName}`)
  }
  if (process.platform !== 'win32') {
    await fs.chmod(path, 0o755)
  }
  return path
}

/** Resolve platform-specific binary name. Returns null for unsupported platforms. */
function getBinaryName(): string | null {
  const osMap: Record<string, string> = { darwin: 'darwin', linux: 'linux', win32: 'windows' }
  const os = osMap[process.platform]
  if (!os || (process.arch !== 'arm64' && process.arch !== 'x64')) {
    return null
  }
  const arch = process.arch === 'arm64' ? 'arm64' : 'amd64'
  const ext = process.platform === 'win32' ? '.exe' : ''
  return `codeagent-wrapper-${os}-${arch}${ext}`
}

function binaryVersion(binaryPath: string): string | undefined {
  try {
    const output = execFileSync(binaryPath, ['--version'], { stdio: 'pipe', timeout: 10_000 }).toString().trim()
    return output.replace(/^.*version\s*/, '')
  } catch {
    return undefined
  }
}

/** Check if the installed wrapper can run --version. */
export async function verifyBinary(installDir: string): Promise<boolean> {
  return binaryVersion(join(installDir, 'bin', WRAPPER_NAME)) !== undefined
}

/** Check if the installed binary version matches the expected version. */
export async function verifyBinaryVersion(installDir: string): Promise<boolean> {
  return binaryVersion(join(installDir, 'bin', WRAPPER_NAME)) === EXPECTED_BINARY_VERSION
}

/** Show recovery instructions for init and update. */
export function showBinaryDownloadWarning(binDir: string): void {
  const binaryName = getBinaryName()
  console.log(ansis.red.bold('  ⚠ codeagent-wrapper 安装或校验失败 / Installation or verification failed'))
  console.log(ansis.yellow('  使用多模型命令前请检查 wrapper / Check the wrapper before using multi-model commands'))
  if (!binaryName) {
    console.log(ansis.red(`  Unsupported platform: ${process.platform}/${process.arch}`))
    return
  }
  console.log(ansis.cyan(`  https://github.com/${GITHUB_REPO}/releases/tag/${RELEASE_TAG}`))
  console.log(ansis.white(`  下载并校验 / Download and verify: ${binaryName} (SHA256SUMS)`))
  console.log(ansis.white(`  校验通过后安装到 / Install after verification: ${join(binDir, WRAPPER_NAME)}`))
  if (process.platform !== 'win32') {
    console.log(ansis.white('  设置可执行权限 / Make the file executable (chmod +x)'))
  }
}

/** Download only when the installed wrapper is missing or outdated. */
export async function installBinaryFile(ctx: InstallContext): Promise<void> {
  const binDir = join(ctx.installDir, 'bin')
  const destBinary = join(binDir, WRAPPER_NAME)
  let directory: string | undefined
  try {
    if (binaryVersion(destBinary) === EXPECTED_BINARY_VERSION) {
      ctx.result.binChecksum = 'unverified'
    } else {
      const binaryName = getBinaryName()
      if (!binaryName) {
        throw new Error(`Unsupported platform: ${process.platform}/${process.arch}`)
      }
      await fs.ensureDir(binDir)
      directory = await fs.mkdtemp(join(binDir, '.wrapper-'))
      const tempBinary = await downloadBinaryFromRelease(binaryName, directory)
      if (binaryVersion(tempBinary) !== EXPECTED_BINARY_VERSION) {
        throw new Error(`Binary verification failed: expected codeagent-wrapper ${EXPECTED_BINARY_VERSION}`)
      }
      await rename(tempBinary, destBinary)
      ctx.result.binChecksum = 'verified'
    }
    ctx.result.binPath = binDir
    ctx.result.binInstalled = true
  } catch (error) {
    ctx.result.errors.push(`Failed to install codeagent-wrapper (non-blocking): ${error}`)
  } finally {
    if (directory) {
      await fs.remove(directory).catch((error) => ctx.result.errors.push(`Wrapper cleanup failed: ${error}`))
    }
  }
}
