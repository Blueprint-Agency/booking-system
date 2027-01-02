import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import { and, eq, sql, inArray } from 'drizzle-orm'
import { inTenantContext, integrationTestsEnabled, SKIP_REASON, startTestApp, type TestApp } from './harness'

const run = Date.now().toString(36)
const DOMAIN = `${run}.edit-times.test`
// Not ending in "Flow" / "Bundle": isolation.test.ts purges by those suffixes.
const TAG = `Edit times ${run}`
const CLASS_TYPE_NAME = `${TAG} class type`
const PACKAGE_NAME = `${TAG} pass`
const MINUTE = 60 * 1000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const YEAR = 365 * DAY

/**
 * An Admin's edit of a class's times over HTTP.
 *
 * Once a class has started only who taught it can be changed, its
 * bookings are spent and its Instructor Pay is owed. So an edit that gives an
 * upcoming class a start that has already passed would turn a class that never
 * ran into one that did, with nothing left to undo it: it is refused, and so is
 * an end at or before the start.
 *
 * Fixtures — the class, a member's bundle, staff rows — are written directly;
 * every rule under test runs behind a route.
 */
describe('editing a class’s times over HTTP', { skip: integrationTestsEnabled ? false : SKIP_REASON }, () => {
  let harness!: TestApp
  let schema!: typeof import('../db/schema')
  let classPackagesSvc!: typeof import('../services/packages/class-packages')
  let purchaseSvc!: typeof import('../services/packages/purchase')

  type Headers = Record<string, string>
  type Reply = { status: number; body: any }
  type Staff = { id: string; headers: Headers }

  let tenant!: { id: string; slug: string }
  let admin!: Staff
  let instructor!: Staff
  let locationId!: string
  let roomId!: string
  let classTypeId!: string
  let classPackageId!: string

  const emailFor = (name: string) => `${name}-${tenant.slug}@${DOMAIN}`

  async function reply(res: Response): Promise<Reply> {
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : null }
  }

  const send = async (method: string, path: string, headers: Headers, body?: unknown) =>
    reply(
      await harness.app.request(`/api/v1${path}`, {
        method,
        headers: { ...headers, 'Content-Type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    )

  async function staff(name: string, role: 'admin' | 'instructor'): Promise<Staff> {
    const email = emailFor(name)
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
    return { id: row!.id, headers }
  }

  /** An hour-long class a week out, two credits a seat, Instructor Pay S$40. */
  async function addClass(): Promise<{ id: string; startsAt: Date; endsAt: Date }> {
    const startsAt = new Date(Math.floor((Date.now() + 7 * DAY) / MINUTE) * MINUTE)
    const endsAt = new Date(startsAt.getTime() + HOUR)
    const [row] = await harness.db
      .insert(schema.classes)
      .values({
        tenantId: tenant.id,
        classTypeId,
        mainInstructorId: instructor.id,
        locationId,
        roomId,
        startsAt,
        endsAt,
        capacityOnline: 10,
        creditCost: 2,
        instructorPaySgd: '40.00',
        createdByStaffId: admin.id,
      })
      .returning({ id: schema.classes.id })
    return { id: row!.id, startsAt, endsAt }
  }

  let memberSeq = 0
  /** A member signed in at the studio, holding a five-credit bundle. */
  async function member(): Promise<{ clientId: string; headers: Headers }> {
    const name = `member${++memberSeq}`
    const email = emailFor(name)
    const headers = await harness.signInAs('client', email, tenant)
    const [user] = await harness.db
      .select({ id: schema.clientAuthUsers.id })
      .from(schema.clientAuthUsers)
      .where(eq(schema.clientAuthUsers.email, email))
    const [client] = await harness.db
      .insert(schema.clients)
      .values({ tenantId: tenant.id, email, name, phone: '+6580000000', authUserId: user!.id })
      .returning({ id: schema.clients.id })
    await purchaseSvc.grantPackage(tenant.id, {
      clientId: client!.id,
      purchaseId: null,
      amountSgd: '100.00',
      packageKind: 'class',
      packageId: classPackageId,
    })
    return { clientId: client!.id, headers }
  }

  const editClass = (classId: string, body: Record<string, unknown>) =>
    send('PATCH', `/portal/admin/schedule/classes/${classId}`, admin.headers, body)

  async function classRow(classId: string) {
    const [row] = await harness.db.select().from(schema.classes).where(eq(schema.classes.id, classId))
    return row!
  }

  async function creditsLeft(clientId: string): Promise<number> {
    const [row] = await harness.db
      .select({ left: schema.clientPackages.creditsOrSessionsRemaining })
      .from(schema.clientPackages)
      .where(eq(schema.clientPackages.clientId, clientId))
    return row!.left!
  }

  before(async () => {
    harness = await startTestApp()
    schema = await import('../db/schema')
    classPackagesSvc = inTenantContext(await import('../services/packages/class-packages'))
    purchaseSvc = inTenantContext(await import('../services/packages/purchase'))
    tenant = harness.tenants.one
    const [location] = await harness.db
      .select()
      .from(schema.locations)
      .where(eq(schema.locations.tenantId, tenant.id))
      .limit(1)
    assert.ok(location, `expected a seeded location for ${tenant.slug}`)
    locationId = location.id
    // A room of its own, so no other file's class can clash with a reschedule here.
    const [room] = await harness.db
      .insert(schema.rooms)
      .values({ tenantId: tenant.id, locationId, name: `${TAG} room`, capacity: 20 })
      .returning({ id: schema.rooms.id })
    roomId = room!.id
    const [type] = await harness.db
      .insert(schema.classTypes)
      .values({ tenantId: tenant.id, name: CLASS_TYPE_NAME })
      .returning({ id: schema.classTypes.id })
    classTypeId = type!.id
    classPackageId = (
      await classPackagesSvc.createClassPackage(tenant.id, {
        name: PACKAGE_NAME,
        kind: 'credit_bundle',
        credits: 5,
        validityDays: 90,
        priceSgd: '100.00',
      })
    ).id
    admin = await staff('admin', 'admin')
    instructor = await staff('instructor', 'instructor')
  })

  after(async () => {
    if (!harness) return
    const ours = `%@${DOMAIN}`
    const clients = sql`SELECT id FROM clients WHERE email LIKE ${ours}`
    const staffIds = sql`SELECT id FROM staff_users WHERE email LIKE ${ours}`
    await harness.db.execute(sql`DELETE FROM audit_log WHERE actor_staff_id IN (${staffIds})`)
    await harness.db.execute(sql`DELETE FROM cancellations WHERE client_id IN (${clients})`)
    await harness.db.execute(sql`DELETE FROM manual_adjustments WHERE client_id IN (${clients})`)
    await harness.db.execute(sql`DELETE FROM bookings WHERE client_id IN (${clients})`)
    await harness.db.execute(sql`DELETE FROM client_packages WHERE client_id IN (${clients})`)
    await harness.db.execute(sql`DELETE FROM clients WHERE email LIKE ${ours}`)
    await harness.db.execute(sql`DELETE FROM class_packages WHERE name = ${PACKAGE_NAME}`)
    await harness.db.execute(sql`DELETE FROM classes WHERE class_type_id = ${classTypeId}`)
    await harness.db.execute(sql`DELETE FROM class_types WHERE id = ${classTypeId}`)
    await harness.db.execute(sql`DELETE FROM rooms WHERE id = ${roomId}`)
    await harness.db.execute(sql`DELETE FROM instructors WHERE staff_user_id IN (${staffIds})`)
    await harness.db.execute(sql`DELETE FROM staff_users WHERE email LIKE ${ours}`)
    await harness.db.execute(sql`DELETE FROM email_log WHERE recipient_email LIKE ${ours}`)
    await harness.db.execute(sql`DELETE FROM client_auth_users WHERE email LIKE ${ours}`)
    await harness.db.execute(sql`DELETE FROM staff_auth_users WHERE email LIKE ${ours}`)
    await harness.close()
  })

  test('SCH-29 an admin moving a booked upcoming class’s start into the past is refused, and the class stays upcoming, editable and cancellable', async () => {
    const cls = await addClass()
    const holder = await member()
    const booked = await send('POST', '/me/bookings/class', holder.headers, { class_id: cls.id })
    assert.equal(booked.status, 201, JSON.stringify(booked.body))
    assert.equal(await creditsLeft(holder.clientId), 3)

    // The same day a year earlier: a mistyped year.
    const yearEarlier = await editClass(cls.id, {
      starts_at: new Date(cls.startsAt.getTime() - YEAR).toISOString(),
      ends_at: new Date(cls.endsAt.getTime() - YEAR).toISOString(),
    })
    assert.equal(yearEarlier.status, 400, JSON.stringify(yearEarlier.body))
    assert.equal(yearEarlier.body.error, 'starts_at_in_past')

    // A start a minute ago is as past as one a year ago, even with the end left in the future.
    const minuteAgo = await editClass(cls.id, { starts_at: new Date(Date.now() - MINUTE).toISOString() })
    assert.equal(minuteAgo.status, 400, JSON.stringify(minuteAgo.body))
    assert.equal(minuteAgo.body.error, 'starts_at_in_past')

    // Nothing moved: the class is where it was, and the booking still holds its seat.
    const row = await classRow(cls.id)
    assert.equal(row.startsAt.getTime(), cls.startsAt.getTime())
    assert.equal(row.endsAt.getTime(), cls.endsAt.getTime())
    assert.equal(row.lifecycle, 'active')
    const [booking] = await harness.db
      .select({ state: schema.bookings.state })
      .from(schema.bookings)
      .where(eq(schema.bookings.id, booked.body.booking_id))
    assert.equal(booking!.state, 'confirmed')

    // Still editable: a move to a later upcoming time saves.
    const later = new Date(cls.startsAt.getTime() + DAY)
    const moved = await editClass(cls.id, {
      starts_at: later.toISOString(),
      ends_at: new Date(later.getTime() + HOUR).toISOString(),
    })
    assert.equal(moved.status, 200, JSON.stringify(moved.body))
    assert.equal(moved.body.starts_at, later.toISOString())

    // Still cancellable, and cancelling it gives the member's credits back.
    const cancelled = await send('POST', `/portal/admin/schedule/classes/${cls.id}/cancel`, admin.headers)
    assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body))
    assert.equal(cancelled.body.refunded_count, 1)
    assert.equal(await creditsLeft(holder.clientId), 5)
  })

  test('SCH-29 a class nobody has booked cannot be moved into the past either', async () => {
    const cls = await addClass()
    const res = await editClass(cls.id, {
      starts_at: new Date(Date.now() - DAY).toISOString(),
      ends_at: new Date(Date.now() - DAY + HOUR).toISOString(),
    })
    assert.equal(res.status, 400, JSON.stringify(res.body))
    assert.equal(res.body.error, 'starts_at_in_past')
    assert.equal((await classRow(cls.id)).startsAt.getTime(), cls.startsAt.getTime())
  })

  test('SCH-97 a room or instructor clash names the class in the way, not only its time', async () => {
    const there = await addClass()
    const res = await send('POST', '/portal/admin/schedule/classes', admin.headers, {
      class_type_id: classTypeId,
      main_instructor_id: instructor.id,
      location_id: locationId,
      room_id: roomId,
      starts_at: there.startsAt.toISOString(),
      ends_at: there.endsAt.toISOString(),
      capacity_online: 5,
      credit_cost: 1,
    })
    assert.equal(res.status, 409, JSON.stringify(res.body))
    assert.equal(res.body.error, 'schedule_conflict')
    assert.ok(res.body.message.includes(`a class (${CLASS_TYPE_NAME}) on `), res.body.message)
  })

  test('SCH-30 an admin editing a class so it ends at or before it starts is refused with a 400, and the class is unchanged', async () => {
    const cls = await addClass()
    const refusals: Record<string, unknown>[] = [
      // The end alone, moved before the start.
      { ends_at: new Date(cls.startsAt.getTime() - HOUR).toISOString() },
      // The end alone, on the start.
      { ends_at: cls.startsAt.toISOString() },
      // The start alone, moved past the end.
      { starts_at: new Date(cls.endsAt.getTime() + HOUR).toISOString() },
      // Both, inverted.
      {
        starts_at: new Date(cls.startsAt.getTime() + HOUR).toISOString(),
        ends_at: cls.startsAt.toISOString(),
      },
    ]
    for (const body of refusals) {
      const res = await editClass(cls.id, body)
      assert.equal(res.status, 400, `${JSON.stringify(body)} → ${JSON.stringify(res.body)}`)
      assert.equal(res.body.error, 'ends_at_must_be_after_starts_at', JSON.stringify(body))
    }
    const row = await classRow(cls.id)
    assert.equal(row.startsAt.getTime(), cls.startsAt.getTime())
    assert.equal(row.endsAt.getTime(), cls.endsAt.getTime())
  })

  /** Time passes: the class started `ago` ago, still an hour long. */
  async function startedAgo(classId: string, ago: number): Promise<void> {
    const startsAt = new Date(Math.floor((Date.now() - ago) / MINUTE) * MINUTE)
    await harness.db
      .update(schema.classes)
      .set({ startsAt, endsAt: new Date(startsAt.getTime() + HOUR) })
      .where(eq(schema.classes.id, classId))
  }

  test('SCH-89 once a class has started or ended an admin may change who taught it and nothing else, and its members are not emailed', async () => {
    const substitute = await staff('substitute', 'instructor')
    const helper = await staff('helper', 'instructor')
    const holder = await member()
    for (const [ago, error] of [
      [10 * MINUTE, 'class_ongoing'],
      [5 * HOUR, 'class_completed'],
    ] as const) {
      const cls = await addClass()
      const booked = await send('POST', '/me/bookings/class', holder.headers, { class_id: cls.id })
      assert.equal(booked.status, 201, JSON.stringify(booked.body))
      await startedAgo(cls.id, ago)
      const mailed = () =>
        harness.db.select().from(schema.emailLog).where(eq(schema.emailLog.recipientEmail, emailFor(`member${memberSeq}`)))
      const mailBefore = (await mailed()).length
      const before = await classRow(cls.id)

      for (const body of [
        { starts_at: new Date(before.startsAt.getTime() + DAY).toISOString() },
        { ends_at: new Date(before.endsAt.getTime() + HOUR).toISOString() },
        { location_id: locationId, room_id: roomId },
        { capacity_online: 12 },
        { credit_cost: 1 },
        { class_type_id: classTypeId },
        { package_rule: { mode: 'all' } },
        // Pay of who stays is Finance's.
        { instructor_pay_sgd: 55 },
        // Nor does naming an instructor carry anything else through.
        { main_instructor_id: substitute.id, capacity_online: 12 },
        {},
      ]) {
        const res = await editClass(cls.id, body)
        assert.equal(res.status, 409, `${JSON.stringify(body)} → ${JSON.stringify(res.body)}`)
        assert.equal(res.body.error, error, JSON.stringify(body))
      }
      assert.deepEqual(await classRow(cls.id), before)

      const res = await editClass(cls.id, {
        main_instructor_id: substitute.id,
        instructor_pay_sgd: 40,
        supporting_instructors: [{ instructor_id: helper.id, pay_sgd: 15 }],
      })
      assert.equal(res.status, 200, JSON.stringify(res.body))
      assert.deepEqual(await classRow(cls.id), { ...before, mainInstructorId: substitute.id })

      // A helper who stays keeps the price they have.
      const repriced = await editClass(cls.id, { supporting_instructors: [{ instructor_id: helper.id, pay_sgd: 20 }] })
      assert.equal(repriced.status, 409, JSON.stringify(repriced.body))
      const helpers = await harness.db
        .select()
        .from(schema.classSupportingInstructors)
        .where(eq(schema.classSupportingInstructors.classId, cls.id))
      assert.deepEqual(helpers.map(h => [h.instructorId, h.paySgd]), [[helper.id, '15.00']])
      assert.equal((await mailed()).length, mailBefore)
    }
  })

  test('SCH-92 two instructors who swapped classes at the same hour are each recorded on the one they taught, one class at a time', async () => {
    const ana = await staff('swap-ana', 'instructor')
    const ben = await staff('swap-ben', 'instructor')
    const first = await addClass()
    const second = await addClass()
    await startedAgo(first.id, 40 * HOUR)
    await startedAgo(second.id, 40 * HOUR)
    await harness.db.update(schema.classes).set({ mainInstructorId: ana.id }).where(eq(schema.classes.id, first.id))
    await harness.db.update(schema.classes).set({ mainInstructorId: ben.id }).where(eq(schema.classes.id, second.id))

    const one = await editClass(first.id, { main_instructor_id: ben.id, instructor_pay_sgd: 40 })
    assert.equal(one.status, 200, JSON.stringify(one.body))
    const two = await editClass(second.id, { main_instructor_id: ana.id, instructor_pay_sgd: 55 })
    assert.equal(two.status, 200, JSON.stringify(two.body))

    const taught = async (id: string) => {
      const row = await classRow(id)
      return [row.mainInstructorId, row.instructorPaySgd]
    }
    assert.deepEqual(await taught(first.id), [ben.id, '40.00'])
    assert.deepEqual(await taught(second.id), [ana.id, '55.00'])
  })

  test('SCH-90 a substitute is refused when they are not an instructor here, or an instructor asks; a cancelled class takes none', async () => {
    const busy = await staff('busy', 'instructor')
    const cls = await addClass()
    const other = await addClass()
    await startedAgo(cls.id, 30 * HOUR)
    await startedAgo(other.id, 30 * HOUR)
    await harness.db.update(schema.classes).set({ mainInstructorId: busy.id }).where(eq(schema.classes.id, other.id))
    const before = await classRow(cls.id)

    const notAnInstructor = await editClass(cls.id, { main_instructor_id: admin.id, instructor_pay_sgd: 40 })
    assert.equal(notAnInstructor.status, 400, JSON.stringify(notAnInstructor.body))
    assert.equal(notAnInstructor.body.error, 'invalid_instructor_id')
    const byInstructor = await send('PATCH', `/portal/admin/schedule/classes/${cls.id}`, instructor.headers, {
      main_instructor_id: busy.id,
    })
    assert.equal(byInstructor.status, 403, JSON.stringify(byInstructor.body))
    assert.deepEqual(await classRow(cls.id), before)

    await harness.db.update(schema.classes).set({ lifecycle: 'cancelled' }).where(eq(schema.classes.id, other.id))
    const cancelled = await editClass(other.id, { main_instructor_id: instructor.id })
    assert.equal(cancelled.status, 409, JSON.stringify(cancelled.body))
    assert.equal(cancelled.body.error, 'class_cancelled')
    assert.equal((await classRow(other.id)).mainInstructorId, busy.id)
  })

  test('SCH-95 moving a class past the end of a package that paid for a seat is refused once, naming who, and goes through when the admin says so; the seat stands', async () => {
    const cls = await addClass()
    const [short, long] = [await member(), await member()]
    for (const who of [short, long]) {
      const booked = await send('POST', '/me/bookings/class', who.headers, { class_id: cls.id })
      assert.equal(booked.status, 201, JSON.stringify(booked.body))
    }
    const endsAt = new Date(cls.startsAt.getTime() + 2 * DAY)
    await harness.db
      .update(schema.clientPackages)
      .set({ expiresAt: endsAt })
      .where(eq(schema.clientPackages.clientId, short.clientId))
    const to = (days: number) => ({
      starts_at: new Date(cls.startsAt.getTime() + days * DAY).toISOString(),
      ends_at: new Date(cls.endsAt.getTime() + days * DAY).toISOString(),
    })

    assert.equal((await editClass(cls.id, to(1))).status, 200, 'a move the packages all outlast asks nothing')

    const warned = await editClass(cls.id, to(3))
    assert.equal(warned.status, 409, JSON.stringify(warned.body))
    assert.equal(warned.body.error, 'packages_end_before_class')
    assert.deepEqual(warned.body.members.map((m: any) => [m.client_id, m.package_ends_at]), [
      [short.clientId, endsAt.toISOString()],
    ])
    assert.ok(warned.body.message.includes(warned.body.members[0].client_name))
    assert.equal((await classRow(cls.id)).startsAt.toISOString(), to(1).starts_at)

    const moved = await editClass(cls.id, { ...to(3), allow_ended_packages: true })
    assert.equal(moved.status, 200, JSON.stringify(moved.body))
    const seats = await harness.db.select().from(schema.bookings).where(eq(schema.bookings.classId, cls.id))
    assert.deepEqual(seats.map(b => b.state), ['confirmed', 'confirmed'])
    // Already past that package's end: a later move strands nobody new.
    assert.equal((await editClass(cls.id, to(4))).status, 200)
  })

  test('CXL-86 a credit that comes back to a package that has ended is said to be no use, in the preview, the answer, the email and the history, whoever cancels', async () => {
    const cls = await addClass()
    const members = [await member(), await member(), await member()]
    const bookingIds: string[] = []
    for (const who of members) {
      const booked = await send('POST', '/me/bookings/class', who.headers, { class_id: cls.id })
      assert.equal(booked.status, 201, JSON.stringify(booked.body))
      bookingIds.push(booked.body.booking_id)
      await harness.db
        .update(schema.clientPackages)
        .set({ expiresAt: new Date(cls.startsAt.getTime() + DAY) })
        .where(eq(schema.clientPackages.clientId, who.clientId))
    }
    const moved = await editClass(cls.id, {
      starts_at: new Date(cls.startsAt.getTime() + 5 * DAY).toISOString(),
      ends_at: new Date(cls.endsAt.getTime() + 5 * DAY).toISOString(),
      allow_ended_packages: true,
    })
    assert.equal(moved.status, 200, JSON.stringify(moved.body))
    const [self, byStaff, withClass] = members as [(typeof members)[0], (typeof members)[0], (typeof members)[0]]
    const preview = async () => (await send('GET', `/me/bookings/${bookingIds[0]}`, self.headers)).body.cancel_preview
    assert.equal((await preview()).package_ended, undefined, 'still running: the credit can be used')

    try {
      harness.clock.set(new Date(cls.startsAt.getTime() + 2 * DAY))
      assert.deepEqual([(await preview()).credit_back, (await preview()).package_ended], [true, true])
      const cancelled = await send('DELETE', `/me/bookings/${bookingIds[0]}`, self.headers)
      assert.deepEqual(cancelled.body, { refund_outcome: 'credit_returned', refund_fired: true, package_ended: true })
      const staffCancel = await send('POST', `/portal/admin/bookings/${bookingIds[1]}/cancel`, admin.headers, { credit: 'return' })
      assert.equal(staffCancel.status, 200, JSON.stringify(staffCancel.body))
      const classCancel = await send('POST', `/portal/admin/schedule/classes/${cls.id}/cancel`, admin.headers, {})
      assert.equal(classCancel.status, 200, JSON.stringify(classCancel.body))
    } finally {
      harness.clock.reset()
    }

    for (const [who, slug] of [
      [self, 'class_cancelled_credit_returned'],
      [byStaff, 'booking_cancelled_by_studio'],
      [withClass, 'admin_cancel_class'],
    ] as const) {
      const [client] = await harness.db.select().from(schema.clients).where(eq(schema.clients.id, who.clientId))
      const [mail] = await harness.db
        .select()
        .from(schema.emailLog)
        .where(and(eq(schema.emailLog.recipientEmail, client!.email), eq(schema.emailLog.templateSlug, slug)))
      assert.match(
        mail!.bodyRendered.replace(/\s+/g, ' '),
        /2 credits have been returned to your package, but that package has ended, so they can(’|'|&#39;)t be used\./,
        slug,
      )
      const { bookings } = (await send('GET', '/me/bookings/cancelled', who.headers)).body
      assert.match(bookings[0].outcome_line, /2 credits returned, but the package has ended$/, slug)
    }
    const roster = await send('GET', `/portal/admin/schedule/classes/${cls.id}`, admin.headers)
    for (const b of roster.body.cancelled_bookings) assert.match(b.outcome_line, /but the package has ended$/)
  })

  test('SCH-96 a class cannot be created at a time it would already have ended, by an Admin or an Instructor; one already running can be', async () => {
    // A teacher and a room nothing else in this file is running in right now.
    const walkIn = await staff('walk-in', 'instructor')
    const [spare] = await harness.db
      .insert(schema.rooms)
      .values({ tenantId: tenant.id, locationId, name: `${TAG} spare`, capacity: 20 })
      .returning({ id: schema.rooms.id })
    const create = (by: Staff, role: 'admin' | 'instructor', startsAt: Date, extra: object = {}) =>
      send('POST', `/portal/${role}/schedule/classes`, by.headers, {
        ...extra,
        class_type_id: classTypeId,
        main_instructor_id: walkIn.id,
        location_id: locationId,
        room_id: spare!.id,
        starts_at: startsAt.toISOString(),
        ends_at: new Date(startsAt.getTime() + HOUR).toISOString(),
        capacity_online: 5,
        credit_cost: 1,
      })
    for (const minutesAgo of [61, 24 * 60]) {
      for (const [by, role] of [
        [admin, 'admin'],
        [walkIn, 'instructor'],
      ] as const) {
        const refused = await create(by, role, new Date(Date.now() - minutesAgo * MINUTE))
        assert.equal(refused.status, 400, JSON.stringify(refused.body))
        assert.equal(refused.body.error, 'starts_at_in_past')
        assert.ok(refused.body.message)
      }
    }
    // Neither refusal is lifted by the flag said falsely.
    const untrue = await create(admin, 'admin', new Date(Date.now() - 24 * 60 * MINUTE), { allow_past: false })
    assert.equal(untrue.body.error, 'starts_at_in_past')
    const running = await create(admin, 'admin', new Date(Date.now() - 20 * MINUTE))
    assert.equal(running.status, 201, JSON.stringify(running.body))
    await harness.db.delete(schema.classes).where(eq(schema.classes.id, running.body.id))
    await harness.db.delete(schema.rooms).where(eq(schema.rooms.id, spare!.id))
  })

  test('SCH-102 a class already over is created when staff say so: nobody is told or nagged, staff add who came, and members still cannot book it', async () => {
    const teacher = await staff('recorded', 'instructor')
    const [spare] = await harness.db
      .insert(schema.rooms)
      .values({ tenantId: tenant.id, locationId, name: `${TAG} recorded`, capacity: 20 })
      .returning({ id: schema.rooms.id })
    const startsAt = new Date(Math.floor((Date.now() - 48 * HOUR) / MINUTE) * MINUTE)
    const body = (at: Date) => ({
      class_type_id: classTypeId,
      main_instructor_id: teacher.id,
      location_id: locationId,
      room_id: spare!.id,
      starts_at: at.toISOString(),
      ends_at: new Date(at.getTime() + HOUR).toISOString(),
      capacity_online: 5,
      credit_cost: 2,
      allow_past: true,
    })
    const made = await send('POST', '/portal/admin/schedule/classes', admin.headers, {
      ...body(startsAt),
      instructor_pay_sgd: 40,
    })
    assert.equal(made.status, 201, JSON.stringify(made.body))
    const own = await send(
      'POST',
      '/portal/instructor/schedule/classes',
      teacher.headers,
      body(new Date(startsAt.getTime() - 3 * HOUR)),
    )
    assert.equal(own.status, 201, JSON.stringify(own.body))

    // A clash is judged as for any other class.
    const clash = await send('POST', '/portal/admin/schedule/classes', admin.headers, body(startsAt))
    assert.equal(clash.body.error, 'schedule_conflict', JSON.stringify(clash.body))

    const row = await classRow(made.body.id)
    assert.equal(row.instructorPaySgd, '40.00')
    assert.ok(row.checkinNagSentAt, 'claimed, so the nag job never picks it up')
    const told = await harness.db.select().from(schema.staffUpdates).where(eq(schema.staffUpdates.recipientStaffId, teacher.id))
    assert.deepEqual(told, [])
    const audit = await harness.db.select().from(schema.auditLog).where(eq(schema.auditLog.targetId, made.body.id))
    assert.ok(audit.some(a => (a.payload as { detail?: { allow_past?: boolean } }).detail?.allow_past === true))

    const holder = await member()
    const refused = await send('POST', '/me/bookings/class', holder.headers, { class_id: made.body.id })
    assert.equal(refused.body.error, 'class_already_started', JSON.stringify(refused.body))
    assert.equal(await creditsLeft(holder.clientId), 5)

    const added = await send('POST', `/portal/admin/schedule/classes/${made.body.id}/bookings`, admin.headers, {
      client_id: holder.clientId,
    })
    assert.equal(added.status, 201, JSON.stringify(added.body))
    assert.equal(await creditsLeft(holder.clientId), 3)

    const { scheduledJobs } = await import('../jobs')
    await scheduledJobs.sendCheckInNags()
    await scheduledJobs.expireWaitlists()
    const mail = await harness.db
      .select({ slug: schema.emailLog.templateSlug })
      .from(schema.emailLog)
      .where(inArray(schema.emailLog.recipientUserId, [holder.clientId, teacher.id]))
    assert.deepEqual(mail, [])
    assert.equal(await creditsLeft(holder.clientId), 3)
  })

  test('CXL-102 an Admin cancels a class recorded after it ended once nobody is on it, and it can be recorded again; any other ended class stays', async () => {
    const teacher = await staff('mistyped', 'instructor')
    const [spare] = await harness.db
      .insert(schema.rooms)
      .values({ tenantId: tenant.id, locationId, name: `${TAG} mistyped`, capacity: 20 })
      .returning({ id: schema.rooms.id })
    const startsAt = new Date(Math.floor((Date.now() - 96 * HOUR) / MINUTE) * MINUTE)
    const record = () =>
      send('POST', '/portal/admin/schedule/classes', admin.headers, {
        class_type_id: classTypeId,
        main_instructor_id: teacher.id,
        location_id: locationId,
        room_id: spare!.id,
        starts_at: startsAt.toISOString(),
        ends_at: new Date(startsAt.getTime() + HOUR).toISOString(),
        capacity_online: 5,
        credit_cost: 2,
        instructor_pay_sgd: 40,
        allow_past: true,
      })
    const made = await record()
    assert.equal(made.status, 201, JSON.stringify(made.body))
    const cancel = (id: string) => send('POST', `/portal/admin/schedule/classes/${id}/cancel`, admin.headers)
    const byInstructor = () =>
      send('POST', `/portal/instructor/schedule/classes/${made.body.id}/cancel`, teacher.headers, { reason: 'Mistake' })

    const holder = await member()
    const added = await send('POST', `/portal/admin/schedule/classes/${made.body.id}/bookings`, admin.headers, {
      client_id: holder.clientId,
    })
    assert.equal(added.status, 201, JSON.stringify(added.body))
    const held = await cancel(made.body.id)
    assert.deepEqual([held.status, held.body.error], [409, 'class_completed'], JSON.stringify(held.body))
    assert.equal(await creditsLeft(holder.clientId), 3)

    const dropped = await send('POST', `/portal/admin/bookings/${added.body.booking_id}/cancel`, admin.headers, {
      credit: 'return',
    })
    assert.equal(dropped.status, 200, JSON.stringify(dropped.body))
    assert.equal(await creditsLeft(holder.clientId), 5)
    const mail = () =>
      harness.db
        .select({ id: schema.emailLog.id })
        .from(schema.emailLog)
        .where(inArray(schema.emailLog.recipientUserId, [holder.clientId, teacher.id]))
    const mailed = (await mail()).length

    assert.equal((await byInstructor()).body.error, 'class_completed')
    const done = await cancel(made.body.id)
    assert.equal(done.status, 200, JSON.stringify(done.body))
    assert.equal((await classRow(made.body.id)).lifecycle, 'cancelled')
    assert.equal((await mail()).length, mailed)
    assert.equal(await creditsLeft(holder.clientId), 5)
    const told = await harness.db.select().from(schema.staffUpdates).where(eq(schema.staffUpdates.recipientStaffId, teacher.id))
    assert.deepEqual(told, [])
    const audit = await harness.db.select().from(schema.auditLog).where(eq(schema.auditLog.targetId, made.body.id))
    assert.ok(audit.some(a => a.action.endsWith('/cancel')))

    const again = await record()
    assert.equal(again.status, 201, JSON.stringify(again.body))

    // One that was on the timetable before it ended was held: it stays, booked or not.
    const ran = await addClass()
    await startedAgo(ran.id, 5 * HOUR)
    await harness.db
      .update(schema.classes)
      .set({ createdAt: new Date(Date.now() - 24 * HOUR) })
      .where(eq(schema.classes.id, ran.id))
    const kept = await cancel(ran.id)
    assert.deepEqual([kept.status, kept.body.error], [409, 'class_completed'], JSON.stringify(kept.body))
    assert.equal((await classRow(ran.id)).lifecycle, 'active')
  })
})
