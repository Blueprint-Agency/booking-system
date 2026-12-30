import { eq, sql } from 'drizzle-orm'
import { db, withTenant } from '../../db'
import { auditLog } from '../../db/schema/ledger'
import { tenantPaynowSettings } from '../../db/schema/paynow'
import { tenants } from '../../db/schema/tenancy'
import { isUniqueViolation } from '../../db/unique-violation'
import { now as clockNow } from '../../lib/clock'
import { inAnotherTenantsFolder } from '../../lib/object-key'
import { ensureAuthUsers } from '../auth/auth-users'
import { INVITE_TTL_MS } from '../auth/invitations'
import { loadFeatureFlags } from '../feature-flags'
import { buildIdentityMap, remapRow } from './transfer-identity'
import { orderTables, type ForeignKey } from './transfer-order'
import { studioTables } from './transfer-tables'
import { upgradeArchiveRows } from './transfer-upgrade'
import { ARCHIVE_VERSION, type ArchivedPasswords, type TenantArchive, type TenantManifest } from './transfer-shape'
import { forgetCachedMailIdentity } from './mail-identity'
import { copyStudioLogo, discardLogo, readStudioLogo } from './logo'
import { forgetCachedTenants, loadTenantById } from './tenants'
import { currentZoneName } from './time-zone'
import { BadRequestError, ConflictError, NotFoundError } from '../../shared/errors'
import { DEFAULT_RECEIPT_PREFIX } from '../receipts/snapshot'
import { newAddressToken } from '../classpass/settings'

/** The `tenant_settings` columns that hold the studio's Business details. */
const RECEIPT_DETAIL_COLUMNS = [
  'business_name',
  'receipt_prefix',
  'receipt_registration_number',
  'receipt_address',
  'receipt_footer',
] as const

/**
 * Everything a studio is, out of the database and back into it.
 *
 * A Tenant's data is not seed data. It is the studio's own — its members, its
 * classes, its packages, its ledger — and the platform's job is to hand it back
 * on request, not to keep a copy hardcoded in a seeder. That is what this
 * module is for: one archive per studio, written by the super portal and read
 * back by it, so a studio can be taken out of the platform and put back without
 * a migration or an engineer.
 *
 * **The table list is read from the catalogue, never written down.** A table is
 * part of a studio if it has a `tenant_id` column — the same rule migration 0033
 * uses to decide what Row-Level Security covers, and the same rule for the same
 * reason: a list maintained by hand drifts, and a table missing from *this* list
 * is data silently lost on export rather than a loud error.
 *
 * **Both directions run inside `withTenant`.** Export reads under the studio's
 * own context, so Row-Level Security is what limits it to one studio rather than
 * a `WHERE` this file has to remember. Import writes under the *target* studio's
 * context, so the policies' `WITH CHECK` refuses any row whose `tenant_id` was
 * not rewritten — the archive cannot be used to write into a studio it did not
 * come from, even deliberately.
 */

/**
 * The tables that belong to a studio, in an order they can be written back in.
 *
 * `tenants` has no `tenant_id`. `tenant_settings`, `tenant_imports` and the
 * login tables have one, or will, and are set aside by name — see
 * `transfer-tables.ts` for why each is not a studio row.
 */
export async function tenantTableOrder() {
  const tables = studioTables(
    (
      await db.execute<{ table_name: string }>(sql`
        SELECT c.table_name
        FROM information_schema.columns c
        JOIN information_schema.tables t
          ON t.table_schema = c.table_schema AND t.table_name = c.table_name
        WHERE c.table_schema = 'public'
          AND c.column_name = 'tenant_id'
          AND t.table_type = 'BASE TABLE'
        ORDER BY c.table_name
      `)
    ).map(r => r.table_name),
  )

  const foreignKeys = (
    await db.execute<{ child: string; parent: string; column: string; required: boolean }>(sql`
      SELECT
        con.conrelid::regclass::text  AS child,
        con.confrelid::regclass::text AS parent,
        att.attname                   AS column,
        att.attnotnull                AS required
      FROM pg_constraint con
      JOIN LATERAL unnest(con.conkey) AS k(attnum) ON true
      JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = k.attnum
      WHERE con.contype = 'f'
        AND con.connamespace = 'public'::regnamespace
    `)
  ).map((r): ForeignKey => ({
    child: r.child,
    parent: r.parent,
    column: r.column,
    required: r.required,
  }))

  return orderTables(tables, foreignKeys)
}

/**
 * What an export may add to the studio's rows: its people's password hashes,
 * when the platform administrator asks for them by name (`by`, for the
 * studio's audit log). Off unless asked — see `readPasswords`.
 */
type ExportOptions = { includePasswords?: false } | { includePasswords: true; by: string }

