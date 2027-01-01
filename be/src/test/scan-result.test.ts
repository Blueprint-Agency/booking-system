import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import { eq, sql } from 'drizzle-orm'
import {
  harnessAddress,
  integrationTestsEnabled,
  inTenantContext,
  SKIP_REASON,
  startTestApp,
  type TestApp,
} from './harness'

const run = Date.now().toString(36)
const DOMAIN = `${run}.scanresult.test`
// Not ending in "Flow" / "Bundle": isolation.test.ts purges by those suffixes.
const CLASS_TYPE_NAME = `Scan result class type ${run}`
const PACKAGE_NAME = `Scan result pass ${run}`
const PHONE = '+6587654321'
const MINUTE = 60 * 1000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

/**
 * What a member's open QR learns of the desk's scan of it
 * (`GET /me/bookings/:id/attendance`), and what the desk is told beside it.
 */
describe('a member watching their QR', { skip: integrationTestsEnabled ? false : SKIP_REASON }, () => {
  let harness!: TestApp
  let schema!: typeof import('../db/schema')
  let classTypesSvc!: typeof import('../services/catalog/class-types')
  let classPackagesSvc!: typeof import('../services/packages/class-packages')
  let purchaseSvc!: typeof import('../services/packages/purchase')
  let dates!: typeof import('../services/schedule/series-dates')
  let refusals!: typeof import('../services/bookings/scan-refusal')

  type Studio = {
    id: string
    slug: string
    timezone: string
    locationId: string
    roomId: string
    classTypeId: string
    classPackageId: string
  }
  type Staff = { staffId: string; headers: Record<string, string> }
  type Member = { clientId: string; name: string; email: string; headers: Record<string, string> }

  let one!: Studio
  let two!: Studio
  let adminAtOne!: Staff
  let teacherAtOne!: Staff
  let otherTeacherAtOne!: Staff
  let adminAtTwo!: Staff

  const emailFor = (name: string) => `${name.toLowerCase().replace(/\s+/g, '-')}@${DOMAIN}`

  async function studio(tenant: { id: string; slug: string }): Promise<Studio> {
    const [row] = await harness.db.select().from(schema.tenants).where(eq(schema.tenants.id, tenant.id))
    const [location] = await harness.db
      .select()
      .from(schema.locations)
      .where(eq(schema.locations.tenantId, tenant.id))
      .limit(1)
    assert.ok(row && location, `expected a seeded location for ${tenant.slug}`)
    const [room] = await harness.db.select().from(schema.rooms).where(eq(schema.rooms.locationId, location.id)).limit(1)
    assert.ok(room, `expected a seeded room for ${tenant.slug}`)
    const classType = await classTypesSvc.createClassType(tenant.id, { name: CLASS_TYPE_NAME })
    const classPackage = await classPackagesSvc.createClassPackage(tenant.id, {
      name: PACKAGE_NAME,
      kind: 'credit_bundle',
      credits: 10,
      validityDays: 90,
      priceSgd: '200.00',
    })
    return {
      ...tenant,
      timezone: row.timezone,
      locationId: location.id,
      roomId: room.id,
      classTypeId: classType.id,
      classPackageId: classPackage.id,
    }
  }

  async function staff(at: Studio, name: string, role: 'admin' | 'instructor'): Promise<Staff> {
    const email = emailFor(`${name}-${at.slug}`)
    const headers = await harness.signInAs('staff', email, at)
    const [authUser] = await harness.db
      .select({ id: schema.staffAuthUsers.id })
      .from(schema.staffAuthUsers)
      .where(eq(schema.staffAuthUsers.email, email))
    const [row] = await harness.db
      .insert(schema.staffUsers)
      .values({ tenantId: at.id, email, name, role, status: 'active', authUserId: authUser!.id })
      .returning({ id: schema.staffUsers.id })
    if (role === 'instructor') {
      await harness.db.insert(schema.instructors).values({ tenantId: at.id, staffUserId: row!.id })
    }
    return { staffId: row!.id, headers }
  }

  async function member(at: Studio, name: string): Promise<Member> {
    const email = emailFor(`${name}-${at.slug}`)
    const headers = await harness.signInAs('client', email, at)
    const [user] = await harness.db
      .select({ id: schema.clientAuthUsers.id })
      .from(schema.clientAuthUsers)
      .where(eq(schema.clientAuthUsers.email, email))
    const [client] = await harness.db
      .insert(schema.clients)
      .values({ tenantId: at.id, email, name, phone: PHONE, authUserId: user!.id })
      .returning({ id: schema.clients.id })
    await purchaseSvc.grantPackage(at.id, {
      clientId: client!.id,
      purchaseId: null,
      amountSgd: '200.00',
      packageKind: 'class',
      packageId: at.classPackageId,
    })
    return { clientId: client!.id, name, email, headers }
  }

  async function addClass(at: Studio, startsAt: Date, teacher: Staff): Promise<string> {
    const [row] = await harness.db
      .insert(schema.classes)
      .values({
        tenantId: at.id,
        classTypeId: at.classTypeId,
        mainInstructorId: teacher.staffId,
        locationId: at.locationId,
        roomId: at.roomId,
        startsAt,
        endsAt: new Date(startsAt.getTime() + HOUR),
        capacityOnline: 10,
        creditCost: 1,
        createdByStaffId: teacher.staffId,
      })
      .returning({ id: schema.classes.id })
    return row!.id
  }

  const soon = () => new Date(Date.now() + 10 * MINUTE)

  /** `HH:MM` on the studio's clock, twenty days out: a day no test run is in. */
  const ahead = (at: Studio, time: string, extraDays = 0) =>
    dates.zonedInstant(dates.addDays(dates.localDateOf(new Date(), at.timezone), 20 + extraDays), time, at.timezone)

  async function book(who: Member, classId: string): Promise<{ bookingId: string; qrToken: string; code: string }> {
    const res = await harness.app.request('/api/v1/me/bookings/class', {
      method: 'POST',
      headers: { ...who.headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ class_id: classId }),
    })
    const text = await res.text()
    assert.equal(res.status, 201, text)
    const body = JSON.parse(text) as { booking_id: string; qr_token: string; code: string }
    return { bookingId: body.booking_id, qrToken: body.qr_token, code: body.code }
  }

  /** A member with a class booked that starts at `startsAt`. */
  async function booked(name: string, startsAt = soon(), teacher = teacherAtOne) {
    const who = await member(one, name)
    const classId = await addClass(one, startsAt, teacher)
    return { who, classId, ...(await book(who, classId)) }
  }

  async function scan(
    who: Staff,
    body: { qr_token?: string; code?: string },
    audience: 'admin' | 'instructor' = 'admin',
  ): Promise<{ status: number; body: any }> {
    const res = await harness.app.request(`/api/v1/portal/${audience}/check-in/scan`, {
      method: 'POST',
      headers: { ...who.headers, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    return { status: res.status, body: await res.json() }
  }

  async function tick(who: Staff, bookingId: string, attended: boolean): Promise<number> {
    const res = await harness.app.request('/api/v1/portal/admin/check-in/manual', {
      method: 'POST',
      headers: { ...who.headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ booking_id: bookingId, attended }),
    })
    return res.status
  }

  /** The member's read, once every refusal so far has been written. */
  async function watch(who: { headers: Record<string, string> }, bookingId: string, since?: string) {
    await refusals.scanRefusalsWritten()
    const query = since ? `?since=${encodeURIComponent(since)}` : ''
    const res = await harness.app.request(`/api/v1/me/bookings/${bookingId}/attendance${query}`, {
      headers: who.headers,
    })
    return { status: res.status, body: (await res.json()) as any }
  }

  /** The moment a QR was opened, as the server tells it: the `since` of the reads after. */
  async function opened(who: Member, bookingId: string): Promise<string> {
    const res = await watch(who, bookingId)
    assert.equal(res.status, 200, JSON.stringify(res.body))
    // A millisecond apart, so a refusal straight after is later than the opening.
    await new Promise(resolve => setTimeout(resolve, 2))
    return res.body.now
  }

  const refusalsOf = (bookingId: string) =>
    harness.db.select().from(schema.scanRefusals).where(eq(schema.scanRefusals.bookingId, bookingId))

  const checkInOf = async (bookingId: string) => {
    const [row] = await harness.db.select().from(schema.checkIns).where(eq(schema.checkIns.bookingId, bookingId))
    return row
  }

  async function windowOf(at: Studio): Promise<number> {
    const [policy] = await harness.db
      .select({ minutes: schema.globalPolicy.checkInOpensMinutesBefore })
      .from(schema.globalPolicy)
      .where(eq(schema.globalPolicy.tenantId, at.id))
    assert.ok(policy)
    return policy.minutes
  }

  before(async () => {
    harness = await startTestApp()
    schema = await import('../db/schema')
    classTypesSvc = inTenantContext(await import('../services/catalog/class-types'))
    classPackagesSvc = inTenantContext(await import('../services/packages/class-packages'))
    purchaseSvc = inTenantContext(await import('../services/packages/purchase'))
    dates = await import('../services/schedule/series-dates')
    refusals = await import('../services/bookings/scan-refusal')

    one = await studio(harness.tenants.one)
    two = await studio(harness.tenants.two)
    adminAtOne = await staff(one, 'front-desk', 'admin')
    teacherAtOne = await staff(one, 'teacher', 'instructor')
    otherTeacherAtOne = await staff(one, 'other-teacher', 'instructor')
    adminAtTwo = await staff(two, 'front-desk', 'admin')
  })

  after(async () => {
    if (!harness) return
    harness.clock.reset()
    await refusals.scanRefusalsWritten()
    const ours = `%@${DOMAIN}`
    const clients = sql`SELECT id FROM clients WHERE email LIKE ${ours}`
    const staffIds = sql`SELECT id FROM staff_users WHERE email LIKE ${ours}`
    await harness.db.execute(sql`DELETE FROM audit_log WHERE actor_staff_id IN (${staffIds})`)
    await harness.db.execute(sql`DELETE FROM check_ins WHERE booking_id IN (SELECT id FROM bookings WHERE client_id IN (${clients}))`)
    await harness.db.execute(sql`DELETE FROM cancellations WHERE client_id IN (${clients})`)
    await harness.db.execute(sql`DELETE FROM manual_adjustments WHERE client_id IN (${clients})`)
    await harness.db.execute(sql`DELETE FROM bookings WHERE client_id IN (${clients})`)
    await harness.db.execute(sql`DELETE FROM client_packages WHERE client_id IN (${clients})`)
    await harness.db.execute(sql`DELETE FROM clients WHERE email LIKE ${ours}`)
    await harness.db.execute(sql`DELETE FROM class_packages WHERE name = ${PACKAGE_NAME}`)
    await harness.db.execute(sql`DELETE FROM classes WHERE created_by_staff_id IN (${staffIds})`)
    await harness.db.execute(sql`DELETE FROM pt_sessions WHERE scheduled_by_staff_id IN (${staffIds})`)
    await harness.db.execute(sql`DELETE FROM class_types WHERE name = ${CLASS_TYPE_NAME}`)
    await harness.db.execute(sql`DELETE FROM instructors WHERE staff_user_id IN (${staffIds})`)
    await harness.db.execute(sql`DELETE FROM staff_users WHERE email LIKE ${ours}`)
    await harness.db.execute(sql`DELETE FROM email_log WHERE recipient_email LIKE ${ours}`)
    await harness.db.execute(sql`DELETE FROM client_auth_users WHERE email LIKE ${ours}`)
    await harness.db.execute(sql`DELETE FROM staff_auth_users WHERE email LIKE ${ours}`)
    await harness.close()
  })

  test('CHK-60 a scan turns the member’s read to attended, with when, and a second scan keeps it so', async () => {
    const { who, bookingId, qrToken, code } = await booked('Amy Watches')

    const first = await watch(who, bookingId)
    assert.equal(first.status, 200, JSON.stringify(first.body))
    assert.deepEqual(first.body, { state: 'pending', marked_at: null, now: first.body.now, refused: null })

    assert.equal((await scan(adminAtOne, { qr_token: qrToken })).status, 200)
    const markedAt = (await checkInOf(bookingId))!.checkedInAt.toISOString()
    const after = await watch(who, bookingId, first.body.now)
    assert.deepEqual(after.body, { state: 'attended', marked_at: markedAt, now: after.body.now, refused: null })

    assert.equal((await scan(adminAtOne, { code })).body.outcome, 'already_checked_in')
    // Opened afresh, as when the member shows the QR again: attended, not an error.
    const again = await watch(who, bookingId)
    assert.deepEqual(again.body, { state: 'attended', marked_at: markedAt, now: again.body.now, refused: null })
  })

  test('CHK-61 a mark by hand reaches the member’s read, and taking it back does too', async () => {
    const { who, bookingId } = await booked('Bo Handmarked')

    assert.equal(await tick(adminAtOne, bookingId, true), 200)
    const marked = await watch(who, bookingId)
    assert.equal(marked.body.state, 'attended')
    assert.equal(marked.body.marked_at, (await checkInOf(bookingId))!.checkedInAt.toISOString())

    assert.equal(await tick(adminAtOne, bookingId, false), 200)
    const undone = await watch(who, bookingId)
    assert.equal(undone.body.state, 'pending')
    assert.equal(undone.body.marked_at, null)
  })

  test('CHK-62 a scan before the Check-in Window opens tells the member when it does, and the desk who it was', async () => {
    const minutes = await windowOf(one)
    assert.equal(minutes, 30, 'the seeded window')
    const startsAt = ahead(one, '13:00')
    const { who, bookingId, code } = await booked('Cy Early', startsAt)
    harness.clock.set(ahead(one, '10:00'))
    try {
      const since = await opened(who, bookingId)
      harness.clock.advance(MINUTE)

      const refused = await scan(adminAtOne, { code })
      assert.equal(refused.status, 422, JSON.stringify(refused.body))
      assert.equal(refused.body.message, `Attendance for ${CLASS_TYPE_NAME} opens at 12:30pm.`)
      assert.deepEqual(refused.body.member, { name: 'Cy Early' })

      const read = await watch(who, bookingId, since)
      assert.equal(read.body.state, 'pending')
      assert.deepEqual(read.body.refused, {
        reason: 'not_open',
        at: harness.clock.now().toISOString(),
        opens_at: ahead(one, '12:30').toISOString(),
      })
    } finally {
      harness.clock.reset()
    }
  })

  test('CHK-63 a scan after the class’s day tells the member the day has passed', async () => {
    const { who, bookingId, code } = await booked('Dee Late', ahead(one, '13:00'))
    harness.clock.set(ahead(one, '09:00', 1))
    try {
      const since = await opened(who, bookingId)
      harness.clock.advance(MINUTE)
      const refused = await scan(adminAtOne, { code })
      assert.equal(refused.body.error, 'check_in_closed')
      assert.match(refused.body.message, / on (Mon|Tue|Wed|Thu|Fri|Sat|Sun) \d{1,2} [A-Z][a-z]{2}( \d{4})?\. Mark it attended /)
      const read = await watch(who, bookingId, since)
      assert.deepEqual(read.body.refused, { reason: 'closed', at: harness.clock.now().toISOString() })
    } finally {
      harness.clock.reset()
    }
  })

  test('CHK-63 a scan of a cancelled booking, and one of a cancelled class, say which', async () => {
    const own = await booked('Ed Cancelled', new Date(Date.now() + 3 * DAY))
    let since = await opened(own.who, own.bookingId)
    const cancel = await harness.app.request(`/api/v1/me/bookings/${own.bookingId}`, {
      method: 'DELETE',
      headers: own.who.headers,
    })
    assert.equal(cancel.status, 200)
    const refusedBooking = await scan(adminAtOne, { code: own.code })
    assert.equal(refusedBooking.body.error, 'booking_cancelled')
    assert.deepEqual(refusedBooking.body.member, { name: 'Ed Cancelled' })
    assert.equal((await watch(own.who, own.bookingId, since)).body.refused.reason, 'booking_cancelled')

    const off = await booked('Fi Class Off')
    since = await opened(off.who, off.bookingId)
    const cancelClass = await harness.app.request(`/api/v1/portal/admin/schedule/classes/${off.classId}/cancel`, {
      method: 'POST',
      headers: { ...adminAtOne.headers, 'Content-Type': 'application/json' },
      body: '{}',
    })
    assert.equal(cancelClass.status, 200, await cancelClass.clone().text())
    // Cancelling the class cancelled the booking with it; the member is told of the class.
    assert.equal((await scan(adminAtOne, { code: off.code })).body.error, 'booking_cancelled')
    assert.equal((await watch(off.who, off.bookingId, since)).body.refused.reason, 'session_cancelled')
  })

  test('CHK-63 an Instructor who does not teach the class learns nothing, and the member is not told why', async () => {
    const { who, bookingId, code } = await booked('Gil Elsewhere')
    const since = await opened(who, bookingId)

    const refused = await scan(otherTeacherAtOne, { code }, 'instructor')

    assert.equal(refused.status, 403)
    assert.equal(refused.body.error, 'not_your_session')
    assert.equal(refused.body.member, undefined)
    assert.doesNotMatch(JSON.stringify(refused.body), /Gil/)
    const read = await watch(who, bookingId, since)
    assert.deepEqual(read.body.refused, { reason: 'other', at: read.body.refused.at })
    assert.doesNotMatch(JSON.stringify(read.body), /session|teach|instructor/i)
  })

  test('CHK-63 a refusal on a private session is told as on a class, with when it opens', async () => {
    const who = await member(one, 'Hu Private')
    const startsAt = ahead(one, '13:00', 2)
    const [session] = await harness.db
      .insert(schema.ptSessions)
      .values({
        tenantId: one.id,
        instructorId: teacherAtOne.staffId,
        locationId: one.locationId,
        roomId: one.roomId,
        startsAt,
        endsAt: new Date(startsAt.getTime() + HOUR),
        sessionType: '1on1',
        capacityOnline: 1,
        scheduledAt: new Date(),
        scheduledByStaffId: adminAtOne.staffId,
      })
      .returning({ id: schema.ptSessions.id })
    const code = `RT-S${run.slice(-5).toUpperCase()}`
    const [booking] = await harness.db
      .insert(schema.bookings)
      .values({
        tenantId: one.id,
        clientId: who.clientId,
        kind: 'pt',
        ptSessionId: session!.id,
        creditsOrSessionsUsed: 1,
        qrToken: `pt-scan-${run}`,
        code,
      })
      .returning({ id: schema.bookings.id })
    const since = await opened(who, booking!.id)

    const refused = await scan(teacherAtOne, { code }, 'instructor')
    assert.equal(refused.body.error, 'check_in_not_open')
    assert.match(refused.body.message, / on (Mon|Tue|Wed|Thu|Fri|Sat|Sun) \d{1,2} [A-Z][a-z]{2}( \d{4})?, not today\.$/)

    const read = await watch(who, booking!.id, since)
    assert.equal(read.body.refused.reason, 'not_open')
    assert.equal(read.body.refused.opens_at, new Date(startsAt.getTime() - 30 * MINUTE).toISOString())
  })

  test('CHK-64 only a refusal newer than the moment the member gives is told', async () => {
    const { who, classId, bookingId, code } = await booked('Ida Again', new Date(Date.now() + 2 * DAY))
    assert.equal((await scan(adminAtOne, { code })).body.error, 'check_in_not_open')

    // Opening the QR after an old failure shows nothing of it.
    const first = await watch(who, bookingId)
    assert.equal(first.body.refused, null)
    assert.equal((await watch(who, bookingId, first.body.now)).body.refused, null)

    // A scan after the QR was opened is told.
    await new Promise(resolve => setTimeout(resolve, 2))
    await scan(adminAtOne, { code })
    const told = await watch(who, bookingId, first.body.now)
    assert.equal(told.body.refused.reason, 'not_open')

    // "Show my QR again" asks from that one: it is not told twice, and the next one is.
    assert.equal((await watch(who, bookingId, told.body.refused.at)).body.refused, null)
    await new Promise(resolve => setTimeout(resolve, 2))
    await scan(adminAtOne, { code })
    assert.equal((await watch(who, bookingId, told.body.refused.at)).body.refused.reason, 'not_open')

    // Marked attended since: the refusal is over.
    const startsAt = soon()
    await harness.db
      .update(schema.classes)
      .set({ startsAt, endsAt: new Date(startsAt.getTime() + HOUR) })
      .where(eq(schema.classes.id, classId))
    assert.equal((await scan(adminAtOne, { code })).status, 200)
    const done = await watch(who, bookingId, first.body.now)
    assert.equal(done.body.state, 'attended')
    assert.equal(done.body.refused, null)
  })

  test('CHK-65 one member cannot read another’s booking, nor another studio’s', async () => {
    const { who, bookingId, code, qrToken } = await booked('Jo Own')
    const other = await member(one, 'Kit Other')
    const atTwo = await member(two, 'Lou Elsewhere')

    const theirs = await watch(other, bookingId)
    assert.equal(theirs.status, 404)
    assert.deepEqual(theirs.body, { error: 'booking_not_found' })

    const abroad = await watch(atTwo, bookingId)
    assert.equal(abroad.status, 404)
    assert.deepEqual(abroad.body, { error: 'booking_not_found' })
    // Studio one's session on studio two's hostname is not a session there.
    const crossed = await watch({ headers: { ...who.headers, 'X-Tenant-Slug': two.slug, Origin: atTwo.headers.Origin! } }, bookingId)
    assert.equal(crossed.status, 401)

    // Another studio's desk finds nothing, and records nothing on the booking.
    const since = await opened(who, bookingId)
    for (const body of [{ code }, { qr_token: qrToken }]) {
      const res = await scan(adminAtTwo, body)
      assert.equal(res.status, 404)
      assert.deepEqual(Object.keys(res.body).sort(), ['error', 'message'])
    }
    assert.equal((await watch(who, bookingId, since)).body.refused, null)
    assert.deepEqual(await refusalsOf(bookingId), [])
  })

  test('CHK-65 the member’s read carries nothing but the state, the times and their reason', async () => {
    const { who, bookingId, code } = await booked('Mo Private', new Date(Date.now() + 2 * DAY))
    const since = await opened(who, bookingId)
    await scan(adminAtOne, { code })

    const read = await watch(who, bookingId, since)

    assert.deepEqual(Object.keys(read.body).sort(), ['marked_at', 'now', 'refused', 'state'])
    assert.deepEqual(Object.keys(read.body.refused).sort(), ['at', 'opens_at', 'reason'])
    assert.doesNotMatch(JSON.stringify(read.body), /front-desk|teacher|Mo Private/)
    assert.equal((await watch(who, bookingId, 'yesterday')).status, 400)
  })

  test('CHK-66 the desk is told the package that paid and its expiry on a mark, and who a refusal was of, never how to reach them', async () => {
    const marked = await booked('Ned Package')
    const ok = await scan(adminAtOne, { qr_token: marked.qrToken })
    assert.equal(ok.status, 200, JSON.stringify(ok.body))
    assert.equal(ok.body.package.name, PACKAGE_NAME)
    assert.equal(ok.body.package.kind, 'credit_bundle')
    assert.ok(new Date(ok.body.package.expires_at).getTime() > Date.now())

    // The Instructor of the session is told the same as the Admin.
    const own = await booked('Ola Taught', new Date(Date.now() + 2 * DAY))
    for (const [actor, audience] of [[adminAtOne, 'admin'], [teacherAtOne, 'instructor']] as const) {
      const refused = await scan(actor, { code: own.code }, audience)
      assert.deepEqual(refused.body.member, { name: 'Ola Taught' }, audience)
      for (const answer of [ok.body, refused.body]) {
        const text = JSON.stringify(answer)
        assert.ok(!text.includes(PHONE) && !text.includes(own.who.email) && !text.includes(marked.who.email), text)
      }
    }

    // An unrecognised code names nobody.
    const unknown = await scan(adminAtOne, { code: 'RT-QQQQQQ' })
    assert.equal(unknown.status, 404)
    assert.equal(unknown.body.member, undefined)
  })

  test('CHK-67 a scan neither waits for the refusal to be written nor fails when it cannot be', async () => {
    const { who, bookingId, code } = await booked('Pax Locked', new Date(Date.now() + 2 * DAY))
    const since = await opened(who, bookingId)
    harness.logs.clear()

    let release!: () => void
    const held = new Promise<void>(resolve => (release = resolve))
    let locked!: () => void
    const taken = new Promise<void>(resolve => (locked = resolve))
    // SHARE holds back every write to where a refusal is kept, and nothing the scan does.
    const blocker = harness.db.transaction(async tx => {
      await tx.execute(sql`LOCK TABLE scan_refusals IN SHARE MODE`)
      locked()
      await held
    })
    await taken
    try {
      const started = Date.now()
      const refused = await scan(adminAtOne, { code })
      assert.equal(refused.status, 422, JSON.stringify(refused.body))
      assert.equal(refused.body.error, 'check_in_not_open')
      assert.ok(Date.now() - started < 1_500, 'answered while the write was still held back')
      // The write gives up on its own, the lock still held.
      await refusals.scanRefusalsWritten()
    } finally {
      release()
      await blocker
    }
    assert.ok(harness.logs.lines().some(l => l.msg === 'scan refusal not recorded'))
    assert.equal((await watch(who, bookingId, since)).body.refused, null)
  })

  test('CHK-68 the QR’s asking has a share of the studio wifi’s budget and leaves the desk the rest', async () => {
    const { RATE_LIMITS } = await import('../middleware/rate-limit')
    const address = harnessAddress()
    // Refused before any sign-in or studio is read, and counted all the same.
    const ask = async (path: string) =>
      (await harness.app.request(path, { headers: { 'X-Forwarded-For': address } })).status

    const poll = '/api/v1/me/bookings/00000000-0000-0000-0000-000000000000/attendance'
    for (let i = 0; i < RATE_LIMITS.scanResultPerAddress; i++) assert.notEqual(await ask(poll), 429)
    assert.equal(await ask(poll), 429)

    const left = RATE_LIMITS.signedInPerAddress - RATE_LIMITS.scanResultPerAddress
    assert.ok(left >= 300)
    const desk = '/api/v1/portal/admin/check-in'
    for (let i = 0; i < left; i++) assert.notEqual(await ask(desk), 429, `desk call ${i + 1} of ${left}`)
    assert.equal(await ask(desk), 429, 'the two together are the one signed-in budget')
  })
})
