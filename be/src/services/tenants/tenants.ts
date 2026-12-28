import { and, eq, inArray, notLike, sql } from 'drizzle-orm'
import { db } from '../../db'
import { tenants, tenantSettings } from '../../db/schema/tenancy'
import type { TenantRow } from '../../db/schema/tenancy'
import type { TenantStatus } from '../../db/enums'
import { now as clockNow } from '../../lib/clock'
import { ConflictError } from '../../shared/errors'
import { E2E_SLUG_PREFIX, normaliseSlug } from './slug'
import { termEnded } from './term-dates'
import { neverFormerSlugs, unknownSlugs } from './unknown-slugs'

/**
 * What a studio publishes about itself: the branding both frontends render
 * before anyone has signed in.
 *
 * `tenant_settings` is the one Tenant-scoped table with no Row-Level Security
 * policy, because slug resolution reads it *before* any Tenant context exists —
 * so this narrow shape is what stands in for one. The rest of the row (the
 * mail-from identity, the waiver text) is not display data and is not read here;
 * `db/roles.ts` grants the application role SELECT on these columns only, so the
 * omission is enforced rather than merely observed, and a column added later is
 * unreadable until someone decides it is public.
 */
export type TenantDisplaySettings = {
  displayName: string | null
  logoUrl: string | null
  faviconUrl: string | null
  ogImageUrl: string | null
  tagline: string | null
  theme: unknown
  copy: unknown
}

const DISPLAY_SETTINGS = {
  displayName: tenantSettings.displayName,
  logoUrl: tenantSettings.logoUrl,
  faviconUrl: tenantSettings.faviconUrl,
  ogImageUrl: tenantSettings.ogImageUrl,
  tagline: tenantSettings.tagline,
  theme: tenantSettings.theme,
  copy: tenantSettings.copy,
}

export type ResolvedTenant = {
  tenant: TenantRow
  settings: TenantDisplaySettings | null
}

/**
 * Statuses a slug still resolves for. A `suspended` tenant resolves so the
 * frontends can render a "paused" page; an `archived` one is deliberately
 * indistinguishable from a slug that never existed.
 */
const RESOLVABLE: TenantStatus[] = ['active', 'suspended']

/**
 * Short-TTL memo in front of the lookup. Slug resolution now runs twice on a
 * request that names a tenant — once at the proxy's public call, once in the
 * backend's own tenant middleware — and a tenant row changes about never, so
 * the query is worth spending once a minute rather than once a request.
 *
 * Only real studios are in it, so arbitrary strings cannot fill it. Names that
 * are nobody's are remembered apart, briefly and only so many of them
 * (`unknown-slugs.ts`).
 */
const RESOLVE_CACHE_TTL_MS = 60_000
const resolveCache = new Map<string, { at: number; value: ResolvedTenant }>()
/** Same memo, keyed by id, for a row that changes about never. */
const tenantRowCache = new Map<string, { at: number; value: TenantRow }>()

/** Called whenever a tenant row is written, so the memo cannot serve a ghost. */
export function forgetCachedTenants() {
  resolveCache.clear()
  tenantRowCache.clear()
  unknownSlugs.clear()
  neverFormerSlugs.clear()
}

/**
 * Has this name been a studio's since the memo was last dropped? However long
 * ago it was read: it says whose budget a lookup comes out of (app.ts), not
 * what the lookup answers.
 */
export const isKnownSlug = (slug: string): boolean => resolveCache.has(normaliseSlug(slug))

/** Positive-only memo, for the same reason as `resolveCache`: a flood of
 *  unknown keys must not be able to pin arbitrary strings in memory. */
async function memoisedTenant(
  key: string,
  load: () => Promise<TenantRow | undefined>,
): Promise<TenantRow | null> {
  const cached = tenantRowCache.get(key)
  if (cached && Date.now() - cached.at < RESOLVE_CACHE_TTL_MS) return cached.value
  if (cached) tenantRowCache.delete(key)

  const row = await load()
  if (!row) return null
  tenantRowCache.set(key, { at: Date.now(), value: row })
  return row
}

/** The tenant row for an id already resolved. */
export async function loadTenantById(id: string): Promise<TenantRow | null> {
  return memoisedTenant(`id:${id}`, async () => {
    const [row] = await db.select().from(tenants).where(eq(tenants.id, id)).limit(1)
    return row
  })
}

