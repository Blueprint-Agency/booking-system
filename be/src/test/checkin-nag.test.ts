import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, describe, test } from 'node:test'
import { and, eq, sql } from 'drizzle-orm'
import { integrationTestsEnabled, SKIP_REASON, startTestApp, type TestApp } from './harness'
import { withEnv } from './with-env'
import type { MailTransport, OutboundMessage } from '../lib/mailer'

const run = Date.now().toString(36)
const DOMAIN = `${run}.checkin-nag.test`
const NAME = `Nag ${run}`
const HOUR = 60 * 60 * 1000

/**
 * The check-in nag (NTF-18, admin-restructure §11 and §16b): a session
 * whose check-in is still `pending` 24 hours after it ended emails its
 * Instructor — once. The Admins are not copied (their bell lists it); they are
 * emailed only when the Instructor is archived and cannot act on it.
 *
 * Fired as a cron tick fires it (`scheduledJobs.sendCheckInNags`: the fan-out
 * over every Tenant included) at an instant held on the app's clock. The
 * instant is centuries out, so no session another file left behind ends near
 * it and every nag the tick sends is one of this file's.
 */
describe('the check-in nag job', { skip: integrationTestsEnabled ? false : SKIP_REASON }, () => {
  let harness!: TestApp
  let schema!: typeof import('../db/schema')
  let jobs!: typeof import('../jobs')
  let tenantDb!: typeof import('../db')
  let ensureAuthUser!: typeof import('../services/auth/auth-users').ensureAuthUser
  let cancelBooking!: typeof import('../services/bookings/cancel').cancelBooking
  let localDate!: typeof import('../services/tenants/term-dates').localDate

  type Staff = { id: string; email: string; name: string }
  type Studio = { id: string; slug: string; locationId: string; roomId: string; classTypeId: string; instructor: Staff; admin: Staff }

  let one!: Studio
  let two!: Studio

  const NOW = new Date(Date.UTC(2390 + Math.floor(Math.random() * 100), 2, 10, 12, 0))

  const sent: OutboundMessage[] = []
  const recording: MailTransport = {
    name: 'null',
    async send(message) {
      sent.push(message)
      return { messageId: `checkin-nag-${sent.length}`, response: 'recorded' }
    },
  }
  let restoreMail: () => void = () => {}
  const templateOf = (m: OutboundMessage) => m.tags.find(t => t.name === 'template')?.value
  const drainNags = () => sent.splice(0).filter(m => templateOf(m) === 'checkin_nag')
  /** `at`'s calendar day on `studio`'s own clock, not UTC's. */
  const studioDay = async (studio: Studio, at: Date) => {
    const [tenant] = await harness.db.select({ timezone: schema.tenants.timezone }).from(schema.tenants).where(eq(schema.tenants.id, studio.id))
    return localDate(tenant!.timezone, at)
  }

  let people = 0
  async function staffAt(tenantId: string, role: 'admin' | 'instructor', status: 'active' | 'archived' = 'active'): Promise<Staff> {
    const name = `${role === 'admin' ? 'Ada' : 'Ines'} ${people}`
    const email = `${role}-${people++}@${DOMAIN}`
    const authUserId = await ensureAuthUser(harness.db, 'staff', { email, name, tenantId })
    const [row] = await harness.db
      .insert(schema.staffUsers)
      .values({ tenantId, email, name, role, status, authUserId })
      .returning({ id: schema.staffUsers.id })
    if (role === 'instructor') await harness.db.insert(schema.instructors).values({ tenantId, staffUserId: row!.id })
    return { id: row!.id, email, name }
  }

  async function studio(tenant: { id: string; slug: string }): Promise<Studio> {
    const [location] = await harness.db.select().from(schema.locations).where(eq(schema.locations.tenantId, tenant.id)).limit(1)
    const [room] = await harness.db
      .insert(schema.rooms)
      .values({ tenantId: tenant.id, locationId: location!.id, name: `${NAME} room`, capacity: 20 })
      .returning({ id: schema.rooms.id })
    const [classType] = await harness.db
      .insert(schema.classTypes)
      .values({ tenantId: tenant.id, name: `${NAME} Hatha ${tenant.slug}` })
      .returning({ id: schema.classTypes.id })
    return {
      ...tenant,
      locationId: location!.id,
      roomId: room!.id,
      classTypeId: classType!.id,
      instructor: await staffAt(tenant.id, 'instructor'),
      admin: await staffAt(tenant.id, 'admin'),
    }
  }

  let members = 0
  async function client(at: Studio): Promise<string> {
    const email = `member-${members++}@${DOMAIN}`
    const authUserId = await ensureAuthUser(harness.db, 'client', { email, name: 'Mia', tenantId: at.id })
    const [row] = await harness.db
      .insert(schema.clients)
      .values({ tenantId: at.id, email, name: 'Mia', phone: '+6580000000', authUserId })
      .returning({ id: schema.clients.id })
    return row!.id
  }

  const codes = () => ({ qrToken: randomUUID(), code: `RT-${randomUUID().slice(0, 6).toUpperCase()}` })
  type Row = 'pending' | 'attended' | 'no_show'

  /** A class that ended `endedAgo` before NOW, a confirmed booking per roster row. */
  async function classEnded(
    at: Studio,
    endedAgo: number,
    roster: Row[],
    lifecycle: 'active' | 'cancelled' = 'active',
    classTypeId = at.classTypeId,
  ): Promise<string> {
    const endsAt = new Date(NOW.getTime() - endedAgo)
    const [cls] = await harness.db
      .insert(schema.classes)
      .values({
        tenantId: at.id,
        classTypeId,
        mainInstructorId: at.instructor.id,
        locationId: at.locationId,
        roomId: at.roomId,
        startsAt: new Date(endsAt.getTime() - HOUR),
        endsAt,
        capacityOnline: 10,
        creditCost: 1,
        createdByStaffId: at.admin.id,
        lifecycle,
      })
      .returning({ id: schema.classes.id })
    for (const state of roster) {
      await harness.db.insert(schema.bookings).values({
        tenantId: at.id,
        clientId: await client(at),
        kind: 'class',
        classId: cls!.id,
        creditsOrSessionsUsed: 0,
        checkInState: state,
        ...codes(),
      })
    }
    return cls!.id
  }

  /** A private session that ended `endedAgo` before NOW, its one member still unmarked. */
  async function ptSessionEnded(at: Studio, endedAgo: number): Promise<string> {
    const session = await ptSessionOn(at, endedAgo, '1on1')
    const clientId = await client(at)
    // On the session's roster, as scheduling puts every member on it, with a booking still undecided.
    await harness.db.insert(schema.ptSessionClients).values({ tenantId: at.id, ptSessionId: session, clientId })
    await harness.db.insert(schema.bookings).values({ tenantId: at.id, clientId, kind: 'pt', ptSessionId: session, creditsOrSessionsUsed: 0, ...codes() })
    return session
  }

  /** A private session that ended `endedAgo` before NOW, nobody on it yet. */
  async function ptSessionOn(at: Studio, endedAgo: number, sessionType: '1on1' | '2on1'): Promise<string> {
    const endsAt = new Date(NOW.getTime() - endedAgo)
    const [session] = await harness.db
      .insert(schema.ptSessions)
      .values({
        tenantId: at.id,
        instructorId: at.instructor.id,
        locationId: at.locationId,
        roomId: at.roomId,
        startsAt: new Date(endsAt.getTime() - HOUR),
        endsAt,
        sessionType,
        capacityOnline: sessionType === '2on1' ? 2 : 1,
        scheduledAt: new Date(endsAt.getTime() - 7 * 24 * HOUR),
        scheduledByStaffId: at.admin.id,
      })
      .returning({ id: schema.ptSessions.id })
    return session!.id
  }

  /** Every active Admin of `at` — the one definition of who is copied. */
  async function activeAdmins(at: Studio): Promise<string[]> {
    const rows = await harness.db
      .select({ email: schema.staffUsers.email })
      .from(schema.staffUsers)
      .where(and(eq(schema.staffUsers.tenantId, at.id), eq(schema.staffUsers.role, 'admin'), eq(schema.staffUsers.status, 'active')))
    return rows.map(r => r.email)
  }

  async function untilBlockedBy(pid: number): Promise<void> {
    const deadline = Date.now() + 10_000
    for (;;) {
      const [blocked] = await harness.db.execute<{ n: number }>(
        sql`SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted AND ${pid}::int = ANY(pg_blocking_pids(pid))`,
      )
      if (blocked!.n > 0) return
      assert.ok(Date.now() < deadline, 'the tick never queued behind the held table')
      await new Promise(resolve => setTimeout(resolve, 10))
    }
  }

  async function writeBeforeTheClaim(table: 'classes' | 'pt_sessions', write: () => Promise<unknown>): Promise<void> {
    let release!: () => void
    const released = new Promise<void>(resolve => (release = resolve))
    let holding!: (pid: number) => void
    const held = new Promise<number>(resolve => (holding = resolve))
    const holder = tenantDb.withTenant(one.id, async () => {
      await tenantDb.db.execute(sql`LOCK TABLE ${sql.identifier(table)} IN SHARE MODE`)
      const [row] = await tenantDb.db.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`)
      holding(row!.pid)
      await released
    })
    const pid = await Promise.race([held, holder.then(() => 0)])
    let ticking: Promise<void> = Promise.resolve()
    try {
      ticking = jobs.scheduledJobs.sendCheckInNags()
      await untilBlockedBy(pid)
      await tenantDb.withTenant(one.id, write)
    } finally {
      release()
      await holder
      await ticking
    }
  }

  const tickAttended = (bookingId: string) =>
    tenantDb.db.update(schema.bookings).set({ checkInState: 'attended', refundOutcome: 'n_a' }).where(eq(schema.bookings.id, bookingId))

  async function unmarkedOn(session: { classId: string } | { ptSessionId: string }): Promise<string> {
    const on = 'classId' in session ? eq(schema.bookings.classId, session.classId) : eq(schema.bookings.ptSessionId, session.ptSessionId)
    const rows = await harness.db
      .select({ id: schema.bookings.id })
      .from(schema.bookings)
      .where(and(on, eq(schema.bookings.checkInState, 'pending')))
    assert.equal(rows.length, 1, 'one member is still unmarked')
    return rows[0]!.id
  }

  before(async () => {
    harness = await startTestApp()
    schema = await import('../db/schema')
    jobs = await import('../jobs')
    tenantDb = await import('../db')
    ;({ ensureAuthUser } = await import('../services/auth/auth-users'))
    ;({ cancelBooking } = await import('../services/bookings/cancel'))
    ;({ localDate } = await import('../services/tenants/term-dates'))
    restoreMail = (await import('../lib/mailer')).useTransport(recording)
    one = await studio(harness.tenants.one)
    two = await studio(harness.tenants.two)
    harness.clock.set(NOW)
  })

  after(async () => {
    if (!harness) return
    restoreMail()
    harness.clock.reset()
    try {
      const ours = `%@${DOMAIN}`
      const clients = sql`SELECT id FROM clients WHERE email LIKE ${ours}`
      const staff = sql`SELECT id FROM staff_users WHERE email LIKE ${ours}`
      await harness.db.execute(sql`DELETE FROM cancellations WHERE client_id IN (${clients})`)
      await harness.db.execute(sql`DELETE FROM bookings WHERE client_id IN (${clients})`)
      await harness.db.execute(sql`DELETE FROM pt_sessions WHERE instructor_id IN (${staff})`)
      await harness.db.execute(sql`DELETE FROM classes WHERE created_by_staff_id IN (${staff})`)
      await harness.db.execute(sql`DELETE FROM email_log WHERE recipient_email LIKE ${ours} OR subject_rendered LIKE ${`%${NAME}%`}`)
      await harness.db.execute(sql`DELETE FROM clients WHERE email LIKE ${ours}`)
      await harness.db.execute(sql`DELETE FROM client_auth_users WHERE email LIKE ${ours}`)
      await harness.db.execute(sql`DELETE FROM instructors WHERE staff_user_id IN (${staff})`)
      await harness.db.execute(sql`DELETE FROM staff_users WHERE email LIKE ${ours}`)
      await harness.db.execute(sql`DELETE FROM staff_auth_users WHERE email LIKE ${ours}`)
      await harness.db.execute(sql`DELETE FROM class_types WHERE name LIKE ${`${NAME}%`}`)
      await harness.db.execute(sql`DELETE FROM rooms WHERE name LIKE ${`${NAME}%`}`)
    } finally {
      await harness.close()
    }
  })

  test('NTF-18 a class still pending 24 hours after it ended emails its Instructor alone, once, and no Admin or other studio\'s staff', async () => {
    harness.clock.set(NOW)
    const nagged = await classEnded(one, 25 * HOUR, ['pending', 'pending', 'attended'])
    sent.splice(0)

    await jobs.scheduledJobs.sendCheckInNags()

    const nags = drainNags()
    // The class started 26 h before NOW; its day is the studio's own, not UTC's.
    const day = await studioDay(one, new Date(NOW.getTime() - 26 * HOUR))
    const deskQuery = `\\?date=${day}&(amp;)?session=class:${nagged}`
    assert.deepEqual(nags.map(m => m.to), [one.instructor.email], 'the Instructor alone, one email')
    const [toInstructor] = nags
    assert.match(toInstructor!.subject, new RegExp(`${NAME} Hatha ${one.slug}`))
    assert.match(toInstructor!.text ?? '', /Not marked: 2 members$/m)
    assert.ok((toInstructor!.text ?? '').includes(one.instructor.name), 'the Instructor is named')
    assert.match(toInstructor!.html, new RegExp(`href="http://${one.slug}\\.portal\\.localhost:3001/instructor/check-in${deskQuery}"`))

    // The next tick, and one an hour on: the session has had its nag.
    await jobs.scheduledJobs.sendCheckInNags()
    harness.clock.set(new Date(NOW.getTime() + HOUR))
    await jobs.scheduledJobs.sendCheckInNags()
    assert.deepEqual(drainNags(), [], 'exactly once')
    harness.clock.set(NOW)
  })

  describe('on staging', () => {
    withEnv({ APP_ENV: 'staging' })

    test('NTF-81 staging, which holds real instructors, nags nobody and claims no session', async () => {
      harness.clock.set(NOW)
      const classId = await classEnded(one, 25 * HOUR, ['pending'])
      sent.splice(0)

      await jobs.scheduledJobs.sendCheckInNags()

      assert.deepEqual(drainNags(), [])
      const [row] = await harness.db
        .select({ claimedAt: schema.classes.checkinNagSentAt })
        .from(schema.classes)
        .where(eq(schema.classes.id, classId))
      assert.equal(row!.claimedAt, null)
      // Decided, so no later tick in this file finds it.
      await harness.db.update(schema.bookings).set({ checkInState: 'attended' }).where(eq(schema.bookings.classId, classId))
    })
  })

  test('NTF-18 a class whose Instructor has been archived nags every active Admin instead, at the admin check-in desk, and no archived Admin', async () => {
    harness.clock.set(NOW)
    const gone = await staffAt(one.id, 'instructor', 'archived')
    const archivedAdmin = await staffAt(one.id, 'admin', 'archived')
    const nagged = await classEnded({ ...one, instructor: gone }, 25 * HOUR, ['pending'])
    sent.splice(0)

    await jobs.scheduledJobs.sendCheckInNags()

    const nags = drainNags()
    assert.deepEqual(nags.map(m => m.to).sort(), (await activeAdmins(one)).sort(), 'each active Admin, one email each')
    assert.ok(!nags.some(m => m.to === gone.email || m.to === archivedAdmin.email), 'nobody archived')
    const day = await studioDay(one, new Date(NOW.getTime() - 26 * HOUR))
    const toAdmin = nags.find(m => m.to === one.admin.email)!
    // An Admin's desk shows one Location at a time, so the link names the class's.
    assert.match(
      toAdmin.html,
      new RegExp(
        `href="http://${one.slug}\\.portal\\.localhost:3001/admin/check-in\\?date=${day}&(amp;)?session=class:${nagged}&(amp;)?location=${one.locationId}"`,
      ),
    )
  })

  test('NTF-18 a session is not nagged before 24 hours have passed, nor when its check-in is complete or it was cancelled', async () => {
    harness.clock.set(NOW)
    // Every earlier nag is spent; these are the only candidates.
    const early = await classEnded(two, 23 * HOUR, ['pending'])
    await classEnded(two, 26 * HOUR, ['attended', 'no_show'])
    await classEnded(two, 26 * HOUR, ['pending'], 'cancelled')
    sent.splice(0)

    await jobs.scheduledJobs.sendCheckInNags()
    assert.deepEqual(drainNags(), [], 'nothing is due')

    // Two hours on, the early one has passed its 24 hours.
    harness.clock.set(new Date(NOW.getTime() + 2 * HOUR))
    await jobs.scheduledJobs.sendCheckInNags()
    const nags = drainNags()
    assert.deepEqual(nags.map(m => m.to), [two.instructor.email])
    assert.ok(nags.every(m => /Not marked: 1 member$/m.test(m.text ?? '')))
    const [row] = await harness.db.select({ sentAt: schema.classes.checkinNagSentAt }).from(schema.classes).where(eq(schema.classes.id, early))
    assert.ok(row!.sentAt, 'the class records that it has had its nag')
    harness.clock.set(NOW)
  })

  test('NTF-18 a private session still pending 24 hours after it ended nags its Instructor too', async () => {
    // Ten hours on, a session that ended 15 hours before NOW is 25 hours past its end.
    harness.clock.set(new Date(NOW.getTime() + 10 * HOUR))
    await ptSessionEnded(one, 15 * HOUR)
    sent.splice(0)

    await jobs.scheduledJobs.sendCheckInNags()

    const nags = drainNags()
    assert.deepEqual(nags.map(m => m.to), [one.instructor.email])
    assert.ok(nags.every(m => /Private session/.test(m.subject)))
    await jobs.scheduledJobs.sendCheckInNags()
    assert.deepEqual(drainNags(), [], 'exactly once')
    harness.clock.set(NOW)
  })

  test('NTF-18 a private session counts a member on it with no booking row as still unmarked, as its check-in state does', async () => {
    harness.clock.set(NOW)
    const session = await ptSessionOn(one, 25 * HOUR, '2on1')
    const ticked = await client(one)
    const unbooked = await client(one)
    await harness.db.insert(schema.ptSessionClients).values([
      { tenantId: one.id, ptSessionId: session, clientId: ticked },
      { tenantId: one.id, ptSessionId: session, clientId: unbooked },
    ])
    // The requester checked in; the partner holds no booking row at all.
    await harness.db
      .insert(schema.bookings)
      .values({ tenantId: one.id, clientId: ticked, kind: 'pt', ptSessionId: session, creditsOrSessionsUsed: 1, checkInState: 'attended', ...codes() })
    const { getPtSessionDetail } = await import('../services/schedule/detail')
    const { withTenant } = await import('../db')
    const detail = await withTenant(one.id, () => getPtSessionDetail(one.id, session))
    assert.equal(detail.checkInState, 'pending', 'the check-in desk reads the session as pending')
    sent.splice(0)

    await jobs.scheduledJobs.sendCheckInNags()

    const nags = drainNags()
    assert.ok(nags.length > 0, 'a session the desk reads as pending is nagged')
    assert.ok(nags.every(m => /Not marked: 1 member$/m.test(m.text ?? '')), 'the member with no booking row is the one unmarked')
  })

  test('NTF-18 one session\'s failed nag costs no other session its claim, and the next tick re-sends nothing', async () => {
    harness.clock.set(NOW)
    const labels: string[] = []
    for (let i = 1; i <= 3; i++) {
      const label = `${NAME} Ashtanga ${i}`
      const [classType] = await harness.db
        .insert(schema.classTypes)
        .values({ tenantId: one.id, name: label })
        .returning({ id: schema.classTypes.id })
      await classEnded(one, 25 * HOUR, ['pending'], 'active', classType!.id)
      labels.push(label)
    }
    const { db } = await import('../db')
    const labelOf = (m: OutboundMessage) => labels.find(l => m.subject.includes(l))
    const sessionsSeen: string[] = []
    const failing: MailTransport = {
      name: 'null',
      async send(message) {
        const label = labelOf(message)
        if (label && !sessionsSeen.includes(label)) sessionsSeen.push(label)
        if (label && sessionsSeen.indexOf(label) === 2) {
          // The third session's send fails on the database and at the provider.
          await db.execute(sql`select 1 / 0`).catch(() => {})
          throw new Error('mail provider down')
        }
        return recording.send(message)
      },
    }
    const restore = (await import('../lib/mailer')).useTransport(failing)
    try {
      sent.splice(0)
      await jobs.scheduledJobs.sendCheckInNags()
    } finally {
      restore()
    }
    const first = drainNags()
    assert.equal(sessionsSeen.length, 3, 'every session was nagged')
    assert.deepEqual([...new Set(first.map(labelOf))].sort(), sessionsSeen.slice(0, 2).sort(), 'the first two went out')

    const stamps = await harness.db
      .select({ sentAt: schema.classes.checkinNagSentAt })
      .from(schema.classes)
      .innerJoin(schema.classTypes, eq(schema.classTypes.id, schema.classes.classTypeId))
      .where(sql`${schema.classTypes.name} LIKE ${`${NAME} Ashtanga %`}`)
    assert.equal(stamps.length, 3)
    assert.ok(stamps.every(s => s.sentAt), 'all three claims committed')

    await jobs.scheduledJobs.sendCheckInNags()
    assert.deepEqual(drainNags(), [], 'nothing is sent again')
  })

  test('NTF-28 a class whose last unmarked member is checked in while the nag job runs, before it claims the class, is not nagged', async () => {
    harness.clock.set(NOW)
    const cls = await classEnded(one, 25 * HOUR, ['pending', 'attended'])
    const unmarked = await unmarkedOn({ classId: cls })
    sent.splice(0)

    await writeBeforeTheClaim('classes', () => tickAttended(unmarked))

    assert.deepEqual(drainNags(), [], 'nobody is nagged about a class whose check-in is complete')
    const [row] = await harness.db.select({ sentAt: schema.classes.checkinNagSentAt }).from(schema.classes).where(eq(schema.classes.id, cls))
    assert.equal(row!.sentAt, null, 'the class is not claimed')
  })

  test('NTF-29 a class whose last unmarked member\'s booking is cancelled while the nag job runs, before it claims the class, is not nagged', async () => {
    harness.clock.set(NOW)
    const cls = await classEnded(one, 25 * HOUR, ['pending', 'no_show'])
    const unmarked = await unmarkedOn({ classId: cls })
    sent.splice(0)

    await writeBeforeTheClaim('classes', () =>
      cancelBooking(one.id, { bookingId: unmarked, source: 'admin', actorStaffId: one.admin.id, credit: 'return' }),
    )

    const [booking] = await harness.db.select({ state: schema.bookings.state }).from(schema.bookings).where(eq(schema.bookings.id, unmarked))
    assert.equal(booking!.state, 'cancelled', 'the cancel went through')
    assert.deepEqual(drainNags(), [], 'nobody is nagged about a class whose roster is decided')
    const [row] = await harness.db.select({ sentAt: schema.classes.checkinNagSentAt }).from(schema.classes).where(eq(schema.classes.id, cls))
    assert.equal(row!.sentAt, null, 'the class is not claimed')
  })

  test('NTF-37 the nag about an ended private session links the Instructor to that session on the check-in desk, on its studio-local day', async () => {
    harness.clock.set(NOW)
    const session = await ptSessionEnded(one, 25 * HOUR)
    sent.splice(0)

    await jobs.scheduledJobs.sendCheckInNags()

    const nags = drainNags()
    const day = await studioDay(one, new Date(NOW.getTime() - 26 * HOUR))
    const deskQuery = `\\?date=${day}&(amp;)?session=pt:${session}`
    const toInstructor = nags.find(m => m.to === one.instructor.email)!
    assert.match(toInstructor.html, new RegExp(`href="http://${one.slug}\\.portal\\.localhost:3001/instructor/check-in${deskQuery}"`))
  })

  test('NTF-30 a private session whose member is checked in while the nag job runs, before it claims the session, is not nagged', async () => {
    harness.clock.set(NOW)
    const session = await ptSessionEnded(one, 25 * HOUR)
    const unmarked = await unmarkedOn({ ptSessionId: session })
    sent.splice(0)

    await writeBeforeTheClaim('pt_sessions', () => tickAttended(unmarked))

    assert.deepEqual(drainNags(), [], 'nobody is nagged about a session whose check-in is complete')
    const [row] = await harness.db
      .select({ sentAt: schema.ptSessions.checkinNagSentAt })
      .from(schema.ptSessions)
      .where(eq(schema.ptSessions.id, session))
    assert.equal(row!.sentAt, null, 'the session is not claimed')
  })
})
