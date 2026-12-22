import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runCli } from '../../cli-setup'
import { init } from '../init'
import { showMainMenu } from '../menu'
import { update } from '../update'

vi.mock('../../utils/config', async (original) => ({
  ...(await original<typeof import('../../utils/config')>()),
  readCcgConfig: async () => null,
}))
vi.mock('../init', () => ({ init: vi.fn() }))
vi.mock('../menu', () => ({ showMainMenu: vi.fn() }))
vi.mock('../update', () => ({ update: vi.fn() }))

const ccg = (...args: string[]) => runCli(['node', 'ccg', ...args])
const tty = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY')
const exitCode = process.exitCode

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'info').mockImplementation(() => {})
  process.exitCode = undefined
})

afterEach(() => {
  process.exitCode = exitCode
  if (tty) {
    Object.defineProperty(process.stdin, 'isTTY', tty)
  } else {
    Reflect.deleteProperty(process.stdin, 'isTTY')
  }
  vi.restoreAllMocks()
})

describe('CLI dispatch', () => {
  it('opens the same menu with no command and with the menu alias', async () => {
    await ccg()
    await ccg('menu', '--lang', 'en')
    expect(showMainMenu).toHaveBeenCalledTimes(2)
    expect(process.exitCode).toBeUndefined()
  })

  it('dispatches interactive updates and waits for action failures', async () => {
    Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true })
    await ccg('update')
    expect(update).toHaveBeenCalledTimes(1)
    expect(process.exitCode).toBeUndefined()
    vi.mocked(update).mockRejectedValueOnce(new Error('update failed'))
    await expect(ccg('update')).rejects.toThrow('update failed')
  })

  it('keeps help and unattended init available without prompting for updates', async () => {
    Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true })
    await ccg('update', '--help')
    expect(console.info).toHaveBeenCalledWith(expect.stringContaining('ccg update'))
    expect(console.info).toHaveBeenCalledWith(expect.stringContaining('ccg menu'))
    await ccg('i', '--skip-prompt', '--skip-mcp', '--force')
    expect(init).toHaveBeenCalledWith(expect.objectContaining({ skipPrompt: true, skipMcp: true, force: true }))
    expect(process.exitCode).toBeUndefined()
    await ccg('update')
    expect(update).not.toHaveBeenCalled()
    expect(process.exitCode).toBe(1)
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('ccg update'))
  })

  it.each([
    { args: ['missing-command'], message: '未知子命令: missing-command', hint: 'ccg --help' },
    { args: ['doctor', '--bogus'], message: 'Unknown option `--bogus`', hint: 'ccg --help' },
    { args: ['menu', 'extra'], message: 'Unused args: `extra`', hint: 'ccg --help' },
    { args: ['config', 'other'], message: '未知子命令: other', hint: 'mcp' },
  ])('reports $args on stderr without running the menu or printing a stack', async ({ args, message, hint }) => {
    await ccg(...args)
    expect(process.exitCode).toBe(1)
    expect(showMainMenu).not.toHaveBeenCalled()
    expect(console.error).toHaveBeenCalledTimes(2)
    expect(console.error).toHaveBeenNthCalledWith(1, expect.stringContaining(message))
    expect(console.error).toHaveBeenNthCalledWith(2, expect.stringContaining(hint))
    expect(vi.mocked(console.error).mock.calls.flat().join('\n')).not.toMatch(/\n\s+at /)
  })
})
