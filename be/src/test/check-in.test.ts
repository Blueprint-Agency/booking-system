import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import { and, eq, sql } from 'drizzle-orm'
import { integrationTestsEnabled, inTenantContext, SKIP_REASON, startTestApp, type TestApp } from './harness'
import { inFlightTogether } from './in-flight'

const run = Date.now().toString(36)
const DOMAIN = `${run}.checkin.test`
// Not ending in "Flow" / "Bundle": isolation.test.ts purges by those suffixes.
const CLASS_TYPE_NAME = `Check-in class type ${run}`
const PACKAGE_NAME = `Check-in pass ${run}`
const MOVED_ROOM = `Check-in moved room ${run}`
const MINUTE = 60 * 1000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

/**
 * Front-desk check-in over real HTTP: a member's QR or typed code,
 * scanned by staff, ticks them `attended` on the roster.
 *
 * Every rule of check-in has a test here — the scan by token and by code,
 * the idempotent second scan, the Check-in Window either side, the refusals
 * (unknown, cancelled booking, cancelled class, wrong day, another studio's
 * code, an instructor on somebody else's class), and today's roster.
 */
describe('check-in over HTTP', { skip: integrationTestsEnabled ? false : SKIP_REASON }, () => {
  let harness!: TestApp
  let schema!: typeof import('../db/schema')
  let classTypesSvc!: typeof import('../services/catalog/class-types')
  let classPackagesSvc!: typeof import('../services/packages/class-packages')
  let purchaseSvc!: typeof import('../services/packages/purchase')
  let checkInSvc!: typeof import('../services/bookings/check-in')
  let dates!: typeof import('../services/schedule/series-dates')

  type Studio = {
    id: string
    slug: string
    locationId: string
    roomId: string
    classTypeId: string
    classPackageId: string
  }
  type Staff = { staffId: string; headers: Record<string, string> }
  type Member = { clientId: string; name: string; headers: Record<string, string> }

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
    await purchaseSvc.grantPackage(at.id, {
      clientId: client!.id,
      purchaseId: null,
      amountSgd: '200.00',
      packageKind: 'class',
      packageId: at.classPackageId,
    })
    return { clientId: client!.id, name, headers }
  }

  /** A class `startsIn` from now, taught by `teacher`. */
  const addClass = (at: Studio, startsIn: number, teacher: Staff) =>
    addClassAt(at, new Date(Date.now() + startsIn), teacher)

  async function addClassAt(at: Studio, startsAt: Date, teacher: Staff): Promise<string> {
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

  /** Books through the member's own route, and hands back what their app would show. */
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

  /** Moves a class, keeping it an hour long. */
  const moveClass = (classId: string, startsIn: number) => {
    const startsAt = new Date(Date.now() + startsIn)
    return harness.db
      .update(schema.classes)
      .set({ startsAt, endsAt: new Date(startsAt.getTime() + HOUR) })
      .where(eq(schema.classes.id, classId))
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

  async function tick(
    who: Staff,
    bookingId: string,
    attended: boolean,
    audience: 'admin' | 'instructor' = 'admin',
  ): Promise<{ status: number; body: any }> {
    const res = await harness.app.request(`/api/v1/portal/${audience}/check-in/manual`, {
      method: 'POST',
      headers: { ...who.headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ booking_id: bookingId, attended }),
    })
    return { status: res.status, body: await res.json() }
  }

  async function today(who: Staff, audience: 'admin' | 'instructor' = 'admin') {
    const res = await harness.app.request(`/api/v1/portal/${audience}/check-in`, { headers: who.headers })
    const text = await res.text()
    assert.equal(res.status, 200, text)
    return JSON.parse(text) as {
      date: string
      sessions: {
        kind: string
        id: string
        name: string
        check_in_opens_at: string
        roster: { booking_id: string; name: string; code: string; check_in_state: string; method: string | null }[]
      }[]
    }
  }

  const checkInsOf = (bookingId: string) =>
    harness.db.select().from(schema.checkIns).where(eq(schema.checkIns.bookingId, bookingId))

  async function bookingRow(bookingId: string) {
    const [row] = await harness.db.select().from(schema.bookings).where(eq(schema.bookings.id, bookingId))
    assert.ok(row)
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
    checkInSvc = inTenantContext(await import('../services/bookings/check-in'))
    dates = await import('../services/schedule/series-dates')

    one = await studio(harness.tenants.one)
    two = await studio(harness.tenants.two)
    adminAtOne = await staff(one, 'front-desk', 'admin')
    teacherAtOne = await staff(one, 'teacher', 'instructor')
    otherTeacherAtOne = await staff(one, 'other-teacher', 'instructor')
    adminAtTwo = await staff(two, 'front-desk', 'admin')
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
    await harness.db.execute(sql`DELETE FROM classes WHERE created_by_staff_id IN (${staffIds})`)
    await harness.db.execute(sql`DELETE FROM pt_sessions WHERE scheduled_by_staff_id IN (${staffIds})`)
    await harness.db.execute(sql`DELETE FROM rooms WHERE name LIKE ${`${MOVED_ROOM}%`}`)
    await harness.db.execute(sql`DELETE FROM class_types WHERE name = ${CLASS_TYPE_NAME}`)
    await harness.db.execute(sql`DELETE FROM instructors WHERE staff_user_id IN (${staffIds})`)
    await harness.db.execute(sql`DELETE FROM staff_users WHERE email LIKE ${ours}`)
    await harness.db.execute(sql`DELETE FROM email_log WHERE recipient_email LIKE ${ours}`)
    await harness.db.execute(sql`DELETE FROM client_auth_users WHERE email LIKE ${ours}`)
    await harness.db.execute(sql`DELETE FROM staff_auth_users WHERE email LIKE ${ours}`)
    await harness.close()
  })

  test('scanning a QR checks the member in: roster shows attended, and so does their own booking', async () => {
    const ana = await member(one, 'Ana Scan')
    const classId = await addClass(one, 10 * MINUTE, teacherAtOne)
    const { bookingId, qrToken } = await book(ana, classId)

    const res = await scan(adminAtOne, { qr_token: qrToken })

    assert.equal(res.status, 200, JSON.stringify(res.body))
    assert.equal(res.body.outcome, 'checked_in')
    assert.equal(res.body.booking_id, bookingId)
    assert.equal(res.body.member.name, 'Ana Scan')
    assert.equal(res.body.session.id, classId)
    assert.equal((await bookingRow(bookingId)).checkInState, 'attended')
    const [row] = await checkInsOf(bookingId)
    assert.equal(row?.method, 'qr')
    assert.equal(row?.checkedInByStaffId, adminAtOne.staffId)

    const session = (await today(adminAtOne)).sessions.find(s => s.id === classId)
    assert.ok(session, "today's list carries the class")
    const entry = session.roster.find(r => r.booking_id === bookingId)
    assert.equal(entry?.check_in_state, 'attended')
    assert.equal(entry?.method, 'qr')

    const mine = await harness.app.request(`/api/v1/me/bookings/${bookingId}`, { headers: ana.headers })
    assert.equal(((await mine.json()) as { check_in_state: string }).check_in_state, 'attended')
  })

  test('a typed code does the same, in any case, and records that it was typed', async () => {
    const ben = await member(one, 'Ben Code')
    const { bookingId, code } = await book(ben, await addClass(one, 5 * MINUTE, teacherAtOne))

    const res = await scan(adminAtOne, { code: ` ${code.toLowerCase()} ` })

    assert.equal(res.status, 200, JSON.stringify(res.body))
    assert.equal(res.body.outcome, 'checked_in')
    assert.equal((await bookingRow(bookingId)).checkInState, 'attended')
    assert.equal((await checkInsOf(bookingId))[0]?.method, 'code')
  })

  test('CHK-17 a second scan of the same code is a friendly no-op, never a second row', async () => {
    const cal = await member(one, 'Cal Twice')
    const { bookingId, qrToken, code } = await book(cal, await addClass(one, 5 * MINUTE, teacherAtOne))
    assert.equal((await scan(adminAtOne, { qr_token: qrToken })).status, 200)

    const again = await scan(adminAtOne, { code })

    assert.equal(again.status, 200, JSON.stringify(again.body))
    assert.equal(again.body.outcome, 'already_checked_in')
    assert.match(again.body.message, /already marked attended/i)
    const rows = await checkInsOf(bookingId)
    assert.equal(rows.length, 1)
    assert.equal(rows[0]?.method, 'qr', 'the first scan is the one on record')
  })

  test('CHK-18 check-in opens the studio’s window before the start, and not a minute earlier', async () => {
    const minutes = await windowOf(one)
    assert.ok(minutes > 1, 'the seeded window is wide enough to test inside')
    const dee = await member(one, 'Dee Early')
    const classId = await addClass(one, (minutes + 5) * MINUTE, teacherAtOne)
    const { bookingId, code } = await book(dee, classId)

    const early = await scan(adminAtOne, { code })
    assert.equal(early.status, 422, JSON.stringify(early.body))
    assert.equal(early.body.error, 'check_in_not_open')
    assert.ok(early.body.message, 'the refusal says when it opens')
    assert.ok(early.body.opens_at)
    // The tick is held to the same window.
    assert.equal((await tick(adminAtOne, bookingId, true)).body.error, 'check_in_not_open')
    assert.equal((await bookingRow(bookingId)).checkInState, 'pending')

    // Time passes: the class is now inside the window, still not started.
    await moveClass(classId, (minutes - 1) * MINUTE)
    const inside = await scan(adminAtOne, { code })
    assert.equal(inside.status, 200, JSON.stringify(inside.body))
    assert.equal((await bookingRow(bookingId)).checkInState, 'attended')

    // Undo is available inside the window too.
    assert.equal((await tick(adminAtOne, bookingId, false)).status, 200)
    assert.equal((await bookingRow(bookingId)).checkInState, 'pending')
  })

  test('CHK-21 a manual tick works early inside the window, but a no-show still waits for the start', async () => {
    const eve = await member(one, 'Eve Tick')
    const { bookingId } = await book(eve, await addClass(one, 5 * MINUTE, teacherAtOne))

    const noShow = await harness.app.request(`/api/v1/portal/admin/bookings/${bookingId}/no-show`, {
      method: 'POST',
      headers: adminAtOne.headers,
    })
    assert.equal(noShow.status, 422)
    assert.equal(((await noShow.json()) as { error: string }).error, 'session_not_started')

    const res = await tick(adminAtOne, bookingId, true)
    assert.equal(res.status, 200, JSON.stringify(res.body))
    assert.equal((await bookingRow(bookingId)).checkInState, 'attended')
    assert.equal((await checkInsOf(bookingId))[0]?.method, 'manual')
  })

  test("a scan is refused for a class on another day, even one that has finished", async () => {
    const fay = await member(one, 'Fay Yesterday')
    const classId = await addClass(one, 3 * DAY, teacherAtOne)
    const { code } = await book(fay, classId)

    const future = await scan(adminAtOne, { code })
    assert.equal(future.status, 422)
    assert.equal(future.body.error, 'check_in_not_open')

    await moveClass(classId, -2 * DAY)
    const past = await scan(adminAtOne, { code })
    assert.equal(past.status, 422, JSON.stringify(past.body))
    assert.equal(past.body.error, 'check_in_closed')
    assert.ok(past.body.message)
  })

  test("CHK-14 a manual tick still works on a past day's roster, where a scan is closed", async () => {
    const gil = await member(one, 'Gil Cleanup')
    const classId = await addClass(one, 5 * MINUTE, teacherAtOne)
    const { bookingId, code } = await book(gil, classId)
    await moveClass(classId, -2 * DAY)

    assert.equal((await scan(adminAtOne, { code })).body.error, 'check_in_closed')
    const res = await tick(adminAtOne, bookingId, true)
    assert.equal(res.status, 200, JSON.stringify(res.body))
    assert.equal((await bookingRow(bookingId)).checkInState, 'attended')
  })

  test('CHK-12 an instructor scanning or ticking their own class before its window opens is refused, and the booking stays pending', async () => {
    const hal = await member(one, 'Hal Early')
    const { bookingId, code, qrToken } = await book(hal, await addClass(one, 3 * DAY, teacherAtOne))

    for (const res of [
      await scan(teacherAtOne, { code }, 'instructor'),
      await scan(teacherAtOne, { qr_token: qrToken }, 'instructor'),
      await tick(teacherAtOne, bookingId, true, 'instructor'),
    ]) {
      assert.equal(res.status, 422, JSON.stringify(res.body))
      assert.equal(res.body.error, 'check_in_not_open')
    }
    assert.equal((await bookingRow(bookingId)).checkInState, 'pending')
    assert.equal((await checkInsOf(bookingId)).length, 0)
  })

  test('CHK-13 a booking scanned, undone, then ticked reads attended once, by the latest method and time', async () => {
    const ida = await member(one, 'Ida Again')
    const { bookingId, code } = await book(ida, await addClass(one, 5 * MINUTE, teacherAtOne))

    assert.equal((await scan(teacherAtOne, { code }, 'instructor')).body.outcome, 'checked_in')
    const [first] = await checkInsOf(bookingId)
    assert.equal(first?.method, 'code')
    assert.equal((await tick(teacherAtOne, bookingId, false, 'instructor')).status, 200)
    assert.equal((await tick(teacherAtOne, bookingId, true, 'instructor')).status, 200)

    const rows = await checkInsOf(bookingId)
    assert.equal(rows.length, 1)
    assert.equal(rows[0]!.method, 'manual')
    assert.ok(rows[0]!.checkedInAt > first!.checkedInAt, 'the time is the second check-in’s')
    const onRoster = (await today(teacherAtOne, 'instructor')).sessions.flatMap(s => s.roster).filter(r => r.booking_id === bookingId)
    assert.deepEqual(
      onRoster.map(r => [r.check_in_state, r.method]),
      [['attended', 'manual']],
    )
  })

  test('CHK-26 two staff scanning one booking at the same moment: one checks it in, the other is told it already is, one row', async () => {
    const jon = await member(one, 'Jon Twice')
    const { bookingId, code } = await book(jon, await addClass(one, 5 * MINUTE, teacherAtOne))

    const results = await inFlightTogether(harness.db, sql`SELECT id FROM bookings WHERE id = ${bookingId}`, [
      () => scan(adminAtOne, { code }),
      () => scan(teacherAtOne, { code }, 'instructor'),
    ])

    assert.deepEqual(
      results.map(r => [r.status, r.body.outcome]),
      [
        [200, 'checked_in'],
        [200, 'already_checked_in'],
      ],
    )
    assert.equal((await checkInsOf(bookingId)).length, 1)
  })

  /** What an edit that moved a session recorded of the check-ins it took back. */
  const resetsOf = async (sessionId: string) =>
    (
      await harness.db
        .select()
        .from(schema.auditLog)
        .where(and(eq(schema.auditLog.targetId, sessionId), eq(schema.auditLog.action, 'check_ins_reset')))
    ).map(a => ({ actor: a.actorStaffId, table: a.targetTable, payload: a.payload as any }))

  /** A room and an instructor of a moved session's own, so no other test's session is in its way. */
  async function apart(): Promise<{ roomId: string; teacher: Staff }> {
    const [room] = await harness.db
      .insert(schema.rooms)
      .values({ tenantId: one.id, locationId: one.locationId, name: `${MOVED_ROOM} ${++rooms}`, capacity: 20 })
      .returning({ id: schema.rooms.id })
    return { roomId: room!.id, teacher: await staff(one, `mover-${rooms}`, 'instructor') }
  }
  let rooms = 0

  const movedTo = (startsIn: number) => {
    const startsAt = new Date(Date.now() + startsIn)
    return { starts_at: startsAt.toISOString(), ends_at: new Date(startsAt.getTime() + HOUR).toISOString() }
  }
  const patch = async (path: string, body: unknown) => {
    const res = await harness.app.request(`/api/v1/portal/admin/${path}`, {
      method: 'PATCH',
      headers: { ...adminAtOne.headers, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    assert.equal(res.status, 200, await res.clone().text())
  }

  test('CHK-38 a class moved to a time its check-in is not open for takes back the early check-ins, on record, and its members can cancel; a short delay keeps them', async () => {
    const [uma, vic] = [await member(one, 'Uma Moved'), await member(one, 'Vic Not Yet')]
    const { roomId, teacher } = await apart()
    const classId = await addClass({ ...one, roomId }, 10 * MINUTE, teacher)
    const [early, absent] = [await book(uma, classId), await book(vic, classId)]
    assert.equal((await scan(adminAtOne, { code: early.code })).status, 200)
    const [row] = await checkInsOf(early.bookingId)

    // Ten minutes late: she is still here for it.
    await patch(`schedule/classes/${classId}`, movedTo(20 * MINUTE))
    assert.equal((await bookingRow(early.bookingId)).checkInState, 'attended')
    assert.deepEqual(await resetsOf(classId), [])

    await patch(`schedule/classes/${classId}`, movedTo(2 * DAY))
    assert.equal((await bookingRow(early.bookingId)).checkInState, 'pending')
    assert.equal((await checkInsOf(early.bookingId)).length, 0)
    const [reset, ...more] = await resetsOf(classId)
    assert.equal(more.length, 0)
    assert.equal(reset!.actor, adminAtOne.staffId)
    assert.equal(reset!.table, 'classes')
    assert.deepEqual(reset!.payload.check_ins, [
      {
        booking_id: early.bookingId,
        checked_in_at: row!.checkedInAt.toISOString(),
        checked_in_by_staff_id: adminAtOne.staffId,
        method: 'code',
      },
    ])

    for (const [who, bookingId] of [
      [uma, early.bookingId],
      [vic, absent.bookingId],
    ] as const) {
      const cancel = await harness.app.request(`/api/v1/me/bookings/${bookingId}`, { method: 'DELETE', headers: who.headers })
      assert.equal(cancel.status, 200, await cancel.text())
    }
  })

  test('CHK-38 a private session moved to a time its check-in is not open for takes back the early check-in too', async () => {
    const wes = await member(one, 'Wes Private')
    const { roomId, teacher } = await apart()
    const startsAt = new Date(Date.now() + 5 * MINUTE)
    const [session] = await harness.db
      .insert(schema.ptSessions)
      .values({
        tenantId: one.id,
        instructorId: teacher.staffId,
        locationId: one.locationId,
        roomId,
        startsAt,
        endsAt: new Date(startsAt.getTime() + HOUR),
        sessionType: '1on1',
        capacityOnline: 1,
        scheduledAt: new Date(),
        scheduledByStaffId: adminAtOne.staffId,
      })
      .returning({ id: schema.ptSessions.id })
    const [booking] = await harness.db
      .insert(schema.bookings)
      .values({
        tenantId: one.id,
        clientId: wes.clientId,
        kind: 'pt',
        ptSessionId: session!.id,
        creditsOrSessionsUsed: 1,
        qrToken: `pt-moved-${run}`,
        code: `RT-M${run.slice(-5).toUpperCase()}`,
      })
      .returning({ id: schema.bookings.id })
    assert.equal((await tick(adminAtOne, booking!.id, true)).status, 200)

    await patch(`pt-sessions/sessions/${session!.id}`, movedTo(3 * DAY))
    assert.equal((await bookingRow(booking!.id)).checkInState, 'pending')
    assert.equal((await checkInsOf(booking!.id)).length, 0)
    const [reset] = await resetsOf(session!.id)
    assert.equal(reset!.table, 'pt_sessions')
    assert.equal(reset!.payload.check_ins.length, 1)
  })

  test('CHK-39 staff can take a check-in back before the window opens, where making one is refused', async () => {
    const xia = await member(one, 'Xia Stuck')
    const classId = await addClass(one, 5 * MINUTE, teacherAtOne)
    const { bookingId } = await book(xia, classId)
    assert.equal((await tick(teacherAtOne, bookingId, true, 'instructor')).status, 200)
    // Left marked by a move made before moves took check-ins back.
    await moveClass(classId, 3 * DAY)

    const undone = await tick(teacherAtOne, bookingId, false, 'instructor')
    assert.equal(undone.status, 200, JSON.stringify(undone.body))
    assert.equal((await bookingRow(bookingId)).checkInState, 'pending')
    assert.equal((await checkInsOf(bookingId)).length, 0)
    const again = await tick(teacherAtOne, bookingId, true, 'instructor')
    assert.equal(again.body.error, 'check_in_not_open')
  })

  test('CHK-25 a PT session is checked in the same way, and listed with the day', async () => {
    const pia = await member(one, 'Pia Personal')
    const startsAt = new Date(Date.now() + 5 * MINUTE)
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
    const code = `RT-P${run.slice(-5).toUpperCase()}`
    const [booking] = await harness.db
      .insert(schema.bookings)
      .values({
        tenantId: one.id,
        clientId: pia.clientId,
        kind: 'pt',
        ptSessionId: session!.id,
        creditsOrSessionsUsed: 1,
        qrToken: `pt-token-${run}`,
        code,
      })
      .returning({ id: schema.bookings.id })

    const listed = (await today(teacherAtOne, 'instructor')).sessions.find(s => s.id === session!.id)
    assert.equal(listed?.kind, 'pt')
    assert.ok(listed.roster.some(r => r.booking_id === booking!.id))

    const res = await scan(teacherAtOne, { code }, 'instructor')
    assert.equal(res.status, 200, JSON.stringify(res.body))
    assert.equal(res.body.session.kind, 'pt')
    assert.equal(res.body.session.location.id, one.locationId)
    assert.equal((await bookingRow(booking!.id)).checkInState, 'attended')
  })

  test("the desk can narrow today's list to the Location it stands at", async () => {
    const classId = await addClass(one, 5 * MINUTE, teacherAtOne)
    const at = async (locationId: string) => {
      const res = await harness.app.request(`/api/v1/portal/admin/check-in?location_id=${locationId}`, {
        headers: adminAtOne.headers,
      })
      assert.equal(res.status, 200)
      return ((await res.json()) as { sessions: { id: string }[] }).sessions.map(s => s.id)
    }
    assert.ok((await at(one.locationId)).includes(classId))
    assert.ok(!(await at(two.locationId)).includes(classId))
  })

  test('CHK-19 unknown codes, cancelled bookings and cancelled classes are refused by name', async () => {
    const unknown = await scan(adminAtOne, { code: 'RT-ZZZZZZ' })
    assert.equal(unknown.status, 404)
    assert.equal(unknown.body.error, 'booking_not_found')
    assert.equal((await scan(adminAtOne, {})).status, 400)

    const gus = await member(one, 'Gus Cancelled')
    const classId = await addClass(one, 3 * DAY, teacherAtOne)
    const { bookingId, code } = await book(gus, classId)
    const cancel = await harness.app.request(`/api/v1/me/bookings/${bookingId}`, {
      method: 'DELETE',
      headers: gus.headers,
    })
    assert.equal(cancel.status, 200)
    await moveClass(classId, 5 * MINUTE)
    const cancelled = await scan(adminAtOne, { code })
    assert.equal(cancelled.status, 409)
    assert.equal(cancelled.body.error, 'booking_cancelled')

    const hal = await member(one, 'Hal Class Off')
    const offClass = await addClass(one, 5 * MINUTE, teacherAtOne)
    const booked = await book(hal, offClass)
    await harness.db.update(schema.classes).set({ lifecycle: 'cancelled' }).where(eq(schema.classes.id, offClass))
    const off = await scan(adminAtOne, { code: booked.code })
    assert.equal(off.status, 409)
    assert.equal(off.body.error, 'session_cancelled')
  })

  test('CXL-83 cancelling a class people are checked in to is refused until staff acknowledge it, and then who was checked in stays on record', async () => {
    const cancel = async (who: Staff, audience: 'admin' | 'instructor', classId: string, body?: unknown) => {
      const res = await harness.app.request(`/api/v1/portal/${audience}/schedule/classes/${classId}/cancel`, {
        method: 'POST',
        headers: { ...who.headers, 'Content-Type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })
      return { status: res.status, body: (await res.json()) as any }
    }
    for (const audience of ['admin', 'instructor'] as const) {
      const actor = audience === 'admin' ? adminAtOne : teacherAtOne
      const reason = audience === 'admin' ? {} : { reason: 'The aircon broke' }
      const classId = await addClass(one, 5 * MINUTE, teacherAtOne)
      const here = await book(await member(one, `Here ${audience}`), classId)
      const absent = await book(await member(one, `Absent ${audience}`), classId)
      await moveClass(classId, -20 * MINUTE)
      assert.equal((await tick(adminAtOne, here.bookingId, true)).status, 200)

      const refused = await cancel(actor, audience, classId, reason)
      assert.equal(refused.status, 409, JSON.stringify(refused.body))
      assert.equal(refused.body.error, 'class_has_check_ins')
      assert.equal(refused.body.checked_in, 1)
      assert.match(refused.body.message, /1 member is marked attended/)
      const [still] = await harness.db.select().from(schema.classes).where(eq(schema.classes.id, classId))
      assert.equal(still?.lifecycle, 'active')
      assert.equal((await bookingRow(here.bookingId)).checkInState, 'attended')
      assert.equal((await bookingRow(absent.bookingId)).state, 'confirmed')

      const done = await cancel(actor, audience, classId, { ...reason, allow_checked_in: true })
      assert.equal(done.status, 200, JSON.stringify(done.body))
      assert.equal(done.body.refunded_count, 2)
      assert.equal((await bookingRow(here.bookingId)).refundOutcome, 'credit_returned')

      const detail = await harness.app.request(`/api/v1/portal/admin/schedule/classes/${classId}`, { headers: adminAtOne.headers })
      const { cancelled_bookings } = (await detail.json()) as any
      const row = (id: string) => cancelled_bookings.find((b: any) => b.booking_id === id)
      assert.ok(row(here.bookingId).checked_in_at, 'the class still says who had been checked in')
      assert.equal(row(absent.bookingId).checked_in_at, null)

      const [audit] = await harness.db
        .select()
        .from(schema.auditLog)
        .where(sql`${schema.auditLog.targetId} = ${classId} AND ${schema.auditLog.action} LIKE '%/cancel'`)
      assert.deepEqual((audit?.payload as any).detail, { allow_checked_in: true, checked_in: 1 })
    }

    // Nobody checked in: nothing to acknowledge, started or not.
    const empty = await addClass(one, 5 * MINUTE, teacherAtOne)
    await book(await member(one, 'Nobody Ticked'), empty)
    await moveClass(empty, -20 * MINUTE)
    assert.equal((await cancel(adminAtOne, 'admin', empty)).status, 200)
  })

  test('CXL-85 cancelling anyway holds for the number staff were shown: with more checked in since, it is refused again with the new number, and the body is judged', async () => {
    for (const audience of ['admin', 'instructor'] as const) {
      const actor = audience === 'admin' ? adminAtOne : teacherAtOne
      const classId = await addClass(one, 5 * MINUTE, teacherAtOne)
      const cancel = async (body: Record<string, unknown>) => {
        const res = await harness.app.request(`/api/v1/portal/${audience}/schedule/classes/${classId}/cancel`, {
          method: 'POST',
          headers: { ...actor.headers, 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...(audience === 'instructor' ? { reason: 'The aircon broke' } : {}), ...body }),
        })
        return { status: res.status, body: (await res.json()) as any }
      }
      const first = await book(await member(one, `First ${audience}`), classId)
      const later = await book(await member(one, `Later ${audience}`), classId)
      await moveClass(classId, -20 * MINUTE)
      assert.equal((await tick(adminAtOne, first.bookingId, true)).status, 200)
      assert.equal((await cancel({})).body.checked_in, 1)

      assert.equal((await tick(adminAtOne, later.bookingId, true)).status, 200)
      const again = await cancel({ allow_checked_in: true, checked_in: 1 })
      assert.equal(again.status, 409, JSON.stringify(again.body))
      assert.equal(again.body.error, 'class_has_check_ins')
      assert.equal(again.body.checked_in, 2)
      assert.equal((await bookingRow(first.bookingId)).state, 'confirmed')

      for (const bad of [{ allow_checked_in: 'yes' }, { allow_checked_in: true, checked_in: -1 }]) {
        assert.equal((await cancel(bad)).status, 400, JSON.stringify(bad))
      }

      const done = await cancel({ allow_checked_in: true, checked_in: 2 })
      assert.equal(done.status, 200, JSON.stringify(done.body))
      assert.equal(done.body.refunded_count, 2)
    }
  })

  test("CHK-20 another studio's code resolves to nothing, and touches nothing", async () => {
    const ivy = await member(one, 'Ivy Elsewhere')
    const { bookingId, qrToken, code } = await book(ivy, await addClass(one, 5 * MINUTE, teacherAtOne))

    for (const body of [{ code }, { qr_token: qrToken }]) {
      const res = await scan(adminAtTwo, body)
      assert.equal(res.status, 404, JSON.stringify(res.body))
      assert.equal(res.body.error, 'booking_not_found')
      assert.deepEqual(Object.keys(res.body).sort(), ['error', 'message'], 'nothing about the booking leaks')
    }
    assert.equal((await bookingRow(bookingId)).checkInState, 'pending')
    assert.equal((await checkInsOf(bookingId)).length, 0)
  })

  const noShow = (who: Staff, bookingId: string) =>
    harness.app.request(`/api/v1/portal/admin/bookings/${bookingId}/no-show`, { method: 'POST', headers: who.headers })

  test('CHK-22 a member marked a no-show who is then checked in, by scan or by tick, is attended with the no-show and its forfeit cleared', async () => {
    for (const way of ['scan', 'tick'] as const) {
      const lou = await member(one, `Lou Late ${way}`)
      const classId = await addClass(one, 5 * MINUTE, teacherAtOne)
      const { bookingId, code } = await book(lou, classId)
      await moveClass(classId, -10 * MINUTE)
      assert.equal((await noShow(adminAtOne, bookingId)).status, 200)
      const missed = await bookingRow(bookingId)
      assert.equal(missed.state, 'no_show')
      assert.equal(missed.refundOutcome, 'forfeited')

      const res = way === 'scan' ? await scan(adminAtOne, { code }) : await tick(adminAtOne, bookingId, true)
      assert.equal(res.status, 200, JSON.stringify(res.body))

      const arrived = await bookingRow(bookingId)
      assert.equal(arrived.state, 'confirmed', way)
      assert.equal(arrived.checkInState, 'attended', way)
      assert.equal(arrived.refundOutcome, 'n_a', `${way}: the forfeit is cleared`)
      assert.equal((await checkInsOf(bookingId)).length, 1, way)
    }
  })

  test('CHK-27 a no-show on an Unlimited-paid booking moves nothing: no Credit movement, no cancellation, the plan’s end date unchanged', async () => {
    const max = await member(one, 'Max Plan')
    const ends = new Date(Date.now() + 20 * DAY)
    const [plan] = await harness.db
      .insert(schema.clientPackages)
      .values({
        tenantId: one.id,
        clientId: max.clientId,
        kind: 'unlimited',
        locationId: one.locationId,
        durationMonths: 1,
        expiresAt: ends,
        active: true,
        amountPaidSgd: '300.00',
        listPriceSgd: '300.00',
      })
      .returning({ id: schema.clientPackages.id })
    const classId = await addClass(one, 5 * MINUTE, teacherAtOne)
    const { bookingId } = await book(max, classId)
    const booked = await bookingRow(bookingId)
    assert.equal(booked.clientPackageId, plan!.id, 'the running plan paid')
    assert.equal(booked.creditsOrSessionsUsed, 0)
    await moveClass(classId, -10 * MINUTE)

    assert.equal((await noShow(adminAtOne, bookingId)).status, 200)

    assert.equal((await bookingRow(bookingId)).state, 'no_show')
    const [after] = await harness.db.select().from(schema.clientPackages).where(eq(schema.clientPackages.id, plan!.id))
    assert.equal(after!.expiresAt?.getTime(), ends.getTime(), 'the plan’s end date is unchanged')
    assert.equal(after!.active, true)
    const movements = await harness.db.select().from(schema.creditMovements).where(eq(schema.creditMovements.clientPackageId, plan!.id))
    assert.deepEqual(
      movements.filter(m => m.cause === 'no_show'),
      [],
      'no Credit movement records the no-show: a plan has nothing to keep',
    )
    assert.equal((await harness.db.select().from(schema.cancellations).where(eq(schema.cancellations.bookingId, bookingId))).length, 0)
  })

  test('an instructor checks in their own class and is refused anyone else’s', async () => {
    const jay = await member(one, 'Jay Mine')
    const kim = await member(one, 'Kim Theirs')
    const mine = await addClass(one, 5 * MINUTE, teacherAtOne)
    const theirs = await addClass(one, 5 * MINUTE, otherTeacherAtOne)
    const jayBooking = await book(jay, mine)
    const kimBooking = await book(kim, theirs)

    const ok = await scan(teacherAtOne, { code: jayBooking.code }, 'instructor')
    assert.equal(ok.status, 200, JSON.stringify(ok.body))

    const refused = await scan(teacherAtOne, { code: kimBooking.code }, 'instructor')
    assert.equal(refused.status, 403)
    assert.equal(refused.body.error, 'not_your_session')
    assert.equal((await bookingRow(kimBooking.bookingId)).checkInState, 'pending')

    const list = await today(teacherAtOne, 'instructor')
    assert.ok(list.sessions.some(s => s.id === mine))
    assert.ok(!list.sessions.some(s => s.id === theirs), 'an instructor sees their own sessions only')
    // An admin sees both.
    const all = await today(adminAtOne)
    assert.ok(all.sessions.some(s => s.id === mine) && all.sessions.some(s => s.id === theirs))
  })

  test("today's list leaves out other days, cancelled bookings and other studios", async () => {
    const lou = await member(one, 'Lou Roster')
    const tomorrow = await addClass(one, 2 * DAY, teacherAtOne)
    await book(lou, tomorrow)
    const list = await today(adminAtOne)
    assert.ok(!list.sessions.some(s => s.id === tomorrow))
    assert.match(list.date, /^\d{4}-\d{2}-\d{2}$/)

    const other = await today(adminAtTwo)
    const ourIds = new Set(list.sessions.map(s => s.id))
    assert.ok(!other.sessions.some(s => ourIds.has(s.id)))

    for (const session of list.sessions) {
      for (const entry of session.roster) {
        const row = await bookingRow(entry.booking_id)
        assert.notEqual(row.state, 'cancelled')
      }
    }
  })

  test("CHK-16: just before midnight, today's list carries tomorrow's first class once its window is open", async () => {
    const minutes = await windowOf(one)
    assert.ok(minutes > 1, 'the seeded window is wide enough to test inside')
    const [tenant] = await harness.db
      .select({ timezone: schema.tenants.timezone })
      .from(schema.tenants)
      .where(eq(schema.tenants.id, one.id))
    const tz = tenant!.timezone
    // A midnight three days out, so no other test's class shares either day.
    const midnight = dates.zonedInstant(dates.addDays(dates.localDateOf(new Date(), tz), 3), '00:00', tz)
    const now = new Date(midnight.getTime() - MINUTE)
    // Opens two minutes before midnight: a member at the desk now is checked in.
    const soon = await addClassAt(one, new Date(midnight.getTime() + (minutes - 2) * MINUTE), teacherAtOne)
    // Opens two minutes after midnight: still tomorrow's.
    const later = await addClassAt(one, new Date(midnight.getTime() + (minutes + 2) * MINUTE), teacherAtOne)
    const mia = await member(one, 'Mia Midnight')
    const { bookingId } = await book(mia, soon)

    const list = await checkInSvc.listCheckInDay(one.id, { staffId: adminAtOne.staffId, source: 'admin', now })

    assert.equal(list.date, dates.localDateOf(now, tz), 'the day is still today')
    const listed = list.sessions.find(s => s.id === soon)
    assert.ok(listed, "tomorrow's class inside the window is on today's list")
    assert.equal(listed.roster.find(r => r.bookingId === bookingId)?.checkInState, 'pending')
    assert.ok(!list.sessions.some(s => s.id === later), "a class whose window has not opened stays tomorrow's")
  })

  test("CHK-29 a past day's desk lists that day's session, an instructor sees only their own, and either can finish its check-in", async () => {
    const [tenant] = await harness.db
      .select({ timezone: schema.tenants.timezone })
      .from(schema.tenants)
      .where(eq(schema.tenants.id, one.id))
    const tz = tenant!.timezone
    const past = dates.addDays(dates.localDateOf(new Date(), tz), -3)
    // Midday, three studio-days ago: no other test's class shares the day.
    const startsAt = dates.zonedInstant(past, '12:00', tz)
    // Booked while still ahead, as a member can, then moved back in time.
    const mine = await addClass(one, 5 * MINUTE, teacherAtOne)
    const theirs = await addClass(one, 5 * MINUTE, otherTeacherAtOne)
    const ida = await member(one, 'Ida Overdue')
    const jon = await member(one, 'Jon Overdue')
    const idaBooking = await book(ida, mine)
    const jonBooking = await book(jon, mine)
    await book(await member(one, 'Kit Overdue'), theirs)
    for (const id of [mine, theirs]) {
      await harness.db
        .update(schema.classes)
        .set({ startsAt, endsAt: new Date(startsAt.getTime() + HOUR) })
        .where(eq(schema.classes.id, id))
    }

    const listFor = async (who: Staff, audience: 'admin' | 'instructor', query: string) => {
      const res = await harness.app.request(`/api/v1/portal/${audience}/check-in${query}`, { headers: who.headers })
      return { status: res.status, body: (await res.json()) as any }
    }

    const asAdmin = await listFor(adminAtOne, 'admin', `?date=${past}`)
    assert.equal(asAdmin.status, 200, JSON.stringify(asAdmin.body))
    assert.equal(asAdmin.body.date, past)
    const ids = asAdmin.body.sessions.map((s: any) => s.id)
    assert.ok(ids.includes(mine) && ids.includes(theirs), 'the admin sees every session of that day')

    const asTeacher = await listFor(teacherAtOne, 'instructor', `?date=${past}`)
    assert.deepEqual(
      asTeacher.body.sessions.map((s: any) => s.id),
      [mine],
      'the instructor sees only what they teach',
    )

    // With no date the desk is today's, which carries neither.
    const todays = await today(adminAtOne)
    assert.ok(!todays.sessions.some(s => s.id === mine))

    const byAdmin = await tick(adminAtOne, idaBooking.bookingId, true)
    assert.equal(byAdmin.status, 200, JSON.stringify(byAdmin.body))
    const byTeacher = await tick(teacherAtOne, jonBooking.bookingId, true, 'instructor')
    assert.equal(byTeacher.status, 200, JSON.stringify(byTeacher.body))
    const after = await listFor(adminAtOne, 'admin', `?date=${past}`)
    const roster = after.body.sessions.find((s: any) => s.id === mine).roster
    assert.deepEqual(
      roster.map((r: any) => r.check_in_state),
      ['attended', 'attended'],
    )

    const bad = await listFor(adminAtOne, 'admin', '?date=2026-02-31')
    assert.equal(bad.status, 400)
  })

  test("CHK-28 the Check-in Window and a no-show's start both turn on the app's clock: a scan is refused before the window opens and taken once it has, the desk lists the class on its day, and a no-show is taken once it starts", async () => {
    const minutes = await windowOf(one)
    assert.ok(minutes > 1, 'the seeded window is wide enough to test inside')
    const startsAt = new Date(Date.now() + 4 * DAY)
    const classId = await addClassAt(one, startsAt, teacherAtOne)
    const { bookingId, code } = await book(await member(one, 'Ola Clock'), classId)
    const absent = await book(await member(one, 'Pip Clock'), classId)
    try {
      harness.clock.set(new Date(startsAt.getTime() - (minutes + 1) * MINUTE))
      const early = await scan(adminAtOne, { code })
      assert.equal(early.status, 422, JSON.stringify(early.body))
      assert.equal(early.body.error, 'check_in_not_open')

      harness.clock.set(new Date(startsAt.getTime() - (minutes - 1) * MINUTE))
      const inside = await scan(adminAtOne, { code })
      assert.equal(inside.status, 200, JSON.stringify(inside.body))
      assert.equal((await bookingRow(bookingId)).checkInState, 'attended')
      const listed = (await today(adminAtOne)).sessions.find(s => s.id === classId)
      assert.ok(listed, "the desk's list for the clock's day carries the class")
      assert.equal(listed.roster.find(r => r.booking_id === bookingId)?.check_in_state, 'attended')

      harness.clock.set(new Date(startsAt.getTime() + MINUTE))
      const noShow = await harness.app.request(`/api/v1/portal/admin/bookings/${absent.bookingId}/no-show`, {
        method: 'POST',
        headers: adminAtOne.headers,
      })
      assert.equal(noShow.status, 200, await noShow.clone().text())
      assert.equal((await bookingRow(absent.bookingId)).checkInState, 'no_show')
    } finally {
      harness.clock.reset()
    }
  })

  test('the window is the studio’s to set', async () => {
    const was = await windowOf(one)
    const [prior] = await harness.db
      .select({ updatedByStaffId: schema.globalPolicy.updatedByStaffId })
      .from(schema.globalPolicy)
      .where(eq(schema.globalPolicy.tenantId, one.id))
    assert.ok(prior)
    const patch = (minutes: number) =>
      harness.app.request('/api/v1/portal/admin/policy/global', {
        method: 'PATCH',
        headers: { ...adminAtOne.headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ check_in_opens_minutes_before: minutes }),
      })
    try {
      const res = await patch(45)
      assert.equal(res.status, 200, await res.clone().text())
      assert.equal(((await res.json()) as any).check_in_opens_minutes_before, 45)
      assert.equal(await windowOf(one), 45)
      assert.equal((await patch(-1)).status, 400)
      assert.equal(await windowOf(two), was, "one studio's window is not another's")
    } finally {
      await harness.db
        .update(schema.globalPolicy)
        // The PATCH stamped our admin as the editor; put back who it was, or
        // the cleanup cannot delete them.
        .set({ checkInOpensMinutesBefore: was, updatedByStaffId: prior.updatedByStaffId })
        .where(eq(schema.globalPolicy.tenantId, one.id))
    }
  })
})
