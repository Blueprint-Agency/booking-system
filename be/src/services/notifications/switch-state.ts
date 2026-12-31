import { and, eq, sql } from 'drizzle-orm'
import { db } from '../../db'
import { emailSwitches } from '../../db/schema/content'
import { auditLog } from '../../db/schema/ledger'
import { NotFoundError } from '../../shared/errors'
import { isStudioEmailSlug, STUDIO_EMAILS, type EmailAudience, type StudioEmailSlug } from './switches'

/** One of the studio's emails as its admin sees it. */
export interface StudioEmail {
  slug: StudioEmailSlug
  name: string
  audience: EmailAudience
  enabled: boolean
}

/** Whether `slug` goes out at this studio: its switch, or the email's default where it has none. */
export async function emailEnabled(tenantId: string, slug: StudioEmailSlug): Promise<boolean> {
  const [row] = await db
    .select({ enabled: emailSwitches.enabled })
    .from(emailSwitches)
    .where(and(eq(emailSwitches.tenantId, tenantId), eq(emailSwitches.slug, slug)))
  return row?.enabled ?? STUDIO_EMAILS[slug].onByDefault
}

/** Every email the studio sends, grouped by who receives it. */
export async function listStudioEmails(tenantId: string): Promise<Record<EmailAudience, StudioEmail[]>> {
  const rows = await db
    .select({ slug: emailSwitches.slug, enabled: emailSwitches.enabled })
    .from(emailSwitches)
    .where(eq(emailSwitches.tenantId, tenantId))
  const stored = new Map(rows.map(r => [r.slug, r.enabled]))
  const groups: Record<EmailAudience, StudioEmail[]> = { member: [], staff: [] }
  for (const [slug, { name, audience, onByDefault }] of Object.entries(STUDIO_EMAILS)) {
    groups[audience].push({
      slug: slug as StudioEmailSlug,
      name,
      audience,
      enabled: stored.get(slug) ?? onByDefault,
    })
  }
  return groups
}

/**
 * Switch one email on or off for the whole studio, with an audit row when it
 * changes. `email_not_found` for a slug the studio does not send.
 */
export async function setEmailSwitch(
  tenantId: string,
  slug: string,
  enabled: boolean,
  actorStaffId: string,
): Promise<StudioEmail> {
  if (!isStudioEmailSlug(slug)) throw new NotFoundError('email_not_found')
  const { name, audience, onByDefault } = STUDIO_EMAILS[slug]

  // One statement, so two admins switching the same email at once take turns on
  // the row. It returns a row only when it wrote one: an insert (the email was at
  // its default), or an update that changed the value. `xmax = 0` marks the insert.
  const [written] = await db
    .insert(emailSwitches)
    .values({ tenantId, slug, enabled })
    .onConflictDoUpdate({
      target: [emailSwitches.tenantId, emailSwitches.slug],
      set: { enabled },
      setWhere: sql`${emailSwitches.enabled} <> ${enabled}`,
    })
    .returning({ id: emailSwitches.id, inserted: sql<boolean>`xmax = 0` })

  const from = written?.inserted ? onByDefault : !enabled
  if (written && from !== enabled) {
    await db.insert(auditLog).values({
      tenantId,
      actorStaffId,
      actorType: 'staff',
      action: 'email_switch_changed',
      targetTable: 'email_switches',
      targetId: written.id,
      payload: { slug, from, to: enabled },
    })
  }
  return { slug, name, audience, enabled }
}