/**
 * The studio's clock: its IANA zone, from the cached tenant row. Every date and
 * time a rule decides on, or writes into an email, is read in this zone
 * (`lib/studio-time`). Throws for a studio that does not exist: there is no
 * default zone and no UTC fallback, so a missing studio shows as the bug it is.
 */
export async function tenantTimezone(tenantId: string): Promise<string> {
  const tenant = await loadTenantById(tenantId)
  if (!tenant) throw new Error(`no studio ${tenantId} to read a time zone from`)
  return tenant.timezone
}

/**
 * Slug → tenant identity + settings. Sits on every request path (the frontend
 * proxy calls it for each incoming hostname), so it is one indexed lookup and
 * a left join, nothing more. Returns null for unknown, archived and malformed
 * slugs alike — the caller must not be able to tell those apart.
 */
export async function resolveTenantBySlug(slug: string): Promise<ResolvedTenant | null> {
  const normalised = normaliseSlug(slug)
  if (!normalised) return null

  const cached = resolveCache.get(normalised)
  if (cached && Date.now() - cached.at < RESOLVE_CACHE_TTL_MS) return cached.value

  const found = await unknownSlugs.find(normalised, async () => {
    const [row] = await db
      .select({ tenant: tenants, settings: DISPLAY_SETTINGS })
      .from(tenants)
      .leftJoin(tenantSettings, eq(tenantSettings.tenantId, tenants.id))
      .where(eq(tenants.slug, normalised))
      .limit(1)
    return row && RESOLVABLE.includes(row.tenant.status) ? row : null
  })
  if (found) resolveCache.set(normalised, { at: Date.now(), value: found })
  else resolveCache.delete(normalised)
  return found
}

/** What a background job needs to know about a tenant: which one, and whose
 *  clock its daily schedule is on. */
export type JobTenant = { id: string; timezone: string }

/**
 * Every tenant a background job should run for, oldest first.
 *
 * Under Row-Level Security a job has no request and therefore no Tenant
 * context, so a cross-tenant sweep like `UPDATE … WHERE expires_at < now()`
 * over the whole table sees nothing at all. Jobs get no bypass; each job runs
 * once per tenant inside that tenant's context, and the policy does the
 * filtering the job never has to express.
 *
 * The timezone comes along because a daily job's "01:00" is the tenant's 01:00,
 * decided per tick — see jobs/local-time.ts. The list is read fresh on every
 * tick rather than cached at boot, so a tenant added (or moved to another zone)
 * after the server started is picked up on the next tick with no job wiring.
 *
 * Archived tenants are skipped; suspended ones are not — a studio that is paused
 * for its members still needs its members' credits returned on time.
 */
export async function listJobTenants(): Promise<JobTenant[]> {
  return db
    .select({ id: tenants.id, timezone: tenants.timezone })
    .from(tenants)
    .where(inArray(tenants.status, RESOLVABLE))
    .orderBy(tenants.createdAt)
}

/**
 * Every tenant on the platform, oldest first, for the super portal's list —
 * so Tenant #1 heads it.
 *
 * Archived tenants are included — this is the one surface that has to be able to
 * see them, because it is the surface that archived them. Everywhere else they
 * are indistinguishable from a slug that never existed.
 *
 * Unpaginated on purpose: the platform has tens of studios, not thousands, and
 * a page control here would be scaffolding for a problem nobody has. Revisit
 * when the list stops fitting on a screen.
 */
/** A studio's own row, as the super portal reads it. */
export type TenantRowSummary = {
  id: string
  slug: string
  name: string
  timezone: string
  status: TenantStatus
  /** The studio's Term, as calendar dates on its own clock — see `./term.ts`. */
  termStartDate: string
  termEndDate: string | null
  createdAt: Date
}

type TenantSummary = TenantRowSummary & {
  /** Staff who could sign in — active or invited, never archived. Zero means a
   *  studio nobody can get into. */
  staffCount: number
}

/**
 * Every studio the super portal lists — not the browser journeys' throwaway
 * `e2e-` studios. Each lives for one run on staging and is deleted after it
 * (`be/src/e2e/studio.ts`); none is a studio anyone manages.
 */