/** Read one studio out of the database, whole. */
export async function exportTenant(tenantId: string, options: ExportOptions = {}): Promise<TenantArchive> {
  const tenant = await loadTenantById(tenantId)
  if (!tenant) throw new NotFoundError('not_found')

  const { order, deferred, unbreakable } = await tenantTableOrder()
  if (unbreakable.length > 0) {
    // Exporting would be fine; importing the result would not. Refusing here is
    // the honest place — an archive that cannot be restored is worse than none,
    // because it is only discovered on the day it is needed.
    // Invariant: the schema's foreign keys form no cycle that no nullable column breaks — a migration bug, not a caller's.
    throw new Error(
      `schema has an unbreakable foreign-key cycle, so an archive could not be restored: ${unbreakable
        .map(c => c.join(' -> '))
        .join('; ')}`,
    )
  }

  const rows: Record<string, Record<string, unknown>[]> = {}
  const counts: Record<string, number> = {}

  // One transaction and one snapshot, for every table and the settings alike.
  //
  // `repeatable read` is the whole of it, and it is not a detail. Under the
  // default `read committed` each statement takes a fresh snapshot, so a studio
  // that is *in use* while it is exported — which is every studio, since export
  // is offered precisely when something is about to change — yields an archive
  // whose bookings can reference a member read a moment before they existed.
  // Nothing detects that at export. It surfaces as a foreign-key violation on
  // the day the archive is restored, which is the worst day to find out.
  let settings: Record<string, unknown> | undefined
  let passwords: ArchivedPasswords | undefined
  await withTenant(
    tenantId,
    async () => {
      for (const table of order) {
        // No WHERE. Row-Level Security is the filter, and letting it be the
        // filter is the point: if a policy is ever wrong, the export is wrong in
        // the same direction as every other read, rather than being a second
        // opinion that hides the bug.
        const table_rows = await db.execute<Record<string, unknown>>(
          sql`SELECT * FROM ${sql.identifier(table)}`,
        )
        rows[table] = table_rows
        counts[table] = table_rows.length
      }

      // Branding, copy, mail identity and waiver text live outside Row-Level
      // Security, and the application role is fenced out of the last two by
      // column privilege — so `SELECT *` here is refused, correctly. Migration
      // 0038's SECURITY DEFINER reader is the door through that fence, and it
      // answers only for the Tenant whose context is open, which is why it runs
      // inside `withTenant` rather than beside it.
      ;[settings] = await db.execute<Record<string, unknown>>(
        sql`SELECT * FROM current_tenant_settings()`,
      )
      // The receipt details are columns the app may read directly, so
      // they come out beside the reader's row rather than through it.
      if (settings) {
        const [receipt] = await db.execute<Record<string, unknown>>(sql`
          SELECT ${sql.raw(RECEIPT_DETAIL_COLUMNS.join(', '))}
          FROM tenant_settings WHERE tenant_id = ${tenantId}
        `)
        settings = { ...settings, ...receipt }
      }

      // In the same snapshot as the rows, so a password is there for exactly
      // the people the archive holds.
      if (options.includePasswords) passwords = await readPasswords()
    },
    { isolation: 'repeatable read' },
  )
  if (settings) {
    rows.tenant_settings = [settings]
    counts.tenant_settings = 1
  }

  // Taking a copy of everyone's password is recorded where the studio's own
  // admins can see it, as a replace is: by the platform, naming who asked.
  if (passwords && options.includePasswords) {
    const carried = { client: passwords.client.length, staff: passwords.staff.length }
    await withTenant(tenantId, () =>
      db.insert(auditLog).values({
        tenantId,
        actorStaffId: null,
        actorType: 'system',
        action: 'tenant.exported_with_passwords',
        targetTable: 'tenants',
        targetId: tenantId,
        payload: { exportedBy: options.by, passwords: carried },
      }),
    )
  }

  return {
    manifest: {
      version: ARCHIVE_VERSION,
      exportedAt: new Date().toISOString(),
      tenant: {
        id: tenant.id,
        slug: tenant.slug,
        name: tenant.name,
        timezone: tenant.timezone,
      },
      tables: settings ? [...order, 'tenant_settings'] : order,
      deferred,
      counts,
      ...(passwords ? { passwords: { client: passwords.client.length, staff: passwords.staff.length } } : {}),
    },
    rows,
    ...(passwords ? { passwords } : {}),
  }
}

/**
 * The password hash of each member and staff member the studio holds, inside
 * the caller's `withTenant`, which is what limits it to this studio.
 *
 * Only a login a `clients` / `staff_users` row names: the archive restores
 * those people and nobody else, so a password for anyone else would be a
 * secret carried for no one. Only the hash, as the pool stored it — Better
 * Auth's scrypt or a bcrypt digest from the previous provider, both checked
 * without any secret of this platform's (`password-hash.ts`), which is why they
 * sign in on another. A second factor's secret is sealed with this platform's
 * `BETTER_AUTH_SECRET`, and so stays behind.
 */
async function readPasswords(): Promise<ArchivedPasswords> {
  const pool = async (people: string, users: string, accounts: string) =>
    [
      ...(await db.execute<{ email: string; hash: string }>(sql`
        SELECT DISTINCT lower(u.email) AS email, a.password AS hash
        FROM ${sql.identifier(users)} u
        JOIN ${sql.identifier(accounts)} a
          ON a.user_id = u.id AND a.provider_id = 'credential' AND a.password IS NOT NULL
        WHERE u.id IN (SELECT auth_user_id FROM ${sql.identifier(people)} WHERE auth_user_id IS NOT NULL)
        ORDER BY 1
      `)),
    ].map(({ email, hash }) => ({ email, hash }))
  return {
    client: await pool('clients', 'client_auth_users', 'client_auth_accounts'),
    staff: await pool('staff_users', 'staff_auth_users', 'staff_auth_accounts'),
  }
}

/**
 * Where an import has got to. `processed` of `total` counts every step across
 * every phase — accounts ensured, rows written, rows linked, settings — so it
 * only ever goes up. `phase` is what it is doing now, for a label.
 */
export type ImportPhase = 'checking' | 'clearing' | 'accounts' | 'writing' | 'linking' | 'settings' | 'committing'
type ImportProgress = { phase: ImportPhase; processed: number; total: number }
/**
 * Called synchronously from inside the import's transaction, often — once per
 * batch of every table. A listener must be cheap and
 * must not reach the database through `db`, which is the import's own
 * transaction here: anything it writes there is invisible until the commit.
 */
type ImportProgressListener = (progress: ImportProgress) => void

/**
 * How an archive meets the studio it is written to.
 *
 *  - `restore` — the studio must be empty, and the archive is the whole of it:
 *    rows, settings and all.
 *  - `replace` — the studio's rows are deleted and the archive's written in
 *    their place, in one transaction. What the archive cannot supply is kept:
 *    its people's logins, its settings, its payment credentials and the Tenant
 *    row itself. The operator repeats the studio's Slug to confirm it.
 */
export type ImportMode = 'restore' | 'replace'

type ImportOptions =
  | {
      mode?: 'restore'
      /** The platform administrator's email, for the audit entry an archive carrying passwords writes. */
      by?: string
    }
  | {
      mode: 'replace'
      /** The studio's current Slug, as the operator typed it. */
      confirmSlug: string
      /** The platform administrator's email, for the studio's audit log. */
      by: string
    }

