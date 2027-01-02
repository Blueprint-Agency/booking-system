import assert from 'node:assert/strict'
import { after, afterEach, before, describe, test } from 'node:test'
import { and, eq, inArray, isNull, sql } from 'drizzle-orm'
import { integrationTestsEnabled, SKIP_REASON, startTestApp, type TestApp } from './harness'
import { addDays, isoWeekday } from '../services/schedule/series-dates'

/**
 * Instructor Pay is optional when an admin schedules (reversing the
 * required-pay rule of be/docs/adr/0002 — see adr/0008). A blank pay field
 * leaves the assignment Unpriced — stored null, never S$0 — and every Unpriced
 * assignment shows under Finance's Needs pay filter once the session is held,
 * so it can be priced from one place. An explicit 0 is a price.
 *
 * Every session is scheduled over real HTTP as a studio admin, well in the
 * future, in a room and with instructors made here, so nothing clashes with
 * another file's rows. Each test then moves the app clock past its session to
 * read Needs pay, and puts it back afterwards.
 */
describe('optional instructor pay', { skip: integrationTestsEnabled ? false : SKIP_REASON }, () => {
  let harness!: TestApp
  let schema!: typeof import('../db/schema')
  let one!: { id: string; slug: string }

  const run = Date.now().toString(36) + Math.floor(Math.random() * 1e4).toString(36)
  const DOMAIN = `optional-pay-${run}.test`
  const TAG = `opay-${run}`
  const WORKSHOP_NAME = `${TAG} Retreat`
  const MINUTE = 60 * 1000
  const HOUR = 60 * MINUTE
  const DAY = 24 * HOUR

  /** A UTC midnight well out in the future, so every session is schedulable. */
  const BASE = (() => {
    const d = new Date(Date.now() + (500 + Math.floor(Math.random() * 200)) * DAY)
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())
  })()
  const at = (days: number, hours = 10) => new Date(BASE + days * DAY + hours * HOUR)
  /** The Finance window every test reads, and a "now" after all of it has been held. */
  const WINDOW = { from: at(0, 0).toISOString(), to: at(40, 0).toISOString() }
  const HELD = at(45, 0)

  const api = (path: string, headers: Record<string, string>, method = 'GET', body?: unknown) =>
    harness.app.request(`/api/v1/portal/admin${path}`, {
      method,
      headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })

  const json = async (res: Response, status: number) => {
    const text = await res.text()
    assert.equal(res.status, status, `expected ${status}, got ${res.status}: ${text}`)
    return (text ? JSON.parse(text) : {}) as Record<string, any>
  }

  type PayRow = { id: string; instructor_id: string | null; pay_sgd: number | null; unpriced: boolean }

  /** Finance's Needs pay list for the window, read once the sessions have been held. */
  async function needsPay(): Promise<PayRow[]> {
    harness.clock.set(HELD)
    const qs = new URLSearchParams({ ...WINDOW, needs_pay: 'true' }).toString()
    const body = await json(await api(`/finance?${qs}`, admin.headers), 200)
    return body.rows as PayRow[]
  }

  /** The (instructor, pay, unpriced) triples Needs pay lists for one session. */
  const listedFor = (rows: PayRow[], id: string) =>
    rows
      .filter(r => r.id === id)
      .map(r => [r.instructor_id, r.pay_sgd, r.unpriced] as const)
      .sort((a, b) => String(a[0]).localeCompare(String(b[0])))

  const staffAt = async (handle: string, role: 'admin' | 'instructor') => {
    const email = `${handle}@${DOMAIN}`
    const headers = await harness.signInAs('staff', email, one)
    const [user] = await harness.db.select().from(schema.staffAuthUsers).where(eq(schema.staffAuthUsers.email, email))
    const [row] = await harness.db
      .insert(schema.staffUsers)
      .values({ tenantId: one.id, email, name: `${handle} ${run}`, role, status: 'active', authUserId: user!.id })
      .returning()
    if (role === 'instructor') {
      await harness.db.insert(schema.instructors).values({ tenantId: one.id, staffUserId: row!.id, permissions: ['schedule_classes', 'take_pt_bookings', 'manage_rosters'] })
    }
    return { headers, id: row!.id }
  }

  let admin!: Awaited<ReturnType<typeof staffAt>>
  let tara!: Awaited<ReturnType<typeof staffAt>>
  let omar!: Awaited<ReturnType<typeof staffAt>>
  let clientId!: string
  let locationId!: string
  let roomId!: string
  let classTypeId!: string

  /** Sorted, so a pair of instructors reads the same whichever way it was listed. */
  const both = () => [tara.id, omar.id].sort()

  /** An admin class body at `startsAt`, with the caller's pay fields laid over it. */
  const classBody = (startsAt: Date, pay: Record<string, unknown>) => ({
    class_type_id: classTypeId,
    main_instructor_id: tara.id,
    location_id: locationId,
    room_id: roomId,
    starts_at: startsAt.toISOString(),
    ends_at: new Date(startsAt.getTime() + HOUR).toISOString(),
    capacity_online: 10,
    credit_cost: 1,
    ...pay,
  })

  const classPay = async (id: string) =>
    (await harness.db.select({ pay: schema.classes.instructorPaySgd }).from(schema.classes).where(eq(schema.classes.id, id)))[0]
      ?.pay

  const classSupportingPay = async (classIds: string[]) =>
    harness.db
      .select({ classId: schema.classSupportingInstructors.classId, pay: schema.classSupportingInstructors.paySgd })
      .from(schema.classSupportingInstructors)
      .where(inArray(schema.classSupportingInstructors.classId, classIds))

  before(async () => {
    harness = await startTestApp()
    schema = await import('../db/schema')
    one = harness.tenants.one
    admin = await staffAt('admin', 'admin')
    tara = await staffAt('tara', 'instructor')
    omar = await staffAt('omar', 'instructor')
    const [location] = await harness.db
      .select({ id: schema.locations.id })
      .from(schema.locations)
      .where(and(eq(schema.locations.tenantId, one.id), isNull(schema.locations.deletedAt), isNull(schema.locations.archivedAt)))
      .limit(1)
    assert.ok(location, 'the fixture studio has a seeded location')
    locationId = location.id
    const [room] = await harness.db
      .insert(schema.rooms)
      .values({ tenantId: one.id, locationId, name: `${TAG} Room`, capacity: 20 })
      .returning()
    roomId = room!.id
    const [type] = await harness.db
      .insert(schema.classTypes)
      .values({ tenantId: one.id, name: `${TAG} Hatha` })
      .returning()
    classTypeId = type!.id
    const [client] = await harness.db
      .insert(schema.clients)
      .values({
        tenantId: one.id,
        authUserId: `optional-pay-${run}`,
        email: `member@${DOMAIN}`,
        name: `Member ${run}`,
        phone: '+6580000000',
      })
      .returning({ id: schema.clients.id })
    clientId = client!.id
  })

  afterEach(() => harness?.clock.reset())

  after(async () => {
    if (!harness) return
    harness.clock.reset()
    const ours = `%@${DOMAIN}`
    const staffIds = sql`SELECT id FROM staff_users WHERE email LIKE ${ours}`
    const clients = sql`SELECT id FROM clients WHERE email LIKE ${ours}`
    const workshopIds = sql`SELECT id FROM workshops WHERE name = ${WORKSHOP_NAME}`
    const ourClasses = sql`SELECT id FROM classes WHERE class_type_id = ${classTypeId}`
    await harness.db.execute(sql`DELETE FROM audit_log WHERE actor_staff_id IN (${staffIds})`)
    await harness.db.execute(sql`DELETE FROM bookings WHERE client_id IN (${clients})`)
    await harness.db.execute(sql`DELETE FROM workshop_days WHERE workshop_id IN (${workshopIds})`)
    await harness.db.execute(sql`DELETE FROM workshop_instructors WHERE workshop_id IN (${workshopIds})`)
    await harness.db.execute(sql`DELETE FROM workshops WHERE name = ${WORKSHOP_NAME}`)
    await harness.db.execute(sql`UPDATE pt_requests SET scheduled_pt_session_id = NULL WHERE client_id IN (${clients})`)
    await harness.db.execute(sql`DELETE FROM pt_session_clients WHERE client_id IN (${clients})`)
    await harness.db.execute(sql`DELETE FROM pt_sessions WHERE scheduled_by_staff_id IN (${staffIds})`)
    await harness.db.execute(sql`DELETE FROM pt_requests WHERE client_id IN (${clients})`)
    const packs = sql`SELECT id FROM client_packages WHERE client_id IN (${clients})`
    await harness.db.execute(sql`DELETE FROM credit_movements WHERE client_package_id IN (${packs})`)
    await harness.db.execute(sql`DELETE FROM manual_adjustments WHERE client_package_id IN (${packs})`)
    await harness.db.execute(sql`DELETE FROM client_packages WHERE client_id IN (${clients})`)
    await harness.db.execute(sql`DELETE FROM class_supporting_instructors WHERE class_id IN (${ourClasses})`)
    await harness.db.execute(sql`DELETE FROM classes WHERE class_type_id = ${classTypeId}`)
    await harness.db.execute(sql`DELETE FROM class_series WHERE class_type_id = ${classTypeId}`)
    await harness.db.execute(sql`DELETE FROM class_types WHERE id = ${classTypeId}`)
    await harness.db.execute(sql`DELETE FROM rooms WHERE id = ${roomId}`)
    await harness.db.execute(sql`DELETE FROM clients WHERE email LIKE ${ours}`)
    await harness.db.execute(sql`DELETE FROM instructors WHERE staff_user_id IN (${staffIds})`)
    await harness.db.execute(sql`DELETE FROM staff_users WHERE email LIKE ${ours}`)
    await harness.db.execute(sql`DELETE FROM staff_auth_users WHERE email LIKE ${ours}`)
    await harness.close()
  })

  test('SCH-06 an admin schedules a class with no Instructor Pay: it is stored Unpriced, not S$0, and shows under Needs pay', async () => {
    const created = await json(await api('/schedule/classes', admin.headers, 'POST', classBody(at(1), {})), 201)

    assert.equal(await classPay(created.id), null)
    assert.deepEqual(listedFor(await needsPay(), created.id), [[tara.id, null, true]])
  })

  test('SCH-06 a weekly series with no pay for its main or a supporting instructor makes every class, and each supporting row, Unpriced, extend included', async () => {
    // Two Mondays, the first at least a week past BASE.
    const start = at(7).toISOString().slice(0, 10)
    const firstMonday = addDays(start, (1 - isoWeekday(start) + 7) % 7)
    const created = await json(
      await api('/schedule/series', admin.headers, 'POST', {
        class_type_id: classTypeId,
        main_instructor_id: tara.id,
        supporting_instructors: [{ instructor_id: omar.id, pay_sgd: null }],
        location_id: locationId,
        room_id: roomId,
        weekday: 1,
        start_time: '19:00',
        end_time: '20:00',
        capacity_online: 10,
        credit_cost: 1,
        first_date: firstMonday,
        last_date: addDays(firstMonday, 7),
      }),
      201,
    )
    const classIds = created.class_ids as string[]
    assert.equal(classIds.length, 2)
    assert.equal(created.series.instructor_pay_sgd, null)
    assert.deepEqual(created.series.supporting_instructors, [{ instructor_id: omar.id, pay_sgd: null }])

    const [template] = await harness.db
      .select({ pay: schema.classSeriesSupportingInstructors.paySgd })
      .from(schema.classSeriesSupportingInstructors)
      .where(eq(schema.classSeriesSupportingInstructors.seriesId, created.series.id))
    assert.equal(template?.pay, null)
    for (const id of classIds) assert.equal(await classPay(id), null)
    const supporting = await classSupportingPay(classIds)
    assert.equal(supporting.length, 2)
    assert.ok(supporting.every(s => s.pay === null), JSON.stringify(supporting))

    // Extending the series makes its next class the same way: the Unpriced
    // supporting instructor is copied on as null, not read back as S$0.
    const extended = await json(
      await api(`/schedule/series/${created.series.id}/extend`, admin.headers, 'POST', {
        last_date: addDays(firstMonday, 14),
      }),
      200,
    )
    const added = extended.class_ids as string[]
    assert.equal(added.length, 1)
    assert.equal(await classPay(added[0]!), null)
    assert.deepEqual((await classSupportingPay(added)).map(s => s.pay), [null])

    const rows = await needsPay()
    for (const id of [...classIds, ...added]) {
      assert.deepEqual(listedFor(rows, id), both().map(i => [i, null, true]))
    }
  })

  test('SCH-06 a PT session scheduled from a request with pay sent as null is Unpriced and shows under Needs pay', async () => {
    const [request] = await harness.db
      .insert(schema.ptRequests)
      .values({
        tenantId: one.id,
        clientId,
        classTypeId,
        locationId,
        sessionType: '1on1',
        status: 'pending',
        expiresAt: at(2, 0),
      })
      .returning({ id: schema.ptRequests.id })
    const startsAt = at(2)
    await json(
      await api(`/pt-sessions/${request!.id}/schedule`, admin.headers, 'POST', {
        instructor_id: tara.id,
        location_id: locationId,
        room_id: roomId,
        starts_at: startsAt.toISOString(),
        ends_at: new Date(startsAt.getTime() + HOUR).toISOString(),
        instructor_pay_sgd: null,
      }),
      201,
    )
    const [session] = await harness.db
      .select({ id: schema.ptSessions.id, pay: schema.ptSessions.instructorPaySgd })
      .from(schema.ptSessions)
      .where(eq(schema.ptSessions.ptRequestId, request!.id))
    assert.ok(session)
    assert.equal(session.pay, null)
    assert.deepEqual(listedFor(await needsPay(), session.id), [[tara.id, null, true]])
  })

  test('SCH-06 a workshop created with no pay for its main or a supporting instructor is Unpriced and shows under Needs pay', async () => {
    const created = await json(
      await api('/workshops', admin.headers, 'POST', {
        name: WORKSHOP_NAME,
        location_id: locationId,
        main_instructor_id: tara.id,
        main_instructor_pay_sgd: null,
        supporting_instructors: [{ instructor_id: omar.id }],
      }),
      201,
    )
    const startsAt = at(3)
    await json(
      await api(`/workshops/${created.id}/days`, admin.headers, 'POST', {
        ord: 1,
        room_id: roomId,
        starts_at: startsAt.toISOString(),
        ends_at: new Date(startsAt.getTime() + 2 * HOUR).toISOString(),
        capacity_online: 10,
      }),
      201,
    )

    const roster = await harness.db
      .select({ role: schema.workshopInstructors.role, pay: schema.workshopInstructors.paySgd })
      .from(schema.workshopInstructors)
      .where(eq(schema.workshopInstructors.workshopId, created.id))
    assert.deepEqual(roster.map(r => [r.role, r.pay]).sort(), [['main', null], ['supporting', null]])
    assert.deepEqual(listedFor(await needsPay(), created.id), both().map(i => [i, null, true]))
  })

  test('ROS-03 an admin adds a supporting instructor to an existing class without pay: the edit saves and they show under Needs pay', async () => {
    const created = await json(
      await api('/schedule/classes', admin.headers, 'POST', classBody(at(4), { instructor_pay_sgd: 50 })),
      201,
    )
    await json(
      await api(`/schedule/classes/${created.id}`, admin.headers, 'PATCH', {
        supporting_instructors: [{ instructor_id: omar.id }],
      }),
      200,
    )

    assert.equal(await classPay(created.id), '50.00', 'the main keeps the pay they were given')
    assert.deepEqual((await classSupportingPay([created.id])).map(s => s.pay), [null])
    assert.deepEqual(listedFor(await needsPay(), created.id), [[omar.id, null, true]])
  })

  test('PAYR-20 a pay past what the money column holds is refused 400 on every scheduling and roster path, and nothing is written', async () => {
    const tooMuch = 100_000_000 // the columns are numeric(10,2): S$99,999,999.99 at most
    const before = await harness.db
      .select({ n: sql<number>`count(*)::int` })
      .from(schema.classes)
      .where(eq(schema.classes.classTypeId, classTypeId))

    await json(await api('/schedule/classes', admin.headers, 'POST', classBody(at(6), { instructor_pay_sgd: tooMuch })), 400)
    await json(
      await api('/schedule/classes', admin.headers, 'POST', classBody(at(6), {
        supporting_instructors: [{ instructor_id: omar.id, pay_sgd: tooMuch }],
      })),
      400,
    )
    const start = at(14).toISOString().slice(0, 10)
    const monday = addDays(start, (1 - isoWeekday(start) + 7) % 7)
    await json(
      await api('/schedule/series', admin.headers, 'POST', {
        class_type_id: classTypeId,
        main_instructor_id: tara.id,
        instructor_pay_sgd: tooMuch,
        location_id: locationId,
        room_id: roomId,
        weekday: 1,
        start_time: '07:00',
        end_time: '08:00',
        capacity_online: 10,
        credit_cost: 1,
        first_date: monday,
        last_date: monday,
      }),
      400,
    )
    const after = await harness.db
      .select({ n: sql<number>`count(*)::int` })
      .from(schema.classes)
      .where(eq(schema.classes.classTypeId, classTypeId))
    assert.equal(after[0]!.n, before[0]!.n, 'no class was made')

    // An existing class keeps its pay when the edit asks for too much.
    const created = await json(
      await api('/schedule/classes', admin.headers, 'POST', classBody(at(6), { instructor_pay_sgd: 40 })),
      201,
    )
    await json(await api(`/schedule/classes/${created.id}`, admin.headers, 'PATCH', { instructor_pay_sgd: tooMuch }), 400)
    await json(
      await api(`/schedule/classes/${created.id}`, admin.headers, 'PATCH', {
        supporting_instructors: [{ instructor_id: omar.id, pay_sgd: tooMuch }],
      }),
      400,
    )
    assert.equal(await classPay(created.id), '40.00')
    assert.deepEqual(await classSupportingPay([created.id]), [])

    const [request] = await harness.db
      .insert(schema.ptRequests)
      .values({ tenantId: one.id, clientId, classTypeId, locationId, sessionType: '1on1', status: 'pending', expiresAt: at(7, 0) })
      .returning({ id: schema.ptRequests.id })
    const startsAt = at(7)
    await json(
      await api(`/pt-sessions/${request!.id}/schedule`, admin.headers, 'POST', {
        instructor_id: tara.id,
        location_id: locationId,
        room_id: roomId,
        starts_at: startsAt.toISOString(),
        ends_at: new Date(startsAt.getTime() + HOUR).toISOString(),
        instructor_pay_sgd: tooMuch,
      }),
      400,
    )
    const scheduled = await harness.db
      .select({ id: schema.ptSessions.id })
      .from(schema.ptSessions)
      .where(eq(schema.ptSessions.ptRequestId, request!.id))
    assert.deepEqual(scheduled, [], 'no session was scheduled')

    for (const body of [
      { main_instructor_pay_sgd: tooMuch },
      { main_instructor_pay_sgd: null, supporting_instructors: [{ instructor_id: omar.id, pay_sgd: tooMuch }] },
    ]) {
      await json(
        await api('/workshops', admin.headers, 'POST', {
          name: WORKSHOP_NAME,
          location_id: locationId,
          main_instructor_id: tara.id,
          ...body,
        }),
        400,
      )
    }
    const workshops = await harness.db
      .select({ id: schema.workshops.id })
      .from(schema.workshops)
      .where(and(eq(schema.workshops.tenantId, one.id), eq(schema.workshops.name, WORKSHOP_NAME)))
    // The SCH-06 workshop test may have run first and made one of its own.
    for (const w of workshops) {
      const pays = await harness.db
        .select({ pay: schema.workshopInstructors.paySgd })
        .from(schema.workshopInstructors)
        .where(eq(schema.workshopInstructors.workshopId, w.id))
      assert.ok(pays.every(p => p.pay === null), JSON.stringify(pays))
    }
  })

  /** One person's changes on one session as Finance shows them, newest first, all made by our admin. */
  const historyOf = async (kind: 'class' | 'pt' | 'workshop', id: string, instructorId: string) => {
    const { changes } = await json(
      await api(`/finance/pay/${kind}/${id}/history?instructor_id=${instructorId}`, admin.headers),
      200,
    )
    assert.ok((changes as any[]).every(c => c.by === `admin ${run}`), JSON.stringify(changes))
    return (changes as any[]).map(c => [c.event, c.from_sgd, c.to_sgd])
  }

  /** A pending request for a private session, and what scheduling it at `startsAt` sends. */
  const requestAt = async (startsAt: Date) => {
    const [request] = await harness.db
      .insert(schema.ptRequests)
      .values({ tenantId: one.id, clientId, classTypeId, locationId, sessionType: '1on1', status: 'pending', expiresAt: startsAt })
      .returning({ id: schema.ptRequests.id })
    const place = { location_id: locationId, room_id: roomId }
    const time = { starts_at: startsAt.toISOString(), ends_at: new Date(startsAt.getTime() + HOUR).toISOString() }
    return { id: request!.id, body: { instructor_id: tara.id, ...place, ...time } }
  }
  const sessionOf = async (requestId: string) =>
    (
      await harness.db
        .select({ id: schema.ptSessions.id })
        .from(schema.ptSessions)
        .where(eq(schema.ptSessions.ptRequestId, requestId))
    )[0]!.id

  test('PAYR-34 pay changed on a class’s own form is in the history Finance shows, for each person it changed for, and a save that changed no pay is not', async () => {
    const { id } = await json(
      await api('/schedule/classes', admin.headers, 'POST', classBody(at(20), {
        supporting_instructors: [{ instructor_id: omar.id }],
      })),
      201,
    )
    const edit = async (body: unknown) => json(await api(`/schedule/classes/${id}`, admin.headers, 'PATCH', body), 200)

    await edit({ instructor_pay_sgd: 40, supporting_instructors: [{ instructor_id: omar.id, pay_sgd: 15.5 }] })
    await edit({ instructor_pay_sgd: 40, supporting_instructors: [{ instructor_id: omar.id }] })
    await edit({ capacity_online: 12 })
    assert.deepEqual(await historyOf('class', id, tara.id), [['changed', null, 40]])
    assert.deepEqual(await historyOf('class', id, omar.id), [['changed', null, 15.5]])

    // Cleared on the form, then priced on Finance: one history, whichever screen it was.
    await edit({ instructor_pay_sgd: null })
    await json(
      await api(`/finance/pay/class/${id}`, admin.headers, 'PATCH', { instructor_pay_sgd: 45, instructor_id: tara.id }),
      200,
    )
    assert.deepEqual(await historyOf('class', id, tara.id), [
      ['changed', null, 45],
      ['changed', 40, null],
      ['changed', null, 40],
    ])

    // Somebody else taught it, for the same amount: it is no longer owed to the first, and is to the second.
    await edit({ supporting_instructors: [] })
    await edit({ main_instructor_id: omar.id, instructor_pay_sgd: 45 })
    assert.deepEqual((await historyOf('class', id, tara.id))[0], ['changed', 45, null])
    assert.deepEqual((await historyOf('class', id, omar.id)).slice(0, 2), [
      ['changed', null, 45],
      ['changed', 15.5, null],
    ])

    harness.clock.set(HELD)
    const listed = await json(
      await api(`/finance?${new URLSearchParams({ ...WINDOW, side: 'pay', q: `${TAG} Hatha` })}`, admin.headers),
      200,
    )
    assert.deepEqual(
      (listed.edited_pay as any[]).filter(e => e.id === id).map(e => e.instructor_id),
      [omar.id],
      'the row offers its changes',
    )
  })

  test('PAYR-34 pay changed on a private session’s and a workshop’s own form is in the history Finance shows', async () => {
    const request = await requestAt(at(21))
    await json(await api(`/pt-sessions/${request.id}/schedule`, admin.headers, 'POST', request.body), 201)
    const session = await sessionOf(request.id)
    await json(
      await api(`/pt-sessions/sessions/${session}`, admin.headers, 'PATCH', {
        instructor_pay_sgd: 60,
        supporting_instructors: [{ instructor_id: omar.id, pay_sgd: 0 }],
      }),
      200,
    )
    await json(await api(`/pt-sessions/sessions/${session}`, admin.headers, 'PATCH', { instructor_pay_sgd: 60 }), 200)
    assert.deepEqual(await historyOf('pt', session, tara.id), [['changed', null, 60]])
    assert.deepEqual(await historyOf('pt', session, omar.id), [['changed', null, 0]])

    const workshop = await json(
      await api('/workshops', admin.headers, 'POST', {
        name: WORKSHOP_NAME,
        location_id: locationId,
        main_instructor_id: tara.id,
      }),
      201,
    )
    const save = async (body: unknown) => json(await api(`/workshops/${workshop.id}`, admin.headers, 'PATCH', body), 200)
    await save({ main_instructor_pay_sgd: 200, supporting_instructors: [{ instructor_id: omar.id, pay_sgd: 80 }] })
    await save({ name: WORKSHOP_NAME })
    // The editor's one save, with its promotions beside the roster.
    await save({ main_instructor_pay_sgd: 220, promotions: [] })
    assert.deepEqual(await historyOf('workshop', workshop.id, tara.id), [
      ['changed', 200, 220],
      ['changed', null, 200],
    ])
    assert.deepEqual(await historyOf('workshop', workshop.id, omar.id), [['changed', null, 80]])
  })

  test('PAYR-35 pay set while scheduling is where a row’s history starts, for a class, every class of a series, a private session and a workshop', async () => {
    const paidClass = await json(
      await api('/schedule/classes', admin.headers, 'POST', classBody(at(22), {
        instructor_pay_sgd: 50,
        supporting_instructors: [{ instructor_id: omar.id }],
      })),
      201,
    )
    assert.deepEqual(await historyOf('class', paidClass.id, tara.id), [['added', null, 50]])
    assert.deepEqual(await historyOf('class', paidClass.id, omar.id), [], 'nothing was set')
    await json(await api(`/schedule/classes/${paidClass.id}`, admin.headers, 'PATCH', { instructor_pay_sgd: 55 }), 200)
    assert.deepEqual(await historyOf('class', paidClass.id, tara.id), [
      ['changed', 50, 55],
      ['added', null, 50],
    ])

    const start = at(23).toISOString().slice(0, 10)
    const monday = addDays(start, (1 - isoWeekday(start) + 7) % 7)
    const series = await json(
      await api('/schedule/series', admin.headers, 'POST', {
        class_type_id: classTypeId,
        main_instructor_id: tara.id,
        instructor_pay_sgd: 30,
        supporting_instructors: [{ instructor_id: omar.id, pay_sgd: 12 }],
        location_id: locationId,
        room_id: roomId,
        weekday: 1,
        start_time: '06:00',
        end_time: '07:00',
        capacity_online: 10,
        credit_cost: 1,
        first_date: monday,
        last_date: addDays(monday, 7),
      }),
      201,
    )
    const extended = await json(
      await api(`/schedule/series/${series.series.id}/extend`, admin.headers, 'POST', { last_date: addDays(monday, 14) }),
      200,
    )
    const made = [...series.class_ids, ...extended.class_ids] as string[]
    assert.equal(made.length, 3)
    for (const id of made) {
      assert.deepEqual(await historyOf('class', id, tara.id), [['added', null, 30]])
      assert.deepEqual(await historyOf('class', id, omar.id), [['added', null, 12]])
    }

    const request = await requestAt(at(24))
    await json(
      await api(`/pt-sessions/${request.id}/schedule`, admin.headers, 'POST', { ...request.body, instructor_pay_sgd: 70 }),
      201,
    )
    assert.deepEqual(await historyOf('pt', await sessionOf(request.id), tara.id), [['added', null, 70]])

    // One added by hand, with no request before it.
    const [pack] = await harness.db
      .insert(schema.clientPackages)
      .values({
        tenantId: one.id,
        clientId,
        kind: 'pt',
        creditsOrSessionsRemaining: 5,
        validityDays: 2000,
        listPriceSgd: '500.00',
        amountPaidSgd: '500.00',
      })
      .returning({ id: schema.clientPackages.id })
    const { starts_at, ends_at } = (await requestAt(at(25))).body
    const byHand = await json(
      await api('/pt-sessions/manual', admin.headers, 'POST', {
        session_type: '1on1',
        instructor_id: tara.id,
        location_id: locationId,
        room_id: roomId,
        starts_at,
        ends_at,
        instructor_pay_sgd: 75,
        members: [{ client_id: clientId, client_package_id: pack!.id }],
        // The pack names no catalogue package, so it is warned about as another type's.
        override: true,
      }),
      201,
    )
    assert.deepEqual(await historyOf('pt', await sessionOf(byHand.pt_request.id), tara.id), [['added', null, 75]])

    const workshop = await json(
      await api('/workshops', admin.headers, 'POST', {
        name: WORKSHOP_NAME,
        location_id: locationId,
        main_instructor_id: tara.id,
        main_instructor_pay_sgd: 200,
      }),
      201,
    )
    assert.deepEqual(await historyOf('workshop', workshop.id, tara.id), [['added', null, 200]])
    // The SCH-06 and PAYR-20 workshop tests read every workshop of this name as Unpriced.
    await harness.db.execute(sql`DELETE FROM workshop_instructors WHERE workshop_id = ${workshop.id}`)

    // Set once and never changed is not an edit, so the row offers no "see changes".
    harness.clock.set(HELD)
    const listed = await json(
      await api(`/finance?${new URLSearchParams({ ...WINDOW, side: 'pay', q: `${TAG} Hatha` })}`, admin.headers),
      200,
    )
    const edited = new Set((listed.edited_pay as any[]).map(e => e.id))
    assert.equal(edited.has(paidClass.id), true)
    for (const id of made) assert.equal(edited.has(id), false)
  })

  test('SCH-06 an explicit 0 is a price: the class is priced at zero and does not show under Needs pay', async () => {
    const created = await json(
      await api('/schedule/classes', admin.headers, 'POST', classBody(at(5), { instructor_pay_sgd: 0 })),
      201,
    )

    assert.equal(await classPay(created.id), '0.00')
    assert.deepEqual(listedFor(await needsPay(), created.id), [])
  })
})
