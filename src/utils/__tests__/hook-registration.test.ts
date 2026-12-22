import fs from 'fs-extra'
import { tmpdir } from 'node:os'
import { join } from 'pathe'
import { expect, it } from 'vitest'
import { createInstallContext, workflowInstallConfig } from '../installer-context'
import { registerHooksInSettings } from '../installer-hooks'

it('updates duplicate CCG hooks in place without moving or dropping user handlers', async () => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'ccg hook order '))
  try {
    const ctx = createInstallContext(dir, true, workflowInstallConfig())
    const settings = join(dir, 'settings.json')
    const command = `node "${join(dir, 'hooks', 'ccg', 'session-start.js')}"`
    const stale = { type: 'command', command, timeout: 15000 }
    const before = { matcher: 'startup', hooks: [{ type: 'command', command: 'node before.js' }] }
    const after = { type: 'command', command: 'node after.js', timeout: 30 }
    await fs.writeJson(settings, {
      hooks: { SessionStart: [before, { hooks: [stale] }, { matcher: 'resume', hooks: [after, stale] }] },
    })
    for (let pass = 0; pass < 2; pass++) {
      await registerHooksInSettings(ctx)
      expect(ctx.result.errors).toEqual([])
      expect((await fs.readJson(settings)).hooks.SessionStart).toEqual([
        before,
        { matcher: 'startup|resume|clear|compact|fork', hooks: [{ ...stale, timeout: 15 }] },
        { matcher: 'resume', hooks: [after] },
      ])
    }
  } finally {
    await fs.remove(dir)
  }
})