/**
 * What a replace leaves alone although it has a `tenant_id` and travels in an
 * archive: the studio's own payment account. A build of the studio's rows is
 * no reason to change whose account its money lands in, and a platform export
 * of another studio would otherwise hand this one that studio's keys. The same
 * goes for its PayNow settings, whose QR says which bank account is paid. Nor is
 * it a reason to change the ClassPass address the studio's Gmail forwards to.
 */
const KEPT_ON_REPLACE = new Set(['tenant_payment_credentials', 'tenant_paynow_settings', 'classpass_settings'])

type ImportSummary = {
  mode: ImportMode
  /** Rows written, per table. */
  written: Record<string, number>
  /** Rows a replace deleted first, per table; empty for a restore. */
  cleared: Record<string, number>
  /** Logins a replace deleted because their email is not in the archive, per pool; zero for a restore. */
  loginsRemoved: Record<keyof typeof LOGIN_POOLS, number>
  /**
   * Logins given the archive's password, per pool: those that had none. Zero
   * when the archive carries no passwords.
   */
  passwordsApplied: Record<keyof typeof LOGIN_POOLS, number>
  /** Total rows written. */
  total: number
  /** The studio the archive came from, which is not the one it was written to. */
  sourceTenant: TenantManifest['tenant']
  /** True when the rows were given fresh ids because the source studio is still
   *  on this platform — a copy rather than a restore. */
  remapped: boolean
  /** What the operator has to do where the archive's logo could not be brought; null where it was, or it has none. */
  logoLeftOut: string | null
}

const LOGO_LEFT_OUT =
  'The studio’s logo could not be copied from the archive: upload it by hand on the studio’s Business details page.'

/**
 * Columns an archive may still carry that the schema has since dropped, per
 * table. Exports are `SELECT *`, so an archive written before migration 0053
 * has `clerk_user_id` on every identity row, and one written before 0055 has
 * `granted_location_ids` on staff and their invitations; nothing else about the
 * format changed, so those archives are read, and the retired column is left
 * behind. Named rather than inferred: a column the archive has and the table
 * lacks for any *other* reason is still an error, not data quietly discarded.
 */
const RETIRED_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  clients: ['clerk_user_id'],
  staff_users: ['clerk_user_id', 'granted_location_ids'],
  staff_invitations: ['granted_location_ids'],
}

/**
 * Staff roles an archive may still carry that `staff_role` has since dropped,
 * and what each became. Migration 0055 folded the old top role into `admin`, so
 * an archive taken before it restores the way the database was migrated.
 * Named, like the columns above: a role that is neither current nor listed here
 * still fails on the enum rather than being guessed into a privilege.
 */
const RETIRED_STAFF_ROLES: Readonly<Record<string, string>> = {
  superadmin: 'admin',
}
const STAFF_ROLE_TABLES = ['staff_users', 'staff_invitations']

/** The tables whose rows must name the account their person signs in with, and its pool. */
const ACCOUNT_TABLES = { clients: 'client', staff_users: 'staff' } as const

/**
 * Write a studio's archive into a Tenant.
 *
 * The target must be **empty**. Merging an archive into a studio that already
 * has rows is a different feature with different rules — which of two clients
 * with the same email wins, what happens to a booking whose class no longer
 * exists — and guessing at them would corrupt a live studio silently. Refusing
 * is the only safe default.
 *
 * **What a member holds is always restored exactly as it was.** Booking
 * references, QR tokens, invitation tokens: a booking's `code` is printed on a
 * member's confirmation and its `qr_token` is what they present at the door, so
 * an archive that changed them would hand back a studio whose members' bookings
 * no longer work. Migration 0040 is what makes that possible in both directions
 * — those keys are unique *within a Tenant*, so two studios may hold the same
 * ones.
 *
 * **Row ids are kept in exactly one case: restoring a studio into itself.** The
 * archive's manifest names the Tenant it came from, and when that is the Tenant
 * being written to, every id in it is provably free — the emptiness check below
 * has just established this studio holds no rows. Nothing else can be said that
 * cheaply, so nothing else is: every other import gives the rows fresh ids and
 * rewrites the references between them (`transfer-identity.ts`).
 *
 * That in-place restore is the disaster case the ids matter for. A studio's rows
 * are emptied and put back, and everything outside this database that named one
 * — a Stripe intent's metadata, a bookmarked admin URL — still resolves.
 *
 * An earlier version asked a cleverer question: are the archive's rows still in
 * the database? It was wrong in a way worth recording. On a database the source
 * studio was never on, the answer is "no" for the *second* import as much as the
 * first, so importing one archive into two studios took the preserve-ids branch
 * both times and collided row by row on the second. "Is the target the studio
 * this came from" cannot be wrong that way.
 *
 * What a member holds is unaffected either way — see above — so the cost of
 * renumbering is only to references held outside this database, and only a
 * studio being restored in place has any.
 *
 * **A replace is the other way in, and is not a merge.** Instead of
 * refusing a studio that has rows, it deletes them — children first, in the
 * same transaction as the writes, so a failure part-way leaves the studio as it
 * was — and then writes the archive exactly as a restore would, ids kept by the
 * same rule: once the rows are gone, this studio's own ids are free again.
 *
 * Logins follow the archive's people. Each `clients` / `staff_users` row is
 * linked to the login this studio already has for its email, so that person's
 * password, second factor and open sessions carry on. A login whose email the
 * archive does not have — someone who registered since the build, or was left
 * out of it — is deleted with everything hanging off it (`removeLoginsNotIn`):
 * the studio is the archive's people, and nobody else can still sign in to it.
 *
 * What a replace does not touch is everything else the archive cannot supply:
 * the `tenant_settings` row (the archive's is not applied, but for its logo where
 * the studio has none), the payment
 * credentials, PayNow settings and ClassPass address (`KEPT_ON_REPLACE`), the
 * Tenant row and its former Slugs. It is recorded in the studio's own audit log, written after the rows so the
 * archive's own log does not take it with it.
 */
