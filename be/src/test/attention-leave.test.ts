import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import { eq } from 'drizzle-orm'
import { integrationTestsEnabled, SKIP_REASON, startTestApp, type TestApp } from './harness'
import { connectPayments, usePaymentKey } from './attention-payments'
import { localDate } from '../lib/studio-time'

// The studios here are provisioned on Singapore, the zone every fresh studio starts with.
const sgToday = (now: Date) => localDate('Asia/Singapore', now)

/**
 * Staff attention, leave requests: `leave_request_pending`, read
 * over HTTP as a signed-in admin. Every test makes a studio of its own, so a
 * count says only what that test filed.
 */
describe('Staff attention: leave requests', { skip: integrationTestsEnabled ? false : SKIP_REASON }, () => {
  usePaymentKey()
  let harness!: TestApp
  let schema!: typeof import('../db/schema')
  let provision!: typeof import('../services/tenants/provision')

  const run = Date.now().toString(36) + Math.floor(Math.random() * 1e4).toString(36)
  const DAY = 24 * 60 * 60 * 1000

  type Studio = { id: string; slug: string }
  type Staff = { headers: Record<string, string>; id: string; name: string }

  let studios = 0

  const send = (path: string, headers: Record<string, string>, method = 'GET', body?: unknown) =>
    harness.app.request(`/api/v1${path}`, {
      method,
      headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })

  const json = async (res: Response, status: number) => {
    const text = await res.text()
    assert.equal(res.status, status, `expected ${status}, got ${res.status}: ${text}`)
    return (text ? JSON.parse(text) : {}) as Record<string, any>
  }

  const freshStudio = async (timezone?: string): Promise<Studio> => {
    const slug = `attl-${run}-${++studios}`
    const { tenant } = await provision.provisionTenant({
      slug,
      name: 'Attention Leave Studio',
      adminEmail: `owner@${slug}.test`,
      ...(timezone ? { timezone } : {}),
    })
    await connectPayments(tenant.id)
    return { id: tenant.id, slug }
  }

  const staffAt = async (studio: Studio, name: string, role: 'admin' | 'instructor' = 'admin'): Promise<Staff> => {
    const email = `${name}@${studio.slug}.test`
    const headers = await harness.signInAs('staff', email, studio)
    const [user] = await harness.db.select().from(schema.staffAuthUsers).where(eq(schema.staffAuthUsers.email, email))
    const [row] = await harness.db
      .insert(schema.staffUsers)
      .values({ tenantId: studio.id, email, name, role, status: 'active', authUserId: user!.id })
      .returning()
    if (role === 'instructor') await harness.db.insert(schema.instructors).values({ tenantId: studio.id, staffUserId: row!.id })
    return { headers, id: row!.id, name }
  }

  /** The studio's owner is an active admin too; archive it so a test controls who the admins are. */
  const archiveOwner = async (studio: Studio) => {
    await harness.db
      .update(schema.staffUsers)
      .set({ status: 'archived' })
      .where(eq(schema.staffUsers.email, `owner@${studio.slug}.test`))
  }

  /** A calendar date n days from today in Singapore, the studio's own day. */
  const dayOffset = (n: number) => sgToday(new Date(Date.now() + n * DAY))

  /** A pending request, written straight to the table so a test can choose dates the API would refuse. */
  const requestLeave = async (
    studio: Studio,
    who: Staff,
    over: {
      type?: 'annual' | 'medical' | 'study'
      start?: string
      end?: string
      days?: string
      halfDay?: 'none' | 'morning' | 'afternoon'
      createdAt?: Date
    } = {},
  ) => {
    const start = over.start ?? dayOffset(10)
    const [row] = await harness.db
      .insert(schema.leaveRequests)
      .values({
        tenantId: studio.id,
        staffUserId: who.id,
        type: over.type ?? 'annual',
        startDate: start,
        endDate: over.end ?? start,
        halfDay: over.halfDay ?? 'none',
        days: over.days ?? '1.0',
        leaveYear: Number(start.slice(0, 4)),
        status: 'pending',
        reason: 'attention test',
        ...(over.createdAt ? { createdAt: over.createdAt } : {}),
      })
      .returning({ id: schema.leaveRequests.id })
    return row!.id
  }

  const summary = async (who: Staff) => json(await send('/portal/attention/summary', who.headers), 200)
  const panel = async (who: Staff) => json(await send('/portal/attention', who.headers), 200)
  const leaveItems = async (who: Staff) =>
    ((await panel(who)).needs_action.groups as Array<{ items: Array<Record<string, any>> }>)
      .flatMap(g => g.items)
      .filter(i => i.kind === 'leave_request_pending')

  before(async () => {
    harness = await startTestApp()
    schema = await import('../db/schema')
    provision = await import('../services/tenants/provision')
  })

  after(async () => {
    await harness?.close()
  })

  test('ATN-30 every active admin except the applicant sees a pending leave request, titled and linked to admin Leave, and the Leave badge counts it', async () => {
    const studio = await freshStudio()
    await archiveOwner(studio)
    const anna = await staffAt(studio, 'anna')
    const bruno = await staffAt(studio, 'bruno')
    const cara = await staffAt(studio, 'cara')
    const start = dayOffset(10)
    const id = await requestLeave(studio, anna, { start, end: dayOffset(12), days: '3.0' })

    for (const admin of [bruno, cara]) {
      const counts = await summary(admin)
      assert.equal(counts.needs_action, 1)
      assert.equal(counts.by_group.leave, 1)
      const body = await panel(admin)
      const [group] = body.needs_action.groups
      assert.equal(group.key, 'requests')
      assert.equal(group.see_all_href, '/admin/leave')
      const [item] = group.items
      assert.equal(item.id, `leave_request_pending:${id}`)
      assert.equal(item.kind, 'leave_request_pending')
      assert.equal(item.title, 'Leave request: anna')
      assert.match(item.detail, /^Annual · \d{1,2}( \w{3}( \d{4})? – |–)\d{1,2} \w{3}( \d{4})?$/)
      assert.equal(item.href, `/admin/leave?request=${id}`)
      assert.equal(item.location, null)
      assert.equal(item.dismissable, false)
    }

    const own = await summary(anna)
    assert.equal(own.needs_action, 0, 'the applicant is not asked to decide their own leave')
    assert.equal(own.by_group.leave ?? 0, 0)
    assert.deepEqual(await leaveItems(anna), [])
  })

  test('ATN-31 the only active admin sees their own request, and loses the exemption once a second admin exists', async () => {
    const studio = await freshStudio()
    await archiveOwner(studio)
    const anna = await staffAt(studio, 'anna')
    await requestLeave(studio, anna)

    assert.equal((await summary(anna)).by_group.leave, 1)
    assert.equal((await leaveItems(anna)).length, 1)

    await staffAt(studio, 'bruno')
    assert.equal((await summary(anna)).needs_action, 0)

    const [bruno] = await harness.db.select().from(schema.staffUsers).where(eq(schema.staffUsers.email, `bruno@${studio.slug}.test`))
    await harness.db.update(schema.staffUsers).set({ status: 'archived' }).where(eq(schema.staffUsers.id, bruno!.id))
    assert.equal((await summary(anna)).needs_action, 1, 'an archived admin does not count as someone else who can decide')
  })

  test('ATN-32 the detail says the type, the dates and when leave this week starts, or that it started n days ago', async () => {
    const studio = await freshStudio()
    await archiveOwner(studio)
    const anna = await staffAt(studio, 'anna')
    const bruno = await staffAt(studio, 'bruno')
    const soon = await requestLeave(studio, anna, { start: dayOffset(3), end: dayOffset(4), days: '2.0' })
    const started = await requestLeave(studio, anna, { type: 'medical', start: dayOffset(-2), end: dayOffset(-1), days: '2.0' })
    const half = await requestLeave(studio, anna, { start: dayOffset(1), days: '0.5', halfDay: 'morning' })
    const today = await requestLeave(studio, anna, { start: sgToday(new Date()), days: '1.0' })

    const byId = new Map((await leaveItems(bruno)).map(i => [i.id, i]))
    const detail = (id: string) => byId.get(`leave_request_pending:${id}`)!.detail
    assert.match(detail(soon), /^Annual · .+ · starts in 3 days$/)
    assert.match(detail(started), /^Medical · .+ · started 2 days ago$/)
    assert.match(detail(half), /^Annual · \d{1,2} \w{3}( \d{4})? \(morning\) · starts in 1 day$/)
    assert.match(detail(today), /^Annual · \d{1,2} \w{3} · starts today$/)
  })

  test('TEN-75 "starts today" and "starts in n days" count the studio\'s calendar days: at 00:30 in Sydney a request for that day starts today, where it starts tomorrow in Singapore', async () => {
    // 00:30 on 16 October 2026 in Sydney (UTC+11); 22:30 on the 15th in Singapore.
    harness.clock.set(new Date('2026-10-15T14:30:00Z'))
    try {
      for (const [timezone, expected] of [
        ['Australia/Sydney', 'Annual · 16 Oct · starts today'],
        ['Asia/Singapore', 'Annual · 16 Oct · starts in 1 day'],
      ] as const) {
        const studio = await freshStudio(timezone)
        await archiveOwner(studio)
        const anna = await staffAt(studio, 'anna')
        const bruno = await staffAt(studio, 'bruno')
        const id = await requestLeave(studio, anna, { start: '2026-10-16', days: '1.0' })
        const item = (await leaveItems(bruno)).find(i => i.id === `leave_request_pending:${id}`)!
        assert.equal(item.detail, expected, `${timezone}: the date is the plain date the request names`)

        // Two requests filed at the same moment are ordered by the start of their first day: the
        // later-starting one is inserted first, so only the deadline can put the earlier one ahead.
        const filedAt = new Date('2026-10-01T00:00:00Z')
        const later = await requestLeave(studio, anna, { start: '2026-11-20', createdAt: filedAt })
        const sooner = await requestLeave(studio, anna, { start: '2026-11-19', createdAt: filedAt })
        const order = (await leaveItems(bruno)).map(i => i.id).filter(i => i.endsWith(later) || i.endsWith(sooner))
        assert.deepEqual(order, [`leave_request_pending:${sooner}`, `leave_request_pending:${later}`], timezone)
      }
    } finally {
      harness.clock.reset()
    }
  })

  test('ATN-33 an instructor on study leave over the cap, or in a Leave Conflict, is flagged on the item', async () => {
    const studio = await freshStudio()
    await archiveOwner(studio)
    const admin = await staffAt(studio, 'admin')
    const tara = await staffAt(studio, 'tara', 'instructor')
    const kim = await staffAt(studio, 'kim', 'instructor')
    const lee = await staffAt(studio, 'lee', 'instructor')
    await harness.db.update(schema.globalPolicy).set({ studyLeaveCap: 1 }).where(eq(schema.globalPolicy.tenantId, studio.id))

    const date = dayOffset(20)
    await requestLeave(studio, kim, { type: 'study', start: date })
    const overCap = await requestLeave(studio, tara, { type: 'study', start: date })
    const clean = await requestLeave(studio, lee, { type: 'annual', start: dayOffset(40) })

    const byId = () => leaveItems(admin).then(items => new Map(items.map(i => [i.id, i])))
    assert.match((await byId()).get(`leave_request_pending:${overCap}`)!.detail, /^Study · \d{1,2} \w{3}( \d{4})? · over the study cap$/)
    assert.match((await byId()).get(`leave_request_pending:${clean}`)!.detail, /^Annual · \d{1,2} \w{3}( \d{4})?$/)

    const [a, b] = [tara.id, lee.id].sort()
    await harness.db.insert(schema.leaveConflicts).values({ tenantId: studio.id, instructorAId: a!, instructorBId: b! })
    const overlap = await requestLeave(studio, lee, { type: 'medical', start: date })
    assert.match((await byId()).get(`leave_request_pending:${overlap}`)!.detail, /^Medical · \d{1,2} \w{3}( \d{4})? · clashes with tara$/)
  })

  test('ATN-34 the item disappears when the request is approved, rejected or withdrawn, and the badge follows', async () => {
    const studio = await freshStudio()
    await archiveOwner(studio)
    const admin = await staffAt(studio, 'admin')
    const tara = await staffAt(studio, 'tara', 'instructor')
    const kim = await staffAt(studio, 'kim', 'instructor')
    const lee = await staffAt(studio, 'lee', 'instructor')
    const toApprove = await requestLeave(studio, tara, { start: dayOffset(10) })
    const toReject = await requestLeave(studio, kim, { start: dayOffset(12) })
    const toWithdraw = await requestLeave(studio, lee, { start: dayOffset(14) })
    assert.equal((await summary(admin)).by_group.leave, 3)

    await json(await send(`/portal/admin/leave/${toApprove}/approve`, admin.headers, 'POST', {}), 200)
    assert.equal((await summary(admin)).by_group.leave, 2)

    await json(await send(`/portal/admin/leave/${toReject}/reject`, admin.headers, 'POST', { reason: 'Short staffed' }), 200)
    assert.equal((await summary(admin)).by_group.leave, 1)

    await json(await send(`/portal/leave/${toWithdraw}/withdraw`, lee.headers, 'POST', {}), 200)
    const final = await summary(admin)
    assert.equal(final.needs_action, 0)
    assert.equal(final.by_group.leave ?? 0, 0)
    assert.deepEqual(await leaveItems(admin), [])
  })

  test('ATN-229 a session still held by an instructor on leave is listed for every admin until someone else takes it, it is cancelled or the leave ends', async () => {
    const studio = await freshStudio()
    await archiveOwner(studio)
    const admin = await staffAt(studio, 'admin')
    const tara = await staffAt(studio, 'tara', 'instructor')
    const omar = await staffAt(studio, 'omar', 'instructor')
    const [location] = await harness.db
      .insert(schema.locations)
      .values({ tenantId: studio.id, name: 'Main', address: '1 Test Street' })
      .returning({ id: schema.locations.id })
    const [type] = await harness.db
      .insert(schema.classTypes)
      .values({ tenantId: studio.id, name: 'Hatha' })
      .returning({ id: schema.classTypes.id })
    const [room] = await harness.db
      .insert(schema.rooms)
      .values({ tenantId: studio.id, locationId: location!.id, name: 'Room', capacity: 10 })
      .returning({ id: schema.rooms.id })
    const addClass = async (daysAhead: number, who: Staff) => {
      const startsAt = new Date(`${dayOffset(daysAhead)}T10:00:00+08:00`)
      const [row] = await harness.db
        .insert(schema.classes)
        .values({
          tenantId: studio.id,
          classTypeId: type!.id,
          mainInstructorId: who.id,
          locationId: location!.id,
          roomId: room!.id,
          startsAt,
          endsAt: new Date(startsAt.getTime() + 60 * 60 * 1000),
          capacityOnline: 5,
          creditCost: 1,
          createdByStaffId: admin.id,
        })
        .returning({ id: schema.classes.id })
      return row!.id
    }
    const led = await addClass(3, tara)
    const supported = await addClass(4, omar)
    await harness.db
      .insert(schema.classSupportingInstructors)
      .values({ tenantId: studio.id, classId: supported, instructorId: tara.id })
    await addClass(9, tara)
    const items = async (who: Staff) =>
      ((await panel(who)).needs_action.groups as Array<{ items: Array<Record<string, any>> }>)
        .flatMap(g => g.items)
        .filter(i => i.kind === 'session_needs_substitute')
        .map(i => i.id.split(':')[1])
    assert.deepEqual(await items(admin), [])

    const leaveId = await requestLeave(studio, tara, { type: 'medical', start: dayOffset(3), end: dayOffset(4), days: '2.0' })
    assert.deepEqual(await items(admin), [led, supported], 'soonest first, and not the class after the leave')
    assert.deepEqual(await items(tara), [])
    const first = ((await panel(admin)).needs_action.groups as Array<{ items: Array<Record<string, any>> }>)
      .flatMap(g => g.items)
      .find(i => i.kind === 'session_needs_substitute')!
    assert.equal(first.title, 'Needs a substitute: Hatha')
    assert.match(first.detail, /^tara is away · /)
    assert.match(first.href, new RegExp(`^/admin/schedule/class/${led}`))

    // Approving it does not settle the classes; a substitute, or a cancel, does.
    await json(await send(`/portal/admin/leave/${leaveId}/approve`, admin.headers, 'POST', {}), 200)
    assert.equal((await items(admin)).length, 2)
    await harness.db.update(schema.classes).set({ mainInstructorId: omar.id }).where(eq(schema.classes.id, led))
    assert.deepEqual(await items(admin), [supported])
    await harness.db.update(schema.leaveRequests).set({ status: 'revoked' }).where(eq(schema.leaveRequests.id, leaveId))
    assert.deepEqual(await items(admin), [])
  })

  test('ATN-230 one day of a workshop of several can be marked covered, for that leave alone; any other session cannot, as its instructor can be changed', async () => {
    const studio = await freshStudio()
    await archiveOwner(studio)
    const admin = await staffAt(studio, 'admin')
    const tara = await staffAt(studio, 'tara', 'instructor')
    const omar = await staffAt(studio, 'omar', 'instructor')
    const [location] = await harness.db
      .insert(schema.locations)
      .values({ tenantId: studio.id, name: 'Main', address: '1 Test Street' })
      .returning({ id: schema.locations.id })
    const [room] = await harness.db
      .insert(schema.rooms)
      .values({ tenantId: studio.id, locationId: location!.id, name: 'Room', capacity: 10 })
      .returning({ id: schema.rooms.id })
    /** A workshop led by both, a day on each of `days` from today. */
    const addWorkshop = async (name: string, days: number[]) => {
      const [w] = await harness.db
        .insert(schema.workshops)
        .values({ tenantId: studio.id, name, locationId: location!.id, createdByStaffId: admin.id })
        .returning({ id: schema.workshops.id })
      for (const [who, role] of [[tara, 'main'], [omar, 'supporting']] as const) {
        await harness.db.insert(schema.workshopInstructors).values({ tenantId: studio.id, workshopId: w!.id, instructorId: who.id, role })
      }
      for (const [i, ahead] of days.entries()) {
        const startsAt = new Date(`${dayOffset(ahead)}T1${name.length}:00:00+08:00`)
        await harness.db.insert(schema.workshopDays).values({
          tenantId: studio.id,
          workshopId: w!.id,
          ord: i + 1,
          roomId: room!.id,
          startsAt,
          endsAt: new Date(startsAt.getTime() + 60 * 60 * 1000),
          basePriceSgd: '0.00',
          capacityOnline: 5,
        })
      }
    }
    await addWorkshop('Three', [3, 4, 5])
    await addWorkshop('One', [3])
    const rows = async () =>
      ((await panel(admin)).needs_action.groups as Array<{ items: Array<Record<string, any>> }>)
        .flatMap(g => g.items)
        .filter(i => i.kind === 'session_needs_substitute')
    const act = (path: string, id: string) =>
      send(`/portal/attention/${path}`, admin.headers, 'POST', { kind: 'session_needs_substitute', subject_id: id.split(':')[1] })

    await requestLeave(studio, tara, { type: 'medical', start: dayOffset(3), end: dayOffset(4), days: '2.0' })
    const listed = await rows()
    assert.deepEqual(
      listed.map(r => [r.title.replace('Needs a substitute: ', ''), r.dismiss_label]),
      [['One', null], ['Three', 'Covered'], ['Three', 'Covered']],
    )
    assert.equal((await act('dismissals', listed[0]!.id)).status, 404)
    const covered = listed[1]!
    assert.ok((await act('dismissals', covered.id)).ok)
    assert.deepEqual((await rows()).map(r => r.id), [listed[0]!.id, listed[2]!.id])
    assert.equal((await summary(admin)).by_group.leave, 1)
    assert.equal((await summary(admin)).needs_action, 3, 'the leave request and the two rows left')

    // The other instructor falls ill on that day too: somebody has to be found again.
    await requestLeave(studio, omar, { type: 'medical', start: dayOffset(3) })
    const again = (await rows()).filter(r => r.dismissable)
    assert.equal(again.length, 2)
    assert.match(again[0]!.detail, /^omar and tara are away · |^tara and omar are away · /)
    assert.notEqual(again[0]!.id, covered.id)
  })

  test('ATN-35 instructors and other studios see nothing of a studio’s leave requests, and a request filed over HTTP shows at once', async () => {
    const one = await freshStudio()
    const two = await freshStudio()
    await archiveOwner(one)
    const admin = await staffAt(one, 'admin')
    const tara = await staffAt(one, 'tara', 'instructor')
    const otherAdmin = await staffAt(two, 'admin')

    const res = await json(
      await send('/portal/leave', tara.headers, 'POST', {
        type: 'annual',
        start_date: dayOffset(30),
        end_date: dayOffset(30),
        reason: 'holiday',
      }),
      201,
    )

    assert.equal((await summary(admin)).by_group.leave, 1)
    assert.equal((await leaveItems(admin))[0]!.id, `leave_request_pending:${res.id}`)
    assert.equal((await summary(tara)).by_group.leave ?? 0, 0, 'the applicant is an instructor, and instructors are never owed this kind')
    assert.equal((await summary(otherAdmin)).by_group.leave ?? 0, 0)
  })
})
