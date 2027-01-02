import assert from 'node:assert/strict'
import { after, before, describe, mock, test } from 'node:test'
import { and, eq, sql } from 'drizzle-orm'
import { PostgresJsSession } from 'drizzle-orm/postgres-js'
import { integrationTestsEnabled, SKIP_REASON, startTestApp, type TestApp } from './harness'
import { inFlightTogether } from './in-flight'

const run = Date.now().toString(36)
const DOMAIN = `${run}.status.test`
// Not ending in "Flow" / "Bundle": isolation.test.ts purges by those suffixes.
const CLASS_TYPE_NAME = `Status class type ${run}`
const PACKAGE_NAME = `Status pass ${run}`
const WORKSHOP_NAME = `Status workshop ${run}`
const PHONE = '+6580001234'
const MINUTE = 60 * 1000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

/**
 * A booking's Status, changed from the attendance table and read back from it:
 * each change, its refusals and what it does with the credit; who each change is
 * recorded as; and the table itself, the same on the Attendance page and the
 * class page.
 *
 * Every change goes through the route the portal calls, and every read through
 * the page's own.
 */
describe('a booking’s Status over HTTP', { skip: integrationTestsEnabled ? false : SKIP_REASON }, () => {
  let harness!: TestApp
  let schema!: typeof import('../db/schema')

  type Role = 'admin' | 'instructor'
  type Staff = { id: string; name: string; headers: Record<string, string> }
  type Member = { clientId: string; name: string; email: string; headers: Record<string, string> }
  type Studio = {
    id: string
    slug: string
    locationId: string
    roomId: string
    classTypeId: string
    classPackageId: string
    admin: Staff
    instructor: Staff
    other: Staff
  }
  type Row = {
    booking_id: string
    client_id: string
    name: string
    visits: number
    contact?: { phone: string | null; email: string | null }
    status: string
    options: {
      to: string
      credit: string
      credits: number
      no_credit: string | null
      starts_package: boolean
      frees_place: boolean
      takes_place: boolean
      full: boolean
      other_booking: { booking_id: string; code: string; status: string } | null
      member_blocked: boolean
      package_ended: boolean
      early: boolean
      confirm: boolean
    }[]
    /** What a portal from before `options` reads. */
    choices: { to: string; credit: string; credits: number; frees_place: boolean; package_ended: boolean; confirm: boolean }[]
    blocked: never[]
    change: { from: string | null; to: string; method: string | null; by: string | null; staff_name: string | null; at: string | null } | null
    attended_at: string | null
    cancellation: { outcome: string; who_line: string; outcome_line: string } | null
  }
  type Table = { totals: Record<string, number>; rows: Row[]; cancelled: Row[] }

  let one!: Studio
  let two!: Studio

  const json = { 'Content-Type': 'application/json' }
  const shifted = (from: Date, ms: number) => new Date(from.getTime() + ms)
  /** Noon tomorrow-and-a-week, on the minute: a day no other test's class is on. */
  const aWeekOut = () => new Date(Math.floor((Date.now() + 7 * DAY) / MINUTE) * MINUTE)

  async function expectStatus(res: Response, status: number, error?: string): Promise<Record<string, any>> {
    const text = await res.text()
    assert.equal(res.status, status, text)
    const body = text ? (JSON.parse(text) as Record<string, any>) : {}
    if (error !== undefined) assert.equal(body.error, error, text)
    return body
  }

  /* ── fixtures ───────────────────────────────────────────────────────── */

  let seq = 0

  async function staffAt(tenant: { id: string; slug: string }, name: string, role: Role): Promise<Staff> {
    const email = `${name.toLowerCase().replace(/\s/g, '-')}-${tenant.slug}@${DOMAIN}`
    const headers = await harness.signInAs('staff', email, tenant)
    const [user] = await harness.db
      .select({ id: schema.staffAuthUsers.id })
      .from(schema.staffAuthUsers)
      .where(and(eq(schema.staffAuthUsers.tenantId, tenant.id), eq(schema.staffAuthUsers.email, email)))
    const [row] = await harness.db
      .insert(schema.staffUsers)
      .values({ tenantId: tenant.id, email, name, role, status: 'active', authUserId: user!.id })
      .returning({ id: schema.staffUsers.id })
    if (role === 'instructor') {
      await harness.db.insert(schema.instructors).values({ tenantId: tenant.id, staffUserId: row!.id })
    }
    return { id: row!.id, name, headers }
  }

  async function studio(tenant: { id: string; slug: string }): Promise<Studio> {
    const [room] = await harness.db.select().from(schema.rooms).where(eq(schema.rooms.tenantId, tenant.id)).limit(1)
    assert.ok(room, `expected a seeded room for ${tenant.slug}`)
    const [classType] = await harness.db
      .insert(schema.classTypes)
      .values({ tenantId: tenant.id, name: CLASS_TYPE_NAME })
      .returning({ id: schema.classTypes.id })
    const [classPackage] = await harness.db
      .insert(schema.classPackages)
      .values({ tenantId: tenant.id, name: PACKAGE_NAME, kind: 'credit_bundle', credits: 10, validityDays: 90, priceSgd: '200.00', status: 'active' })
      .returning({ id: schema.classPackages.id })
    return {
      ...tenant,
      locationId: room.locationId,
      roomId: room.id,
      classTypeId: classType!.id,
      classPackageId: classPackage!.id,
      admin: await staffAt(tenant, 'Mei Front', 'admin'),
      instructor: await staffAt(tenant, 'Arun Lead', 'instructor'),
      other: await staffAt(tenant, 'Odd Other', 'instructor'),
    }
  }

  async function addClass(at: Studio, startsAt: Date, over: { capacityOnline?: number; capacityWaitlist?: number; creditCost?: number } = {}): Promise<string> {
    const [row] = await harness.db
      .insert(schema.classes)
      .values({
        tenantId: at.id,
        classTypeId: at.classTypeId,
        mainInstructorId: at.instructor.id,
        locationId: at.locationId,
        roomId: at.roomId,
        startsAt,
        endsAt: shifted(startsAt, HOUR),
        capacityOnline: 20,
        creditCost: 1,
        createdByStaffId: at.admin.id,
        ...over,
      })
      .returning({ id: schema.classes.id })
    return row!.id
  }

  async function member(at: Studio, name = `Member ${++seq}`): Promise<Member> {
    const email = `m${++seq}-${at.slug}@${DOMAIN}`
    const headers = await harness.signInAs('client', email, at)
    const [user] = await harness.db
      .select({ id: schema.clientAuthUsers.id })
      .from(schema.clientAuthUsers)
      .where(and(eq(schema.clientAuthUsers.tenantId, at.id), eq(schema.clientAuthUsers.email, email)))
    const [row] = await harness.db
      .insert(schema.clients)
      .values({ tenantId: at.id, email, name, phone: PHONE, authUserId: user!.id })
      .returning({ id: schema.clients.id })
    return { clientId: row!.id, name, email, headers }
  }

  type Held = Partial<typeof import('../db/schema').clientPackages.$inferInsert>
  async function give(at: Studio, who: Member, over: Held = {}): Promise<string> {
    const unlimited = over.kind === 'unlimited'
    const [row] = await harness.db
      .insert(schema.clientPackages)
      .values({
        tenantId: at.id,
        clientId: who.clientId,
        kind: 'credit_bundle',
        sourceClassPackageId: unlimited ? null : at.classPackageId,
        locationId: unlimited ? at.locationId : null,
        durationMonths: unlimited ? 6 : null,
        validityDays: unlimited ? null : 90,
        creditsOrSessionsRemaining: unlimited ? null : 5,
        expiresAt: new Date(Date.now() + 90 * DAY),
        active: true,
        amountPaidSgd: '100.00',
        listPriceSgd: '100.00',
        ...over,
      })
      .returning({ id: schema.clientPackages.id })
    return row!.id
  }

  /** A booking written straight in, for one no route here makes. */
  async function seat(
    at: Studio,
    who: Member,
    on: { classId: string } | { ptSessionId: string },
    over: Partial<typeof import('../db/schema').bookings.$inferInsert> = {},
  ): Promise<string> {
    const n = ++seq
    const [row] = await harness.db
      .insert(schema.bookings)
      .values({
        tenantId: at.id,
        clientId: who.clientId,
        kind: 'classId' in on ? 'class' : 'pt',
        ...on,
        creditsOrSessionsUsed: 0,
        qrToken: `status-${run}-${n}`,
        code: `RT-${run.slice(-3)}${n}`.toUpperCase(),
        ...over,
      })
      .returning({ id: schema.bookings.id })
    return row!.id
  }

  async function addPtSession(at: Studio, startsAt: Date): Promise<string> {
    const [row] = await harness.db
      .insert(schema.ptSessions)
      .values({
        tenantId: at.id,
        instructorId: at.instructor.id,
        locationId: at.locationId,
        roomId: at.roomId,
        startsAt,
        endsAt: shifted(startsAt, HOUR),
        sessionType: '1on1',
        capacityOnline: 1,
        scheduledAt: new Date(),
        scheduledByStaffId: at.admin.id,
      })
      .returning({ id: schema.ptSessions.id })
    return row!.id
  }

  /* ── requests ───────────────────────────────────────────────────────── */

  async function book(who: Member, classId: string): Promise<{ bookingId: string; qrToken: string; code: string }> {
    const res = await harness.app.request('/api/v1/me/bookings/class', {
      method: 'POST',
      headers: { ...who.headers, ...json },
      body: JSON.stringify({ class_id: classId }),
    })
    const body = await expectStatus(res, 201)
    return { bookingId: body.booking_id, qrToken: body.qr_token, code: body.code }
  }

  /** A member with a bundle of five, booked onto a class. */
  async function booked(at: Studio, classId: string, name?: string) {
    const who = await member(at, name)
    const packageId = await give(at, who)
    return { who, packageId, ...(await book(who, classId)) }
  }

  const post = (role: Role, as: Staff, path: string, body: unknown) =>
    harness.app.request(`/api/v1/portal/${role}${path}`, {
      method: 'POST',
      headers: { ...as.headers, ...json },
      body: JSON.stringify(body),
    })

  type Told = { credit?: string; overbook?: boolean; allow_clash?: boolean }
  const change = (as: Staff, bookingId: string, from: string, to: string, role: Role = 'admin', told: Told = {}) =>
    post(role, as, `/bookings/${bookingId}/status`, { from, to, ...told })

  /** Changes it, and hands back the session's table the answer carries. */
  const changed = async (as: Staff, bookingId: string, from: string, to: string, role: Role = 'admin', told: Told = {}) => {
    const body = await expectStatus(await change(as, bookingId, from, to, role, told), 200)
    assert.equal(body.status, to)
    return body.attendance as Table
  }

  const get = async (role: Role, as: Staff, path: string) =>
    expectStatus(await harness.app.request(`/api/v1/portal/${role}${path}`, { headers: as.headers }), 200)

  const classPage = async (at: Studio, classId: string, role: Role = 'admin', as: Staff = at[role]) =>
    (await get(role, as, role === 'admin' ? `/schedule/classes/${classId}` : `/sessions/class/${classId}/roster`))
      .attendance as Table

  const desk = async (at: Studio, sessionId: string, role: Role = 'admin', as: Staff = at[role]) => {
    const session = (await get(role, as, '/check-in')).sessions.find((s: any) => s.id === sessionId)
    assert.ok(session, 'the Attendance page lists the session')
    return session.attendance as Table
  }

  const history = async (bookingId: string, as: Staff = one.admin, role: Role = 'admin') =>
    (await get(role, as, `/bookings/${bookingId}/history`)) as {
      code: string
      seat: string | null
      promoted_from_waitlist: boolean
      changes: { from: string | null; to: string; method: string | null; by: string | null; staff_name: string | null; at: string | null }[]
    }

  /** The history in one line each, newest first: "attended > no_show · manual · Mei Front". */
  const lines = async (bookingId: string) =>
    (await history(bookingId)).changes.map(
      c => `${c.from ? `${c.from} > ` : ''}${c.to} · ${c.method ?? '-'} · ${c.staff_name ?? c.by ?? '-'}`,
    )

  const rowOf = (t: Table, bookingId: string): Row => {
    const row = [...t.rows, ...t.cancelled].find(r => r.booking_id === bookingId)
    assert.ok(row, `the table has booking ${bookingId}`)
    return row
  }
  const offered = (r: Row) => r.options.map(c => c.to)
  const optionOf = (r: Row, to: string) => {
    const option = r.options.find(c => c.to === to)
    assert.ok(option, `${to} is offered`)
    return option
  }

  /* ── state ──────────────────────────────────────────────────────────── */

  async function bookingRow(bookingId: string) {
    const [row] = await harness.db.select().from(schema.bookings).where(eq(schema.bookings.id, bookingId))
    assert.ok(row)
    return row
  }
  async function balanceOf(packageId: string) {
    const [row] = await harness.db.select().from(schema.clientPackages).where(eq(schema.clientPackages.id, packageId))
    return row!.creditsOrSessionsRemaining
  }
  const movementsOf = async (bookingId: string) =>
    (
      await harness.db
        .select()
        .from(schema.creditMovements)
        .where(eq(schema.creditMovements.bookingId, bookingId))
        .orderBy(schema.creditMovements.createdAt)
    ).map(m => `${m.cause} ${m.delta}`)
  const checkInsOf = (bookingId: string) =>
    harness.db.select().from(schema.checkIns).where(eq(schema.checkIns.bookingId, bookingId))
  const cancellationOf = async (bookingId: string) => {
    const rows = await harness.db.select().from(schema.cancellations).where(eq(schema.cancellations.bookingId, bookingId))
    assert.ok(rows.length <= 1, 'a booking is cancelled once')
    return rows[0]
  }
  const lateCancelCount = async (who: Member) =>
    (await get('admin', one.admin, `/clients/${who.clientId}`)).attendance.late_cancels as number

  before(async () => {
    harness = await startTestApp()
    schema = await import('../db/schema')
    one = await studio(harness.tenants.one)
    two = await studio(harness.tenants.two)
  })

  after(async () => {
    if (!harness) return
    harness.clock.reset()
    const ours = `%@${DOMAIN}`
    const clients = sql`SELECT id FROM clients WHERE email LIKE ${ours}`
    const staff = sql`SELECT id FROM staff_users WHERE email LIKE ${ours}`
    await harness.db.execute(sql`DELETE FROM audit_log WHERE actor_staff_id IN (${staff})`)
    await harness.db.execute(sql`DELETE FROM check_ins WHERE booking_id IN (SELECT id FROM bookings WHERE client_id IN (${clients}))`)
    await harness.db.execute(sql`DELETE FROM cancellations WHERE client_id IN (${clients})`)
    await harness.db.execute(sql`DELETE FROM waitlist_entries WHERE client_id IN (${clients})`)
    await harness.db.execute(sql`DELETE FROM manual_adjustments WHERE client_id IN (${clients})`)
    await harness.db.execute(sql`DELETE FROM bookings WHERE client_id IN (${clients})`)
    await harness.db.execute(sql`DELETE FROM client_packages WHERE client_id IN (${clients})`)
    await harness.db.execute(sql`DELETE FROM purchases WHERE client_id IN (${clients})`)
    await harness.db.execute(sql`DELETE FROM clients WHERE email LIKE ${ours}`)
    await harness.db.execute(sql`DELETE FROM class_packages WHERE name = ${PACKAGE_NAME}`)
    await harness.db.execute(sql`DELETE FROM staff_updates WHERE recipient_staff_id IN (${staff})`)
    await harness.db.execute(sql`DELETE FROM classes WHERE created_by_staff_id IN (${staff})`)
    await harness.db.execute(sql`DELETE FROM pt_sessions WHERE scheduled_by_staff_id IN (${staff})`)
    const workshops = sql`SELECT id FROM workshops WHERE name = ${WORKSHOP_NAME}`
    await harness.db.execute(sql`DELETE FROM workshop_tiers WHERE workshop_id IN (${workshops})`)
    await harness.db.execute(sql`DELETE FROM workshops WHERE name = ${WORKSHOP_NAME}`)
    await harness.db.execute(sql`DELETE FROM class_types WHERE name = ${CLASS_TYPE_NAME}`)
    await harness.db.execute(sql`DELETE FROM instructors WHERE staff_user_id IN (${staff})`)
    await harness.db.execute(sql`DELETE FROM staff_users WHERE email LIKE ${ours}`)
    await harness.db.execute(sql`DELETE FROM classpass_inbound_emails WHERE from_address LIKE ${ours}`)
    await harness.db.execute(sql`DELETE FROM email_log WHERE recipient_email LIKE ${ours}`)
    await harness.db.execute(sql`DELETE FROM client_auth_users WHERE email LIKE ${ours}`)
    await harness.db.execute(sql`DELETE FROM staff_auth_users WHERE email LIKE ${ours}`)
    await harness.close()
  })

  /* ── Booked, Attended, No-show ──────────────────────────────────────── */

  for (const role of ['admin', 'instructor'] as const) {
    test(`CHK-80 an ${role} changes Booked to Attended to No-show and back, each in one step, the credit never moving, and the history says so`, async () => {
      const t0 = aWeekOut()
      harness.clock.set(t0)
      const classId = await addClass(one, shifted(t0, 2 * DAY))
      const { bookingId, packageId } = await booked(one, classId)
      assert.equal(await balanceOf(packageId), 4)
      harness.clock.set(shifted(t0, 2 * DAY + 5 * MINUTE))
      const staff = one[role]

      const attended = rowOf(await changed(staff, bookingId, 'booked', 'attended', role), bookingId)
      assert.equal(attended.status, 'attended')
      assert.deepEqual([attended.change?.method, attended.change?.by, attended.change?.staff_name], ['manual', 'staff', staff.name])
      assert.ok(attended.attended_at)
      assert.equal((await checkInsOf(bookingId))[0]?.method, 'manual')

      const missed = rowOf(await changed(staff, bookingId, 'attended', 'no_show', role), bookingId)
      assert.equal(missed.status, 'no_show')
      assert.equal(missed.attended_at, null)
      assert.equal((await checkInsOf(bookingId)).length, 0, 'the attended mark went with the change')
      const asNoShow = await bookingRow(bookingId)
      assert.deepEqual([asNoShow.state, asNoShow.checkInState, asNoShow.refundOutcome], ['no_show', 'no_show', 'forfeited'])

      await changed(staff, bookingId, 'no_show', 'attended', role)
      const came = await bookingRow(bookingId)
      assert.deepEqual([came.state, came.checkInState, came.refundOutcome], ['confirmed', 'attended', 'n_a'])

      const back = rowOf(await changed(staff, bookingId, 'attended', 'booked', role), bookingId)
      assert.equal(back.status, 'booked')
      const undone = await bookingRow(bookingId)
      assert.deepEqual([undone.state, undone.checkInState], ['confirmed', 'pending'])

      assert.equal(await balanceOf(packageId), 4, 'no mark moves a credit')
      const by = `manual · ${staff.name}`
      assert.deepEqual(await lines(bookingId), [
        `attended > booked · ${by}`,
        `no_show > attended · ${by}`,
        `attended > no_show · ${by}`,
        `booked > attended · ${by}`,
        'booked · client_app · client',
      ])
    })
  }

  test('CHK-81 Attended and No-show are taken at any time, days before a class or a private session and long after, and each says when it is early', async () => {
    const t0 = aWeekOut()
    harness.clock.set(t0)
    const startsAt = shifted(t0, 3 * DAY + 4 * HOUR)
    const classId = await addClass(one, startsAt)
    const { who, bookingId, packageId } = await booked(one, classId)
    const ptSessionId = await addPtSession(one, startsAt)
    const pt = await seat(one, await member(one), { ptSessionId }, { creditsOrSessionsUsed: 1 })

    const early = rowOf(await classPage(one, classId), bookingId)
    assert.deepEqual(offered(early), ['attended', 'no_show', 'late_cancel', 'cancelled'])
    assert.deepEqual(early.options.map(c => [c.to, c.early, c.confirm]).slice(0, 2), [['attended', true, true], ['no_show', true, true]])
    for (const [id, on] of [[bookingId, () => classPage(one, classId)], [pt, async () => (await get('admin', one.admin, `/schedule/pt/${ptSessionId}`)).attendance as Table]] as const) {
      await changed(one.admin, id, 'booked', 'attended')
      assert.equal((await checkInsOf(id)).length, 1)
      await changed(one.instructor, id, 'attended', 'no_show', 'instructor')
      assert.equal((await checkInsOf(id)).length, 0)
      assert.equal(rowOf(await on(), id).status, 'no_show')
    }
    assert.equal(await balanceOf(packageId), 4)

    // A No-show a class still to come: the member keeps the one booking, sees it, and can't make another.
    const mine = await expectStatus(await harness.app.request('/api/v1/me/bookings/upcoming', { headers: who.headers }), 200)
    assert.deepEqual((mine.bookings as any[]).map(b => [b.booking_id, b.check_in_state]), [[bookingId, 'no_show']])
    await expectStatus(
      await harness.app.request('/api/v1/me/bookings/class', {
        method: 'POST',
        headers: { ...who.headers, ...json },
        body: JSON.stringify({ class_id: classId }),
      }),
      409,
      'already_booked',
    )
    await changed(one.admin, bookingId, 'no_show', 'booked')

    // From when attendance opens, before the start too, Attended is one click. A No-show still asks.
    const asks = async () => {
      const r = rowOf(await classPage(one, classId), bookingId)
      return [optionOf(r, 'attended').confirm, optionOf(r, 'no_show').confirm]
    }
    harness.clock.set(shifted(startsAt, -31 * MINUTE))
    assert.deepEqual(await asks(), [true, true])
    harness.clock.set(shifted(startsAt, -30 * MINUTE))
    assert.deepEqual(await asks(), [false, true])

    // No later limit: a roster is put right days after.
    harness.clock.set(shifted(t0, 9 * DAY))
    const late = await booked(one, await addClass(one, shifted(t0, 12 * DAY)))
    harness.clock.set(shifted(t0, 40 * DAY))
    await changed(one.admin, late.bookingId, 'booked', 'attended')
  })

  /* ── The two cancels ────────────────────────────────────────────────── */

  test('CXL-95 Late cancel frees the place and keeps the credit; Cancelled from it returns the credit once, to the package that paid, and takes no place again', async () => {
    const t0 = aWeekOut()
    harness.clock.set(t0)
    const classId = await addClass(one, shifted(t0, 2 * DAY), { creditCost: 2 })
    const { who, bookingId, packageId } = await booked(one, classId)
    assert.equal(await balanceOf(packageId), 3)

    const late = await changed(one.admin, bookingId, 'booked', 'late_cancel')
    assert.equal(rowOf(late, bookingId).status, 'late_cancel')
    assert.deepEqual(late.rows.map(r => r.booking_id), [bookingId], 'a late cancel keeps its row')
    assert.equal(await balanceOf(packageId), 3)
    assert.equal((await bookingRow(bookingId)).refundOutcome, 'forfeited')
    assert.equal(await lateCancelCount(who), 1)
    const seats = async () => (await get('admin', one.admin, `/schedule/classes/${classId}`)).attending
    assert.equal(await seats(), 0, 'the place was freed')
    // What the one-trial rule and a PayNow undo ask of a package: was any of it used?
    const { forfeitStandsSql } = await import('../services/packages/ledger')
    const standing = async () =>
      (
        await harness.db.execute<{ cause: string }>(
          sql`SELECT m.cause FROM credit_movements m WHERE m.booking_id = ${bookingId} AND m.cause IN ('kept', 'no_show') AND ${forfeitStandsSql('m')}`,
        )
      ).map(m => m.cause)
    assert.deepEqual(await standing(), ['kept'])
    const older = { to: 'cancelled', credit: 'returned', credits: 2, frees_place: false, package_ended: false, confirm: true }
    assert.deepEqual(rowOf(late, bookingId).choices, [older], 'all a portal from before can word')
    assert.deepEqual(optionOf(rowOf(late, bookingId), 'cancelled'), {
      ...older,
      no_credit: null,
      starts_package: false,
      takes_place: false,
      full: false,
      other_booking: null,
      member_blocked: false,
      early: false,
    })

    const returned = await changed(one.admin, bookingId, 'late_cancel', 'cancelled')
    assert.deepEqual([returned.rows.length, returned.cancelled.map(r => r.booking_id)], [0, [bookingId]])
    assert.equal(await balanceOf(packageId), 5)
    assert.equal((await bookingRow(bookingId)).refundOutcome, 'credit_returned')
    assert.equal(await seats(), 0, 'the place is not taken again')
    assert.deepEqual(await movementsOf(bookingId), ['booked -2', 'kept 0', 'returned 2'])
    assert.deepEqual(await standing(), [], 'the package is unused again')
    assert.equal(await lateCancelCount(who), 0, 'a returned one is no longer counted')
    assert.deepEqual(offered(rowOf(returned, bookingId)), ['booked', 'attended', 'no_show', 'late_cancel'])
    assert.deepEqual(rowOf(returned, bookingId).choices, [], 'a portal from before is offered none of them')

    // Once: asked again, whatever the page still shows, nothing more comes back.
    await changed(one.admin, bookingId, 'late_cancel', 'cancelled')
    assert.equal(await balanceOf(packageId), 5)
    assert.deepEqual(await lines(bookingId), [
      'late_cancel > cancelled · manual · Mei Front',
      'booked > late_cancel · manual · Mei Front',
      'booked · client_app · client',
    ])
  })

  test('CXL-96 a member’s own late cancel whose credit staff return reads as returned to them, and still counts as their cancellation', async () => {
    const t0 = aWeekOut()
    harness.clock.set(t0)
    const classId = await addClass(one, shifted(t0, 2 * DAY))
    const { who, bookingId, packageId } = await booked(one, classId)
    // Inside the window, whatever the studio's is.
    harness.clock.set(shifted(t0, 2 * DAY - 30 * MINUTE))
    await expectStatus(await harness.app.request(`/api/v1/me/bookings/${bookingId}`, { method: 'DELETE', headers: who.headers }), 200)

    const row = rowOf(await classPage(one, classId), bookingId)
    assert.equal(row.status, 'late_cancel')
    assert.deepEqual([row.change?.method, row.change?.by, row.change?.staff_name], ['client_app', 'client', null])
    assert.equal(row.cancellation?.outcome_line, 'Late cancel · credit not returned')

    await changed(one.instructor, bookingId, 'late_cancel', 'cancelled', 'instructor')

    assert.equal(await balanceOf(packageId), 5)
    const after = rowOf(await classPage(one, classId), bookingId)
    assert.deepEqual([after.cancellation?.who_line, after.cancellation?.outcome_line], ['Member', 'Credit returned'])
    const mine = await expectStatus(
      await harness.app.request('/api/v1/me/bookings/cancelled', { headers: who.headers }),
      200,
    )
    const card = (mine.bookings as any[]).find(b => b.booking_id === bookingId)
    assert.deepEqual([card.late, card.who_line, card.outcome_line], [false, 'You cancelled', 'Credit returned'])
    const record = await cancellationOf(bookingId)
    assert.deepEqual([record?.source, record?.wasWithinWindow, record?.lateCancel], ['client', false, false], 'who cancelled, and when, stand')
  })

  /** The package's sale refunded in full, as a Refund leaves it. */
  async function voidPackage(packageId: string) {
    const [holder] = await harness.db.select().from(schema.clientPackages).where(eq(schema.clientPackages.id, packageId))
    const [sale] = await harness.db
      .insert(schema.purchases)
      .values({ tenantId: one.id, clientId: holder!.clientId, kind: 'class_package', totalSgd: '100.00', status: 'refunded' })
      .returning({ id: schema.purchases.id })
    await harness.db.update(schema.clientPackages).set({ purchaseId: sale!.id, active: false }).where(eq(schema.clientPackages.id, packageId))
  }
  const setPackage = (packageId: string, over: Held) =>
    harness.db.update(schema.clientPackages).set(over).where(eq(schema.clientPackages.id, packageId))

  test('CXL-97 a Late cancel whose credit can’t go back becomes Cancelled all the same, and says what becomes of it: the package ended, was refunded, or is not recorded', async () => {
    const t0 = aWeekOut()
    harness.clock.set(t0)
    const classId = await addClass(one, shifted(t0, 2 * DAY))
    const lateOn = async (over: Held = {}) => {
      const who = await member(one)
      const packageId = await give(one, who, over)
      const { bookingId } = await book(who, classId)
      await changed(one.admin, bookingId, 'booked', 'late_cancel')
      return { bookingId, packageId }
    }
    const told = async (bookingId: string) => {
      const c = optionOf(rowOf(await classPage(one, classId), bookingId), 'cancelled')
      return [c.credit, c.no_credit, c.package_ended]
    }

    const ended = await lateOn()
    await setPackage(ended.packageId, { expiresAt: shifted(t0, -MINUTE), active: false })
    assert.deepEqual(await told(ended.bookingId), ['returned', null, true])

    const refunded = await lateOn()
    await voidPackage(refunded.packageId)
    assert.deepEqual(await told(refunded.bookingId), ['none', 'package_refunded', false])

    const unnamed = await lateOn()
    await harness.db.update(schema.bookings).set({ clientPackageId: null }).where(eq(schema.bookings.id, unnamed.bookingId))
    assert.deepEqual(await told(unnamed.bookingId), ['none', 'no_package', false])

    for (const { bookingId } of [ended, refunded, unnamed]) {
      await changed(one.admin, bookingId, 'late_cancel', 'cancelled')
      assert.deepEqual((await lines(bookingId))[0], 'late_cancel > cancelled · manual · Mei Front')
    }
    assert.equal(await balanceOf(ended.packageId), 5, 'on the ended package, for whoever extends it')
    assert.equal((await bookingRow(ended.bookingId)).refundOutcome, 'credit_returned')
    for (const { bookingId, packageId } of [refunded, unnamed]) {
      assert.equal(await balanceOf(packageId), 4, 'nothing came back')
      assert.equal((await bookingRow(bookingId)).refundOutcome, 'n_a')
      assert.deepEqual(await movementsOf(bookingId), ['booked -1', 'kept 0'])
    }
  })

  test('CXL-98 an Unlimited booking can be a Late cancel, staff’s or the member’s, and becoming Cancelled returns nothing', async () => {
    const t0 = aWeekOut()
    harness.clock.set(t0)
    const classId = await addClass(one, shifted(t0, 2 * DAY))
    const on = async () => {
      const who = await member(one)
      const packageId = await give(one, who, { kind: 'unlimited' })
      return { who, packageId, ...(await book(who, classId)) }
    }
    const byStaff = await on()
    assert.deepEqual(
      rowOf(await classPage(one, classId), byStaff.bookingId).options.map(c => [c.to, c.credit]),
      [
        ['attended', 'none'],
        ['no_show', 'none'],
        ['late_cancel', 'none'],
        ['cancelled', 'none'],
      ],
    )
    await changed(one.admin, byStaff.bookingId, 'booked', 'late_cancel')
    const byMember = await on()
    harness.clock.set(shifted(t0, 2 * DAY - 30 * MINUTE))
    await expectStatus(
      await harness.app.request(`/api/v1/me/bookings/${byMember.bookingId}`, { method: 'DELETE', headers: byMember.who.headers }),
      200,
    )

    for (const b of [byStaff, byMember]) {
      assert.equal(rowOf(await classPage(one, classId), b.bookingId).status, 'late_cancel')
      assert.equal(await lateCancelCount(b.who), 1, 'the profile counts what the table shows')
      const table = await changed(one.admin, b.bookingId, 'late_cancel', 'cancelled')
      assert.equal(rowOf(table, b.bookingId).status, 'cancelled')
      assert.equal(await lateCancelCount(b.who), 0)
      assert.equal(await balanceOf(b.packageId), null)
      assert.deepEqual(await movementsOf(b.bookingId), [], 'an Unlimited Plan moves no credit')
    }
  })

  test('CXL-99 an Attended or No-show booking goes straight to a cancel in one step: its mark taken back, the credit returned or kept, one line in the history', async () => {
    const t0 = aWeekOut()
    harness.clock.set(t0)
    const classId = await addClass(one, shifted(t0, 2 * DAY))
    const came = await booked(one, classId)
    const missed = await booked(one, classId)
    harness.clock.set(shifted(t0, 2 * DAY + MINUTE))
    await changed(one.admin, came.bookingId, 'booked', 'attended')
    await changed(one.admin, missed.bookingId, 'booked', 'no_show')
    // The older portal's cancel still refuses a marked booking: nobody was asked there.
    await expectStatus(await post('admin', one.admin, `/bookings/${came.bookingId}/cancel`, { credit: 'return' }), 409, 'booking_attended')
    await expectStatus(await post('admin', one.admin, `/bookings/${missed.bookingId}/cancel`, { credit: 'return' }), 409, 'not_cancellable')
    await expectStatus(await post('admin', one.admin, `/bookings/${came.bookingId}/no-show`, {}), 409, 'booking_attended')

    await changed(one.admin, came.bookingId, 'attended', 'cancelled')
    await changed(one.admin, missed.bookingId, 'no_show', 'late_cancel')

    assert.equal(await balanceOf(came.packageId), 5)
    assert.equal((await checkInsOf(came.bookingId)).length, 0)
    assert.deepEqual(await movementsOf(came.bookingId), ['booked -1', 'returned 1'])
    assert.deepEqual((await lines(came.bookingId))[0], 'attended > cancelled · manual · Mei Front')

    assert.equal(await balanceOf(missed.packageId), 4)
    assert.deepEqual(await movementsOf(missed.bookingId), ['booked -1', 'no_show 0', 'kept 0'])
    assert.deepEqual((await lines(missed.bookingId))[0], 'no_show > late_cancel · manual · Mei Front')
    assert.equal(await lateCancelCount(missed.who), 1)
  })

  test('CXL-100 two staff pressing together: the credit comes back once, and a different choice is refused with what the booking is now', async () => {
    const t0 = aWeekOut()
    harness.clock.set(t0)
    const classId = await addClass(one, shifted(t0, 2 * DAY))
    const twice = await booked(one, classId)
    await changed(one.admin, twice.bookingId, 'booked', 'late_cancel')
    const held = (id: string) => sql`SELECT id FROM bookings WHERE id = ${id}`

    const both = await inFlightTogether(harness.db, held(twice.bookingId), [
      () => change(one.admin, twice.bookingId, 'late_cancel', 'cancelled'),
      () => change(one.instructor, twice.bookingId, 'late_cancel', 'cancelled', 'instructor'),
    ])
    assert.deepEqual(both.map(r => r.status), [200, 200], 'the second finds it done')
    assert.equal(await balanceOf(twice.packageId), 5)
    assert.deepEqual(await movementsOf(twice.bookingId), ['booked -1', 'kept 0', 'returned 1'])

    const split = await booked(one, classId)
    harness.clock.set(shifted(t0, 2 * DAY + MINUTE))
    const [first, second] = await inFlightTogether(harness.db, held(split.bookingId), [
      () => change(one.admin, split.bookingId, 'booked', 'attended'),
      () => change(one.instructor, split.bookingId, 'booked', 'no_show', 'instructor'),
    ])
    await expectStatus(first!, 200)
    const refusal = await expectStatus(second!, 409, 'status_changed')
    assert.equal(refusal.status, 'attended')
    assert.match(refusal.message, /Attended/)
    assert.equal((await bookingRow(split.bookingId)).checkInState, 'attended')
  })

  test('CXL-101 a staff change meeting the member’s own cancel or a scan: the first stands, the second is refused, and the credit moves once', async () => {
    const t0 = aWeekOut()
    harness.clock.set(t0)
    const startsAt = shifted(t0, 2 * DAY)
    const classId = await addClass(one, startsAt)
    // The class is held, not the booking: every cancel waits for it first.
    const heldClass = sql`SELECT id FROM classes WHERE id = ${classId}`
    const leave = (b: { bookingId: string; who: Member }) =>
      harness.app.request(`/api/v1/me/bookings/${b.bookingId}`, { method: 'DELETE', headers: b.who.headers })

    const memberFirst = await booked(one, classId)
    const [left, kept] = await inFlightTogether(harness.db, heldClass, [
      () => leave(memberFirst),
      () => change(one.admin, memberFirst.bookingId, 'booked', 'late_cancel'),
    ])
    await expectStatus(left!, 200)
    assert.equal((await expectStatus(kept!, 409, 'status_changed')).status, 'cancelled')
    assert.equal(await balanceOf(memberFirst.packageId), 5)
    assert.deepEqual(await movementsOf(memberFirst.bookingId), ['booked -1', 'returned 1'])

    const staffFirst = await booked(one, classId)
    const [cancelled, tooLate] = await inFlightTogether(harness.db, heldClass, [
      () => change(one.admin, staffFirst.bookingId, 'booked', 'cancelled'),
      () => leave(staffFirst),
    ])
    await expectStatus(cancelled!, 200)
    await expectStatus(tooLate!, 409, 'not_cancellable')
    assert.equal(await balanceOf(staffFirst.packageId), 5)
    assert.deepEqual(await lines(staffFirst.bookingId), ['booked > cancelled · manual · Mei Front', 'booked · client_app · client'])

    // At the door: the scan is in first, so a cancel chosen from the older page moves nothing.
    const scanned = await booked(one, classId)
    harness.clock.set(shifted(startsAt, -5 * MINUTE))
    const [scan, stale] = await inFlightTogether(harness.db, sql`SELECT id FROM bookings WHERE id = ${scanned.bookingId}`, [
      () => post('admin', one.admin, '/check-in/scan', { qr_token: scanned.qrToken }),
      () => change(one.instructor, scanned.bookingId, 'booked', 'cancelled', 'instructor'),
    ])
    await expectStatus(scan!, 200)
    assert.equal((await expectStatus(stale!, 409, 'status_changed')).status, 'attended')
    assert.equal(await balanceOf(scanned.packageId), 4)
    assert.deepEqual(await lines(scanned.bookingId), ['booked > attended · qr · Mei Front', 'booked · client_app · client'])
  })

  /* ── A cancelled booking brought back ───────────────────────────────── */

  const leave = (b: { bookingId: string; who: Member }) =>
    harness.app.request(`/api/v1/me/bookings/${b.bookingId}`, { method: 'DELETE', headers: b.who.headers })
  const mailTo = async (who: Member) =>
    (
      await harness.db
        .select({ slug: schema.emailLog.templateSlug, body: schema.emailLog.bodyRendered })
        .from(schema.emailLog)
        .where(eq(schema.emailLog.recipientEmail, who.email))
        .orderBy(schema.emailLog.queuedAt)
    )
  const attending = async (classId: string) => (await get('admin', one.admin, `/schedule/classes/${classId}`)).attending as number
  const waitingOn = async (classId: string) =>
    (
      await harness.db
        .select({ clientId: schema.waitlistEntries.clientId, status: schema.waitlistEntries.status })
        .from(schema.waitlistEntries)
        .where(eq(schema.waitlistEntries.classId, classId))
    ).map(e => [e.clientId, e.status])
  const wait = (who: Member, classId: string) =>
    harness.db.insert(schema.waitlistEntries).values({ tenantId: one.id, clientId: who.clientId, classId })

  test('CXL-107 round and round the statuses: a returned credit is taken again once, a kept one never twice, and the balance, the place, the counts and both histories follow each step', async () => {
    const t0 = aWeekOut()
    harness.clock.set(t0)
    const classId = await addClass(one, shifted(t0, 2 * DAY), { creditCost: 2 })
    const { who, bookingId, packageId } = await booked(one, classId)
    harness.clock.set(shifted(t0, 2 * DAY + MINUTE))

    /** To, then: the balance, whether the place is held, the profile's late cancels, and Visits. */
    const steps: [string, number, number, number, number][] = [
      ['attended', 3, 1, 0, 1],
      ['cancelled', 5, 0, 0, 0],
      ['attended', 3, 1, 0, 1],
      ['cancelled', 5, 0, 0, 0],
      ['late_cancel', 3, 0, 1, 0],
      ['cancelled', 5, 0, 0, 0],
      ['no_show', 3, 1, 0, 0],
      ['late_cancel', 3, 0, 1, 0],
      ['booked', 3, 1, 0, 0],
      ['late_cancel', 3, 0, 1, 0],
      ['attended', 3, 1, 0, 1],
      ['late_cancel', 3, 0, 1, 0],
      ['cancelled', 5, 0, 0, 0],
      ['booked', 3, 1, 0, 0],
    ]
    let from = 'booked'
    const walked: string[] = ['booked · client_app · client']
    for (const [to, balance, places, lates, visits] of steps) {
      const row = rowOf(await classPage(one, classId), bookingId)
      const table = await changed(one.admin, bookingId, from, to, 'admin', { credit: optionOf(row, to).credit })
      const step = `${from} to ${to}`
      assert.equal(await balanceOf(packageId), balance, step)
      assert.equal(await attending(classId), places, step)
      assert.equal(await lateCancelCount(who), lates, step)
      assert.equal(rowOf(table, bookingId).visits, visits, step)
      assert.equal((await cancellationOf(bookingId)) !== undefined, places === 0, `${step}: only a cancelled booking has a cancellation`)
      assert.equal((await checkInsOf(bookingId)).length, to === 'attended' ? 1 : 0, step)
      walked.unshift(`${from} > ${to} · manual · Mei Front`)
      from = to
    }
    assert.deepEqual(await lines(bookingId), walked)
    assert.deepEqual(await movementsOf(bookingId), [
      'booked -2',
      'returned 2',
      'booked -2',
      'returned 2',
      'booked -2',
      'kept 0',
      'returned 2',
      'booked -2',
      'no_show 0',
      'kept 0',
      'kept 0',
      'kept 0',
      'returned 2',
      'booked -2',
    ])
    // What the member and the profile read: every movement, and a forfeit only where one stood until it was returned.
    const shown = (await get('admin', one.admin, `/clients/${who.clientId}/packages/${packageId}/credit-history`)).movements
    assert.deepEqual(
      (shown as any[]).map(m => `${m.cause} ${m.delta} ${m.balance_after}`).reverse(),
      [
        'booked -2 3',
        'returned 2 5',
        'booked -2 3',
        'returned 2 5',
        'booked -2 3',
        'kept 0 3',
        'returned 2 5',
        'booked -2 3',
        'kept 0 3',
        'returned 2 5',
        'booked -2 3',
      ],
    )
  })

  test('CXL-108 a member’s own late cancel brought back before the class: it is off their cancelled list and their limit, they are written to, and their QR marks them', async () => {
    const t0 = aWeekOut()
    harness.clock.set(t0)
    const startsAt = shifted(t0, 2 * DAY)
    const classId = await addClass(one, startsAt)
    const b = await booked(one, classId)
    harness.clock.set(shifted(startsAt, -20 * MINUTE))
    await expectStatus(await leave(b), 200)
    // The desk turns their QR away.
    await expectStatus(await post('admin', one.admin, '/check-in/scan', { qr_token: b.qrToken }), 409, 'booking_cancelled')

    const row = rowOf(await classPage(one, classId), b.bookingId)
    assert.equal(row.cancellation?.who_line, 'Member')
    assert.deepEqual([optionOf(row, 'booked').credit, optionOf(row, 'booked').takes_place], ['kept', true])
    await changed(one.instructor, b.bookingId, 'late_cancel', 'booked', 'instructor', { credit: 'kept' })

    assert.equal(await balanceOf(b.packageId), 4, 'the credit it kept is the one it is booked with')
    assert.equal(await cancellationOf(b.bookingId), undefined, 'nothing is left to count toward their limit')
    const mine = async (list: string) =>
      ((await expectStatus(await harness.app.request(`/api/v1/me/bookings/${list}`, { headers: b.who.headers }), 200)).bookings as any[]).map(
        x => [x.booking_id, x.qr_token, x.code],
      )
    assert.deepEqual(await mine('cancelled'), [])
    assert.deepEqual(await mine('upcoming'), [[b.bookingId, b.qrToken, b.code]])
    assert.equal((await mailTo(b.who)).at(-1)?.slug, 'class_booking_confirmed')
    const history = (await expectStatus(
      await harness.app.request(`/api/v1/me/packages/${b.packageId}/credit-history`, { headers: b.who.headers }),
      200,
    )).movements as any[]
    assert.deepEqual(history.map(m => `${m.cause} ${m.delta}`), ['booked -1'], 'no credit was forfeited after all')

    const scan = await harness.app.request(`/api/v1/me/bookings/${b.bookingId}/attendance?since=${new Date(0).toISOString()}`, { headers: b.who.headers })
    assert.deepEqual((await expectStatus(scan, 200)).refused, null, 'the refusal is over')
    await expectStatus(await post('admin', one.admin, '/check-in/scan', { qr_token: b.qrToken }), 200)
    assert.equal(rowOf(await classPage(one, classId), b.bookingId).status, 'attended')
  })

  test('CXL-109 a booking whose credit can’t be taken again comes back all the same, spending nothing, and no later cancel returns what was not taken', async () => {
    const t0 = aWeekOut()
    harness.clock.set(t0)
    const classId = await addClass(one, shifted(t0, 2 * DAY))
    const gone = async () => {
      const b = await booked(one, classId)
      await changed(one.admin, b.bookingId, 'booked', 'cancelled')
      assert.equal(await balanceOf(b.packageId), 5)
      return b
    }
    const cases: { why: string; spoil: (b: { bookingId: string; packageId: string }) => Promise<unknown>; balance: number }[] = [
      { why: 'package_ended', spoil: b => setPackage(b.packageId, { expiresAt: shifted(t0, -MINUTE), active: false }), balance: 5 },
      { why: 'package_empty', spoil: b => setPackage(b.packageId, { creditsOrSessionsRemaining: 0, active: false }), balance: 0 },
      { why: 'package_refunded', spoil: b => voidPackage(b.packageId), balance: 5 },
      {
        why: 'no_package',
        spoil: b => harness.db.update(schema.bookings).set({ clientPackageId: null }).where(eq(schema.bookings.id, b.bookingId)),
        balance: 5,
      },
    ]
    for (const { why, spoil, balance } of cases) {
      const b = await gone()
      await spoil(b)
      const told = optionOf(rowOf(await classPage(one, classId), b.bookingId), 'attended')
      assert.deepEqual([told.credit, told.credits, told.no_credit], ['none', 0, why])
      for (const to of ['attended', 'cancelled', 'late_cancel', 'booked', 'cancelled']) {
        const { status } = rowOf(await classPage(one, classId), b.bookingId)
        await changed(one.admin, b.bookingId, status, to)
        assert.equal(await balanceOf(b.packageId), balance, `${why}, ${status} to ${to}`)
        assert.equal((await bookingRow(b.bookingId)).creditsOrSessionsUsed, 0)
      }
      assert.deepEqual(await movementsOf(b.bookingId), ['booked -1', 'returned 1'], why)
    }

    // Topped up since, the package pays for it the next time it comes back.
    const later = await gone()
    await setPackage(later.packageId, { creditsOrSessionsRemaining: 0, active: false })
    await changed(one.admin, later.bookingId, 'cancelled', 'booked')
    await changed(one.admin, later.bookingId, 'booked', 'cancelled')
    await setPackage(later.packageId, { creditsOrSessionsRemaining: 3, active: true })
    await changed(one.admin, later.bookingId, 'cancelled', 'booked', 'admin', { credit: 'taken' })
    assert.equal(await balanceOf(later.packageId), 2)
    await changed(one.admin, later.bookingId, 'booked', 'cancelled')
    assert.equal(await balanceOf(later.packageId), 3)
  })

  test('CXL-110 an Unlimited booking comes back spending nothing, and a package staff had set back to not started starts again', async () => {
    const t0 = aWeekOut()
    harness.clock.set(t0)
    const classId = await addClass(one, shifted(t0, 2 * DAY))
    for (const over of [{ kind: 'unlimited' }, {}] as Held[]) {
      const who = await member(one)
      const packageId = await give(one, who, over)
      const { bookingId } = await book(who, classId)
      await changed(one.admin, bookingId, 'booked', 'cancelled')
      const was = await balanceOf(packageId)
      await setPackage(packageId, { expiresAt: null })
      assert.equal(optionOf(rowOf(await classPage(one, classId), bookingId), 'booked').starts_package, true)
      await changed(one.admin, bookingId, 'cancelled', 'booked')
      const [pkg] = await harness.db.select().from(schema.clientPackages).where(eq(schema.clientPackages.id, packageId))
      assert.ok(pkg!.expiresAt && pkg!.expiresAt > t0, 'its clock runs')
      assert.equal(pkg!.creditsOrSessionsRemaining, was === null ? null : was - 1)
    }
  })

  test('CXL-111 pressed twice, or by two staff at once, a booking comes back once and its credit is taken once; one told of a credit no longer there is asked again', async () => {
    const t0 = aWeekOut()
    harness.clock.set(t0)
    const classId = await addClass(one, shifted(t0, 2 * DAY))
    const heldClass = sql`SELECT id FROM classes WHERE id = ${classId}`
    const b = await booked(one, classId)
    await changed(one.admin, b.bookingId, 'booked', 'cancelled')

    const both = await inFlightTogether(harness.db, heldClass, [
      () => change(one.admin, b.bookingId, 'cancelled', 'attended', 'admin', { credit: 'taken' }),
      () => change(one.instructor, b.bookingId, 'cancelled', 'attended', 'instructor', { credit: 'taken' }),
    ])
    assert.deepEqual(both.map(r => r.status), [200, 200], 'the second finds it done')
    assert.equal(await balanceOf(b.packageId), 4)
    assert.deepEqual(await movementsOf(b.bookingId), ['booked -1', 'returned 1', 'booked -1'])

    const [away, back] = await inFlightTogether(harness.db, heldClass, [
      () => change(one.admin, b.bookingId, 'attended', 'cancelled'),
      () => change(one.instructor, b.bookingId, 'attended', 'late_cancel', 'instructor'),
    ])
    await expectStatus(away!, 200)
    await expectStatus(back!, 409, 'status_changed')
    assert.equal(await balanceOf(b.packageId), 5)

    // Two bookings of one member, and one credit left for them.
    const second = await book(b.who, await addClass(one, shifted(t0, 3 * DAY + 6 * HOUR)))
    await changed(one.admin, second.bookingId, 'booked', 'cancelled')
    await setPackage(b.packageId, { creditsOrSessionsRemaining: 1 })
    const [first, last] = await inFlightTogether(harness.db, sql`SELECT id FROM client_packages WHERE id = ${b.packageId}`, [
      () => change(one.admin, b.bookingId, 'cancelled', 'booked', 'admin', { credit: 'taken' }),
      () => change(one.admin, second.bookingId, 'cancelled', 'booked', 'admin', { credit: 'taken' }),
    ])
    await expectStatus(first!, 200)
    await expectStatus(last!, 409, 'status_effect_changed')
    assert.equal(await balanceOf(b.packageId), 0)
    assert.equal((await bookingRow(second.bookingId)).state, 'cancelled', 'nothing was saved')
    await changed(one.admin, second.bookingId, 'cancelled', 'booked', 'admin', { credit: 'none' })
    assert.equal(await balanceOf(b.packageId), 0, 'never below zero')
  })

  test('CXL-112 on a full class an Admin who was told goes over, an Instructor is sent to one, and nobody waiting is moved', async () => {
    const t0 = aWeekOut()
    harness.clock.set(t0)
    const classId = await addClass(one, shifted(t0, 4 * DAY), { capacityOnline: 1, capacityWaitlist: 5 })
    const b = await booked(one, classId)
    await changed(one.admin, b.bookingId, 'booked', 'cancelled')
    await booked(one, classId)
    const waiter = await member(one)
    await give(one, waiter)
    await wait(waiter, classId)
    // They had joined the line for it themselves.
    await wait(b.who, classId)

    const told = optionOf(rowOf(await classPage(one, classId), b.bookingId), 'booked')
    assert.deepEqual([told.full, told.takes_place], [true, true])
    assert.equal(optionOf(rowOf(await classPage(one, classId), b.bookingId), 'late_cancel').full, false, 'it takes no place')
    const asked = await expectStatus(
      await change(one.instructor, b.bookingId, 'cancelled', 'booked', 'instructor', { overbook: true }),
      409,
      'class_full',
    )
    assert.match(asked.message, /Ask an admin/)
    await expectStatus(await change(one.admin, b.bookingId, 'cancelled', 'booked'), 409, 'class_full')
    assert.equal(await balanceOf(b.packageId), 5, 'a refusal moves nothing')

    await changed(one.admin, b.bookingId, 'cancelled', 'booked', 'admin', { credit: 'taken', overbook: true })
    assert.equal((await bookingRow(b.bookingId)).seat, 'overbook')
    assert.equal(await attending(classId), 2)
    assert.deepEqual(
      (await waitingOn(classId)).sort(),
      [
        [waiter.clientId, 'waiting'],
        [b.who.clientId, 'removed'],
      ].sort(),
      'the other still waits, and their own place in line is spent',
    )
    // Gone again: an overbooked place is nobody's to be promoted into.
    await changed(one.admin, b.bookingId, 'booked', 'cancelled')
    assert.deepEqual((await waitingOn(classId)).filter(([, s]) => s === 'waiting'), [[waiter.clientId, 'waiting']])
  })

  test('CXL-113 a booking brought back as its place is promoted into, or as the member is booked again, never makes two; the first stands and the other is told of it', async () => {
    const t0 = aWeekOut()
    harness.clock.set(t0)
    const line = async () => {
      const classId = await addClass(one, shifted(t0, (seq % 20) * DAY + 5 * DAY), { capacityOnline: 1, capacityWaitlist: 5 })
      const gone = await booked(one, classId)
      await changed(one.admin, gone.bookingId, 'booked', 'cancelled')
      const holder = await booked(one, classId)
      await wait(gone.who, classId)
      return { classId, gone, holder, lock: sql`SELECT id FROM classes WHERE id = ${classId}` }
    }
    const live = async (classId: string, who: Member) =>
      (await classPage(one, classId)).rows.filter(r => r.client_id === who.clientId && r.status !== 'late_cancel')

    // Their place in line is promoted first.
    const a = await line()
    const [freed, late] = await inFlightTogether(harness.db, a.lock, [
      () => change(one.admin, a.holder.bookingId, 'booked', 'cancelled'),
      () => change(one.admin, a.gone.bookingId, 'cancelled', 'booked', 'admin', { overbook: true }),
    ])
    await expectStatus(freed!, 200)
    const [promoted, ...more] = await live(a.classId, a.gone.who)
    assert.equal(more.length, 0)
    const refused = await expectStatus(late!, 409, 'already_booked')
    assert.equal(refused.booking_id, promoted!.booking_id)
    const told = optionOf(rowOf(await classPage(one, a.classId), a.gone.bookingId), 'attended')
    assert.equal(told.other_booking?.booking_id, promoted!.booking_id)
    assert.equal(told.other_booking?.status, 'booked')
    assert.equal(await balanceOf(a.gone.packageId), 4, 'paid for once')

    // Brought back first: they are out of the line, so the freed place is not theirs twice.
    const b = await line()
    const [back, then] = await inFlightTogether(harness.db, b.lock, [
      () => change(one.admin, b.gone.bookingId, 'cancelled', 'booked', 'admin', { overbook: true }),
      () => change(one.admin, b.holder.bookingId, 'booked', 'cancelled'),
    ])
    await expectStatus(back!, 200)
    await expectStatus(then!, 200)
    assert.deepEqual((await live(b.classId, b.gone.who)).map(r => r.booking_id), [b.gone.bookingId])
    assert.equal(await balanceOf(b.gone.packageId), 4)

    // The member booking it again themselves, against staff bringing it back.
    const classId = await addClass(one, shifted(t0, 30 * DAY))
    const again = await booked(one, classId)
    await changed(one.admin, again.bookingId, 'booked', 'cancelled')
    const [brought, rebooked] = await inFlightTogether(harness.db, sql`SELECT id FROM classes WHERE id = ${classId}`, [
      () => change(one.admin, again.bookingId, 'cancelled', 'booked'),
      () =>
        harness.app.request('/api/v1/me/bookings/class', {
          method: 'POST',
          headers: { ...again.who.headers, ...json },
          body: JSON.stringify({ class_id: classId }),
        }),
    ])
    await expectStatus(brought!, 200)
    await expectStatus(rebooked!, 409, 'already_booked')
    assert.equal(await balanceOf(again.packageId), 4)
  })

  test('CXL-114 brought back on one class as a cancel on another promotes the same member: neither waits for the other for ever, and each credit moves once', async () => {
    const t0 = aWeekOut()
    harness.clock.set(t0)
    const back = await booked(one, await addClass(one, shifted(t0, 6 * DAY)))
    await changed(one.admin, back.bookingId, 'booked', 'cancelled')
    const full = await addClass(one, shifted(t0, 8 * DAY), { capacityOnline: 1, capacityWaitlist: 5 })
    const holder = await booked(one, full)
    await wait(back.who, full)
    const calls = [
      () => change(one.admin, back.bookingId, 'cancelled', 'booked', 'admin', { credit: 'taken' }),
      () => change(one.admin, holder.bookingId, 'booked', 'cancelled'),
    ]
    const done = await inFlightTogether(harness.db, sql`SELECT id FROM client_packages WHERE id = ${back.packageId}`, calls, {
      holdPastDeadlockTimeout: true,
    })
    assert.deepEqual(done.map(r => r.status), [200, 200])
    assert.equal(await balanceOf(back.packageId), 3, 'one for each class')
    assert.equal(await balanceOf(holder.packageId), 5)
  })

  test('CXL-115 a member booked at the same time since is asked about before their class, and not once it has started', async () => {
    const t0 = aWeekOut()
    harness.clock.set(t0)
    const startsAt = shifted(t0, 2 * DAY)
    const classId = await addClass(one, startsAt)
    const b = await booked(one, classId)
    await changed(one.admin, b.bookingId, 'booked', 'cancelled')
    const other = await book(b.who, await addClass(one, shifted(startsAt, 30 * MINUTE)))
    const clash = await expectStatus(await change(one.admin, b.bookingId, 'cancelled', 'booked'), 409, 'time_clash')
    assert.equal(clash.clash.booking_id, other.bookingId)
    assert.equal(await balanceOf(b.packageId), 4)
    await changed(one.admin, b.bookingId, 'cancelled', 'booked', 'admin', { allow_clash: true })
    await changed(one.admin, b.bookingId, 'booked', 'cancelled')
    harness.clock.set(shifted(startsAt, MINUTE))
    await changed(one.admin, b.bookingId, 'cancelled', 'attended')
  })

  test('CXL-116 a ClassPass booking staff took off can be brought back, and one ClassPass cancelled, before or after that, can’t', async () => {
    const t0 = aWeekOut()
    harness.clock.set(t0)
    const classId = await addClass(one, shifted(t0, 2 * DAY))
    const reserved = async () => {
      const who = await member(one)
      const classpassReservationId = `cp-${run}-${++seq}`
      return { who, id: await seat(one, who, { classId }, { source: 'classpass', classpassReservationId }), classpassReservationId }
    }
    const ours = await reserved()
    await changed(one.admin, ours.id, 'booked', 'cancelled')
    assert.deepEqual(offered(rowOf(await classPage(one, classId), ours.id)), ['booked', 'attended', 'no_show'])
    await changed(one.admin, ours.id, 'cancelled', 'booked')
    assert.match((await mailTo(ours.who)).at(-1)!.body, /through ClassPass, so no credits were used here/)
    assert.deepEqual(await movementsOf(ours.id), [])

    const { withTenant } = await import('../db')
    const { placeClassPassCancellation } = await import('../services/classpass/import-cancellation')
    const theirs = await reserved()
    await withTenant(one.id, () => placeClassPassCancellation(one.id, theirs.classpassReservationId))
    // Staff took it off first; ClassPass's email then found nothing left to cancel.
    const both = await reserved()
    await changed(one.admin, both.id, 'booked', 'cancelled')
    await harness.db.insert(schema.classpassInboundEmails).values({
      tenantId: one.id,
      receivedAt: shifted(t0, MINUTE),
      messageId: `<${both.classpassReservationId}@${DOMAIN}>`,
      fromAddress: `classpass@${DOMAIN}`,
      subject: 'Cancelled',
      kind: 'cancellation',
      outcome: 'noop',
      bookingId: both.id,
    })
    for (const { id } of [theirs, both]) {
      assert.deepEqual(offered(rowOf(await classPage(one, classId), id)), [])
      const refused = await expectStatus(await change(one.admin, id, 'cancelled', 'booked'), 409, 'status_change_not_allowed')
      assert.match(refused.message, /ClassPass cancelled/)
    }
  })

  test('CXL-117 a cancel from before the history is written down before its record goes, and an imported one names nobody', async () => {
    // The real clock: the record's own times are the database's.
    harness.clock.reset()
    const startsAt = shifted(new Date(), 2 * DAY)
    const classId = await addClass(one, startsAt)
    const b = await booked(one, classId)
    await expectStatus(await leave(b), 200)
    await harness.db.delete(schema.bookingStatusChanges).where(eq(schema.bookingStatusChanges.bookingId, b.bookingId))
    await changed(one.admin, b.bookingId, 'cancelled', 'booked')
    assert.deepEqual(await lines(b.bookingId), [
      'cancelled > booked · manual · Mei Front',
      'booked > cancelled · client_app · client',
      'booked · client_app · client',
    ])

    const past = shifted(new Date(), -2 * DAY)
    const imported = await seat(one, await member(one), { classId: await addClass(one, past) }, {
      bookedAt: past,
      cancelledAt: past,
      state: 'cancelled',
      checkInState: 'n_a',
      refundOutcome: 'n_a',
      creditsOrSessionsUsed: 1,
    })
    await changed(one.admin, imported, 'cancelled', 'late_cancel')
    await changed(one.admin, imported, 'late_cancel', 'attended')
    assert.deepEqual(await lines(imported), [
      'late_cancel > attended · manual · Mei Front',
      'cancelled > late_cancel · manual · Mei Front',
      'booked > cancelled · - · -',
      'booked · - · -',
    ])
  })

  test('NTF-91 before the class each staff cancel and each bringing back is one email to the member; once it has started there is none', async () => {
    const t0 = aWeekOut()
    harness.clock.set(t0)
    const startsAt = shifted(t0, 2 * DAY)
    const b = await booked(one, await addClass(one, startsAt))
    const slugs = async () => (await mailTo(b.who)).map(m => m.slug)
    const before = (await slugs()).length
    await changed(one.admin, b.bookingId, 'booked', 'cancelled')
    assert.match((await mailTo(b.who)).at(-1)!.body, /1 credit has been returned/)
    // Taken again since: they are told, in the email a staff late cancel sends.
    await changed(one.admin, b.bookingId, 'cancelled', 'late_cancel')
    assert.match((await mailTo(b.who)).at(-1)!.body, /The 1 credit it used was not returned/)
    await changed(one.admin, b.bookingId, 'late_cancel', 'attended')
    await changed(one.admin, b.bookingId, 'attended', 'booked')
    assert.match((await mailTo(b.who)).at(-1)!.body, /This booking used 1 credit/)
    // A No-show is not told "you're booked".
    await changed(one.admin, b.bookingId, 'booked', 'cancelled')
    await changed(one.admin, b.bookingId, 'cancelled', 'no_show')
    await changed(one.admin, b.bookingId, 'no_show', 'late_cancel')
    await changed(one.admin, b.bookingId, 'late_cancel', 'no_show')
    await changed(one.admin, b.bookingId, 'no_show', 'booked')
    const [told, confirmed] = ['booking_cancelled_by_studio', 'class_booking_confirmed']
    const sent = [told, told, confirmed, told, told]
    assert.deepEqual((await slugs()).slice(before), sent)

    harness.clock.set(shifted(startsAt, MINUTE))
    await changed(one.admin, b.bookingId, 'booked', 'cancelled')
    await changed(one.admin, b.bookingId, 'cancelled', 'late_cancel')
    await changed(one.admin, b.bookingId, 'late_cancel', 'attended')
    assert.equal((await slugs()).length, before + sent.length)
  })

  test('NTF-92 a member who cancelled themselves is not told the studio did when staff make it a late cancel, nor anyone whose credit was not taken', async () => {
    const t0 = aWeekOut()
    harness.clock.set(t0)
    const classId = await addClass(one, shifted(t0, 2 * DAY))
    const theirs = await booked(one, classId)
    await expectStatus(await leave(theirs), 200)
    const unpaid = await booked(one, classId)
    await changed(one.admin, unpaid.bookingId, 'booked', 'cancelled')
    await setPackage(unpaid.packageId, { creditsOrSessionsRemaining: 0, active: false })
    for (const { who, bookingId } of [theirs, unpaid]) {
      const before = (await mailTo(who)).length
      await changed(one.admin, bookingId, 'cancelled', 'late_cancel')
      assert.equal((await mailTo(who)).length, before)
    }
  })

  test('CXL-119 a blocked member’s booking can’t be brought back before the class, and says why; once it has started any change is made', async () => {
    const t0 = aWeekOut()
    harness.clock.set(t0)
    const startsAt = shifted(t0, 2 * DAY)
    const classId = await addClass(one, startsAt)
    const gone = await booked(one, classId)
    await changed(one.admin, gone.bookingId, 'booked', 'cancelled')
    const late = await booked(one, classId)
    await changed(one.admin, late.bookingId, 'booked', 'late_cancel')
    for (const { who } of [gone, late]) {
      await harness.db.update(schema.clients).set({ deletedAt: t0 }).where(eq(schema.clients.id, who.clientId))
    }
    for (const [bookingId, from] of [[gone.bookingId, 'cancelled'], [late.bookingId, 'late_cancel']] as const) {
      const row = rowOf(await classPage(one, classId), bookingId)
      assert.equal(row.options.length, 4, 'the menu is there')
      assert.equal(optionOf(row, 'booked').member_blocked, true)
      for (const to of ['booked', 'attended', 'no_show']) {
        const refused = await expectStatus(await change(one.admin, bookingId, from, to), 409, 'client_blocked')
        assert.equal(refused.message, 'This member is blocked. Unblock them first.')
      }
    }
    await changed(one.admin, late.bookingId, 'late_cancel', 'cancelled')

    harness.clock.set(shifted(startsAt, MINUTE))
    for (const { bookingId } of [gone, late]) await changed(one.admin, bookingId, 'cancelled', 'attended')
  })

  test('CXL-121 a slip undone after the package has ended takes the credit back, once, by one staff or two', async () => {
    const t0 = aWeekOut()
    harness.clock.set(t0)
    const startsAt = shifted(t0, 2 * DAY)
    const classId = await addClass(one, startsAt)
    const b = await booked(one, classId)
    harness.clock.set(shifted(startsAt, HOUR))
    await changed(one.admin, b.bookingId, 'booked', 'attended')
    await setPackage(b.packageId, { expiresAt: shifted(startsAt, 30 * MINUTE), active: false })
    await changed(one.admin, b.bookingId, 'attended', 'cancelled')
    assert.equal(await balanceOf(b.packageId), 5)
    const both = await inFlightTogether(harness.db, sql`SELECT id FROM classes WHERE id = ${classId}`, [
      () => change(one.admin, b.bookingId, 'cancelled', 'attended', 'admin', { credit: 'taken' }),
      () => change(one.instructor, b.bookingId, 'cancelled', 'attended', 'instructor', { credit: 'taken' }),
    ])
    assert.deepEqual(both.map(r => r.status), [200, 200])
    assert.equal(await balanceOf(b.packageId), 4)
    assert.deepEqual(await movementsOf(b.bookingId), ['booked -1', 'returned 1', 'booked -1'])
    const [pkg] = await harness.db.select().from(schema.clientPackages).where(eq(schema.clientPackages.id, b.packageId))
    assert.equal(pkg!.active, false, 'the package stays ended')
    await changed(one.admin, b.bookingId, 'attended', 'cancelled')
    await setPackage(b.packageId, { creditsOrSessionsRemaining: 0 })
    await changed(one.admin, b.bookingId, 'cancelled', 'attended', 'admin', { credit: 'none' })
    assert.equal(await balanceOf(b.packageId), 0)
  })

  test('CXL-120 an Unlimited booking brought back says when its plan has ended or was refunded', async () => {
    const t0 = aWeekOut()
    harness.clock.set(t0)
    const classId = await addClass(one, shifted(t0, 2 * DAY))
    for (const [why, spoil] of [
      ['package_ended', (id: string) => setPackage(id, { expiresAt: shifted(t0, -MINUTE), active: false })],
      ['package_refunded', voidPackage],
    ] as const) {
      const who = await member(one)
      const packageId = await give(one, who, { kind: 'unlimited' })
      const { bookingId } = await book(who, classId)
      await changed(one.admin, bookingId, 'booked', 'cancelled')
      await spoil(packageId)
      assert.equal(optionOf(rowOf(await classPage(one, classId), bookingId), 'booked').no_credit, why)
      await changed(one.admin, bookingId, 'cancelled', 'late_cancel')
      assert.equal(optionOf(rowOf(await classPage(one, classId), bookingId), 'booked').no_credit, why)
    }
  })

  test('CHK-110 a No-show marked before the class is a booking like another if the class is cancelled or moved: the credit comes back, or the mark goes', async () => {
    const t0 = aWeekOut()
    harness.clock.set(t0)
    const calledOff = await addClass(one, shifted(t0, 2 * DAY))
    const a = await booked(one, calledOff)
    await changed(one.admin, a.bookingId, 'booked', 'no_show')
    await expectStatus(await post('admin', one.admin, `/schedule/classes/${calledOff}/cancel`, {}), 200)
    assert.equal(await balanceOf(a.packageId), 5)
    assert.equal(rowOf(await classPage(one, calledOff), a.bookingId).status, 'cancelled')

    const startsAt = shifted(t0, 3 * DAY + 8 * HOUR)
    const classId = await addClass(one, startsAt)
    const b = await booked(one, classId)
    await changed(one.admin, b.bookingId, 'booked', 'no_show')
    const moved = shifted(startsAt, DAY)
    await expectStatus(
      await harness.app.request(`/api/v1/portal/admin/schedule/classes/${classId}`, {
        method: 'PATCH',
        headers: { ...one.admin.headers, ...json },
        body: JSON.stringify({ starts_at: moved.toISOString(), ends_at: shifted(moved, HOUR).toISOString() }),
      }),
      200,
    )
    const after = await bookingRow(b.bookingId)
    assert.deepEqual([after.state, after.checkInState, after.refundOutcome], ['confirmed', 'pending', 'n_a'])
    assert.ok(after.classMovedAt, 'and they may cancel it free, as anyone on a moved class may')
    assert.deepEqual((await lines(b.bookingId))[0], 'no_show > booked · system · Mei Front')
    assert.equal((await mailTo(b.who)).at(-1)?.slug, 'class_changed')
  })

  /* ── What is never offered ──────────────────────────────────────────── */

  test('CHK-82 a cancelled class’s bookings stay as they are, a ClassPass booking has no Late cancel, a private session no cancel, a workshop no Status', async () => {
    const t0 = aWeekOut()
    harness.clock.set(t0)
    const startsAt = shifted(t0, 2 * DAY)
    const classId = await addClass(one, startsAt)
    const calledOff = await addClass(one, shifted(startsAt, 3 * HOUR))
    const gone = await booked(one, calledOff)
    await changed(one.admin, gone.bookingId, 'booked', 'cancelled')
    const late = await booked(one, calledOff)
    await changed(one.admin, late.bookingId, 'booked', 'late_cancel')
    await expectStatus(await post('admin', one.admin, `/schedule/classes/${calledOff}/cancel`, {}), 200)
    const classPass = await seat(one, await member(one), { classId }, { source: 'classpass', classpassReservationId: `cp-${run}` })
    const ptSessionId = await addPtSession(one, startsAt)
    const pt = await seat(one, await member(one), { ptSessionId }, { creditsOrSessionsUsed: 1 })
    harness.clock.set(shifted(startsAt, MINUTE))

    const off = await classPage(one, calledOff)
    assert.deepEqual(offered(rowOf(off, gone.bookingId)), [])
    assert.deepEqual(offered(rowOf(off, late.bookingId)), ['cancelled'], 'its credit can still be returned')
    for (const to of ['booked', 'attended', 'no_show', 'late_cancel']) {
      await expectStatus(await change(one.admin, gone.bookingId, 'cancelled', to), 409, 'session_cancelled')
    }
    for (const to of ['booked', 'attended', 'no_show']) {
      await expectStatus(await change(one.admin, late.bookingId, 'late_cancel', to), 409, 'session_cancelled')
    }

    assert.deepEqual(offered(rowOf(await classPage(one, classId), classPass)), ['attended', 'no_show', 'cancelled'])
    await expectStatus(await change(one.admin, classPass, 'booked', 'late_cancel'), 409, 'status_change_not_allowed')
    const passed = await changed(one.admin, classPass, 'booked', 'cancelled')
    assert.deepEqual([rowOf(passed, classPass).status, (await bookingRow(classPass)).refundOutcome], ['cancelled', 'n_a'])

    assert.deepEqual(offered(rowOf(await desk(one, ptSessionId), pt)), ['attended', 'no_show'])
    for (const to of ['late_cancel', 'cancelled']) {
      await expectStatus(await change(one.admin, pt, 'booked', to), 409, 'status_change_not_allowed')
    }
    await changed(one.instructor, pt, 'booked', 'no_show', 'instructor')
    await changed(one.instructor, pt, 'no_show', 'attended', 'instructor')

    const [workshop] = await harness.db
      .insert(schema.workshops)
      .values({ tenantId: one.id, name: WORKSHOP_NAME, locationId: one.locationId, createdByStaffId: one.admin.id })
      .returning({ id: schema.workshops.id })
    const [tier] = await harness.db
      .insert(schema.workshopTiers)
      .values({ tenantId: one.id, workshopId: workshop!.id, name: 'Full', regularPriceSgd: '50.00', ord: 1 })
      .returning({ id: schema.workshopTiers.id })
    const place = await seat(one, await member(one), { classId }, {
      kind: 'workshop',
      classId: null,
      workshopId: workshop!.id,
      workshopTierId: tier!.id,
      listPriceSgd: '50.00',
      amountPaidSgd: '50.00',
      creditsOrSessionsUsed: null,
    })
    await expectStatus(await change(one.admin, place, 'booked', 'attended'), 400, 'workshop_check_in_unsupported')
    await expectStatus(
      await harness.app.request(`/api/v1/portal/admin/bookings/${place}/history`, { headers: one.admin.headers }),
      404,
      'booking_not_found',
    )
  })

  test('CHK-83 an instructor changes only the classes they lead, and cancels only with Manage rosters; another studio’s booking is not found', async () => {
    const t0 = aWeekOut()
    harness.clock.set(t0)
    const classId = await addClass(one, shifted(t0, 2 * DAY))
    const classId2 = await addClass(one, shifted(t0, 4 * DAY))
    const { bookingId } = await booked(one, classId)
    harness.clock.set(shifted(t0, 2 * DAY + MINUTE))

    await expectStatus(await change(one.other, bookingId, 'booked', 'attended', 'instructor'), 403, 'not_your_session')
    await expectStatus(await change(one.other, bookingId, 'booked', 'cancelled', 'instructor'), 403, 'not_your_session')
    const historyAs = (as: Staff, role: Role) =>
      harness.app.request(`/api/v1/portal/${role}/bookings/${bookingId}/history`, { headers: as.headers })
    await expectStatus(await historyAs(one.other, 'instructor'), 403, 'not_your_session')
    await expectStatus(await historyAs(two.admin, 'admin'), 404, 'booking_not_found')
    await expectStatus(await change(two.admin, bookingId, 'booked', 'attended'), 404, 'booking_not_found')
    assert.equal((await bookingRow(bookingId)).checkInState, 'pending')

    const permit = (permissions: string[]) =>
      harness.app.request(`/api/v1/portal/admin/staff/${one.instructor.id}`, {
        method: 'PATCH',
        headers: { ...one.admin.headers, ...json },
        body: JSON.stringify({ permissions }),
      })
    await expectStatus(await permit([]), 200)
    try {
      assert.deepEqual(offered(rowOf(await classPage(one, classId, 'instructor'), bookingId)), ['attended', 'no_show'])
      for (const to of ['late_cancel', 'cancelled']) {
        const refused = await expectStatus(await change(one.instructor, bookingId, 'booked', to, 'instructor'), 403, 'forbidden_permission')
        assert.equal(refused.required, 'manage_rosters')
      }
      // Nor is a cancelled booking theirs to bring back.
      const gone = await booked(one, classId2)
      await changed(one.admin, gone.bookingId, 'booked', 'cancelled')
      assert.deepEqual(offered(rowOf(await classPage(one, classId2, 'instructor'), gone.bookingId)), [])
      for (const to of ['booked', 'attended', 'no_show', 'late_cancel']) {
        await expectStatus(await change(one.instructor, gone.bookingId, 'cancelled', to, 'instructor'), 403, 'forbidden_permission')
      }
      // Attendance is not behind the switch.
      await changed(one.instructor, bookingId, 'booked', 'attended', 'instructor')
    } finally {
      await expectStatus(await permit(['schedule_classes', 'take_pt_bookings', 'manage_rosters']), 200)
    }
    assert.ok(offered(rowOf(await classPage(one, classId, 'instructor'), bookingId)).includes('cancelled'))
  })

  /* ── History ────────────────────────────────────────────────────────── */

  test('CHK-84 the history names whoever or whatever made each change: a scan, a typed code, the member, a whole-class cancel, a moved class, the waitlist', async () => {
    const t0 = aWeekOut()
    harness.clock.set(t0)
    const startsAt = shifted(t0, 2 * DAY)
    const classId = await addClass(one, startsAt)
    const scanned = await booked(one, classId)
    const typed = await booked(one, classId)
    harness.clock.set(shifted(startsAt, -5 * MINUTE))
    await expectStatus(await post('admin', one.admin, '/check-in/scan', { qr_token: scanned.qrToken }), 200)
    await expectStatus(await post('instructor', one.instructor, '/check-in/scan', { code: typed.code.toLowerCase() }), 200)
    // Scanned again: no second line.
    await expectStatus(await post('admin', one.admin, '/check-in/scan', { qr_token: scanned.qrToken }), 200)
    assert.deepEqual(await lines(scanned.bookingId), ['booked > attended · qr · Mei Front', 'booked · client_app · client'])
    assert.deepEqual((await lines(typed.bookingId))[0], 'booked > attended · code · Arun Lead')

    // Moved to tomorrow: the early marks go, as the move's doing.
    const moved = shifted(startsAt, DAY)
    await expectStatus(
      await harness.app.request(`/api/v1/portal/admin/schedule/classes/${classId}`, {
        method: 'PATCH',
        headers: { ...one.admin.headers, ...json },
        body: JSON.stringify({ starts_at: moved.toISOString(), ends_at: shifted(moved, HOUR).toISOString() }),
      }),
      200,
    )
    assert.deepEqual((await lines(scanned.bookingId))[0], 'attended > booked · system · Mei Front')

    await expectStatus(
      await harness.app.request(`/api/v1/me/bookings/${typed.bookingId}`, { method: 'DELETE', headers: typed.who.headers }),
      200,
    )
    assert.deepEqual((await lines(typed.bookingId))[0], 'booked > cancelled · client_app · client')
    await expectStatus(await post('admin', one.admin, `/schedule/classes/${classId}/cancel`, {}), 200)
    assert.deepEqual((await lines(scanned.bookingId))[0], 'booked > cancelled · manual · Mei Front')

    // A full class: the seat a cancel frees goes to who waits, by the system.
    harness.clock.set(t0)
    const full = await addClass(one, shifted(t0, 4 * DAY), { capacityOnline: 1, capacityWaitlist: 3 })
    const holder = await booked(one, full)
    const waiter = await member(one)
    await give(one, waiter)
    await harness.db.insert(schema.waitlistEntries).values({ tenantId: one.id, clientId: waiter.clientId, classId: full })
    const after = await changed(one.admin, holder.bookingId, 'booked', 'cancelled')
    const promoted = after.rows.find(r => r.client_id === waiter.clientId)
    assert.ok(promoted, 'the answer already shows who was promoted')
    assert.equal(promoted.change, null, 'booked and not marked yet')
    assert.deepEqual(await lines(promoted.booking_id), ['booked · system · system'])
    assert.equal((await history(promoted.booking_id)).promoted_from_waitlist, true)

    const added = await member(one)
    await give(one, added)
    const byStaff = await expectStatus(
      await post('admin', one.admin, `/schedule/classes/${await addClass(one, shifted(t0, 5 * DAY))}/bookings`, { client_id: added.clientId }),
      201,
    )
    assert.deepEqual(await lines(byStaff.booking_id), ['booked · manual · Mei Front'])
  })

  test('CHK-85 the older portal’s check-in, no-show and cancel routes still work, and write the same history', async () => {
    const t0 = aWeekOut()
    harness.clock.set(t0)
    const classId = await addClass(one, shifted(t0, 2 * DAY))
    const a = await booked(one, classId)
    const b = await booked(one, classId)
    harness.clock.set(shifted(t0, 2 * DAY + MINUTE))
    await expectStatus(await post('admin', one.admin, '/check-in/manual', { booking_id: a.bookingId, attended: true }), 200)
    await expectStatus(await post('admin', one.admin, '/check-in/manual', { booking_id: a.bookingId, attended: false }), 200)
    await expectStatus(await post('admin', one.admin, `/bookings/${a.bookingId}/no-show`, {}), 200)
    await expectStatus(await post('admin', one.admin, `/bookings/${b.bookingId}/cancel`, { credit: 'keep' }), 200)

    assert.deepEqual(await lines(a.bookingId), [
      'booked > no_show · manual · Mei Front',
      'attended > booked · manual · Mei Front',
      'booked > attended · manual · Mei Front',
      'booked · client_app · client',
    ])
    assert.deepEqual((await lines(b.bookingId))[0], 'booked > late_cancel · manual · Mei Front')
    const page = await get('admin', one.admin, `/schedule/classes/${classId}`)
    assert.deepEqual(page.attendees.map((x: any) => x.booking_id), [a.bookingId], 'its lists are still sent')
    assert.deepEqual(page.cancelled_bookings.map((x: any) => x.booking_id), [b.bookingId])
  })

  test('CHK-86 a booking from before the history shows what its other rows say, keeps a mark that is then taken back, and an imported visit names nobody', async () => {
    const t0 = aWeekOut()
    harness.clock.set(t0)
    const startsAt = shifted(t0, 2 * DAY)
    const classId = await addClass(one, startsAt)
    const [came, missed, left] = [await booked(one, classId), await booked(one, classId), await booked(one, classId)]
    harness.clock.set(shifted(startsAt, MINUTE))
    await expectStatus(await post('instructor', one.instructor, '/check-in/scan', { code: came.code }), 200)
    await changed(one.admin, missed.bookingId, 'booked', 'no_show')
    await changed(one.admin, left.bookingId, 'booked', 'late_cancel')
    const forget = (id: string) => harness.db.delete(schema.bookingStatusChanges).where(eq(schema.bookingStatusChanges.bookingId, id))
    for (const b of [came, missed, left]) await forget(b.bookingId)

    const table = await classPage(one, classId)
    const said = (id: string) => {
      const c = rowOf(table, id).change
      return [c?.method, c?.staff_name, c?.at !== null]
    }
    assert.deepEqual(said(came.bookingId), ['code', 'Arun Lead', true])
    assert.deepEqual(said(missed.bookingId), ['manual', 'Mei Front', true])
    assert.deepEqual(said(left.bookingId), ['manual', 'Mei Front', true])
    assert.deepEqual(await lines(came.bookingId), ['booked > attended · code · Arun Lead', 'booked · client_app · client'])

    // Taken back now, its check-in row goes; who marked them does not.
    await changed(one.admin, came.bookingId, 'attended', 'booked')
    assert.deepEqual(await lines(came.bookingId), [
      'attended > booked · manual · Mei Front',
      'booked > attended · code · Arun Lead',
      'booked · client_app · client',
    ])

    // As the importer writes one: dated at the class, and ticked by whoever owns the studio.
    const visit = await seat(one, await member(one), { classId }, { bookedAt: startsAt, checkInState: 'attended' })
    await harness.db
      .insert(schema.checkIns)
      .values({ tenantId: one.id, bookingId: visit, checkedInAt: startsAt, checkedInByStaffId: one.admin.id, method: 'manual' })
    const imported = rowOf(await classPage(one, classId), visit)
    assert.equal(imported.status, 'attended')
    assert.deepEqual([imported.change?.method, imported.change?.by, imported.change?.staff_name, imported.change?.at], [null, null, null, null])
    await changed(one.admin, visit, 'attended', 'no_show')
    assert.deepEqual(await lines(visit), ['attended > no_show · manual · Mei Front', 'booked > attended · - · -', 'booked · - · -'])
  })

  /* ── The table ──────────────────────────────────────────────────────── */

  test('CHK-87 one row per member on both pages, the totals adding up to the rows, Late cancels last, and the rest under Cancelled', async () => {
    const t0 = new Date(Math.floor(Date.now() / MINUTE) * MINUTE)
    harness.clock.set(t0)
    const startsAt = shifted(t0, 2 * MINUTE)
    const classId = await addClass(one, startsAt)
    const by = async (name: string, status: string, over: Partial<typeof import('../db/schema').bookings.$inferInsert> = {}) => {
      const who = await member(one, name)
      const shape = {
        booked: {},
        attended: { checkInState: 'attended' },
        no_show: { state: 'no_show', checkInState: 'no_show', refundOutcome: 'forfeited' },
        late_cancel: { state: 'cancelled', checkInState: 'n_a', refundOutcome: 'forfeited', cancelledAt: t0 },
        cancelled: { state: 'cancelled', checkInState: 'n_a', refundOutcome: 'credit_returned', cancelledAt: t0 },
      }[status] as object
      return { who, id: await seat(one, who, { classId }, { ...shape, creditsOrSessionsUsed: 1, ...over }) }
    }
    const zed = await by('Zed', 'booked')
    const amy = await by('Amy', 'late_cancel')
    const bob = await by('Bob', 'attended')
    const cat = await by('Cat', 'no_show')
    const dan = await by('Dan', 'cancelled')
    // Cancelled late, booked again: the live booking is the row, the other is listed.
    const oldEve = await by('Eve', 'late_cancel')
    const newEve = await seat(one, oldEve.who, { classId })
    // Cancelled late twice: the later one is the row.
    const firstFay = await by('Fay', 'late_cancel')
    const lastFay = await seat(one, firstFay.who, { classId }, {
      state: 'cancelled',
      checkInState: 'n_a',
      refundOutcome: 'forfeited',
      cancelledAt: shifted(t0, MINUTE),
      creditsOrSessionsUsed: 1,
    })

    for (const table of [await desk(one, classId), await classPage(one, classId), await classPage(one, classId, 'instructor')]) {
      assert.deepEqual(
        table.rows.map(r => `${r.name} ${r.status}`),
        ['Bob attended', 'Cat no_show', 'Eve booked', 'Zed booked', 'Amy late_cancel', 'Fay late_cancel'],
      )
      assert.deepEqual(table.totals, { booked: 2, attended: 1, no_show: 1, late_cancel: 2 })
      assert.equal(Object.values(table.totals).reduce((a, b) => a + b, 0), table.rows.length)
      assert.equal(rowOf(table, newEve).name, 'Eve')
      assert.deepEqual(
        table.rows.map(r => r.booking_id),
        [bob.id, cat.id, newEve, zed.id, amy.id, lastFay],
      )
      assert.deepEqual(table.cancelled.map(r => r.booking_id).sort(), [dan.id, oldEve.id, firstFay.id].sort())
    }
  })

  test('CHK-88 Visits counts every class and private session a member has attended here, and no workshop, no-show or other studio’s', async () => {
    harness.clock.set(new Date())
    const classId = await addClass(one, shifted(new Date(), 5 * MINUTE))
    const who = await member(one)
    const row = await seat(one, who, { classId })
    const past = shifted(new Date(), -30 * DAY)
    for (let i = 0; i < 3; i++) {
      await seat(one, who, { classId: await addClass(one, shifted(past, i * DAY)) }, { checkInState: 'attended' })
    }
    await seat(one, who, { ptSessionId: await addPtSession(one, past) }, { checkInState: 'attended' })
    await seat(one, who, { classId: await addClass(one, shifted(past, 9 * DAY)) }, { state: 'no_show', checkInState: 'no_show' })
    await seat(one, who, { classId: await addClass(one, shifted(past, 10 * DAY)) }, { state: 'cancelled', checkInState: 'n_a' })

    assert.equal(rowOf(await classPage(one, classId), row).visits, 4)
    assert.equal(rowOf(await desk(one, classId), row).visits, 4)
    await changed(one.admin, row, 'booked', 'attended')
    assert.equal(rowOf(await classPage(one, classId), row).visits, 5)
  })

  test('CHK-89 an instructor is sent no phone or email anywhere, on the page or in the answer to a change; an admin is', async () => {
    harness.clock.set(new Date())
    const classId = await addClass(one, shifted(new Date(), 5 * MINUTE))
    const { who, bookingId } = await booked(one, classId)

    const row = rowOf(await classPage(one, classId), bookingId)
    assert.deepEqual(row.contact, { phone: PHONE, email: who.email })
    assert.deepEqual(rowOf(await desk(one, classId), bookingId).contact, row.contact)

    const sent = [
      await get('instructor', one.instructor, `/sessions/class/${classId}/roster`),
      await get('instructor', one.instructor, '/check-in'),
      await expectStatus(await change(one.instructor, bookingId, 'booked', 'attended', 'instructor'), 200),
      await get('instructor', one.instructor, `/bookings/${bookingId}/history`),
    ]
    for (const body of sent) {
      const text = JSON.stringify(body)
      assert.ok(!text.includes(PHONE) && !text.includes(who.email) && !text.includes('"contact"'), text.slice(0, 300))
    }
  })

  test('CHK-47 the timetable says how many of a started session are left to mark, as its own list does; nothing before the start, on a cancelled one, or to an instructor who does not lead it', async () => {
    const t0 = aWeekOut()
    harness.clock.set(t0)
    const startsAt = shifted(t0, 2 * DAY)
    const classId = await addClass(one, startsAt)
    const on = []
    for (let i = 0; i < 4; i++) on.push(await booked(one, classId))
    await changed(one.admin, on[0]!.bookingId, 'booked', 'late_cancel')
    const ptSessionId = await addPtSession(one, startsAt)
    const seatedPt = await seat(one, await member(one), { ptSessionId }, { creditsOrSessionsUsed: 1 })
    const cancelledId = await addClass(one, startsAt)
    await seat(one, await member(one), { classId: cancelledId })
    await harness.db.update(schema.classes).set({ lifecycle: 'cancelled' }).where(eq(schema.classes.id, cancelledId))

    const window = `from=${shifted(startsAt, -HOUR).toISOString()}&to=${shifted(startsAt, 2 * HOUR).toISOString()}`
    const toMark = async (id: string, role: Role = 'admin', as: Staff = one[role], path = '/schedule') => {
      const entry = (await get(role, as, `${path}?${window}`)).entries.find((e: { id: string }) => e.id === id)
      assert.ok(entry, 'the timetable lists the session')
      return entry.to_mark as number | null
    }
    assert.equal(await toMark(classId), null, 'there is nothing to have missed before the start')
    assert.equal(await toMark(ptSessionId), null)

    harness.clock.set(shifted(startsAt, MINUTE))
    assert.equal(await toMark(classId), 3, 'a late cancel gave their place up')
    assert.equal(await toMark(ptSessionId), 1)
    await changed(one.admin, on[1]!.bookingId, 'booked', 'attended')
    await changed(one.admin, on[2]!.bookingId, 'booked', 'no_show')
    await changed(one.instructor, seatedPt, 'booked', 'attended', 'instructor')
    assert.equal(await toMark(classId), 1, 'a no-show is a mark')
    assert.equal(await toMark(classId), (await classPage(one, classId)).totals.booked)
    assert.equal(await toMark(ptSessionId), 0)
    assert.equal(await toMark(cancelledId), null)

    assert.equal(await toMark(classId, 'instructor'), 1)
    // The studio's whole timetable lists a colleague's class, without what is not theirs to mark.
    assert.equal(await toMark(classId, 'instructor', one.instructor, '/schedule/studio'), 1)
    assert.equal(await toMark(classId, 'instructor', one.other, '/schedule/studio'), null)
  })

  test('CHK-99 a private session’s page has the client list the Attendance page shows, without a phone or email for its instructor', async () => {
    harness.clock.set(new Date())
    const ptSessionId = await addPtSession(one, shifted(new Date(), 5 * MINUTE))
    const who = await member(one)
    const bookingId = await seat(one, who, { ptSessionId }, { creditsOrSessionsUsed: 1 })

    const page = (await get('admin', one.admin, `/schedule/pt/${ptSessionId}`)).attendance as Table
    assert.deepEqual(page, await desk(one, ptSessionId))
    assert.deepEqual(rowOf(page, bookingId).contact, { phone: PHONE, email: who.email })
    assert.deepEqual(offered(rowOf(page, bookingId)), ['attended', 'no_show'])

    const theirs = await get('instructor', one.instructor, `/sessions/pt/${ptSessionId}/roster`)
    assert.deepEqual(theirs.attendance, await desk(one, ptSessionId, 'instructor'))
    const text = JSON.stringify(theirs)
    assert.ok(!text.includes(PHONE) && !text.includes(who.email) && !text.includes('"contact"'), text.slice(0, 300))
  })

  test('CHK-90 twelve members take as many queries as two, on both pages', async () => {
    harness.clock.set(new Date())
    const startsAt = shifted(new Date(), 5 * MINUTE)
    const fill = async (classId: string, n: number) => {
      for (let i = 0; i < n; i++) {
        const who = await member(one)
        const clientPackageId = await give(one, who)
        await seat(one, who, { classId }, {
          clientPackageId,
          ...(i % 2 ? { checkInState: 'attended' as const } : {}),
        })
      }
    }
    const few = await addClass(one, startsAt)
    const many = await addClass(one, startsAt)
    await fill(few, 2)
    await fill(many, 2)
    const queries = mock.method(PostgresJsSession.prototype, 'prepareQuery')
    const counted = async (read: () => Promise<unknown>) => {
      // Once first, so anything the app reads and keeps is not counted against either.
      await read()
      queries.mock.resetCalls()
      await read()
      // The maintenance switch is read again every few seconds whatever the page
      // (services/platform/maintenance.ts), so it can fall on either read.
      return queries.mock.calls.filter(c => !(c.arguments[0] as { sql: string }).sql.includes('"platform_settings"')).length
    }
    try {
      const page = await counted(() => classPage(one, few))
      const day = await counted(() => desk(one, few))
      assert.ok(page > 0 && day > 0, 'the queries are being counted')
      await fill(many, 10)
      assert.equal(await counted(() => classPage(one, many)), page)
      assert.equal(await counted(() => desk(one, many)), day)
    } finally {
      queries.mock.restore()
    }
  })

  test('CHK-91 no booking, visit or history of another studio is on a table, and its database rows are out of reach', async () => {
    harness.clock.set(new Date())
    const startsAt = shifted(new Date(), 5 * MINUTE)
    const theirs = await booked(two, await addClass(two, startsAt))
    await changed(two.admin, theirs.bookingId, 'booked', 'attended')
    const ours = await addClass(one, startsAt)
    const mine = await booked(one, ours)

    const day = JSON.stringify(await get('admin', one.admin, '/check-in'))
    assert.ok(day.includes(mine.bookingId))
    assert.ok(!day.includes(theirs.bookingId))
    const { withTenant, db } = await import('../db')
    const seen = await withTenant(one.id, () =>
      db
        .select({ id: schema.bookingStatusChanges.id })
        .from(schema.bookingStatusChanges)
        .where(eq(schema.bookingStatusChanges.bookingId, theirs.bookingId)),
    )
    assert.deepEqual(seen, [], 'Row-Level Security covers the new table')
  })
})
