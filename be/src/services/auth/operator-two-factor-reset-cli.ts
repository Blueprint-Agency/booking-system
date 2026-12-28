/**
 * Clear one super portal operator's two-factor, for a lost phone with no backup
 * codes left. Run where the database is:
 *
 *   docker compose run --rm -T booking-be node --import tsx src/services/auth/operator-two-factor-reset-cli.ts <email>
 *
 * Their authenticator, backup codes and open sessions go, and the sign-in log
 * says so. Their password stays. Their next sign-in is a first one: password, a
 * code to their email, and a new authenticator. So make sure it is them asking.
 *
 * Runs as the application role, like the server. Safe to run twice.
 */
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** The CLI's work, without its exit. Leaves the database connection open, for a caller that goes on using it. */
export async function resetOperatorTwoFactor(address: string): Promise<{ sessionsEnded: number }> {
  const { db } = await import('../../db')
  const schema = await import('../../db/schema/auth')
  const { eq } = await import('drizzle-orm')
  const { recordAuthEvent } = await import('./auth-events')

  const email = address.trim().toLowerCase()
  return db.transaction(async tx => {
    // Locked as the setup locks it, so one half done meanwhile is cleared too.
    const [operator] = await tx
      .select({ id: schema.platformAuthUsers.id })
      .from(schema.platformAuthUsers)
      .where(eq(schema.platformAuthUsers.email, email))
      .for('update')
    if (!operator) throw new Error(`no super portal operator has the email ${email}`)

    await tx.delete(schema.platformAuthTwoFactors).where(eq(schema.platformAuthTwoFactors.userId, operator.id))
    await tx
      .update(schema.platformAuthUsers)
      .set({ twoFactorEnabled: false })
      .where(eq(schema.platformAuthUsers.id, operator.id))
    // A sign-in under way, waiting for its code, is one of these.
    await tx.delete(schema.platformAuthVerifications).where(eq(schema.platformAuthVerifications.value, operator.id))
    const ended = await tx
      .delete(schema.platformAuthSessions)
      .where(eq(schema.platformAuthSessions.userId, operator.id))
      .returning({ id: schema.platformAuthSessions.id })
    await recordAuthEvent(
      { pool: 'platform', kind: 'two_factor_reset', actorUserId: null, subjectUserId: operator.id, ip: null, userAgent: null },
      tx,
    )
    return { sessionsEnded: ended.length }
  })
}

async function main() {
  const [email] = process.argv.slice(2)
  if (!email) throw new Error('name the operator: operator-two-factor-reset-cli.ts <email>')
  const { closeDb } = await import('../../db')
  try {
    const { sessionsEnded } = await resetOperatorTwoFactor(email)
    console.log(`[operator-two-factor-reset] two-factor cleared, sessions ended: ${sessionsEnded}`)
  } finally {
    await closeDb()
  }
}

// Run as a script, not when imported (the tests call `resetOperatorTwoFactor`).
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(
    () => process.exit(0),
    err => {
      console.error('[operator-two-factor-reset] failed:', err instanceof Error ? err.message : err)
      process.exit(1)
    },
  )
}