export async function importTenant(
  targetTenantId: string,
  archive: TenantArchive,
  onProgress: ImportProgressListener = () => {},
  options: ImportOptions = {},
): Promise<ImportSummary> {
  const target = await loadTenantById(targetTenantId)
  if (!target) throw new NotFoundError('not_found')
  const replace = options.mode === 'replace' ? options : null
  if (replace && !slugConfirmed(replace.confirmSlug, target.slug)) {
    throw new BadRequestError('confirmation_mismatch')
  }

  if (archive.manifest.version !== ARCHIVE_VERSION) {
    throw importRefused(
      `archive version ${archive.manifest.version} cannot be read by this server (expected ${ARCHIVE_VERSION})`,
    )
  }

  // An archive built outside the platform (the Mindbody transform) says so, and
  // was built for one studio: its email links and placeholder addresses name
  // that studio's slug. Written into any other, every link it mails would point
  // at the wrong address — so it is refused, not copied.
  const builtOutside = archive.manifest.ensureAccounts === true
  if (builtOutside && archive.manifest.tenant.slug !== target.slug) {
    throw new Error(
      `this archive was built for ${archive.manifest.tenant.slug}, not ${target.slug} — rebuild it with the target's slug`,
    )
  }
  // A studio's zone is fixed when it is created and no route changes it, while
  // the archive's classes, leave days and Term dates were all written on the
  // clock of the zone it names. Restored into a studio on another clock, they
  // would read hours off for good, so the import is refused rather than the
  // studio moved. An archive that names no zone (one built before the manifest
  // carried it) has nothing to compare.
  const archiveZone = archive.manifest.tenant.timezone
  if (
    typeof archiveZone === 'string' &&
    archiveZone &&
    currentZoneName(archiveZone) !== currentZoneName(target.timezone)
  ) {
    throw new ConflictError('archive_timezone_mismatch', {
      message: `this archive was taken on ${archiveZone} time, but ${target.slug} is on ${target.timezone}; a studio's time zone cannot be changed, so create the studio to restore into on ${archiveZone}`,
      archive_timezone: archiveZone,
      studio_timezone: target.timezone,
    })
  }
  // An export names each person's login on their row, and has since the user
  // import. A row that names none is from an archive older than that, and
  // is refused by name before anything is written, as it always was — even
  // though the id it would have named is replaced below.
  for (const table of builtOutside ? [] : Object.keys(ACCOUNT_TABLES)) {
    const unlinked = (archive.rows[table] ?? []).filter(row => row.auth_user_id == null).length
    if (unlinked > 0) {
      throw importRefused(
        `${unlinked} ${table} row(s) in this archive have no auth_user_id — it predates the user import (#120) and cannot be restored`,
      )
    }
  }

  const tableOrder = await tenantTableOrder()
  // What this import writes, and — for a replace — what it deletes first.
  const order = replace ? tableOrder.order.filter(t => !KEPT_ON_REPLACE.has(t)) : tableOrder.order
  const deferred = Object.fromEntries(Object.entries(tableOrder.deferred).filter(([t]) => order.includes(t)))
  const written: Record<string, number> = {}
  const cleared: Record<string, number> = {}
  const loginsRemoved = { client: 0, staff: 0 }
  const passwordsApplied = { client: 0, staff: 0 }

  // A shallow copy, so ensuring accounts below replaces tables in this import's
  // view of the archive rather than in the caller's object — brought up to the
  // current schema first, for an archive taken before a column moved.
  const rows = upgradeArchiveRows(archive.rows, { tenantName: archive.manifest.tenant.name })
  // A ClassPass address is the inbound webhook's routing key, unique across the
  // platform. A restored studio gets a fresh one, so it never shares an
  // address with the studio it came from; Gmail's code and confirmation link
  // belonged to the old address, so they go too.
  if (rows.classpass_settings) {
    rows.classpass_settings = rows.classpass_settings.map(row => ({
      ...row,
      address_token: newAddressToken(),
      gmail_confirmation_code: null,
      gmail_confirmation_link: null,
      gmail_confirmation_at: null,
    }))
  }
  // A replace keeps the studio's own branding, copy and mail identity.
  const settings = replace ? undefined : rows.tenant_settings?.[0]

  // Copy or restore? See the note on this function. Restoring in place is the
  // one case where the archive's ids are provably free, because the emptiness
  // check below (or, for a replace, the delete) establishes that this studio
  // holds none of them.
  const inPlace = archive.manifest.tenant.id === targetTenantId
  const identity = inPlace ? new Map<string, string>() : await buildIdentityMap(order, rows)

  // One count across every step below, so a listener can draw a single bar that
  // only moves forward: the tables a replace clears, the accounts ensured, every
  // row written, every row pass two revisits, and the settings.
  const accountRows = Object.keys(ACCOUNT_TABLES).reduce((n, table) => n + (rows[table]?.length ?? 0), 0)
  const rowCount = order.reduce((n, table) => n + (rows[table]?.length ?? 0), 0)
  const deferredRows = Object.keys(deferred).reduce((n, table) => n + (rows[table]?.length ?? 0), 0)
  const total = (replace ? order.length : 0) + accountRows + rowCount + deferredRows + (settings ? 1 : 0)
  let processed = 0
  const step = (phase: ImportPhase, by = 0) => {
    processed += by
    onProgress({ phase, processed, total })
  }

  // The archive's logo, for a restore, or a replace of a studio with none of its
  // own. One in another studio's folder is copied into this one's here, before
  // the transaction: it is two calls to storage, and rows would be held locked
  // behind them.
  const archivedLogo = rows.tenant_settings?.[0]?.logo_url
  const wantsLogo =
    typeof archivedLogo === 'string' &&
    archivedLogo.trim() !== '' &&
    !(replace && (await withTenant(targetTenantId, () => readStudioLogo(targetTenantId))))
  const copied =
    wantsLogo && inAnotherTenantsFolder(targetTenantId, archivedLogo) ? await copyStudioLogo(targetTenantId, archivedLogo) : null
  const bringLogo = !wantsLogo ? null : inAnotherTenantsFolder(targetTenantId, archivedLogo) ? (copied?.url ?? null) : archivedLogo
  /** Whether the studio came to have `bringLogo`: a copy it did not is deleted. */
  let logoSet = false
  let hasLogo = false

  await withTenant(targetTenantId, async () => {
    if (replace) {
      step('clearing')
      // Locked, as a rename or a delete locks it, and the Slug confirmed again
      // under the lock: a studio renamed since the operator typed its Slug is
      // not the one they confirmed.
      const [locked] = await db
        .select({ slug: tenants.slug })
        .from(tenants)
        .where(eq(tenants.id, targetTenantId))
        .for('update')
        .limit(1)
      if (!locked) throw new NotFoundError('not_found')
      if (!slugConfirmed(replace.confirmSlug, locked.slug)) throw new BadRequestError('confirmation_mismatch')

      // The PayNow settings stay, but the staff member they name goes with the
      // rest of the rows.
      await db
        .update(tenantPaynowSettings)
        .set({ updatedByStaffId: null })
        .where(eq(tenantPaynowSettings.tenantId, targetTenantId))

      // The login tables, `tenant_settings`, `tenant_imports` and the Tenant row
      // are not in `order` at all, so they stay.
      Object.assign(cleared, await clearStudioRows(targetTenantId, order, deferred, () => step('clearing', 1)))
    } else {
      step('checking')
      for (const table of order) {
        const [existing] = await db.execute<{ n: number }>(
          sql`SELECT count(*)::int AS n FROM ${sql.identifier(table)}`,
        )
        if ((existing?.n ?? 0) > 0) {
          throw importRefused(
            `${target.slug} already has rows in ${table} — import only into an empty studio`,
          )
        }
      }
    }

    // Logins never travel in an archive (`LOGIN_TABLES`), so the id a row names
    // is one from the platform it came from — or none, when it was built
    // outside one. Either way it is not copied: each person gets a login made
    // from their email, with no password, and signs in through the email-first
    // step, which mails them a Set-password link — unless the export was
    // asked to carry passwords, whose hashes are given to these logins below.
    // The login is the
    // target studio's own, through the helper every other way in uses;
    // the same person at another studio has a login there, untouched.
    //
    // Inside this transaction, before any row: a failed import leaves neither
    // the rows nor the logins made for them. A login that already existed is
    // only read, so a rollback cannot take it.
    step('accounts')
    for (const [table, pool] of Object.entries(ACCOUNT_TABLES)) {
      const linked: Record<string, unknown>[] = []
      for (const batch of batches(rows[table] ?? [])) {
        const people = batch.map(row => {
          if (typeof row.email !== 'string' || !row.email.trim()) {
            throw importRefused(`a ${table} row in this archive has no email, so no account can be ensured for it`)
          }
          return { email: row.email, name: typeof row.name === 'string' && row.name ? row.name : row.email }
        })
        const ids = await ensureAuthUsers(db, pool, targetTenantId, people)
        batch.forEach((row, i) => linked.push({ ...row, auth_user_id: ids[i] }))
        step('accounts', batch.length)
      }
      rows[table] = linked
    }
    // A replace's studio is the archive's people: every other login goes, in
    // this transaction, so a failed replace leaves them all as they were.
    if (replace) {
      for (const [table, pool] of Object.entries(ACCOUNT_TABLES)) {
        const kept = (rows[table] ?? []).map(row => String(row.auth_user_id))
        loginsRemoved[pool] = await removeLoginsNotIn(targetTenantId, pool, kept)
      }
    }
    // An export asked to carry passwords brings each person's hash, by email,
    // and a login that has none takes it: so after a restore people sign in
    // with the password they had where the archive came from. A login that
    // already has one — a replace's people, who carry on as they were — keeps
    // its own; the archive never overwrites a password.
    if (archive.passwords) {
      for (const [table, pool] of Object.entries(ACCOUNT_TABLES)) {
        passwordsApplied[pool] = await applyPasswords(targetTenantId, pool, rows[table] ?? [], archive.passwords[pool])
      }
    }

    // Pass one: every row, with the references no ordering can satisfy left
    // NULL so the insert is accepted.
    step('writing')
    for (const table of order) {
      const tableRows = rows[table] ?? []
      const hold = deferred[table] ?? []
      const prepare = (row: Record<string, unknown>) => {
        // `tenant_id` last: it is set, never remapped, and the archive's own
        // value for it must not survive into another studio.
        const values: Record<string, unknown> = remapRow(row, identity)
        for (const column of RETIRED_COLUMNS[table] ?? []) delete values[column]
        if (STAFF_ROLE_TABLES.includes(table) && typeof values.role === 'string') {
          values.role = RETIRED_STAFF_ROLES[values.role] ?? values.role
        }
        values.tenant_id = targetTenantId
        // An archive built outside the platform was written when its reports
        // were downloaded, maybe days ago. Its invitations were sent by nobody
        // yet: they are good for the usual week from now, when they arrive.
        if (builtOutside && table === 'staff_invitations' && values.status === 'pending') {
          const week = clockNow().getTime() + INVITE_TTL_MS
          const written = Date.parse(String(values.expires_at))
          if (!(written >= week)) values.expires_at = new Date(week).toISOString()
        }
        for (const column of hold) values[column] = null
        return values
      }
      try {
        // Prepared a batch at a time, so a table's rows are never all copied at once.
        for (const batch of batches(tableRows)) {
          await insertRows(table, batch.map(prepare))
          step('writing', batch.length)
        }
      } catch (err) {
        throw duplicateExplained(err, table, archive.manifest.tenant.slug)
      }
      written[table] = tableRows.length
    }

    // Pass two: fill in what pass one held back, now that every row it could
    // point at exists.
    step('linking')
    for (const [table, columns] of Object.entries(deferred)) {
      for (const batch of batches(rows[table] ?? [])) {
        const links: Record<string, unknown>[] = []
        for (const source of batch) {
          if (columns.every(c => source[c] == null)) continue
          // Pass two addresses a row by its id, so a deferred column on a table
          // keyed by its foreign keys instead — a join table — has nothing to
          // address. None exist today; say so rather than emit `WHERE id = NULL`
          // and silently fill nothing in.
          if (source.id == null) {
            // Invariant: every table with a deferred column has an `id` — a schema bug if not, whatever the archive holds.
            throw new Error(
              `${table} has a deferred column (${columns.join(', ')}) but no id to fill it in by`,
            )
          }
          links.push(remapRow(Object.fromEntries(['id', ...columns].map(c => [c, source[c]])), identity))
        }
        if (links.length > 0) {
          // A column a row leaves null is null already, from pass one.
          await db.execute(sql`
            UPDATE ${sql.identifier(table)} AS t
            SET ${sql.join(
              columns.map(c => sql`${sql.identifier(c)} = link.${sql.identifier(c)}`),
              sql`, `,
            )}
            FROM ${recordset(table, links)} AS link
            WHERE t.id = link.id AND t.tenant_id = ${targetTenantId}
          `)
        }
        step('linking', batch.length)
      }
    }

    // Settings go back through migration 0038's writer for the same reason they
    // came out through its reader: the application role may not write the mail
    // identity or the waiver text directly, and the function takes its Tenant
    // from the open context rather than an argument — so an archive cannot
    // overwrite another studio's branding even deliberately.
    //
    // Inside the same transaction as the rows, and not after it. A settings
    // write that failed on its own would leave a studio holding all of its data
    // and none of its identity — no branding, no mail-from, no waiver — and the
    // import could not be run again to fix it, because the emptiness check above
    // now refuses a studio that has rows.
    //
    // What the archive leaves null the Tenant keeps. An archive built outside
    // the platform knows nothing of the logo, theme or mail-from the super
    // portal gave the studio while it waited, and null there is "not said",
    // not "take it away".
    if (settings) {
      step('settings')
      // A platform export is the whole truth about a studio, nulls included, and is written as it is.
      const [current] = builtOutside
        ? await db.execute<Record<string, unknown>>(sql`SELECT * FROM current_tenant_settings()`)
        : []
      const kept = (column: string) => settings[column] ?? current?.[column] ?? null
      // The archive's own, or the copy of it made above. Never another studio's
      // file, which goes when that studio is deleted: with neither, its initials
      // stand in until a logo is uploaded here.
      const logo = bringLogo ?? current?.logo_url ?? null
      const logoUrl = typeof logo === 'string' && inAnotherTenantsFolder(targetTenantId, logo) ? null : logo
      logoSet = bringLogo !== null
      hasLogo = Boolean(logoUrl)
      await db.execute(sql`
        SELECT write_current_tenant_settings(
          ${kept('display_name')},
          ${logoUrl},
          ${kept('favicon_url')},
          ${kept('og_image_url')},
          ${kept('tagline')},
          ${asJsonb(kept('copy'))}::jsonb,
          ${asJsonb(kept('theme'))}::jsonb,
          ${kept('mail_from_name')},
          ${kept('mail_from_email')},
          ${kept('mail_reply_to')},
          ${kept('waiver_text')}
        )
      `)
      // The Business details, written directly: the app role may.
      // An archive exported before they existed does not carry the columns at
      // all, and leaves the details the super portal gave the studio standing.
      // A Business name the archive leaves null is the trigger's to fill
      // (migration 0115): the display name, else the Domain name.
      const carried = RECEIPT_DETAIL_COLUMNS.filter(column => column in settings)
      if (carried.length > 0) {
        const value = (column: string) =>
          column === 'receipt_prefix' ? (kept(column) ?? DEFAULT_RECEIPT_PREFIX) : kept(column)
        await db.execute(sql`
          UPDATE tenant_settings
          SET ${sql.join(
            carried.map(column => sql`${sql.identifier(column)} = ${value(column)}`),
            sql`, `,
          )}
          WHERE tenant_id = ${targetTenantId}
        `)
      }
      written.tenant_settings = 1
      step('settings', 1)
    }

    // A replace keeps the studio's settings, and the logo is the one it may lack.
    // Asked again under the write: one uploaded since the look above stands.
    if (replace && bringLogo !== null) {
      const set = await db.execute(sql`
        INSERT INTO tenant_settings (tenant_id, business_name, logo_url) VALUES (${targetTenantId}, '', ${bringLogo})
        ON CONFLICT (tenant_id) DO UPDATE SET logo_url = excluded.logo_url, updated_at = now()
        WHERE coalesce(btrim(tenant_settings.logo_url), '') = ''
        RETURNING tenant_id
      `)
      logoSet = set.length > 0
      hasLogo = true
    }

    // The lasting record of a replace, in the studio's own trail and inside the
    // same transaction as the rows. `system`, with no staff actor, as a Slug
    // rename is: the platform administrator is nobody on the studio's staff.
    if (replace) {
      await db.insert(auditLog).values({
        tenantId: targetTenantId,
        actorStaffId: null,
        actorType: 'system',
        action: 'tenant.replaced_from_archive',
        targetTable: 'tenants',
        targetId: targetTenantId,
        payload: {
          replacedBy: replace.by,
          source: {
            ...archive.manifest.tenant,
            exportedAt: archive.manifest.exportedAt,
            builtOutside,
          },
          counts: written,
          cleared: Object.values(cleared).reduce((a, b) => a + b, 0),
          loginsRemoved,
          passwordsApplied,
          remapped: identity.size > 0,
        },
      })
    }
    // Passwords arriving from another environment are recorded on their own,
    // restore and replace alike, so the studio's trail says whose hashes these
    // logins now hold and where they came from.
    if (archive.passwords) {
      await db.insert(auditLog).values({
        tenantId: targetTenantId,
        actorStaffId: null,
        actorType: 'system',
        action: 'tenant.passwords_imported',
        targetTable: 'tenants',
        targetId: targetTenantId,
        payload: {
          importedBy: options.by ?? null,
          mode: replace ? 'replace' : 'restore',
          source: { ...archive.manifest.tenant, exportedAt: archive.manifest.exportedAt },
          carried: { client: archive.passwords.client.length, staff: archive.passwords.staff.length },
          applied: passwordsApplied,
        },
      })
    }
    // Everything is written; what is left is the commit, which for a large
    // studio is not instant.
    step('committing')
  }).catch(async err => {
    // Nothing was written, so nothing points at the copy.
    if (copied) await discardLogo(targetTenantId, copied.key)
    throw err
  })
  if (copied && !logoSet) await discardLogo(targetTenantId, copied.key)
  if (logoSet) forgetCachedTenants()

  // The switches arrived as rows, and are read from this process's cache: load
  // them now, or an imported studio's waitlist would stay off until a restart.
  await withTenant(targetTenantId, loadFeatureFlags)
  // So is the mail identity, and the archive may have written the Business
  // name that signs the studio's email: forget it now it has committed.
  if (settings || logoSet) forgetCachedMailIdentity(targetTenantId)

  return {
    mode: replace ? 'replace' : 'restore',
    written,
    cleared,
    loginsRemoved,
    passwordsApplied,
    total: Object.values(written).reduce((a, b) => a + b, 0),
    sourceTenant: archive.manifest.tenant,
    remapped: identity.size > 0,
    logoLeftOut: wantsLogo && !hasLogo ? LOGO_LEFT_OUT : null,
  }
}

