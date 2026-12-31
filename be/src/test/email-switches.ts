import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { emailSwitches } from '../db/schema/content'
import { STUDIO_EMAILS, type StudioEmailSlug } from '../services/notifications/switches'

/** Set a studio's switch for each of `slugs`, whatever it holds now. */
export async function switchEmails(
  db: PostgresJsDatabase<any>,
  tenantId: string,
  slugs: readonly StudioEmailSlug[],
  enabled: boolean,
): Promise<void> {
  await db
    .insert(emailSwitches)
    .values(slugs.map(slug => ({ tenantId, slug, enabled })))
    .onConflictDoUpdate({ target: [emailSwitches.tenantId, emailSwitches.slug], set: { enabled } })
}

/**
 * Switch every email on at a studio. Many are off by default, and a test of
 * what an email says needs a studio that sends it. The harness does this for
 * its two; a test that makes its own studio calls it.
 */
export const switchOnEveryEmail = (db: PostgresJsDatabase<any>, tenantId: string) =>
  switchEmails(db, tenantId, Object.keys(STUDIO_EMAILS) as StudioEmailSlug[], true)
