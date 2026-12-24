import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, afterEach, before, describe, test } from 'node:test'
import { and, eq, sql } from 'drizzle-orm'
import postgres from 'postgres'
import { integrationTestsEnabled, inTenantContext, SKIP_REASON, startTestApp, TEST_DATABASE_URL, type TestApp } from './harness'
import { classPassEmail, newReservationId, type ClassPassEmailOptions } from './classpass-email'
import type { MailTransport, OutboundMessage } from '../lib/mailer'
import type { InboundEmail } from '../services/classpass/receive'

const run = Date.now().toString(36)
const DOMAIN = `${run}.classpass-waitlist.test`
// Not ending in "Flow" / "Bundle": isolation.test.ts purges by those suffixes.
const STRETCH = `Waitlist Stretch ${run}`
const LOCATION = `ClassPass waitlist room ${run}`
const OTHER_LOCATION = `ClassPass waitlist annex ${run}`
/** What ClassPass calls each Location in its emails. */
const CLASSPASS_LOCATION = `Northwind-Waitlist ${run}`
const CLASSPASS_OTHER = `Northwind-Annex ${run}`
const MINUTE = 60 * 1000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

/**
 * ClassPass on a full class: a ClassPass booking that finds every Online and
 * Buffer seat taken goes onto the class's waiting list as a ClassPass waiting
 * entry, whatever the line's own join rules say, and becomes a ClassPass
 * booking when it gets a seat. A cancellation withdraws it; creating a class
 * re-runs ClassPass review at its Location.
 *
 * Driven through the one import entry point (`receiveClassPassEmail`) and read
 * back through the portal over HTTP.
 */