/**
 * Say what a duplicate key here actually means.
 *
 * This should be unreachable for the case it was written for. Copying a studio
 * beside itself can't collide: unique keys are scoped to the Tenant (migration
 * 0040) and `transfer-identity.ts` gives the copy fresh row ids, so the two
 * studios share nothing to collide over.
 *
 * It is kept because a raw `duplicate key value violates unique constraint …`
 * is a dead end for the operator, and a unique key added later without either of
 * those two properties would land here. Naming both the table and the studio is
 * what makes the report actionable.
 */
function duplicateExplained(err: unknown, table: string, sourceSlug: string): Error {
  // Through the repo's own helper, which walks the cause chain: Drizzle wraps
  // the driver error, but not always, and reading `err.cause.code` alone lets an
  // unwrapped `23505` past — handing the operator the raw constraint message
  // this function exists to replace.
  if (!isUniqueViolation(err)) return err instanceof Error ? err : new Error(String(err))
  return importRefused(
    `${table} refused a row from this archive as a duplicate. The archive came from ${sourceSlug}, ` +
      `which still holds rows this studio may not have alongside it — a unique key on ${table} is ` +
      `platform-wide rather than per-Tenant. Delete ${sourceSlug} first, or import into a database ` +
      `that does not have it.`,
  )
}