export async function listTenants(): Promise<TenantSummary[]> {
  const [rows, staff] = await Promise.all([
    db
      .select({
        id: tenants.id,
        slug: tenants.slug,
        name: tenants.name,
        timezone: tenants.timezone,
        status: tenants.status,
        termStartDate: tenants.termStartDate,
        termEndDate: tenants.termEndDate,
        createdAt: tenants.createdAt,
      })
      .from(tenants)
      .where(notLike(tenants.slug, `${E2E_SLUG_PREFIX}%`))
      .orderBy(tenants.createdAt),
    staffCounts(),
  ])
  return rows.map(row => ({ ...row, staffCount: staff.get(row.id) ?? 0 }))
}

/**
 * How many staff each studio has, across every studio.
 *
 * Through migration 0041's owner-owned function, because this runs outside any
 * Tenant context — the super portal is cross-tenant — and the policies from
 * 0033 therefore show the application role nothing in `staff_users` at all. The
 * alternative is one `withTenant` transaction per studio on every refresh of
 * the list.
 *
 * A studio absent from the result has no staff. That is the case worth seeing:
 * a studio provisioned without a first admin, waiting for one or for the archive
 * that carries its own.
 */
async function staffCounts(): Promise<Map<string, number>> {
  const rows = await db.execute<{ tenant_id: string; staff_count: number }>(
    sql`SELECT tenant_id, staff_count FROM public.tenant_staff_counts()`,
  )
  return new Map(rows.map(r => [r.tenant_id, Number(r.staff_count)]))
}

/** The same count, for one studio. Zero when it has nobody. */
export async function staffCountFor(id: string): Promise<number> {
  const [row] = await db.execute<{ staff_count: number }>(
    sql`SELECT staff_count FROM public.tenant_staff_counts() WHERE tenant_id = ${id}`,
  )
  return Number(row?.staff_count ?? 0)
}

/**
 * Open a studio that was closed only because nobody could get into it.
 *
 * Provisioning without a first admin leaves a studio `suspended`, because a
 * studio nobody can sign in to should not be answering on its hostnames as
 * though it were open for business. This is the other half of that: the moment
 * it has staff — invited by the super portal, or restored from an archive that
 * brought its own — the reason for the suspension is gone and so is the
 * suspension.
 *
 * Narrow on purpose. It only ever moves `suspended` to `active`, and the caller
 * has to have established that the studio just gained its first staff. A studio
 * suspended for any other reason is not touched, because this cannot tell the
 * two apart and guessing would reopen a studio somebody deliberately closed.
 */
export async function activateAfterFirstStaff(id: string): Promise<TenantRow | null> {
  const [row] = await db
    .update(tenants)
    .set({ status: 'active', updatedAt: new Date() })
    .where(
      and(
        eq(tenants.id, id),
        eq(tenants.status, 'suspended'),
        // Nor a studio whose Term has ended: that suspension has a reason of
        // its own, which gaining staff does not remove.
        sql`(${tenants.termEndDate} IS NULL OR (${clockNow().toISOString()}::timestamptz AT TIME ZONE ${tenants.timezone})::date < ${tenants.termEndDate})`,
      ),
    )
    .returning()

  if (row) forgetCachedTenants()
  return row ?? null
}

/**
 * Suspend, reactivate or archive a studio.
 *
 * Status is the *only* thing that changes: suspending retains every row the
 * studio owns, and reactivating is the same call in reverse. Deleting a studio
 * is a different act with its own preconditions — `./delete.ts`.
 *
 * Reactivating a studio whose Term has ended is refused (`tenant_term_ended`):
 * it would count as suspended again on its very next request, and the next
 * sweep would write that down. The Term is extended first (`./term.ts`).
 *
 * The memo is dropped afterwards, because every one of those caches would
 * otherwise keep serving the old status for up to a minute.
 */
export async function setTenantStatus(
  id: string,
  status: TenantStatus,
): Promise<TenantRowSummary | null> {
  if (status === 'active') {
    const [current] = await db.select().from(tenants).where(eq(tenants.id, id)).limit(1)
    if (!current) return null
    if (termEnded(current)) {
      throw new ConflictError('tenant_term_ended', { termEndDate: current.termEndDate })
    }
  }

  const [row] = await db
    .update(tenants)
    .set({ status, updatedAt: new Date() })
    .where(eq(tenants.id, id))
    .returning({
      id: tenants.id,
      slug: tenants.slug,
      name: tenants.name,
      timezone: tenants.timezone,
      status: tenants.status,
      termStartDate: tenants.termStartDate,
      termEndDate: tenants.termEndDate,
      createdAt: tenants.createdAt,
    })

  forgetCachedTenants()
  return row ?? null
}
