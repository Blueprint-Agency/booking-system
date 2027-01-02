import test, { after, before, describe } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { integrationTestsEnabled, SKIP_REASON, startTestApp, type TestApp } from './harness'
import { receiptFixtures } from './receipt-fixtures'
import { packArchive, unpackArchive } from '../services/tenants/transfer-archive'
import { ARCHIVE_VERSION, ArchiveError } from '../services/tenants/transfer-shape'

/**
 * A studio comes out whole and goes back whole.
 *
 * The property that matters is not "export returns rows" — it is that a studio
 * exported, then restored into a *different, empty* Tenant, is the same studio.
 * Same members, same classes, same references between them. A test that only
 * counted rows would pass while every foreign key pointed at nothing.
 *
 * Two Tenants are essential here for the same reason they are everywhere else in
 * this suite: exporting with only one studio's data present cannot show that the
 * export is scoped, because there is nothing else it could have picked up.
 */

let harness: TestApp
let transfer: typeof import('../services/tenants/transfer')

describe('moving a studio between deployments', () => {
  before(async () => {
    if (!integrationTestsEnabled) return
    harness = await startTestApp()
    transfer = await import('../services/tenants/transfer')
  })

  after(async () => {
    await harness?.close()
  })

  const options = { skip: integrationTestsEnabled ? false : SKIP_REASON }

  /** An `import_refused` whose reason, which the operator reads, matches. */
  const refusedFor = (reason: RegExp) => (err: { code?: string; details?: { message?: string } }) =>
    err.code === 'import_refused' && reason.test(String(err.details?.message))

  /** A third, empty Tenant to restore into — never one of the fixture pair. */
  async function emptyTenant(slug: string, timezone = 'Asia/Singapore') {
    const [row] = await harness.db.execute<{ id: string }>(sql`
    INSERT INTO tenants (slug, name, timezone, status)
    VALUES (${slug}, ${`Restored ${slug}`}, ${timezone}, 'active')
    RETURNING id
  `)
    return row!.id
  }

  /**
   * A studio of this test's own, with enough in it to be worth restoring.
   *
   * Deliberately includes the things a row count cannot check: a member who
   * refers another (the self-reference the two-pass write exists for), a waiver
   * text (a `tenant_settings` column the application role may not read directly),
   * and a scheduled PT request with its session — the two rows that name each
   * other, which no write order satisfies and a delete must untie first.
   */
  async function studioWithData(slug: string): Promise<string> {
    const tenantId = await emptyTenant(slug)

    const [referrer] = await harness.db.execute<{ id: string }>(sql`
    INSERT INTO clients (tenant_id, auth_user_id, email, name, phone)
    VALUES (${tenantId}, ${randomUUID()}, 'member@restored.test', 'Restored Member', '+6580000001')
    RETURNING id
  `)
    await harness.db.execute(sql`
    INSERT INTO clients (tenant_id, auth_user_id, email, name, phone, referred_by_client_id)
    VALUES (${tenantId}, ${randomUUID()}, 'friend@restored.test', 'Referred Friend', '+6580000002', ${referrer!.id})
  `)
    const [location] = await harness.db.execute<{ id: string }>(sql`
    INSERT INTO locations (tenant_id, name) VALUES (${tenantId}, 'The Studio') RETURNING id
  `)
    await harness.db.execute(sql`
    INSERT INTO tenant_settings (tenant_id, display_name, waiver_text)
    VALUES (${tenantId}, ${slug}, ${'The studio’s own words.'})
  `)

    const [staff] = await harness.db.execute<{ id: string }>(sql`
    INSERT INTO staff_users (tenant_id, auth_user_id, email, name, role, status)
    VALUES (${tenantId}, ${randomUUID()}, 'coach@restored.test', 'Restored Coach', 'instructor', 'active')
    RETURNING id
  `)
    await harness.db.execute(sql`INSERT INTO instructors (tenant_id, staff_user_id) VALUES (${tenantId}, ${staff!.id})`)
    const [request] = await harness.db.execute<{ id: string }>(sql`
    INSERT INTO pt_requests (tenant_id, client_id, location_id, session_type, status)
    VALUES (${tenantId}, ${referrer!.id}, ${location!.id}, '1on1', 'pending')
    RETURNING id
  `)
    const [session] = await harness.db.execute<{ id: string }>(sql`
    INSERT INTO pt_sessions (tenant_id, pt_request_id, instructor_id, location_id, starts_at, ends_at, session_type,
                             capacity_online, scheduled_at, scheduled_by_staff_id)
    VALUES (${tenantId}, ${request!.id}, ${staff!.id}, ${location!.id}, now() + interval '2 days',
            now() + interval '2 days 1 hour', '1on1', 1, now(), ${staff!.id})
    RETURNING id
  `)
    await harness.db.execute(sql`
    UPDATE pt_requests SET status = 'scheduled', scheduled_pt_session_id = ${session!.id} WHERE id = ${request!.id}
  `)

    return tenantId
  }

  /** Strip the staff and PT rows `studioWithData` made, for a test that brings staff of its own. */
  function withoutStaffRows(archive: { rows: Record<string, unknown[]> }) {
    for (const table of ['instructors', 'pt_requests', 'pt_sessions']) archive.rows[table] = []
  }

  /**
   * Empty a studio, the way deleting one would.
   *
   * Children before parents — the reverse of the write order — because the
   * foreign keys that make a restore need an order make a delete need one too.
   */
  async function deleteTenantRows(tenantId: string) {
    const { order, deferred } = await transfer.tenantTableOrder()
    // The references no write order satisfies (a PT request and its session name
    // each other) are untied first, as `clearStudioRows` does.
    for (const [table, columns] of Object.entries(deferred)) {
      await harness.db.execute(sql`
        UPDATE ${sql.identifier(table)}
        SET ${sql.join(columns.map(c => sql`${sql.identifier(c)} = NULL`), sql`, `)}
        WHERE tenant_id = ${tenantId}
      `)
    }
    for (const table of [...order].reverse()) {
      await harness.db.execute(
        sql`DELETE FROM ${sql.identifier(table)} WHERE tenant_id = ${tenantId}`,
      )
    }
  }

  test('the table list is discovered, not written down', options, async () => {
    const { order, unbreakable } = await transfer.tenantTableOrder()

    assert.equal(unbreakable.length, 0, 'the schema must be restorable in some order')
    assert.ok(order.length > 40, `expected the whole schema, got ${order.length} tables`)
    assert.ok(order.includes('clients'), 'members are part of a studio')
    assert.ok(order.includes('bookings'), 'bookings are part of a studio')
    assert.ok(!order.includes('tenants'), 'the directory is not a studio row')
    assert.ok(!order.includes('tenant_settings'), 'settings are handled outside RLS')

    // Parents first, or the restore would be refused by the first foreign key.
    assert.ok(
      order.indexOf('clients') < order.indexOf('bookings'),
      'a booking cannot be written before the member who made it',
    )
  })

  test('a self-reference is deferred rather than ordered', options, async () => {
    const { deferred } = await transfer.tenantTableOrder()
    // No ordering of tables can satisfy a column that points into its own table.
    assert.deepEqual(deferred.clients, ['referred_by_client_id'])
    assert.deepEqual(deferred.class_types, ['parent_id'])
  })

  test('an export carries one studio and not the other', options, async () => {
    const mine = await transfer.exportTenant(harness.tenants.one.id)

    assert.equal(mine.manifest.tenant.slug, harness.tenants.one.slug)
    assert.equal(mine.manifest.version, ARCHIVE_VERSION)

    // Every row in the archive belongs to the studio it names. This is the whole
    // claim of the feature — one missed `tenant_id` and an operator hands a studio
    // a file containing someone else's members.
    for (const [table, rows] of Object.entries(mine.rows)) {
      for (const row of rows) {
        assert.equal(
          row.tenant_id,
          harness.tenants.one.id,
          `${table} carries a row belonging to another studio`,
        )
      }
    }

    const theirs = await transfer.exportTenant(harness.tenants.two.id)
    assert.notEqual(
      JSON.stringify(mine.rows.locations),
      JSON.stringify(theirs.rows.locations),
      'two studios must not export the same premises',
    )
  })

  test('a studio emptied and restored in place is the same studio, ids included', options, async () => {
    // The flow the feature exists for: take the studio out, lose its rows, put
    // them back where they were.
    //
    // On a studio of its own, never one of the fixture pair. Emptying a fixture
    // would empty the studios every other test in this suite compares against,
    // and the failures would land somewhere else entirely.
    const source = await studioWithData(`source-${Date.now()}`)
    const archive = await transfer.exportTenant(source)
    await deleteTenantRows(source)

    // Back into the studio it came from. That is the one case where the archive's
    // ids are provably free — this studio holds none of them — and therefore the
    // one case that keeps them.
    const target = source
    const summary = await transfer.importTenant(target, archive)
    assert.equal(summary.sourceTenant.slug, archive.manifest.tenant.slug)
    assert.ok(summary.total > 0, 'a studio with data must restore some rows')

    // Every row goes back under the id it had, because things outside this
    // database — a Stripe intent's metadata, a bookmarked admin URL — still name
    // it.
    assert.equal(summary.remapped, false, 'a restore in place must not renumber the studio')
    const restored = await harness.db.execute<{ id: string }>(
      sql`SELECT id FROM clients WHERE tenant_id = ${target}`,
    )
    assert.deepEqual(
      restored.map(r => r.id).sort(),
      archive.rows.clients!.map(r => String(r.id)).sort(),
    )

    // Row for row, table for table.
    for (const [table, count] of Object.entries(archive.manifest.counts)) {
      const [row] = await harness.db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM ${sql.identifier(table)} WHERE tenant_id = ${target}
    `)
      assert.equal(row?.n, count, `${table} restored ${row?.n} of ${count} rows`)
    }

    // The values came back, not just the shape.
    //
    // Named in the WHERE rather than taken as the first of an unordered SELECT.
    // The studio has two members and Postgres owes no order without an ORDER BY,
    // so `[0]` was whichever row the heap happened to hand back — which a restore
    // rewrites. It passed for as long as the physical order held and failed the
    // first time a database was rebuilt, which is the worst way for a test to
    // report anything.
    const [client] = await harness.db.execute<{ email: string; name: string }>(sql`
    SELECT email, name FROM clients
    WHERE tenant_id = ${target} AND email = 'member@restored.test'
  `)
    assert.equal(client?.email, 'member@restored.test')
    assert.equal(client?.name, 'Restored Member')

    // The self-reference the two-pass write exists for: the second member was
    // referred by the first, and no ordering of tables could have made that work.
    const [referral] = await harness.db.execute<{ n: number }>(sql`
    SELECT count(*)::int AS n
    FROM clients child
    JOIN clients parent ON parent.id = child.referred_by_client_id
    WHERE child.tenant_id = ${target}
  `)
    assert.equal(referral?.n, 1, 'a restored referral points at the member who made it')

    // And the settings the app role cannot read directly came through too.
    const [settings] = await harness.db.execute<{ waiver_text: string }>(sql`
    SELECT waiver_text FROM tenant_settings WHERE tenant_id = ${target}
  `)
    assert.equal(settings?.waiver_text, 'The studio’s own words.')
  })

  test('an archive exported while identity rows still carried clerk_user_id imports', options, async () => {
    // Exports are `SELECT *`, so every archive written before migration 0053 has
    // the column on each `clients` and `staff_users` row. The column is gone, the
    // archive format is otherwise unchanged, and a backup taken the day before
    // the deploy must still restore.
    const source = await studioWithData(`retiredsrc-${Date.now()}`)
    const archive = await transfer.exportTenant(source)
    for (const row of archive.rows.clients!) row.clerk_user_id = `user_${String(row.id).slice(0, 8)}`

    const target = await emptyTenant(`retireddst-${Date.now()}`)
    const summary = await transfer.importTenant(target, archive)
    assert.equal(summary.written.clients, archive.rows.clients!.length)
  })

  test('SUP-02 an archive taken while the superadmin role existed restores its staff as admins', options, async () => {
    // Migration 0055 folded the role into `admin` and dropped location grants.
    // An archive written the day before carries both, and must restore the way
    // the database itself was migrated.
    const source = await studioWithData(`oldrolesrc-${Date.now()}`)
    const archive = await transfer.exportTenant(source)
    withoutStaffRows(archive)
    const staffId = randomUUID()
    archive.rows.staff_users = [
      {
        id: staffId,
        tenant_id: source,
        auth_user_id: randomUUID(),
        email: 'owner@oldrole.test',
        name: 'Old Owner',
        languages: [],
        role: 'superadmin',
        status: 'active',
        granted_location_ids: [],
      },
    ]
    archive.rows.staff_invitations = [
      {
        id: randomUUID(),
        tenant_id: source,
        email: 'invited@oldrole.test',
        role: 'superadmin',
        granted_location_ids: [],
        token: 'old-role-token',
        expires_at: new Date(Date.now() + 86_400_000).toISOString(),
        status: 'pending',
        invited_by_staff_id: staffId,
      },
    ]

    const target = await emptyTenant(`oldroledst-${Date.now()}`)
    await transfer.importTenant(target, archive)

    const staff = await harness.db.execute<{ role: string }>(sql`
    SELECT role::text FROM staff_users WHERE tenant_id = ${target}
  `)
    assert.deepEqual([...staff].map(r => r.role), ['admin'])
    const invitations = await harness.db.execute<{ role: string }>(sql`
    SELECT role::text FROM staff_invitations WHERE tenant_id = ${target}
  `)
    assert.deepEqual([...invitations].map(r => r.role), ['admin'])
  })

  test('STF-33 an archive taken before Instructor Permissions existed restores every instructor with all three', options, async () => {
    // Migration 0097 added `instructors.permissions`. An archive written
    // the day before has instructors rows without it, and must restore the way
    // the migration backfilled the database: every instructor holding all three.
    const source = await studioWithData(`prepermsrc-${Date.now()}`)
    const archive = await transfer.exportTenant(source)
    withoutStaffRows(archive)
    const staffId = randomUUID()
    archive.rows.staff_users = [
      {
        id: staffId,
        tenant_id: source,
        auth_user_id: randomUUID(),
        email: 'teacher@preperm.test',
        name: 'Old Teacher',
        languages: [],
        role: 'instructor',
        status: 'active',
      },
    ]
    archive.rows.instructors = [{ tenant_id: source, staff_user_id: staffId, photo_r2_key: null }]

    const target = await emptyTenant(`prepermdst-${Date.now()}`)
    await transfer.importTenant(target, archive)

    const rows = await harness.db.execute<{ permissions: string }>(sql`
    SELECT permissions::text AS permissions FROM instructors WHERE tenant_id = ${target}
  `)
    assert.deepEqual([...rows].map(r => r.permissions), ['{schedule_classes,take_pt_bookings,manage_rosters}'])
  })

  test('STF-74 the day a staff member joined travels in the archive, and an archive from before it was kept restores without', options, async () => {
    const source = await studioWithData(`joinedsrc-${Date.now()}`)
    const archive = await transfer.exportTenant(source)
    withoutStaffRows(archive)
    const teacher = {
      tenant_id: source,
      name: 'Long Serving',
      languages: [],
      role: 'instructor',
      status: 'active',
    }
    archive.rows.staff_users = [
      { ...teacher, id: randomUUID(), auth_user_id: randomUUID(), email: 'set@joined.test', joined_on: '2019-06-01' },
      { ...teacher, id: randomUUID(), auth_user_id: randomUUID(), email: 'old@joined.test' },
    ]
    const target = await emptyTenant(`joineddst-${Date.now()}`)
    await transfer.importTenant(target, archive)

    // Read back out of the copy's own export, so both directions carry it.
    const again = await transfer.exportTenant(target)
    const joined = Object.fromEntries(again.rows.staff_users!.map((r: any) => [r.email, r.joined_on]))
    assert.deepEqual(joined, { 'set@joined.test': '2019-06-01', 'old@joined.test': null })
  })

  test('TEN-159 where a sale was sold and what it was travel in the archive onto the copy’s own rows, and an archive from before Finance kept them restores without', options, async () => {
    const source = await studioWithData(`assoldsrc-${Date.now()}`)
    const one = async (statement: ReturnType<typeof sql>) => (await harness.db.execute<{ id: string }>(statement))[0]!.id
    const [member] = await harness.db.execute<{ id: string }>(sql`SELECT id FROM clients WHERE tenant_id = ${source} LIMIT 1`)
    const [staff] = await harness.db.execute<{ id: string }>(sql`SELECT id FROM staff_users WHERE tenant_id = ${source} LIMIT 1`)
    const [now] = await harness.db.execute<{ id: string }>(sql`SELECT id FROM locations WHERE tenant_id = ${source} LIMIT 1`)
    const before = await one(sql`INSERT INTO locations (tenant_id, name) VALUES (${source}, 'Sold here') RETURNING id`)
    const corporate = await one(sql`
      INSERT INTO corporate_packages (tenant_id, name, price_sgd, created_by_staff_id) VALUES (${source}, 'Offsite', 500, ${staff!.id}) RETURNING id`)
    const sale = await one(sql`
      INSERT INTO purchases (tenant_id, client_id, kind, total_sgd, amount_paid_sgd, status, settled_at, corporate_package_id)
      VALUES (${source}, ${member!.id}, 'corporate_package', 500, 500, 'paid', now(), ${corporate}) RETURNING id`)
    await harness.db.execute(sql`
      INSERT INTO stripe_payments (tenant_id, payment_intent_id, purchase_id, amount_sgd, kind, client_id, status, refund_reversals)
      VALUES (${source}, ${`pi_${randomUUID()}`}, ${sale}, 500, 'corporate_package', ${member!.id}, 'succeeded',
              '[{"id":"re_1","reason":"refund_failed","amount_sgd":"500.00","refunded_at":null,"reversed_at":"2026-01-01T00:00:00Z"}]')`)
    await harness.db.execute(sql`
      INSERT INTO client_packages (tenant_id, client_id, kind, location_id, sold_location_id, sold_add_on_sgd, duration_months, amount_paid_sgd, list_price_sgd)
      VALUES (${source}, ${member!.id}, 'unlimited', ${now!.id}, ${before}, 60, 3, 300, 300)`)

    const read = async (tenantId: string) => {
      const [row] = await harness.db.execute<Record<string, unknown>>(sql`
        SELECT sold.name AS sold_at, sold.tenant_id = p.tenant_id AS own_location, p.sold_add_on_sgd AS add_on,
               c.name AS corporate, c.tenant_id = p.tenant_id AS own_package, jsonb_array_length(y.refund_reversals) AS reversals
        FROM client_packages p
        LEFT JOIN locations sold ON sold.id = p.sold_location_id
        JOIN purchases s ON s.tenant_id = p.tenant_id
        LEFT JOIN corporate_packages c ON c.id = s.corporate_package_id
        JOIN stripe_payments y ON y.tenant_id = p.tenant_id
        WHERE p.tenant_id = ${tenantId}`)
      return row
    }
    const archive = await transfer.exportTenant(source)
    const copy = await emptyTenant(`assoldcopy-${Date.now()}`)
    await transfer.importTenant(copy, archive)
    assert.deepEqual(await read(copy), {
      sold_at: 'Sold here', own_location: true, add_on: '60.00', corporate: 'Offsite', own_package: true, reversals: 1,
    })

    const added: Record<string, string[]> = {
      client_packages: ['sold_location_id', 'sold_add_on_sgd'],
      purchases: ['corporate_package_id', 'corrected_sgd', 'sold_location_id'],
      stripe_payments: ['refund_reversals'],
    }
    for (const [table, columns] of Object.entries(added)) {
      archive.rows[table] = archive.rows[table]!.map(row => {
        for (const column of columns) assert.ok(column in row, `${table}.${column} is exported`)
        return Object.fromEntries(Object.entries(row).filter(([name]) => !columns.includes(name)))
      })
    }
    const older = await emptyTenant(`assoldold-${Date.now()}`)
    await transfer.importTenant(older, archive)
    assert.deepEqual(await read(older), {
      sold_at: null, own_location: null, add_on: null, corporate: null, own_package: null, reversals: 0,
    })
  })

  test('FIN-139 a payment’s Stripe Fee and its next try travel in the archive, and an archive from before they were kept restores without', options, async () => {
    const source = await studioWithData(`feesrc-${Date.now()}`)
    const nextTry = '2026-03-04T05:06:07.000Z'
    for (const [fee, tryAt] of [['3.90', null], [null, nextTry]]) {
      await harness.db.execute(sql`
        WITH sale AS (
          INSERT INTO purchases (tenant_id, kind, total_sgd, amount_paid_sgd, status, settled_at)
          VALUES (${source}, 'class_package', 100, 100, 'paid', now()) RETURNING id)
        INSERT INTO stripe_payments (tenant_id, payment_intent_id, purchase_id, amount_sgd, kind, status, fee_sgd, fee_next_try_at)
        SELECT ${source}, ${`pi_${randomUUID()}`}, id, 100, 'class_package', 'succeeded', ${fee}::numeric, ${tryAt}::timestamptz FROM sale`)
    }
    const read = async (tenantId: string) => {
      const rows = await harness.db.execute<{ fee_sgd: string | null; next_try: number | null }>(sql`
        SELECT fee_sgd, (extract(epoch FROM fee_next_try_at) * 1000)::float8 AS next_try
        FROM stripe_payments WHERE tenant_id = ${tenantId} ORDER BY fee_sgd NULLS LAST`)
      return [...rows]
    }

    // Through the file itself, as an operator moves it.
    const archive = await unpackArchive(await packArchive(await transfer.exportTenant(source)))
    const copy = await emptyTenant(`feecopy-${Date.now()}`)
    await transfer.importTenant(copy, archive)
    assert.deepEqual(await read(copy), [
      { fee_sgd: '3.90', next_try: null },
      { fee_sgd: null, next_try: Date.parse(nextTry) },
    ])

    archive.rows.stripe_payments = archive.rows.stripe_payments!.map(row => {
      assert.ok('fee_sgd' in row && 'fee_next_try_at' in row, 'both columns are exported')
      const { fee_sgd: _fee, fee_next_try_at: _next, ...older } = row
      return older
    })
    const older = await emptyTenant(`feeold-${Date.now()}`)
    await transfer.importTenant(older, archive)
    assert.deepEqual(await read(older), [
      { fee_sgd: null, next_try: null },
      { fee_sgd: null, next_try: null },
    ])
  })

  test('TEN-48 an archive taken while inbox_items, waiver and waiver_signatures existed restores without them, and the rest of the studio comes across', options, async () => {
    // Those three tables were dropped (#508). A backup taken the day before still
    // lists them in its manifest and carries their rows; it must restore as a
    // studio without them rather than be refused, and nothing is written for them.
    const source = await studioWithData(`droppedtablessrc-${Date.now()}`)
    const archive = await transfer.exportTenant(source)
    const memberId = archive.rows.clients![0]!.id
    const now = new Date().toISOString()
    archive.rows.inbox_items = [
      {
        id: randomUUID(),
        tenant_id: source,
        type: 'client_cancellation',
        payload: { clientId: memberId },
        read_at: null,
        read_by_staff_id: null,
        created_at: now,
      },
    ]
    archive.rows.waiver = [
      { id: randomUUID(), tenant_id: source, body_html: '<p>Old waiver</p>', updated_at: now, updated_by_staff_id: null },
    ]
    archive.rows.waiver_signatures = [
      { id: randomUUID(), tenant_id: source, client_id: memberId, signed_at: now },
    ]
    archive.manifest.tables.push('inbox_items', 'waiver', 'waiver_signatures')
    archive.manifest.counts.inbox_items = 1
    archive.manifest.counts.waiver = 1
    archive.manifest.counts.waiver_signatures = 1

    const old = await unpackArchive(await packArchive(archive))
    assert.equal(old.rows.waiver_signatures?.length, 1, 'the archive on disk does carry the dropped tables')

    const target = await emptyTenant(`droppedtablesdst-${Date.now()}`)
    const summary = await transfer.importTenant(target, old)

    assert.equal(summary.written.clients, archive.rows.clients!.length)
    assert.equal(summary.written.locations, archive.rows.locations!.length)
    for (const table of ['inbox_items', 'waiver', 'waiver_signatures']) {
      assert.ok(!(table in summary.written), `${table} is not written`)
    }
    const [dropped] = await harness.db.execute<{ gone: boolean }>(sql`
      SELECT to_regclass('public.inbox_items') IS NULL
         AND to_regclass('public.waiver') IS NULL
         AND to_regclass('public.waiver_signatures') IS NULL AS gone
    `)
    assert.equal(dropped?.gone, true, 'the three tables no longer exist')
  })

  test('an archive row with no auth_user_id is refused by name', options, async () => {
    const source = await studioWithData(`noauthsrc-${Date.now()}`)
    const archive = await transfer.exportTenant(source)
    archive.rows.clients![0]!.auth_user_id = null

    const target = await emptyTenant(`noauthdst-${Date.now()}`)
    await assert.rejects(() => transfer.importTenant(target, archive), refusedFor(/auth_user_id/))
  })

  test('a studio that already has rows refuses the import', options, async () => {
    const source = await transfer.exportTenant(harness.tenants.one.id)
    // Tenant one is not empty — it is the studio the archive came from. Merging is
    // a different feature with rules nobody has decided, so this must refuse
    // rather than guess which of two rows wins.
    await assert.rejects(
      () => transfer.importTenant(harness.tenants.one.id, source),
      refusedFor(/already has rows/),
      'importing over a live studio must be refused',
    )
  })

  test('TEN-108 an archive is refused 409 archive_timezone_mismatch, naming both zones, by a studio on another zone, and writes nothing; one on the archive’s own zone restores', options, async () => {
    const source = await studioWithData(`tzsrc-${Date.now()}`)
    const archive = await transfer.exportTenant(source)
    assert.equal(archive.manifest.tenant.timezone, 'Asia/Singapore')

    // A studio's zone is fixed at creation, so a restore cannot move it: the
    // archive's classes and leave days were written on the other clock.
    const sydney = await emptyTenant(`tzsydney-${Date.now()}`, 'Australia/Sydney')
    await assert.rejects(
      () => transfer.importTenant(sydney, archive),
      (err: { status?: number; code?: string; details?: { message?: string } }) =>
        err.status === 409 &&
        err.code === 'archive_timezone_mismatch' &&
        /Asia\/Singapore/.test(String(err.details?.message)) &&
        /Australia\/Sydney/.test(String(err.details?.message)),
    )
    const [after] = await harness.db.execute<{ n: number }>(
      sql`SELECT count(*)::int AS n FROM clients WHERE tenant_id = ${sydney}`,
    )
    assert.equal(after!.n, 0, 'nothing was written')

    const singapore = await emptyTenant(`tzsg-${Date.now()}`)
    await transfer.importTenant(singapore, archive)
    const [restored] = await harness.db.execute<{ n: number }>(
      sql`SELECT count(*)::int AS n FROM clients WHERE tenant_id = ${singapore}`,
    )
    assert.equal(restored!.n, 2, 'the studio on the archive’s own zone gets its members')
  })

  test('a studio copies into a second one beside it', options, async () => {
    // The ordinary operator flow: export studio A, create studio B, import into
    // B — with A still on the platform the whole time. It must not break on the
    // first platform-wide unique key it meets.
    const source = await studioWithData(`copysrc-${Date.now()}`)
    const archive = await transfer.exportTenant(source)

    const target = await emptyTenant(`copydst-${Date.now()}`)
    const summary = await transfer.importTenant(target, archive)

    assert.equal(summary.remapped, true, 'a copy beside the original must get fresh ids')

    for (const [table, count] of Object.entries(archive.manifest.counts)) {
      const [row] = await harness.db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM ${sql.identifier(table)} WHERE tenant_id = ${target}
    `)
      assert.equal(row?.n, count, `${table} copied ${row?.n} of ${count} rows`)
    }

    // Fresh ids, and the original untouched — the two studios share no row.
    const copied = await harness.db.execute<{ id: string }>(
      sql`SELECT id FROM clients WHERE tenant_id = ${target}`,
    )
    const originals = new Set(archive.rows.clients!.map(r => String(r.id)))
    assert.equal(copied.length, originals.size)
    for (const row of copied) {
      assert.ok(!originals.has(row.id), 'a copied row must not reuse the original row s id')
    }

    // The login a member signs in with never travels in an archive: each
    // copied member names the login their email has in the client pool at the
    // copy — logins are per studio — not the id the archive carried.
    const accounts = await harness.db.execute<{ email: string; auth_user_id: string; login_id: string | null }>(sql`
    SELECT c.email, c.auth_user_id, u.id AS login_id
    FROM clients c LEFT JOIN client_auth_users u ON u.email = lower(c.email) AND u.tenant_id = c.tenant_id
    WHERE c.tenant_id = ${target}
  `)
    assert.equal(accounts.length, originals.size)
    const archived = new Set(archive.rows.clients!.map(r => String(r.auth_user_id)))
    for (const row of accounts) {
      assert.equal(row.auth_user_id, row.login_id, `${row.email} names the login for their email`)
      assert.ok(!archived.has(row.auth_user_id), `${row.email} does not keep the archive's login id`)
    }

    // Rewritten consistently: the referral still points at the member who made
    // it, and at the *copy* of them rather than the original.
    const [referral] = await harness.db.execute<{ n: number }>(sql`
    SELECT count(*)::int AS n
    FROM clients child
    JOIN clients parent ON parent.id = child.referred_by_client_id
    WHERE child.tenant_id = ${target} AND parent.tenant_id = ${target}
  `)
    assert.equal(referral?.n, 1, 'a copied referral points at the copied member')

    // The original is still whole. A copy must take nothing from what it copied.
    const [before] = await harness.db.execute<{ n: number }>(
      sql`SELECT count(*)::int AS n FROM clients WHERE tenant_id = ${source}`,
    )
    assert.equal(before?.n, originals.size)
  })

  test('SUP-39 a studio\'s Entities travel in its archive: restored in place they keep their ids, copied beside it they are new rows with the same names, slugs, order and archived state', options, async () => {
    const source = await studioWithData(`entsrc-${Date.now()}`)
    await harness.db.execute(sql`
      INSERT INTO entities (tenant_id, name, slug, position, archived_at) VALUES
        (${source}, 'Yoga', 'yoga', 0, NULL),
        (${source}, 'Pilates', 'pilates', 1, NULL),
        (${source}, 'Barre', 'barre', 2, now())
    `)
    const archive = await transfer.exportTenant(source)
    assert.deepEqual(archive.rows.entities!.map(r => r.name).sort(), ['Barre', 'Pilates', 'Yoga'])
    assert.equal(archive.manifest.counts.entities, 3, 'the manifest counts them')
    for (const row of archive.rows.entities!) assert.equal(row.tenant_id, source)

    const lines = (tenantId: string) =>
      harness.db.execute<{ id: string; name: string; slug: string; position: number; archived: boolean }>(sql`
        SELECT id, name, slug, position, archived_at IS NOT NULL AS archived
        FROM entities WHERE tenant_id = ${tenantId} ORDER BY position
      `)
    const original = [...(await lines(source))]
    assert.deepEqual(original.map(r => [r.name, r.slug, r.position, r.archived]), [
      ['Yoga', 'yoga', 0, false],
      ['Pilates', 'pilates', 1, false],
      ['Barre', 'barre', 2, true],
    ])

    // Beside the source: new rows, the same lines.
    const copy = await emptyTenant(`entcopy-${Date.now()}`)
    await transfer.importTenant(copy, archive)
    const copied = [...(await lines(copy))]
    assert.deepEqual(
      copied.map(r => [r.name, r.slug, r.position, r.archived]),
      original.map(r => [r.name, r.slug, r.position, r.archived]),
    )
    const originalIds = new Set(original.map(r => r.id))
    for (const row of copied) assert.ok(!originalIds.has(row.id), 'a copied Entity is its own row')
    assert.deepEqual([...(await lines(source))], original, 'the source is untouched')

    // In place: emptied and put back, under the ids they had.
    await deleteTenantRows(source)
    assert.equal((await lines(source)).length, 0)
    await transfer.importTenant(source, archive)
    assert.deepEqual([...(await lines(source))], original)
  })

  test('SUP-40 an archive taken before Entities existed restores a studio with one Entity, "All classes", and one that carries its own is not given a second', options, async () => {
    const source = await studioWithData(`entoldsrc-${Date.now()}`)
    const archive = await transfer.exportTenant(source)
    // The archive as it was before the table: no `entities` in it at all.
    delete archive.rows.entities
    archive.manifest.tables = archive.manifest.tables.filter(t => t !== 'entities')
    delete archive.manifest.counts.entities

    const target = await emptyTenant(`entolddst-${Date.now()}`)
    const summary = await transfer.importTenant(target, archive)
    assert.equal(summary.written.entities, 1)
    const restored = await harness.db.execute<{ name: string; slug: string; position: number; archived: boolean }>(sql`
      SELECT name, slug, position, archived_at IS NOT NULL AS archived FROM entities WHERE tenant_id = ${target}
    `)
    assert.deepEqual([...restored], [{ name: 'All classes', slug: 'all-classes', position: 0, archived: false }])

    // An archive that has its own — renamed, say — keeps exactly those.
    const owned = await studioWithData(`entownsrc-${Date.now()}`)
    await harness.db.execute(sql`INSERT INTO entities (tenant_id, name, slug, position) VALUES (${owned}, 'Yoga', 'yoga', 0)`)
    const own = await transfer.exportTenant(owned)
    const ownTarget = await emptyTenant(`entowndst-${Date.now()}`)
    await transfer.importTenant(ownTarget, own)
    const names = await harness.db.execute<{ name: string }>(sql`SELECT name FROM entities WHERE tenant_id = ${ownTarget}`)
    assert.deepEqual([...names].map(r => r.name), ['Yoga'])
  })

  test('SUP-41 each Class Type travels with its Entity: restored in place under the same ids, copied beside the source onto the copy’s own Entity of the same name, a sub-type with its parent’s', options, async () => {
    const source = await studioWithData(`ctesrc-${Date.now()}`)
    const [yoga] = await harness.db.execute<{ id: string }>(sql`
      INSERT INTO entities (tenant_id, name, slug, position) VALUES (${source}, 'Yoga', 'yoga', 0) RETURNING id`)
    const [pilates] = await harness.db.execute<{ id: string }>(sql`
      INSERT INTO entities (tenant_id, name, slug, position) VALUES (${source}, 'Pilates', 'pilates', 1) RETURNING id`)
    const [mat] = await harness.db.execute<{ id: string }>(sql`
      INSERT INTO class_types (tenant_id, name, entity_id) VALUES (${source}, 'Mat', ${pilates!.id}) RETURNING id`)
    await harness.db.execute(sql`
      INSERT INTO class_types (tenant_id, name, entity_id, parent_id) VALUES (${source}, 'Mat Basics', ${pilates!.id}, ${mat!.id})`)
    await harness.db.execute(sql`INSERT INTO class_types (tenant_id, name, entity_id) VALUES (${source}, 'Hatha', ${yoga!.id})`)
    const archive = await transfer.exportTenant(source)

    const placed = (tenantId: string) =>
      harness.db.execute<{ id: string; name: string; entity_id: string; entity: string }>(sql`
        SELECT ct.id, ct.name, ct.entity_id, e.name AS entity
        FROM class_types ct JOIN entities e ON e.id = ct.entity_id AND e.tenant_id = ct.tenant_id
        WHERE ct.tenant_id = ${tenantId} ORDER BY ct.name`)
    const shape = (rows: Iterable<{ name: string; entity: string }>) => [...rows].map(r => [r.name, r.entity])
    const original = [...(await placed(source))]
    assert.deepEqual(shape(original), [['Hatha', 'Yoga'], ['Mat', 'Pilates'], ['Mat Basics', 'Pilates']])

    // Beside the source: new rows, each in the copy's Entity of the same name.
    const copy = await emptyTenant(`ctecopy-${Date.now()}`)
    await transfer.importTenant(copy, archive)
    const copied = [...(await placed(copy))]
    assert.deepEqual(shape(copied), shape(original))
    const originalEntityIds = new Set(original.map(r => r.entity_id))
    for (const row of copied) assert.ok(!originalEntityIds.has(row.entity_id), 'the copy points at its own Entity')

    // In place: emptied and put back, under the ids they had.
    await deleteTenantRows(source)
    await transfer.importTenant(source, archive)
    assert.deepEqual([...(await placed(source))], original)
  })

  test('CPS-15 a studio copied beside its source gets a ClassPass address of its own, with no Gmail code', options, async () => {
    const source = await studioWithData(`cpsrc-${Date.now()}`)
    await harness.db.execute(sql`
    INSERT INTO classpass_settings (tenant_id, address_token, enabled, gmail_confirmation_code, gmail_confirmation_link, gmail_confirmation_at)
    VALUES (${source}, ${randomUUID().replace(/-/g, '')}, true, '493017286', 'https://mail-settings.google.com/mail/vf-%5Bx%5D-y', now())
  `)
    const archive = await transfer.exportTenant(source)
    assert.equal(archive.rows.classpass_settings?.length, 1, 'the settings travel with the studio')

    const target = await emptyTenant(`cpdst-${Date.now()}`)
    await transfer.importTenant(target, archive)

    const rows = await harness.db.execute<{
      tenant_id: string
      address_token: string
      enabled: boolean
      gmail_confirmation_code: string | null
      gmail_confirmation_link: string | null
    }>(
      sql`SELECT tenant_id, address_token, enabled, gmail_confirmation_code, gmail_confirmation_link FROM classpass_settings WHERE tenant_id IN (${source}, ${target})`,
    )
    const copy = rows.find(r => r.tenant_id === target)
    const original = rows.find(r => r.tenant_id === source)
    assert.ok(copy && original)
    assert.notEqual(copy.address_token, original.address_token, 'the copy never shares an address with its source')
    assert.equal(copy.enabled, true)
    assert.equal(copy.gmail_confirmation_code, null)
    assert.equal(copy.gmail_confirmation_link, null)
    assert.equal(original.gmail_confirmation_code, '493017286', 'the source is untouched')
  })

  test("CPS-27 a studio's ClassPass location mappings travel with it, each still naming its own copy of the Location", options, async () => {
    const source = await studioWithData(`cplsrc-${Date.now()}`)
    await harness.db.execute(sql`
    INSERT INTO classpass_location_mappings (tenant_id, location_name, location_id)
    SELECT tenant_id, 'northwind - harbour', id FROM locations WHERE tenant_id = ${source}
  `)
    const archive = await transfer.exportTenant(source)
    const target = await emptyTenant(`cpldst-${Date.now()}`)
    await transfer.importTenant(target, archive)

    const rows = await harness.db.execute<{ tenant_id: string; location_name: string; location_tenant: string }>(sql`
    SELECT m.tenant_id, m.location_name, l.tenant_id AS location_tenant
    FROM classpass_location_mappings m JOIN locations l ON l.id = m.location_id
    WHERE m.tenant_id IN (${source}, ${target})
  `)
    const copy = rows.find(r => r.tenant_id === target)
    assert.ok(copy, 'the mapping is restored')
    assert.equal(copy.location_name, 'northwind - harbour')
    assert.equal(copy.location_tenant, target, "the copy's mapping names the copy's Location, not the source's")
    assert.equal(rows.filter(r => r.tenant_id === source).length, 1, 'the source keeps its own')
  })

  test('one archive restores into two studios, even with the source gone', options, async () => {
    // The case that broke the cleverer rule this replaced. Asking "are the
    // archive's rows still in the database" answers no for the *second* import as
    // much as the first when the source studio was never on this database — so
    // both took the keep-the-ids branch and the second collided row by row.
    const source = await studioWithData(`twice-src-${Date.now()}`)
    const archive = await transfer.exportTenant(source)
    await deleteTenantRows(source)

    const first = await emptyTenant(`twice-a-${Date.now()}`)
    const second = await emptyTenant(`twice-b-${Date.now()}`)

    const one = await transfer.importTenant(first, archive)
    const two = await transfer.importTenant(second, archive)

    assert.equal(one.remapped, true, 'neither target is the studio it came from')
    assert.equal(two.remapped, true)
    assert.equal(one.total, two.total, 'both studios got the whole archive')

    // Two studios, the same archive, no row shared between them.
    const a = await harness.db.execute<{ id: string }>(
      sql`SELECT id FROM clients WHERE tenant_id = ${first}`,
    )
    const b = await harness.db.execute<{ id: string }>(
      sql`SELECT id FROM clients WHERE tenant_id = ${second}`,
    )
    assert.ok(a.length > 0)
    assert.equal(a.length, b.length)
    const ids = new Set(a.map(r => r.id))
    for (const row of b) assert.ok(!ids.has(row.id), 'the two copies must not share a row id')
  })

  test('INV-14 a studio restored from its archive keeps its Receipts and their numbers, and its next Receipt takes the next number', options, async () => {
    // Receipt numbers run on per studio with no gaps. The counter is a
    // studio row like any other: emptied with the studio, and only the archive
    // can bring it back. Without it the next sale would be numbered 1 again.
    const receipts = receiptFixtures(harness)
    const buyerAt = async (tenantId: string) => {
      const [row] = await harness.db.execute<{ id: string }>(
        sql`SELECT id FROM clients WHERE tenant_id = ${tenantId} AND email = 'member@restored.test'`,
      )
      return row!.id
    }
    const receiptsAt = async (tenantId: string) => [
      ...(await harness.db.execute<{ id: string; number: number; display_number: string; total_sgd: string }>(
        sql`SELECT id, number, display_number, total_sgd FROM receipts WHERE tenant_id = ${tenantId} ORDER BY number`,
      )),
    ]

    const source = await studioWithData(`receipts-${Date.now()}`)
    const buyer = await buyerAt(source)
    const issued = [await receipts.issueFor(source, buyer), await receipts.issueFor(source, buyer)]
    assert.deepEqual(issued.map(r => r.displayNumber), ['R-000001', 'R-000002'], 'the studio’s first two Receipts')

    const archive = await transfer.exportTenant(source)
    await deleteTenantRows(source)
    assert.deepEqual(await receiptsAt(source), [], 'emptying the studio took its Receipts')
    await transfer.importTenant(source, archive)

    assert.deepEqual(
      await receiptsAt(source),
      issued.map(r => ({ id: r.id, number: r.number, display_number: r.displayNumber, total_sgd: '135.00' })),
      'the Receipts came back as they were, ids and numbers included',
    )
    const next = await receipts.issueFor(source, buyer)
    assert.equal(next.displayNumber, 'R-000003', 'numbering carries on where the studio left it')

    // Copied into another studio, the rows get fresh ids; the Receipts keep
    // their numbers, and that studio's numbering carries on from the archive too.
    const copy = await emptyTenant(`receipts-copy-${Date.now()}`)
    const summary = await transfer.importTenant(copy, archive)
    assert.equal(summary.remapped, true)
    assert.deepEqual((await receiptsAt(copy)).map(r => r.display_number), ['R-000001', 'R-000002'])
    const nextInCopy = await receipts.issueFor(copy, await buyerAt(copy))
    assert.equal(nextInCopy.displayNumber, 'R-000003')
  })

  test('INV-45 a studio restored from its archive keeps its receipt details; an archive made before it had any leaves the studio’s own', options, async () => {
    // The receipt details are what the studio's next Receipt carries: a
    // restore that dropped them would number it R- and print none of them.
    const detailsAt = async (tenantId: string) => {
      const [row] = await harness.db.execute<Record<string, string | null>>(sql`
      SELECT receipt_prefix, business_name, receipt_registration_number, receipt_address, receipt_footer
      FROM tenant_settings WHERE tenant_id = ${tenantId}
    `)
      return row
    }
    const details = {
      receipt_prefix: 'RS',
      business_name: 'Restored Studio Pte. Ltd.',
      receipt_registration_number: 'REG-0001',
      receipt_address: '3 Example Lane, Singapore 000003',
      receipt_footer: 'Restored with care.',
    }
    const source = await studioWithData(`receiptdetails-${Date.now()}`)
    await harness.db.execute(sql`
    UPDATE tenant_settings SET receipt_prefix = ${details.receipt_prefix}, business_name = ${details.business_name},
      receipt_registration_number = ${details.receipt_registration_number}, receipt_address = ${details.receipt_address},
      receipt_footer = ${details.receipt_footer}
    WHERE tenant_id = ${source}
  `)
    const archive = await transfer.exportTenant(source)

    const target = await emptyTenant(`receiptdetails-dst-${Date.now()}`)
    await transfer.importTenant(target, archive)
    assert.deepEqual({ ...(await detailsAt(target)) }, details, 'the restored studio has the details its archive carried')

    // An archive exported before the details existed has no such columns. The
    // details the super portal gave the studio it is restored into stand.
    const older = structuredClone(archive)
    for (const column of Object.keys(details)) delete older.rows.tenant_settings![0]![column]
    const given = await emptyTenant(`receiptdetails-old-${Date.now()}`)
    await harness.db.execute(sql`
    INSERT INTO tenant_settings (tenant_id, display_name, receipt_prefix, business_name)
    VALUES (${given}, 'Given', 'GV', 'Given Studio Pte. Ltd.')
  `)
    await transfer.importTenant(given, older)
    assert.deepEqual(
      { ...(await detailsAt(given)) },
      {
        receipt_prefix: 'GV',
        business_name: 'Given Studio Pte. Ltd.',
        receipt_registration_number: null,
        receipt_address: null,
        receipt_footer: null,
      },
    )
  })

  test('NTF-26 a studio restored from an archive sends its next email under the Display name the archive carried, though it had just sent one under the name it had before', options, async () => {
    const { withTenant } = await import('../db')
    const { tenantMailIdentity } = await import('../services/tenants/mail-identity')
    const fromName = (tenantId: string) => withTenant(tenantId, async () => (await tenantMailIdentity(tenantId)).fromName)

    const source = await studioWithData(`mailname-${Date.now()}`)
    await harness.db.execute(
      sql`UPDATE tenant_settings SET display_name = 'Archived Studio', business_name = 'Archived Studio Pte. Ltd.' WHERE tenant_id = ${source}`,
    )
    const archive = await transfer.exportTenant(source)

    const target = await emptyTenant(`mailname-dst-${Date.now()}`)
    await harness.db.execute(sql`
    INSERT INTO tenant_settings (tenant_id, display_name, business_name) VALUES (${target}, 'Waiting', 'Waiting Studio')
  `)
    assert.equal(await fromName(target), 'Waiting', 'an email sent while it waited goes out under the name it was given')
    await transfer.importTenant(target, archive)
    assert.equal(await fromName(target), 'Archived Studio', 'the next one, under the restored Display name')
  })

  test('a studio restored from an archive gets its branding too', options, async () => {
    // The settings write is in the same transaction as the rows. Left outside it,
    // a failure there would leave a studio holding all of its data and none of its
    // identity — and the emptiness check would then refuse the retry.
    const source = await studioWithData(`branded-${Date.now()}`)
    const archive = await transfer.exportTenant(source)

    const target = await emptyTenant(`branded-dst-${Date.now()}`)
    const summary = await transfer.importTenant(target, archive)
    assert.equal(summary.written.tenant_settings, 1)

    const [settings] = await harness.db.execute<{ waiver_text: string }>(
      sql`SELECT waiver_text FROM tenant_settings WHERE tenant_id = ${target}`,
    )
    assert.equal(settings?.waiver_text, 'The studio’s own words.')
  })

  test('TEN-149 a studio copied beside its source never points at the source’s logo file where it cannot be copied, and keeps it restored in place', options, async () => {
    const source = await studioWithData(`logosrc-${Date.now()}`)
    const uploaded = `https://cdn.example.test/t/${source}/branding/logo-1.png`
    await harness.db.execute(sql`UPDATE tenant_settings SET logo_url = ${uploaded} WHERE tenant_id = ${source}`)
    const archive = await transfer.exportTenant(source)
    const logoOf = async (id: string) => {
      const [row] = await harness.db.execute<{ logo_url: string | null }>(
        sql`SELECT logo_url FROM tenant_settings WHERE tenant_id = ${id}`,
      )
      return row?.logo_url
    }

    // The file is the source's, and goes when it is deleted: the copy would be left pointing at nothing.
    const copy = await emptyTenant(`logodst-${Date.now()}`)
    await transfer.importTenant(copy, archive)
    assert.equal(await logoOf(copy), null)

    await deleteTenantRows(source)
    await transfer.importTenant(source, archive)
    assert.equal(await logoOf(source), uploaded)
  })

  test('the archive survives a round trip through a zip', options, async () => {
    const source = await transfer.exportTenant(harness.tenants.one.id)
    const bytes = await packArchive(source)
    const read = await unpackArchive(bytes)

    assert.deepEqual(read.manifest, source.manifest)
    assert.deepEqual(
      Object.keys(read.rows).sort(),
      Object.keys(source.rows).sort(),
      'every table in the manifest is in the zip',
    )
    assert.deepEqual(
      read.rows.locations?.map(r => r.name),
      source.rows.locations?.map(r => r.name),
    )
  })

  test('SUP-52 a studio too big for one batch restores every row, link, list and default as it was', options, async () => {
    const source = await studioWithData(`batches-${Date.now()}`)
    // 1,200 members, each referred by the one 600 before or after: every link
    // crosses a batch.
    await harness.db.execute(sql`
      INSERT INTO clients (tenant_id, auth_user_id, email, name, phone)
      SELECT ${source}, gen_random_uuid()::text, 'many-' || n || '@restored.test', 'Member "' || n || '", {a,b} \\ é', '+658' || (1000000 + n)
      FROM generate_series(1, 1200) n
    `)
    await harness.db.execute(sql`
      UPDATE clients c SET referred_by_client_id = r.id
      FROM generate_series(1, 1200) n
      JOIN clients r ON r.tenant_id = ${source} AND r.email = 'many-' || (((n + 599) % 1200) + 1) || '@restored.test'
      WHERE c.tenant_id = ${source} AND c.email = 'many-' || n || '@restored.test'
    `)
    await harness.db.execute(sql`
      UPDATE staff_users SET languages = ARRAY['English', 'a,b', 'say "hi"'] WHERE tenant_id = ${source}
    `)
    await harness.db.execute(sql`
      INSERT INTO audit_log (tenant_id, actor_type, action, target_table, target_id, payload)
      VALUES (${source}, 'system', 'test.payload', 'tenants', ${source}, ${JSON.stringify({ n: 1.5, list: [1, null, 'x'], deep: { a: {} } })}::jsonb)
    `)

    const facts = async (tenantId: string) => ({
      members: await harness.db.execute(sql`
        SELECT c.email, c.name, c.phone, c.created_at, r.email AS referred_by
        FROM clients c LEFT JOIN clients r ON r.id = c.referred_by_client_id AND r.tenant_id = c.tenant_id
        WHERE c.tenant_id = ${tenantId} ORDER BY c.email
      `),
      staff: await harness.db.execute(sql`SELECT email, languages FROM staff_users WHERE tenant_id = ${tenantId}`),
      payload: await harness.db.execute(sql`
        SELECT payload FROM audit_log WHERE tenant_id = ${tenantId} AND action = 'test.payload'
      `),
    })
    const archive = await transfer.exportTenant(source)
    // One row in the middle from an older schema: a column it does not have
    // takes the table's default, not NULL.
    const older = archive.rows.clients![700]!
    delete older.created_at
    // Half an emoji, which only an archive written outside the platform can hold,
    // beside the same letters typed out and a whole one.
    const cut = archive.rows.clients!.find(r => r.email === 'member@restored.test')!
    cut.name = 'Cut \ud83d here, \\ud83d typed, 😀 whole'
    await harness.db.execute(sql`
      UPDATE clients SET name = ${'Cut \ufffd here, \\ud83d typed, 😀 whole'}
      WHERE tenant_id = ${source} AND email = 'member@restored.test'
    `)

    const target = await emptyTenant(`batches-copy-${Date.now()}`)
    const steps: number[] = []
    let total = 0
    await transfer.importTenant(target, archive, p => {
      steps.push(p.processed)
      total = p.total
    })
    assert.equal(steps.at(-1), total, 'every step counted is taken')
    assert.deepEqual(steps, [...steps].sort((a, b) => a - b), 'and progress only goes up')

    const [before, after] = [await facts(source), await facts(target)]
    assert.equal(after.members.length, 1202)
    const isOlder = (m: { email?: unknown }) => m.email === older.email
    assert.ok(after.members.find(isOlder)!.created_at, 'the missing column took its default')
    const withoutOlder = (f: typeof before) => ({
      ...f,
      members: f.members.map(m => (isOlder(m) ? { ...m, created_at: null } : m)),
    })
    assert.deepEqual(withoutOlder(after), withoutOlder(before))

    // Each member has a login of their own at the new studio.
    const [logins] = await harness.db.execute<{ n: number }>(sql`
      SELECT count(DISTINCT u.id)::int AS n FROM clients c
      JOIN client_auth_users u ON u.id = c.auth_user_id AND u.tenant_id = c.tenant_id AND u.email = c.email
      WHERE c.tenant_id = ${target}
    `)
    assert.equal(logins!.n, 1202)
  })

  test('a zip missing rows is refused, not half-restored', options, async () => {
    const source = await transfer.exportTenant(harness.tenants.one.id)
    // A truncated archive still opens as a zip. The manifest's count is the only
    // thing that knows it is short.
    const truncated = { ...source, rows: { ...source.rows, locations: [] } }
    const bytes = await packArchive(truncated)

    await assert.rejects(() => unpackArchive(bytes), ArchiveError)
  })

  test('something that is not a studio export is refused by name', options, async () => {
    await assert.rejects(
      () => unpackArchive(Buffer.from('this is not a zip')),
      (err: Error) => err instanceof ArchiveError && /not a zip/.test(err.message),
    )
  })
})
