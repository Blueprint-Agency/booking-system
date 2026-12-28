import { Hono, type Context } from 'hono'
import { zValidator } from '@hono/zod-validator'
import { z } from 'zod'
import {
  confirmAuthenticator,
  confirmSetupEmail,
  regenerateBackupCodes,
  sendSetupCode,
  startAuthenticator,
  type Operator,
} from '../../services/auth/operator-two-factor-setup'

/**
 * An operator's own two-factor (`services/auth/operator-two-factor-setup.ts`).
 *
 * `setup` is behind `requirePlatformOperator`, which asks for no second factor:
 * it is how one is set up. `backupCodes` is behind the whole gate.
 */

const code = zValidator('json', z.object({ code: z.string().trim().min(1).max(20) }))

const operator = (c: Context): Operator => ({ ...c.get('platformOperator'), from: c.req.raw.headers })

export const setup = new Hono()
  .post('/email-code', async c => {
    await sendSetupCode(operator(c))
    return c.json({ sent: true })
  })
  .post('/email-code/confirm', code, async c => {
    await confirmSetupEmail(operator(c), c.req.valid('json').code)
    return c.json({ confirmed: true })
  })
  .post('/authenticator', async c => c.json(await startAuthenticator(operator(c))))
  .post('/authenticator/confirm', code, async c => {
    const { backupCodes } = await confirmAuthenticator(operator(c), c.req.valid('json').code)
    return c.json({ backup_codes: backupCodes })
  })

export const backupCodes = new Hono().post('/two-factor/backup-codes', code, async c => {
  const { backupCodes } = await regenerateBackupCodes(operator(c), c.req.valid('json').code)
  return c.json({ backup_codes: backupCodes })
})