/**
 * Delete a studio's rows in `tables`, inside the caller's `withTenant` — what
 * a replace and `deleteTenant` both do first. The references no ordering can
 * satisfy (`deferred`) are cleared first, then children before parents: the
 * reverse of the write order. Each statement names the Tenant as well as
 * running under its Row-Level Security. Rows deleted, per table.
 */
export async function clearStudioRows(
  tenantId: string,
  tables: readonly string[],
  deferred: Record<string, string[]>,
  onTable: () => void = () => {},
): Promise<Record<string, number>> {
  for (const [table, columns] of Object.entries(deferred)) {
    await db.execute(sql`
      UPDATE ${sql.identifier(table)}
      SET ${sql.join(columns.map(c => sql`${sql.identifier(c)} = NULL`), sql`, `)}
      WHERE tenant_id = ${tenantId}
    `)
  }
  const cleared: Record<string, number> = {}
  for (const table of [...tables].reverse()) {
    const [gone] = await db.execute<{ n: number }>(sql`
      WITH gone AS (DELETE FROM ${sql.identifier(table)} WHERE tenant_id = ${tenantId} RETURNING 1)
      SELECT count(*)::int AS n FROM gone
    `)
    cleared[table] = gone?.n ?? 0
    onTable()
  }
  return cleared
}

