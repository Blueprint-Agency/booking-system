import { and, asc, desc, eq, ilike, inArray, isNotNull, isNull, or, sql, type SQL } from 'drizzle-orm'
import { db } from '../../db'
import type { clientGenderEnum } from '../../db/enums'
import { clients } from '../../db/schema/identity'
import { clientPackages } from '../../db/schema/packages'
import { heldPackageEntityIdSql } from '../catalog/entities'
import { staffSaleTakenBackUnused } from '../packages/trial-standing'
import { bookings } from '../../db/schema/bookings'
import { manualAdjustments } from '../../db/schema/ledger'
import { endClientSessionsAt, ensureAuthUser } from '../auth/auth-users'
import { recordStaffAct } from '../auth/staff-acts'
import { requireTenantUrl } from '../tenants/urls'
import { now as clockNow } from '../../lib/clock'
import { listBouncing, type BouncingPerson } from '../notifications/bouncing'
import { sendTemplatedEmail } from '../notifications/send'
import { BadRequestError, ConflictError, NotFoundError } from '../../shared/errors'
import { clientPhone, phoneMatches } from './phone'

export type ClientRow = typeof clients.$inferSelect
export type ManualAdjustmentRow = typeof manualAdjustments.$inferSelect

export interface ListClientsOptions {
  q?: string
  status?: 'active' | 'suspended'
  // Default: hide soft-deleted rows. The admin "Deleted" view passes true.
  includeDeleted?: boolean
}

/**
 * A directory row, plus the three facts the trial funnel is read from: did they
 * start a trial, did they turn up, and did they then buy something real.
 */
export type ClientListRow = ClientRow & {
  /** First trial purchase. Null = never bought a trial. */
  trialStartedAt: Date | null
  /**
   * Classes they turned up to ON the trial — not their attendance overall.
   * Someone who skipped the trial and came later on a pack has zero here, which
   * is the whole point: zero is the follow-up signal.
   */
  attended: number
  /**
   * Paid for something that isn't another trial. A second trial is not a
   * conversion, and neither is a comped grant — the question is who turned into
   * paying business. Ever, not "after the trial": someone who bought a pack
   * before trying a new class is already converted.
   */
  converted: boolean
  /** Why mail isn't reaching them. Only read under the `bouncing` filter; null under any other. */
  emailProblem: Pick<BouncingPerson, 'status' | 'at'> | null
}

export type ClientDirectoryFilter = 'active' | 'trials' | 'blocked' | 'no_email' | 'bouncing'

/**
 * A member who cannot be written to: not blocked, and on a placeholder address
 * (the reserved `.invalid` TLD, `isPlaceholderEmail` in services/auth/account-access.ts).
 * The Customers `no_email` filter.
 */
const memberWithoutEmail = (tenantId: string): SQL =>
  and(
    eq(clients.tenantId, tenantId),
    isNull(clients.deletedAt),
    sql`btrim(${clients.email}) ~* '\\.invalid$'`,
  )!
export type ClientDirectorySort = 'joined' | 'name'

export interface ListClientsPageOptions extends ListClientsOptions {
  /**
   * The Customers page's filter pills. `active` hides blocked members, `blocked`
   * shows only them, `trials` only members who ever bought a trial. Absent means
   * "all" — which still honours `includeDeleted`.
   */
  filter?: ClientDirectoryFilter
  sort?: ClientDirectorySort
  /**
   * An Entity id: reads the Trials filter and the Trial Funnel for that
   * Entity's trials (see the fragments below). Meaningful only with the
   * `trials` filter; under any other it is ignored, so a page that leaves
   * Trials cannot leave a stale Entity narrowing a different list. An id that
   * is not this studio's matches no trial, so nobody.
   */
  entity?: string
  /** 1-based. */
  page: number
  pageSize: number
}

/**
 * The Trial Funnel over every member the filter matches — not just the page on
 * screen.
 */
export interface TrialFunnel {
  trials: number
  attended: number
  converted: number
}

export interface ClientDirectoryPage {
  rows: ClientListRow[]
  /** Members matching the filter and search, across every page. */
  total: number
  /** Only when `filter` is `trials`; null otherwise. */
  funnel: TrialFunnel | null
}

// The three trial-funnel facts, as SQL over a client id expression. One
// definition, read by both the page rows and the funnel totals, so the tiles
// above the list cannot count differently from the rows under them.
//
// Each names the Tenant as well as the member, so Postgres can reach for the
// `(tenant_id, client_id, …)` indexes — a funnel over a studio with years of
// imported bookings must not scan `bookings` once per trial.
//
// Each also takes the Entity the Trials filter is read for, or none. With one,
// the Entity narrows which trials are counted (a trial's Entity is its
// catalogue package's, read live, so a package moved to another Entity re-files
// its trials at once; a legacy trial with no catalogue package has none and is
// left out) and what Converted means (a package of that Entity). With none,
// every trial counts and nothing is narrowed.

