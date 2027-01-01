import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import { eq, sql } from 'drizzle-orm'
import { integrationTestsEnabled, inTenantContext, SKIP_REASON, startTestApp, type TestApp } from './harness'

const run = Date.now().toString(36)
const DOMAIN = `${run}.attendance.test`
// Not ending in "Flow" / "Bundle": isolation.test.ts purges by those suffixes.
const CLASS_TYPE_NAME = `Attendance class type ${run}`
const PACKAGE_NAME = `Attendance pass ${run}`
const WORKSHOP_NAME = `Attendance workshop ${run}`
const MINUTE = 60 * 1000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

/**
 * Attendance over real HTTP: who may mark a booking attended or a
 * no-show, on which sessions, what that does to the member's credit, and when a
 * session's check-in counts as finished.
 *
 * Every scenario reads back the rows the request left: the booking's state and
 * check-in state, the check-in row, the member's package balance and its credit
 * ledger (`manual_adjustments`), and the cancellation record. The front-desk
 * scan's own rules (window, idempotency, today's list) are `check-in.test.ts`.
 */
describe('attendance over HTTP', { skip: integrationTestsEnabled ? false : SKIP_REASON }, () => {
  let harness!: TestApp
  let schema!: typeof import('../db/schema')
  let classTypesSvc!: typeof import('../services/catalog/class-types')
  let classPackagesSvc!: typeof import('../services/packages/class-packages')
  let ptPackagesSvc!: typeof import('../services/packages/pt-packages')
  let purchaseSvc!: typeof import('../services/packages/purchase')

  type Studio = {
    id: string
    slug: string
    locationId: string
    roomId: string
    classTypeId: string
    classPackageId: string
  }
  type Staff = { staffId: string; headers: Record<string, string> }
  type Member = { clientId: string; clientPackageId: string; headers: Record<string, string> }
  type Reply = { status: number; body: any }

  let one!: Studio
  let two!: Studio
  let adminAtOne!: Staff
  let teacherAtOne!: Staff
  let otherTeacherAtOne!: Staff
  let adminAtTwo!: Staff

  const emailFor = (name: string) => `${name.toLowerCase().replace(/\s+/g, '-')}@${DOMAIN}`

  async function studio(tenant: { id: string; slug: string }): Promise<Studio> {
    const [location] = await harness.db
      .select()
      .from(schema.locations)
      .where(eq(schema.locations.tenantId, tenant.id))
      .limit(1)
    assert.ok(location, `expected a seeded location for ${tenant.slug}`)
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

  /** A member signed in on `at`'s hostname, holding a 10-credit bundle. */
  async function member(at: Studio, name: string): Promise<Member> {
    const email = emailFor(`${name}-${at.slug}`)
    const headers = await harness.signInAs('client', email, at)
    const [user] = await harness.db
      .select({ id: schema.clientAuthUsers.id })
      .from(schema.clientAuthUsers)
      .where(eq(schema.clientAuthUsers.email, email))
    const [client] = await harness.db
      .insert(schema.clients)
      .values({ tenantId: at.id, email, name, phone: '+6580000000', authUserId: user!.id })
      .returning({ id: schema.clients.id })
    const { clientPackageId } = await purchaseSvc.grantPackage(at.id, {
      clientId: client!.id,
      purchaseId: null,
      amountSgd: '200.00',
      packageKind: 'class',
      packageId: at.classPackageId,
    })
    return { clientId: client!.id, clientPackageId, headers }
  }

  /** A class `startsIn` from now (negative: already started), taught by `teacher`. */
  async function addClass(at: Studio, startsIn: number, teacher: Staff): Promise<string> {
    const startsAt = new Date(Date.now() + startsIn)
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

  /** Moves a class, keeping it an hour long. Booking closes at the start, so a
   *  class is booked ahead and then moved into the past: time passing. */
  const moveClass = (classId: string, startsIn: number) => {
    const startsAt = new Date(Date.now() + startsIn)
    return harness.db
      .update(schema.classes)
      .set({ startsAt, endsAt: new Date(startsAt.getTime() + HOUR) })
      .where(eq(schema.classes.id, classId))
  }

  /** Books through the member's own route, and hands back what their app shows. */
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

  /** A booking on a class that has already started an hour ago. */
  async function bookStarted(who: Member, teacher: Staff, at: Studio = one) {
    const classId = await addClass(at, 3 * DAY, teacher)
    const booked = await book(who, classId)
    await moveClass(classId, -HOUR)
    return { classId, ...booked }
  }

  let ptBookings = 0
  /**
   * A private session `startsIn` from now, taught by `teacher`, with the member's
   * seat on it, paid from `clientPackageId` when given. A `partner` makes it a
   * 2-on-1 whose requester pays both sessions, as scheduling a request writes it.
   */
  async function bookPtSession(
    who: Member,
    teacher: Staff,
    startsIn: number,
    { clientPackageId = null, partner }: { clientPackageId?: string | null; partner?: Member } = {},
  ): Promise<{ bookingId: string; partnerBookingId?: string }> {
    const startsAt = new Date(Date.now() + startsIn)
    const [session] = await harness.db
      .insert(schema.ptSessions)
      .values({
        tenantId: one.id,
        instructorId: teacher.staffId,
        locationId: one.locationId,
        roomId: one.roomId,
        startsAt,
        endsAt: new Date(startsAt.getTime() + HOUR),
        sessionType: partner ? '2on1' : '1on1',
        capacityOnline: partner ? 2 : 1,
        scheduledAt: new Date(),
        scheduledByStaffId: adminAtOne.staffId,
      })
      .returning({ id: schema.ptSessions.id })
    const seat = async (clientId: string, paid: { clientPackageId: string | null; creditsOrSessionsUsed: number }) => {
      await harness.db.insert(schema.ptSessionClients).values({ tenantId: one.id, ptSessionId: session!.id, clientId })
      const n = ++ptBookings
      const [booking] = await harness.db
        .insert(schema.bookings)
        .values({
          tenantId: one.id,
          clientId,
          kind: 'pt',
          ptSessionId: session!.id,
          ...paid,
          qrToken: `pt-no-show-${n}-${run}`,
          code: `RT-N${n}${run.slice(-4).toUpperCase()}`,
        })
        .returning({ id: schema.bookings.id })
      return booking!.id
    }
    const bookingId = await seat(who.clientId, { clientPackageId, creditsOrSessionsUsed: partner ? 2 : 1 })
    if (!partner) return { bookingId }
    return { bookingId, partnerBookingId: await seat(partner.clientId, { clientPackageId: null, creditsOrSessionsUsed: 0 }) }
  }

  async function reply(res: Response): Promise<Reply> {
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : null }
  }

  const post = async (path: string, headers: Record<string, string>, body?: unknown) =>
    reply(
      await harness.app.request(path, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    )

  const tick = (who: { headers: Record<string, string> }, bookingId: string, attended: boolean, audience: 'admin' | 'instructor' = 'admin') =>
    post(`/api/v1/portal/${audience}/check-in/manual`, who.headers, { booking_id: bookingId, attended })

  const scan = (who: { headers: Record<string, string> }, body: { qr_token?: string; code?: string }, audience: 'admin' | 'instructor' = 'admin') =>
    post(`/api/v1/portal/${audience}/check-in/scan`, who.headers, body)

  const noShow = (who: { headers: Record<string, string> }, bookingId: string, audience: 'admin' | 'instructor' = 'admin') =>
    post(`/api/v1/portal/${audience}/bookings/${bookingId}/no-show`, who.headers)

  async function classDetail(who: Staff, classId: string) {
    const res = await reply(await harness.app.request(`/api/v1/portal/admin/schedule/classes/${classId}`, { headers: who.headers }))
    assert.equal(res.status, 200, JSON.stringify(res.body))
    return res.body as {
      check_in_state: string
      attendees: { booking_id: string; check_in_state: string }[]
    }
  }

  async function bookingRow(bookingId: string) {
    const [row] = await harness.db.select().from(schema.bookings).where(eq(schema.bookings.id, bookingId))
    assert.ok(row, `no booking row ${bookingId}`)
    return row
  }

  const checkInsOf = (bookingId: string) =>
    harness.db.select().from(schema.checkIns).where(eq(schema.checkIns.bookingId, bookingId))

  const cancellationsOf = (bookingId: string) =>
    harness.db.select().from(schema.cancellations).where(eq(schema.cancellations.bookingId, bookingId))

  async function creditsLeft(who: Member): Promise<number> {
    const [row] = await harness.db
      .select({ left: schema.clientPackages.creditsOrSessionsRemaining })
      .from(schema.clientPackages)
      .where(eq(schema.clientPackages.id, who.clientPackageId))
    assert.ok(row)
    return row.left!
  }

  /**
   * The member's credit ledger on their bundle: every recorded movement, in
   * order. A class booking's own debit is carried on the booking
   * (`credits_or_sessions_used`) and writes no row here (book.ts), so for these
   * members an empty ledger means nothing was ever handed back.
   */
  async function ledger(who: Member): Promise<number[]> {
    const rows = await harness.db
      .select({ delta: schema.manualAdjustments.delta })
      .from(schema.manualAdjustments)
      .where(eq(schema.manualAdjustments.clientPackageId, who.clientPackageId))
      .orderBy(schema.manualAdjustments.createdAt)
    return rows.map(r => r.delta)
  }

  /** What a booking and its money look like, for "nothing changed" assertions. */
  async function snapshot(who: Member, bookingId: string) {
    return {
      booking: await bookingRow(bookingId),
      checkIns: (await checkInsOf(bookingId)).length,
      cancellations: (await cancellationsOf(bookingId)).length,
      credits: await creditsLeft(who),
      ledger: await ledger(who),
    }
  }

  before(async () => {
    harness = await startTestApp()
    schema = await import('../db/schema')
    classTypesSvc = inTenantContext(await import('../services/catalog/class-types'))
    classPackagesSvc = inTenantContext(await import('../services/packages/class-packages'))
    ptPackagesSvc = inTenantContext(await import('../services/packages/pt-packages'))
    purchaseSvc = inTenantContext(await import('../services/packages/purchase'))

    one = await studio(harness.tenants.one)
    two = await studio(harness.tenants.two)
    adminAtOne = await staff(one, 'desk', 'admin')
    teacherAtOne = await staff(one, 'teacher', 'instructor')
    otherTeacherAtOne = await staff(one, 'other-teacher', 'instructor')
    adminAtTwo = await staff(two, 'desk', 'admin')
  })

  after(async () => {
    if (!harness) return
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
    await harness.db.execute(sql`DELETE FROM pt_packages WHERE name = ${PACKAGE_NAME}`)
    await harness.db.execute(sql`DELETE FROM classes WHERE created_by_staff_id IN (${staffIds})`)
    await harness.db.execute(sql`DELETE FROM pt_sessions WHERE scheduled_by_staff_id IN (${staffIds})`)
    await harness.db.execute(sql`DELETE FROM workshop_tiers WHERE workshop_id IN (SELECT id FROM workshops WHERE name = ${WORKSHOP_NAME})`)
    await harness.db.execute(sql`DELETE FROM workshops WHERE name = ${WORKSHOP_NAME}`)
    await harness.db.execute(sql`DELETE FROM class_types WHERE name = ${CLASS_TYPE_NAME}`)
    await harness.db.execute(sql`DELETE FROM instructors WHERE staff_user_id IN (${staffIds})`)
    await harness.db.execute(sql`DELETE FROM staff_users WHERE email LIKE ${ours}`)
    await harness.db.execute(sql`DELETE FROM email_log WHERE recipient_email LIKE ${ours}`)
    await harness.db.execute(sql`DELETE FROM client_auth_users WHERE email LIKE ${ours}`)
    await harness.db.execute(sql`DELETE FROM staff_auth_users WHERE email LIKE ${ours}`)
    await harness.close()
  })

  test('CHK-01 every booking carries its own QR token and code, even two of the same member', async () => {
    const ana = await member(one, 'Ana Codes')
    const bo = await member(one, 'Bo Codes')
    const classId = await addClass(one, 3 * DAY, teacherAtOne)
    const first = await book(ana, classId)
    const second = await book(ana, await addClass(one, 4 * DAY, teacherAtOne))
    const third = await book(bo, classId)

    const all = [first, second, third]
    assert.equal(new Set(all.map(b => b.qrToken)).size, 3, 'three bookings, three QR tokens')
    assert.equal(new Set(all.map(b => b.code)).size, 3, 'three bookings, three codes')
    for (const b of all) {
      const row = await bookingRow(b.bookingId)
      assert.equal(row.qrToken, b.qrToken)
      assert.equal(row.code, b.code)
      assert.match(b.code, /^RT-[0-9A-HJKMNP-TV-Z]{6}$/)
    }
  })

  test('CHK-02 a scanned QR checks in that booking on its own session, and no other', async () => {
    const cy = await member(one, 'Cy Scanned')
    const now = await addClass(one, 3 * DAY, teacherAtOne)
    const later = await addClass(one, 4 * DAY, teacherAtOne)
    const today = await book(cy, now)
    const tomorrow = await book(cy, later)
    await moveClass(now, 5 * MINUTE)

    const res = await scan(adminAtOne, { qr_token: today.qrToken })

    assert.equal(res.status, 200, JSON.stringify(res.body))
    assert.equal(res.body.booking_id, today.bookingId)
    assert.equal(res.body.session.id, now, 'the session comes from the booking, not from the desk')
    assert.equal(res.body.member.id, cy.clientId)
    assert.equal((await bookingRow(today.bookingId)).checkInState, 'attended')
    assert.equal((await checkInsOf(today.bookingId))[0]?.method, 'qr')
    // The member's other booking is untouched.
    assert.equal((await bookingRow(tomorrow.bookingId)).checkInState, 'pending')
    assert.equal((await checkInsOf(tomorrow.bookingId)).length, 0)
    // Checking in spends nothing further.
    assert.equal(await creditsLeft(cy), 8)
    assert.deepEqual(await ledger(cy), [])
  })

  test('CHK-03 a code typed in lower case resolves to the same booking as the upper-case code', async () => {
    const di = await member(one, 'Di Lower')
    const classId = await addClass(one, 3 * DAY, teacherAtOne)
    const { bookingId, code } = await book(di, classId)
    await moveClass(classId, 5 * MINUTE)

    const lower = await scan(adminAtOne, { code: code.toLowerCase() })
    assert.equal(lower.status, 200, JSON.stringify(lower.body))
    assert.equal(lower.body.booking_id, bookingId)
    assert.equal(lower.body.outcome, 'checked_in')

    const upper = await scan(adminAtOne, { code })
    assert.equal(upper.body.booking_id, bookingId)
    assert.equal(upper.body.outcome, 'already_checked_in')
    assert.equal((await checkInsOf(bookingId)).length, 1)
  })

  test("CHK-04 the main instructor marks their started class's booking attended and undoes it; the admin's no-show route is not theirs", async () => {
    const ed = await member(one, 'Ed Taught')
    const { bookingId } = await bookStarted(ed, teacherAtOne)

    const marked = await tick(teacherAtOne, bookingId, true, 'instructor')
    assert.equal(marked.status, 200, JSON.stringify(marked.body))
    assert.equal(marked.body.check_in_state, 'attended')
    let row = await bookingRow(bookingId)
    assert.equal(row.checkInState, 'attended')
    assert.equal(row.state, 'confirmed')
    const [checkIn] = await checkInsOf(bookingId)
    assert.equal(checkIn?.checkedInByStaffId, teacherAtOne.staffId)
    assert.equal(checkIn?.method, 'manual')

    const undone = await tick(teacherAtOne, bookingId, false, 'instructor')
    assert.equal(undone.status, 200, JSON.stringify(undone.body))
    assert.equal(undone.body.check_in_state, 'pending')
    row = await bookingRow(bookingId)
    assert.equal(row.checkInState, 'pending')
    assert.equal((await checkInsOf(bookingId)).length, 0)

    // Their own no-show is CHK-35's; the admin route is not theirs.
    assert.equal((await noShow(teacherAtOne, bookingId)).status, 403)
    row = await bookingRow(bookingId)
    assert.equal(row.state, 'confirmed')
    assert.equal(row.checkInState, 'pending')
    assert.equal(await creditsLeft(ed), 9)
    assert.deepEqual(await ledger(ed), [])
  })

  test('CHK-05 an admin marks attended on a started class whoever teaches it', async () => {
    const fi = await member(one, 'Fi Admin')
    const { bookingId } = await bookStarted(fi, otherTeacherAtOne)

    const res = await tick(adminAtOne, bookingId, true)

    assert.equal(res.status, 200, JSON.stringify(res.body))
    const row = await bookingRow(bookingId)
    assert.equal(row.checkInState, 'attended')
    assert.equal(row.state, 'confirmed')
    assert.equal((await checkInsOf(bookingId))[0]?.checkedInByStaffId, adminAtOne.staffId)
    assert.equal(await creditsLeft(fi), 9)
    assert.deepEqual(await ledger(fi), [])
    assert.equal((await cancellationsOf(bookingId)).length, 0)
  })

  test('CHK-06 a no-show on a started class keeps the credit spent and writes no cancellation', async () => {
    const gi = await member(one, 'Gi Absent')
    const classId = await addClass(one, 3 * DAY, teacherAtOne)
    const { bookingId } = await book(gi, classId)

    // Not before the class has started: nothing moves.
    const early = await noShow(adminAtOne, bookingId)
    assert.equal(early.status, 422)
    assert.equal(early.body.error, 'session_not_started')
    assert.equal((await bookingRow(bookingId)).state, 'confirmed')

    await moveClass(classId, -HOUR)
    const res = await noShow(adminAtOne, bookingId)

    assert.equal(res.status, 200, JSON.stringify(res.body))
    const row = await bookingRow(bookingId)
    assert.equal(row.state, 'no_show')
    assert.equal(row.checkInState, 'no_show')
    assert.equal(row.refundOutcome, 'forfeited')
    assert.equal(await creditsLeft(gi), 9)
    assert.equal(row.creditsOrSessionsUsed, 1, 'the booking debit stands')
    assert.deepEqual(await ledger(gi), [], 'and nothing is credited back')
    assert.equal((await cancellationsOf(bookingId)).length, 0)
    // No money moves either: no Purchase is opened, refunded or touched.
    assert.deepEqual(
      await harness.db.select().from(schema.purchases).where(eq(schema.purchases.clientId, gi.clientId)),
      [],
    )
    // A no-show twice is refused, and still returns nothing.
    assert.equal((await noShow(adminAtOne, bookingId)).status, 409)
    assert.equal(await creditsLeft(gi), 9)
  })

  test('CHK-33 a booking cancelled, or already a no-show, is refused a no-show as not_confirmed, and nothing moves', async () => {
    const da = await member(one, 'Da Refused')
    const absent = await bookStarted(da, teacherAtOne)
    assert.equal((await noShow(adminAtOne, absent.bookingId)).status, 200)
    const gone = await bookStarted(da, teacherAtOne)
    const cancel = await post(`/api/v1/portal/admin/bookings/${gone.bookingId}/cancel`, adminAtOne.headers, { credit: 'return' })
    assert.equal(cancel.status, 200, JSON.stringify(cancel.body))

    for (const { bookingId } of [absent, gone]) {
      const was = await snapshot(da, bookingId)
      const res = await noShow(adminAtOne, bookingId)
      assert.equal(res.status, 409, JSON.stringify(res.body))
      assert.equal(res.body.error, 'not_confirmed')
      assert.deepEqual(await snapshot(da, bookingId), was)
    }
  })

  test('CHK-31 a booking checked in cannot be marked a no-show until its check-in is undone', async () => {
    const ab = await member(one, 'Ab Attended')
    const { bookingId } = await bookStarted(ab, teacherAtOne)
    assert.equal((await tick(adminAtOne, bookingId, true)).status, 200)
    const attended = await snapshot(ab, bookingId)

    // In the room and absent at once is no record: refused, as a cancel of an
    // attended booking is, and nothing moves.
    const refused = await noShow(adminAtOne, bookingId)
    assert.equal(refused.status, 409, JSON.stringify(refused.body))
    assert.equal(refused.body.error, 'booking_attended')
    assert.deepEqual(await snapshot(ab, bookingId), attended)

    // Undo the tick, and the no-show is the desk's to make.
    assert.equal((await tick(adminAtOne, bookingId, false)).status, 200)
    assert.equal((await noShow(adminAtOne, bookingId)).status, 200)
    const row = await bookingRow(bookingId)
    assert.equal(row.state, 'no_show')
    assert.equal(row.checkInState, 'no_show')
    assert.equal((await checkInsOf(bookingId)).length, 0)
    assert.equal(await creditsLeft(ab), 9)
  })

  test('CHK-32 undoing a no-show puts the booking back to booked and not checked in, the credit still spent', async () => {
    const cb = await member(one, 'Cb Undone')
    const { bookingId } = await bookStarted(cb, teacherAtOne)
    assert.equal((await noShow(adminAtOne, bookingId)).status, 200)

    const undone = await tick(teacherAtOne, bookingId, false, 'instructor')
    assert.equal(undone.status, 200, JSON.stringify(undone.body))
    assert.equal(undone.body.check_in_state, 'pending')
    const row = await bookingRow(bookingId)
    assert.equal(row.state, 'confirmed', 'no longer a no-show anywhere it is counted')
    assert.equal(row.checkInState, 'pending')
    assert.equal(row.refundOutcome, 'n_a', 'nothing forfeited by a no-show that was taken back')
    assert.equal(await creditsLeft(cb), 9)
    assert.deepEqual(await ledger(cb), [])
    assert.equal((await cancellationsOf(bookingId)).length, 0)

    // It can be marked again, either way.
    assert.equal((await noShow(adminAtOne, bookingId)).status, 200)
  })

  test('CHK-35 the main instructor marks a no-show on their started class and undoes it: the credit stays spent and the history names them', async () => {
    // A permission this needs none of: attendance is part of teaching.
    await harness.db.update(schema.instructors).set({ permissions: [] }).where(eq(schema.instructors.staffUserId, teacherAtOne.staffId))
    try {
      const dee = await member(one, 'Dee Absent')
      const classId = await addClass(one, 3 * DAY, teacherAtOne)
      const { bookingId } = await book(dee, classId)

      const early = await noShow(teacherAtOne, bookingId, 'instructor')
      assert.equal(early.status, 422, JSON.stringify(early.body))
      assert.equal(early.body.error, 'session_not_started')

      await moveClass(classId, -HOUR)
      assert.equal((await tick(teacherAtOne, bookingId, true, 'instructor')).status, 200)
      const attended = await noShow(teacherAtOne, bookingId, 'instructor')
      assert.equal(attended.status, 409, JSON.stringify(attended.body))
      assert.equal(attended.body.error, 'booking_attended')
      assert.equal((await tick(teacherAtOne, bookingId, false, 'instructor')).status, 200)

      const marked = await noShow(teacherAtOne, bookingId, 'instructor')
      assert.equal(marked.status, 200, JSON.stringify(marked.body))
      let row = await bookingRow(bookingId)
      assert.deepEqual([row.state, row.checkInState, row.refundOutcome], ['no_show', 'no_show', 'forfeited'])
      assert.equal(await creditsLeft(dee), 9)
      assert.equal((await cancellationsOf(bookingId)).length, 0)
      const moved = (
        await harness.db.select().from(schema.creditMovements).where(eq(schema.creditMovements.bookingId, bookingId))
      ).filter(m => m.cause === 'no_show')
      assert.deepEqual(
        moved.map(m => [m.delta, m.actor, m.actedByStaffId]),
        [[0, 'staff', teacherAtOne.staffId]],
      )

      const again = await noShow(teacherAtOne, bookingId, 'instructor')
      assert.equal(again.status, 409, JSON.stringify(again.body))
      assert.equal(again.body.error, 'not_confirmed')

      assert.equal((await tick(teacherAtOne, bookingId, false, 'instructor')).status, 200)
      row = await bookingRow(bookingId)
      assert.deepEqual([row.state, row.checkInState, row.refundOutcome], ['confirmed', 'pending', 'n_a'])
      assert.equal(await creditsLeft(dee), 9)
    } finally {
      await harness.db
        .update(schema.instructors)
        .set({ permissions: ['schedule_classes', 'take_pt_bookings', 'manage_rosters'] })
        .where(eq(schema.instructors.staffUserId, teacherAtOne.staffId))
    }
  })

  test("CHK-36 an instructor is refused a no-show, or its undo, on another instructor's class, even one they support, on another's private session, and on any workshop", async () => {
    const eli = await member(one, 'Eli Theirs')
    const { bookingId, classId } = await bookStarted(eli, otherTeacherAtOne)
    await harness.db
      .insert(schema.classSupportingInstructors)
      .values({ tenantId: one.id, classId, instructorId: teacherAtOne.staffId })
    const untouched = await snapshot(eli, bookingId)
    const refused = await noShow(teacherAtOne, bookingId, 'instructor')
    assert.equal(refused.status, 403, JSON.stringify(refused.body))
    assert.equal(refused.body.error, 'not_your_session')
    assert.deepEqual(await snapshot(eli, bookingId), untouched)

    assert.equal((await noShow(adminAtOne, bookingId)).status, 200)
    const absent = await snapshot(eli, bookingId)
    for (const res of [
      await noShow(teacherAtOne, bookingId, 'instructor'),
      await tick(teacherAtOne, bookingId, false, 'instructor'),
    ]) {
      assert.equal(res.status, 403, JSON.stringify(res.body))
      assert.equal(res.body.error, 'not_your_session')
    }
    assert.deepEqual(await snapshot(eli, bookingId), absent)

    const theirs = await bookPtSession(eli, otherTeacherAtOne, -HOUR)
    const [workshop] = await harness.db
      .insert(schema.workshops)
      .values({ tenantId: one.id, name: WORKSHOP_NAME, locationId: one.locationId, createdByStaffId: adminAtOne.staffId })
      .returning({ id: schema.workshops.id })
    const [tier] = await harness.db
      .insert(schema.workshopTiers)
      .values({ tenantId: one.id, workshopId: workshop!.id, name: 'Full', regularPriceSgd: '80.00', ord: 1 })
      .returning({ id: schema.workshopTiers.id })
    const [place] = await harness.db
      .insert(schema.bookings)
      .values({
        tenantId: one.id,
        clientId: eli.clientId,
        kind: 'workshop',
        workshopId: workshop!.id,
        workshopTierId: tier!.id,
        creditsOrSessionsUsed: 0,
        listPriceSgd: '80.00',
        amountPaidSgd: '80.00',
        qrToken: `workshop-no-show-${run}`,
        code: `RT-M${run.slice(-5).toUpperCase()}`,
      })
      .returning({ id: schema.bookings.id })
    for (const [kind, id] of [['pt', theirs.bookingId], ['workshop', place!.id]] as const) {
      const res = await noShow(teacherAtOne, id, 'instructor')
      assert.equal(res.status, 403, `${kind}: ${JSON.stringify(res.body)}`)
      assert.equal(res.body.error, 'not_your_session')
      assert.equal((await bookingRow(id)).state, 'confirmed')
    }

    // Nor may they take back the no-show an Admin marked on that session.
    assert.equal((await noShow(adminAtOne, theirs.bookingId)).status, 200)
    const undo = await tick(teacherAtOne, theirs.bookingId, false, 'instructor')
    assert.equal(undo.status, 403, JSON.stringify(undo.body))
    assert.equal((await bookingRow(theirs.bookingId)).state, 'no_show')
  })

  test('CHK-40 an instructor marks a no-show on their own started private session and undoes it, as on a class, so its check-in can be finished without an admin', async () => {
    const fay = await member(one, 'Fay Absent')
    const early = await bookPtSession(fay, teacherAtOne, DAY)
    const refused = await noShow(teacherAtOne, early.bookingId, 'instructor')
    assert.equal(refused.status, 422, JSON.stringify(refused.body))
    assert.equal(refused.body.error, 'session_not_started')

    // Paid from a private-session package, on a 2-on-1 whose partner did come.
    const gil = await member(one, 'Gil Partner')
    const ptPackage = await ptPackagesSvc.createPtPackage(one.id, {
      name: PACKAGE_NAME,
      sessionType: '2on1',
      numSessions: 10,
      validityDays: 90,
      priceSgd: '900.00',
    })
    const { clientPackageId } = await purchaseSvc.grantPackage(one.id, {
      clientId: fay.clientId,
      purchaseId: null,
      amountSgd: '900.00',
      packageKind: 'pt',
      packageId: ptPackage.id,
    })
    const paying: Member = { ...fay, clientPackageId }
    const { bookingId, partnerBookingId } = await bookPtSession(fay, teacherAtOne, -HOUR, { clientPackageId, partner: gil })
    assert.equal((await tick(teacherAtOne, bookingId, true, 'instructor')).status, 200)
    const attended = await noShow(teacherAtOne, bookingId, 'instructor')
    assert.equal(attended.status, 409, JSON.stringify(attended.body))
    assert.equal(attended.body.error, 'booking_attended')
    assert.equal((await tick(teacherAtOne, bookingId, false, 'instructor')).status, 200)

    const sessionsLeft = await creditsLeft(paying)
    const marked = await noShow(teacherAtOne, bookingId, 'instructor')
    assert.equal(marked.status, 200, JSON.stringify(marked.body))
    let row = await bookingRow(bookingId)
    assert.deepEqual([row.state, row.checkInState, row.refundOutcome], ['no_show', 'no_show', 'forfeited'])
    assert.equal((await cancellationsOf(bookingId)).length, 0)
    assert.equal(await creditsLeft(paying), sessionsLeft, 'nothing is returned')
    const moved = await harness.db.select().from(schema.creditMovements).where(eq(schema.creditMovements.bookingId, bookingId))
    assert.deepEqual(
      moved.map(m => [m.cause, m.delta, m.actor, m.actedByStaffId]),
      [['no_show', 0, 'staff', teacherAtOne.staffId]],
    )
    assert.equal((await bookingRow(partnerBookingId!)).checkInState, 'pending', 'the partner is decided on their own')
    assert.equal((await tick(teacherAtOne, partnerBookingId!, true, 'instructor')).status, 200)
    assert.equal((await bookingRow(bookingId)).checkInState, 'no_show')

    assert.equal((await tick(teacherAtOne, bookingId, false, 'instructor')).status, 200)
    row = await bookingRow(bookingId)
    assert.deepEqual([row.state, row.checkInState, row.refundOutcome], ['confirmed', 'pending', 'n_a'])
    assert.equal(await creditsLeft(paying), sessionsLeft)
  })

  test("CHK-07 a session's check-in completes once every roster row is attended or no-show", async () => {
    const hu = await member(one, 'Hu Roster')
    const ida = await member(one, 'Ida Roster')
    const classId = await addClass(one, 3 * DAY, teacherAtOne)
    const hus = await book(hu, classId)
    const idas = await book(ida, classId)
    await moveClass(classId, -HOUR)

    assert.equal((await classDetail(adminAtOne, classId)).check_in_state, 'pending')

    assert.equal((await tick(adminAtOne, hus.bookingId, true)).status, 200)
    assert.equal((await classDetail(adminAtOne, classId)).check_in_state, 'pending', 'one row still undecided')

    assert.equal((await noShow(adminAtOne, idas.bookingId)).status, 200)
    const detail = await classDetail(adminAtOne, classId)
    assert.equal(detail.check_in_state, 'completed')
    // The no-show is still on the roster: it is a decision, not a disappearance.
    assert.deepEqual(
      detail.attendees.map(a => [a.booking_id, a.check_in_state]).sort(),
      [
        [hus.bookingId, 'attended'],
        [idas.bookingId, 'no_show'],
      ].sort(),
    )

    // Undoing one reopens it.
    assert.equal((await tick(adminAtOne, hus.bookingId, false)).status, 200)
    assert.equal((await classDetail(adminAtOne, classId)).check_in_state, 'pending')
  })

  test('CHK-08 a cancelled booking cannot be checked in, and stays cancelled', async () => {
    const jo = await member(one, 'Jo Cancelled')
    const classId = await addClass(one, 3 * DAY, teacherAtOne)
    const { bookingId, code, qrToken } = await book(jo, classId)
    const cancelled = await reply(
      await harness.app.request(`/api/v1/me/bookings/${bookingId}`, { method: 'DELETE', headers: jo.headers }),
    )
    assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body))
    await moveClass(classId, -HOUR)
    const untouched = await snapshot(jo, bookingId)
    assert.equal(untouched.booking.state, 'cancelled')
    assert.equal(untouched.credits, 10)

    for (const attempt of [
      () => tick(adminAtOne, bookingId, true),
      () => tick(teacherAtOne, bookingId, true, 'instructor'),
      () => scan(adminAtOne, { code }),
      () => scan(adminAtOne, { qr_token: qrToken }),
    ]) {
      const res = await attempt()
      assert.equal(res.status, 409, JSON.stringify(res.body))
      assert.equal(res.body.error, 'booking_cancelled')
    }
    assert.equal((await noShow(adminAtOne, bookingId)).status, 409)

    assert.deepEqual(await snapshot(jo, bookingId), untouched)
  })

  test('CHK-09, CHK-37 a workshop booking is not check-in tracked: every way in refuses it, and the desk is told whose it is and which workshop', async () => {
    const ky = await member(one, 'Ky Workshop')
    const [workshop] = await harness.db
      .insert(schema.workshops)
      .values({ tenantId: one.id, name: WORKSHOP_NAME, locationId: one.locationId, createdByStaffId: adminAtOne.staffId })
      .returning({ id: schema.workshops.id })
    const [tier] = await harness.db
      .insert(schema.workshopTiers)
      .values({ tenantId: one.id, workshopId: workshop!.id, name: 'Full', regularPriceSgd: '80.00', ord: 1 })
      .returning({ id: schema.workshopTiers.id })
    const [booking] = await harness.db
      .insert(schema.bookings)
      .values({
        tenantId: one.id,
        clientId: ky.clientId,
        kind: 'workshop',
        workshopId: workshop!.id,
        workshopTierId: tier!.id,
        creditsOrSessionsUsed: 0,
        listPriceSgd: '80.00',
        amountPaidSgd: '80.00',
        qrToken: `workshop-token-${run}`,
        code: `RT-W${run.slice(-5).toUpperCase()}`,
      })
      .returning()
    const untouched = await bookingRow(booking!.id)

    for (const [res, error] of [
      [await tick(adminAtOne, booking!.id, true), 'workshop_check_in_unsupported'],
      [await scan(adminAtOne, { code: booking!.code }), 'workshop_check_in_unsupported'],
      [await scan(adminAtOne, { qr_token: booking!.qrToken }), 'workshop_check_in_unsupported'],
      [await noShow(adminAtOne, booking!.id), 'workshop_no_show_unsupported'],
    ] as const) {
      assert.equal(res.status, 400, JSON.stringify(res.body))
      assert.equal(res.body.error, error)
    }
    assert.deepEqual(await bookingRow(booking!.id), untouched)
    assert.equal((await checkInsOf(booking!.id)).length, 0)

    // CHK-37: the desk is told what the code is, and an instructor who does not
    // teach the workshop only that it is one.
    const said = async (who: Staff, audience: 'admin' | 'instructor') =>
      (await scan(who, { code: booking!.code }, audience)).body.message
    assert.equal(
      await said(adminAtOne, 'admin'),
      `This is Ky Workshop’s booking for the workshop ${WORKSHOP_NAME}. Workshop attendance isn’t marked here.`,
    )
    assert.equal(await said(teacherAtOne, 'instructor'), 'This is a workshop booking. Workshop attendance isn’t marked here.')
    await harness.db
      .insert(schema.workshopInstructors)
      .values({ tenantId: one.id, workshopId: workshop!.id, instructorId: teacherAtOne.staffId, role: 'main' })
    assert.match(await said(teacherAtOne, 'instructor'), /^This is Ky Workshop’s booking/)
    await harness.db.update(schema.bookings).set({ state: 'cancelled' }).where(eq(schema.bookings.id, booking!.id))
    assert.equal(
      await said(adminAtOne, 'admin'),
      `This was Ky Workshop’s booking for the workshop ${WORKSHOP_NAME}, and it has been cancelled. Workshop attendance isn’t marked here.`,
    )
  })

  test("CHK-10 an instructor is refused check-in on another instructor's class or PT session", async () => {
    const lu = await member(one, 'Lu Theirs')
    const { bookingId, code } = await bookStarted(lu, otherTeacherAtOne)
    const untouched = await snapshot(lu, bookingId)

    for (const res of [
      await tick(teacherAtOne, bookingId, true, 'instructor'),
      await tick(teacherAtOne, bookingId, false, 'instructor'),
      await scan(teacherAtOne, { code }, 'instructor'),
    ]) {
      assert.equal(res.status, 403, JSON.stringify(res.body))
      assert.equal(res.body.error, 'not_your_session')
    }
    assert.deepEqual(await snapshot(lu, bookingId), untouched)

    // The same for a PT session.
    const startsAt = new Date(Date.now() - HOUR)
    const [session] = await harness.db
      .insert(schema.ptSessions)
      .values({
        tenantId: one.id,
        instructorId: otherTeacherAtOne.staffId,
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
    const [pt] = await harness.db
      .insert(schema.bookings)
      .values({
        tenantId: one.id,
        clientId: lu.clientId,
        kind: 'pt',
        ptSessionId: session!.id,
        creditsOrSessionsUsed: 1,
        qrToken: `pt-attendance-${run}`,
        code: `RT-Q${run.slice(-5).toUpperCase()}`,
      })
      .returning()
    const ptRefused = await tick(teacherAtOne, pt!.id, true, 'instructor')
    assert.equal(ptRefused.status, 403, JSON.stringify(ptRefused.body))
    assert.equal(ptRefused.body.error, 'not_your_session')
    assert.equal((await scan(teacherAtOne, { code: pt!.code }, 'instructor')).status, 403)
    assert.equal((await bookingRow(pt!.id)).checkInState, 'pending')
    assert.equal((await checkInsOf(pt!.id)).length, 0)

    // Its own instructor may.
    assert.equal((await tick(otherTeacherAtOne, pt!.id, true, 'instructor')).status, 200)
    assert.equal((await bookingRow(pt!.id)).checkInState, 'attended')
  })

  test('CHK-11 a finished session left unmarked is never flipped to no-show by the scheduled jobs', async () => {
    const mo = await member(one, 'Mo Unmarked')
    const classId = await addClass(one, 3 * DAY, teacherAtOne)
    const { bookingId } = await book(mo, classId)
    // Long over: it ended two days ago and nobody decided the row.
    await moveClass(classId, -2 * DAY)
    const untouched = await snapshot(mo, bookingId)
    assert.equal(untouched.booking.checkInState, 'pending')

    // Every scheduled job (`scheduledJobs`), fired as a cron tick fires it. The
    // clock is pinned to the present and to this studio's own 01:00, 03:00 and
    // 08:00 (the hours the daily jobs act on), and every job runs at each of
    // those instants: the 5- and 15-minute jobs act on any tick, a daily job on
    // the tick that is its studio's hour.
    const { scheduledJobs } = await import('../jobs')
    const { isDailySlot } = await import('../jobs/local-time')
    const [studioRow] = await harness.db
      .select({ timezone: schema.tenants.timezone })
      .from(schema.tenants)
      .where(eq(schema.tenants.id, one.id))
    assert.ok(studioRow)
    const { timezone } = studioRow
    const QUARTER = 15 * MINUTE
    const slotAt = (localHour: number) => {
      const from = Date.now()
      for (let t = Math.ceil(from / QUARTER) * QUARTER; t < from + 2 * DAY; t += QUARTER) {
        if (isDailySlot(timezone, localHour, new Date(t))) return new Date(t + 5 * MINUTE)
      }
      throw new Error(`no ${localHour}:00 slot for ${timezone}`)
    }
    try {
      for (const tick of [new Date(), slotAt(1), slotAt(3), slotAt(8)]) {
        harness.clock.set(tick)
        for (const job of Object.values(scheduledJobs)) await job()
      }
    } finally {
      harness.clock.reset()
    }

    const now = await snapshot(mo, bookingId)
    assert.equal(now.booking.state, 'confirmed')
    assert.equal(now.booking.checkInState, 'pending')
    assert.equal(now.booking.refundOutcome, untouched.booking.refundOutcome)
    assert.equal(now.credits, 9)
    assert.deepEqual(now.ledger, [])
    assert.equal(now.cancellations, 0)
    assert.equal((await classDetail(adminAtOne, classId)).check_in_state, 'pending')
  })

  test("another studio's staff cannot mark, undo or no-show a booking, and nothing moves", async () => {
    const ned = await member(one, 'Ned Elsewhere')
    const { bookingId, classId, code, qrToken } = await bookStarted(ned, teacherAtOne)
    const untouched = await snapshot(ned, bookingId)

    for (const res of [
      await tick(adminAtTwo, bookingId, true),
      await tick(adminAtTwo, bookingId, false),
      await noShow(adminAtTwo, bookingId),
      await scan(adminAtTwo, { code }),
      await scan(adminAtTwo, { qr_token: qrToken }),
    ]) {
      assert.equal(res.status, 404, JSON.stringify(res.body))
      assert.equal(res.body.error, 'booking_not_found')
    }
    const detail = await reply(
      await harness.app.request(`/api/v1/portal/admin/schedule/classes/${classId}`, { headers: adminAtTwo.headers }),
    )
    assert.equal(detail.status, 404)

    // Studio two's session carried to studio one's hostname is refused outright.
    const crossed = { headers: { ...adminAtTwo.headers, 'X-Tenant-Slug': one.slug } }
    assert.ok([401, 403].includes((await tick(crossed, bookingId, true)).status))
    assert.ok([401, 403].includes((await scan(crossed, { code })).status))
    assert.ok([401, 403].includes((await noShow(crossed, bookingId)).status))

    assert.deepEqual(await snapshot(ned, bookingId), untouched)
  })

  test('a member cannot mark attendance or a no-show, not even on their own booking', async () => {
    const oz = await member(one, 'Oz Self')
    const { bookingId, code } = await bookStarted(oz, teacherAtOne)
    const untouched = await snapshot(oz, bookingId)

    for (const res of [
      await scan(oz, { code }),
      await scan(oz, { code }, 'instructor'),
      await tick(oz, bookingId, true),
      await tick(oz, bookingId, true, 'instructor'),
      await noShow(oz, bookingId),
    ]) {
      assert.equal(res.status, 401, JSON.stringify(res.body))
    }
    assert.deepEqual(await snapshot(oz, bookingId), untouched)
  })
})