describe('ClassPass on a full class', { skip: integrationTestsEnabled ? false : SKIP_REASON }, () => {
  let harness!: TestApp
  let schema!: typeof import('../db/schema')
  let receiveSvc!: typeof import('../services/classpass/receive')

  type Staff = { id: string; email: string; headers: Record<string, string> }
  type Studio = {
    id: string
    slug: string
    timezone: string
    locationId: string
    otherLocationId: string
    roomId: string
    otherRoomId: string
    classTypeId: string
    admin: Staff
    instructor: Staff
  }

  let one!: Studio
  let two!: Studio

  const sent: OutboundMessage[] = []
  const recording: MailTransport = {
    name: 'null',
    async send(message) {
      sent.push(message)
      return { messageId: `classpass-waitlist-${sent.length}`, response: 'recorded' }
    },
  }
  let restoreMail: () => void = () => {}
  const keptIds: string[] = []
  const classTypeIds: string[] = []

  const emailFor = (name: string) => `${name}@${DOMAIN}`
  const json = { 'Content-Type': 'application/json' }
  const shifted = (from: Date, ms: number) => new Date(from.getTime() + ms)
  /**
   * A whole minute about a week out, a few hours apart per call, so no two tests
   * share a start. Never 23:30 in the studio: an hour-long class there ends the
   * next day, which a series, timed by the clock on one day, is right to refuse.
   */
  let slot = 0
  const nextStart = (): Date => {
    const at = new Date(Math.floor((Date.now() + 8 * DAY) / HOUR) * HOUR + slot++ * 3 * HOUR + 30 * MINUTE)
    return localParts(at, one.timezone).time.startsWith('23') ? nextStart() : at
  }

  async function expectStatus(res: Response, status: number): Promise<Record<string, any>> {
    const text = await res.text()
    assert.equal(res.status, status, text)
    return text ? (JSON.parse(text) as Record<string, any>) : {}
  }

  const api = (path: string, headers: Record<string, string>, method = 'GET', body?: unknown) =>
    harness.app.request(`/api/v1${path}`, {
      method,
      headers: { ...headers, ...(body === undefined ? {} : json) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })

  /** The date and time as ClassPass writes them, in the studio's own timezone. */
  function classPassWhen(at: Date, timezone: string): { date: string; time: string } {
    const plain = (s: string) => s.replace(/\s/g, ' ')
    const date = new Intl.DateTimeFormat('en-US', { timeZone: timezone, month: 'short', day: 'numeric', year: 'numeric' }).format(at)
    const time = new Intl.DateTimeFormat('en-US', { timeZone: timezone, hour: 'numeric', minute: '2-digit', hour12: true }).format(at)
    return { date: plain(date), time: plain(time) }
  }

  /** `YYYY-MM-DD` and `HH:MM` on the studio's clock. */
  function localParts(at: Date, timezone: string): { date: string; time: string } {
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat('en-CA', {
        timeZone: timezone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
      })
        .formatToParts(at)
        .map(p => [p.type, p.value]),
    )
    return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}` }
  }

  /* ── fixtures ───────────────────────────────────────────────────────── */

  async function staffAt(tenant: { id: string; slug: string }, name: string, role: 'admin' | 'instructor'): Promise<Staff> {
    const email = emailFor(`${name}-${tenant.slug}`)
    const headers = await harness.signInAs('staff', email, tenant)
    const [user] = await harness.db
      .select({ id: schema.staffAuthUsers.id })
      .from(schema.staffAuthUsers)
      .where(eq(schema.staffAuthUsers.email, email))
    const [row] = await harness.db
      .insert(schema.staffUsers)
      .values({ tenantId: tenant.id, email, name, role, status: 'active', authUserId: user!.id })
      .returning({ id: schema.staffUsers.id })
    if (role === 'instructor') {
      await harness.db.insert(schema.instructors).values({ tenantId: tenant.id, staffUserId: row!.id })
    }
    return { id: row!.id, email, headers }
  }

  async function studio(tenant: { id: string; slug: string }): Promise<Studio> {
    const [t] = await harness.db.select({ timezone: schema.tenants.timezone }).from(schema.tenants).where(eq(schema.tenants.id, tenant.id))
    const [location, other] = await harness.db
      .insert(schema.locations)
      .values([
        { tenantId: tenant.id, name: LOCATION },
        { tenantId: tenant.id, name: OTHER_LOCATION },
      ])
      .returning({ id: schema.locations.id })
    const [room, otherRoom] = await harness.db
      .insert(schema.rooms)
      .values([
        { tenantId: tenant.id, locationId: location!.id, name: `${LOCATION} A`, capacity: 20 },
        { tenantId: tenant.id, locationId: other!.id, name: `${OTHER_LOCATION} A`, capacity: 20 },
      ])
      .returning({ id: schema.rooms.id })
    const [type] = await harness.db
      .insert(schema.classTypes)
      .values({ tenantId: tenant.id, name: STRETCH })
      .returning({ id: schema.classTypes.id })
    classTypeIds.push(type!.id)
    const admin = await staffAt(tenant, 'admin', 'admin')
    for (const [name, id] of [
      [CLASSPASS_LOCATION, location!.id],
      [CLASSPASS_OTHER, other!.id],
    ] as const) {
      await expectStatus(await api('/portal/admin/classpass/locations', admin.headers, 'POST', { location_name: name, location_id: id }), 201)
    }
    await expectStatus(await api('/portal/admin/classpass', admin.headers, 'PATCH', { enabled: true }), 200)
    return {
      ...tenant,
      timezone: t!.timezone,
      locationId: location!.id,
      otherLocationId: other!.id,
      roomId: room!.id,
      otherRoomId: otherRoom!.id,
      classTypeId: type!.id,
      admin,
      instructor: await staffAt(tenant, 'instructor', 'instructor'),
    }
  }

  async function addClass(
    at: Studio,
    startsAt: Date,
    options: { capacityOnline?: number; capacityBuffer?: number; capacityWaitlist?: number } = {},
  ): Promise<string> {
    const [row] = await harness.db
      .insert(schema.classes)
      .values({
        tenantId: at.id,
        classTypeId: at.classTypeId,
        mainInstructorId: at.instructor.id,
        locationId: at.locationId,
        startsAt,
        endsAt: shifted(startsAt, HOUR),
        capacityOnline: options.capacityOnline ?? 1,
        capacityBuffer: options.capacityBuffer ?? 0,
        capacityWaitlist: options.capacityWaitlist ?? 0,
        creditCost: 1,
        createdByStaffId: at.instructor.id,
      })
      .returning({ id: schema.classes.id })
    return row!.id
  }

  type Booked = { reservationId: string; email: string; name: string; outcome: string; bookingId: string | null; id: string }

  /** A ClassPass booking email for `name` on the class at `startsAt`, received now. */
  async function classPass(at: Studio, startsAt: Date, name: string, options: ClassPassEmailOptions = {}): Promise<Booked> {
    const reservationId = options.reservationId ?? newReservationId()
    const email = emailFor(`${name}-${at.slug}`)
    const result = await receive(
      at,
      classPassEmail({
        className: STRETCH,
        location: CLASSPASS_LOCATION,
        ...classPassWhen(startsAt, at.timezone),
        memberName: name,
        memberEmail: email,
        ...options,
        reservationId,
      }),
    )
    return { reservationId, email, name, outcome: result.outcome, bookingId: result.bookingId, id: result.id }
  }

  async function cancelOnClassPass(at: Studio, reservationId: string) {
    return receive(at, classPassEmail({ kind: 'cancellation', reservationId }))
  }

  async function receive(at: Studio, email: InboundEmail) {
    const result = await receiveSvc.receiveClassPassEmail(at.id, email)
    keptIds.push(result.id)
    return result
  }

  /* ── reading ────────────────────────────────────────────────────────── */

  const detail = async (at: Studio, classId: string) =>
    expectStatus(await api(`/portal/admin/schedule/classes/${classId}`, at.admin.headers), 200)

  const listed = async (at: Studio, range: 'upcoming' | 'past') =>
    (await expectStatus(await api(`/portal/admin/classpass/bookings?range=${range}`, at.admin.headers), 200))
      .bookings as Record<string, any>[]

  const reviewItems = async (at: Studio) =>
    (await expectStatus(await api('/portal/admin/classpass/review', at.admin.headers), 200)).items as Record<string, any>[]

  async function entryFor(at: Studio, reservationId: string) {
    const [row] = await harness.db
      .select()
      .from(schema.waitlistEntries)
      .where(and(eq(schema.waitlistEntries.tenantId, at.id), eq(schema.waitlistEntries.classpassReservationId, reservationId)))
    return row
  }

  async function bookingFor(at: Studio, reservationId: string) {
    const [row] = await harness.db
      .select()
      .from(schema.bookings)
      .where(and(eq(schema.bookings.tenantId, at.id), eq(schema.bookings.classpassReservationId, reservationId)))
    return row
  }

  /** The class full: one ClassPass booking in its one Online seat. */
  async function fullClass(at: Studio, options: Parameters<typeof addClass>[2] = {}) {
    const startsAt = nextStart()
    const classId = await addClass(at, startsAt, options)
    const seated = await classPass(at, startsAt, `seated-${randomUUID().slice(0, 6)}`)
    assert.equal(seated.outcome, 'imported')
    return { startsAt, classId, seated }
  }

  before(async () => {
    harness = await startTestApp()
    schema = await import('../db/schema')
    receiveSvc = inTenantContext(await import('../services/classpass/receive'))
    restoreMail = (await import('../lib/mailer')).useTransport(recording)
    one = await studio(harness.tenants.one)
    two = await studio(harness.tenants.two)
  })

  afterEach(() => harness?.clock.reset())

  after(async () => {
    restoreMail()
    if (!harness) return
    harness.clock.reset()
    const ours = `%@${DOMAIN}`
    const clients = sql`SELECT id FROM clients WHERE email LIKE ${ours}`
    const staff = sql`SELECT id FROM staff_users WHERE email LIKE ${ours}`
    const types = classTypeIds.length ? sql.join(classTypeIds.map(id => sql`${id}::uuid`), sql`, `) : sql`NULL`
    const ourClasses = sql`SELECT id FROM classes WHERE class_type_id IN (${types})`
    await harness.db.execute(sql`DELETE FROM classpass_inbound_emails WHERE member_email LIKE ${ours} OR client_id IN (${clients})`)
    for (const id of keptIds) await harness.db.execute(sql`DELETE FROM classpass_inbound_emails WHERE id = ${id}`)
    await harness.db.execute(sql`DELETE FROM classpass_location_mappings WHERE location_id IN (SELECT id FROM locations WHERE name IN (${LOCATION}, ${OTHER_LOCATION}))`)
    await harness.db.execute(sql`UPDATE classpass_settings SET enabled = false WHERE tenant_id IN (${one.id}, ${two.id})`)
    await harness.db.execute(sql`DELETE FROM email_log WHERE recipient_email LIKE ${ours}`)
    await harness.db.execute(sql`DELETE FROM audit_log WHERE actor_staff_id IN (${staff})`)
    await harness.db.execute(sql`DELETE FROM waitlist_entries WHERE class_id IN (${ourClasses})`)
    await harness.db.execute(sql`DELETE FROM cancellations WHERE client_id IN (${clients})`)
    await harness.db.execute(sql`DELETE FROM credit_movements WHERE client_id IN (${clients})`)
    await harness.db.execute(sql`DELETE FROM bookings WHERE class_id IN (${ourClasses})`)
    await harness.db.execute(sql`DELETE FROM client_packages WHERE client_id IN (${clients})`)
    await harness.db.execute(sql`DELETE FROM clients WHERE email LIKE ${ours}`)
    await harness.db.execute(sql`DELETE FROM class_supporting_instructors WHERE class_id IN (${ourClasses})`)
    await harness.db.execute(sql`DELETE FROM classes WHERE id IN (${ourClasses})`)
    await harness.db.execute(sql`DELETE FROM class_series WHERE class_type_id IN (${types})`)
    await harness.db.execute(sql`DELETE FROM class_types WHERE name = ${STRETCH}`)
    await harness.db.execute(sql`DELETE FROM rooms WHERE location_id IN (SELECT id FROM locations WHERE name IN (${LOCATION}, ${OTHER_LOCATION}))`)
    await harness.db.execute(sql`DELETE FROM locations WHERE name IN (${LOCATION}, ${OTHER_LOCATION})`)
    await harness.db.execute(sql`DELETE FROM instructors WHERE staff_user_id IN (${staff})`)
    await harness.db.execute(sql`DELETE FROM auth_events WHERE actor_user_id IN (SELECT id FROM staff_auth_users WHERE email LIKE ${ours})`)
    await harness.db.execute(sql`DELETE FROM staff_users WHERE email LIKE ${ours}`)
    await harness.db.execute(sql`DELETE FROM client_auth_users WHERE email LIKE ${ours}`)
    await harness.db.execute(sql`DELETE FROM staff_auth_users WHERE email LIKE ${ours}`)
    await harness.close()
  })

  /* ── tests ──────────────────────────────────────────────────────────── */

  test('CPS-124 a ClassPass booking on a full class is a ClassPass waiting entry in its line, the email is waitlisted, and nobody is emailed', async () => {
    const { startsAt, classId } = await fullClass(one)
    sent.splice(0)

    const eve = await classPass(one, startsAt, 'eve-full')

    assert.deepEqual([eve.outcome, eve.bookingId], ['waitlisted', null])
    const entry = await entryFor(one, eve.reservationId)
    assert.ok(entry, 'a waiting entry holds the reservation')
    assert.equal(entry.status, 'waiting')
    assert.equal(entry.classId, classId)
    assert.equal(await bookingFor(one, eve.reservationId), undefined, 'no booking, and no Overbook seat')
    const d = await detail(one, classId)
    assert.equal((d.attendees as unknown[]).length, 1)
    assert.equal(d.overbook_used, 0)
    assert.deepEqual(sent.map(m => m.to), [], 'neither an Admin nor the member is emailed')
  })

  test("CPS-125 a ClassPass booking waits on a full class with the studio's waitlist off, inside the Cancellation Window and with no waitlist places, and the member holding no package", async () => {
    const [policy] = await harness.db
      .select({ hours: schema.globalPolicy.classWindowHours })
      .from(schema.globalPolicy)
      .where(eq(schema.globalPolicy.tenantId, one.id))
    assert.ok(policy && policy.hours > 0, 'the studio has a class Cancellation Window')
    // Inside the window: half of it before the start, on a whole minute.
    const startsAt = new Date(Math.ceil((Date.now() + (policy.hours * HOUR) / 2) / MINUTE) * MINUTE)
    const classId = await addClass(one, startsAt, { capacityWaitlist: 0 })
    assert.equal((await classPass(one, startsAt, `seated-${run}-125`)).outcome, 'imported')
    assert.equal((await detail(one, classId)).waitlist_enabled, false, "the studio's waitlist is off")

    const fay = await classPass(one, startsAt, 'fay-window')

    assert.equal(fay.outcome, 'waitlisted')
    assert.equal((await entryFor(one, fay.reservationId))?.status, 'waiting')
    const d = await detail(one, classId)
    assert.deepEqual((d.waitlist as Record<string, any>[]).map(w => w.source), ['classpass'])
  })

  test('CPS-126 a freed seat promotes a ClassPass waiting entry as a ClassPass booking: no package, no credits, no email, and New', async () => {
    const { startsAt, classId, seated } = await fullClass(one)
    const gus = await classPass(one, startsAt, 'gus-promoted')
    assert.equal(gus.outcome, 'waitlisted')
    sent.splice(0)

    assert.equal((await cancelOnClassPass(one, seated.reservationId)).outcome, 'cancelled')

    const booking = await bookingFor(one, gus.reservationId)
    assert.ok(booking, 'the reservation is now a booking')
    assert.equal(booking.classId, classId)
    assert.equal(booking.source, 'classpass')
    assert.equal(booking.state, 'confirmed')
    assert.equal(booking.seat, 'online')
    assert.equal(booking.clientPackageId, null)
    assert.equal(booking.creditsOrSessionsUsed, 0)
    assert.equal(booking.classpassConfirmedAt, null)
    const entry = await entryFor(one, gus.reservationId)
    assert.deepEqual([entry?.status, entry?.bookingId], ['promoted', booking.id])
    const movements = await harness.db.select().from(schema.creditMovements).where(eq(schema.creditMovements.clientId, booking.clientId))
    assert.deepEqual(movements, [])
    assert.deepEqual(sent.filter(m => m.to === gus.email).map(m => m.subject), [], 'the ClassPass member is not emailed')
    const row = (await listed(one, 'upcoming')).find(r => r.booking_id === booking.id)
    assert.ok(row, 'listed as a ClassPass booking')
    assert.equal(row.confirmed_at, null, 'New until an Admin confirms it')
  })

  test("CPS-127 staff's Add to class books a ClassPass waiting entry as a ClassPass booking, with no package and no email, and New", async () => {
    const { startsAt, classId } = await fullClass(one)
    const hal = await classPass(one, startsAt, 'hal-added')
    const entry = await entryFor(one, hal.reservationId)
    // A seat opens without a cancel: staff move the line by hand.
    await harness.db.update(schema.classes).set({ capacityOnline: 2 }).where(eq(schema.classes.id, classId))
    sent.splice(0)

    const res = await expectStatus(await api(`/portal/admin/schedule/classes/${classId}/waitlist/${entry!.id}/promote`, one.admin.headers, 'POST', {}), 201)

    const booking = await bookingFor(one, hal.reservationId)
    assert.ok(booking)
    assert.equal(res.booking_id, booking.id)
    assert.equal(booking.source, 'classpass')
    assert.equal(booking.seat, 'online')
    assert.equal(booking.clientPackageId, null)
    assert.equal(booking.creditsOrSessionsUsed, 0)
    assert.equal(booking.classpassConfirmedAt, null)
    assert.equal((await entryFor(one, hal.reservationId))?.status, 'promoted')
    assert.deepEqual(sent.filter(m => m.to === hal.email).map(m => m.subject), [])
    const d = await detail(one, classId)
    assert.ok((d.attendees as Record<string, any>[]).some(a => a.booking_id === booking.id && a.source === 'classpass'))
    assert.deepEqual(d.waitlist, [])
  })

  test('CPS-128 a ClassPass cancellation for a reservation still waiting withdraws the entry, and the email is cancelled', async () => {
    const { startsAt, classId } = await fullClass(one)
    const ida = await classPass(one, startsAt, 'ida-withdrawn')

    const result = await cancelOnClassPass(one, ida.reservationId)

    assert.deepEqual([result.outcome, result.bookingId], ['cancelled', null])
    const entry = await entryFor(one, ida.reservationId)
    assert.deepEqual([entry?.status, entry?.resolvedBy], ['withdrawn', 'client'])
    assert.deepEqual((await detail(one, classId)).waitlist, [])
    assert.equal((await listed(one, 'upcoming')).some(r => r.id === entry!.id), false, 'no longer waiting')
    assert.equal((await cancelOnClassPass(one, ida.reservationId)).outcome, 'noop', 'a second cancellation changes nothing')
  })

  test("CPS-129 staff's Book into a class from ClassPass review on a full class makes a ClassPass waiting entry and closes the item waitlisted", async () => {
    const { startsAt, classId } = await fullClass(one)
    const jo = await classPass(one, startsAt, 'jo-review', { location: `Northwind - Nowhere ${run}` })
    assert.equal(jo.outcome, 'review')

    const item = await expectStatus(await api(`/portal/admin/classpass/review/${jo.id}/book`, one.admin.headers, 'POST', { class_id: classId }), 200)

    assert.equal(item.outcome, 'waitlisted')
    assert.equal(item.booking_id, null)
    assert.equal(item.resolved_by_staff_id, one.admin.id)
    const entry = await entryFor(one, jo.reservationId)
    assert.deepEqual([entry?.status, entry?.classId], ['waiting', classId])
    assert.equal(await bookingFor(one, jo.reservationId), undefined)
    assert.equal((await reviewItems(one)).some(i => i.id === jo.id), false, 'closed')
  })

  test('CPS-130 creating a class re-runs ClassPass review at its Location: every open booking for that slot is booked, and another Location is left alone', async () => {
    const startsAt = nextStart()
    const kim = await classPass(one, startsAt, 'kim-rerun')
    const lou = await classPass(one, startsAt, 'lou-rerun')
    const max = await classPass(one, startsAt, 'max-elsewhere', { location: CLASSPASS_OTHER })
    for (const b of [kim, lou, max]) assert.equal(b.outcome, 'review')

    const created = await expectStatus(
      await api('/portal/admin/schedule/classes', one.admin.headers, 'POST', {
        class_type_id: one.classTypeId,
        main_instructor_id: one.instructor.id,
        location_id: one.locationId,
        room_id: one.roomId,
        starts_at: startsAt.toISOString(),
        ends_at: shifted(startsAt, HOUR).toISOString(),
        capacity_online: 10,
        credit_cost: 1,
      }),
      201,
    )

    const roster = (await detail(one, created.id)).attendees as Record<string, any>[]
    assert.deepEqual(
      roster.map(a => [a.client.name, a.source]).sort(),
      [
        ['kim-rerun', 'classpass'],
        ['lou-rerun', 'classpass'],
      ],
    )
    const kept = await harness.db
      .select()
      .from(schema.classpassInboundEmails)
      .where(sql`${schema.classpassInboundEmails.id} IN (${kim.id}, ${lou.id}, ${max.id})`)
    const byId = new Map(kept.map(k => [k.id, k]))
    for (const b of [kim, lou]) {
      assert.equal(byId.get(b.id)?.outcome, 'imported')
      assert.equal(byId.get(b.id)?.resolvedByStaffId, one.admin.id, 'closed in the creator\'s name')
    }
    assert.deepEqual([byId.get(max.id)?.outcome, byId.get(max.id)?.reviewReason, byId.get(max.id)?.resolvedAt], ['review', 'no_class', null])
  })

  test('CPS-131 creating a Class Series re-runs ClassPass review at its Location and books the open booking its class now matches', async () => {
    const startsAt = nextStart()
    const ned = await classPass(one, startsAt, 'ned-series')
    assert.equal(ned.outcome, 'review')
    const start = localParts(startsAt, one.timezone)
    const end = localParts(shifted(startsAt, HOUR), one.timezone)
    const weekday = ((new Date(`${start.date}T00:00:00Z`).getUTCDay() + 6) % 7) + 1

    const res = await expectStatus(
      await api('/portal/admin/schedule/series', one.admin.headers, 'POST', {
        class_type_id: one.classTypeId,
        main_instructor_id: one.instructor.id,
        location_id: one.locationId,
        room_id: one.roomId,
        weekday,
        start_time: start.time,
        end_time: end.time,
        capacity_online: 10,
        credit_cost: 1,
        first_date: start.date,
        last_date: start.date,
      }),
      201,
    )

    assert.equal((res.class_ids as string[]).length, 1)
    const booking = await bookingFor(one, ned.reservationId)
    assert.equal(booking?.classId, res.class_ids[0])
    const [kept] = await harness.db.select().from(schema.classpassInboundEmails).where(eq(schema.classpassInboundEmails.id, ned.id))
    assert.deepEqual([kept?.outcome, kept?.resolvedByStaffId], ['imported', one.admin.id])
  })

  test('CPS-132 the ClassPass bookings list shows a ClassPass waiting entry as a waitlist row with its place in line, and a promoted one only as its booking', async () => {
    const { startsAt, seated } = await fullClass(one)
    const oli = await classPass(one, startsAt, 'oli-first')
    // Second in line, though first by name.
    const pam = await classPass(one, startsAt, 'amy-second')
    const oliEntry = await entryFor(one, oli.reservationId)
    const pamEntry = await entryFor(one, pam.reservationId)

    const before = await listed(one, 'upcoming')
    assert.deepEqual(
      before.filter(r => [seated.bookingId, oliEntry!.id, pamEntry!.id].includes(r.id)).map(r => r.id),
      [seated.bookingId, oliEntry!.id, pamEntry!.id],
      'the seated booking, then the line in its order',
    )
    const oliRow = before.find(r => r.id === oliEntry!.id)
    assert.ok(oliRow, 'the waiting entry is listed')
    assert.deepEqual(
      {
        kind: oliRow.kind,
        booking_id: oliRow.booking_id,
        reservation_id: oliRow.reservation_id,
        state: oliRow.state,
        check_in_state: oliRow.check_in_state,
        seat: oliRow.seat,
        booked_at: oliRow.booked_at,
        confirmed_at: oliRow.confirmed_at,
        waitlist: oliRow.waitlist,
      },
      {
        kind: 'waitlist',
        booking_id: null,
        reservation_id: oli.reservationId,
        state: null,
        check_in_state: null,
        seat: null,
        booked_at: null,
        confirmed_at: null,
        waitlist: { status: 'waiting', position: 1 },
      },
    )
    assert.equal(oliRow.client.name, 'oli-first')
    assert.equal(oliRow.class.location_name, LOCATION)
    assert.deepEqual(before.find(r => r.id === pamEntry!.id)?.waitlist, { status: 'waiting', position: 2 })
    const seatedRow = before.find(r => r.booking_id === seated.bookingId)
    assert.deepEqual([seatedRow?.kind, seatedRow?.id, seatedRow?.waitlist], ['booking', seated.bookingId, null])

    await cancelOnClassPass(one, seated.reservationId)

    const after = await listed(one, 'upcoming')
    const booking = await bookingFor(one, oli.reservationId)
    assert.deepEqual(
      after.filter(r => r.reservation_id === oli.reservationId).map(r => [r.kind, r.booking_id]),
      [['booking', booking!.id]],
      'listed once, as the booking',
    )
    assert.deepEqual(after.find(r => r.id === pamEntry!.id)?.waitlist, { status: 'waiting', position: 1 })
  })

  test('CPS-133 the past week lists ClassPass waiting entries that never got a seat: expired once the class started, removed by staff', async () => {
    const { startsAt, classId } = await fullClass(one)
    const quinn = await classPass(one, startsAt, 'quinn-expired')
    const rae = await classPass(one, startsAt, 'rae-removed')
    const raeEntry = await entryFor(one, rae.reservationId)
    await expectStatus(await api(`/portal/admin/schedule/classes/${classId}/waitlist/${raeEntry!.id}`, one.admin.headers, 'DELETE'), 204)

    assert.equal((await listed(one, 'past')).some(r => r.reservation_id === quinn.reservationId), false, 'not past while the class is ahead')
    harness.clock.set(shifted(startsAt, 2 * HOUR))

    const past = await listed(one, 'past')
    assert.deepEqual(past.find(r => r.reservation_id === quinn.reservationId)?.waitlist, { status: 'expired', position: null })
    assert.deepEqual(past.find(r => r.reservation_id === rae.reservationId)?.waitlist, { status: 'removed', position: null })
    assert.equal((await listed(one, 'upcoming')).some(r => r.reservation_id === quinn.reservationId), false)
  })

  test("CPS-134 the class page's waitlist panel marks a ClassPass waiting entry classpass, paid by ClassPass, beside a member's own place in line", async () => {
    const { startsAt, classId } = await fullClass(one)
    const samEmail = emailFor(`sam-own-${one.slug}`)
    await harness.signInAs('client', samEmail, one)
    const [user] = await harness.db
      .select({ id: schema.clientAuthUsers.id })
      .from(schema.clientAuthUsers)
      .where(eq(schema.clientAuthUsers.email, samEmail))
    const [own] = await harness.db
      .insert(schema.clients)
      .values({ tenantId: one.id, email: samEmail, name: 'sam-own', phone: '+6580000000', authUserId: user!.id })
      .returning({ id: schema.clients.id })
    await harness.db.insert(schema.waitlistEntries).values({ tenantId: one.id, clientId: own!.id, classId, status: 'waiting' })
    const tia = await classPass(one, startsAt, 'tia-panel')
    assert.equal(tia.outcome, 'waitlisted')

    const rows = (await detail(one, classId)).waitlist as Record<string, any>[]

    assert.deepEqual(
      rows.map(r => [r.client.name, r.position, r.source, r.payment_status.status]),
      [
        ['sam-own', 1, 'member', 'cannot_pay'],
        ['tia-panel', 2, 'classpass', 'classpass'],
      ],
    )
    assert.deepEqual(rows[1]!.payment_status, { status: 'classpass' })
  })

  test('CPS-135 a ClassPass review item names the Location its ClassPass location maps to, and null when it is unmapped', async () => {
    const startsAt = nextStart()
    const mapped = await classPass(one, startsAt, 'uma-mapped')
    const unmapped = await classPass(one, startsAt, 'vic-unmapped', { location: `Northwind - Unknown ${run}` })

    const items = await reviewItems(one)

    assert.deepEqual(items.find(i => i.id === mapped.id)?.mapped_location, { id: one.locationId, name: LOCATION })
    assert.equal(items.find(i => i.id === unmapped.id)?.mapped_location, null)
  })

  test("CPS-136 staff cancelling a ClassPass booking from the class moves no credit, frees the seat and promotes the next ClassPass waiting entry", async () => {
    const { startsAt, classId, seated } = await fullClass(one)
    const wes = await classPass(one, startsAt, 'wes-next')

    const res = await expectStatus(await api(`/portal/admin/bookings/${seated.bookingId}/cancel`, one.admin.headers, 'POST', { credit: 'return' }), 200)

    assert.deepEqual([res.refund_outcome, res.refund_fired], ['n_a', false])
    const cancelled = await bookingFor(one, seated.reservationId)
    assert.equal(cancelled?.state, 'cancelled')
    const movements = await harness.db.select().from(schema.creditMovements).where(eq(schema.creditMovements.clientId, cancelled!.clientId))
    assert.deepEqual(movements, [])
    const promoted = await bookingFor(one, wes.reservationId)
    assert.deepEqual([promoted?.state, promoted?.source, promoted?.seat], ['confirmed', 'classpass', 'online'])
    const d = await detail(one, classId)
    assert.deepEqual((d.attendees as Record<string, any>[]).map(a => a.booking_id), [promoted!.id])
  })

  test('CPS-137 another studio sees none of a studio\'s ClassPass waiting entries, and cannot promote or cancel them', async () => {
    const { startsAt, classId } = await fullClass(one)
    const xia = await classPass(one, startsAt, 'xia-private')
    const entry = await entryFor(one, xia.reservationId)

    assert.equal((await listed(two, 'upcoming')).some(r => r.id === entry!.id || r.reservation_id === xia.reservationId), false)
    assert.equal((await api(`/portal/admin/schedule/classes/${classId}`, two.admin.headers)).status, 404)
    assert.equal(
      (await api(`/portal/admin/schedule/classes/${classId}/waitlist/${entry!.id}/promote`, two.admin.headers, 'POST', {})).status,
      404,
    )
    assert.equal((await cancelOnClassPass(two, xia.reservationId)).outcome, 'noop')
    assert.equal((await entryFor(one, xia.reservationId))?.status, 'waiting')
  })

  test('CPS-138 the same ClassPass booking for a full class arriving twice waits once; the second is no change', async () => {
    const { startsAt, classId } = await fullClass(one)
    const yan = await classPass(one, startsAt, 'yan-twice')

    const again = await classPass(one, startsAt, 'yan-twice', { reservationId: yan.reservationId })

    assert.deepEqual([yan.outcome, again.outcome], ['waitlisted', 'noop'])
    assert.equal(((await detail(one, classId)).waitlist as unknown[]).length, 1)
  })

  /** An Admin creating a class at the mapped Location, through the portal. */
  async function createClass(at: Studio, startsAt: Date): Promise<string> {
    const created = await expectStatus(
      await api('/portal/admin/schedule/classes', at.admin.headers, 'POST', {
        class_type_id: at.classTypeId,
        main_instructor_id: at.instructor.id,
        location_id: at.locationId,
        room_id: at.roomId,
        starts_at: startsAt.toISOString(),
        ends_at: shifted(startsAt, HOUR).toISOString(),
        capacity_online: 10,
        credit_cost: 1,
      }),
      201,
    )
    return created.id as string
  }

  async function keptEmail(id: string) {
    const [row] = await harness.db.select().from(schema.classpassInboundEmails).where(eq(schema.classpassInboundEmails.id, id))
    assert.ok(row, `no kept email ${id}`)
    return row
  }

  const attendeesOf = async (at: Studio, classId: string) => (await detail(at, classId)).attendees as Record<string, any>[]

  test('CPS-139 a ClassPass cancellation for a booking still open in review closes the item, by nobody, and creating the class later does not book the member', async () => {
    const startsAt = nextStart()
    const zoe = await classPass(one, startsAt, 'zoe-cancelled')
    assert.equal(zoe.outcome, 'review')

    const result = await cancelOnClassPass(one, zoe.reservationId)

    assert.deepEqual([result.outcome, result.bookingId], ['cancelled', null])
    const item = await keptEmail(zoe.id)
    assert.deepEqual([item.outcome, item.reviewReason, item.resolvedByStaffId], ['noop', null, null])
    assert.ok(item.resolvedAt, 'the item is closed')
    assert.equal((await reviewItems(one)).some(i => i.id === zoe.id), false)
    const classId = await createClass(one, startsAt)
    assert.deepEqual(await attendeesOf(one, classId), [])
    assert.equal((await cancelOnClassPass(one, zoe.reservationId)).outcome, 'noop', 'a second cancellation changes nothing')
  })

  test('CPS-150 a review item whose cancellation was kept earlier as no change is closed, not booked, when its class is created or its location mapped; an Admin picking a class still books one', async () => {
    const startsAt = nextStart()
    const elsewhere = `Northwind-Cancelled ${run}`
    const cancelledFirst = async (name: string, options: ClassPassEmailOptions = {}) => {
      const reservationId = newReservationId()
      assert.equal((await cancelOnClassPass(one, reservationId)).outcome, 'noop')
      const item = await classPass(one, startsAt, name, { ...options, reservationId })
      assert.equal(item.outcome, 'review')
      return item
    }
    const created = await cancelledFirst('abe-created')
    const mapped = await cancelledFirst('bea-mapped', { location: elsewhere })
    const picked = await cancelledFirst('cal-picked', { location: `Northwind - Nowhere ${run}` })

    const classId = await createClass(one, startsAt)
    await expectStatus(
      await api('/portal/admin/classpass/locations', one.admin.headers, 'POST', { location_name: elsewhere, location_id: one.locationId }),
      201,
    )

    assert.deepEqual(await attendeesOf(one, classId), [])
    for (const b of [created, mapped]) {
      const item = await keptEmail(b.id)
      assert.deepEqual([item.outcome, item.resolvedByStaffId], ['noop', null])
      assert.ok(item.resolvedAt, 'closed')
    }
    await expectStatus(await api(`/portal/admin/classpass/review/${picked.id}/book`, one.admin.headers, 'POST', { class_id: classId }), 200)
    assert.deepEqual((await attendeesOf(one, classId)).map(a => a.client.name), ['cal-picked'])
  })

  test('CPS-151 a ClassPass cancellation that arrives while its waiting entry is being promoted cancels the booking the promotion made', async () => {
    const { startsAt, classId } = await fullClass(one)
    const dan = await classPass(one, startsAt, 'dan-promoting')
    const entry = await entryFor(one, dan.reservationId)
    await harness.db.update(schema.classes).set({ capacityOnline: 2 }).where(eq(schema.classes.id, classId))

    // The class held, so the promotion queues on it first and the cancellation,
    // having read the entry as waiting, queues behind.
    const holder = postgres(TEST_DATABASE_URL!, { max: 1 })
    let letGo!: () => void
    const released = new Promise<void>(resolve => (letGo = resolve))
    let locked!: () => void
    const held = new Promise<void>(resolve => (locked = resolve))
    const holding = holder.begin(async tx => {
      await tx`SELECT id FROM classes WHERE id = ${classId} FOR UPDATE`
      locked()
      await released
    })
    try {
      await Promise.race([held, holding])
      const promoting = Promise.resolve(
        api(`/portal/admin/schedule/classes/${classId}/waitlist/${entry!.id}/promote`, one.admin.headers, 'POST', {}),
      )
      await untilLockWaiters(1)
      const cancelling = cancelOnClassPass(one, dan.reservationId)
      await untilLockWaiters(2)
      letGo()
      const [promoted, cancelled] = await Promise.all([promoting, cancelling])

      await expectStatus(promoted, 201)
      const booking = await bookingFor(one, dan.reservationId)
      assert.deepEqual([cancelled.outcome, cancelled.bookingId], ['cancelled', booking?.id])
      assert.equal(booking?.state, 'cancelled')
    } finally {
      letGo()
      await holding.finally(() => holder.end({ timeout: 5 }))
    }
  })

  test('CPS-164 a ClassPass cancellation that arrives while its dismissed booking is being restored cancels the booking the restore made', async () => {
    const startsAt = nextStart()
    const kim = await classPass(one, startsAt, 'kim-restoring')
    assert.equal(kim.outcome, 'review')
    await expectStatus(await api(`/portal/admin/classpass/review/${kim.id}/dismiss`, one.admin.headers, 'POST', {}), 200)
    const classId = await addClass(one, startsAt)

    // The class held, so the restore stops part-way, its item reopened but not committed.
    const holder = postgres(TEST_DATABASE_URL!, { max: 1 })
    let letGo!: () => void
    const released = new Promise<void>(resolve => (letGo = resolve))
    let locked!: () => void
    const held = new Promise<void>(resolve => (locked = resolve))
    const holding = holder.begin(async tx => {
      await tx`SELECT id FROM classes WHERE id = ${classId} FOR UPDATE`
      locked()
      await released
    })
    try {
      await Promise.race([held, holding])
      const restoring = Promise.resolve(api(`/portal/admin/classpass/review/${kim.id}/restore`, one.admin.headers, 'POST', {}))
      await untilLockWaiters(1)
      const cancelling = cancelOnClassPass(one, kim.reservationId)
      await untilLockWaiters(2)
      letGo()
      const [restored, cancelled] = await Promise.all([restoring, cancelling])

      assert.equal((await expectStatus(restored, 200)).outcome, 'imported')
      const booking = await bookingFor(one, kim.reservationId)
      assert.deepEqual([cancelled.outcome, cancelled.bookingId], ['cancelled', booking?.id])
      assert.equal(booking?.state, 'cancelled')
    } finally {
      letGo()
      await holding.finally(() => holder.end({ timeout: 5 }))
    }
  })

  async function untilLockWaiters(n: number) {
    const deadline = Date.now() + 10_000
    for (;;) {
      const [row] = (await harness.db.execute(sql`
        SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock' AND wait_event IN ('transactionid', 'tuple')`)) as unknown as { n: number }[]
      if (Number(row?.n ?? 0) >= n) return
      assert.ok(Date.now() < deadline, `fewer than ${n} requests queued on the class`)
      await new Promise(resolve => setTimeout(resolve, 20))
    }
  }

  test('CPS-152 a repeat booking email does not queue again a member staff removed or ClassPass cancelled, while an Admin picking the class does', async () => {
    const { startsAt, classId } = await fullClass(one)
    const reservationId = newReservationId()
    const open = await classPass(one, startsAt, 'eli-removed', { reservationId, location: `Northwind - Nowhere ${run}` })
    const eli = await classPass(one, startsAt, 'eli-removed', { reservationId })
    const flo = await classPass(one, startsAt, 'flo-withdrawn')
    assert.deepEqual([open.outcome, eli.outcome, flo.outcome], ['review', 'waitlisted', 'waitlisted'])
    const entry = await entryFor(one, reservationId)
    await expectStatus(await api(`/portal/admin/schedule/classes/${classId}/waitlist/${entry!.id}`, one.admin.headers, 'DELETE'), 204)
    assert.equal((await cancelOnClassPass(one, flo.reservationId)).outcome, 'cancelled')

    const again = [
      await classPass(one, startsAt, 'eli-removed', { reservationId }),
      await classPass(one, startsAt, 'flo-withdrawn', { reservationId: flo.reservationId }),
    ]

    assert.deepEqual(again.map(a => a.outcome), ['noop', 'noop'])
    assert.deepEqual((await detail(one, classId)).waitlist, [])

    const item = await expectStatus(await api(`/portal/admin/classpass/review/${open.id}/book`, one.admin.headers, 'POST', { class_id: classId }), 200)
    assert.equal(item.outcome, 'waitlisted')
    assert.deepEqual(((await detail(one, classId)).waitlist as Record<string, any>[]).map(w => w.client.name), ['eli-removed'])
  })

  test('CPS-153 creating a class while the ClassPass import is off books nothing from review', async () => {
    const startsAt = nextStart()
    const gia = await classPass(one, startsAt, 'gia-off')
    await expectStatus(await api('/portal/admin/classpass', one.admin.headers, 'PATCH', { enabled: false }), 200)
    try {
      const classId = await createClass(one, startsAt)

      assert.deepEqual(await attendeesOf(one, classId), [])
      const item = await keptEmail(gia.id)
      assert.deepEqual([item.outcome, item.reviewReason, item.resolvedAt], ['review', 'no_class', null])
    } finally {
      await expectStatus(await api('/portal/admin/classpass', one.admin.headers, 'PATCH', { enabled: true }), 200)
    }
  })

  test('CPS-154 creating a class tries again only the review items for its start on the studio clock, even where the stored instant is an hour off or missing', async () => {
    const startsAt = nextStart()
    const hourOff = await classPass(one, startsAt, 'hal-hour-off')
    const unstored = await classPass(one, startsAt, 'ivy-unstored')
    const other = await classPass(one, nextStart(), 'jon-other-start')
    const store = (id: string, values: Partial<typeof schema.classpassInboundEmails.$inferInsert>) =>
      harness.db.update(schema.classpassInboundEmails).set(values).where(eq(schema.classpassInboundEmails.id, id))
    // As when daylight saving repeats the hour, and as when placing it failed.
    await store(hourOff.id, { startsAt: shifted(startsAt, -HOUR) })
    await store(unstored.id, { startsAt: null, reviewReason: 'import_error' })
    // A reason trying it again would replace with `no_class`.
    await store(other.id, { reviewReason: 'ambiguous_class' })

    const classId = await createClass(one, startsAt)

    assert.deepEqual((await attendeesOf(one, classId)).map(a => a.client.name).sort(), ['hal-hour-off', 'ivy-unstored'])
    const left = await keptEmail(other.id)
    assert.deepEqual([left.outcome, left.reviewReason, left.resolvedAt], ['review', 'ambiguous_class', null], 'not tried again')
  })
})