/**
 * `cp` is a trial: any, or, under an Entity, one whose catalogue package is in
 * it. Never one staff added by mistake and took back unused.
 */
const isTrial = (entity?: string) =>
  sql`cp.is_trial and not ${staffSaleTakenBackUnused('cp')}${entity ? sql` and ${isOfEntity(entity)}` : sql``}`

/**
 * `cp` is a package of the Entity: a class package or a private package whose
 * catalogue row is in it (`heldPackageEntityIdSql`). A package held with no
 * catalogue row has no Entity. (A Corporate package is never held by a member.)
 */
const isOfEntity = (entity: string) => sql`${heldPackageEntityIdSql('cp')} = ${entity}::uuid`

// The studio's trials found once and looked up in, not once per member: most
// members never had one, and each would be asked.
const hasTrial = (tenantId: string, clientId: SQL, entity?: string) => sql`${clientId} in (
  select cp.client_id from ${clientPackages} cp
  where cp.tenant_id = ${tenantId}::uuid and ${isTrial(entity)}
)`
const trialAttendedCount = (tenantId: string, clientId: SQL, entity?: string) => sql`(
  select count(*) from ${clientPackages} cp
  join ${bookings} b
    on b.tenant_id = ${tenantId}::uuid and b.client_id = cp.client_id and b.client_package_id = cp.id
  where cp.client_id = ${clientId}
    and ${isTrial(entity)}
    and b.check_in_state = 'attended'
)`
const hasConverted = (tenantId: string, clientId: SQL, entity?: string) => sql`exists (
  select 1 from ${clientPackages} cp
  where cp.tenant_id = ${tenantId}::uuid
    and cp.client_id = ${clientId}
    and not cp.is_trial
    and cp.amount_paid_sgd > 0
    and not cp.complimentary
    ${entity ? sql`and ${isOfEntity(entity)}` : sql``}
)`

/**
 * One page of the admin Customers directory, with the total the pager needs.
 *
 * Search, filter and sort all run in Postgres, so they apply across every
 * member rather than to the page already fetched. The trial facts are read for
 * the page's rows only — one grouped read for up to `pageSize` ids — instead of
 * three correlated subqueries per member of the whole studio.
 */
export async function listClientsPage(
  tenantId: string,
  opts: ListClientsPageOptions,
): Promise<ClientDirectoryPage> {
  const entity = opts.filter === 'trials' ? opts.entity : undefined
  const conds: SQL[] = [eq(clients.tenantId, tenantId)]
  if (opts.filter === 'blocked') conds.push(isNotNull(clients.deletedAt))
  else if (opts.filter === 'active' || !opts.includeDeleted) conds.push(isNull(clients.deletedAt))
  if (opts.filter === 'trials') conds.push(hasTrial(tenantId, sql`${clients.id}`, entity))
  if (opts.filter === 'no_email') conds.push(memberWithoutEmail(tenantId))
  // The bell's own list of members whose mail is bouncing, so its count and this page agree.
  const bouncing = new Map(
    opts.filter === 'bouncing'
      ? (await listBouncing(tenantId, clockNow())).filter(p => p.kind === 'client').map(p => [p.id, p])
      : [],
  )
  if (opts.filter === 'bouncing') conds.push(inArray(clients.id, [...bouncing.keys()]))
  if (opts.status) conds.push(eq(clients.status, opts.status))
  const term = opts.q?.trim()
  if (term) {
    conds.push(matchesTerm(term))
  }
  const where = and(...conds)

  const order =
    opts.sort === 'name'
      ? [asc(sql`lower(${clients.name})`), asc(clients.id)]
      : [desc(clients.joinedAt), asc(clients.id)]

  const [countRow, members] = await Promise.all([
    // Under `trials` the funnel below counts the same members.
    opts.filter === 'trials' ? [] : db.select({ n: sql<number>`count(*)::int` }).from(clients).where(where),
    db
      .select()
      .from(clients)
      .where(where)
      .orderBy(...order)
      .limit(opts.pageSize)
      .offset((opts.page - 1) * opts.pageSize),
  ])

  const facts = new Map<string, { trialStartedAt: Date | null; attended: number; converted: boolean }>()
  if (members.length > 0) {
    const ids = members.map(m => m.id)
    const rows = await db
      .select({
        id: clients.id,
        // The id goes in as a nested `sql`, as it does for the facts below: a
        // bare column in a single-table select is written unqualified, and
        // `"id"` inside this subquery would read the package's own id.
        trialStartedAt: sql<Date | null>`(
          select min(cp.purchased_at) from ${clientPackages} cp
          where cp.client_id = ${sql`${clients.id}`} and ${isTrial(entity)}
        )`.mapWith(v => (v === null ? null : new Date(v as string))),
        attended: trialAttendedCount(tenantId, sql`${clients.id}`, entity).mapWith(Number),
        converted: hasConverted(tenantId, sql`${clients.id}`, entity).mapWith(Boolean),
      })
      .from(clients)
      .where(and(eq(clients.tenantId, tenantId), inArray(clients.id, ids)))
    for (const r of rows) facts.set(r.id, r)
  }

  let funnel: TrialFunnel | null = null
  if (opts.filter === 'trials') {
    const [f] = await db
      .select({
        trials: sql<number>`count(*)::int`,
        attended: sql<number>`count(*) filter (where ${trialAttendedCount(tenantId, sql`${clients.id}`, entity)} > 0)::int`,
        converted: sql<number>`count(*) filter (where ${hasConverted(tenantId, sql`${clients.id}`, entity)})::int`,
      })
      .from(clients)
      .where(where)
    funnel = { trials: f?.trials ?? 0, attended: f?.attended ?? 0, converted: f?.converted ?? 0 }
  }

  return {
    rows: members.map(m => ({
      ...m,
      trialStartedAt: facts.get(m.id)?.trialStartedAt ?? null,
      attended: facts.get(m.id)?.attended ?? 0,
      converted: facts.get(m.id)?.converted ?? false,
      emailProblem: bouncing.get(m.id) ?? null,
    })),
    total: funnel?.trials ?? countRow[0]?.n ?? 0,
    funnel,
  }
}