/**
 * Each studio pool's user table, and its verifications — the one login table
 * with no foreign key to its user. Sessions, credentials and second factors go
 * with their user by `ON DELETE CASCADE`.
 */
const LOGIN_POOLS = {
  client: { users: 'client_auth_users', verifications: 'client_auth_verifications' },
  staff: { users: 'staff_auth_users', verifications: 'staff_auth_verifications' },
} as const

/**
 * Delete this studio's logins in `pool` other than `kept`, inside the caller's
 * `withTenant`: the user, and through it their sessions, password and second
 * factor. Their verifications — a password-reset link, an emailed code — name
 * the login by its id (in `value`) or by its email (as the whole `identifier`,
 * or after a `prefix:` / `prefix-`), and go too. How many logins went.
 */
async function removeLoginsNotIn(
  tenantId: string,
  pool: keyof typeof LOGIN_POOLS,
  kept: readonly string[],
): Promise<number> {
  const { users, verifications } = LOGIN_POOLS[pool]
  const removed = await db.execute<{ id: string; email: string }>(sql`
    DELETE FROM ${sql.identifier(users)}
    WHERE tenant_id = ${tenantId} AND NOT (id = ANY(${pgArray(kept)}::text[]))
    RETURNING id, lower(email) AS email
  `)
  if (removed.length === 0) return 0
  await db.execute(sql`
    DELETE FROM ${sql.identifier(verifications)} v
    USING unnest(${pgArray(removed.map(r => r.id))}::text[], ${pgArray(removed.map(r => r.email))}::text[]) AS r(id, email)
    WHERE v.tenant_id = ${tenantId}
      AND (
        strpos(v.value, r.id) > 0
        OR lower(v.identifier) = r.email
        OR right(lower(v.identifier), length(r.email) + 1) IN (':' || r.email, '-' || r.email)
      )
  `)
  // A member session a removed admin opened as that member names the
  // admin's login in another pool, with no key to cascade on.
  if (pool === 'staff') {
    await db.execute(sql`
      DELETE FROM client_auth_sessions
      WHERE tenant_id = ${tenantId} AND impersonated_by = ANY(${pgArray(removed.map(r => r.id))}::text[])
    `)
  }
  return removed.length
}

