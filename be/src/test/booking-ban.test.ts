import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, afterEach, before, describe, test } from 'node:test'
import { and, eq, sql } from 'drizzle-orm'
import { inTenantContext, integrationTestsEnabled, SKIP_REASON, startTestApp, type TestApp } from './harness'
import { billed } from './billing-details-fixture'

const run = Date.now().toString(36)
const DOMAIN = `${run}.booking-ban.test`
const CLASS_TYPE_NAME = `Ban class type ${run}`
const PACKAGE_NAME = `Ban pass ${run}`
const WORKSHOP_NAME = `Ban workshop ${run}`
const FLAG = 'waitlist_enabled'
const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR

/**
 * A Booking ban over HTTP (be/CONTEXT.md § Booking ban): an Admin stops a
 * member booking for themselves for a number of days. The member keeps their
 * account, staff can still book them, and the ban ends by itself.
 */
describe('booking ban over HTTP', { skip: integrationTestsEnabled ? false : SKIP_REASON }, () => {
  let harness!: TestApp
  let schema!: typeof import('../db/schema')
  let purchaseSvc!: typeof import('../services/packages/purchase')

  type Headers = Record<string, string>
  type Reply = { status: number; body: any }
  type Staff = { id: string; headers: Headers }
  type Member = { clientId: string; headers: Headers }
  type Studio = {
    id: string
    slug: string
    timezone: string
    locationId: string
    roomId: string
    classTypeId: string
    classPackageId: string
    admin: Staff
    instructor: Staff
  }

  let one!: Studio
  let adminTwo!: Staff

  const send = async (method: string, path: string, headers: Headers, body?: unknown): Promise<Reply> => {
    const res = await harness.app.request(`/api/v1${path}`, {
      method,
      headers: { ...headers, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : null }
  }

  async function staffAt(tenant: { id: string; slug: string }, role: 'admin' | 'instructor'): Promise<Staff> {
    const email = `${role}-${tenant.slug}@${DOMAIN}`
    const headers = await harness.signInAs('staff', email, tenant)
    const [user] = await harness.db
      .select({ id: schema.staffAuthUsers.id })
      .from(schema.staffAuthUsers)
      .where(and(eq(schema.staffAuthUsers.tenantId, tenant.id), eq(schema.staffAuthUsers.email, email)))
    const [row] = await harness.db
      .insert(schema.staffUsers)
      .values({ tenantId: tenant.id, email, name: role, role, status: 'active', authUserId: user!.id })
      .returning({ id: schema.staffUsers.id })
    if (role === 'instructor') await harness.db.insert(schema.instructors).values({ tenantId: tenant.id, staffUserId: row!.id })
    return { id: row!.id, headers }
  }

  let memberSeq = 0
  /** A signed-in member holding a 10-credit bundle. */
  async function member(): Promise<Member> {
    const email = `member${++memberSeq}@${DOMAIN}`
    const headers = await harness.signInAs('client', email, one)
    const [user] = await harness.db
      .select({ id: schema.clientAuthUsers.id })
      .from(schema.clientAuthUsers)
      .where(eq(schema.clientAuthUsers.email, email))
    const [client] = await harness.db
      .insert(schema.clients)
      .values({ tenantId: one.id, email, name: `Member ${memberSeq}`, phone: '+6580000000', authUserId: user!.id })
      .returning({ id: schema.clients.id })
    await purchaseSvc.grantPackage(one.id, {
      clientId: client!.id,
      purchaseId: null,
      amountSgd: '200.00',
      packageKind: 'class',
      packageId: one.classPackageId,
    })
    return { clientId: client!.id, headers }
  }

  let classSeq = 0
  /** A one-seat class with a line, a few days off, clear of every other class made here. */
  async function addClass(): Promise<string> {
    const startsAt = new Date(Date.now() + 3 * DAY + ++classSeq * 2 * HOUR)
    const [row] = await harness.db
      .insert(schema.classes)
      .values({
        tenantId: one.id,
        classTypeId: one.classTypeId,
        mainInstructorId: one.instructor.id,
        locationId: one.locationId,
        roomId: one.roomId,
        startsAt,
        endsAt: new Date(startsAt.getTime() + HOUR),
        capacityOnline: 1,
        capacityBuffer: 0,
        capacityWaitlist: 5,
        creditCost: 1,
        createdByStaffId: one.admin.id,
      })
      .returning({ id: schema.classes.id })
    return row!.id
  }

  async function freeWorkshop() {
    const startsAt = new Date(Date.now() + 40 * DAY)
    const [workshop] = await harness.db
      .insert(schema.workshops)
      .values({ tenantId: one.id, name: WORKSHOP_NAME, locationId: one.locationId, createdByStaffId: one.admin.id })
      .returning({ id: schema.workshops.id })
    const [tier] = await harness.db
      .insert(schema.workshopTiers)
      .values({ tenantId: one.id, workshopId: workshop!.id, name: 'Full', regularPriceSgd: '0.00', ord: 1 })
      .returning({ id: schema.workshopTiers.id })
    const [day] = await harness.db
      .insert(schema.workshopDays)
      .values({
        tenantId: one.id,
        workshopId: workshop!.id,
        ord: 1,
        roomId: one.roomId,
        startsAt,
        endsAt: new Date(startsAt.getTime() + HOUR),
        basePriceSgd: '0.00',
        capacityOnline: 10,
      })
      .returning({ id: schema.workshopDays.id })
    await harness.db.insert(schema.workshopTierDays).values({ tenantId: one.id, workshopTierId: tier!.id, workshopDayId: day!.id })
    return { workshop_id: workshop!.id, workshop_tier_id: tier!.id }
  }

  const ban = (who: Member, body: unknown, by: Staff = one.admin) =>
    send('PUT', `/portal/admin/clients/${who.clientId}/booking-ban`, by.headers, body)
  const lift = (who: Member) => send('DELETE', `/portal/admin/clients/${who.clientId}/booking-ban`, one.admin.headers)
  const book = (who: Member, classId: string) => send('POST', '/me/bookings/class', who.headers, { class_id: classId })
  const joinLine = (who: Member, classId: string) => send('POST', `/me/waitlist/classes/${classId}`, who.headers)
  const requestPt = (who: Member) =>
    send('POST', '/me/pt-sessions/request', who.headers, {
      locationId: one.locationId,
      sessionType: '1on1',
      clientPackageId: randomUUID(),
      slots: [{ proposedDate: new Date(Date.now() + 5 * DAY).toISOString().slice(0, 10), startTime: '09:00' }],
    })

  async function banned(who: Member, days = 7): Promise<string> {
    const res = await ban(who, { days })
    assert.equal(res.status, 200, JSON.stringify(res.body))
    return res.body.booking_ban.until as string
  }

  async function booked(who: Member, classId: string): Promise<string> {
    const res = await book(who, classId)
    assert.equal(res.status, 201, JSON.stringify(res.body))
    return res.body.booking_id as string
  }

  const auditOf = (who: Member) =>
    harness.db.select().from(schema.auditLog).where(eq(schema.auditLog.targetId, who.clientId)).orderBy(schema.auditLog.createdAt)

  before(async () => {
    harness = await startTestApp()
    schema = await import('../db/schema')
    const classTypesSvc = inTenantContext(await import('../services/catalog/class-types'))
    const classPackagesSvc = inTenantContext(await import('../services/packages/class-packages'))
    purchaseSvc = inTenantContext(await import('../services/packages/purchase'))
    const tenant = harness.tenants.one
    const [row] = await harness.db.select().from(schema.tenants).where(eq(schema.tenants.id, tenant.id))
    const [location] = await harness.db.select().from(schema.locations).where(eq(schema.locations.tenantId, tenant.id)).limit(1)
    const [room] = await harness.db.select().from(schema.rooms).where(eq(schema.rooms.locationId, location!.id)).limit(1)
    const classType = await classTypesSvc.createClassType(tenant.id, { name: CLASS_TYPE_NAME })
    const pkg = await classPackagesSvc.createClassPackage(tenant.id, {
      name: PACKAGE_NAME,
      kind: 'credit_bundle',
      credits: 10,
      validityDays: 90,
      priceSgd: '200.00',
    })
    one = {
      ...tenant,
      timezone: row!.timezone,
      locationId: location!.id,
      roomId: room!.id,
      classTypeId: classType.id,
      classPackageId: pkg.id,
      admin: await staffAt(tenant, 'admin'),
      instructor: await staffAt(tenant, 'instructor'),
    }
    adminTwo = await staffAt(harness.tenants.two, 'admin')
    assert.equal((await send('PATCH', `/portal/admin/feature-flags/${FLAG}`, one.admin.headers, { enabled: true })).status, 200)
  })

  afterEach(() => harness?.clock.reset())

  after(async () => {
    if (!harness) return
    if (one) await send('PATCH', `/portal/admin/feature-flags/${FLAG}`, one.admin.headers, { enabled: false })
    const ours = `%@${DOMAIN}`
    const clients = sql`SELECT id FROM clients WHERE email LIKE ${ours}`
    const staff = sql`SELECT id FROM staff_users WHERE email LIKE ${ours}`
    await harness.db.execute(sql`DELETE FROM feature_flags WHERE key = ${FLAG} AND updated_by_staff_id IN (${staff})`)
    await harness.db.execute(sql`DELETE FROM audit_log WHERE actor_staff_id IN (${staff})`)
    await harness.db.execute(sql`DELETE FROM waitlist_entries WHERE client_id IN (${clients})`)
    await harness.db.execute(sql`DELETE FROM cancellations WHERE client_id IN (${clients})`)
    await harness.db.execute(sql`DELETE FROM manual_adjustments WHERE client_id IN (${clients})`)
    await harness.db.execute(sql`DELETE FROM bookings WHERE client_id IN (${clients})`)
    await harness.db.execute(sql`DELETE FROM receipts WHERE client_id IN (${clients})`)
    await harness.db.execute(sql`DELETE FROM purchases WHERE client_id IN (${clients})`)
    await harness.db.execute(sql`DELETE FROM client_packages WHERE client_id IN (${clients})`)
    await harness.db.execute(sql`DELETE FROM client_billing_details WHERE client_id IN (${clients})`)
    await harness.db.execute(sql`DELETE FROM clients WHERE email LIKE ${ours}`)
    await harness.db.execute(sql`DELETE FROM class_packages WHERE name = ${PACKAGE_NAME}`)
    await harness.db.execute(sql`DELETE FROM classes WHERE created_by_staff_id IN (${staff})`)
    await harness.db.execute(sql`DELETE FROM workshops WHERE name = ${WORKSHOP_NAME}`)
    await harness.db.execute(sql`DELETE FROM class_types WHERE name = ${CLASS_TYPE_NAME}`)
    await harness.db.execute(sql`DELETE FROM instructors WHERE staff_user_id IN (${staff})`)
    await harness.db.execute(sql`DELETE FROM staff_users WHERE email LIKE ${ours}`)
    await harness.db.execute(sql`DELETE FROM email_log WHERE recipient_email LIKE ${ours}`)
    await harness.db.execute(sql`DELETE FROM client_auth_users WHERE email LIKE ${ours}`)
    await harness.db.execute(sql`DELETE FROM staff_auth_users WHERE email LIKE ${ours}`)
    await harness.close()
  })

  test('CUS-38 a banned member cannot book a class, join a waitlist, ask for a private session or take a workshop place, and is told until when', async () => {
    const who = await member()
    const open = await addClass()
    const full = await addClass()
    await booked(await member(), full)
    const workshop = await billed(harness.app, who.headers, await freeWorkshop())
    const until = await banned(who)

    for (const [what, attempt] of [
      ['a class', () => book(who, open)],
      ['a waitlist', () => joinLine(who, full)],
      ['a private session', () => requestPt(who)],
      ['a workshop', () => send('POST', '/me/checkout/workshop', who.headers, workshop)],
    ] as const) {
      const res = await attempt()
      assert.equal(res.status, 409, `${what}: ${JSON.stringify(res.body)}`)
      assert.equal(res.body.error, 'booking_banned', what)
      assert.equal(res.body.banned_until, until, what)
    }

    // The ban, and nothing else, was in the way.
    assert.equal((await lift(who)).status, 200)
    assert.equal((await book(who, open)).status, 201)
    assert.equal((await joinLine(who, full)).status, 201)
    assert.notEqual((await requestPt(who)).body.error, 'booking_banned')
    assert.equal((await send('POST', '/me/checkout/workshop', who.headers, workshop)).status, 201)
  })

  test('CUS-39 a banned member keeps their account: they sign in, keep and cancel what they booked, and staff can still book them', async () => {
    const who = await member()
    const held = await booked(who, await addClass())
    const until = await banned(who)

    const me = await send('GET', '/me', who.headers)
    assert.equal(me.status, 200)
    assert.equal(me.body.booking_banned_until, until)
    assert.ok(!JSON.stringify(me.body).includes('reason'), 'the reason is staff’s')

    const upcoming = await send('GET', '/me/bookings/upcoming', who.headers)
    assert.deepEqual(upcoming.body.bookings.map((b: { booking_id: string }) => b.booking_id), [held], 'the booking stands')
    const cancelled = await send('DELETE', `/me/bookings/${held}`, who.headers)
    assert.equal(cancelled.body.refund_outcome, 'credit_returned')

    const byStaff = await send('POST', `/portal/admin/schedule/classes/${await addClass()}/bookings`, one.admin.headers, {
      client_id: who.clientId,
    })
    assert.equal(byStaff.status, 201, JSON.stringify(byStaff.body))
  })

  test('CUS-40 a freed seat passes over a member banned while waiting, who keeps their place and is promoted once the ban is over', async () => {
    const classId = await addClass()
    const seatOf = await member()
    const seat = await booked(seatOf, classId)
    const [waiting, next] = [await member(), await member()]
    const entry = await joinLine(waiting, classId)
    assert.equal(entry.status, 201)
    assert.equal((await joinLine(next, classId)).status, 201)
    await banned(waiting, 1)

    assert.equal((await send('DELETE', `/me/bookings/${seat}`, seatOf.headers)).status, 200)
    const nextBooking = (await send('GET', '/me/bookings/upcoming', next.headers)).body.bookings
    assert.equal(nextBooking.length, 1, 'the seat went to the next in line')
    const line = await send('GET', '/me/waitlist', waiting.headers)
    assert.deepEqual(line.body.entries.map((e: { id: string }) => e.id), [entry.body.entry_id], 'still in line')

    harness.clock.advance(DAY + HOUR)
    assert.equal((await send('DELETE', `/me/bookings/${nextBooking[0].booking_id}`, next.headers)).status, 200)
    assert.equal((await send('GET', '/me/bookings/upcoming', waiting.headers)).body.bookings.length, 1)
  })

  test('CUS-41 a ban ends by itself that many days on at the same time of day, and banning again counts from now', async () => {
    const who = await member()
    const { plusCalendarDays } = await import('../lib/studio-time')
    const at = new Date()
    harness.clock.set(at)
    assert.equal(await banned(who, 1), plusCalendarDays(one.timezone, at, 1).toISOString())
    const until = new Date(await banned(who, 2))
    assert.equal(until.toISOString(), plusCalendarDays(one.timezone, at, 2).toISOString(), 'the new length replaces the old')

    const classId = await addClass()
    harness.clock.set(new Date(until.getTime() - 1))
    assert.equal((await book(who, classId)).body.error, 'booking_banned')
    harness.clock.set(until)
    assert.equal((await send('GET', '/me', who.headers)).body.booking_banned_until, null)
    const profile = await send('GET', `/portal/admin/clients/${who.clientId}`, one.admin.headers)
    assert.equal(profile.body.booking_ban, null)
    await booked(who, classId)
  })

  test('CUS-42 only this studio’s Admin bans a member, for 1 to 365 whole days, and each ban and lift is audited once with its reason', async () => {
    const who = await member()
    for (const body of [{}, { days: 0 }, { days: -1 }, { days: 1.5 }, { days: 366 }, { days: '7' }]) {
      const res = await ban(who, body)
      assert.equal(res.status, 400, JSON.stringify(body))
      assert.equal(res.body.message, 'Choose a whole number of days, from 1 to 365.')
    }
    assert.equal((await ban(who, { days: 7 }, one.instructor)).status, 403)
    assert.equal((await ban(who, { days: 7 }, adminTwo)).status, 404)
    assert.equal((await lift(who)).status, 200, 'lifting no ban changes nothing')
    assert.deepEqual(await auditOf(who), [])

    const res = await ban(who, { days: 7, reason: '  Third late cancel  ' })
    assert.equal(res.body.booking_ban.reason, 'Third late cancel')
    assert.equal((await lift(who)).body.booking_ban, null)
    const entries = await auditOf(who)
    assert.deepEqual(entries.map(e => [e.action, e.actorStaffId]), [
      ['client_booking_banned', one.admin.id],
      ['client_booking_ban_lifted', one.admin.id],
    ])
    assert.deepEqual((entries[0]!.payload as { to: unknown }).to, { banned_until: res.body.booking_ban.until, reason: 'Third late cancel' })

    assert.equal((await send('DELETE', `/portal/admin/clients/${who.clientId}`, one.admin.headers)).status, 200)
    const blocked = await ban(who, { days: 7 })
    assert.deepEqual([blocked.status, blocked.body.error], [409, 'client_blocked'])
  })
})