/**
 * The contact facts the customer detail page shows beside the directory row:
 * the optional profile fields and who referred them. Read with the row itself,
 * so a member of another studio is a 404 here exactly as it is in
 * `getClientById`.
 */
export interface ClientContact {
  client: ClientRow
  referredBy: { id: string; name: string } | null
}

/** A member's name, email or phone holds what was typed; a phone however it is spaced (`phoneMatches`). */
function matchesTerm(term: string): SQL {
  const like = `%${term}%`
  return or(ilike(clients.name, like), ilike(clients.email, like), ilike(clients.phone, like), phoneMatches(term))!
}

/**
 * Members matching `q` by name, email or phone, for seating one on a private
 * session (a class's Add member searches with `findMembers`). A handful of rows
 * and nothing but the row: no trial facts, no paging. Blocked (soft-deleted) members are left out,
 * since they can't be booked.
 */
export async function searchClients(tenantId: string, q: string, limit = 10): Promise<ClientRow[]> {
  return db
    .select()
    .from(clients)
    .where(and(eq(clients.tenantId, tenantId), isNull(clients.deletedAt), matchesTerm(q.trim())))
    .orderBy(asc(sql`lower(${clients.name})`), asc(clients.id))
    .limit(limit)
}

/** A member a class's Add member search found, and the best of the things that matched. */
export type FoundMember = Pick<ClientRow, 'id' | 'name' | 'phone' | 'photoR2Key'> & {
  matchedBy: 'name' | 'phone' | 'email'
}

/**
 * `searchClients`, the likeliest member first over every match, for picking one
 * person: a name with a word that starts with `q`, then a name that holds it
 * elsewhere, then a phone or email, by name within each. A word starts after a
 * space, hyphen, apostrophe, full stop, bracket or slash, so "li" finds Mei-Li.
 * `more` says that others match past the limit.
 */
