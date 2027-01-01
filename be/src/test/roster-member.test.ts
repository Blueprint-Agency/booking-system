import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import { and, eq, sql } from 'drizzle-orm'
import { inTenantContext, integrationTestsEnabled, SKIP_REASON, startTestApp, type TestApp } from './harness'

const run = Date.now().toString(36)
const DOMAIN = `${run}.rosmem.test`
// Not ending in "Flow" / "Bundle": isolation.test.ts purges by those suffixes.
const CLASS_TYPE_NAME = `Roster class type ${run}`
const CREDITS_NAME = `Roster credits ${run}`
const PLAN_NAME = `Roster plan six ${run}`
const PT_NAME = `Roster private ten ${run}`
const PHONE = '+6580000000'
const MINUTE = 60 * 1000
const DAY = 24 * 60 * MINUTE

/**
 * What the two attendance views say about each member: the package that paid
 * for the booking as it stands now, and, to an Admin alone, their phone and
 * email. Both reads are asked over HTTP, as an Admin and as the Instructor.
 *
 * Packages and bookings are written directly, so each is in exactly the state
 * the row is about; how a booking spends one is `class-seats.test.ts`'s.
 */
describe('a roster row’s package and contact over HTTP', { skip: integrationTestsEnabled ? false : SKIP_REASON }, () => {
  let harness!: TestApp
  let schema!: typeof import('../db/schema')

  type Headers = Record<string, string>
  type Staff = { id: string; headers: Headers }
  type Studio = {
    id: string
    slug: string
    locationId: string
    roomId: string
    classTypeId: string
    creditsId: string
    planId: string
    ptId: string
    admin: Staff
    instructor: Staff
  }
  type Row = {
    package: Record<string, unknown> | null
    covered_by?: string | null
    contact?: { phone: string | null; email: string | null }
  }

  let one!: Studio
  let two!: Studio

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
    if (role === 'instructor') {
      await harness.db.insert(schema.instructors).values({ tenantId: tenant.id, staffUserId: row!.id })
    }
    return { id: row!.id, headers }
  }

  async function studio(tenant: { id: string; slug: string }): Promise<Studio> {
    const classTypesSvc = inTenantContext(await import('../services/catalog/class-types'))
    const classPackagesSvc = inTenantContext(await import('../services/packages/class-packages'))
    const ptPackagesSvc = inTenantContext(await import('../services/packages/pt-packages'))
    const [room] = await harness.db.select().from(schema.rooms).where(eq(schema.rooms.tenantId, tenant.id)).limit(1)
    assert.ok(room, `expected a seeded room for ${tenant.slug}`)
    return {
      ...tenant,
      locationId: room.locationId,
      roomId: room.id,
      classTypeId: (await classTypesSvc.createClassType(tenant.id, { name: CLASS_TYPE_NAME })).id,
      creditsId: (
        await classPackagesSvc.createClassPackage(tenant.id, {
          name: CREDITS_NAME,
          kind: 'credit_bundle',
          credits: 10,
          validityDays: 90,
          priceSgd: '200.00',
        })
      ).id,
      planId: (
        await classPackagesSvc.createClassPackage(tenant.id, {
          name: PLAN_NAME,
          kind: 'unlimited',
          durationMonths: 6,
          priceSgd: '900.00',
        })
      ).id,
      ptId: (
        await ptPackagesSvc.createPtPackage(tenant.id, {
          name: PT_NAME,
          sessionType: '1on1',
          numSessions: 10,
          validityDays: 90,
          priceSgd: '900.00',
        })
      ).id,
      admin: await staffAt(tenant, 'admin'),
      instructor: await staffAt(tenant, 'instructor'),
    }
  }

  /** A class starting in five minutes, so the desk lists it today. */
  async function addClass(at: Studio): Promise<string> {
    const startsAt = new Date(Date.now() + 5 * MINUTE)
    const [row] = await harness.db
      .insert(schema.classes)
      .values({
        tenantId: at.id,
        classTypeId: at.classTypeId,
        mainInstructorId: at.instructor.id,
        locationId: at.locationId,
        roomId: at.roomId,
        startsAt,
        endsAt: new Date(startsAt.getTime() + 60 * MINUTE),
        capacityOnline: 20,
        creditCost: 1,
        createdByStaffId: at.admin.id,
      })
      .returning({ id: schema.classes.id })
    return row!.id
  }

  let seq = 0
  async function member(at: Studio, over: { email?: string; phone?: string } = {}) {
    const email = over.email ?? `member${++seq}-${at.slug}@${DOMAIN}`
    await harness.signInAs('client', email, at)
    const [user] = await harness.db
      .select({ id: schema.clientAuthUsers.id })
      .from(schema.clientAuthUsers)
      .where(and(eq(schema.clientAuthUsers.tenantId, at.id), eq(schema.clientAuthUsers.email, email)))
    const [row] = await harness.db
      .insert(schema.clients)
      .values({ tenantId: at.id, email, name: `Member ${seq}`, phone: over.phone ?? PHONE, authUserId: user!.id })
      .returning({ id: schema.clients.id })
    return { clientId: row!.id, email }
  }

  type Held = Partial<typeof import('../db/schema').clientPackages.$inferInsert>
  async function holds(at: Studio, clientId: string, over: Held = {}): Promise<string> {
    const kind = over.kind ?? 'credit_bundle'
    const [row] = await harness.db
      .insert(schema.clientPackages)
      .values({
        tenantId: at.id,
        clientId,
        kind,
        ...(kind === 'unlimited'
          ? { sourceClassPackageId: at.planId, locationId: at.locationId, durationMonths: 6 }
          : kind === 'pt'
            ? { sourcePtPackageId: at.ptId, validityDays: 90, creditsOrSessionsRemaining: 5 }
            : { sourceClassPackageId: at.creditsId, validityDays: 90, creditsOrSessionsRemaining: 5 }),
        expiresAt: new Date(Date.now() + 60 * DAY),
        amountPaidSgd: '200.00',
        listPriceSgd: '200.00',
        ...over,
      })
      .returning({ id: schema.clientPackages.id })
    return row!.id
  }

  async function booked(
    at: Studio,
    session: { classId: string } | { ptSessionId: string },
    clientId: string,
    over: Partial<typeof import('../db/schema').bookings.$inferInsert> = {},
  ): Promise<string> {
    const n = ++seq
    const [row] = await harness.db
      .insert(schema.bookings)
      .values({
        tenantId: at.id,
        clientId,
        kind: 'classId' in session ? 'class' : 'pt',
        ...session,
        creditsOrSessionsUsed: 1,
        qrToken: `rosmem-${run}-${n}`,
        code: `RT-${run.slice(-4)}${n}`.toUpperCase(),
        ...over,
      })
      .returning({ id: schema.bookings.id })
    return row!.id
  }

  const read = async (path: string, headers: Headers) => {
    const res = await harness.app.request(`/api/v1/portal${path}`, { headers })
    const text = await res.text()
    assert.equal(res.status, 200, text)
    return JSON.parse(text) as Record<string, any>
  }

  /** The class page's rows, by booking. */
  const classPage = async (at: Studio, role: 'admin' | 'instructor', classId: string) => {
    const path = role === 'admin' ? `/admin/schedule/classes/${classId}` : `/instructor/sessions/class/${classId}/roster`
    const body = await read(path, at[role].headers)
    return new Map<string, Row>(body.attendees.map((a: any) => [a.booking_id, a]))
  }

  /** The check-in desk's rows for one session, by booking. */
  const desk = async (at: Studio, role: 'admin' | 'instructor', sessionId: string) => {
    const body = await read(`/${role}/check-in`, at[role].headers)
    const session = body.sessions.find((s: any) => s.id === sessionId)
    assert.ok(session, 'the desk lists the session')
    return new Map<string, Row>(session.roster.map((r: any) => [r.booking_id, r]))
  }

  before(async () => {
    harness = await startTestApp()
    schema = await import('../db/schema')
    one = await studio(harness.tenants.one)
    two = await studio(harness.tenants.two)
  })

  after(async () => {
    if (!harness) return
    const ours = `%${DOMAIN}%`
    const clients = sql`SELECT id FROM clients WHERE email LIKE ${ours}`
    const staff = sql`SELECT id FROM staff_users WHERE email LIKE ${ours}`
    await harness.db.execute(sql`DELETE FROM audit_log WHERE actor_staff_id IN (${staff})`)
    await harness.db.execute(sql`DELETE FROM bookings WHERE client_id IN (${clients})`)
    await harness.db.execute(sql`DELETE FROM client_packages WHERE client_id IN (${clients})`)
    await harness.db.execute(sql`DELETE FROM purchases WHERE client_id IN (${clients})`)
    await harness.db.execute(sql`DELETE FROM clients WHERE email LIKE ${ours}`)
    await harness.db.execute(sql`DELETE FROM class_packages WHERE name IN (${CREDITS_NAME}, ${PLAN_NAME})`)
    await harness.db.execute(sql`DELETE FROM pt_packages WHERE name = ${PT_NAME}`)
    await harness.db.execute(sql`DELETE FROM classes WHERE created_by_staff_id IN (${staff})`)
    await harness.db.execute(sql`DELETE FROM pt_sessions WHERE scheduled_by_staff_id IN (${staff})`)
    await harness.db.execute(sql`DELETE FROM class_types WHERE name = ${CLASS_TYPE_NAME}`)
    await harness.db.execute(sql`DELETE FROM instructors WHERE staff_user_id IN (${staff})`)
    await harness.db.execute(sql`DELETE FROM staff_users WHERE email LIKE ${ours}`)
    await harness.db.execute(sql`DELETE FROM client_auth_users WHERE email LIKE ${ours}`)
    await harness.db.execute(sql`DELETE FROM staff_auth_users WHERE email LIKE ${ours}`)
    await harness.close()
  })

  test('CHK-42 each row carries the package that paid, by name, with what is left and when it ends, the same on the class page and the desk, to an Admin and the Instructor', async () => {
    const classId = await addClass(one)
    const seat = async (over: Held, booking: Parameters<typeof booked>[3] = {}) => {
      const { clientId } = await member(one)
      const clientPackageId = await holds(one, clientId, over)
      return booked(one, { classId }, clientId, { clientPackageId, ...booking })
    }
    const later = new Date(Date.now() + 60 * DAY)
    const soon = new Date(Date.now() + 3 * DAY)
    const past = new Date(Date.now() - DAY)
    const voidedMember = await member(one)
    const [sale] = await harness.db
      .insert(schema.purchases)
      .values({ tenantId: one.id, clientId: voidedMember.clientId, kind: 'class_package', totalSgd: '200.00', status: 'refunded' })
      .returning({ id: schema.purchases.id })

    const credits = { name: CREDITS_NAME, kind: 'credit_bundle', voided: false, ends_soon: false, running_low: false }
    const expected = new Map<string, Record<string, unknown> | null>([
      [
        await seat({ expiresAt: later }),
        { ...credits, remaining: 5, expires_at: later.toISOString(), standing: 'running' },
      ],
      [
        await seat({ expiresAt: later, creditsOrSessionsRemaining: 1 }),
        { ...credits, remaining: 1, expires_at: later.toISOString(), standing: 'running', running_low: true },
      ],
      [
        await seat({ expiresAt: past }, { state: 'no_show', checkInState: 'no_show' }),
        { ...credits, remaining: 5, expires_at: past.toISOString(), standing: 'expired' },
      ],
      [
        await seat({ expiresAt: null }),
        { ...credits, remaining: 5, expires_at: null, standing: 'dormant' },
      ],
      [
        // An Unlimited Plan has no count, so none is sent.
        await seat({ kind: 'unlimited', expiresAt: soon }),
        {
          name: PLAN_NAME,
          kind: 'unlimited',
          remaining: null,
          expires_at: soon.toISOString(),
          standing: 'running',
          voided: false,
          ends_soon: true,
          running_low: false,
        },
      ],
      [
        // Brought from another system with no catalogue package behind it: named by its kind.
        await seat({ expiresAt: later, sourceClassPackageId: null }),
        { ...credits, name: 'Credit bundle', remaining: 5, expires_at: later.toISOString(), standing: 'running' },
      ],
      [
        await booked(one, { classId }, voidedMember.clientId, {
          clientPackageId: await holds(one, voidedMember.clientId, { purchaseId: sale!.id, active: false, expiresAt: soon }),
        }),
        { ...credits, remaining: 5, expires_at: soon.toISOString(), standing: 'ended', voided: true },
      ],
      // An imported visit that names no package, and a seat ClassPass paid for.
      [await booked(one, { classId }, (await member(one)).clientId), null],
      [
        await booked(one, { classId }, (await member(one)).clientId, {
          source: 'classpass',
          classpassReservationId: `rosmem-${run}`,
          creditsOrSessionsUsed: 0,
        }),
        null,
      ],
    ])

    for (const role of ['admin', 'instructor'] as const) {
      for (const rows of [await classPage(one, role, classId), await desk(one, role, classId)]) {
        assert.equal(rows.size, expected.size)
        for (const [bookingId, pkg] of expected) assert.deepEqual(rows.get(bookingId)!.package, pkg)
      }
    }
  })

  test('CHK-42 a private session’s row on the desk carries the PT package with its sessions left, and a 2-on-1 partner’s names whose package paid', async () => {
    const startsAt = new Date(Date.now() + 5 * MINUTE)
    const [session] = await harness.db
      .insert(schema.ptSessions)
      .values({
        tenantId: one.id,
        instructorId: one.instructor.id,
        locationId: one.locationId,
        roomId: one.roomId,
        startsAt,
        endsAt: new Date(startsAt.getTime() + 60 * MINUTE),
        sessionType: '2on1',
        capacityOnline: 2,
        scheduledAt: new Date(),
        scheduledByStaffId: one.admin.id,
      })
      .returning({ id: schema.ptSessions.id })
    const { clientId } = await member(one)
    const clientPackageId = await holds(one, clientId, { kind: 'pt', creditsOrSessionsRemaining: 4 })
    const bookingId = await booked(one, { ptSessionId: session!.id }, clientId, { clientPackageId })
    const [host] = await harness.db.select().from(schema.clients).where(eq(schema.clients.id, clientId))
    // As scheduling a 2-on-1 request writes the partner's seat: no package, nothing spent.
    const partner = await member(one)
    const partnerBooking = await booked(one, { ptSessionId: session!.id }, partner.clientId, { creditsOrSessionsUsed: 0 })

    for (const role of ['admin', 'instructor'] as const) {
      const rows = await desk(one, role, session!.id)
      const row = rows.get(bookingId)!
      const pkg = row.package!
      assert.deepEqual([pkg.name, pkg.kind, pkg.remaining, pkg.standing], [PT_NAME, 'pt', 4, 'running'])
      assert.equal(row.covered_by, null)
      assert.equal(rows.get(partnerBooking)!.package, null)
      assert.equal(rows.get(partnerBooking)!.covered_by, host!.name)
    }
  })

  test('CHK-43 an Admin gets each member’s phone and email, placeholders and blanks left out; the Instructor’s responses carry neither', async () => {
    const classId = await addClass(one)
    const reachable = await member(one)
    const imported = await member(one, { email: `no-email-1@${DOMAIN}.invalid`, phone: '' })
    const reachableBooking = await booked(one, { classId }, reachable.clientId)
    const importedBooking = await booked(one, { classId }, imported.clientId)

    for (const rows of [await classPage(one, 'admin', classId), await desk(one, 'admin', classId)]) {
      assert.deepEqual(rows.get(reachableBooking)!.contact, { phone: PHONE, email: reachable.email })
      assert.deepEqual(rows.get(importedBooking)!.contact, { phone: null, email: null })
    }

    const paths = [`/instructor/sessions/class/${classId}/roster`, '/instructor/check-in']
    for (const path of paths) {
      const sent = JSON.stringify(await read(path, one.instructor.headers))
      assert.ok(sent.includes(reachableBooking), `${path} lists the booking`)
      for (const secret of ['"contact"', '"phone"', '"email"', PHONE, reachable.email]) {
        assert.ok(!sent.includes(secret), `${path} sends ${secret}`)
      }
    }
  })

  test('CHK-44 a package or member of another studio never reaches this studio’s rows', async () => {
    const ours = await addClass(one)
    const theirs = await addClass(two)
    const theirMember = await member(two)
    const theirPackage = await holds(two, theirMember.clientId)
    const theirBooking = await booked(two, { classId: theirs }, theirMember.clientId, { clientPackageId: theirPackage })

    // Damaged on purpose: a booking here naming a package of the other studio.
    const mine = await member(one)
    const crossed = await booked(one, { classId: ours }, mine.clientId, { clientPackageId: theirPackage })
    for (const rows of [await classPage(one, 'admin', ours), await desk(one, 'admin', ours)]) {
      assert.equal(rows.get(crossed)!.package, null)
      assert.equal(rows.has(theirBooking), false)
    }

    const refused = await harness.app.request(`/api/v1/portal/admin/schedule/classes/${theirs}`, { headers: one.admin.headers })
    assert.equal(refused.status, 404)
    const day = JSON.stringify(await read('/admin/check-in', one.admin.headers))
    assert.ok(!day.includes(theirBooking) && !day.includes(theirMember.email))
  })
})