/**
 * Give each of the archive's people in `pool` the password hash the archive
 * carries for their email, inside the caller's `withTenant` — but only on a
 * login that has no password yet, so no one's current password is replaced.
 * `people` are the `clients` / `staff_users` rows already linked to this
 * studio's logins. How many logins took one.
 */
async function applyPasswords(
  tenantId: string,
  pool: keyof typeof LOGIN_POOLS,
  people: readonly Record<string, unknown>[],
  passwords: ArchivedPasswords[keyof ArchivedPasswords],
): Promise<number> {
  const byEmail = new Map(passwords.map(p => [p.email.trim().toLowerCase(), p.hash]))
  const hashByLogin = new Map<string, string>()
  for (const person of people) {
    const hash = byEmail.get(String(person.email).trim().toLowerCase())
    if (hash) hashByLogin.set(String(person.auth_user_id), hash)
  }
  if (hashByLogin.size === 0) return 0

  const { users } = LOGIN_POOLS[pool]
  const accounts = `${pool}_auth_accounts`
  // The shape Better Auth's own sign-up writes, as `setFirstStaffPassword` does.
  const given = await db.execute(sql`
    INSERT INTO ${sql.identifier(accounts)} (id, account_id, provider_id, user_id, password, tenant_id)
    SELECT gen_random_uuid()::text, u.id, 'credential', u.id, p.hash, ${tenantId}
    FROM unnest(${pgArray([...hashByLogin.keys()])}::text[], ${pgArray([...hashByLogin.values()])}::text[]) AS p(user_id, hash)
    JOIN ${sql.identifier(users)} u ON u.id = p.user_id AND u.tenant_id = ${tenantId}
    WHERE NOT EXISTS (
      SELECT 1 FROM ${sql.identifier(accounts)} a WHERE a.user_id = u.id AND a.provider_id = 'credential'
    )
    RETURNING 1
  `)
  return given.length
}

/** The Slug the operator typed names this studio — for a replace and a delete alike. */
export function slugConfirmed(typed: string, slug: string): boolean {
  return typed.trim().toLowerCase() === slug
}

/**
 * An archive this studio cannot take, and why — the operator's to fix, so a
 * 409 carrying the reason rather than a 500. The route answers with it as is.
 */
function importRefused(message: string): ConflictError {
  return new ConflictError('import_refused', { message })
}

/**
 * A `jsonb` argument, as text Postgres will cast.
 *
 * The driver hands `jsonb` back already parsed, and hands a plain object *in* as
 * an error — it has no way to know a bare object was meant to be JSON rather
 * than a composite type. Round-tripping it through text is the way to say so.
 */
function asJsonb(value: unknown): string | null {
  if (value == null) return null
  return typeof value === 'string' ? value : JSON.stringify(value)
}

/**
 * How many rows one statement carries. The import shares its process and its
 * one CPU core with every studio's requests, which are answered between
 * batches: this many are few enough to prepare in a few milliseconds, and
 * enough that round trips are not what the import spends its time on.
 */
const ROWS_PER_BATCH = 500

/**
 * A batch of rows as one parameter, which Postgres reads back as rows of
 * `table`: `json_populate_recordset` casts each value by its column's own type.
 *
 * One JSON text rather than a parameter per value: a studio's history is
 * millions of values, and each parameter costs time on the thread that answers
 * requests. An array the driver handed back as Postgres's own text (a `date[]`,
 * `{2026-12-25}`) is read as that text.
 *
 * Identifiers come from the catalogue and the rows are a parameter, so the
 * archive's *content* never reaches the query as text — a studio whose class is
 * called `'); drop table clients; --` restores like any other.
 */
const recordset = (table: string, rows: readonly Record<string, unknown>[]) =>
  sql`json_populate_recordset(NULL::${sql.identifier(table)}, ${wellFormedJson(rows)}::json)`

/**
 * JSON that Postgres will read. Half of a surrogate pair (an emoji cut in two
 * by whatever wrote the archive) is a string to JavaScript and is refused by
 * Postgres, which would lose the import over one name; it is written as the
 * replacement character. `JSON.stringify` escapes only a lone half, as
 * `\udXXX`; the same letters typed as text have their backslash doubled.
 */
function wellFormedJson(value: unknown): string {
  const text = JSON.stringify(value)
  return text.includes('\\ud') ? text.replace(/\\(?:ud[89a-f][0-9a-f]{2}|.)/g, m => (m.startsWith('\\ud') ? '\ufffd' : m)) : text
}

/**
 * One batch of a table's rows, written by column name.
 *
 * Grouped by their column set first: every row of a table written by an export
 * or by the transform has the same one, but nothing in the archive format
 * promises it. A column a row does not have takes the table's default, and
 * naming it in the insert would write NULL there instead. A column the table
 * does not have is refused by name.
 */
async function insertRows(table: string, rows: readonly Record<string, unknown>[]) {
  const shapes = new Map<string, Record<string, unknown>[]>()
  for (const row of rows) {
    const shape = Object.keys(row).join('\u0000')
    const group = shapes.get(shape)
    if (group) group.push(row)
    else shapes.set(shape, [row])
  }

  for (const [shape, group] of shapes) {
    const names = sql.join(shape.split('\u0000').map(c => sql.identifier(c)), sql`, `)
    await db.execute(sql`
      INSERT INTO ${sql.identifier(table)} (${names})
      SELECT ${names} FROM ${recordset(table, group)}
    `)
  }
}

/** `items`, `ROWS_PER_BATCH` at a time. */
function* batches<T>(items: readonly T[]): Generator<T[]> {
  for (let at = 0; at < items.length; at += ROWS_PER_BATCH) yield items.slice(at, at + ROWS_PER_BATCH)
}

/** `{"a","b"}` — Postgres's own array literal, quoted so a comma is safe. */
function pgArray(items: readonly unknown[]): string {
  const parts = items.map(item => {
    if (item == null) return 'NULL'
    return `"${String(item).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
  })
  return `{${parts.join(',')}}`
}