export async function findMembers(
  tenantId: string,
  q: string,
  limit = 10,
): Promise<{ members: FoundMember[]; more: boolean }> {
  const term = q.trim()
  // As typed: a `_` in an email is not a wildcard that puts a name first.
  const literal = term.replace(/[\\%_]/g, '\\$&')
  const anywhere = `%${literal}%`
  const wordStart = `% ${literal}%`
  const words = sql`' ' || translate(${clients.name}, '-''’./(', '      ')`
  const rank = sql<number>`case
    when (' ' || ${clients.name}) ilike ${wordStart} or (${words}) ilike ${wordStart} then 0
    when ${clients.name} ilike ${anywhere} then 1
    else 2
  end`.mapWith(Number)
  const byPhone = or(ilike(clients.phone, anywhere), phoneMatches(term))!
  const found = await db
    .select({
      id: clients.id,
      name: clients.name,
      phone: clients.phone,
      photoR2Key: clients.photoR2Key,
      rank,
      byPhone: sql<boolean>`coalesce(${byPhone}, false)`.mapWith(Boolean),
    })
    .from(clients)
    .where(
      and(
        eq(clients.tenantId, tenantId),
        isNull(clients.deletedAt),
        or(ilike(clients.name, anywhere), ilike(clients.email, anywhere), byPhone),
      ),
    )
    .orderBy(asc(rank), asc(sql`lower(${clients.name})`), asc(clients.id))
    .limit(limit + 1)
  return {
    members: found.slice(0, limit).map(({ rank: place, byPhone: phone, ...m }) => ({
      ...m,
      matchedBy: place < 2 ? 'name' : phone ? 'phone' : 'email',
    })),
    more: found.length > limit,
  }
}

export async function getClientContact(tenantId: string, id: string): Promise<ClientContact> {
  const client = await getClientById(tenantId, id)
  const referrer = client.referredByClientId
    ? await db
        .select({ id: clients.id, name: clients.name })
        .from(clients)
        .where(and(eq(clients.tenantId, tenantId), eq(clients.id, client.referredByClientId)))
        .limit(1)
    : []
  return {
    client,
    referredBy: referrer[0] ?? null,
  }
}

/**
 * Fetch by id. Soft-deleted rows are still returned (so the profile page can
 * render the "Deleted" state + Restore button); the caller decides what to do.
 */
export async function getClientById(tenantId: string, id: string): Promise<ClientRow> {
  const [row] = await db
    .select()
    .from(clients)
    .where(and(eq(clients.tenantId, tenantId), eq(clients.id, id)))
    .limit(1)
  if (!row) throw new NotFoundError('client_not_found')
  return row
}

/** Recent manual adjustments for a client, newest first (audit trail). */
export async function listRecentAdjustments(
  tenantId: string,
  clientId: string,
  limit = 50,
): Promise<ManualAdjustmentRow[]> {
  return db
    .select()
    .from(manualAdjustments)
    .where(
      and(eq(manualAdjustments.tenantId, tenantId), eq(manualAdjustments.clientId, clientId)),
    )
    .orderBy(desc(manualAdjustments.createdAt))
    .limit(limit)
}

type ClientGender = (typeof clientGenderEnum.enumValues)[number]

export interface CreateClientInput {
  tenantId: string
  name: string
  email: string
  phone: string
  /**
   * Allow an empty `phone`: for a member who arrives from somewhere that gives
   * none (a ClassPass booking), rather than inventing one. Staff adding a
   * member must still give one.
   */
  phoneUnknown?: boolean
  /** As the member's own sign-up asks it; left unset when the admin gave none. */
  gender?: ClientGender
  /**
   * Mail the member the studio's "your account is ready" invite. Off when the
   * studio tells them itself: the account is made either way, with no password,
   * and their first sign-in mails them the set-password link (ADR 0005).
   */
  sendInvite?: boolean
  /** Unset when no staff member is behind it (the ClassPass import). */
  invitedByStaffId?: string
}

/**
 * Where the new member signs in — their own studio's app.
 *
 * Never a platform-wide origin: that would name one studio, and a member added
 * by another studio's admin would be invited to sign in on a hostname their
 * bookings are not on.
 */
function buildClientLoginUrl(tenantId: string): Promise<string> {
  return requireTenantUrl('client', tenantId).then(base => `${base}/login`)
}

/**
 * Admin-creates a member: the `client` pool's auth user and the clients row in
 * one transaction, then — unless the admin asked not to — a branded "your
 * account is ready" invite. The account has no password either way: the
 * member's first sign-in mails them a link to set one.
 *
 * The auth user is this studio's login for the address: a member of
 * another studio has a login there, which this one never touches.
 */
