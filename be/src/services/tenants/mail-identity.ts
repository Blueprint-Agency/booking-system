import { eq, sql } from 'drizzle-orm'
import { db } from '../../db'
import { tenantSettings } from '../../db/schema/tenancy'
import { PLATFORM_MAIL_FROM_NAME } from '../../lib/mailer'

/**
 * The identity one tenant's transactional mail wears.
 *
 * Two fields, and the missing third is the point. `fromName` and `replyTo` are
 * the parts of an identity that need no DNS from anyone, so they are per tenant
 * from the moment its row exists. The **envelope address is not here at all**,
 * because it is not the tenant's to choose: sending as `hello@a-studio.com`
 * through the platform's Resend domain fails that domain's SPF and carries no
 * DKIM for it, so `sendMail` always uses the platform's own address
 * (`PLATFORM_MAIL_FROM_EMAIL`, the same for every studio and every reader).
 *
 * `tenant_settings.mail_from_email` therefore exists as a column and is
 * deliberately **not read**. Returning it would be worse than ignoring it: a
 * studio given a delegated address would look configured while its mail kept
 * leaving on the platform's, with nothing to say so. It becomes readable at the
 * same moment it becomes honourable — when the super portal can verify the
 * domain's records, step 2 of the upgrade path in docs/md/mail-identity.md.
 */
type TenantMailIdentity = {
  /** The studio's Display name: what its emails are signed with and call it. */
  fromName: string
  /** The studio's formal Business name: what its card charges carry. */
  businessName: string
  replyTo: string | null
  /** The studio's logo (`tenant_settings.logo_url`), drawn in its emails' header. */
  logoUrl: string | null
}

type IdentityRow = {
  tenant_name: string
  /** Null only where the studio has no settings row yet: the column is NOT NULL (migration 0115). */
  business_name: string | null
  /** Null where no settings row, or none was ever set (an old archive). */
  display_name: string | null
  reply_to: string | null
}

/** A tenant row changes about never, and every email sent is one of these. */
const TTL_MS = 60_000
const cache = new Map<string, { at: number; value: TenantMailIdentity }>()

/** Called whenever a tenant's settings are written, so no stale name is sent. */
export function forgetCachedMailIdentity(tenantId?: string) {
  if (tenantId) cache.delete(tenantId)
  else cache.clear()
}

/**
 * Read the current transaction's mail identity, falling back to the platform's.
 *
 * The lookup goes through `current_tenant_mail_identity()` (migration 0036)
 * rather than a plain select, because the application role has no SELECT on the
 * mail columns of `tenant_settings` — deliberately, since that table carries no
 * Row-Level Security policy. The function answers only for the tenant whose
 * context is open, so this cannot read another studio's identity even if asked.
 *
 * The `tenantId` argument is the cache key, not the lookup key: it must be the
 * tenant whose `withTenant` scope this call is running inside, which is what
 * every caller already has in hand.
 *
 * Falls back rather than throwing. A missing settings row must not stop a
 * booking confirmation going out; a plainly-addressed email is better than none.
 */
export async function tenantMailIdentity(tenantId: string): Promise<TenantMailIdentity> {
  const cached = cache.get(tenantId)
  if (cached && Date.now() - cached.at < TTL_MS) return cached.value

  // `from_email` is in the function's result and is not selected — see the note
  // on `TenantMailIdentity`. The column is not honourable until a domain can be
  // verified, and reading it would make a tenant look configured when it isn't.
  // Nor is `from_name`: the Business name supersedes it, and is never
  // blank wherever a settings row exists (NOT NULL, trimmed when saved, and a
  // blank one filled by migration 0115's trigger), so it would never be reached.
  const rows = (await db.execute(
    sql`SELECT tenant_name, business_name, display_name, reply_to FROM current_tenant_mail_identity()`,
  )) as unknown as IdentityRow[]

  // The Display name (migration 0120): the everyday name the studio's apps
  // call it by, which its admin sets on Business details. Without one, its
  // Business name, the formal name it trades under; a studio with no
  // settings row yet has neither, and is named by its Domain name. No row at
  // all (no Tenant context open) is the platform's name.
  const row = rows[0]
  const businessName = (row?.business_name ?? row?.tenant_name) || PLATFORM_MAIL_FROM_NAME
  // The logo is branding, which the application role may read straight from
  // `tenant_settings` (db/roles.ts), unlike the mail columns above.
  const [branding] = row
    ? await db.select({ logoUrl: tenantSettings.logoUrl }).from(tenantSettings).where(eq(tenantSettings.tenantId, tenantId)).limit(1)
    : []
  const value: TenantMailIdentity = {
    fromName: row?.display_name?.trim() || businessName,
    businessName,
    replyTo: row?.reply_to || null,
    logoUrl: branding?.logoUrl?.trim() || null,
  }

  cache.set(tenantId, { at: Date.now(), value })
  return value
}

/**
 * The studio's everyday name, its Display name, wherever the platform speaks
 * on its behalf in words — the inviter shown on an invitation, an email.
 * Same lookup and the same fallback as the envelope, so the From name and the
 * words under it agree. A name that renders empty is worse than one that
 * renders the platform's.
 */
export async function tenantDisplayName(tenantId: string): Promise<string> {
  return (await tenantMailIdentity(tenantId)).fromName
}

/**
 * The studio's formal name, its Business name, wherever money is described:
 * the line copy on a Stripe charge, and so the member's card statement, which
 * should name the same business as the Receipt for it.
 */
export async function tenantBusinessName(tenantId: string): Promise<string> {
  return (await tenantMailIdentity(tenantId)).businessName
}
