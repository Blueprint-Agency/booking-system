/**
 * Verification scaffolding, run by `stack.mjs up` against the throwaway
 * database only: give the super portal's operators (PLATFORM_ADMIN_EMAIL, set by
 * stack.mjs to sink addresses) a password, hashed as Better Auth hashes one, and
 * sign the first of them in, which sets up their authenticator. The others are
 * left without one, for drives of the setup itself.
 *
 * A real operator sets the password from an emailed link; under NODE_ENV=test that
 * mail is discarded, so the run writes the credential the link would have. The
 * sign-in is a real one, against the app in this process, where the emailed code
 * can be read. Prints the authenticator's key as `VERIFY_SUPER_KEY=…`.
 * Run with be/'s tsx and the environment stack.mjs builds.
 */
import '../../../../be/src/db/url'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import path from 'node:path'
import * as schema from '../../../../be/src/db/schema'
import { ensureAuthUser, hasPassword } from '../../../../be/src/services/auth/auth-users'
import { signInOperator } from '../../../../be/src/test/operator-sign-in'

const beRequire = createRequire(path.resolve(__dirname, '../../../../be/package.json'))
const postgres = beRequire('postgres')
const { drizzle } = beRequire('drizzle-orm/postgres-js')
const { hashPassword } = beRequire('better-auth/crypto')

async function main() {
  const emails = process.env.PLATFORM_ADMIN_EMAIL?.split(',') ?? []
  const password = process.env.VERIFY_SUPER_PASSWORD
  if (!emails[0] || !password) throw new Error('PLATFORM_ADMIN_EMAIL and VERIFY_SUPER_PASSWORD are required')
  if (!process.env.POSTGRES_DB?.startsWith('reservetoday-verify')) throw new Error('refusing: only the verification database')

  const client = postgres(process.env.DATABASE_URL!, { max: 1 })
  try {
    const db = drizzle(client, { schema })
    for (const email of emails) {
      const userId = await ensureAuthUser(db, 'platform', { email, name: 'Verify super admin' })
      if (await hasPassword(db, 'platform', userId)) continue
      await db.insert(schema.platformAuthAccounts).values({
        id: randomUUID(),
        accountId: userId,
        providerId: 'credential',
        userId,
        password: await hashPassword(password),
      })
    }
    const { default: app } = await import('../../../../be/src/app')
    const { discardedMail } = await import('../../../../be/src/lib/mailer')
    const { key } = await signInOperator({
      post: async (url, body, headers) =>
        app.request(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Origin: 'http://admin.portal.localhost:3001', ...headers },
          body: JSON.stringify(body),
        }),
      mail: discardedMail,
      email: emails[0],
      password,
    })
    console.log(`VERIFY_SUPER_KEY=${key}`)
  } finally {
    await client.end({ timeout: 5 })
  }
}

main().then(
  () => process.exit(0),
  err => {
    console.error(err)
    process.exit(1)
  },
)