export async function createClient(input: CreateClientInput): Promise<ClientRow> {
  const name = input.name.trim()
  const email = input.email.trim().toLowerCase()
  const sendInvite = input.sendInvite ?? true
  if (!name) throw new BadRequestError('name_required')
  if (!email) throw new BadRequestError('email_required')
  const phone = input.phoneUnknown && !input.phone.trim() ? '' : clientPhone(input.phone)

  // Resolved before anything is written: an invite email nobody can act on is
  // not worth an account and a member row to go with it.
  const loginUrl = sendInvite ? await buildClientLoginUrl(input.tenantId) : null

  // Per studio, like the unique index (`clients_tenant_email_unique`): one
  // person may be a member of two studios, with a record at each.
  const [existing] = await db
    .select({ id: clients.id })
    .from(clients)
    .where(and(eq(clients.tenantId, input.tenantId), sql`lower(${clients.email}) = ${email}`))
    .limit(1)
  if (existing) {
    throw new ConflictError('email_in_use', {
      message: 'A customer with this email already exists.',
    })
  }

  const row = await db.transaction(async tx => {
    const authUserId = await ensureAuthUser(tx, 'client', { tenantId: input.tenantId, email, name })
    const [inserted] = await tx
      .insert(clients)
      .values({
        tenantId: input.tenantId,
        authUserId,
        email,
        name,
        phone,
        gender: input.gender ?? null,
        status: 'active',
      })
      .returning()
    return inserted!
  })

  // Best-effort invite email (failures land in email_log, never block creation).
  if (loginUrl) {
    await sendTemplatedEmail({
      tenantId: input.tenantId,
      slug: 'client_invite',
      recipient: { email, userId: row.id, userKind: 'client' },
      variables: {
        name,
        invitee_email: email,
        login_url: loginUrl,
      },
    })
  }

  return row
}

export interface SoftDeleteClientInput {
  tenantId: string
  targetClientId: string
  actorStaffId: string
  /** The acting staff member's request, for the `auth_events` row. */
  from?: Headers
}

/**
 * Soft-delete a client (admin-only — route enforces). Sets deletedAt +
 * deletedByStaffId on the row and ends the member's sessions at this studio, so
 * they're booted immediately and cannot sign in here again. The DB row, all
 * bookings, packages, credit ledger entries, and the auth user are preserved so
 * the action is fully reversible via restoreClient.
 *
 * At this studio only: the login is this studio's, and the same person's
 * login at another studio is that studio's to block or not.
 *
 * Idempotent: already-deleted target returns the existing row unchanged.
 */
export async function softDeleteClient(input: SoftDeleteClientInput): Promise<ClientRow> {
  const { tenantId, targetClientId, actorStaffId } = input

  const [target] = await db
    .select()
    .from(clients)
    .where(and(eq(clients.tenantId, tenantId), eq(clients.id, targetClientId)))
    .limit(1)
  if (!target) throw new NotFoundError('client_not_found')
  if (target.deletedAt) return target

  const now = new Date()
  const [updated] = await db
    .update(clients)
    .set({
      deletedAt: now,
      deletedByStaffId: actorStaffId,
      updatedAt: now,
    })
    .where(and(eq(clients.tenantId, tenantId), eq(clients.id, targetClientId)))
    .returning()
  if (!updated) throw new ConflictError('client_delete_failed')

  // Their sessions here end now rather than at the next request's
  // `requireActiveClient`. The flip above stays the load-bearing guard: it is
  // what refuses the next sign-in (the client pool's session hook reads it).
  if (target.authUserId) await endClientSessionsAt(db, tenantId, target.authUserId)
  await recordStaffAct({ tenantId, actorStaffId, kind: 'user_blocked', subjectUserId: target.authUserId, from: input.from })

  return updated
}

export interface RestoreClientInput {
  tenantId: string
  targetClientId: string
  actorStaffId: string
  /** The acting staff member's request, for the `auth_events` row. */
  from?: Headers
}

/**
 * Reverse a soft-delete. Clears deletedAt + deletedByStaffId, which is what
 * lets the member sign back in. Idempotent for non-deleted targets.
 * The actorStaffId is accepted for symmetry with softDelete and audit-log
 * consistency even though it's not persisted on the row (the audit middleware
 * captures the actor).
 */
export async function restoreClient(input: RestoreClientInput): Promise<ClientRow> {
  const { tenantId, targetClientId } = input

  const [target] = await db
    .select()
    .from(clients)
    .where(and(eq(clients.tenantId, tenantId), eq(clients.id, targetClientId)))
    .limit(1)
  if (!target) throw new NotFoundError('client_not_found')
  if (!target.deletedAt) return target

  const now = new Date()
  const [updated] = await db
    .update(clients)
    .set({
      deletedAt: null,
      deletedByStaffId: null,
      updatedAt: now,
    })
    .where(and(eq(clients.tenantId, tenantId), eq(clients.id, targetClientId)))
    .returning()
  if (!updated) throw new ConflictError('client_restore_failed')

  // Nothing to undo on the auth side: the sign-in refusal reads the flag cleared above.
  await recordStaffAct({
    tenantId,
    actorStaffId: input.actorStaffId,
    kind: 'user_unblocked',
    subjectUserId: target.authUserId,
    from: input.from,
  })
  return updated
}
