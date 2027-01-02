import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, describe, test } from 'node:test'
import { and, eq, sql } from 'drizzle-orm'
import { frontendOrigin, harnessAddress, integrationTestsEnabled, inTenantContext, SKIP_REASON, startTestApp, type TestApp } from './harness'
import { abortOnce } from './abort-once'
import { giveFreePackage } from './free-package'
import { inFlightTogether, type Holder } from './in-flight'

const run = Date.now().toString(36)
const DOMAIN = `${run}.pt.test`
// Not ending in "Flow" / "Bundle": isolation.test.ts purges by those suffixes.
const CLASS_TYPE_NAME = `PT focus ${run}`
const CLASS_PACKAGE_NAME = `PT-suite class pass ${run}`
const PT_PACKAGE_NAME = `PT-suite sessions ${run}`
const ROOM_NAME = `PT-suite room ${run}`
/** Archived and deleted Locations and class types this file writes. */
const RETIRED_NAME = `PT-suite retired ${run}`
const MINUTE = 60 * 1000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

/**
 * Private sessions over real HTTP, written from the PT rows of the
 * Scenario Inventory (`docs/md/test-scenarios.md`) and `pt-session-lifecycle.md`:
 * a member's request debits their PT package, staff schedule it (the implicit
 * approval) into a session with bookings, and either side cancels it — with the
 * session(s) returned or forfeited by the PT window and the shared cap.
 *
 * Every journey acts through the member's `/api/v1/me/pt-sessions`, the admin's
 * `/api/v1/portal/admin/pt-sessions` or the instructor's
 * `/api/v1/portal/instructor/pt-requests`, then reads the rows it left behind.
 * Fixtures — staff, members, the packages they hold — are written directly:
 * which rows a person has is the test's to state.
 */
describe('PT requests over HTTP', { skip: integrationTestsEnabled ? false : SKIP_REASON }, () => {
  let harness!: TestApp
  let schema!: typeof import('../db/schema')
  let classTypesSvc!: typeof import('../services/catalog/class-types')
  let classPackagesSvc!: typeof import('../services/packages/class-packages')
  let ptPackagesSvc!: typeof import('../services/packages/pt-packages')
  let purchaseSvc!: typeof import('../services/packages/purchase')
  let jobs!: typeof import('../jobs')
  let cancelSvc!: typeof import('../services/pt-sessions/cancel')

  type Place = { locationId: string; roomId: string }
  type Studio = {
    id: string
    slug: string
    /** Two Locations at studio one (its fixture has two premises); one at studio two. */
    places: Place[]
    classTypeId: string
    classPackageId: string
    pt: { '1on1': string; '2on1': string }
  }
  type Staff = { staffId: string; headers: Record<string, string> }
  type Member = { clientId: string; email: string; name: string; headers: Record<string, string> }
  type SessionType = '1on1' | '2on1'

  let one!: Studio
  let two!: Studio
  let adminAtOne!: Staff
  let coachA!: Staff
  let coachB!: Staff
  let adminAtTwo!: Staff
  let ptConfigBefore: typeof import('../db/schema').ptBookingConfig.$inferSelect | undefined

  const emailFor = (name: string) => `${name.toLowerCase().replace(/\s+/g, '-')}@${DOMAIN}`

  const expectStatus = async (res: Response, status: number) => {
    const text = await res.text()
    assert.equal(res.status, status, text)
    return text ? (JSON.parse(text) as any) : null
  }

  // ── Fixtures ─────────────────────────────────────────────────────────────

  async function studio(tenant: { id: string; slug: string }): Promise<Studio> {
    const locations = await harness.db
      .select({ id: schema.locations.id })
      .from(schema.locations)
      .where(eq(schema.locations.tenantId, tenant.id))
    assert.ok(locations.length, `expected a seeded location for ${tenant.slug}`)
    // Rooms of our own, so a room clash can only be with a session this file made.
    const places: Place[] = []
    for (const location of locations) {
      const [room] = await harness.db
        .insert(schema.rooms)
        .values({ tenantId: tenant.id, locationId: location.id, name: ROOM_NAME, capacity: 4 })
        .returning({ id: schema.rooms.id })
      places.push({ locationId: location.id, roomId: room!.id })
    }
    const classType = await classTypesSvc.createClassType(tenant.id, { name: CLASS_TYPE_NAME })
    const classPackage = await classPackagesSvc.createClassPackage(tenant.id, {
      name: CLASS_PACKAGE_NAME,
      kind: 'credit_bundle',
      credits: 10,
      validityDays: 90,
      priceSgd: '200.00',
    })
    const ptPackage = (sessionType: SessionType) =>
      ptPackagesSvc.createPtPackage(tenant.id, {
        name: `${PT_PACKAGE_NAME} ${sessionType}`,
        sessionType,
        numSessions: 10,
        validityDays: 90,
        priceSgd: '900.00',
      })
    return {
      ...tenant,
      places,
      classTypeId: classType.id,
      classPackageId: classPackage.id,
      pt: { '1on1': (await ptPackage('1on1')).id, '2on1': (await ptPackage('2on1')).id },
    }
  }

  /**
   * `signedIn`'s session, sent from a client address no earlier request used.
   * The app's limiters count per address before any sign-in is known (`app.ts`),
   * and this file sends one Admin's 300-odd requests inside a minute in CI.
   */
  const fromFreshAddress = (signedIn: Record<string, string>) => ({
    ...signedIn,
    'X-Forwarded-For': harnessAddress(),
  })

  async function staff(at: Studio, name: string, role: 'admin' | 'instructor'): Promise<Staff> {
    const email = emailFor(`${name}-${at.slug}`)
    const signedIn = await harness.signInAs('staff', email, at)
    const [authUser] = await harness.db
      .select({ id: schema.staffAuthUsers.id })
      .from(schema.staffAuthUsers)
      .where(eq(schema.staffAuthUsers.email, email))
    const [row] = await harness.db
      .insert(schema.staffUsers)
      .values({ tenantId: at.id, email, name, role, status: 'active', authUserId: authUser!.id })
      .returning({ id: schema.staffUsers.id })
    if (role === 'instructor') {
      await harness.db.insert(schema.instructors).values({ tenantId: at.id, staffUserId: row!.id, permissions: ['schedule_classes', 'take_pt_bookings', 'manage_rosters'] })
    }
    return {
      staffId: row!.id,
      get headers() {
        return fromFreshAddress(signedIn)
      },
    }
  }

  async function member(at: Studio, name: string): Promise<Member> {
    const email = emailFor(`${name}-${at.slug}`)
    const signedIn = await harness.signInAs('client', email, at)
    const [user] = await harness.db
      .select({ id: schema.clientAuthUsers.id })
      .from(schema.clientAuthUsers)
      .where(eq(schema.clientAuthUsers.email, email))
    const [client] = await harness.db
      .insert(schema.clients)
      .values({ tenantId: at.id, email, name, phone: '+6580000000', authUserId: user!.id })
      .returning({ id: schema.clients.id })
    return {
      clientId: client!.id,
      email,
      name,
      get headers() {
        return fromFreshAddress(signedIn)
      },
    }
  }

  /** A PT package held by `who`, Dormant as every purchase lands, with `sessions` left. */
  async function givePt(
    at: Studio,
    who: Member,
    sessionType: SessionType,
    opts: { sessions?: number; boundTo?: Staff } = {},
  ): Promise<string> {
    const { clientPackageId } = await purchaseSvc.grantPackage(at.id, {
      clientId: who.clientId,
      purchaseId: null,
      amountSgd: '900.00',
      packageKind: 'pt',
      packageId: at.pt[sessionType],
    })
    if (opts.sessions !== undefined || opts.boundTo) {
      await harness.db
        .update(schema.clientPackages)
        .set({
          ...(opts.sessions !== undefined ? { creditsOrSessionsRemaining: opts.sessions } : {}),
          ...(opts.boundTo ? { boundInstructorId: opts.boundTo.staffId } : {}),
        })
        .where(eq(schema.clientPackages.id, clientPackageId))
    }
    return clientPackageId
  }

  async function giveClassCredits(at: Studio, who: Member): Promise<void> {
    await purchaseSvc.grantPackage(at.id, {
      clientId: who.clientId,
      purchaseId: null,
      amountSgd: '200.00',
      packageKind: 'class',
      packageId: at.classPackageId,
    })
  }

  // ── Member routes ────────────────────────────────────────────────────────

  const proposedDate = new Date(Date.now() + 5 * DAY).toISOString().slice(0, 10)

  type RequestBody = {
    sessionType: SessionType
    clientPackageId: string
    locationId?: string
    classTypeId?: string
    partner?: { kind: 'existing'; coClientId: string } | { kind: 'new'; name: string; email: string }
    slots?: { proposedDate: string; startTime: string; endTime: string }[]
    message?: string
  }

  const submit = (at: Studio, who: Member, body: RequestBody) =>
    harness.app.request('/api/v1/me/pt-sessions/request', {
      method: 'POST',
      headers: { ...who.headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        classTypeId: body.classTypeId ?? at.classTypeId,
        locationId: body.locationId ?? at.places[0]!.locationId,
        sessionType: body.sessionType,
        clientPackageId: body.clientPackageId,
        slots: body.slots ?? [{ proposedDate, startTime: '09:00', endTime: '10:00' }],
        ...(body.partner ? { partner: body.partner } : {}),
        ...(body.message ? { message: body.message } : {}),
      }),
    })

  async function requestOk(at: Studio, who: Member, body: RequestBody): Promise<string> {
    const res = await expectStatus(await submit(at, who, body), 201)
    return res.pt_request_id as string
  }

  const memberCancel = (who: Member, requestId: string) =>
    harness.app.request(`/api/v1/me/pt-sessions/${requestId}/cancel`, { method: 'POST', headers: who.headers })

  async function myRequests(who: Member): Promise<any[]> {
    const res = await expectStatus(await harness.app.request('/api/v1/me/pt-sessions', { headers: who.headers }), 200)
    return res.pt_requests
  }

  // ── Staff routes ─────────────────────────────────────────────────────────

  // Distinct times for every session this file schedules, so a clash is only
  // ever the one a test sets up. `far` is days out (outside the 24-hour PT
  // window); `near` is within it.
  let farSlots = 0
  let nearSlots = 0
  const far = () => new Date(Date.now() + 3 * DAY + farSlots++ * 2 * HOUR)
  const near = () => new Date(Date.now() + 2 * HOUR + nearSlots++ * 75 * MINUTE)

  type ScheduleOpts = { startsAt?: Date; place?: Place; instructor?: Staff; allowPast?: boolean }

  function scheduleBody(at: Studio, opts: ScheduleOpts) {
    const startsAt = opts.startsAt ?? far()
    const place = opts.place ?? at.places[0]!
    return {
      location_id: place.locationId,
      room_id: place.roomId,
      starts_at: startsAt.toISOString(),
      ends_at: new Date(startsAt.getTime() + HOUR).toISOString(),
      ...(opts.allowPast ? { allow_past: true } : {}),
    }
  }

  const adminSchedule = (at: Studio, by: Staff, requestId: string, opts: ScheduleOpts = {}) =>
    harness.app.request(`/api/v1/portal/admin/pt-sessions/${requestId}/schedule`, {
      method: 'POST',
      headers: { ...by.headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...scheduleBody(at, opts),
        instructor_id: (opts.instructor ?? coachA).staffId,
        instructor_pay_sgd: 60,
      }),
    })

  const instructorSchedule = (at: Studio, by: Staff, requestId: string, opts: ScheduleOpts & { instructor_id?: string } = {}) =>
    harness.app.request(`/api/v1/portal/instructor/pt-requests/${requestId}/schedule`, {
      method: 'POST',
      headers: { ...by.headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...scheduleBody(at, opts), ...(opts.instructor_id ? { instructor_id: opts.instructor_id } : {}) }),
    })

  async function scheduled(requestId: string, opts: ScheduleOpts = {}): Promise<string> {
    const res = await expectStatus(await adminSchedule(one, adminAtOne, requestId, opts), 201)
    assert.equal(res.pt_request.status, 'scheduled')
    return res.pt_request.session.id as string
  }

  const adminCancel = (by: Staff, requestId: string) =>
    harness.app.request(`/api/v1/portal/admin/pt-sessions/${requestId}/cancel`, { method: 'POST', headers: by.headers })

  const instructorCancel = (by: Staff, requestId: string) =>
    harness.app.request(`/api/v1/portal/instructor/pt-requests/${requestId}/cancel`, {
      method: 'POST',
      headers: by.headers,
    })

  async function adminQueue(by: Staff, query = ''): Promise<any[]> {
    const res = await expectStatus(
      await harness.app.request(`/api/v1/portal/admin/pt-sessions${query}`, { headers: by.headers }),
      200,
    )
    return res.pt_requests
  }

  async function instructorQueue(by: Staff): Promise<any[]> {
    const res = await expectStatus(
      await harness.app.request('/api/v1/portal/instructor/pt-requests', { headers: by.headers }),
      200,
    )
    return res.pt_requests
  }

  // ── Reads ────────────────────────────────────────────────────────────────

  async function pkg(clientPackageId: string) {
    const [row] = await harness.db
      .select()
      .from(schema.clientPackages)
      .where(eq(schema.clientPackages.id, clientPackageId))
    assert.ok(row, `no client package ${clientPackageId}`)
    return row
  }
  const sessionsLeft = async (clientPackageId: string) => (await pkg(clientPackageId)).creditsOrSessionsRemaining

  async function requestRow(requestId: string) {
    const [row] = await harness.db.select().from(schema.ptRequests).where(eq(schema.ptRequests.id, requestId))
    assert.ok(row, `no PT request ${requestId}`)
    return row
  }

  async function sessionRow(sessionId: string) {
    const [row] = await harness.db.select().from(schema.ptSessions).where(eq(schema.ptSessions.id, sessionId))
    assert.ok(row, `no PT session ${sessionId}`)
    return row
  }

  const sessionsFor = (requestId: string) =>
    harness.db.select().from(schema.ptSessions).where(eq(schema.ptSessions.ptRequestId, requestId))

  const bookingsOn = (sessionId: string) =>
    harness.db.select().from(schema.bookings).where(eq(schema.bookings.ptSessionId, sessionId))

  const requestsOf = (who: Member) =>
    harness.db.select().from(schema.ptRequests).where(eq(schema.ptRequests.clientId, who.clientId))

  const cancellationsOf = (who: Member) =>
    harness.db.select().from(schema.cancellations).where(eq(schema.cancellations.clientId, who.clientId))

  // ── Setup ────────────────────────────────────────────────────────────────

  before(async () => {
    harness = await startTestApp()
    schema = await import('../db/schema')
    classTypesSvc = inTenantContext(await import('../services/catalog/class-types'))
    classPackagesSvc = inTenantContext(await import('../services/packages/class-packages'))
    ptPackagesSvc = inTenantContext(await import('../services/packages/pt-packages'))
    purchaseSvc = inTenantContext(await import('../services/packages/purchase'))
    cancelSvc = inTenantContext(await import('../services/pt-sessions/cancel'))
    jobs = await import('../jobs')

    one = await studio(harness.tenants.one)
    two = await studio(harness.tenants.two)
    assert.ok(one.places.length >= 2, 'studio one has two Locations to route between')
    adminAtOne = await staff(one, 'pt-admin', 'admin')
    coachA = await staff(one, 'coach-a', 'instructor')
    coachB = await staff(one, 'coach-b', 'instructor')
    adminAtTwo = await staff(two, 'pt-admin', 'admin')
    ;[ptConfigBefore] = await harness.db
      .select()
      .from(schema.ptBookingConfig)
      .where(eq(schema.ptBookingConfig.tenantId, one.id))
  })

  after(async () => {
    if (!harness) return
    // The Book in advance tests edit studio one's window as this file's admin;
    // put it back as it was, so the admin's row can go and no later file sees
    // this one's window.
    if (ptConfigBefore) {
      await harness.db
        .update(schema.ptBookingConfig)
        .set({
          bookInAdvanceDays: ptConfigBefore.bookInAdvanceDays,
          minBookInAdvanceDays: ptConfigBefore.minBookInAdvanceDays,
          updatedAt: ptConfigBefore.updatedAt,
          updatedByStaffId: ptConfigBefore.updatedByStaffId,
        })
        .where(eq(schema.ptBookingConfig.tenantId, one.id))
    }
    const ours = `%@${DOMAIN}`
    const clients = sql`SELECT id FROM clients WHERE email LIKE ${ours}`
    const staffIds = sql`SELECT id FROM staff_users WHERE email LIKE ${ours}`
    const requests = sql`SELECT id FROM pt_requests WHERE client_id IN (${clients})`
    const sessions = sql`SELECT id FROM pt_sessions WHERE pt_request_id IN (${requests})`
    const bookings = sql`SELECT id FROM bookings WHERE client_id IN (${clients})`
    const run = (q: ReturnType<typeof sql>) => harness.db.execute(q)
    await run(sql`DELETE FROM audit_log WHERE actor_staff_id IN (${staffIds})`)
    await run(sql`DELETE FROM check_ins WHERE booking_id IN (${bookings})`)
    await run(sql`DELETE FROM cancellations WHERE client_id IN (${clients})`)
    await run(sql`DELETE FROM manual_adjustments WHERE client_id IN (${clients})`)
    await run(sql`UPDATE pt_requests SET scheduled_pt_session_id = NULL WHERE id IN (${requests})`)
    await run(sql`DELETE FROM bookings WHERE client_id IN (${clients})`)
    await run(sql`DELETE FROM pt_session_clients WHERE pt_session_id IN (${sessions})`)
    await run(sql`DELETE FROM pt_session_supporting_instructors WHERE pt_session_id IN (${sessions})`)
    await run(sql`DELETE FROM pt_sessions WHERE id IN (${sessions})`)
    await run(sql`DELETE FROM pt_request_slots WHERE pt_request_id IN (${requests})`)
    await run(sql`DELETE FROM pt_requests WHERE client_id IN (${clients})`)
    await run(sql`DELETE FROM classes WHERE created_by_staff_id IN (${staffIds})`)
    await run(sql`DELETE FROM client_packages WHERE client_id IN (${clients})`)
    await run(sql`DELETE FROM purchases WHERE client_id IN (${clients})`)
    await run(sql`DELETE FROM clients WHERE email LIKE ${ours}`)
    await run(sql`DELETE FROM pt_packages WHERE name LIKE ${`${PT_PACKAGE_NAME}%`}`)
    await run(sql`DELETE FROM class_packages WHERE name = ${CLASS_PACKAGE_NAME}`)
    await run(sql`DELETE FROM class_types WHERE name = ${CLASS_TYPE_NAME}`)
    await run(sql`DELETE FROM class_types WHERE tenant_id = ${one.id} AND name LIKE ${`${RETIRED_NAME}%`}`)
    await run(sql`DELETE FROM locations WHERE tenant_id = ${one.id} AND name LIKE ${`${RETIRED_NAME}%`}`)
    await run(sql`DELETE FROM rooms WHERE name = ${ROOM_NAME}`)
    await run(sql`DELETE FROM instructors WHERE staff_user_id IN (${staffIds})`)
    await run(sql`DELETE FROM staff_users WHERE email LIKE ${ours}`)
    await run(sql`DELETE FROM email_log WHERE recipient_email LIKE ${ours}`)
    await run(sql`DELETE FROM client_auth_users WHERE email LIKE ${ours}`)
    await run(sql`DELETE FROM staff_auth_users WHERE email LIKE ${ours}`)
    await harness.close()
  })

  // ── Request ──────────────────────────────────────────────────────────────

  test('PT-02, PT-03, PT-05, PT-06, PT-01 a 1on1 request is pending at its Location, debits one session, takes no payment and expires after the book-in-advance days', async () => {
    const ana = await member(one, 'Ana Request')
    const packageId = await givePt(one, ana, '1on1')
    const place = one.places[1]!

    const before = Date.now()
    const requestId = await requestOk(one, ana, { sessionType: '1on1', clientPackageId: packageId, locationId: place.locationId })

    const row = await requestRow(requestId)
    assert.equal(row.status, 'pending')
    assert.equal(row.locationId, place.locationId)
    assert.equal(row.sessionType, '1on1')
    assert.equal(row.debitedClientPackageId, packageId)
    assert.equal(await sessionsLeft(packageId), 9)

    const [config] = await harness.db
      .select({ days: schema.ptBookingConfig.bookInAdvanceDays })
      .from(schema.ptBookingConfig)
      .where(eq(schema.ptBookingConfig.tenantId, one.id))
    assert.ok(config)
    const expected = before + config.days * DAY
    assert.ok(row.expiresAt, 'a member request lapses')
    assert.ok(Math.abs(row.expiresAt.getTime() - expected) < 5 * MINUTE, `expires ${config.days} days after submit`)

    // No payment: nothing was sold, nothing charged.
    const purchases = await harness.db.select().from(schema.purchases).where(eq(schema.purchases.clientId, ana.clientId))
    const payments = await harness.db.select().from(schema.stripePayments).where(eq(schema.stripePayments.clientId, ana.clientId))
    assert.equal(purchases.length, 0)
    assert.equal(payments.length, 0)

    // The member's own list shows it pending; their packages show what is left and until when.
    const [mine] = await myRequests(ana)
    assert.equal(mine.id, requestId)
    assert.equal(mine.status, 'pending')
    assert.equal(mine.location_id, place.locationId)
    const packages = await expectStatus(await harness.app.request('/api/v1/me/packages', { headers: ana.headers }), 200)
    const held = packages.client_packages.find((p: any) => p.id === packageId)
    assert.equal(held.session_type, '1on1')
    assert.equal(held.credits_or_sessions_remaining, 9)
    assert.equal(held.expires_at, null, 'a request leaves the package Dormant; scheduling it Activates it')
  })

  test('PT-04 a 2on1 request debits two sessions, not one', async () => {
    const ben = await member(one, 'Ben Pair')
    const bea = await member(one, 'Bea Partner')
    const packageId = await givePt(one, ben, '2on1')

    await requestOk(one, ben, {
      sessionType: '2on1',
      clientPackageId: packageId,
      partner: { kind: 'existing', coClientId: bea.clientId },
    })

    assert.equal(await sessionsLeft(packageId), 8)
  })

  test('PT-07 the entitlements reflect the debit on the matching session type only', async () => {
    const cy = await member(one, 'Cy Both')
    const cyb = await member(one, 'Cyb Partner')
    await givePt(one, cy, '1on1')
    const pairs = await givePt(one, cy, '2on1')
    const entitlements = async () =>
      (await expectStatus(await harness.app.request('/api/v1/me/packages', { headers: cy.headers }), 200)).entitlements
    const was = await entitlements()
    assert.equal(was.pt_1on1_remaining, 10)
    assert.equal(was.pt_2on1_remaining, 10)

    await requestOk(one, cy, { sessionType: '2on1', clientPackageId: pairs, partner: { kind: 'existing', coClientId: cyb.clientId } })

    const now = await entitlements()
    assert.equal(now.pt_2on1_remaining, 8)
    assert.equal(now.pt_1on1_remaining, 10)
  })

  test('PT-08, PT-09, PT-10 a partner is found by email at this studio, linked when they are a member, and kept by name when they are not', async () => {
    const dev = await member(one, 'Dev Host')
    const dot = await member(one, 'Dot Friend')
    const elsewhere = await member(two, 'Dot Elsewhere')
    const packageId = await givePt(one, dev, '2on1')
    const lookup = (email: string) =>
      harness.app.request(`/api/v1/me/pt-sessions/partner-lookup?email=${encodeURIComponent(email)}`, {
        headers: dev.headers,
      })

    const found = await expectStatus(await lookup(dot.email), 200)
    assert.equal(found.found, true)
    assert.equal(found.client_id, dot.clientId)
    // Another studio's member is nobody here.
    const stranger = await expectStatus(await lookup(elsewhere.email), 200)
    assert.equal(stranger.found, false)
    assert.equal(stranger.client_id, null)

    const linked = await requestOk(one, dev, {
      sessionType: '2on1',
      clientPackageId: packageId,
      partner: { kind: 'existing', coClientId: found.client_id },
    })
    assert.equal((await requestRow(linked)).coClientId, dot.clientId)

    const newcomer = await requestOk(one, dev, {
      sessionType: '2on1',
      clientPackageId: packageId,
      partner: { kind: 'new', name: 'Nia Newcomer', email: emailFor('nia-newcomer') },
    })
    const row = await requestRow(newcomer)
    assert.equal(row.coClientId, null)
    assert.equal(row.coClientName, 'Nia Newcomer')
    assert.equal(row.coClientEmail, emailFor('nia-newcomer'))
  })

  test('PT-12, PT-13, PT-14, PT-16, PT-17 a request the package or the form cannot back is refused, and nothing is created or debited', async () => {
    const eli = await member(one, 'Eli Refused')
    const pal = await member(one, 'Pal Refused')
    await giveClassCredits(one, eli)
    const [classPass] = await harness.db
      .select({ id: schema.clientPackages.id })
      .from(schema.clientPackages)
      .where(and(eq(schema.clientPackages.clientId, eli.clientId), eq(schema.clientPackages.kind, 'credit_bundle')))
    assert.ok(classPass)
    const solo = await givePt(one, eli, '1on1')
    const pair = await givePt(one, pal, '2on1', { sessions: 1 })
    const partner = { kind: 'existing' as const, coClientId: pal.clientId }

    // PT-12: a 1on1 package cannot pay for a 2on1.
    await expectStatus(await submit(one, eli, { sessionType: '2on1', clientPackageId: solo, partner }), 400)
    // PT-13: one session left cannot pay for two.
    await expectStatus(
      await submit(one, pal, { sessionType: '2on1', clientPackageId: pair, partner: { kind: 'existing', coClientId: eli.clientId } }),
      409,
    )
    // PT-14: a class pass is not a PT package.
    await expectStatus(await submit(one, eli, { sessionType: '1on1', clientPackageId: classPass.id }), 400)
    // PT-16: no slot, or a slot that ends before it starts.
    await expectStatus(await submit(one, eli, { sessionType: '1on1', clientPackageId: solo, slots: [] }), 400)
    await expectStatus(
      await submit(one, eli, {
        sessionType: '1on1',
        clientPackageId: solo,
        slots: [{ proposedDate, startTime: '10:00', endTime: '09:00' }],
      }),
      400,
    )
    // PT-17: a 1on1 with a partner.
    await expectStatus(await submit(one, eli, { sessionType: '1on1', clientPackageId: solo, partner }), 400)

    assert.equal((await requestsOf(eli)).length, 0)
    assert.equal((await requestsOf(pal)).length, 0)
    assert.equal(await sessionsLeft(solo), 10)
    assert.equal(await sessionsLeft(pair), 1)
    assert.equal(await sessionsLeft(classPass.id), 10)
  })

  test('PT-197 a request suggests at most ten times', async () => {
    const wen = await member(one, 'Wen Many Times')
    const packageId = await givePt(one, wen, '1on1')
    const times = (n: number) =>
      Array.from({ length: n }, (_, i) => ({ proposedDate, startTime: `${String(8 + i).padStart(2, '0')}:00`, endTime: `${String(9 + i).padStart(2, '0')}:00` }))
    await expectStatus(await submit(one, wen, { sessionType: '1on1', clientPackageId: packageId, slots: times(11) }), 400)
    assert.equal((await requestsOf(wen)).length, 0)
    await expectStatus(await submit(one, wen, { sessionType: '1on1', clientPackageId: packageId, slots: times(10) }), 201)
  })

  test('PT-198 a member who has asked for and withdrawn ten private sessions in a day asks for no more that day; what the studio cancels counts for nothing', async () => {
    const xan = await member(one, 'Xan Undecided')
    const packageId = await givePt(one, xan, '1on1')
    const ask = () => submit(one, xan, { sessionType: '1on1', clientPackageId: packageId })
    await expectStatus(await adminCancel(adminAtOne, await requestOk(one, xan, { sessionType: '1on1', clientPackageId: packageId })), 200)
    const standing = await requestOk(one, xan, { sessionType: '1on1', clientPackageId: packageId })
    for (let i = 0; i < 10; i++) {
      const { pt_request_id } = await expectStatus(await ask(), 201)
      await expectStatus(await memberCancel(xan, pt_request_id), 200)
    }
    const left = await sessionsLeft(packageId)
    const refused = await expectStatus(await ask(), 429)
    assert.equal(refused.error, 'too_many_requests')
    assert.equal(await sessionsLeft(packageId), left, 'nothing is spent')
    await expectStatus(await memberCancel(xan, standing), 200)
  })

  test('PT-17 a 2on1 with no partner is refused', async () => {
    const fin = await member(one, 'Fin Alone')
    const pair = await givePt(one, fin, '2on1')
    await expectStatus(await submit(one, fin, { sessionType: '2on1', clientPackageId: pair }), 400)
    assert.equal((await requestsOf(fin)).length, 0)
    assert.equal(await sessionsLeft(pair), 10)
  })

  const movementsOn = (clientPackageId: string) =>
    harness.db.select().from(schema.creditMovements).where(eq(schema.creditMovements.clientPackageId, clientPackageId))

  test('a request naming an archived or deleted Location, or an archived or deleted class type, is refused as a missing one is, and nothing is created or debited', async () => {
    const gus = await member(one, 'Gus Retired')
    const solo = await givePt(one, gus, '1on1')
    const gone = new Date()
    const [archivedPlace, deletedPlace] = await harness.db
      .insert(schema.locations)
      .values([
        { tenantId: one.id, name: `${RETIRED_NAME} archived place`, archivedAt: gone },
        { tenantId: one.id, name: `${RETIRED_NAME} deleted place`, archivedAt: gone, deletedAt: gone },
      ])
      .returning({ id: schema.locations.id })
    const [archivedType, deletedType] = await harness.db
      .insert(schema.classTypes)
      .values([
        { tenantId: one.id, name: `${RETIRED_NAME} archived type`, archivedAt: gone },
        { tenantId: one.id, name: `${RETIRED_NAME} deleted type`, archivedAt: gone, deletedAt: gone },
      ])
      .returning({ id: schema.classTypes.id })

    for (const locationId of [archivedPlace!.id, deletedPlace!.id]) {
      const res = await expectStatus(await submit(one, gus, { sessionType: '1on1', clientPackageId: solo, locationId }), 404)
      assert.equal(res.error, 'location_not_found')
    }
    for (const classTypeId of [archivedType!.id, deletedType!.id]) {
      const res = await expectStatus(await submit(one, gus, { sessionType: '1on1', clientPackageId: solo, classTypeId }), 404)
      assert.equal(res.error, 'class_type_not_found')
    }

    assert.equal((await requestsOf(gus)).length, 0)
    assert.equal(await sessionsLeft(solo), 10)
    assert.equal((await movementsOn(solo)).length, 0)
  })

  test('a 2on1 naming the requester, or a suspended or deleted member, as the existing partner is refused before anything is debited or written', async () => {
    const hal = await member(one, 'Hal Host')
    const suspended = await member(one, 'Sue Suspended')
    const deleted = await member(one, 'Dee Deleted')
    await harness.db.update(schema.clients).set({ status: 'suspended' }).where(eq(schema.clients.id, suspended.clientId))
    await harness.db.update(schema.clients).set({ deletedAt: new Date() }).where(eq(schema.clients.id, deleted.clientId))
    const pair = await givePt(one, hal, '2on1')
    const withPartner = (coClientId: string) =>
      submit(one, hal, { sessionType: '2on1', clientPackageId: pair, partner: { kind: 'existing', coClientId } })

    assert.equal((await expectStatus(await withPartner(hal.clientId), 400)).error, 'partner_cannot_be_requester')
    assert.equal((await expectStatus(await withPartner(suspended.clientId), 409)).error, 'partner_not_active')
    assert.equal((await expectStatus(await withPartner(deleted.clientId), 409)).error, 'partner_not_active')

    assert.equal((await requestsOf(hal)).length, 0)
    assert.equal(await sessionsLeft(pair), 10)
    assert.equal((await movementsOn(pair)).length, 0)
  })

  // The studio's Book in advance window, set through the admin's own route.
  const setPtWindow = (body: { min_book_in_advance_days?: number; book_in_advance_days?: number }) =>
    harness.app.request('/api/v1/portal/admin/policy/pt', {
      method: 'PATCH',
      headers: { ...adminAtOne.headers, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })

  test('PT-116 a slot sooner than the studio\'s minimum Book in advance days in Singapore is refused; the minimum day is accepted', async () => {
    const gus = await member(one, 'Gus Early')
    const solo = await givePt(one, gus, '1on1')
    // A Singapore calendar day, `days` from today there.
    const sgDay = (days: number) => new Date(Date.now() + 8 * HOUR + days * DAY).toISOString().slice(0, 10)
    await expectStatus(await setPtWindow({ min_book_in_advance_days: 3, book_in_advance_days: 7 }), 200)

    for (const day of [sgDay(2), sgDay(0), sgDay(-1)]) {
      const refused = await expectStatus(
        await submit(one, gus, {
          sessionType: '1on1',
          clientPackageId: solo,
          // One good slot beside it does not carry the bad one.
          slots: [
            { proposedDate, startTime: '09:00', endTime: '10:00' },
            { proposedDate: day, startTime: '23:30', endTime: '23:59' },
          ],
        }),
        400,
      )
      assert.equal(refused.error, 'slot_date_too_soon')
      assert.equal(refused.min_book_in_advance_days, 3)
    }
    assert.equal((await requestsOf(gus)).length, 0)
    assert.equal(await sessionsLeft(solo), 10)

    await requestOk(one, gus, {
      sessionType: '1on1',
      clientPackageId: solo,
      slots: [{ proposedDate: sgDay(3), startTime: '09:00', endTime: '10:00' }],
    })
    assert.equal(await sessionsLeft(solo), 9)
  })

  test('PT-120 a minimum Book in advance above the maximum is refused and nothing changes', async () => {
    await expectStatus(await setPtWindow({ min_book_in_advance_days: 3, book_in_advance_days: 7 }), 200)
    const refused = await expectStatus(await setPtWindow({ min_book_in_advance_days: 8 }), 400)
    assert.equal(refused.error, 'min_book_in_advance_after_max')
    const lowered = await expectStatus(await setPtWindow({ book_in_advance_days: 2 }), 400)
    assert.equal(lowered.error, 'min_book_in_advance_after_max')
    const [row] = await harness.db
      .select()
      .from(schema.ptBookingConfig)
      .where(eq(schema.ptBookingConfig.tenantId, one.id))
    assert.equal(row!.minBookInAdvanceDays, 3)
    assert.equal(row!.bookInAdvanceDays, 7)
  })

  test('PT-117 a slot past the studio\'s Book in advance days is refused; the last day is accepted, and the public read names the setting', async () => {
    const ivy = await member(one, 'Ivy Ahead')
    const solo = await givePt(one, ivy, '1on1')
    const sgDay = (days: number) => new Date(Date.now() + 8 * HOUR + days * DAY).toISOString().slice(0, 10)
    await expectStatus(await setPtWindow({ min_book_in_advance_days: 3, book_in_advance_days: 7 }), 200)

    const config = await expectStatus(
      await harness.app.request('/api/v1/public/pt-booking-config', {
        headers: { 'X-Tenant-Slug': one.slug },
      }),
      200,
    )
    assert.deepEqual(config, { min_book_in_advance_days: 3, book_in_advance_days: 7 })

    const refused = await expectStatus(
      await submit(one, ivy, {
        sessionType: '1on1',
        clientPackageId: solo,
        slots: [
          { proposedDate: sgDay(4), startTime: '09:00', endTime: '10:00' },
          { proposedDate: sgDay(8), startTime: '09:00', endTime: '10:00' },
        ],
      }),
      400,
    )
    assert.equal(refused.error, 'slot_date_too_far')
    assert.equal(refused.book_in_advance_days, 7)
    assert.equal((await requestsOf(ivy)).length, 0)
    assert.equal(await sessionsLeft(solo), 10)

    await requestOk(one, ivy, {
      sessionType: '1on1',
      clientPackageId: solo,
      slots: [{ proposedDate: sgDay(7), startTime: '09:00', endTime: '10:00' }],
    })
    assert.equal(await sessionsLeft(solo), 9)
  })

  test('PT-118 staff cancel with a reason: the member and staff read it; a blank one and a member\'s own cancel record none', async () => {
    const jo = await member(one, 'Jo Reason')
    const solo = await givePt(one, jo, '1on1')
    const withNote = (by: Staff, path: string, note: string) =>
      harness.app.request(path, {
        method: 'POST',
        headers: { ...by.headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ note }),
      })

    // An admin cancels a pending request, saying why.
    const pending = await requestOk(one, jo, { sessionType: '1on1', clientPackageId: solo })
    const cancelled = await expectStatus(
      await withNote(adminAtOne, `/api/v1/portal/admin/pt-sessions/${pending}/cancel`, '  Coach is away that week.  '),
      200,
    )
    assert.equal(cancelled.pt_request.cancel_note, 'Coach is away that week.')
    const mine = (await myRequests(jo)).find(r => r.id === pending)
    assert.equal(mine.cancel_note, 'Coach is away that week.')

    // An instructor cancels the session they run.
    const booked = await requestOk(one, jo, { sessionType: '1on1', clientPackageId: solo })
    await scheduled(booked)
    await expectStatus(
      await withNote(coachA, `/api/v1/portal/instructor/pt-requests/${booked}/cancel`, 'Studio closed for repairs.'),
      200,
    )
    assert.equal((await myRequests(jo)).find(r => r.id === booked).cancel_note, 'Studio closed for repairs.')

    // Blank is no reason at all.
    const blank = await requestOk(one, jo, { sessionType: '1on1', clientPackageId: solo })
    await expectStatus(await withNote(adminAtOne, `/api/v1/portal/admin/pt-sessions/${blank}/cancel`, '   '), 200)
    assert.equal((await requestRow(blank)).cancelNote, null)

    // A JSON Content-Type with no body at all is a cancel with no reason, as a
    // bare cancel always was — not a refusal.
    const bare = await requestOk(one, jo, { sessionType: '1on1', clientPackageId: solo })
    await expectStatus(
      await harness.app.request(`/api/v1/portal/admin/pt-sessions/${bare}/cancel`, {
        method: 'POST',
        headers: { ...adminAtOne.headers, 'Content-Type': 'application/json' },
      }),
      200,
    )
    assert.equal((await requestRow(bare)).status, 'cancelled_before_scheduled')
    assert.equal((await requestRow(bare)).cancelNote, null)

    // The member's own cancel carries none.
    const own = await requestOk(one, jo, { sessionType: '1on1', clientPackageId: solo })
    await expectStatus(await memberCancel(jo, own), 200)
    assert.equal((await requestRow(own)).cancelNote, null)
  })

  test('PT-119 staff schedule with a note: the requester and staff read it; none sent is none recorded', async () => {
    const kit = await member(one, 'Kit Moved')
    const solo = await givePt(one, kit, '1on1')

    const moved = await requestOk(one, kit, { sessionType: '1on1', clientPackageId: solo })
    const res = await expectStatus(
      await harness.app.request(`/api/v1/portal/admin/pt-sessions/${moved}/schedule`, {
        method: 'POST',
        headers: { ...adminAtOne.headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...scheduleBody(one, {}),
          instructor_id: coachA.staffId,
          note: 'Your times were taken, so we agreed this one on WhatsApp.',
        }),
      }),
      201,
    )
    assert.equal(res.pt_request.schedule_note, 'Your times were taken, so we agreed this one on WhatsApp.')
    assert.equal(
      (await myRequests(kit)).find(r => r.id === moved).schedule_note,
      'Your times were taken, so we agreed this one on WhatsApp.',
    )

    const plain = await requestOk(one, kit, { sessionType: '1on1', clientPackageId: solo })
    await scheduled(plain)
    assert.equal((await myRequests(kit)).find(r => r.id === plain).schedule_note, null)

    // Moved to another start, the note no longer describes the session.
    const sessionId = res.pt_request.session.id as string
    const later = far()
    await expectStatus(
      await harness.app.request(`/api/v1/portal/admin/pt-sessions/sessions/${sessionId}`, {
        method: 'PATCH',
        headers: { ...adminAtOne.headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ starts_at: later.toISOString(), ends_at: new Date(later.getTime() + HOUR).toISOString() }),
      }),
      200,
    )
    assert.equal((await myRequests(kit)).find(r => r.id === moved).schedule_note, null)
  })

  test('PT-15 an expired PT package is refused and nothing is debited', async () => {
    const gia = await member(one, 'Gia Expired')
    const packageId = await givePt(one, gia, '1on1')
    await harness.db
      .update(schema.clientPackages)
      .set({ expiresAt: new Date(Date.now() - DAY) })
      .where(eq(schema.clientPackages.id, packageId))

    await expectStatus(await submit(one, gia, { sessionType: '1on1', clientPackageId: packageId }), 409)

    assert.equal((await requestsOf(gia)).length, 0)
    assert.equal(await sessionsLeft(packageId), 10)
  })

  test('PT-67, PKG-36 a request against a Dormant PT package debits it and leaves it Dormant, whether or not another PT package is running', async () => {
    const hal = await member(one, 'Hal Dormant')
    const first = await givePt(one, hal, '1on1')
    const second = await givePt(one, hal, '1on1')
    assert.equal((await pkg(first)).expiresAt, null, 'a purchase lands Dormant')

    const firstRequest = await requestOk(one, hal, { sessionType: '1on1', clientPackageId: first })
    assert.equal(await sessionsLeft(first), 9)
    assert.equal((await pkg(first)).expiresAt, null, 'asking for a session starts no clock')

    // Scheduling it starts the first; the member then picks the second while
    // the first runs. It pays, and waits Dormant beside it (be/docs/adr/0010, 0011).
    await scheduled(firstRequest)
    const running = await pkg(first)
    assert.ok(running.expiresAt)
    const secondRequest = await requestOk(one, hal, { sessionType: '1on1', clientPackageId: second })
    assert.equal(await sessionsLeft(second), 9)
    assert.equal((await pkg(second)).expiresAt, null, 'the second stays Dormant until its session is scheduled')
    assert.equal((await pkg(first)).expiresAt?.getTime(), running.expiresAt.getTime(), 'the first keeps running')

    await scheduled(secondRequest)
    assert.ok((await pkg(second)).expiresAt, 'scheduled, the second runs too')
    assert.equal((await pkg(first)).expiresAt?.getTime(), running.expiresAt.getTime(), 'beside the first')
  })

  test('PT-18 two requests racing for the last session: exactly one wins, and the balance never goes below zero', async () => {
    const ivy = await member(one, 'Ivy Race')
    const packageId = await givePt(one, ivy, '1on1', { sessions: 1 })

    const results = await Promise.all([
      submit(one, ivy, { sessionType: '1on1', clientPackageId: packageId }),
      submit(one, ivy, { sessionType: '1on1', clientPackageId: packageId }),
    ])

    assert.deepEqual(results.map(r => r.status).sort(), [201, 409])
    assert.equal(await sessionsLeft(packageId), 0)
    assert.equal((await requestsOf(ivy)).length, 1)
  })

  test("PT-65 another member's package cannot pay for a request: not found, and their balance is untouched", async () => {
    const jo = await member(one, 'Jo Owner')
    const jay = await member(one, 'Jay Borrower')
    const theirs = await givePt(one, jo, '1on1')

    const refused = await expectStatus(await submit(one, jay, { sessionType: '1on1', clientPackageId: theirs }), 404)
    assert.equal(refused.error, 'client_package_not_found')
    assert.equal(await sessionsLeft(theirs), 10)
    assert.equal((await requestsOf(jay)).length, 0)
  })

  test('PT-19 a member lists only their own requests and sessions', async () => {
    const kai = await member(one, 'Kai Mine')
    const kit = await member(one, 'Kit Theirs')
    const kaiRequest = await requestOk(one, kai, { sessionType: '1on1', clientPackageId: await givePt(one, kai, '1on1') })
    const kitRequest = await requestOk(one, kit, { sessionType: '1on1', clientPackageId: await givePt(one, kit, '1on1') })
    await scheduled(kitRequest)

    const ids = (await myRequests(kai)).map(r => r.id)
    assert.deepEqual(ids, [kaiRequest])
    assert.deepEqual((await myRequests(kit)).map(r => r.id), [kitRequest])
  })

  // ── Admin queue and scheduling ───────────────────────────────────────────

  test('PT-21 the admin queue lists only the Location asked for', async () => {
    const lia = await member(one, 'Lia Queue')
    const packageId = await givePt(one, lia, '1on1')
    const [here, there] = one.places
    const atHere = await requestOk(one, lia, { sessionType: '1on1', clientPackageId: packageId, locationId: here!.locationId })
    const atThere = await requestOk(one, lia, { sessionType: '1on1', clientPackageId: packageId, locationId: there!.locationId })

    const listed = (await adminQueue(adminAtOne, `?location_id=${here!.locationId}`)).map(r => r.id)
    assert.ok(listed.includes(atHere))
    assert.ok(!listed.includes(atThere))
    const everywhere = (await adminQueue(adminAtOne)).map(r => r.id)
    assert.ok(everywhere.includes(atHere) && everywhere.includes(atThere))
  })

  test('PT-22, PT-24, PT-25, PT-27 scheduling a 1on1 creates the session and one booking, re-debits nothing, may move Location, and shows on both sides', async () => {
    const max = await member(one, 'Max Scheduled')
    const packageId = await givePt(one, max, '1on1')
    const [asked, other] = one.places
    const requestId = await requestOk(one, max, { sessionType: '1on1', clientPackageId: packageId, locationId: asked!.locationId })
    assert.equal(await sessionsLeft(packageId), 9)
    const startsAt = far()

    // The request names its Location for the schedule dialog; the admin may place it elsewhere.
    const detail = await expectStatus(
      await harness.app.request(`/api/v1/portal/admin/pt-sessions/${requestId}`, { headers: adminAtOne.headers }),
      200,
    )
    assert.equal(detail.pt_request.location.id, asked!.locationId)
    const sessionId = await scheduled(requestId, { startsAt, place: other })

    const session = await sessionRow(sessionId)
    assert.equal(session.lifecycle, 'active')
    assert.equal(session.ptRequestId, requestId)
    assert.equal(session.instructorId, coachA.staffId)
    assert.equal(session.locationId, other!.locationId)
    assert.equal(session.roomId, other!.roomId)
    assert.equal(session.startsAt.getTime(), startsAt.getTime())
    assert.equal(session.capacityOnline, 1)

    const request = await requestRow(requestId)
    assert.equal(request.status, 'scheduled')
    assert.equal(request.scheduledPtSessionId, sessionId)
    assert.equal(request.resolvedByStaffId, adminAtOne.staffId)
    assert.ok(request.resolvedAt)

    const bookings = await bookingsOn(sessionId)
    assert.equal(bookings.length, 1)
    assert.equal(bookings[0]!.clientId, max.clientId)
    assert.equal(bookings[0]!.state, 'confirmed')
    assert.ok(bookings[0]!.qrToken)
    assert.ok(bookings[0]!.code)
    assert.equal(await sessionsLeft(packageId), 9, 'scheduling does not debit again')

    // The portal schedule and the member's account both carry it.
    const window = `?from=${new Date(startsAt.getTime() - HOUR).toISOString()}&to=${new Date(startsAt.getTime() + 2 * HOUR).toISOString()}`
    const schedule = await expectStatus(
      await harness.app.request(`/api/v1/portal/admin/schedule${window}`, { headers: adminAtOne.headers }),
      200,
    )
    assert.ok(JSON.stringify(schedule).includes(sessionId), 'the portal schedule lists the PT session')
    const [mine] = await myRequests(max)
    assert.equal(mine.status, 'scheduled')
    assert.equal(new Date(mine.session.starts_at).getTime(), startsAt.getTime())
    assert.equal(mine.booking.code, bookings[0]!.code)
  })

  test('PT-23, PT-32 a 2on1 with a newcomer partner waits for their account; once linked, both are booked on a two-seat session', async () => {
    const ned = await member(one, 'Ned Host')
    const packageId = await givePt(one, ned, '2on1')
    const requestId = await requestOk(one, ned, {
      sessionType: '2on1',
      clientPackageId: packageId,
      partner: { kind: 'new', name: 'Noa Later', email: emailFor('noa-later-one') },
    })

    const refused = await expectStatus(await adminSchedule(one, adminAtOne, requestId), 422)
    assert.equal(refused.error, 'partner_account_required')
    assert.equal((await sessionsFor(requestId)).length, 0)
    assert.equal((await requestRow(requestId)).status, 'pending')

    // The partner joins the studio, and the admin links them.
    const noa = await member(one, 'Noa Later')
    const linked = await expectStatus(
      await harness.app.request(`/api/v1/portal/admin/pt-sessions/${requestId}/link-partner`, {
        method: 'POST',
        headers: { ...adminAtOne.headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: noa.email }),
      }),
      200,
    )
    assert.equal(linked.pt_request.co_client.clientId, noa.clientId)

    const sessionId = await scheduled(requestId)
    const session = await sessionRow(sessionId)
    assert.equal(session.capacityOnline, 2)
    const attendees = await harness.db
      .select({ clientId: schema.ptSessionClients.clientId })
      .from(schema.ptSessionClients)
      .where(eq(schema.ptSessionClients.ptSessionId, sessionId))
    assert.deepEqual(attendees.map(a => a.clientId).sort(), [ned.clientId, noa.clientId].sort())
    const bookings = await bookingsOn(sessionId)
    assert.deepEqual(bookings.map(b => b.clientId).sort(), [ned.clientId, noa.clientId].sort())
    assert.ok(bookings.every(b => b.state === 'confirmed' && b.code))
    assert.equal(await sessionsLeft(packageId), 8)
  })

  test('PT-160 linking a 2on1 partner by an address that is not an email, or by neither a member nor an email, is refused 400 invalid_request with a sentence, and the request still waits', async () => {
    const host = await member(one, 'Lin Host')
    const packageId = await givePt(one, host, '2on1')
    const requestId = await requestOk(one, host, {
      sessionType: '2on1',
      clientPackageId: packageId,
      partner: { kind: 'new', name: 'Lin Partner', email: emailFor('lin-partner-one') },
    })
    for (const [body, says] of [
      [{ email: 'not an email' }, /email address/i],
      [{}, /member or an email/i],
    ] as const) {
      const refused = await expectStatus(
        await harness.app.request(`/api/v1/portal/admin/pt-sessions/${requestId}/link-partner`, {
          method: 'POST',
          headers: { ...adminAtOne.headers, 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        }),
        400,
      )
      assert.equal(refused.error, 'invalid_request', JSON.stringify(refused))
      assert.match(String(refused.message), says, JSON.stringify(refused))
    }
    assert.equal((await requestRow(requestId)).status, 'pending')
  })

  test('CUS-29 a new package expiry with a five-digit year, or a reason past 2000 characters, is refused 400 invalid_request with a sentence, and the expiry is unchanged', async () => {
    const ula = await member(one, 'Ula Expiry')
    const packageId = await givePt(one, ula, '1on1')
    const before = (await pkg(packageId)).expiresAt
    for (const [body, says] of [
      [{ expires_at: '20260-01-31T23:59:59.000Z', reason: 'Typed a long year' }, /expiry.*date/i],
      [{ expires_at: new Date(Date.now() + 30 * DAY).toISOString(), reason: 'r'.repeat(2001) }, /reason.*2000/i],
    ] as const) {
      const refused = await expectStatus(
        await harness.app.request(`/api/v1/portal/admin/clients/${ula.clientId}/packages/${packageId}/expiry`, {
          method: 'POST',
          headers: { ...adminAtOne.headers, 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        }),
        400,
      )
      assert.equal(refused.error, 'invalid_request', JSON.stringify(refused))
      assert.match(String(refused.message), says, JSON.stringify(refused))
    }
    assert.equal((await pkg(packageId)).expiresAt?.getTime(), before?.getTime())
  })

  test('PT-31 a request already scheduled or cancelled cannot be scheduled again', async () => {
    const oli = await member(one, 'Oli Twice')
    const packageId = await givePt(one, oli, '1on1')
    const done = await requestOk(one, oli, { sessionType: '1on1', clientPackageId: packageId })
    await scheduled(done)
    const gone = await requestOk(one, oli, { sessionType: '1on1', clientPackageId: packageId })
    await expectStatus(await memberCancel(oli, gone), 200)

    for (const requestId of [done, gone]) {
      const refused = await expectStatus(await adminSchedule(one, adminAtOne, requestId), 409)
      assert.equal(refused.error, 'not_pending')
    }
    assert.equal((await sessionsFor(done)).length, 1)
    assert.equal((await sessionsFor(gone)).length, 0)
  })

  test('PT-33, PT-34, PT-35 an instructor or room already taken, or a room at another Location, is refused and no session is made', async () => {
    const pia = await member(one, 'Pia Clash')
    const packageId = await givePt(one, pia, '1on1')
    const first = await requestOk(one, pia, { sessionType: '1on1', clientPackageId: packageId })
    const second = await requestOk(one, pia, { sessionType: '1on1', clientPackageId: packageId })
    const startsAt = far()
    await scheduled(first, { startsAt, instructor: coachA, place: one.places[0] })
    const overlapping = new Date(startsAt.getTime() + 30 * MINUTE)

    // PT-33: coach A is teaching then, in another room.
    const busy = await expectStatus(
      await adminSchedule(one, adminAtOne, second, { startsAt: overlapping, instructor: coachA, place: one.places[1] }),
      409,
    )
    assert.equal(busy.error, 'schedule_conflict')
    // PT-35: the room is taken then, whoever teaches.
    const taken = await expectStatus(
      await adminSchedule(one, adminAtOne, second, { startsAt: overlapping, instructor: coachB, place: one.places[0] }),
      409,
    )
    assert.equal(taken.error, 'schedule_conflict')
    // PT-33 again: coach B is teaching a class then, in another room.
    const classAt = far()
    await harness.db.insert(schema.classes).values({
      tenantId: one.id,
      classTypeId: one.classTypeId,
      mainInstructorId: coachB.staffId,
      locationId: one.places[0]!.locationId,
      roomId: one.places[0]!.roomId,
      startsAt: classAt,
      endsAt: new Date(classAt.getTime() + HOUR),
      capacityOnline: 10,
      creditCost: 1,
      createdByStaffId: coachB.staffId,
    })
    const teaching = await expectStatus(
      await adminSchedule(one, adminAtOne, second, {
        startsAt: new Date(classAt.getTime() + 30 * MINUTE),
        instructor: coachB,
        place: one.places[1],
      }),
      409,
    )
    assert.equal(teaching.error, 'schedule_conflict')
    // PT-34: a room from the other Location.
    const [here, there] = one.places
    const misplaced = await adminSchedule(one, adminAtOne, second, {
      instructor: coachB,
      place: { locationId: here!.locationId, roomId: there!.roomId },
    })
    assert.equal(misplaced.status, 400, await misplaced.clone().text())
    assert.equal(((await misplaced.json()) as any).error, 'room_location_mismatch')

    assert.equal((await sessionsFor(second)).length, 0)
    assert.equal((await requestRow(second)).status, 'pending')
  })

  test('PT-36 two schedules of one request racing: one session, one refusal', async () => {
    const quin = await member(one, 'Quin Race')
    const requestId = await requestOk(one, quin, { sessionType: '1on1', clientPackageId: await givePt(one, quin, '1on1') })

    const results = await Promise.all([
      adminSchedule(one, adminAtOne, requestId, { instructor: coachA, place: one.places[0] }),
      adminSchedule(one, adminAtOne, requestId, { instructor: coachB, place: one.places[1] }),
    ])
    const statuses = results.map(r => r.status).sort()

    assert.equal((await sessionsFor(requestId)).length, 1)
    assert.deepEqual(statuses, [201, 409], `statuses were ${statuses.join(', ')}`)
  })

  // The manual path (PT-76) is the one way staff make a session with no member
  // request, and it writes the request itself first.
  test('PT-30 there is no way to make a PT session without a PT request row behind it', async () => {
    const before = await harness.db.select({ n: sql<number>`count(*)::int` }).from(schema.ptSessions)
    const startsAt = far()
    const body = JSON.stringify({
      instructor_id: coachA.staffId,
      location_id: one.places[0]!.locationId,
      room_id: one.places[0]!.roomId,
      starts_at: startsAt.toISOString(),
      ends_at: new Date(startsAt.getTime() + HOUR).toISOString(),
      session_type: '1on1',
      instructor_pay_sgd: 60,
    })
    for (const path of ['/api/v1/portal/admin/schedule/pt', '/api/v1/portal/admin/pt-sessions']) {
      const res = await harness.app.request(path, {
        method: 'POST',
        headers: { ...adminAtOne.headers, 'Content-Type': 'application/json' },
        body,
      })
      assert.equal(res.status, 404, `${path} answered ${res.status}`)
    }
    const after = await harness.db.select({ n: sql<number>`count(*)::int` }).from(schema.ptSessions)
    assert.equal(after[0]!.n, before[0]!.n)
  })

  // ── Instructor queue and scheduling ──────────────────────────────────────

  test('PT-20, PT-28, PT-29 an instructor sees unbound and their own bound requests, schedules them as themselves, and is refused the rest', async () => {
    const rae = await member(one, 'Rae Open')
    const ray = await member(one, 'Ray Bound A')
    const rex = await member(one, 'Rex Bound B')
    const open = await requestOk(one, rae, { sessionType: '1on1', clientPackageId: await givePt(one, rae, '1on1') })
    const boundToA = await requestOk(one, ray, {
      sessionType: '1on1',
      clientPackageId: await givePt(one, ray, '1on1', { boundTo: coachA }),
    })
    const boundToB = await requestOk(one, rex, {
      sessionType: '1on1',
      clientPackageId: await givePt(one, rex, '1on1', { boundTo: coachB }),
    })

    const queue = (await instructorQueue(coachA)).map(r => r.id)
    assert.ok(queue.includes(open))
    assert.ok(queue.includes(boundToA))
    assert.ok(!queue.includes(boundToB))

    // PT-28: whoever the body names, the session is the acting instructor's.
    const res = await expectStatus(await instructorSchedule(one, coachA, open, { instructor_id: coachB.staffId }), 201)
    assert.equal((await sessionRow(res.pt_request.session.id)).instructorId, coachA.staffId)
    await expectStatus(await instructorSchedule(one, coachA, boundToA), 201)

    // PT-29: B's bound request, even named directly.
    const refused = await expectStatus(await instructorSchedule(one, coachA, boundToB), 403)
    assert.equal(refused.error, 'pt_request_bound_to_other_instructor')
    assert.equal((await sessionsFor(boundToB)).length, 0)
    assert.equal((await requestRow(boundToB)).status, 'pending')
  })

  test('PT-52 an instructor may cancel only a scheduled session they run', async () => {
    const sal = await member(one, 'Sal Coached')
    const packageId = await givePt(one, sal, '1on1')
    const theirs = await requestOk(one, sal, { sessionType: '1on1', clientPackageId: packageId })
    const sessionId = await scheduled(theirs, { instructor: coachB })
    const pending = await requestOk(one, sal, { sessionType: '1on1', clientPackageId: packageId })

    const refused = await expectStatus(await instructorCancel(coachA, theirs), 403)
    assert.equal(refused.error, 'not_your_session')
    assert.equal((await requestRow(theirs)).status, 'scheduled')
    assert.equal((await sessionRow(sessionId)).lifecycle, 'active')
    // Triage is the admin's: an instructor cannot cancel a pending request either.
    await expectStatus(await instructorCancel(coachA, pending), 403)
    assert.equal((await requestRow(pending)).status, 'pending')

    // Their own, they can — and the member gets the session back.
    const left = await sessionsLeft(packageId)
    await expectStatus(await instructorCancel(coachB, theirs), 200)
    assert.equal((await requestRow(theirs)).status, 'cancelled_after_scheduled')
    assert.equal((await sessionRow(sessionId)).lifecycle, 'cancelled')
    assert.equal(await sessionsLeft(packageId), left! + 1)
  })

  test('PT-195 an instructor who cancels a request that is not theirs is refused whatever has become of it, and one cancelling their own again changes nothing', async () => {
    const uma = await member(one, 'Uma Coached')
    const packageId = await givePt(one, uma, '1on1')
    const ask = () => requestOk(one, uma, { sessionType: '1on1', clientPackageId: packageId, message: 'My knee is sore' })
    const cancelled = await ask()
    await scheduled(cancelled, { instructor: coachB })
    await expectStatus(await adminCancel(adminAtOne, cancelled), 200)
    const withdrawn = await ask()
    await expectStatus(await adminCancel(adminAtOne, withdrawn), 200)
    const attended = await ask()
    await scheduled(attended, { instructor: coachB })
    await harness.db.update(schema.ptRequests).set({ status: 'attended' }).where(eq(schema.ptRequests.id, attended))

    for (const [what, requestId] of Object.entries({ cancelled, withdrawn, attended })) {
      const refused = await expectStatus(await instructorCancel(coachA, requestId), 403)
      assert.equal(refused.error, 'not_your_session', what)
      assert.ok(!JSON.stringify(refused).includes('knee'), what)
    }
    const again = await expectStatus(await instructorCancel(coachB, cancelled), 200)
    assert.equal(again.result.status, 'noop')
  })

  test('PT-196 a request’s message is read back by the member who wrote it, never by the partner, nor by one who has since left the session', async () => {
    const vic = await member(one, 'Vic Writer')
    const val = await member(one, 'Val Partner')
    const packageId = await givePt(one, vic, '1on1')
    const requestId = await requestOk(one, vic, { sessionType: '1on1', clientPackageId: packageId, message: 'My knee is sore' })
    const sessionId = await scheduled(requestId)
    const retype = async (body: object) =>
      expectStatus(
        await harness.app.request(`/api/v1/portal/admin/pt-sessions/sessions/${sessionId}`, {
          method: 'PATCH',
          headers: { ...adminAtOne.headers, 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        }),
        200,
      )
    const messageFor = async (who: Member) => (await myRequests(who)).find(r => r.id === requestId)?.message

    await retype({ session_type: '2on1', co_client_id: val.clientId })
    assert.equal(await messageFor(vic), 'My knee is sore')
    assert.equal(await messageFor(val), null, 'the partner')
    await retype({ session_type: '1on1' })
    assert.equal(await messageFor(val), null, 'one who left still lists the session, without the message')
    assert.equal(await messageFor(vic), 'My knee is sore')
  })

  test('PT-125 a staff cancel of a member’s scheduled session is recorded as the instructor’s or the admin’s, naming them', async () => {
    const tia = await member(one, 'Tia Who Cancelled')
    const packageId = await givePt(one, tia, '1on1', { sessions: 4 })
    for (const [by, cancel, source] of [
      [coachA, instructorCancel, 'instructor'],
      [adminAtOne, adminCancel, 'admin'],
    ] as const) {
      const requestId = await requestOk(one, tia, { sessionType: '1on1', clientPackageId: packageId })
      const sessionId = await scheduled(requestId, { instructor: coachA })
      await expectStatus(await cancel(by, requestId), 200)
      const [booking] = await harness.db.select().from(schema.bookings).where(eq(schema.bookings.ptSessionId, sessionId))
      const records = await harness.db.select().from(schema.cancellations).where(eq(schema.cancellations.bookingId, booking!.id))
      assert.deepEqual(
        records.map(r => [r.source, r.cancelledByStaffId]),
        [[source, by.staffId]],
        source,
      )
    }
  })

  // ── A scheduled request with no session (#545) ──────────────────────────

  /**
   * A request `scheduled` with no session behind it, the two ways one is found:
   * `never`, a request marked scheduled that named no session; `cleared`, one
   * whose session is gone and whose session id was cleared (migration 0140, a
   * restore). An id still naming a session that is gone can no longer be
   * stored: migration 0140's foreign key refuses it. The member's debit stays on
   * the package, as it was.
   */
  async function withoutSession(requestId: string, how: 'never' | 'cleared'): Promise<void> {
    if (how === 'cleared') {
      const sessionId = (await requestRow(requestId)).scheduledPtSessionId
      assert.ok(sessionId, 'the request was scheduled before its session went')
      await harness.db.execute(sql`UPDATE client_packages SET activated_by_pt_session_id = NULL WHERE activated_by_pt_session_id = ${sessionId}`)
      await harness.db.execute(sql`UPDATE pt_requests SET scheduled_pt_session_id = NULL WHERE id = ${requestId}`)
      await harness.db.execute(sql`DELETE FROM bookings WHERE pt_session_id = ${sessionId}`)
      await harness.db.execute(sql`DELETE FROM pt_session_clients WHERE pt_session_id = ${sessionId}`)
      await harness.db.execute(sql`DELETE FROM pt_session_supporting_instructors WHERE pt_session_id = ${sessionId}`)
      await harness.db.execute(sql`DELETE FROM pt_sessions WHERE id = ${sessionId}`)
      return
    }
    await harness.db
      .update(schema.ptRequests)
      .set({ status: 'scheduled', resolvedAt: new Date(), scheduledPtSessionId: null })
      .where(eq(schema.ptRequests.id, requestId))
  }

  test('PT-181 an Admin cancels a scheduled request that has no session, whether it named none or its session is gone: it ends cancelled_after_scheduled, the held credit goes back to its package with a movement and an audit row, and nothing else moves', async () => {
    for (const how of ['never', 'cleared'] as const) {
      const who = await member(one, `Sid Sessionless ${how}`)
      const packageId = await givePt(one, who, '1on1')
      const requestId = await requestOk(one, who, { sessionType: '1on1', clientPackageId: packageId })
      if (how !== 'never') await scheduled(requestId)
      await withoutSession(requestId, how)
      assert.equal(await sessionsLeft(packageId), 9, how)
      // Bystanders: another member's scheduled session, and a package of the same member.
      const other = await member(one, `Sid Bystander ${how}`)
      const otherPackage = await givePt(one, other, '1on1')
      const otherRequest = await requestOk(one, other, { sessionType: '1on1', clientPackageId: otherPackage })
      const otherSession = await scheduled(otherRequest)
      const otherMovements = (await movementsOn(otherPackage)).length
      const sessionsBefore = await ptSessionCount()
      const movements = (await movementsOn(packageId)).length
      const auditsOf = async () =>
        (
          await harness.db
            .select()
            .from(schema.auditLog)
            .where(and(eq(schema.auditLog.targetTable, 'pt_requests'), eq(schema.auditLog.targetId, requestId)))
        ).length
      const auditsBefore = await auditsOf()

      const res = await expectStatus(await adminCancel(adminAtOne, requestId), 200)

      assert.equal(res.result.status, 'cancelled_after_scheduled', how)
      assert.equal(res.result.refundedSessions, 1, how)
      assert.equal(res.result.refundOutcome, 'session_returned', how)
      assert.equal(res.pt_request.status, 'cancelled_after_scheduled', how)
      // The portal reads the same outcome as the cancel answered, not "forfeited".
      assert.equal(res.pt_request.refund_outcome, 'session_returned', how)
      const queued = (await adminQueue(adminAtOne, '?status=cancelled_after_scheduled')).find(r => r.id === requestId)
      assert.equal(queued?.refund_outcome, 'session_returned', how)
      const mine = (await myRequests(who)).find(r => r.id === requestId)
      assert.equal(mine?.status, 'cancelled_after_scheduled', how)
      assert.equal(mine?.refund_outcome, 'session_returned', how)
      const row = await requestRow(requestId)
      assert.equal(row.status, 'cancelled_after_scheduled', how)
      assert.equal(row.cancelSource, 'admin', how)
      assert.equal(row.resolvedByStaffId, adminAtOne.staffId, how)
      assert.ok(row.resolvedAt, how)
      assert.equal(await sessionsLeft(packageId), 10, how)
      const after = await movementsOn(packageId)
      assert.equal(after.length, movements + 1, how)
      const returned = after.find(m => m.delta === 1 && m.actor === 'staff')
      assert.ok(returned, `${how}: the credit came back as a staff movement`)
      assert.equal(returned.actedByStaffId, adminAtOne.staffId, how)
      assert.equal(returned.clientId, who.clientId, how)
      assert.equal(returned.balanceAfter, 10, how)
      assert.equal(await auditsOf(), auditsBefore + 1, `${how}: the cancel wrote exactly one audit row`)
      // Nothing else moved.
      assert.equal(await ptSessionCount(), sessionsBefore, how)
      assert.equal((await requestRow(otherRequest)).status, 'scheduled', how)
      assert.equal((await sessionRow(otherSession)).lifecycle, 'active', how)
      assert.equal(await sessionsLeft(otherPackage), 9, how)
      assert.equal((await movementsOn(otherPackage)).length, otherMovements, how)

      // Again: refused as any ended request's cancel is, with nothing returned twice.
      const again = await expectStatus(await adminCancel(adminAtOne, requestId), 200)
      assert.equal(again.result.status, 'noop', how)
      assert.equal(await sessionsLeft(packageId), 10, how)
      assert.equal((await movementsOn(packageId)).length, movements + 1, how)
    }
  })

  test('PT-182 an Admin cancelling a scheduled 2on1 request that has no session gets both sessions back, and one whose package was refunded returns nothing', async () => {
    const who = await member(one, 'Sid Pair')
    const partner = await member(one, 'Sid Pair Partner')
    const pairPackage = await givePt(one, who, '2on1')
    const pairRequest = await requestOk(one, who, {
      sessionType: '2on1',
      clientPackageId: pairPackage,
      partner: { kind: 'existing', coClientId: partner.clientId },
    })
    await withoutSession(pairRequest, 'never')
    assert.equal(await sessionsLeft(pairPackage), 8)

    const res = await expectStatus(await adminCancel(adminAtOne, pairRequest), 200)

    assert.equal(res.result.refundedSessions, 2)
    assert.equal((await requestRow(pairRequest)).status, 'cancelled_after_scheduled')
    assert.equal(await sessionsLeft(pairPackage), 10)
    assert.equal(res.pt_request.refund_outcome, 'session_returned')
    assert.equal((await myRequests(who)).find(r => r.id === pairRequest)?.refund_outcome, 'session_returned')
    assert.equal((await myRequests(partner)).find(r => r.id === pairRequest)?.refund_outcome, 'n_a', 'the partner paid nothing')

    const voided = await member(one, 'Sid Voided')
    const voidedPackage = await givePt(one, voided, '1on1')
    const voidedRequest = await requestOk(one, voided, { sessionType: '1on1', clientPackageId: voidedPackage })
    await withoutSession(voidedRequest, 'never')
    await voidPackage(voided, voidedPackage)
    const movements = (await movementsOn(voidedPackage)).length

    const refused = await expectStatus(await adminCancel(adminAtOne, voidedRequest), 200)

    assert.equal(refused.result.refundOutcome, 'n_a')
    assert.equal(refused.pt_request.refund_outcome, 'n_a')
    assert.equal((await myRequests(voided)).find(r => r.id === voidedRequest)?.refund_outcome, 'n_a')
    assert.equal((await requestRow(voidedRequest)).status, 'cancelled_after_scheduled')
    assert.equal(await sessionsLeft(voidedPackage), 9)
    assert.equal((await movementsOn(voidedPackage)).length, movements)
  })

  test('PT-185 an Admin cancelling a scheduled request whose session id was cleared but whose session is still there cancels that session as any scheduled-session cancel does: the booking is cancelled and the credit comes back once, never with a live session left behind', async () => {
    const who = await member(one, 'Sid Unlinked')
    const packageId = await givePt(one, who, '1on1')
    const requestId = await requestOk(one, who, { sessionType: '1on1', clientPackageId: packageId })
    const sessionId = await scheduled(requestId)
    assert.ok((await pkg(packageId)).expiresAt, 'the session Activated the package')
    await harness.db.execute(sql`UPDATE pt_requests SET scheduled_pt_session_id = NULL WHERE id = ${requestId}`)
    assert.equal(await sessionsLeft(packageId), 9)

    const res = await expectStatus(await adminCancel(adminAtOne, requestId), 200)

    assert.equal(res.result.status, 'cancelled_after_scheduled')
    assert.equal(res.result.refundedSessions, 1)
    assert.equal(res.result.refundOutcome, 'session_returned')
    assert.equal(res.pt_request.refund_outcome, 'session_returned')
    const row = await requestRow(requestId)
    assert.equal(row.status, 'cancelled_after_scheduled')
    assert.equal(row.scheduledPtSessionId, sessionId, 'the request names its session again')
    assert.equal((await sessionRow(sessionId)).lifecycle, 'cancelled')
    assert.equal((await bookingOf(sessionId, who))?.state, 'cancelled')
    assert.equal((await bookingOf(sessionId, who))?.refundOutcome, 'session_returned')
    assert.deepEqual(
      (await cancellationsOf(who)).map(c => [c.source, c.cancelledByStaffId, c.refundFired]),
      [['admin', adminAtOne.staffId, true]],
    )
    assert.equal(await sessionsLeft(packageId), 10, 'returned once')
    assert.equal((await pkg(packageId)).expiresAt, null, 'the package the session Activated is Dormant again, as after a scheduled-session cancel')
    assert.equal((await movementsOn(packageId)).filter(m => m.delta === 1).length, 1)
  })

  test('PT-183 a member (or an Instructor) cancelling a scheduled request that has no session is answered as before, 404 pt_session_not_found: the request stays scheduled and nothing is returned', async () => {
    for (const how of ['never', 'cleared'] as const) {
      const who = await member(one, `Sid Own ${how}`)
      const packageId = await givePt(one, who, '1on1')
      const requestId = await requestOk(one, who, { sessionType: '1on1', clientPackageId: packageId })
      if (how !== 'never') await scheduled(requestId)
      await withoutSession(requestId, how)
      const movements = (await movementsOn(packageId)).length

      for (const [label, cancel] of [
        ['the member', () => memberCancel(who, requestId)],
        ['an Instructor', () => instructorCancel(coachA, requestId)],
      ] as const) {
        const refused = await expectStatus(await cancel(), 404)

        assert.equal(refused.error, 'pt_session_not_found', `${how}, ${label}`)
        assert.equal((await requestRow(requestId)).status, 'scheduled', `${how}, ${label}`)
        assert.equal(await sessionsLeft(packageId), 9, `${how}, ${label}`)
        assert.equal((await movementsOn(packageId)).length, movements, `${how}, ${label}`)
      }
    }
  })

  // ── Cancelling ───────────────────────────────────────────────────────────

  test('PT-37, PT-38, PT-50 a member cancels a pending request: the exact debit returns to its package, once', async () => {
    const tam = await member(one, 'Tam Pending')
    const tia = await member(one, 'Tia Pal')
    const solo = await givePt(one, tam, '1on1')
    const soloRequest = await requestOk(one, tam, { sessionType: '1on1', clientPackageId: solo })
    assert.equal(await sessionsLeft(solo), 9)

    const res = await expectStatus(await memberCancel(tam, soloRequest), 200)
    assert.equal(res.status, 'cancelled_before_scheduled')
    assert.equal((await requestRow(soloRequest)).status, 'cancelled_before_scheduled')
    assert.equal(await sessionsLeft(solo), 10)

    // PT-50: again is a no-op.
    const again = await expectStatus(await memberCancel(tam, soloRequest), 200)
    assert.equal(again.status, 'noop')
    assert.equal(await sessionsLeft(solo), 10)

    // PT-38: a 2on1 returns both.
    const pair = await givePt(one, tia, '2on1')
    const pairRequest = await requestOk(one, tia, {
      sessionType: '2on1',
      clientPackageId: pair,
      partner: { kind: 'existing', coClientId: tam.clientId },
    })
    assert.equal(await sessionsLeft(pair), 8)
    await expectStatus(await memberCancel(tia, pairRequest), 200)
    assert.equal(await sessionsLeft(pair), 10)
  })

  test('PT-39 an admin cancels a pending 2on1: cancelled before scheduling, full debit returned', async () => {
    const uma = await member(one, 'Uma Admin')
    const uri = await member(one, 'Uri Pal')
    const pair = await givePt(one, uma, '2on1')
    const requestId = await requestOk(one, uma, {
      sessionType: '2on1',
      clientPackageId: pair,
      partner: { kind: 'existing', coClientId: uri.clientId },
    })

    const res = await expectStatus(await adminCancel(adminAtOne, requestId), 200)

    assert.equal(res.pt_request.status, 'cancelled_before_scheduled')
    const row = await requestRow(requestId)
    assert.equal(row.status, 'cancelled_before_scheduled')
    assert.equal(row.resolvedByStaffId, adminAtOne.staffId)
    assert.equal(await sessionsLeft(pair), 10)
  })

  test('PT-40 a package the debit emptied is active again once the pending request is cancelled', async () => {
    const val = await member(one, 'Val Empty')
    const packageId = await givePt(one, val, '1on1', { sessions: 1 })
    const requestId = await requestOk(one, val, { sessionType: '1on1', clientPackageId: packageId })
    const emptied = await pkg(packageId)
    assert.equal(emptied.creditsOrSessionsRemaining, 0)
    assert.equal(emptied.active, false)

    await expectStatus(await memberCancel(val, requestId), 200)

    const back = await pkg(packageId)
    assert.equal(back.creditsOrSessionsRemaining, 1)
    assert.equal(back.active, true)
  })

  test('PT-41, PT-42, PT-47 a member cancels a scheduled 2on1 outside the window: both sessions back, everything cancelled, a cancellation recorded', async () => {
    const wes = await member(one, 'Wes Early')
    const wyn = await member(one, 'Wyn Pal')
    const pair = await givePt(one, wes, '2on1')
    const requestId = await requestOk(one, wes, {
      sessionType: '2on1',
      clientPackageId: pair,
      partner: { kind: 'existing', coClientId: wyn.clientId },
    })
    const sessionId = await scheduled(requestId)
    assert.equal(await sessionsLeft(pair), 8)

    const res = await expectStatus(await memberCancel(wes, requestId), 200)

    assert.equal(res.status, 'cancelled_after_scheduled')
    assert.equal(await sessionsLeft(pair), 10)
    assert.equal((await requestRow(requestId)).status, 'cancelled_after_scheduled')
    assert.equal((await sessionRow(sessionId)).lifecycle, 'cancelled')
    const bookings = await bookingsOn(sessionId)
    assert.equal(bookings.length, 2)
    assert.ok(bookings.every(b => b.state === 'cancelled'), "the partner's booking is cancelled too")
    assert.equal(bookings.find(b => b.clientId === wes.clientId)!.refundOutcome, 'session_returned')

    const [cancellation] = await cancellationsOf(wes)
    assert.ok(cancellation)
    assert.equal(cancellation.kind, 'pt')
    assert.equal(cancellation.source, 'client')
    assert.equal(cancellation.wasWithinWindow, true)
    assert.equal(cancellation.wasWithinCap, true)
    assert.equal(cancellation.refundFired, true)
  })

  test('PT-48 a member cannot cancel inside the PT window: refused, still scheduled, nothing returned', async () => {
    const xia = await member(one, 'Xia Late')
    const packageId = await givePt(one, xia, '1on1')
    const requestId = await requestOk(one, xia, { sessionType: '1on1', clientPackageId: packageId })
    const sessionId = await scheduled(requestId, { startsAt: near() })

    const refused = await expectStatus(await memberCancel(xia, requestId), 422)

    assert.equal(refused.error, 'cancellation_window_passed')
    assert.equal((await requestRow(requestId)).status, 'scheduled')
    assert.equal((await sessionRow(sessionId)).lifecycle, 'active')
    assert.equal(await sessionsLeft(packageId), 9)
    assert.equal((await cancellationsOf(xia)).length, 0)
  })

  test('PT-49 a member cannot cancel a session that has started', async () => {
    const yan = await member(one, 'Yan Started')
    const packageId = await givePt(one, yan, '1on1')
    const requestId = await requestOk(one, yan, { sessionType: '1on1', clientPackageId: packageId })
    const sessionId = await scheduled(requestId)
    // Time passes: it began ten minutes ago.
    await harness.db
      .update(schema.ptSessions)
      .set({ startsAt: new Date(Date.now() - 10 * MINUTE), endsAt: new Date(Date.now() + 50 * MINUTE) })
      .where(eq(schema.ptSessions.id, sessionId))

    await expectStatus(await memberCancel(yan, requestId), 422)

    assert.equal((await requestRow(requestId)).status, 'scheduled')
    assert.equal(await sessionsLeft(packageId), 9)
  })

  /** Move a session's hour so it began `minutesAgo` minutes ago. */
  async function startedAgo(sessionId: string, minutesAgo: number) {
    const startsAt = new Date(Date.now() - minutesAgo * MINUTE)
    await harness.db
      .update(schema.ptSessions)
      .set({ startsAt, endsAt: new Date(startsAt.getTime() + HOUR) })
      .where(eq(schema.ptSessions.id, sessionId))
  }

  test("PT-129 staff cannot cancel a member's PT session once it has started, or after it has ended unticked: refused, still scheduled, nothing returned", async () => {
    for (const [by, cancel, source] of [
      [coachA, instructorCancel, 'instructor'],
      [adminAtOne, adminCancel, 'admin'],
    ] as const) {
      // Ten minutes in, and an hour after it ended, nobody checked in.
      for (const minutesAgo of [10, 120]) {
        const who = await member(one, `Ida Over ${source} ${minutesAgo}`)
        const packageId = await givePt(one, who, '1on1', { sessions: 2 })
        const requestId = await requestOk(one, who, { sessionType: '1on1', clientPackageId: packageId })
        const sessionId = await scheduled(requestId, { instructor: coachA })
        await startedAgo(sessionId, minutesAgo)
        const movements = (await movementsOn(packageId)).length

        const refused = await expectStatus(await cancel(by, requestId), 422)

        const label = `${source}, ${minutesAgo} minutes after it started`
        assert.equal(refused.error, 'session_already_started', label)
        assert.equal((await requestRow(requestId)).status, 'scheduled', label)
        assert.equal((await sessionRow(sessionId)).lifecycle, 'active', label)
        assert.ok((await bookingsOn(sessionId)).every(b => b.state === 'confirmed'), label)
        assert.equal(await sessionsLeft(packageId), 1, label)
        assert.equal((await movementsOn(packageId)).length, movements, label)
        assert.equal((await cancellationsOf(who)).length, 0, label)
      }
    }
  })

  test('PT-45, PT-47 an admin cancels inside the window: the full amount returns, recorded as an admin cancellation', async () => {
    const zed = await member(one, 'Zed Admin Late')
    const zoe = await member(one, 'Zoe Pal')
    const pair = await givePt(one, zed, '2on1')
    const requestId = await requestOk(one, zed, {
      sessionType: '2on1',
      clientPackageId: pair,
      partner: { kind: 'existing', coClientId: zoe.clientId },
    })
    const sessionId = await scheduled(requestId, { startsAt: near() })

    const res = await expectStatus(await adminCancel(adminAtOne, requestId), 200)

    assert.equal(res.pt_request.status, 'cancelled_after_scheduled')
    assert.equal(await sessionsLeft(pair), 10)
    const session = await sessionRow(sessionId)
    assert.equal(session.lifecycle, 'cancelled')
    assert.equal(session.cancelledByStaffId, adminAtOne.staffId)
    const [cancellation] = await cancellationsOf(zed)
    assert.ok(cancellation)
    assert.equal(cancellation.source, 'admin')
    assert.equal(cancellation.refundFired, true)
  })

  test('PT-41, PT-43, PT-45, PT-46 the cap: admin cancels do not count, and past the cap a member cancel is forfeited', async () => {
    const abe = await member(one, 'Abe Capped')
    const packageId = await givePt(one, abe, '1on1')
    const [policy] = await harness.db.select().from(schema.globalPolicy).where(eq(schema.globalPolicy.tenantId, one.id))
    assert.ok(policy)

    // An admin cancel first (PT-46): it must not use up any of the allowance.
    const byAdmin = await requestOk(one, abe, { sessionType: '1on1', clientPackageId: packageId })
    await scheduled(byAdmin)
    await expectStatus(await adminCancel(adminAtOne, byAdmin), 200)

    // Then the member's whole allowance, each returned (PT-41).
    for (let i = 0; i < policy.cancelCapCount; i++) {
      const requestId = await requestOk(one, abe, { sessionType: '1on1', clientPackageId: packageId })
      await scheduled(requestId)
      const res = await expectStatus(await memberCancel(abe, requestId), 200)
      assert.equal(res.refundOutcome, 'session_returned', `cancel ${i + 1} of ${policy.cancelCapCount} is within the cap`)
    }
    assert.equal(await sessionsLeft(packageId), 10)

    // PT-43: one more is cancelled, but forfeited.
    const overCap = await requestOk(one, abe, { sessionType: '1on1', clientPackageId: packageId })
    const sessionId = await scheduled(overCap)
    const res = await expectStatus(await memberCancel(abe, overCap), 200)

    assert.equal(res.status, 'cancelled_after_scheduled')
    assert.equal(res.refundOutcome, 'forfeited')
    assert.equal(await sessionsLeft(packageId), 9)
    assert.equal((await sessionRow(sessionId)).lifecycle, 'cancelled')
    const [booking] = await bookingsOn(sessionId)
    assert.equal(booking!.state, 'cancelled')
    assert.equal(booking!.refundOutcome, 'forfeited')
    const last = (await cancellationsOf(abe)).find(c => c.bookingId === booking!.id)
    assert.ok(last)
    assert.equal(last.wasWithinCap, false)
    assert.equal(last.refundFired, false)

    // PT-45: over the cap, an admin cancel still returns the session.
    const byAdminOverCap = await requestOk(one, abe, { sessionType: '1on1', clientPackageId: packageId })
    await scheduled(byAdminOverCap)
    assert.equal(await sessionsLeft(packageId), 8)
    await expectStatus(await adminCancel(adminAtOne, byAdminOverCap), 200)
    assert.equal(await sessionsLeft(packageId), 9)
  })

  test("PT-44 class cancellations share the cap: once they reach it, a PT cancel is forfeited", async () => {
    const bo = await member(one, 'Bo Shared Cap')
    await giveClassCredits(one, bo)
    const packageId = await givePt(one, bo, '1on1')
    const [policy] = await harness.db.select().from(schema.globalPolicy).where(eq(schema.globalPolicy.tenantId, one.id))
    assert.ok(policy)
    // The classes go in the Location's own room rather than the suite's, so the
    // private sessions later tests schedule there days out never land on one.
    const [classRoom] = await harness.db
      .select({ id: schema.rooms.id })
      .from(schema.rooms)
      .where(and(eq(schema.rooms.locationId, one.places[0]!.locationId), sql`${schema.rooms.name} <> ${ROOM_NAME}`))
      .limit(1)
    assert.ok(classRoom, 'expected a seeded room beside the suite’s')

    for (let i = 0; i < policy.cancelCapCount; i++) {
      const startsAt = new Date(Date.now() + (20 + i) * DAY)
      const [klass] = await harness.db
        .insert(schema.classes)
        .values({
          tenantId: one.id,
          classTypeId: one.classTypeId,
          mainInstructorId: coachB.staffId,
          locationId: one.places[0]!.locationId,
          roomId: classRoom.id,
          startsAt,
          endsAt: new Date(startsAt.getTime() + HOUR),
          capacityOnline: 10,
          creditCost: 1,
          createdByStaffId: coachB.staffId,
        })
        .returning({ id: schema.classes.id })
      const booked = await expectStatus(
        await harness.app.request('/api/v1/me/bookings/class', {
          method: 'POST',
          headers: { ...bo.headers, 'Content-Type': 'application/json' },
          body: JSON.stringify({ class_id: klass!.id }),
        }),
        201,
      )
      await expectStatus(
        await harness.app.request(`/api/v1/me/bookings/${booked.booking_id}`, { method: 'DELETE', headers: bo.headers }),
        200,
      )
    }

    const requestId = await requestOk(one, bo, { sessionType: '1on1', clientPackageId: packageId })
    await scheduled(requestId)
    const res = await expectStatus(await memberCancel(bo, requestId), 200)

    assert.equal(res.refundOutcome, 'forfeited')
    assert.equal(await sessionsLeft(packageId), 9)
  })

  test('PT-124 scheduling a private session over a class the member is booked into is refused until staff say anyway', async () => {
    const di = await member(one, 'Di Double Booked')
    await giveClassCredits(one, di)
    const packageId = await givePt(one, di, '1on1')

    // A class 40 days out, clear of every other slot this file schedules, in
    // the Location's own room rather than the suite's — so the only thing taken
    // at that hour is the member.
    const classStarts = new Date(Date.now() + 40 * DAY)
    const [classRoom] = await harness.db
      .select({ id: schema.rooms.id })
      .from(schema.rooms)
      .where(and(eq(schema.rooms.locationId, one.places[0]!.locationId), sql`${schema.rooms.name} <> ${ROOM_NAME}`))
      .limit(1)
    assert.ok(classRoom, 'expected a seeded room beside the suite’s')
    const [klass] = await harness.db
      .insert(schema.classes)
      .values({
        tenantId: one.id,
        classTypeId: one.classTypeId,
        mainInstructorId: coachB.staffId,
        locationId: one.places[0]!.locationId,
        roomId: classRoom!.id,
        startsAt: classStarts,
        endsAt: new Date(classStarts.getTime() + HOUR),
        capacityOnline: 10,
        creditCost: 1,
        createdByStaffId: coachB.staffId,
      })
      .returning({ id: schema.classes.id })
    const booking = await expectStatus(
      await harness.app.request('/api/v1/me/bookings/class', {
        method: 'POST',
        headers: { ...di.headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ class_id: klass!.id }),
      }),
      201,
    )

    // Half an hour into the class: the room and the coach are free, the member is not.
    const requestId = await requestOk(one, di, { sessionType: '1on1', clientPackageId: packageId })
    const at = { startsAt: new Date(classStarts.getTime() + 30 * MINUTE) }
    const refused = await expectStatus(await adminSchedule(one, adminAtOne, requestId, at), 409)
    assert.equal(refused.error, 'time_clash')
    assert.equal(refused.client_id, di.clientId)
    assert.equal(refused.clash.booking_id, booking.booking_id)
    assert.equal(refused.clash.kind, 'class')
    assert.equal(refused.clash.starts_at, classStarts.toISOString())
    const [still] = await harness.db.select().from(schema.ptRequests).where(eq(schema.ptRequests.id, requestId))
    assert.equal(still!.status, 'pending', 'nothing was scheduled')

    // Told, the admin schedules it anyway; the override is on the audit record.
    const anyway = await expectStatus(
      await harness.app.request(`/api/v1/portal/admin/pt-sessions/${requestId}/schedule`, {
        method: 'POST',
        headers: { ...adminAtOne.headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...scheduleBody(one, at), instructor_id: coachA.staffId, allow_clash: true }),
      }),
      201,
    )
    assert.equal(anyway.pt_request.status, 'scheduled')
    const audits = await harness.db
      .select({ payload: schema.auditLog.payload })
      .from(schema.auditLog)
      .where(and(eq(schema.auditLog.targetTable, 'pt_requests'), eq(schema.auditLog.targetId, requestId)))
    assert.ok(audits.some(a => (a.payload as { detail?: { allow_clash?: boolean } }).detail?.allow_clash === true))
  })

  test('PT-51 a member cannot cancel another member’s request', async () => {
    const cal = await member(one, 'Cal Owner')
    const cat = await member(one, 'Cat Other')
    const packageId = await givePt(one, cal, '1on1')
    const requestId = await requestOk(one, cal, { sessionType: '1on1', clientPackageId: packageId })

    await expectStatus(await memberCancel(cat, requestId), 403)

    assert.equal((await requestRow(requestId)).status, 'pending')
    assert.equal(await sessionsLeft(packageId), 9)
  })

  test('TEN-53 a member cancelling a scheduled request that names no session (its id cleared by migration 0140 or by an archive restore) is a 404 pt_session_not_found, not a 500, and the request is left as it was', async () => {
    const dot = await member(one, 'Dot Orphan')
    const packageId = await givePt(one, dot, '1on1')
    const requestId = await requestOk(one, dot, { sessionType: '1on1', clientPackageId: packageId })
    await scheduled(requestId)
    await harness.db.execute(sql`UPDATE pt_requests SET scheduled_pt_session_id = NULL WHERE id = ${requestId}`)

    const refused = await expectStatus(await memberCancel(dot, requestId), 404)

    assert.equal(refused.error, 'pt_session_not_found')
    assert.equal((await requestRow(requestId)).status, 'scheduled')
    assert.equal(await sessionsLeft(packageId), 9)
  })

  test('PT-66 a PT booking cancelled on its own, then the request cancelled: the session is returned at most once', async () => {
    const dan = await member(one, 'Dan Double')
    const packageId = await givePt(one, dan, '1on1')
    const requestId = await requestOk(one, dan, { sessionType: '1on1', clientPackageId: packageId })
    const sessionId = await scheduled(requestId)
    const [booking] = await bookingsOn(sessionId)
    assert.equal(await sessionsLeft(packageId), 9)

    await expectStatus(
      await harness.app.request(`/api/v1/me/bookings/${booking!.id}`, { method: 'DELETE', headers: dan.headers }),
      200,
    )
    await expectStatus(await memberCancel(dan, requestId), 200)

    assert.equal(await sessionsLeft(packageId), 10, 'one session was debited, so at most one comes back')
    assert.equal((await requestRow(requestId)).status, 'cancelled_after_scheduled')
    assert.equal((await sessionRow(sessionId)).lifecycle, 'cancelled')

    // The same through the admin's two cancels.
    const again = await requestOk(one, dan, { sessionType: '1on1', clientPackageId: packageId })
    const againSession = await scheduled(again)
    const [againBooking] = await bookingsOn(againSession)
    assert.equal(await sessionsLeft(packageId), 9)
    await expectStatus(
      await harness.app.request(`/api/v1/portal/admin/bookings/${againBooking!.id}/cancel`, {
        method: 'POST',
        headers: { ...adminAtOne.headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ credit: 'return' }),
      }),
      200,
    )
    await expectStatus(await adminCancel(adminAtOne, again), 200)

    assert.equal(await sessionsLeft(packageId), 10)
    assert.equal((await requestRow(again)).status, 'cancelled_after_scheduled')
    assert.equal((await sessionRow(againSession)).lifecycle, 'cancelled')
  })

  // ── Activation (be/docs/adr/0011) ────────────────────────────────────────
  //
  // A PT package Activates when its first session is put on the calendar, and
  // goes back to Dormant when that session is cancelled in time.

  /** The zero-delta ledger rows that record a package returning to Dormant. */
  const reversalsOf = (clientPackageId: string) =>
    harness.db
      .select()
      .from(schema.manualAdjustments)
      .where(
        and(
          eq(schema.manualAdjustments.clientPackageId, clientPackageId),
          eq(schema.manualAdjustments.reason, 'pt_activation_reversed'),
        ),
      )

  const withinMinutes = (actual: Date | null, expected: number) =>
    actual !== null && Math.abs(actual.getTime() - expected) < 5 * MINUTE

  /** Back to Dormant: no clock, no Activating session, balance and liveness as given. */
  async function assertDormantAgain(clientPackageId: string, sessions: number, by: Staff | null) {
    const row = await pkg(clientPackageId)
    assert.equal(row.expiresAt, null, 'the package is Dormant again')
    assert.equal(row.activatedByPtSessionId, null)
    assert.equal(row.creditsOrSessionsRemaining, sessions, 'whatever the cancel returned stays')
    assert.equal(row.active, true)
    const [reversal, ...more] = await reversalsOf(clientPackageId)
    assert.ok(reversal, 'a ledger row records the return to Dormant')
    assert.equal(more.length, 0)
    assert.equal(reversal.delta, 0)
    assert.equal(reversal.actedByStaffId, by?.staffId ?? null)
  }

  test('PT-70 scheduling a request against a Dormant package Activates it from the scheduling moment, by the admin or the instructor route, and records the session', async () => {
    const fay = await member(one, 'Fay First Session')
    const fox = await member(one, 'Fox Coach Scheduled')
    const byAdmin = await givePt(one, fay, '1on1')
    const byCoach = await givePt(one, fox, '1on1')
    const adminRequest = await requestOk(one, fay, { sessionType: '1on1', clientPackageId: byAdmin })
    const coachRequest = await requestOk(one, fox, { sessionType: '1on1', clientPackageId: byCoach })

    const beforeAdmin = Date.now()
    const adminSession = await scheduled(adminRequest)
    const activated = await pkg(byAdmin)
    const validity = activated.validityDays! * DAY
    assert.ok(withinMinutes(activated.expiresAt, beforeAdmin + validity), 'the end date counts from the scheduling moment')
    const startsAt = (await sessionRow(adminSession)).startsAt.getTime()
    assert.ok(!withinMinutes(activated.expiresAt, startsAt + validity), 'not from the session date')
    assert.equal(activated.activatedByPtSessionId, adminSession)
    assert.equal(activated.creditsOrSessionsRemaining, 9, 'Activation debits nothing more')

    const beforeCoach = Date.now()
    const res = await expectStatus(await instructorSchedule(one, coachA, coachRequest), 201)
    const coached = await pkg(byCoach)
    assert.ok(withinMinutes(coached.expiresAt, beforeCoach + coached.validityDays! * DAY))
    assert.equal(coached.activatedByPtSessionId, res.pt_request.session.id)
  })

  test('PT-71 a request scheduled against an already-running package leaves its expiry and its Activating session alone', async () => {
    const gus = await member(one, 'Gus Running')
    const packageId = await givePt(one, gus, '1on1')
    const firstRequest = await requestOk(one, gus, { sessionType: '1on1', clientPackageId: packageId })
    const secondRequest = await requestOk(one, gus, { sessionType: '1on1', clientPackageId: packageId })
    const firstSession = await scheduled(firstRequest)
    const running = await pkg(packageId)

    await scheduled(secondRequest)

    const after = await pkg(packageId)
    assert.equal(after.expiresAt?.getTime(), running.expiresAt!.getTime())
    assert.equal(after.activatedByPtSessionId, firstSession)
    assert.equal(after.creditsOrSessionsRemaining, 8)
  })

  test('PT-72 a pending request cancelled by the member or an admin, or expired, returns the session and leaves the package Dormant', async () => {
    const hua = await member(one, 'Hua Pending Cancel')
    const packageId = await givePt(one, hua, '1on1')

    const byMember = await requestOk(one, hua, { sessionType: '1on1', clientPackageId: packageId })
    await expectStatus(await memberCancel(hua, byMember), 200)
    const byAdmin = await requestOk(one, hua, { sessionType: '1on1', clientPackageId: packageId })
    await expectStatus(await adminCancel(adminAtOne, byAdmin), 200)
    const lapsing = await requestOk(one, hua, { sessionType: '1on1', clientPackageId: packageId })
    await harness.db
      .update(schema.ptRequests)
      .set({ expiresAt: new Date(Date.now() - MINUTE) })
      .where(eq(schema.ptRequests.id, lapsing))
    // The expiry job, run for this studio as the scheduler would.
    const { withTenant } = await import('../db')
    const { expireStaleSessions } = await import('../services/pt-sessions/cancel')
    await withTenant(one.id, () => expireStaleSessions())

    assert.equal((await requestRow(lapsing)).status, 'cancelled_before_scheduled')
    const row = await pkg(packageId)
    assert.equal(row.creditsOrSessionsRemaining, 10)
    assert.equal(row.expiresAt, null, 'still Dormant: nothing was ever put on the calendar')
    assert.equal(row.activatedByPtSessionId, null)
    assert.equal((await reversalsOf(packageId)).length, 0, 'nothing to reverse, so nothing recorded')
  })

  test('PT-73 the session that Activated the package, cancelled outside the window by the member, an admin or its instructor, returns the package to Dormant and the ledger records it', async () => {
    const cancels: Array<{ name: string; by: Staff | null; cancel: (requestId: string, who: Member) => Response | Promise<Response> }> = [
      { name: 'Ida Member Early', by: null, cancel: (id, who) => memberCancel(who, id) },
      { name: 'Ike Admin Early', by: adminAtOne, cancel: id => adminCancel(adminAtOne, id) },
      { name: 'Ina Coach Early', by: coachA, cancel: id => instructorCancel(coachA, id) },
    ]
    for (const { name, by, cancel } of cancels) {
      const who = await member(one, name)
      const packageId = await givePt(one, who, '1on1')
      const requestId = await requestOk(one, who, { sessionType: '1on1', clientPackageId: packageId })
      await scheduled(requestId)
      assert.ok((await pkg(packageId)).expiresAt)

      await expectStatus(await cancel(requestId, who), 200)

      await assertDormantAgain(packageId, 10, by)
    }

    // The single-booking cancel reaches the same rule: the member's own seat,
    // then an admin's with the session kept rather than returned.
    const jin = await member(one, 'Jin Booking Early')
    const jinPackage = await givePt(one, jin, '1on1')
    const jinSession = await scheduled(await requestOk(one, jin, { sessionType: '1on1', clientPackageId: jinPackage }))
    const [jinBooking] = await bookingsOn(jinSession)
    await expectStatus(
      await harness.app.request(`/api/v1/me/bookings/${jinBooking!.id}`, { method: 'DELETE', headers: jin.headers }),
      200,
    )
    await assertDormantAgain(jinPackage, 10, null)

    const joy = await member(one, 'Joy Kept Early')
    const joyPackage = await givePt(one, joy, '1on1', { sessions: 1 })
    const joySession = await scheduled(await requestOk(one, joy, { sessionType: '1on1', clientPackageId: joyPackage }))
    const [joyBooking] = await bookingsOn(joySession)
    await expectStatus(
      await harness.app.request(`/api/v1/portal/admin/bookings/${joyBooking!.id}/cancel`, {
        method: 'POST',
        headers: { ...adminAtOne.headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ credit: 'keep' }),
      }),
      200,
    )
    const kept = await pkg(joyPackage)
    assert.equal(kept.expiresAt, null, 'in time, so Dormant again, even with the session kept')
    assert.equal(kept.creditsOrSessionsRemaining, 0)
    assert.equal((await reversalsOf(joyPackage)).length, 1)

    // Dormant again means the next session scheduled Activates it afresh.
    const before = Date.now()
    const nextSession = await scheduled(await requestOk(one, jin, { sessionType: '1on1', clientPackageId: jinPackage }))
    const restarted = await pkg(jinPackage)
    assert.ok(withinMinutes(restarted.expiresAt, before + restarted.validityDays! * DAY))
    assert.equal(restarted.activatedByPtSessionId, nextSession)
  })

  test('PT-74 cancelling the Activating session inside the window: an admin or its instructor leaves the package Activated, and a member is refused', async () => {
    const kim = await member(one, 'Kim Late')
    const packageId = await givePt(one, kim, '1on1')
    const refusedRequest = await requestOk(one, kim, { sessionType: '1on1', clientPackageId: packageId })
    await scheduled(refusedRequest, { startsAt: near() })
    const running = await pkg(packageId)
    assert.ok(running.expiresAt)

    await expectStatus(await memberCancel(kim, refusedRequest), 422)
    assert.equal((await pkg(packageId)).expiresAt?.getTime(), running.expiresAt.getTime())

    await expectStatus(await adminCancel(adminAtOne, refusedRequest), 200)
    const afterAdmin = await pkg(packageId)
    assert.equal(afterAdmin.expiresAt?.getTime(), running.expiresAt.getTime(), 'a late cancel keeps the package Activated')
    assert.equal(afterAdmin.creditsOrSessionsRemaining, 10, 'staff still return the session')
    assert.equal((await reversalsOf(packageId)).length, 0)
    const [cancellation] = await cancellationsOf(kim)
    assert.equal(cancellation!.wasWithinWindow, false, 'recorded as the late cancel it was')

    // The same by its instructor, on a package that session Activated.
    const kit = await member(one, 'Kit Coach Late')
    const coachPackage = await givePt(one, kit, '1on1')
    const coachRequest = await requestOk(one, kit, { sessionType: '1on1', clientPackageId: coachPackage })
    await scheduled(coachRequest, { startsAt: near() })
    const coachRunning = (await pkg(coachPackage)).expiresAt!
    await expectStatus(await instructorCancel(coachA, coachRequest), 200)
    assert.equal((await pkg(coachPackage)).expiresAt?.getTime(), coachRunning.getTime())
    assert.equal((await reversalsOf(coachPackage)).length, 0)
  })

  test('PT-75 cancelling a session that did not Activate the package leaves its expiry alone, as does any cancel once staff have set the date by hand', async () => {
    const lou = await member(one, 'Lou Later Session')
    const packageId = await givePt(one, lou, '1on1')
    const firstRequest = await requestOk(one, lou, { sessionType: '1on1', clientPackageId: packageId })
    const laterRequest = await requestOk(one, lou, { sessionType: '1on1', clientPackageId: packageId })
    const firstSession = await scheduled(firstRequest)
    await scheduled(laterRequest)
    const running = await pkg(packageId)

    await expectStatus(await adminCancel(adminAtOne, laterRequest), 200)

    const after = await pkg(packageId)
    assert.equal(after.expiresAt?.getTime(), running.expiresAt!.getTime())
    assert.equal(after.activatedByPtSessionId, firstSession)
    assert.equal(after.creditsOrSessionsRemaining, 9)
    assert.equal((await reversalsOf(packageId)).length, 0)

    // Staff give the package a date of their own: it is no longer the first
    // session's to take away.
    const handSet = new Date(Date.now() + 30 * DAY)
    await expectStatus(
      await harness.app.request(`/api/v1/portal/admin/clients/${lou.clientId}/packages/${packageId}/expiry`, {
        method: 'POST',
        headers: { ...adminAtOne.headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ expires_at: handSet.toISOString(), reason: 'Agreed at the desk' }),
      }),
      200,
    )
    await expectStatus(await adminCancel(adminAtOne, firstRequest), 200)
    const kept = await pkg(packageId)
    assert.equal(kept.expiresAt?.getTime(), handSet.getTime())
    assert.equal((await reversalsOf(packageId)).length, 0)
  })

  // ── Type change ──────────────────────────────────────────────────────────

  test('PT-57, PT-58, PT-59, PT-60 an admin switches a session between 1on1 and 2on1: the difference is debited or returned, and the partner joins or leaves', async () => {
    const eve = await member(one, 'Eve Upgrade')
    const ed = await member(one, 'Ed Partner')
    const packageId = await givePt(one, eve, '1on1')
    const requestId = await requestOk(one, eve, { sessionType: '1on1', clientPackageId: packageId })
    const sessionId = await scheduled(requestId)
    const patch = (body: object) =>
      harness.app.request(`/api/v1/portal/admin/pt-sessions/sessions/${sessionId}`, {
        method: 'PATCH',
        headers: { ...adminAtOne.headers, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
    assert.equal(await sessionsLeft(packageId), 9)

    const up = await expectStatus(await patch({ session_type: '2on1', co_client_id: ed.clientId }), 200)
    assert.equal(up.session_type, '2on1')
    assert.equal(await sessionsLeft(packageId), 8)
    const partnerBooking = (await bookingsOn(sessionId)).find(b => b.clientId === ed.clientId)
    assert.equal(partnerBooking?.state, 'confirmed')

    const down = await expectStatus(await patch({ session_type: '1on1' }), 200)
    assert.equal(down.session_type, '1on1')
    assert.equal(await sessionsLeft(packageId), 9)
    const attendees = await harness.db
      .select({ clientId: schema.ptSessionClients.clientId })
      .from(schema.ptSessionClients)
      .where(eq(schema.ptSessionClients.ptSessionId, sessionId))
    assert.deepEqual(attendees.map(a => a.clientId), [eve.clientId])
    const partnerAfter = (await bookingsOn(sessionId)).filter(b => b.clientId === ed.clientId)
    assert.ok(partnerAfter.every(b => b.state === 'cancelled'), 'the partner no longer shows as attending')
  })

  test('PT-61 an upgrade the package cannot cover is refused and changes nothing', async () => {
    const fox = await member(one, 'Fox Short')
    const fay = await member(one, 'Fay Partner')
    const packageId = await givePt(one, fox, '1on1', { sessions: 1 })
    const requestId = await requestOk(one, fox, { sessionType: '1on1', clientPackageId: packageId })
    const sessionId = await scheduled(requestId)
    assert.equal(await sessionsLeft(packageId), 0)

    const res = await harness.app.request(`/api/v1/portal/admin/pt-sessions/sessions/${sessionId}`, {
      method: 'PATCH',
      headers: { ...adminAtOne.headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ session_type: '2on1', co_client_id: fay.clientId }),
    })
    const body = await expectStatus(res, 409)
    assert.equal(body.error, 'insufficient_credits')

    assert.equal(await sessionsLeft(packageId), 0)
    assert.equal((await sessionRow(sessionId)).sessionType, '1on1')
    assert.equal((await requestRow(requestId)).sessionType, '1on1')
    assert.deepEqual((await bookingsOn(sessionId)).map(b => b.clientId), [fox.clientId])
  })

  // ── Manual sessions ───────────────────────────────────────────────

  type ManualMember = { client_id: string; client_package_id?: string }
  type ManualOpts = ScheduleOpts & { sessionType?: SessionType; override?: boolean; instructor_id?: string }

  function manualBody(at: Studio, members: ManualMember[], opts: ManualOpts) {
    return {
      ...scheduleBody(at, opts),
      session_type: opts.sessionType ?? '1on1',
      instructor_pay_sgd: 60,
      members,
      ...(opts.override !== undefined ? { override: opts.override } : {}),
    }
  }

  const adminManual = (by: Staff, members: ManualMember[], opts: ManualOpts = {}) =>
    harness.app.request('/api/v1/portal/admin/pt-sessions/manual', {
      method: 'POST',
      headers: { ...by.headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...manualBody(one, members, opts), instructor_id: (opts.instructor ?? coachA).staffId }),
    })

  const instructorManual = (by: Staff, members: ManualMember[], opts: ManualOpts = {}) =>
    harness.app.request('/api/v1/portal/instructor/pt-requests/manual', {
      method: 'POST',
      headers: { ...by.headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...manualBody(one, members, opts),
        ...(opts.instructor_id ? { instructor_id: opts.instructor_id } : {}),
      }),
    })

  /** The session a manual create made, through the request it wrote. */
  async function manualSession(res: Response): Promise<{ requestId: string; sessionId: string }> {
    const body = await expectStatus(res, 201)
    assert.equal(body.pt_request.origin, 'portal')
    return { requestId: body.pt_request.id, sessionId: body.pt_request.session.id }
  }

  const ptSessionCount = async () =>
    (await harness.db.select({ n: sql<number>`count(*)::int` }).from(schema.ptSessions))[0]!.n

  test('PT-76, PT-30 an admin creates a 1on1 with no member request: the portal writes a scheduled request with no expiry, and the member pays one session on their own booking', async () => {
    const mia = await member(one, 'Mia Manual')
    const packageId = await givePt(one, mia, '1on1')

    const { requestId, sessionId } = await manualSession(
      await adminManual(adminAtOne, [{ client_id: mia.clientId }], { instructor: coachB }),
    )

    const req = await requestRow(requestId)
    assert.equal(req.origin, 'portal')
    assert.equal(req.status, 'scheduled')
    assert.equal(req.clientId, mia.clientId)
    assert.equal(req.coClientId, null)
    assert.equal(req.expiresAt, null, 'never pending, so never lapses')
    assert.equal(req.createdByStaffId, adminAtOne.staffId)
    assert.equal(req.scheduledPtSessionId, sessionId)
    assert.equal(req.debitedClientPackageId, null, 'the request debits nothing; the seat does')
    const slots = await harness.db.select().from(schema.ptRequestSlots).where(eq(schema.ptRequestSlots.ptRequestId, requestId))
    assert.equal(slots.length, 0)

    const session = await sessionRow(sessionId)
    assert.equal(session.ptRequestId, requestId, 'PT-30: still no session without a request behind it')
    assert.equal(session.instructorId, coachB.staffId)
    assert.equal(session.sessionType, '1on1')
    assert.equal(session.capacityOnline, 1)
    assert.equal(session.scheduledByStaffId, adminAtOne.staffId)

    const [booking, ...rest] = await bookingsOn(sessionId)
    assert.equal(rest.length, 0)
    assert.equal(booking!.clientId, mia.clientId)
    assert.equal(booking!.state, 'confirmed')
    assert.equal(booking!.clientPackageId, packageId)
    assert.equal(booking!.creditsOrSessionsUsed, 1)
    assert.ok(booking!.qrToken && booking!.code)
    assert.equal(await sessionsLeft(packageId), 9)

    // It shows in the member's account like any scheduled private session.
    const [mine] = await myRequests(mia)
    assert.equal(mine.id, requestId)
    assert.equal(mine.status, 'scheduled')
    assert.equal(mine.expires_at, null)
  })

  test('PT-77 a 2on1 created manually seats two members, each paying one session from their own package', async () => {
    const nia = await member(one, 'Nia Pair One')
    const noa = await member(one, 'Noa Pair Two')
    const niaPackage = await givePt(one, nia, '2on1')
    const noaPackage = await givePt(one, noa, '2on1')

    const { requestId, sessionId } = await manualSession(
      await adminManual(adminAtOne, [{ client_id: nia.clientId }, { client_id: noa.clientId }], { sessionType: '2on1' }),
    )

    const req = await requestRow(requestId)
    assert.equal(req.clientId, nia.clientId)
    assert.equal(req.coClientId, noa.clientId)
    assert.equal((await sessionRow(sessionId)).capacityOnline, 2)
    const seats = await bookingsOn(sessionId)
    assert.deepEqual(
      seats.map(b => [b.clientId, b.clientPackageId, b.creditsOrSessionsUsed]).sort(),
      [
        [nia.clientId, niaPackage, 1],
        [noa.clientId, noaPackage, 1],
      ].sort(),
    )
    assert.equal(await sessionsLeft(niaPackage), 9)
    assert.equal(await sessionsLeft(noaPackage), 9)
    const attendees = await harness.db
      .select()
      .from(schema.ptSessionClients)
      .where(eq(schema.ptSessionClients.ptSessionId, sessionId))
    assert.equal(attendees.length, 2)
  })

  test('PT-78 an instructor creates a manual session as themselves, whatever instructor the body names', async () => {
    const ola = await member(one, 'Ola Coach Own')
    await givePt(one, ola, '1on1')

    const { requestId, sessionId } = await manualSession(
      await instructorManual(coachA, [{ client_id: ola.clientId }], { instructor_id: coachB.staffId }),
    )

    assert.equal((await sessionRow(sessionId)).instructorId, coachA.staffId)
    assert.equal((await requestRow(requestId)).createdByStaffId, coachA.staffId)
  })

  test('PT-180 only an admin sets a manual session\'s pay: an instructor\'s body naming a pay is ignored, and their session is left unpriced as their classes are', async () => {
    const abe = await member(one, 'Abe Pay Admin')
    const ben = await member(one, 'Ben Pay Coach')
    await givePt(one, abe, '1on1')
    await givePt(one, ben, '1on1')

    const byAdmin = await manualSession(await adminManual(adminAtOne, [{ client_id: abe.clientId }]))
    assert.equal((await sessionRow(byAdmin.sessionId)).instructorPaySgd, '60.00', 'an admin prices it')

    const byCoach = await manualSession(await instructorManual(coachA, [{ client_id: ben.clientId }]))
    assert.equal((await sessionRow(byCoach.sessionId)).instructorPaySgd, null, 'an instructor leaves it unpriced')
  })

  test('PT-79 a manual session with nobody, the same member twice, or more members than the type seats is refused, and nothing is made', async () => {
    const pia = await member(one, 'Pia Roster')
    const pax = await member(one, 'Pax Roster')
    const piaPackage = await givePt(one, pia, '2on1')
    const paxPackage = await givePt(one, pax, '2on1')
    const before = await ptSessionCount()

    await expectStatus(await adminManual(adminAtOne, []), 400)
    const twice = await expectStatus(
      await adminManual(adminAtOne, [{ client_id: pia.clientId }, { client_id: pia.clientId }], { sessionType: '2on1' }),
      409,
    )
    assert.equal(twice.error, 'already_booked')
    const full = await expectStatus(
      await adminManual(adminAtOne, [{ client_id: pia.clientId }, { client_id: pax.clientId }], {
        sessionType: '1on1',
        override: true,
      }),
      409,
    )
    assert.equal(full.error, 'session_full')

    assert.equal(await ptSessionCount(), before)
    assert.equal((await requestsOf(pia)).length, 0)
    assert.equal(await sessionsLeft(piaPackage), 10)
    assert.equal(await sessionsLeft(paxPackage), 10)
  })

  test('PT-80 an attendee with no PT package, only a class package, an expired or empty one, a blocked or deleted account, or at another studio is refused, and nothing is made or debited', async () => {
    const none = await member(one, 'Quin None')
    const classOnly = await member(one, 'Quin Class')
    await giveClassCredits(one, classOnly)
    const expired = await member(one, 'Quin Expired')
    const expiredPackage = await givePt(one, expired, '1on1')
    await harness.db
      .update(schema.clientPackages)
      .set({ expiresAt: new Date(Date.now() - DAY), active: false })
      .where(eq(schema.clientPackages.id, expiredPackage))
    const empty = await member(one, 'Quin Empty')
    await givePt(one, empty, '1on1', { sessions: 0 })
    const blocked = await member(one, 'Quin Blocked')
    await givePt(one, blocked, '1on1')
    await harness.db.update(schema.clients).set({ status: 'suspended' }).where(eq(schema.clients.id, blocked.clientId))
    const deleted = await member(one, 'Quin Deleted')
    await givePt(one, deleted, '1on1')
    await harness.db.update(schema.clients).set({ deletedAt: new Date() }).where(eq(schema.clients.id, deleted.clientId))
    const away = await member(two, 'Quin Away')
    const awayPackage = await givePt(two, away, '1on1')
    const before = await ptSessionCount()

    const cases: [Member, number, string][] = [
      [none, 409, 'not_a_pt_package'],
      [classOnly, 409, 'not_a_pt_package'],
      [expired, 409, 'package_expired'],
      [empty, 409, 'insufficient_pt_credit'],
      [blocked, 409, 'client_blocked'],
      [deleted, 404, 'client_not_found'],
      [away, 404, 'client_not_found'],
    ]
    for (const [who, status, error] of cases) {
      const res = await expectStatus(await adminManual(adminAtOne, [{ client_id: who.clientId }], { override: true }), status)
      assert.equal(res.error, error, who.name)
    }
    // Naming the class package outright is the same refusal.
    const [classPackage] = await harness.db
      .select({ id: schema.clientPackages.id })
      .from(schema.clientPackages)
      .where(eq(schema.clientPackages.clientId, classOnly.clientId))
    const named = await expectStatus(
      await adminManual(adminAtOne, [{ client_id: classOnly.clientId, client_package_id: classPackage!.id }]),
      409,
    )
    assert.equal(named.error, 'not_a_pt_package')
    // Another studio's package cannot pay here, even with its own member's id beside it.
    const foreign = await expectStatus(
      await adminManual(adminAtOne, [{ client_id: none.clientId, client_package_id: awayPackage }]),
      404,
    )
    assert.equal(foreign.error, 'client_package_not_found')

    assert.equal(await ptSessionCount(), before)
    assert.equal(await sessionsLeft(awayPackage), 10)
  })

  test('PT-176 a manual session naming a member id the studio does not have, alone or beside a real member, is refused 404 client_not_found by the Admin and the Instructor, and nothing is made or debited', async () => {
    const real = await member(one, 'Uma Real Beside')
    const realPackage = await givePt(one, real, '2on1')
    const unknown = randomUUID()
    const requestCount = async () =>
      (await harness.db.select({ n: sql<number>`count(*)::int` }).from(schema.ptRequests))[0]!.n
    const sessionsBefore = await ptSessionCount()
    const requestsBefore = await requestCount()

    const attempts: [string, () => Response | Promise<Response>][] = [
      ['admin, alone', () => adminManual(adminAtOne, [{ client_id: unknown }], { override: true })],
      ['instructor, alone', () => instructorManual(coachA, [{ client_id: unknown }], { override: true })],
      [
        'admin, second member',
        () => adminManual(adminAtOne, [{ client_id: real.clientId }, { client_id: unknown }], { sessionType: '2on1', override: true }),
      ],
      [
        'instructor, second member',
        () => instructorManual(coachA, [{ client_id: real.clientId }, { client_id: unknown }], { sessionType: '2on1', override: true }),
      ],
      ['admin, in capitals', () => adminManual(adminAtOne, [{ client_id: unknown.toUpperCase() }], { override: true })],
      [
        'instructor, in capitals',
        () => instructorManual(coachA, [{ client_id: unknown.toUpperCase() }], { override: true }),
      ],
    ]
    for (const [label, attempt] of attempts) {
      const refused = await expectStatus(await attempt(), 404)
      assert.equal(refused.error, 'client_not_found', label)
    }

    assert.equal(await ptSessionCount(), sessionsBefore)
    assert.equal(await requestCount(), requestsBefore, 'no request is left behind')
    assert.equal((await requestsOf(real)).length, 0)
    assert.equal(await sessionsLeft(realPackage), 10)
  })

  test('PT-176 the same member named twice in different letter case, on a manual session create or an add, is refused 409 already_booked and nothing is made or debited', async () => {
    const twin = await member(one, 'Tia Twice Cased')
    const twinPackage = await givePt(one, twin, '2on1')
    const sessionsBefore = await ptSessionCount()
    const members = [{ client_id: twin.clientId }, { client_id: twin.clientId.toUpperCase() }]

    for (const [label, attempt] of [
      ['admin create', () => adminManual(adminAtOne, members, { sessionType: '2on1' })],
      ['instructor create', () => instructorManual(coachA, members, { sessionType: '2on1' })],
    ] as const) {
      const refused = await expectStatus(await attempt(), 409)
      assert.equal(refused.error, 'already_booked', label)
    }
    assert.equal(await ptSessionCount(), sessionsBefore)
    assert.equal((await requestsOf(twin)).length, 0)
    assert.equal(await sessionsLeft(twinPackage), 10)

    const { first, sessionId } = await openPair('Tom Twice Add')
    const seatedPackage = (await bookingsOn(sessionId))[0]!.clientPackageId!
    const seatsBefore = (await bookingsOn(sessionId)).length
    for (const [label, add] of [
      ['admin add', adminAddMember],
      ['instructor add', instructorAddMember],
    ] as const) {
      const refused = await expectStatus(
        await add(label === 'admin add' ? adminAtOne : coachA, sessionId, {
          client_id: first.clientId.toUpperCase(),
          override: true,
        }),
        409,
      )
      assert.equal(refused.error, 'already_booked', label)
    }
    assert.equal((await bookingsOn(sessionId)).length, seatsBefore)
    assert.equal(await sessionsLeft(seatedPackage), 9, 'the seated member is not debited twice')
  })

  test('PT-81 the package staff name pays; with none named the Default payer does — matching type, running before Dormant, soonest-ending first', async () => {
    const rae = await member(one, 'Rae Chooses')
    const dormant = await givePt(one, rae, '1on1')
    const runningLate = await givePt(one, rae, '1on1')
    const runningSoon = await givePt(one, rae, '1on1')
    const otherType = await givePt(one, rae, '2on1')
    const set = (id: string, expiresAt: Date) =>
      harness.db.update(schema.clientPackages).set({ expiresAt }).where(eq(schema.clientPackages.id, id))
    await set(runningLate, new Date(Date.now() + 60 * DAY))
    await set(runningSoon, new Date(Date.now() + 20 * DAY))
    await set(otherType, new Date(Date.now() + 5 * DAY))

    const byDefault = await manualSession(await adminManual(adminAtOne, [{ client_id: rae.clientId }]))
    assert.equal((await bookingsOn(byDefault.sessionId))[0]!.clientPackageId, runningSoon)
    assert.equal(await sessionsLeft(runningSoon), 9)

    const named = await manualSession(
      await adminManual(adminAtOne, [{ client_id: rae.clientId, client_package_id: dormant }]),
    )
    assert.equal((await bookingsOn(named.sessionId))[0]!.clientPackageId, dormant)
    assert.equal(await sessionsLeft(dormant), 9)
    assert.equal(await sessionsLeft(runningLate), 10)
    assert.equal(await sessionsLeft(otherType), 10)
  })

  test('PT-82 a package of the other type is a warning: 409 seat_needs_override naming it, then Add anyway charges one session', async () => {
    const sid = await member(one, 'Sid Mismatch')
    const pairs = await givePt(one, sid, '2on1')
    const before = await ptSessionCount()

    const warned = await expectStatus(await adminManual(adminAtOne, [{ client_id: sid.clientId }]), 409)
    assert.equal(warned.error, 'seat_needs_override')
    assert.deepEqual(warned.warnings, ['session_type_mismatch'])
    assert.equal(warned.client_id, sid.clientId)
    assert.equal(warned.client_package_id, pairs)
    assert.equal(await ptSessionCount(), before)
    assert.equal(await sessionsLeft(pairs), 10)

    const { sessionId } = await manualSession(await adminManual(adminAtOne, [{ client_id: sid.clientId }], { override: true }))
    assert.equal((await bookingsOn(sessionId))[0]!.clientPackageId, pairs)
    assert.equal(await sessionsLeft(pairs), 9, 'one seat, one session — not the two a 2on1 package would pay for a request')
  })

  test("PT-83 a package bound to another coach: an admin is warned and may Add anyway, an instructor is refused whatever they send; an instructor may seat their own and open clients", async () => {
    const tam = await member(one, 'Tam Bound B')
    const boundToB = await givePt(one, tam, '1on1', { boundTo: coachB })
    const before = await ptSessionCount()

    const warned = await expectStatus(await adminManual(adminAtOne, [{ client_id: tam.clientId }], { instructor: coachA }), 409)
    assert.equal(warned.error, 'seat_needs_override')
    assert.deepEqual(warned.warnings, ['bound_to_other_instructor'])

    for (const override of [false, true]) {
      const refused = await expectStatus(await instructorManual(coachA, [{ client_id: tam.clientId }], { override }), 403)
      assert.equal(refused.error, 'bound_to_other_instructor')
    }
    assert.equal(await ptSessionCount(), before)
    assert.equal(await sessionsLeft(boundToB), 10)

    await manualSession(await adminManual(adminAtOne, [{ client_id: tam.clientId }], { instructor: coachA, override: true }))
    assert.equal(await sessionsLeft(boundToB), 9)

    const tia = await member(one, 'Tia Bound A')
    const boundToA = await givePt(one, tia, '1on1', { boundTo: coachA })
    const tod = await member(one, 'Tod Open')
    const open = await givePt(one, tod, '1on1')
    await manualSession(await instructorManual(coachA, [{ client_id: tia.clientId }]))
    await manualSession(await instructorManual(coachA, [{ client_id: tod.clientId }]))
    assert.equal(await sessionsLeft(boundToA), 9)
    assert.equal(await sessionsLeft(open), 9)
  })

  test('PT-84 a Dormant package Activates on its seat, its end date counted from the creation moment, and records the session', async () => {
    const uma = await member(one, 'Uma Dormant')
    const packageId = await givePt(one, uma, '1on1')
    assert.equal((await pkg(packageId)).expiresAt, null)

    const beforeCreate = Date.now()
    const { sessionId } = await manualSession(await adminManual(adminAtOne, [{ client_id: uma.clientId }]))

    const activated = await pkg(packageId)
    assert.ok(withinMinutes(activated.expiresAt, beforeCreate + activated.validityDays! * DAY))
    assert.equal(activated.activatedByPtSessionId, sessionId)
  })

  test('PT-85 two manual creates racing for one room, or one instructor, make one session', async () => {
    const vic = await member(one, 'Vic Race One')
    const val = await member(one, 'Val Race Two')
    await givePt(one, vic, '1on1')
    await givePt(one, val, '1on1')
    const before = await ptSessionCount()

    // The same room, different instructors.
    const roomSlot = far()
    const byRoom = await Promise.all([
      adminManual(adminAtOne, [{ client_id: vic.clientId }], { startsAt: roomSlot, instructor: coachA }),
      adminManual(adminAtOne, [{ client_id: val.clientId }], { startsAt: roomSlot, instructor: coachB }),
    ])
    assert.deepEqual(byRoom.map(r => r.status).sort(), [201, 409])

    // The same instructor, rooms at different Locations.
    const coachSlot = far()
    const byCoach = await Promise.all([
      adminManual(adminAtOne, [{ client_id: vic.clientId }], { startsAt: coachSlot, place: one.places[0] }),
      adminManual(adminAtOne, [{ client_id: val.clientId }], { startsAt: coachSlot, place: one.places[1] }),
    ])
    assert.deepEqual(byCoach.map(r => r.status).sort(), [201, 409])
    for (const res of [...byRoom, ...byCoach].filter(r => r.status === 409)) {
      assert.equal(((await res.json()) as any).error, 'schedule_conflict')
    }
    assert.equal(await ptSessionCount(), before + 2)
  })

  test('PT-86 a manual session into a room at another Location, a room already taken, or with a busy instructor is refused as a request would be', async () => {
    const wes = await member(one, 'Wes Clash')
    const packageId = await givePt(one, wes, '1on1')
    const taken = far()
    await manualSession(await adminManual(adminAtOne, [{ client_id: wes.clientId }], { startsAt: taken, instructor: coachA }))
    const before = await ptSessionCount()

    const wrongRoom = { locationId: one.places[0]!.locationId, roomId: one.places[1]!.roomId }
    const mismatch = await expectStatus(await adminManual(adminAtOne, [{ client_id: wes.clientId }], { place: wrongRoom }), 400)
    assert.equal(mismatch.error, 'room_location_mismatch')
    const roomTaken = await expectStatus(
      await adminManual(adminAtOne, [{ client_id: wes.clientId }], { startsAt: taken, instructor: coachB }),
      409,
    )
    assert.equal(roomTaken.error, 'schedule_conflict')
    const coachBusy = await expectStatus(
      await adminManual(adminAtOne, [{ client_id: wes.clientId }], { startsAt: taken, place: one.places[1], instructor: coachA }),
      409,
    )
    assert.equal(coachBusy.error, 'schedule_conflict')

    assert.equal(await ptSessionCount(), before)
    assert.equal(await sessionsLeft(packageId), 9)
  })

  // ── Adding a member to a manual session ───────────────────────────

  type AddBody = { client_id: string; client_package_id?: string; override?: boolean; allow_past?: boolean }

  const adminAddMember = (by: Staff, sessionId: string, body: AddBody) =>
    harness.app.request(`/api/v1/portal/admin/pt-sessions/sessions/${sessionId}/members`, {
      method: 'POST',
      headers: { ...by.headers, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })

  const instructorAddMember = (by: Staff, sessionId: string, body: AddBody) =>
    harness.app.request(`/api/v1/portal/instructor/pt-requests/sessions/${sessionId}/members`, {
      method: 'POST',
      headers: { ...by.headers, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })

  /** A manual 2on1 run by `instructor` with one member on it, one seat still open. */
  async function openPair(name: string, instructor: Staff = coachA) {
    const first = await member(one, `${name} First`)
    await givePt(one, first, '2on1')
    const made = await manualSession(
      await adminManual(adminAtOne, [{ client_id: first.clientId }], { sessionType: '2on1', instructor }),
    )
    return { first, ...made }
  }

  test('PT-87 an admin or an instructor adds a member to a manual session: their booking carries their package and one session, a Dormant package Activates, and the second attendee becomes the co-client', async () => {
    for (const [by, add] of [
      [adminAtOne, adminAddMember],
      [coachA, instructorAddMember],
    ] as const) {
      const { first, requestId, sessionId } = await openPair(`Abe Add ${by === coachA ? 'I' : 'A'}`)
      const joiner = await member(one, `Ada Joins ${by === coachA ? 'I' : 'A'}`)
      const packageId = await givePt(one, joiner, '2on1')
      assert.equal((await pkg(packageId)).expiresAt, null)

      const beforeAdd = Date.now()
      const res = await expectStatus(await add(by, sessionId, { client_id: joiner.clientId }), 201)
      assert.equal(res.booking.client_id, joiner.clientId)
      assert.equal(res.booking.client_package_id, packageId)

      const seat = (await bookingsOn(sessionId)).find(b => b.clientId === joiner.clientId)
      assert.equal(seat?.id, res.booking.id)
      assert.equal(seat?.state, 'confirmed')
      assert.equal(seat?.clientPackageId, packageId)
      assert.equal(seat?.creditsOrSessionsUsed, 1)
      assert.ok(seat?.qrToken && seat.code)
      assert.equal(await sessionsLeft(packageId), 9)

      const activated = await pkg(packageId)
      assert.ok(withinMinutes(activated.expiresAt, beforeAdd + activated.validityDays! * DAY))
      assert.equal(activated.activatedByPtSessionId, sessionId)

      const req = await requestRow(requestId)
      assert.equal(req.clientId, first.clientId)
      assert.equal(req.coClientId, joiner.clientId)
      const attendees = await harness.db
        .select({ clientId: schema.ptSessionClients.clientId })
        .from(schema.ptSessionClients)
        .where(eq(schema.ptSessionClients.ptSessionId, sessionId))
      assert.deepEqual(attendees.map(a => a.clientId).sort(), [first.clientId, joiner.clientId].sort())
    }
  })

  test('PT-88 adding to a full session, a member already on it, a cancelled session, a member-origin session, or as an instructor to another coach\'s session is refused and changes nothing', async () => {
    const extra = await member(one, 'Bea Extra')
    const extraPackage = await givePt(one, extra, '1on1')

    // Full: a 1on1 with its one attendee, a 2on1 with two.
    const solo = await member(one, 'Bo Solo')
    await givePt(one, solo, '1on1')
    const single = await manualSession(await adminManual(adminAtOne, [{ client_id: solo.clientId }]))
    const pairOne = await member(one, 'Bix Pair One')
    const pairTwo = await member(one, 'Bix Pair Two')
    await givePt(one, pairOne, '2on1')
    await givePt(one, pairTwo, '2on1')
    const pair = await manualSession(
      await adminManual(adminAtOne, [{ client_id: pairOne.clientId }, { client_id: pairTwo.clientId }], {
        sessionType: '2on1',
      }),
    )
    for (const sessionId of [single.sessionId, pair.sessionId]) {
      const full = await expectStatus(
        await adminAddMember(adminAtOne, sessionId, { client_id: extra.clientId, override: true }),
        409,
      )
      assert.equal(full.error, 'session_full')
    }

    // Already on it.
    const open = await openPair('Bly Open')
    const twice = await expectStatus(await adminAddMember(adminAtOne, open.sessionId, { client_id: open.first.clientId }), 409)
    assert.equal(twice.error, 'already_booked')

    // Another coach's session, from the instructor route.
    const theirs = await openPair('Bry Theirs', coachB)
    const notYours = await expectStatus(
      await instructorAddMember(coachA, theirs.sessionId, { client_id: extra.clientId, override: true }),
      403,
    )
    assert.equal(notYours.error, 'not_your_session')

    // Cancelled.
    const gone = await openPair('Bud Gone')
    await expectStatus(await adminCancel(adminAtOne, gone.requestId), 200)
    const cancelled = await expectStatus(
      await adminAddMember(adminAtOne, gone.sessionId, { client_id: extra.clientId }),
      409,
    )
    assert.equal(cancelled.error, 'session_cancelled')

    // A member's own request: its requester paid for the whole session.
    const asker = await member(one, 'Bea Asks')
    const askerPackage = await givePt(one, asker, '1on1')
    const requested = await scheduled(await requestOk(one, asker, { sessionType: '1on1', clientPackageId: askerPackage }))
    const memberOrigin = await expectStatus(
      await adminAddMember(adminAtOne, requested, { client_id: extra.clientId, override: true }),
      409,
    )
    assert.equal(memberOrigin.error, 'not_a_manual_session')

    // Another studio's session is not found.
    await expectStatus(await adminAddMember(adminAtTwo, open.sessionId, { client_id: extra.clientId }), 404)

    assert.equal(await sessionsLeft(extraPackage), 10)
    assert.equal((await harness.db.select().from(schema.bookings).where(eq(schema.bookings.clientId, extra.clientId))).length, 0)
    assert.equal((await bookingsOn(requested)).length, 1)
    assert.equal((await bookingsOn(single.sessionId)).length, 1)
    assert.equal((await bookingsOn(pair.sessionId)).length, 2)
    assert.equal((await bookingsOn(open.sessionId)).length, 1)
    assert.equal((await bookingsOn(theirs.sessionId)).length, 1)
    assert.equal((await requestRow(open.requestId)).coClientId, null)
  })

  test('PT-89 adding a member warns and overrides as creating does: a package of the other type or (for an admin) bound to another coach needs Add anyway, an instructor is refused another coach\'s client, and a named package pays', async () => {
    // Type mismatch: warned, then Add anyway.
    const mismatch = await openPair('Cal Mismatch')
    const cy = await member(one, 'Cy Singles')
    const singles = await givePt(one, cy, '1on1')
    const warned = await expectStatus(await adminAddMember(adminAtOne, mismatch.sessionId, { client_id: cy.clientId }), 409)
    assert.equal(warned.error, 'seat_needs_override')
    assert.deepEqual(warned.warnings, ['session_type_mismatch'])
    assert.equal(warned.client_id, cy.clientId)
    assert.equal(warned.client_package_id, singles)
    assert.equal(await sessionsLeft(singles), 10)
    await expectStatus(
      await adminAddMember(adminAtOne, mismatch.sessionId, { client_id: cy.clientId, override: true }),
      201,
    )
    assert.equal(await sessionsLeft(singles), 9)

    // Bound to coach B, on coach A's session.
    const bound = await openPair('Cor Bound')
    const cleo = await member(one, 'Cleo Bound B')
    const boundToB = await givePt(one, cleo, '2on1', { boundTo: coachB })
    const adminWarned = await expectStatus(await adminAddMember(adminAtOne, bound.sessionId, { client_id: cleo.clientId }), 409)
    assert.deepEqual(adminWarned.warnings, ['bound_to_other_instructor'])
    for (const override of [false, true]) {
      const refused = await expectStatus(
        await instructorAddMember(coachA, bound.sessionId, { client_id: cleo.clientId, override }),
        403,
      )
      assert.equal(refused.error, 'bound_to_other_instructor')
    }
    assert.equal(await sessionsLeft(boundToB), 10)
    await expectStatus(await adminAddMember(adminAtOne, bound.sessionId, { client_id: cleo.clientId, override: true }), 201)
    assert.equal(await sessionsLeft(boundToB), 9)

    // A named package pays over the Default payer.
    const named = await openPair('Cid Named')
    const cam = await member(one, 'Cam Picks')
    const firstBought = await givePt(one, cam, '2on1')
    const secondBought = await givePt(one, cam, '2on1')
    const res = await expectStatus(
      await adminAddMember(adminAtOne, named.sessionId, { client_id: cam.clientId, client_package_id: secondBought }),
      201,
    )
    assert.equal(res.booking.client_package_id, secondBought)
    assert.equal(await sessionsLeft(secondBought), 9)
    assert.equal(await sessionsLeft(firstBought), 10)
  })

  test('PT-90 two adds racing for the last seat make one booking', async () => {
    const { sessionId } = await openPair('Dot Race')
    const dan = await member(one, 'Dan Race')
    const dee = await member(one, 'Dee Race')
    const danPackage = await givePt(one, dan, '2on1')
    const deePackage = await givePt(one, dee, '2on1')

    const results = await Promise.all([
      adminAddMember(adminAtOne, sessionId, { client_id: dan.clientId }),
      adminAddMember(adminAtOne, sessionId, { client_id: dee.clientId }),
    ])
    assert.deepEqual(results.map(r => r.status).sort(), [201, 409])
    const loser = results.find(r => r.status === 409)!
    assert.equal(((await loser.json()) as any).error, 'session_full')

    assert.equal((await bookingsOn(sessionId)).filter(b => b.state === 'confirmed').length, 2)
    assert.equal((await sessionsLeft(danPackage))! + (await sessionsLeft(deePackage))!, 19)
  })

  test('PT-94 a seat freed by a single-booking cancel can be filled again — by the same member or another — and the attendees and the request follow who is booked', async () => {
    const cancelBooking = (bookingId: string) =>
      harness.app.request(`/api/v1/portal/admin/bookings/${bookingId}/cancel`, {
        method: 'POST',
        headers: { ...adminAtOne.headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ credit: 'return' }),
      })
    const attendeesOf = async (sessionId: string) =>
      (
        await harness.db
          .select({ clientId: schema.ptSessionClients.clientId })
          .from(schema.ptSessionClients)
          .where(eq(schema.ptSessionClients.ptSessionId, sessionId))
      )
        .map(a => a.clientId)
        .sort()
    const seatOf = async (sessionId: string, who: Member) =>
      (await bookingsOn(sessionId)).find(b => b.clientId === who.clientId && b.state === 'confirmed')

    // 2on1: the co-client's seat is cancelled, they are added back, then
    // cancelled again and someone else takes the seat.
    const { first, requestId, sessionId } = await openPair('Ivy Refill')
    const ian = await member(one, 'Ian Back')
    const ianPackage = await givePt(one, ian, '2on1')
    await expectStatus(await adminAddMember(adminAtOne, sessionId, { client_id: ian.clientId }), 201)
    await expectStatus(await cancelBooking((await seatOf(sessionId, ian))!.id), 200)

    await expectStatus(await adminAddMember(adminAtOne, sessionId, { client_id: ian.clientId }), 201)
    assert.ok(await seatOf(sessionId, ian))
    assert.deepEqual(await attendeesOf(sessionId), [first.clientId, ian.clientId].sort())
    assert.equal((await requestRow(requestId)).coClientId, ian.clientId)

    await expectStatus(await cancelBooking((await seatOf(sessionId, ian))!.id), 200)
    const ira = await member(one, 'Ira Instead')
    await givePt(one, ira, '2on1')
    await expectStatus(await adminAddMember(adminAtOne, sessionId, { client_id: ira.clientId }), 201)
    assert.deepEqual(await attendeesOf(sessionId), [first.clientId, ira.clientId].sort(), 'two seats, two attendees')
    const pairReq = await requestRow(requestId)
    assert.equal(pairReq.clientId, first.clientId)
    assert.equal(pairReq.coClientId, ira.clientId)
    assert.equal(await sessionsLeft(ianPackage), 10, 'both of his seats were returned')

    // 1on1: its only member's seat is cancelled and someone else takes it —
    // they become the request's client, and a 1on1 has no co-client.
    const ike = await member(one, 'Ike Solo')
    await givePt(one, ike, '1on1')
    const single = await manualSession(await adminManual(adminAtOne, [{ client_id: ike.clientId }]))
    await expectStatus(await cancelBooking((await seatOf(single.sessionId, ike))!.id), 200)
    const isa = await member(one, 'Isa Takes Over')
    await givePt(one, isa, '1on1')
    await expectStatus(await adminAddMember(adminAtOne, single.sessionId, { client_id: isa.clientId }), 201)
    assert.deepEqual(await attendeesOf(single.sessionId), [isa.clientId])
    const soloReq = await requestRow(single.requestId)
    assert.equal(soloReq.clientId, isa.clientId)
    assert.equal(soloReq.coClientId, null)
  })

  // ── Cancel, remove a member, change type: a manual session ────────
  //
  // Everything after creation works as it does for a request session, priced
  // per seat: each attendee is refunded, or charged, on their own package.

  const adminRemoveMember = (by: Staff, sessionId: string, clientId: string) =>
    harness.app.request(`/api/v1/portal/admin/pt-sessions/sessions/${sessionId}/members/${clientId}`, {
      method: 'DELETE',
      headers: by.headers,
    })

  const instructorRemoveMember = (by: Staff, sessionId: string, clientId: string) =>
    harness.app.request(`/api/v1/portal/instructor/pt-requests/sessions/${sessionId}/members/${clientId}`, {
      method: 'DELETE',
      headers: by.headers,
    })

  const retype = (sessionId: string, body: object) =>
    harness.app.request(`/api/v1/portal/admin/pt-sessions/sessions/${sessionId}`, {
      method: 'PATCH',
      headers: { ...adminAtOne.headers, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })

  const attendeeIds = async (sessionId: string) =>
    (
      await harness.db
        .select({ clientId: schema.ptSessionClients.clientId })
        .from(schema.ptSessionClients)
        .where(eq(schema.ptSessionClients.ptSessionId, sessionId))
    )
      .map(a => a.clientId)
      .sort()

  const bookingOf = async (sessionId: string, who: Member) =>
    (await bookingsOn(sessionId)).find(b => b.clientId === who.clientId)

  /** A manual 2on1 with two members on it, each paying from a Dormant 2on1 package of their own. */
  async function fullPair(name: string, opts: { startsAt?: Date; instructor?: Staff } = {}) {
    const first = await member(one, `${name} One`)
    const second = await member(one, `${name} Two`)
    const firstPackage = await givePt(one, first, '2on1')
    const secondPackage = await givePt(one, second, '2on1')
    const made = await manualSession(
      await adminManual(adminAtOne, [{ client_id: first.clientId }, { client_id: second.clientId }], {
        sessionType: '2on1',
        ...opts,
      }),
    )
    assert.equal(await sessionsLeft(firstPackage), 9)
    assert.equal(await sessionsLeft(secondPackage), 9)
    return { first, second, firstPackage, secondPackage, ...made }
  }

  test('PT-98 staff cancel a manual 2on1: each attendee gets their one session back on their own package, both bookings are cancelled as returned, and each is recorded as a staff cancellation', async () => {
    for (const [by, cancel] of [
      [adminAtOne, adminCancel],
      [coachA, instructorCancel],
    ] as const) {
      const tag = by === coachA ? 'I' : 'A'
      const { first, second, firstPackage, secondPackage, requestId, sessionId } = await fullPair(`Cal Cancel ${tag}`)

      const res = await expectStatus(await cancel(by, requestId), 200)
      assert.equal(res.result.status, 'cancelled_after_scheduled')
      assert.equal(res.result.refundedSessions, 2)
      assert.equal(res.result.refundOutcome, 'session_returned')

      assert.equal(await sessionsLeft(firstPackage), 10)
      assert.equal(await sessionsLeft(secondPackage), 10)
      assert.equal((await sessionRow(sessionId)).lifecycle, 'cancelled')
      assert.equal((await requestRow(requestId)).status, 'cancelled_after_scheduled')
      for (const who of [first, second]) {
        const seat = await bookingOf(sessionId, who)
        assert.equal(seat?.state, 'cancelled', who.name)
        assert.equal(seat?.refundOutcome, 'session_returned', who.name)
        const [cancellation, ...more] = await cancellationsOf(who)
        assert.equal(more.length, 0)
        assert.equal(cancellation!.bookingId, seat!.id)
        // Recorded as whoever cancelled it, as removing one member is.
        assert.equal(cancellation!.source, by === coachA ? 'instructor' : 'admin')
        assert.equal(cancellation!.cancelledByStaffId, by.staffId)
        assert.equal(cancellation!.refundFired, true)
      }

      // Cancelled once: again is a no-op that returns nothing more.
      await expectStatus(await cancel(by, requestId), 200)
      assert.equal(await sessionsLeft(firstPackage), 10)
    }

    // A seat already cancelled on its own is not paid back a second time.
    const { second, firstPackage, secondPackage, requestId, sessionId } = await fullPair('Cam Once')
    await expectStatus(
      await harness.app.request(`/api/v1/portal/admin/bookings/${(await bookingOf(sessionId, second))!.id}/cancel`, {
        method: 'POST',
        headers: { ...adminAtOne.headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ credit: 'return' }),
      }),
      200,
    )
    const res = await expectStatus(await adminCancel(adminAtOne, requestId), 200)
    assert.equal(res.result.refundedSessions, 1)
    assert.equal(await sessionsLeft(firstPackage), 10)
    assert.equal(await sessionsLeft(secondPackage), 10)
  })

  test('PT-130 staff cannot cancel a manual session once it has started, or after it has ended unticked: refused, still active, no seat paid back', async () => {
    for (const [by, cancel, source] of [
      [coachA, instructorCancel, 'instructor'],
      [adminAtOne, adminCancel, 'admin'],
    ] as const) {
      for (const minutesAgo of [10, 120]) {
        const { first, second, firstPackage, secondPackage, requestId, sessionId } = await fullPair(
          `Ola Over ${source} ${minutesAgo}`,
        )
        await startedAgo(sessionId, minutesAgo)

        const refused = await expectStatus(await cancel(by, requestId), 422)

        const label = `${source}, ${minutesAgo} minutes after it started`
        assert.equal(refused.error, 'session_already_started', label)
        assert.equal((await requestRow(requestId)).status, 'scheduled', label)
        assert.equal((await sessionRow(sessionId)).lifecycle, 'active', label)
        assert.ok((await bookingsOn(sessionId)).every(b => b.state === 'confirmed'), label)
        assert.equal(await sessionsLeft(firstPackage), 9, label)
        assert.equal(await sessionsLeft(secondPackage), 9, label)
        assert.equal((await cancellationsOf(first)).length + (await cancellationsOf(second)).length, 0, label)
      }
    }
  })

  test('PT-126 a manual session whose seats are cancelled one booking at a time goes on while one is seated, and is cancelled with its request when the last goes by a cancel that is not staff’s', async () => {
    const { first, second, requestId, sessionId } = await fullPair('Uma Seat By Seat')

    // Staff free the first seat: the session goes on for the second.
    await expectStatus(
      await harness.app.request(`/api/v1/portal/admin/bookings/${(await bookingOf(sessionId, first))!.id}/cancel`, {
        method: 'POST',
        headers: { ...adminAtOne.headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ credit: 'return' }),
      }),
      200,
    )
    assert.equal((await sessionRow(sessionId)).lifecycle, 'active')
    const after = await requestRow(requestId)
    assert.deepEqual([after.status, after.clientId, after.coClientId], ['scheduled', second.clientId, null])

    // The last member cancels their own booking: nobody is left to hold it.
    const seat = (await bookingOf(sessionId, second))!.id
    await expectStatus(await harness.app.request(`/api/v1/me/bookings/${seat}`, { method: 'DELETE', headers: second.headers }), 200)
    assert.equal((await sessionRow(sessionId)).lifecycle, 'cancelled')
    assert.equal((await requestRow(requestId)).status, 'cancelled_after_scheduled')
    const [record] = (await cancellationsOf(second)).filter(c => c.bookingId === seat)
    assert.deepEqual([record?.source, record?.cancelledByStaffId], ['client', null])
  })

  test('PT-99 a member cancels their own seat on a manual 2on1 outside the window: their session comes back, the other stays seated on an active session, and the request follows who is booked', async () => {
    // The request's client cancels; then, on another session, its co-client.
    for (const leaver of ['first', 'second'] as const) {
      const pair = await fullPair(`Dee Leaves ${leaver}`)
      const gone = pair[leaver]
      const stays = leaver === 'first' ? pair.second : pair.first
      const goneFrom = leaver === 'first' ? pair.firstPackage : pair.secondPackage
      const staysOn = leaver === 'first' ? pair.secondPackage : pair.firstPackage

      const res = await expectStatus(await memberCancel(gone, pair.requestId), 200)
      assert.equal(res.status, 'seat_cancelled')
      assert.equal(res.refundedSessions, 1)
      assert.equal(res.refundOutcome, 'session_returned')

      assert.equal(await sessionsLeft(goneFrom), 10)
      assert.equal(await sessionsLeft(staysOn), 9, "the other attendee's balance is not touched")
      const goneSeat = await bookingOf(pair.sessionId, gone)
      assert.equal(goneSeat?.state, 'cancelled')
      assert.equal(goneSeat?.refundOutcome, 'session_returned')
      assert.equal((await bookingOf(pair.sessionId, stays))?.state, 'confirmed')
      assert.equal((await sessionRow(pair.sessionId)).lifecycle, 'active')
      const req = await requestRow(pair.requestId)
      assert.equal(req.status, 'scheduled')
      assert.equal(req.clientId, stays.clientId)
      assert.equal(req.coClientId, null)
      assert.deepEqual(await attendeeIds(pair.sessionId), [stays.clientId])
      const [cancellation] = await cancellationsOf(gone)
      assert.equal(cancellation!.source, 'client')
      assert.equal(cancellation!.wasWithinWindow, true)
    }

    // The only member of a manual 1on1 cancelling cancels the session with them.
    const eli = await member(one, 'Eli Solo Leaves')
    const eliPackage = await givePt(one, eli, '1on1')
    const solo = await manualSession(await adminManual(adminAtOne, [{ client_id: eli.clientId }]))
    const res = await expectStatus(await memberCancel(eli, solo.requestId), 200)
    assert.equal(res.status, 'cancelled_after_scheduled')
    assert.equal(await sessionsLeft(eliPackage), 10)
    assert.equal((await sessionRow(solo.sessionId)).lifecycle, 'cancelled')
    assert.equal((await requestRow(solo.requestId)).status, 'cancelled_after_scheduled')

    // A member not on the session cannot cancel it.
    const pair = await fullPair('Eva Stranger')
    const stranger = await member(one, 'Eva Not On It')
    const refused = await expectStatus(await memberCancel(stranger, pair.requestId), 403)
    assert.equal(refused.error, 'not_your_request')
    assert.equal((await bookingOf(pair.sessionId, pair.first))?.state, 'confirmed')
  })

  test('PT-100 a member cannot cancel their seat on a manual session inside the PT window: refused, still seated, nothing returned', async () => {
    const { first, firstPackage, requestId, sessionId } = await fullPair('Fin Late', { startsAt: near() })

    const refused = await expectStatus(await memberCancel(first, requestId), 422)
    assert.equal(refused.error, 'cancellation_window_passed')

    assert.equal(await sessionsLeft(firstPackage), 9)
    assert.equal((await bookingOf(sessionId, first))?.state, 'confirmed')
    assert.equal((await sessionRow(sessionId)).lifecycle, 'active')
    assert.equal((await requestRow(requestId)).status, 'scheduled')
    assert.equal((await cancellationsOf(first)).length, 0)
  })

  test('PT-101 staff remove one member from a manual 2on1: they are refunded on their own package, the other stays, and the session stays active', async () => {
    for (const [by, remove] of [
      [adminAtOne, adminRemoveMember],
      [coachA, instructorRemoveMember],
    ] as const) {
      const tag = by === coachA ? 'I' : 'A'
      const { first, second, firstPackage, secondPackage, requestId, sessionId } = await fullPair(`Gus Removed ${tag}`)

      const res = await expectStatus(await remove(by, sessionId, first.clientId), 200)
      assert.equal(res.refund_outcome, 'session_returned')
      assert.equal(res.refunded_sessions, 1)

      assert.equal(await sessionsLeft(firstPackage), 10)
      assert.equal(await sessionsLeft(secondPackage), 9)
      const removed = await bookingOf(sessionId, first)
      assert.equal(removed?.state, 'cancelled')
      assert.equal(removed?.refundOutcome, 'session_returned')
      assert.equal((await bookingOf(sessionId, second))?.state, 'confirmed')
      assert.equal((await sessionRow(sessionId)).lifecycle, 'active')
      const req = await requestRow(requestId)
      assert.equal(req.status, 'scheduled')
      assert.equal(req.clientId, second.clientId)
      assert.equal(req.coClientId, null)
      assert.deepEqual(await attendeeIds(sessionId), [second.clientId])
      const [cancellation] = await cancellationsOf(first)
      assert.equal(cancellation!.source, by === coachA ? 'instructor' : 'admin')
      assert.equal(cancellation!.refundFired, true)

      // The freed seat takes someone again.
      const next = await member(one, `Gia Next ${tag}`)
      await givePt(one, next, '2on1')
      await expectStatus(await adminAddMember(adminAtOne, sessionId, { client_id: next.clientId }), 201)
      assert.deepEqual(await attendeeIds(sessionId), [second.clientId, next.clientId].sort())
    }
  })

  /** Attempts a retried path ran again since the logs were cleared, each after Postgres aborted one. */
  const retriedAttempts = () => harness.logs.lines().filter(l => l.msg === 'transaction aborted by Postgres; retrying')

  const mailsTo = (who: Member, slug: string) =>
    harness.db
      .select()
      .from(schema.emailLog)
      .where(and(eq(schema.emailLog.recipientEmail, who.email), eq(schema.emailLog.templateSlug, slug)))

  test("PT-161 an Admin cancelling a manual 2on1 when Postgres aborts the cancel once, at the Update it writes for the session's instructor, after both seats are settled: it runs again and answers 200, each seat is paid back and told once, and the instructor gets one Update", async () => {
    const { first, second, firstPackage, secondPackage, requestId, sessionId } = await fullPair('Una Aborted')
    harness.logs.clear()

    const { result: cancelled, reached } = await abortOnce(
      harness.db,
      {
        table: 'staff_updates',
        event: 'INSERT',
        rowWhen: `NEW.recipient_staff_id = '${coachA.staffId}' AND NEW.payload->>'sessionId' = '${sessionId}'`,
      },
      () => adminCancel(adminAtOne, requestId),
    )

    const res = await expectStatus(cancelled, 200)
    assert.equal(res.result.status, 'cancelled_after_scheduled')
    assert.equal(reached, 2, "the first write of the instructor's Update was aborted, and the second went through")
    assert.equal(retriedAttempts().length, 1, 'the cancel ran exactly one extra attempt')
    assert.equal(retriedAttempts()[0]!.operation, 'PT request cancel')
    assert.deepEqual(harness.logs.lines().filter(l => l.level === 'error'), [], 'nothing was reported')
    assert.equal(await sessionsLeft(firstPackage), 10, 'one session back, on its own package')
    assert.equal(await sessionsLeft(secondPackage), 10, 'one session back, on its own package')
    assert.equal((await sessionRow(sessionId)).lifecycle, 'cancelled')
    assert.equal((await requestRow(requestId)).status, 'cancelled_after_scheduled')
    for (const who of [first, second]) {
      assert.equal((await bookingOf(sessionId, who))?.state, 'cancelled', who.name)
      assert.equal((await cancellationsOf(who)).length, 1, `${who.name}: cancelled once`)
      assert.equal((await mailsTo(who, 'admin_cancel_pt')).length, 1, `${who.name}: told once`)
    }
    const updates = await harness.db
      .select()
      .from(schema.staffUpdates)
      .where(
        and(
          eq(schema.staffUpdates.recipientStaffId, coachA.staffId),
          eq(schema.staffUpdates.kind, 'session_cancelled_by_admin'),
          sql`${schema.staffUpdates.payload}->>'sessionId' = ${sessionId}`,
        ),
      )
    assert.equal(updates.length, 1, 'the instructor has one Update for one cancel')
  })

  test('PT-162 an Admin removing one member from a manual 2on1 when Postgres aborts the removal once, at that seat\'s cancel: it runs again and answers 200, the seat is cancelled once with its session back on the member\'s own package, and the other stays seated', async () => {
    const { first, second, firstPackage, secondPackage, requestId, sessionId } = await fullPair('Gus Aborted')
    const seat = (await bookingOf(sessionId, first))!
    harness.logs.clear()

    const { result: removed, reached } = await abortOnce(
      harness.db,
      { table: 'bookings', event: 'UPDATE', rowWhen: `OLD.id = '${seat.id}'`, raiseIf: `NEW.state = 'cancelled'` },
      () => adminRemoveMember(adminAtOne, sessionId, first.clientId),
    )

    const res = await expectStatus(removed, 200)
    assert.equal(res.refund_outcome, 'session_returned')
    assert.equal(reached, 2, "the first cancel of the seat was aborted, and the second went through")
    assert.equal(retriedAttempts().length, 1, 'the removal ran exactly one extra attempt')
    assert.equal(retriedAttempts()[0]!.operation, 'manual-session member removal')
    assert.deepEqual(harness.logs.lines().filter(l => l.level === 'error'), [], 'nothing was reported')
    assert.equal((await bookingOf(sessionId, first))?.state, 'cancelled')
    assert.equal(await sessionsLeft(firstPackage), 10, 'the session is back on the member\'s own package, once')
    assert.equal(await sessionsLeft(secondPackage), 9, 'the other member\'s package is untouched')
    assert.equal((await cancellationsOf(first)).length, 1, 'cancelled once')
    assert.equal((await bookingOf(sessionId, second))?.state, 'confirmed', 'the other stays seated')
    assert.equal((await sessionRow(sessionId)).lifecycle, 'active')
    assert.equal((await requestRow(requestId)).status, 'scheduled')
  })

  test("PT-102 removing someone not on the session, from a member's own request session, a cancelled session, or as an instructor from another coach's session is refused and changes nothing", async () => {
    const { first, firstPackage, requestId, sessionId } = await fullPair('Hal Refused', { instructor: coachB })
    const outsider = await member(one, 'Hal Outsider')

    const notOn = await expectStatus(await adminRemoveMember(adminAtOne, sessionId, outsider.clientId), 404)
    assert.equal(notOn.error, 'booking_not_found')
    const notYours = await expectStatus(await instructorRemoveMember(coachA, sessionId, first.clientId), 403)
    assert.equal(notYours.error, 'not_your_session')
    assert.equal(await sessionsLeft(firstPackage), 9)
    assert.equal((await bookingOf(sessionId, first))?.state, 'confirmed')

    const hana = await member(one, 'Hana Requested')
    const hanaPackage = await givePt(one, hana, '1on1')
    const requestSession = await scheduled(await requestOk(one, hana, { sessionType: '1on1', clientPackageId: hanaPackage }))
    const memberOrigin = await expectStatus(await adminRemoveMember(adminAtOne, requestSession, hana.clientId), 409)
    assert.equal(memberOrigin.error, 'not_a_manual_session')
    assert.equal((await bookingOf(requestSession, hana))?.state, 'confirmed')

    await expectStatus(await adminCancel(adminAtOne, requestId), 200)
    const cancelled = await expectStatus(await adminRemoveMember(adminAtOne, sessionId, first.clientId), 409)
    assert.equal(cancelled.error, 'session_cancelled')

    const away = await expectStatus(await adminRemoveMember(adminAtTwo, requestSession, hana.clientId), 404)
    assert.equal(away.error, 'pt_session_not_found')

    // A seat someone was checked in on is their attendance, not a refund; nor,
    // on either route, is anything once the session has ended.
    const attended = await fullPair('Hal Attended')
    const attendedSeat = (await bookingOf(attended.sessionId, attended.first))!
    await harness.db
      .update(schema.bookings)
      .set({ checkInState: 'attended' })
      .where(eq(schema.bookings.id, attendedSeat.id))
    const checkedIn = await expectStatus(
      await adminRemoveMember(adminAtOne, attended.sessionId, attended.first.clientId),
      409,
    )
    assert.equal(checkedIn.error, 'booking_attended')
    assert.equal(await sessionsLeft(attended.firstPackage), 9)

    const ended = await fullPair('Hal Ended')
    await harness.db
      .update(schema.ptSessions)
      .set({ startsAt: new Date(Date.now() - 3 * HOUR), endsAt: new Date(Date.now() - 2 * HOUR) })
      .where(eq(schema.ptSessions.id, ended.sessionId))
    const over = await expectStatus(await adminRemoveMember(adminAtOne, ended.sessionId, ended.second.clientId), 409)
    assert.equal(over.error, 'session_ended')
    const overDown = await expectStatus(await retype(ended.sessionId, { session_type: '1on1' }), 409)
    assert.equal(overDown.error, 'session_ended')
    assert.equal(await sessionsLeft(ended.secondPackage), 9)
    assert.equal((await bookingOf(ended.sessionId, ended.second))?.state, 'confirmed')
    assert.equal((await sessionRow(ended.sessionId)).sessionType, '2on1')
  })

  test("PT-103 a manual 2on1 downgraded to 1on1 refunds the removed partner's own package; upgraded back, the new partner pays one session from their own package under the seat rule — the other attendee's balance never moves", async () => {
    const { first, second, firstPackage, secondPackage, requestId, sessionId } = await fullPair('Ian Retype')

    const down = await expectStatus(await retype(sessionId, { session_type: '1on1' }), 200)
    assert.equal(down.session_type, '1on1')
    assert.equal(down.capacity_online, 1)
    assert.equal(await sessionsLeft(secondPackage), 10, 'the partner leaving gets their session back')
    assert.equal(await sessionsLeft(firstPackage), 9)
    const left = await bookingOf(sessionId, second)
    assert.equal(left?.state, 'cancelled')
    assert.equal(left?.refundOutcome, 'session_returned')
    const kept = await bookingOf(sessionId, first)
    assert.equal(kept?.state, 'confirmed')
    assert.equal(kept?.creditsOrSessionsUsed, 1, 'still one seat, one session')
    assert.deepEqual(await attendeeIds(sessionId), [first.clientId])
    let req = await requestRow(requestId)
    assert.equal(req.sessionType, '1on1')
    assert.equal(req.coClientId, null)

    // Upgrading needs a partner, who must be able to pay.
    const noPartner = await expectStatus(await retype(sessionId, { session_type: '2on1' }), 400)
    assert.equal(noPartner.error, 'partner_required')
    const broke = await member(one, 'Ivo No Package')
    const unpaid = await expectStatus(await retype(sessionId, { session_type: '2on1', co_client_id: broke.clientId }), 409)
    assert.equal(unpaid.error, 'not_a_pt_package')

    // A partner holding only a 1on1 package that can pay is a warning, then Add anyway.
    const joiner = await member(one, 'Ivy Joins Up')
    const soloPackage = await givePt(one, joiner, '1on1')
    await givePt(one, joiner, '2on1', { sessions: 0 })
    const warned = await expectStatus(await retype(sessionId, { session_type: '2on1', co_client_id: joiner.clientId }), 409)
    assert.equal(warned.error, 'seat_needs_override')
    assert.deepEqual(warned.warnings, ['session_type_mismatch'])
    assert.equal((await sessionRow(sessionId)).sessionType, '1on1', 'nothing changed')
    assert.equal(await sessionsLeft(soloPackage), 10)

    const up = await expectStatus(
      await retype(sessionId, { session_type: '2on1', co_client_id: joiner.clientId, override: true }),
      200,
    )
    assert.equal(up.session_type, '2on1')
    assert.equal(up.capacity_online, 2)
    assert.equal(await sessionsLeft(soloPackage), 9)
    assert.equal(await sessionsLeft(firstPackage), 9, "the other attendee's balance never moves")
    const seat = (await bookingsOn(sessionId)).find(b => b.clientId === joiner.clientId && b.state === 'confirmed')
    assert.equal(seat?.clientPackageId, soloPackage)
    assert.equal(seat?.creditsOrSessionsUsed, 1)
    assert.deepEqual(await attendeeIds(sessionId), [first.clientId, joiner.clientId].sort())
    req = await requestRow(requestId)
    assert.equal(req.sessionType, '2on1')
    assert.equal(req.clientId, first.clientId)
    assert.equal(req.coClientId, joiner.clientId)

    // Down again, then up with a named package.
    await expectStatus(await retype(sessionId, { session_type: '1on1' }), 200)
    assert.equal(await sessionsLeft(soloPackage), 10)
    const named = await givePt(one, joiner, '2on1')
    await expectStatus(
      await retype(sessionId, { session_type: '2on1', co_client_id: joiner.clientId, co_client_package_id: named }),
      200,
    )
    assert.equal(await sessionsLeft(named), 9)
    assert.equal(await sessionsLeft(soloPackage), 10)
    assert.equal(await sessionsLeft(firstPackage), 9)
  })

  test("PT-104 a manual session's cancel, a member's seat cancel, a removal and a downgrade each return a package that session Activated to Dormant when in time; a staff cancel inside the window leaves them Activated", async () => {
    // Staff cancel in time: both attendees' packages go back to Dormant.
    const early = await fullPair('Jo Early')
    assert.equal((await pkg(early.firstPackage)).activatedByPtSessionId, early.sessionId)
    await expectStatus(await adminCancel(adminAtOne, early.requestId), 200)
    await assertDormantAgain(early.firstPackage, 10, adminAtOne)
    await assertDormantAgain(early.secondPackage, 10, adminAtOne)

    // A member's own seat, a removal, a downgrade: each returns the one package.
    const seat = await fullPair('Jo Seat')
    await expectStatus(await memberCancel(seat.second, seat.requestId), 200)
    await assertDormantAgain(seat.secondPackage, 10, null)
    assert.ok((await pkg(seat.firstPackage)).expiresAt, "the other attendee's package keeps running")

    const removal = await fullPair('Jo Removed')
    await expectStatus(await adminRemoveMember(adminAtOne, removal.sessionId, removal.first.clientId), 200)
    await assertDormantAgain(removal.firstPackage, 10, adminAtOne)

    const downgrade = await fullPair('Jo Downgraded')
    await expectStatus(await retype(downgrade.sessionId, { session_type: '1on1' }), 200)
    await assertDormantAgain(downgrade.secondPackage, 10, adminAtOne)
    assert.ok((await pkg(downgrade.firstPackage)).expiresAt)

    // Staff cancel inside the window: refunded, still Activated.
    const late = await fullPair('Jo Late', { startsAt: near() })
    const firstUntil = (await pkg(late.firstPackage)).expiresAt!
    await expectStatus(await adminCancel(adminAtOne, late.requestId), 200)
    const kept = await pkg(late.firstPackage)
    assert.equal(kept.expiresAt?.getTime(), firstUntil.getTime())
    assert.equal(kept.creditsOrSessionsRemaining, 10)
    assert.ok((await pkg(late.secondPackage)).expiresAt)
    assert.equal((await reversalsOf(late.firstPackage)).length, 0)
    const [cancellation] = await cancellationsOf(late.first)
    assert.equal(cancellation!.wasWithinWindow, false)
  })

  // ── The member's Cancelled tab ────────────────────────────────────

  /** What the Cancelled tab says of one request: when (as a number), who, whether it expired. */
  const ended = (r: any) => ({ cancelled_by: r.cancelled_by, expired: r.expired, refund_outcome: r.refund_outcome })
  const at = (r: any) => new Date(r.cancelled_at).getTime()
  const justNow = (r: any, before: number) =>
    assert.ok(at(r) >= before - 1000 && at(r) <= Date.now() + 1000, `cancelled_at ${r.cancelled_at} is the cancel`)

  test('ACC-36 /me/pt-sessions says when and by whom each request was cancelled: withdrawn, cancelled by the studio, expired, and a scheduled 2on1 the host or the studio cancelled', async () => {
    const before = Date.now()
    const ren = await member(one, 'Ren Ended')
    const rio = await member(one, 'Rio Pal')
    const solo = await givePt(one, ren, '1on1')
    const pair = await givePt(one, ren, '2on1')
    const withPartner = { sessionType: '2on1' as const, clientPackageId: pair, partner: { kind: 'existing' as const, coClientId: rio.clientId } }

    const live = await requestOk(one, ren, { sessionType: '1on1', clientPackageId: solo })
    const withdrawn = await requestOk(one, ren, { sessionType: '1on1', clientPackageId: solo })
    await expectStatus(await memberCancel(ren, withdrawn), 200)
    const studioPending = await requestOk(one, ren, { sessionType: '1on1', clientPackageId: solo })
    await expectStatus(await adminCancel(adminAtOne, studioPending), 200)
    const lapsing = await requestOk(one, ren, withPartner)
    await harness.db
      .update(schema.ptRequests)
      .set({ expiresAt: new Date(Date.now() - MINUTE) })
      .where(eq(schema.ptRequests.id, lapsing))
    const { withTenant } = await import('../db')
    const { expireStaleSessions } = await import('../services/pt-sessions/cancel')
    await withTenant(one.id, () => expireStaleSessions())
    const hostCancelled = await requestOk(one, ren, withPartner)
    await scheduled(hostCancelled)
    await expectStatus(await memberCancel(ren, hostCancelled), 200)
    const studioCancelled = await requestOk(one, ren, withPartner)
    await scheduled(studioCancelled)
    await expectStatus(await adminCancel(adminAtOne, studioCancelled), 200)

    const mine = new Map((await myRequests(ren)).map(r => [r.id, r]))
    assert.deepEqual(
      { cancelled_at: mine.get(live).cancelled_at, cancelled_by: mine.get(live).cancelled_by, expired: mine.get(live).expired },
      { cancelled_at: null, cancelled_by: null, expired: false },
      'a live request has no cancellation',
    )
    assert.deepEqual(ended(mine.get(withdrawn)), { cancelled_by: 'member', expired: false, refund_outcome: 'session_returned' })
    assert.deepEqual(ended(mine.get(studioPending)), { cancelled_by: 'studio', expired: false, refund_outcome: 'session_returned' })
    // Nobody cancelled it: it expired unscheduled.
    assert.deepEqual(ended(mine.get(lapsing)), { cancelled_by: null, expired: true, refund_outcome: 'session_returned' })
    assert.deepEqual(ended(mine.get(hostCancelled)), { cancelled_by: 'member', expired: false, refund_outcome: 'session_returned' })
    assert.deepEqual(ended(mine.get(studioCancelled)), { cancelled_by: 'studio', expired: false, refund_outcome: 'session_returned' })
    for (const id of [withdrawn, studioPending, lapsing, hostCancelled, studioCancelled]) justNow(mine.get(id), before)

    // The partner reads the same cancels: the host's own is the host's, not theirs.
    const theirs = new Map((await myRequests(rio)).map(r => [r.id, r]))
    // The debit was the host's: the partner had nothing to get back.
    assert.deepEqual(ended(theirs.get(hostCancelled)), { cancelled_by: 'host', expired: false, refund_outcome: 'n_a' })
    assert.deepEqual(ended(theirs.get(studioCancelled)), { cancelled_by: 'studio', expired: false, refund_outcome: 'n_a' })
    assert.deepEqual(ended(theirs.get(lapsing)), { cancelled_by: null, expired: true, refund_outcome: 'n_a' })
    assert.equal(at(theirs.get(hostCancelled)), at(mine.get(hostCancelled)))

    // Each card's lines come from the shared cancellation summary, as sent.
    const lines = (r: any) => [r.who_line, r.outcome_line]
    assert.deepEqual(lines(mine.get(live)), [null, null])
    assert.deepEqual(lines(mine.get(withdrawn)), ['You cancelled', 'Request cancelled · session returned'])
    assert.deepEqual(lines(mine.get(studioPending)), ['Cancelled', 'Cancelled by the studio · session returned'])
    assert.deepEqual(lines(mine.get(lapsing)), ['Expired', 'Request expired · 2 sessions returned'])
    assert.deepEqual(lines(mine.get(hostCancelled)), ['You cancelled', '2 sessions returned'])
    assert.deepEqual(lines(mine.get(studioCancelled)), ['Cancelled', 'Cancelled by the studio · 2 sessions returned'])
    assert.deepEqual(lines(theirs.get(hostCancelled)), ['Cancelled', 'Cancelled by the host'])
    assert.deepEqual(lines(theirs.get(studioCancelled)), ['Cancelled', 'Cancelled by the studio'])
    assert.deepEqual(lines(theirs.get(lapsing)), ['Expired', 'Request expired'])
  })

  test('ACC-37 a member who leaves, or is removed from, a manual 2on1 still finds their seat on /me/pt-sessions as cancelled, with when and by whom; the one who stays sees it scheduled', async () => {
    const before = Date.now()
    const left = await fullPair('Ola Leaves')
    await expectStatus(await memberCancel(left.first, left.requestId), 200)
    const removed = await fullPair('Pia Removed')
    await expectStatus(await adminRemoveMember(adminAtOne, removed.sessionId, removed.first.clientId), 200)

    for (const [pair, by] of [
      [left, 'member'],
      [removed, 'studio'],
    ] as const) {
      const gone = (await myRequests(pair.first)).filter(r => r.id === pair.requestId)
      assert.equal(gone.length, 1, 'the seat they left is still theirs to read, once')
      assert.equal(gone[0].status, 'cancelled_after_scheduled')
      assert.deepEqual(ended(gone[0]), { cancelled_by: by, expired: false, refund_outcome: 'session_returned' })
      justNow(gone[0], before)
      assert.ok(gone[0].session, 'with the session it was on')

      const stays = (await myRequests(pair.second)).filter(r => r.id === pair.requestId)
      assert.equal(stays.length, 1)
      assert.equal(stays[0].status, 'scheduled')
      assert.equal(stays[0].cancelled_at, null)
    }
  })

  test('ACC-66 the only member of a manual session staff free a seat on reads it as cancelled, not as a session still ahead, then or once its time has passed', async () => {
    const uma = await member(one, 'Uma Alone')
    await givePt(one, uma, '1on1')
    const { requestId, sessionId } = await manualSession(await adminManual(adminAtOne, [{ client_id: uma.clientId }]))
    const read = async () => {
      const rows = (await myRequests(uma)).filter(r => r.id === requestId)
      assert.equal(rows.length, 1)
      return rows[0]
    }
    assert.equal((await read()).status, 'scheduled')

    await expectStatus(await adminRemoveMember(adminAtOne, sessionId, uma.clientId), 200)
    const gone = await read()
    assert.equal(gone.status, 'cancelled_after_scheduled')
    assert.deepEqual(ended(gone), { cancelled_by: 'studio', expired: false, refund_outcome: 'session_returned' })

    // The completion job closes the empty session's request; she did not attend it.
    await harness.db.update(schema.ptRequests).set({ status: 'attended' }).where(eq(schema.ptRequests.id, requestId))
    assert.equal((await read()).status, 'cancelled_after_scheduled')
  })

  test('ACC-66 a 2on1 partner whose own booking was cancelled reads it as cancelled while the host still has the session, and seated again reads it as theirs', async () => {
    const { first, second, requestId, sessionId } = await fullPair('Vic Pair')
    const seat = (await bookingsOn(sessionId)).find(b => b.clientId === second.clientId)
    await expectStatus(await adminRemoveMember(adminAtOne, sessionId, second.clientId), 200)
    assert.ok(seat)
    const statusFor = async (who: Member) => (await myRequests(who)).find(r => r.id === requestId)?.status
    assert.equal(await statusFor(second), 'cancelled_after_scheduled')
    assert.equal(await statusFor(first), 'scheduled')

    await expectStatus(await adminAddMember(adminAtOne, sessionId, { client_id: second.clientId }), 201)
    assert.equal(await statusFor(second), 'scheduled')

    // A partner on a member's own request, who pays nothing, leaves by their booking.
    const host = await member(one, 'Wyn Host')
    const guest = await member(one, 'Xia Guest')
    const packageId = await givePt(one, host, '2on1')
    const shared = await requestOk(one, host, {
      sessionType: '2on1',
      clientPackageId: packageId,
      partner: { kind: 'existing', coClientId: guest.clientId },
    })
    const theirs = (await bookingsOn(await scheduled(shared))).find(b => b.clientId === guest.clientId)
    await expectStatus(
      await harness.app.request(`/api/v1/me/bookings/${theirs!.id}`, { method: 'DELETE', headers: guest.headers }),
      200,
    )
    const left = (await myRequests(guest)).find(r => r.id === shared)
    assert.equal(left.status, 'cancelled_after_scheduled')
    assert.deepEqual(ended(left), { cancelled_by: 'member', expired: false, refund_outcome: 'n_a' })
    assert.equal((await myRequests(host)).find(r => r.id === shared).status, 'scheduled')
  })

  // ── The session detail page's read ────────────────────────────────

  const adminDetail = (by: Staff, sessionId: string) =>
    harness.app.request(`/api/v1/portal/admin/schedule/pt/${sessionId}`, { headers: by.headers })
  const instructorDetail = (by: Staff, sessionId: string) =>
    harness.app.request(`/api/v1/portal/instructor/sessions/pt/${sessionId}/roster`, { headers: by.headers })

  test("PT-108 a session's detail says whether it is manual and, per attendee, the package paying their seat with its sessions left; a removed member leaves it, and one added back is listed once", async () => {
    const { first, second, firstPackage, secondPackage, sessionId } = await fullPair('Kai Detail')

    let d = await expectStatus(await adminDetail(adminAtOne, sessionId), 200)
    assert.equal(d.origin, 'portal')
    const seatOf = (who: Member) => d.clients.find((cl: any) => cl.id === who.clientId)
    assert.equal(seatOf(first).package.id, firstPackage)
    assert.equal(seatOf(first).package.sessions_left, 9)
    assert.ok(seatOf(first).package.name)
    assert.equal(seatOf(second).package.id, secondPackage)
    assert.equal(seatOf(first).is_requester, true)
    assert.equal(seatOf(second).is_requester, false)

    await expectStatus(await adminRemoveMember(adminAtOne, sessionId, first.clientId), 200)
    d = await expectStatus(await adminDetail(adminAtOne, sessionId), 200)
    assert.deepEqual(d.clients.map((cl: any) => cl.id), [second.clientId])
    assert.equal(seatOf(second).is_requester, true, 'the request follows who is booked')

    await expectStatus(await adminAddMember(adminAtOne, sessionId, { client_id: first.clientId }), 201)
    d = await expectStatus(await adminDetail(adminAtOne, sessionId), 200)
    assert.deepEqual(d.clients.map((cl: any) => cl.id).sort(), [first.clientId, second.clientId].sort())
    assert.equal(seatOf(first).package.sessions_left, 9, 'the confirmed seat, not the cancelled one')
    assert.equal(seatOf(first).check_in_state, 'pending')

    const lea = await member(one, 'Lea Requested')
    const leaPackage = await givePt(one, lea, '1on1')
    const requestSession = await scheduled(await requestOk(one, lea, { sessionType: '1on1', clientPackageId: leaPackage }))
    const fromMember = await expectStatus(await adminDetail(adminAtOne, requestSession), 200)
    assert.equal(fromMember.origin, 'member')
    assert.equal(fromMember.clients[0].package.id, leaPackage)
  })

  test("PT-109 an instructor reads a private session they run, with no pay, and is refused another coach's or another studio's", async () => {
    const { first, firstPackage, sessionId } = await fullPair('Max Own')

    const d = await expectStatus(await instructorDetail(coachA, sessionId), 200)
    assert.equal(d.id, sessionId)
    assert.equal(d.origin, 'portal')
    assert.equal(d.session_type, '2on1')
    assert.ok(d.pt_request_id)
    assert.equal(d.clients.find((cl: any) => cl.id === first.clientId).package.id, firstPackage)
    assert.equal('instructor_pay_sgd' in d, false)

    const notYours = await expectStatus(await instructorDetail(coachB, sessionId), 403)
    assert.equal(notYours.error, 'not_your_session')
    const away = await expectStatus(await adminDetail(adminAtTwo, sessionId), 404)
    assert.equal(away.error, 'pt_session_not_found')
  })

  // ── The packages a member could pay a seat with ───────────────────

  const candidates = (path: string, by: Staff, query: Record<string, string>) =>
    harness.app.request(`${path}?${new URLSearchParams(query)}`, { headers: by.headers })
  const adminCandidates = (by: Staff, query: Record<string, string>) =>
    candidates('/api/v1/portal/admin/pt-sessions/seat-candidates', by, query)
  const instructorCandidates = (by: Staff, query: Record<string, string>) =>
    candidates('/api/v1/portal/instructor/pt-requests/seat-candidates', by, query)

  test('PT-91 the candidate read lists every PT package the member holds in Default-payer order, each with whether it can pay and why not or what it warns, and a Dormant one\'s end date', async () => {
    const eli = await member(one, 'Eli Candidates')
    const dormant = await givePt(one, eli, '1on1')
    const runningLate = await givePt(one, eli, '1on1')
    const runningSoon = await givePt(one, eli, '1on1')
    const otherType = await givePt(one, eli, '2on1')
    const empty = await givePt(one, eli, '1on1', { sessions: 0 })
    const boundToB = await givePt(one, eli, '1on1', { boundTo: coachB })
    await giveClassCredits(one, eli)
    const set = (id: string, expiresAt: Date) =>
      harness.db.update(schema.clientPackages).set({ expiresAt }).where(eq(schema.clientPackages.id, id))
    await set(runningLate, new Date(Date.now() + 60 * DAY))
    await set(runningSoon, new Date(Date.now() + 20 * DAY))
    await set(otherType, new Date(Date.now() + 5 * DAY))

    const beforeRead = Date.now()
    const res = await expectStatus(
      await adminCandidates(adminAtOne, { client_id: eli.clientId, session_type: '1on1', instructor_id: coachA.staffId }),
      200,
    )
    const ids: string[] = res.packages.map((p: any) => p.id)
    assert.equal(ids.length, 6, 'every PT package, and no class package')
    // The session's type first, running before Dormant, soonest-ending first.
    assert.deepEqual(ids.slice(0, 2), [runningSoon, runningLate])
    assert.equal(ids.at(-1), otherType)
    assert.equal(res.default_client_package_id, runningSoon)

    const byId = new Map<string, any>(res.packages.map((p: any) => [p.id, p]))
    const soon = byId.get(runningSoon)
    assert.equal(soon.eligible, true)
    assert.equal(soon.reason, null)
    assert.deepEqual(soon.warnings, [])
    assert.equal(soon.session_type, '1on1')
    assert.equal(soon.sessions_left, 10)
    assert.equal(new Date(soon.expires_at).getTime() > Date.now(), true)
    assert.equal(soon.activation_end_if_picked, null, 'a running package has its end date already')
    assert.equal(typeof soon.name, 'string')

    const dorm = byId.get(dormant)
    assert.equal(dorm.eligible, true)
    assert.equal(dorm.expires_at, null)
    const validityDays = (await pkg(dormant)).validityDays!
    assert.ok(withinMinutes(new Date(dorm.activation_end_if_picked), beforeRead + validityDays * DAY))

    assert.equal(byId.get(empty).eligible, false)
    assert.equal(byId.get(empty).reason, 'insufficient_pt_credit')
    assert.equal(byId.get(empty).activation_end_if_picked, null)

    assert.equal(byId.get(otherType).eligible, true)
    assert.deepEqual(byId.get(otherType).warnings, ['session_type_mismatch'])

    const bound = byId.get(boundToB)
    assert.equal(bound.eligible, true)
    assert.deepEqual(bound.warnings, ['bound_to_other_instructor'])
    assert.equal(bound.bound_instructor.id, coachB.staffId)

    // A member holding no PT package: an empty list and no Default payer.
    const fin = await member(one, 'Fin Nothing')
    const nothing = await expectStatus(
      await adminCandidates(adminAtOne, { client_id: fin.clientId, session_type: '1on1', instructor_id: coachA.staffId }),
      200,
    )
    assert.deepEqual(nothing, { default_client_package_id: null, packages: [] })

    // Nothing was spent or started by reading.
    assert.equal(await sessionsLeft(runningSoon), 10)
    assert.equal((await pkg(dormant)).expiresAt, null)
  })

  test('PT-92 an instructor\'s candidate read judges a package bound to another coach as a refusal, against their own sessions whatever instructor they name', async () => {
    const gus = await member(one, 'Gus Bound')
    const boundToB = await givePt(one, gus, '1on1', { boundTo: coachB })
    const boundToA = await givePt(one, gus, '1on1', { boundTo: coachA })

    const res = await expectStatus(
      await instructorCandidates(coachA, { client_id: gus.clientId, session_type: '1on1', instructor_id: coachB.staffId }),
      200,
    )
    const byId = new Map<string, any>(res.packages.map((p: any) => [p.id, p]))
    assert.equal(byId.get(boundToB).eligible, false)
    assert.equal(byId.get(boundToB).reason, 'bound_to_other_instructor')
    assert.equal(byId.get(boundToA).eligible, true)
    assert.deepEqual(byId.get(boundToA).warnings, [])
    assert.equal(res.default_client_package_id, boundToA)

    // The admin, asking about coach A's session, is only warned.
    const asAdmin = await expectStatus(
      await adminCandidates(adminAtOne, { client_id: gus.clientId, session_type: '1on1', instructor_id: coachA.staffId }),
      200,
    )
    const adminView = asAdmin.packages.find((p: any) => p.id === boundToB)
    assert.equal(adminView.eligible, true)
    assert.deepEqual(adminView.warnings, ['bound_to_other_instructor'])
  })

  test('PT-93 the candidate read finds no member of another studio, or a deleted one, and refuses a blocked one as adding them would', async () => {
    const stopped = await member(one, 'Hal Blocked')
    await givePt(one, stopped, '1on1')
    await harness.db.update(schema.clients).set({ status: 'suspended' }).where(eq(schema.clients.id, stopped.clientId))
    const blocked = await expectStatus(
      await adminCandidates(adminAtOne, { client_id: stopped.clientId, session_type: '1on1', instructor_id: coachA.staffId }),
      409,
    )
    assert.equal(blocked.error, 'client_blocked')

    const away = await member(two, 'Hal Away')
    await givePt(two, away, '1on1')
    const gone = await member(one, 'Hal Gone')
    await givePt(one, gone, '1on1')
    await harness.db.update(schema.clients).set({ deletedAt: new Date() }).where(eq(schema.clients.id, gone.clientId))

    for (const who of [away, gone]) {
      const admin = await expectStatus(
        await adminCandidates(adminAtOne, { client_id: who.clientId, session_type: '1on1', instructor_id: coachA.staffId }),
        404,
      )
      assert.equal(admin.error, 'client_not_found')
      const coach = await expectStatus(
        await instructorCandidates(coachA, { client_id: who.clientId, session_type: '1on1' }),
        404,
      )
      assert.equal(coach.error, 'client_not_found')
    }
  })

  // ── A seat's package must run until the session ────────

  test('PT-156 a manual seat naming no package passes over a package that ends before the session and is paid by the next that runs until it; with none that does it is refused with the first one\'s end', async () => {
    const ivo = await member(one, 'Ivo Fall Through')
    const running = await givePt(one, ivo, '1on1')
    const dormant = await givePt(one, ivo, '1on1')
    const startsAt = far()
    await setExpiry(running, new Date(startsAt.getTime() - MINUTE))

    const { sessionId } = await manualSession(await adminManual(adminAtOne, [{ client_id: ivo.clientId }], { startsAt }))
    assert.equal(await sessionsLeft(running), 10)
    assert.equal(await sessionsLeft(dormant), 9)
    assert.equal((await pkg(dormant)).activatedByPtSessionId, sessionId)

    const { sessionId: pairId } = await openPair('Ivy Fall Through')
    const ivy = await member(one, 'Ivy Partner')
    const ivyRunning = await givePt(one, ivy, '1on1')
    const ivyDormant = await givePt(one, ivy, '1on1')
    const pairStart = (await sessionRow(pairId)).startsAt
    await setExpiry(ivyRunning, new Date(pairStart.getTime() - MINUTE))
    await expectStatus(await adminAddMember(adminAtOne, pairId, { client_id: ivy.clientId, override: true }), 201)
    assert.equal(await sessionsLeft(ivyRunning), 10)
    assert.equal(await sessionsLeft(ivyDormant), 9)

    const ole = await member(one, 'Ole Nothing Covers')
    const oleRunning = await givePt(one, ole, '1on1')
    const oleDormant = await givePt(one, ole, '1on1')
    const late = far()
    await setExpiry(oleRunning, new Date(late.getTime() - 2 * MINUTE))
    await setValidityDays(oleDormant, 1)
    const sessionsBefore = await ptSessionCount()
    assertPastExpiry(
      await expectStatus(await adminManual(adminAtOne, [{ client_id: ole.clientId }], { startsAt: late }), 409),
      late.getTime() - 2 * MINUTE,
    )
    assert.equal(await ptSessionCount(), sessionsBefore)
    assert.equal(await sessionsLeft(oleRunning), 10)
    assert.equal((await pkg(oleDormant)).expiresAt, null)
  })

  test('PT-157 the candidate read for a chosen start greys a package that ends before it, running or Dormant, with its end and the reason, and the Default payer is the first that runs until it', async () => {
    const pia = await member(one, 'Pia Dated Candidates')
    const running = await givePt(one, pia, '1on1')
    const shortDormant = await givePt(one, pia, '1on1')
    const longDormant = await givePt(one, pia, '1on1')
    const startsAt = new Date(Date.now() + 4 * DAY)
    await setExpiry(running, new Date(startsAt.getTime() - MINUTE))
    await setValidityDays(shortDormant, 3)

    const beforeRead = Date.now()
    for (const read of [
      () =>
        adminCandidates(adminAtOne, {
          client_id: pia.clientId,
          session_type: '1on1',
          instructor_id: coachA.staffId,
          starts_at: startsAt.toISOString(),
        }),
      () => instructorCandidates(coachA, { client_id: pia.clientId, session_type: '1on1', starts_at: startsAt.toISOString() }),
    ]) {
      const res = await expectStatus(await read(), 200)
      const byId = new Map<string, any>(res.packages.map((p: any) => [p.id, p]))
      assert.equal(byId.get(running).eligible, false)
      assert.equal(byId.get(running).reason, 'package_expires_before_session')
      assert.equal(new Date(byId.get(running).expires_at).getTime(), startsAt.getTime() - MINUTE)
      assert.equal(byId.get(shortDormant).eligible, false)
      assert.equal(byId.get(shortDormant).reason, 'package_expires_before_session')
      assert.ok(withinMinutes(new Date(byId.get(shortDormant).activation_end_if_picked), beforeRead + 3 * DAY))
      assert.equal(byId.get(longDormant).eligible, true)
      assert.equal(res.default_client_package_id, longDormant)
    }

    const undated = await expectStatus(
      await adminCandidates(adminAtOne, { client_id: pia.clientId, session_type: '1on1', instructor_id: coachA.staffId }),
      200,
    )
    assert.equal(undated.default_client_package_id, running, 'with no start chosen, the shape alone is judged')
  })

  test('PT-158 a named package that bends the session type and ends before the session is refused for its end at once, never first asked Add anyway', async () => {
    const rex = await member(one, 'Rex Bent And Late')
    const otherType = await givePt(one, rex, '2on1')
    const startsAt = far()
    await setExpiry(otherType, new Date(startsAt.getTime() - MINUTE))
    const sessionsBefore = await ptSessionCount()

    assertPastExpiry(
      await expectStatus(
        await adminManual(adminAtOne, [{ client_id: rex.clientId, client_package_id: otherType }], { startsAt }),
        409,
      ),
      startsAt.getTime() - MINUTE,
    )
    assert.equal(await ptSessionCount(), sessionsBefore)
    assert.equal(await sessionsLeft(otherType), 10)
  })

  test('SCH-38 a private session that is cancelled stays on its Instructor\'s My schedule and the admin timetable, marked cancelled, as a cancelled class does', async () => {
    const sue = await member(one, 'Sue Cancelled Private')
    await givePt(one, sue, '1on1')
    const { requestId, sessionId } = await manualSession(await adminManual(adminAtOne, [{ client_id: sue.clientId }]))
    await expectStatus(await adminCancel(adminAtOne, requestId), 200)

    for (const [path, by] of [
      ['/api/v1/portal/instructor/schedule?type=pt', coachA],
      ['/api/v1/portal/admin/schedule?type=pt', adminAtOne],
    ] as const) {
      const res = await expectStatus(await harness.app.request(path, { headers: by.headers }), 200)
      const entry = (res.entries as any[]).find(e => e.id === sessionId)
      assert.ok(entry, `${path} lists the cancelled private session`)
      assert.equal(entry.kind, 'pt')
      assert.equal(entry.event_state, 'cancelled')
      assert.equal(entry.label, 'Private · Sue')
    }
  })

  test('SCH-98 a private session on My schedule and the admin timetable carries its members’ full names; on the Full studio schedule only the first names in its label', async () => {
    const una = await member(one, 'Una Full Name')
    await givePt(one, una, '1on1')
    const { sessionId } = await manualSession(await adminManual(adminAtOne, [{ client_id: una.clientId }]))
    const read = async (path: string, headers: Record<string, string>) => {
      const res = await expectStatus(await harness.app.request(`/api/v1/portal/${path}?type=pt`, { headers }), 200)
      return (res.entries as any[]).find(e => e.id === sessionId)
    }
    const full = (await harness.db.select().from(schema.clients).where(eq(schema.clients.id, una.clientId)))[0]!.name
    assert.deepEqual((await read('instructor/schedule', coachA.headers)).members, [full])
    assert.deepEqual((await read('admin/schedule', adminAtOne.headers)).members, [full])
    const studio = await read('instructor/schedule/studio', coachA.headers)
    assert.equal('members' in studio, false)
    assert.equal(studio.label, 'Private · Una')
  })

  test('SCH-43 a private session counts the members still booked on it: a cancelled one reads 0 of its places and still names who it was for, and a 2on1 whose partner left reads 1 of 2', async () => {
    const sid = await member(one, 'Sid Count Cancelled')
    const sidPackage = await givePt(one, sid, '1on1')
    const sidRequest = await requestOk(one, sid, { sessionType: '1on1', clientPackageId: sidPackage })
    const cancelled = await scheduled(sidRequest, { instructor: coachA })
    await expectStatus(await adminCancel(adminAtOne, sidRequest), 200)
    const pair = await requestPair('Sol Count Left')
    const seat = (await bookingOf(pair.sessionId, pair.partner))!
    await expectStatus(await adminBookingCancel(seat.id, 'return'), 200)
    assert.equal((await sessionRow(pair.sessionId)).lifecycle, 'active', 'the session goes on without the partner')

    for (const [path, by] of [
      ['/api/v1/portal/instructor/schedule?type=pt', coachA],
      ['/api/v1/portal/admin/schedule?type=pt', adminAtOne],
    ] as const) {
      const res = await expectStatus(await harness.app.request(path, { headers: by.headers }), 200)
      const gone = (res.entries as any[]).find(e => e.id === cancelled)
      assert.ok(gone, `${path} lists the cancelled private session`)
      assert.equal(gone.event_state, 'cancelled', path)
      assert.equal(gone.booked_count, 0, path)
      assert.equal(gone.capacity, 1, path)
      assert.equal(gone.label, 'Private · Sid', path)
      const left = (res.entries as any[]).find(e => e.id === pair.sessionId)
      assert.ok(left, `${path} lists the 2on1`)
      assert.equal(left.booked_count, 1, path)
      assert.equal(left.capacity, 2, path)
      assert.equal(left.label, 'Private · Sol + Sol', path)
    }
  })

  test('SCH-88, PT-193 a private session\'s no-show keeps the place they were booked in: the calendar still counts it, and nobody else is added into it', async () => {
    const shown = await member(one, 'Nia Shown')
    const absent = await member(one, 'Noa Absent')
    const extra = await member(one, 'Ned Extra')
    for (const who of [shown, absent, extra]) await givePt(one, who, '2on1')
    const { sessionId } = await manualSession(
      // Well past the slots `far` hands out, so the other tests keep theirs.
      await adminManual(adminAtOne, [{ client_id: shown.clientId }, { client_id: absent.clientId }], {
        sessionType: '2on1',
        startsAt: new Date(Date.now() + 80 * DAY),
      }),
    )
    await harness.db
      .update(schema.ptSessions)
      .set({ startsAt: new Date(Date.now() - 10 * MINUTE), endsAt: new Date(Date.now() + 50 * MINUTE) })
      .where(eq(schema.ptSessions.id, sessionId))
    const seat = (await bookingOf(sessionId, absent))!
    await expectStatus(
      await harness.app.request(`/api/v1/portal/admin/bookings/${seat.id}/no-show`, { method: 'POST', headers: adminAtOne.headers }),
      200,
    )
    assert.equal((await bookingOf(sessionId, absent))!.state, 'no_show')

    for (const [path, by] of [
      ['/api/v1/portal/instructor/schedule?type=pt', coachA],
      ['/api/v1/portal/admin/schedule?type=pt', adminAtOne],
    ] as const) {
      const res = await expectStatus(await harness.app.request(path, { headers: by.headers }), 200)
      const entry = (res.entries as any[]).find(e => e.id === sessionId)
      assert.equal(entry?.booked_count, 2, path)
      assert.equal(entry.capacity, 2, path)
    }

    const full = await expectStatus(await adminAddMember(adminAtOne, sessionId, { client_id: extra.clientId }), 409)
    assert.equal(full.error, 'session_full')
  })

  test('PKG-46 an Admin setting a package\'s expiry before a live session or class it pays for is refused with the earliest date allowed; a cancelled one no longer holds it', async () => {
    const editExpiry = (who: Member, clientPackageId: string, expiresAt: Date) =>
      harness.app.request(`/api/v1/portal/admin/clients/${who.clientId}/packages/${clientPackageId}/expiry`, {
        method: 'POST',
        headers: { ...adminAtOne.headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ expires_at: expiresAt.toISOString(), reason: 'Desk correction' }),
      })
    function assertStrands(refused: any, earliest: Date) {
      assert.equal(refused.error, 'expiry_before_paid_booking')
      assert.equal(refused.earliest_expires_at, earliest.toISOString())
      assert.match(refused.message, /no earlier than/)
    }

    const tia = await member(one, 'Tia Stranded Session')
    const ptPackage = await givePt(one, tia, '1on1')
    const startsAt = far()
    const { requestId } = await manualSession(
      await adminManual(adminAtOne, [{ client_id: tia.clientId, client_package_id: ptPackage }], { startsAt }),
    )
    const ptEnd = (await pkg(ptPackage)).expiresAt

    assertStrands(await expectStatus(await editExpiry(tia, ptPackage, new Date(startsAt.getTime() - MINUTE)), 409), startsAt)
    assert.equal((await pkg(ptPackage)).expiresAt?.getTime(), ptEnd?.getTime())
    await expectStatus(await editExpiry(tia, ptPackage, startsAt), 200)
    await expectStatus(await adminCancel(adminAtOne, requestId), 200)
    await expectStatus(await editExpiry(tia, ptPackage, new Date(startsAt.getTime() - DAY)), 200)

    const uma = await member(one, 'Uma Stranded Class')
    await giveClassCredits(one, uma)
    const [classPackage] = await harness.db
      .select({ id: schema.clientPackages.id })
      .from(schema.clientPackages)
      .where(and(eq(schema.clientPackages.clientId, uma.clientId), eq(schema.clientPackages.kind, 'credit_bundle')))
    const classStart = new Date(Date.now() + 30 * DAY)
    const [klass] = await harness.db
      .insert(schema.classes)
      .values({
        tenantId: one.id,
        classTypeId: one.classTypeId,
        mainInstructorId: coachB.staffId,
        locationId: one.places[0]!.locationId,
        roomId: one.places[0]!.roomId,
        startsAt: classStart,
        endsAt: new Date(classStart.getTime() + HOUR),
        capacityOnline: 10,
        creditCost: 1,
        createdByStaffId: coachB.staffId,
      })
      .returning({ id: schema.classes.id })
    const booked = await expectStatus(
      await harness.app.request('/api/v1/me/bookings/class', {
        method: 'POST',
        headers: { ...uma.headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ class_id: klass!.id }),
      }),
      201,
    )

    assertStrands(await expectStatus(await editExpiry(uma, classPackage!.id, new Date(Date.now() + 10 * DAY)), 409), classStart)
    await expectStatus(
      await harness.app.request(`/api/v1/me/bookings/${booked.booking_id}`, { method: 'DELETE', headers: uma.headers }),
      200,
    )
    await expectStatus(await editExpiry(uma, classPackage!.id, new Date(Date.now() + 10 * DAY)), 200)
  })

  const editExpiryOf = (who: Member, clientPackageId: string, expiresAt: Date | null) =>
    harness.app.request(`/api/v1/portal/admin/clients/${who.clientId}/packages/${clientPackageId}/expiry`, {
      method: 'POST',
      headers: { ...adminAtOne.headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ expires_at: expiresAt ? expiresAt.toISOString() : null, reason: 'Desk correction' }),
    })

  /** A class at studio one starting at `startsAt`, with room for the member who books it. */
  async function classStartingAt(startsAt: Date): Promise<string> {
    const [klass] = await harness.db
      .insert(schema.classes)
      .values({
        tenantId: one.id,
        classTypeId: one.classTypeId,
        mainInstructorId: coachB.staffId,
        locationId: one.places[0]!.locationId,
        roomId: one.places[0]!.roomId,
        startsAt,
        endsAt: new Date(startsAt.getTime() + HOUR),
        capacityOnline: 10,
        creditCost: 1,
        createdByStaffId: coachB.staffId,
      })
      .returning({ id: schema.classes.id })
    return klass!.id
  }

  const bookClassFor = (who: Member, classId: string) =>
    harness.app.request('/api/v1/me/bookings/class', {
      method: 'POST',
      headers: { ...who.headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ class_id: classId }),
    })

  /** A member holding one Dormant class bundle, the package's id. */
  async function memberWithBundle(name: string): Promise<{ who: Member; packageId: string }> {
    const who = await member(one, name)
    await giveClassCredits(one, who)
    const [bundle] = await harness.db
      .select({ id: schema.clientPackages.id })
      .from(schema.clientPackages)
      .where(and(eq(schema.clientPackages.clientId, who.clientId), eq(schema.clientPackages.kind, 'credit_bundle')))
    return { who, packageId: bundle!.id }
  }

  /** Days out, past what a 3-day package reaches, each session at a time of its own. */
  const beyondThreeDays = () => new Date(Date.now() + 10 * DAY + farSlots++ * 2 * HOUR)

  test('PKG-48 an Admin clearing the expiry of a package that pays for a booking starting past what a fresh Activation reaches is refused with that booking\'s start; once it is cancelled, or when every booking is within reach, clearing returns the package to Dormant', async () => {
    function assertWouldStrand(refused: any, startsAt: Date) {
      assert.equal(refused.error, 'expiry_before_paid_booking')
      assert.equal(refused.earliest_expires_at, startsAt.toISOString())
      assert.match(refused.message, /Dormant/)
      assert.match(refused.message, /no earlier than/)
    }

    // A PT package staff extended by hand, then a manual session past its length.
    const tia = await member(one, 'Tia Cleared Session')
    const ptPackage = await givePt(one, tia, '1on1')
    await setValidityDays(ptPackage, 3)
    await expectStatus(await editExpiryOf(tia, ptPackage, new Date(Date.now() + 30 * DAY)), 200)
    const sessionStart = beyondThreeDays()
    const { requestId } = await manualSession(
      await adminManual(adminAtOne, [{ client_id: tia.clientId, client_package_id: ptPackage }], { startsAt: sessionStart }),
    )
    const extended = (await pkg(ptPackage)).expiresAt
    assert.ok(extended)

    assertWouldStrand(await expectStatus(await editExpiryOf(tia, ptPackage, null), 409), sessionStart)
    assert.equal((await pkg(ptPackage)).expiresAt?.getTime(), extended.getTime())
    await expectStatus(await adminCancel(adminAtOne, requestId), 200)
    await expectStatus(await editExpiryOf(tia, ptPackage, null), 200)
    assert.equal((await pkg(ptPackage)).expiresAt, null)

    // The same for a class bundle and a class booked past its length.
    const { who: uma, packageId: bundle } = await memberWithBundle('Uma Cleared Class')
    await setValidityDays(bundle, 3)
    await expectStatus(await editExpiryOf(uma, bundle, new Date(Date.now() + 30 * DAY)), 200)
    const classStart = beyondThreeDays()
    const booked = await expectStatus(await bookClassFor(uma, await classStartingAt(classStart)), 201)
    const bundleEnd = (await pkg(bundle)).expiresAt
    assert.ok(bundleEnd)

    assertWouldStrand(await expectStatus(await editExpiryOf(uma, bundle, null), 409), classStart)
    assert.equal((await pkg(bundle)).expiresAt?.getTime(), bundleEnd.getTime())
    await expectStatus(
      await harness.app.request(`/api/v1/me/bookings/${booked.booking_id}`, { method: 'DELETE', headers: uma.headers }),
      200,
    )
    await expectStatus(await editExpiryOf(uma, bundle, null), 200)
    assert.equal((await pkg(bundle)).expiresAt, null)

    // Every booking within reach of a fresh Activation: nothing for clearing to strand.
    const vic = await member(one, 'Vic Cleared Within Reach')
    const reachable = await givePt(one, vic, '1on1')
    await manualSession(await adminManual(adminAtOne, [{ client_id: vic.clientId, client_package_id: reachable }], { startsAt: far() }))
    assert.ok((await pkg(reachable)).expiresAt, 'the session Activated the package')
    await expectStatus(await editExpiryOf(vic, reachable, null), 200)
    const cleared = await pkg(reachable)
    assert.equal(cleared.expiresAt, null)
    assert.equal(cleared.active, true, 'a Dormant package is spendable')
  })

  test('PKG-49 an Admin\'s expiry edit and a booking paid by the same package, made at the same moment, never both go through: whichever takes the package first, the other is refused, and no live booking starts past the package\'s end', async () => {
    for (const kind of ['manual session', 'class booking'] as const) {
      for (const order of ['edit first', 'create first'] as const) {
        const label = `${kind}, ${order}`
        const name = `Race ${kind} ${order}`
        const startsAt = beyondThreeDays()
        let who: Member
        let packageId: string
        let create: () => Promise<Response>
        if (kind === 'manual session') {
          who = await member(one, name)
          packageId = await givePt(one, who, '1on1')
          create = async () => adminManual(adminAtOne, [{ client_id: who.clientId, client_package_id: packageId }], { startsAt })
        } else {
          ;({ who, packageId } = await memberWithBundle(name))
          const classId = await classStartingAt(startsAt)
          create = async () => bookClassFor(who, classId)
        }
        const edit = async () => editExpiryOf(who, packageId, new Date(startsAt.getTime() - 5 * DAY))

        const [first, second] = await inFlightTogether(
          harness.db,
          sql`SELECT id FROM client_packages WHERE id = ${packageId}`,
          order === 'edit first' ? [edit, create] : [create, edit],
        )

        const [edited, created] = order === 'edit first' ? [first!, second!] : [second!, first!]
        if (order === 'edit first') {
          await expectStatus(edited, 200)
          const refused = await expectStatus(created, 409)
          assert.equal(
            refused.error,
            kind === 'manual session' ? 'package_expires_before_session' : 'plan_expires_before_class',
            label,
          )
        } else {
          await expectStatus(created, 201)
          assert.equal((await expectStatus(edited, 409)).error, 'expiry_before_paid_booking', label)
        }
        const end = (await pkg(packageId)).expiresAt
        assert.ok(end, label)
        const live = await harness.db
          .select({ id: schema.bookings.id })
          .from(schema.bookings)
          .where(and(eq(schema.bookings.clientPackageId, packageId), eq(schema.bookings.state, 'confirmed')))
        if (order === 'edit first') assert.equal(live.length, 0, label)
        else assert.ok(end >= startsAt, `${label}: the package ends ${end.toISOString()}, after the booking at ${startsAt.toISOString()}`)
      }
    }
  })

  // ── Who may ──────────────────────────────────────────────────────────────

  test('a member, or a staff session on the member app, is refused the staff PT routes; an instructor is refused the admin ones', async () => {
    const gil = await member(one, 'Gil Roles')
    const requestId = await requestOk(one, gil, { sessionType: '1on1', clientPackageId: await givePt(one, gil, '1on1') })

    for (const path of ['/api/v1/portal/admin/pt-sessions', '/api/v1/portal/instructor/pt-requests']) {
      await expectStatus(await harness.app.request(path, { headers: gil.headers }), 401)
    }
    await expectStatus(await adminSchedule(one, gil as unknown as Staff, requestId), 401)
    await expectStatus(await adminCancel(gil as unknown as Staff, requestId), 401)

    await expectStatus(await harness.app.request('/api/v1/portal/admin/pt-sessions', { headers: coachA.headers }), 403)
    await expectStatus(await adminSchedule(one, coachA, requestId), 403)
    await expectStatus(await adminCancel(coachA, requestId), 403)

    // The rest of the admin surface: detail, partner link, session edit.
    const sessionPath = `/api/v1/portal/admin/pt-sessions/sessions/${requestId}`
    const partnerPath = `/api/v1/portal/admin/pt-sessions/${requestId}/link-partner`
    for (const [who, status] of [[gil.headers, 401], [coachA.headers, 403]] as const) {
      await expectStatus(
        await harness.app.request(`/api/v1/portal/admin/pt-sessions/${requestId}`, { headers: who }),
        status,
      )
      await expectStatus(
        await harness.app.request(partnerPath, {
          method: 'POST',
          headers: { ...who, 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: gil.email }),
        }),
        status,
      )
      await expectStatus(
        await harness.app.request(sessionPath, {
          method: 'PATCH',
          headers: { ...who, 'Content-Type': 'application/json' },
          body: JSON.stringify({ session_type: '2on1' }),
        }),
        status,
      )
    }

    // A staff session is nobody on the member app.
    await expectStatus(await harness.app.request('/api/v1/me/pt-sessions', { headers: adminAtOne.headers }), 401)
    await expectStatus(
      await harness.app.request(`/api/v1/me/pt-sessions/partner-lookup?email=${encodeURIComponent(gil.email)}`, {
        headers: adminAtOne.headers,
      }),
      401,
    )
    await expectStatus(await memberCancel({ ...gil, headers: adminAtOne.headers }, requestId), 401)

    const row = await requestRow(requestId)
    assert.equal(row.status, 'pending')
    assert.equal((await sessionsFor(requestId)).length, 0)
  })

  test("TEN-07 another studio's staff and members reach none of this studio's PT requests", async () => {
    const hua = await member(one, 'Hua Home')
    const hex = await member(two, 'Hex Away')
    const coachAtTwo = await staff(two, 'coach-two', 'instructor')
    const packageId = await givePt(one, hua, '1on1')
    const requestId = await requestOk(one, hua, { sessionType: '1on1', clientPackageId: packageId })
    const booked = await requestOk(one, hua, { sessionType: '1on1', clientPackageId: packageId })
    const sessionId = await scheduled(booked)

    // Studio two's instructor: not in their queue, not theirs to schedule or cancel.
    assert.ok(!(await instructorQueue(coachAtTwo)).some(r => r.id === requestId))
    await expectStatus(await instructorSchedule(two, coachAtTwo, requestId), 404)
    await expectStatus(await instructorCancel(coachAtTwo, booked), 404)

    // Studio two's admin cannot link a partner to it, or edit its session.
    await expectStatus(
      await harness.app.request(`/api/v1/portal/admin/pt-sessions/${requestId}/link-partner`, {
        method: 'POST',
        headers: { ...adminAtTwo.headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ client_id: hex.clientId }),
      }),
      404,
    )
    await expectStatus(
      await harness.app.request(`/api/v1/portal/admin/pt-sessions/sessions/${sessionId}`, {
        method: 'PATCH',
        headers: { ...adminAtTwo.headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ starts_at: far().toISOString() }),
      }),
      404,
    )
    const session = await sessionRow(sessionId)
    assert.equal(session.lifecycle, 'active')
    assert.equal((await requestRow(booked)).status, 'scheduled')
    assert.equal((await requestRow(requestId)).coClientId, null)

    // Studio two's admin: not listed, not found, not schedulable, not cancellable.
    assert.ok(!(await adminQueue(adminAtTwo, '?status=all')).some(r => r.id === requestId))
    await expectStatus(
      await harness.app.request(`/api/v1/portal/admin/pt-sessions/${requestId}`, { headers: adminAtTwo.headers }),
      404,
    )
    await expectStatus(await adminSchedule(two, adminAtTwo, requestId, { instructor: adminAtTwo }), 404)
    await expectStatus(await adminCancel(adminAtTwo, requestId), 404)

    // Studio two's member: cannot cancel it, cannot spend the package.
    await expectStatus(await memberCancel(hex, requestId), 404)
    await expectStatus(await submit(two, hex, { sessionType: '1on1', clientPackageId: packageId }), 404)
    assert.ok(!(await myRequests(hex)).some(r => r.id === requestId))

    // Studio two's session carried to studio one's hostname is refused outright.
    const hexAtOne = {
      ...hex,
      headers: { ...hex.headers, 'X-Tenant-Slug': one.slug, Origin: frontendOrigin('client', one) },
    }
    await expectStatus(await memberCancel(hexAtOne, requestId), 401)
    const adminTwoAtOne = {
      ...adminAtTwo,
      headers: { ...adminAtTwo.headers, 'X-Tenant-Slug': one.slug, Origin: frontendOrigin('staff', one) },
    }
    await expectStatus(await adminCancel(adminTwoAtOne, requestId), 401)

    assert.equal((await requestRow(requestId)).status, 'pending')
    assert.equal((await sessionsFor(requestId)).length, 0)
    assert.equal((await sessionRow(sessionId)).startsAt.getTime(), session.startsAt.getTime())
    assert.equal(await sessionsLeft(packageId), 8)
  })

  // ── The member's "approved" celebration ──────────────────────────────────

  async function approvals(who: Member): Promise<any[]> {
    const res = await expectStatus(await harness.app.request('/api/v1/me/approvals', { headers: who.headers }), 200)
    return res.approvals
  }
  const markSeen = (who: Member, kind: string, requestId: string) =>
    harness.app.request(`/api/v1/me/approvals/${kind}/${requestId}/seen`, { method: 'POST', headers: who.headers })

  test('PT-114 a scheduled request is the requester’s to celebrate once: listed with its session until they mark it seen, never for the partner or another member', async () => {
    const ivy = await member(one, 'Ivy Approved')
    const jon = await member(one, 'Jon Partner')
    const packageId = await givePt(one, ivy, '2on1')
    const requestId = await requestOk(one, ivy, {
      sessionType: '2on1',
      clientPackageId: packageId,
      partner: { kind: 'existing', coClientId: jon.clientId },
    })
    assert.deepEqual(await approvals(ivy), [], 'a pending request is not yet approved')

    const startsAt = far()
    await scheduled(requestId, { startsAt })
    assert.equal((await requestRow(requestId)).approvalUnseen, true)

    const [approval, ...rest] = await approvals(ivy)
    assert.deepEqual(rest, [])
    assert.equal(approval.kind, 'pt')
    assert.equal(approval.id, requestId)
    assert.equal(approval.session_type, '2on1')
    assert.equal(new Date(approval.starts_at).getTime(), startsAt.getTime())
    assert.equal(new Date(approval.ends_at).getTime(), startsAt.getTime() + HOUR)
    assert.ok(approval.title, 'names what was approved')
    assert.ok(approval.location_name, 'names where')
    assert.ok(approval.instructor_name, 'names who')
    assert.ok(approval.approved_at)
    assert.deepEqual(await approvals(jon), [], 'the partner did not ask, so has nothing approved')

    // Someone else marking it seen changes nothing; the requester's own mark clears it, and again is harmless.
    await expectStatus(await markSeen(jon, 'pt', requestId), 204)
    assert.equal((await approvals(ivy)).length, 1)
    await expectStatus(await markSeen(ivy, 'pt', requestId), 204)
    assert.deepEqual(await approvals(ivy), [])
    await expectStatus(await markSeen(ivy, 'pt', requestId), 204)
    assert.equal((await requestRow(requestId)).approvalUnseen, false)
    assert.equal((await requestRow(requestId)).status, 'scheduled', 'seeing it changes nothing else')

    await expectStatus(await markSeen(ivy, 'workshop', requestId), 400)
    await expectStatus(await markSeen(ivy, 'pt', 'not-a-uuid'), 400)
  })

  test('PT-115 nothing is celebrated for a scheduled request since cancelled, nor for a manual session staff made', async () => {
    const kit = await member(one, 'Kit Cancelled')
    const packageId = await givePt(one, kit, '1on1')
    const requestId = await requestOk(one, kit, { sessionType: '1on1', clientPackageId: packageId })
    await scheduled(requestId)
    assert.equal((await approvals(kit)).length, 1)
    await expectStatus(await adminCancel(adminAtOne, requestId), 200)
    assert.deepEqual(await approvals(kit), [], 'a cancelled session has nothing to celebrate')

    const lou = await member(one, 'Lou Manual')
    await givePt(one, lou, '1on1')
    const { requestId: manualId } = await manualSession(await adminManual(adminAtOne, [{ client_id: lou.clientId }]))
    assert.equal((await requestRow(manualId)).approvalUnseen, false)
    assert.deepEqual(await approvals(lou), [], 'the member asked for nothing, so nothing was approved')
  })

  test('an approval is celebrated until its session starts on the app clock, and not after', async () => {
    const max = await member(one, 'Max Late Look')
    const packageId = await givePt(one, max, '1on1')
    const requestId = await requestOk(one, max, { sessionType: '1on1', clientPackageId: packageId })
    const startsAt = far()
    await scheduled(requestId, { startsAt })
    try {
      harness.clock.set(new Date(startsAt.getTime() - 1))
      assert.deepEqual((await approvals(max)).map(a => a.id), [requestId])
      harness.clock.set(startsAt)
      assert.deepEqual(await approvals(max), [], 'a session already under way has nothing left to celebrate')
    } finally {
      harness.clock.reset()
    }
    assert.equal((await requestRow(requestId)).approvalUnseen, true, 'reading it marks nothing seen')
  })

  // ── The admin profile's Cancelled tab ────────────────────────────

  const profileOf = async (who: Member) =>
    expectStatus(
      await harness.app.request(`/api/v1/portal/admin/clients/${who.clientId}`, { headers: adminAtOne.headers }),
      200,
    )

  test('CUS-22 a private session request withdrawn, cancelled by staff or expired while pending, and a scheduled session its instructor cancelled, are each on the profile’s cancelled list at once, newest first, with who cancelled and the session returned', async () => {
    const mo = await member(one, 'Mo Profile')
    const packageId = await givePt(one, mo, '1on1')

    const withdrawn = await requestOk(one, mo, { sessionType: '1on1', clientPackageId: packageId })
    await expectStatus(await memberCancel(mo, withdrawn), 200)
    const byAdmin = await requestOk(one, mo, { sessionType: '1on1', clientPackageId: packageId })
    await expectStatus(await adminCancel(adminAtOne, byAdmin), 200)
    const lapsing = await requestOk(one, mo, { sessionType: '1on1', clientPackageId: packageId })
    await harness.db
      .update(schema.ptRequests)
      .set({ expiresAt: new Date(Date.now() - MINUTE) })
      .where(eq(schema.ptRequests.id, lapsing))
    const { withTenant } = await import('../db')
    const { expireStaleSessions } = await import('../services/pt-sessions/cancel')
    await withTenant(one.id, () => expireStaleSessions())
    const booked = await requestOk(one, mo, { sessionType: '1on1', clientPackageId: packageId })
    const [booking] = await bookingsOn(await scheduled(booked))
    await expectStatus(await instructorCancel(coachA, booked), 200)

    const profile = await profileOf(mo)
    assert.deepEqual(profile.upcoming_bookings, [])
    assert.deepEqual(profile.past_bookings, [])
    assert.deepEqual(
      profile.cancelled_bookings.map((b: any) => [
        b.booking_id,
        b.pt_request_id,
        b.kind,
        b.session_type,
        b.cancelled_by,
        b.cancelled_by_name,
        b.late,
        b.outcome,
        b.credits_used,
      ]),
      [
        [booking!.id, null, 'pt', '1on1', 'staff', 'coach-a', false, 'credit_returned', 1],
        [null, lapsing, 'pt', '1on1', 'automatic', null, false, 'credit_returned', 1],
        [null, byAdmin, 'pt', '1on1', 'staff', 'pt-admin', false, 'credit_returned', 1],
        [null, withdrawn, 'pt', '1on1', 'member', null, false, 'credit_returned', 1],
      ],
    )
    for (const b of profile.cancelled_bookings) assert.ok(b.cancelled_at, 'each says when')
    assert.equal(await sessionsLeft(packageId), 10, 'every session came back')
  })

  test('CUS-23 a private session cancelled with its session kept is on the cancelled list as kept, and is not counted as a Late cancel', async () => {
    const ned = await member(one, 'Ned Kept')
    const packageId = await givePt(one, ned, '1on1')
    const [booking] = await bookingsOn(await scheduled(await requestOk(one, ned, { sessionType: '1on1', clientPackageId: packageId })))
    await expectStatus(
      await harness.app.request(`/api/v1/portal/admin/bookings/${booking!.id}/cancel`, {
        method: 'POST',
        headers: { ...adminAtOne.headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ credit: 'keep' }),
      }),
      200,
    )
    const [row] = await harness.db.select().from(schema.bookings).where(eq(schema.bookings.id, booking!.id))
    assert.equal(row!.refundOutcome, 'forfeited')

    const profile = await profileOf(ned)
    assert.deepEqual(
      profile.cancelled_bookings.map((b: any) => [b.booking_id, b.cancelled_by, b.cancelled_by_name, b.outcome]),
      [[booking!.id, 'staff', 'pt-admin', 'credit_kept']],
    )
    assert.equal(profile.attendance.late_cancels, 0)
  })

  test('PKG-42 a member cancelling a pending request on a Complimentary Package while an Admin removes it: both go through, and the package is gone', async () => {
    const ivo = await member(one, 'Ivo Racing')
    const comp = await giveComp(ivo)
    const requests = [
      await requestOk(one, ivo, { sessionType: '1on1', clientPackageId: comp }),
      await requestOk(one, ivo, {
        sessionType: '1on1',
        clientPackageId: comp,
        slots: [{ proposedDate, startTime: '11:00', endTime: '12:00' }],
      }),
    ]
    const ids = sql.join(requests.map(id => sql`${id}`), sql`, `)
    const requestsNobodyHolds = async (holder: Holder) => {
      await holder.execute(sql`SAVEPOINT probe`)
      const free = await holder.execute<{ id: string }>(
        sql`SELECT id FROM pt_requests WHERE id IN (${ids}) ORDER BY id FOR KEY SHARE SKIP LOCKED`,
      )
      await holder.execute(sql`ROLLBACK TO SAVEPOINT probe`)
      return free.map(r => r.id)
    }

    const [removed, cancelled] = await inFlightTogether(harness.db, sql`SELECT id FROM clients WHERE id = ${ivo.clientId}`, [
      () =>
        harness.app.request(`/api/v1/portal/admin/clients/${ivo.clientId}/packages/${comp}/remove`, {
          method: 'POST',
          headers: { ...adminAtOne.headers, 'Content-Type': 'application/json' },
          body: JSON.stringify({ reason: 'Given to the wrong member' }),
        }),
      async holder => memberCancel(ivo, (await requestsNobodyHolds(holder))[0] ?? requests[1]!),
    ])

    await expectStatus(removed!, 200)
    await expectStatus(cancelled!, 200)
    const left = await harness.db.select().from(schema.clientPackages).where(eq(schema.clientPackages.id, comp))
    assert.deepEqual(left, [], 'the package is removed')
    const statuses = await harness.db
      .select({ status: schema.ptRequests.status })
      .from(schema.ptRequests)
      .where(sql`${schema.ptRequests.id} IN (${ids})`)
    assert.deepEqual(statuses.map(r => r.status), ['cancelled_before_scheduled', 'cancelled_before_scheduled'])
  })

  // ── Removing a Complimentary package that paid for a sessionless request (#549) ──

  /** A Complimentary PT package `who` holds with no sale behind it: the kind an Admin Removes. */
  function giveComp(who: Member): Promise<string> {
    return giveFreePackage(one.id, { clientId: who.clientId, packageKind: 'pt', packageId: one.pt['1on1'] })
  }

  // Sessions of the tests below are a day apart, weeks out (inside a package's first
  // expiry), and take no slot from `far()`: the suite's other sessions walk that
  // counter's two-hour steps into one another's classes.
  let compSlots = 0
  const compSlot = () => new Date(Date.now() + (50 + compSlots++) * DAY)

  const removeComp = (who: Member, clientPackageId: string) =>
    harness.app.request(`/api/v1/portal/admin/clients/${who.clientId}/packages/${clientPackageId}/remove`, {
      method: 'POST',
      headers: { ...adminAtOne.headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: 'Given to the wrong member' }),
    })

  const ptCancelMails = (who: Member) =>
    harness.db
      .select()
      .from(schema.emailLog)
      .where(
        and(
          eq(schema.emailLog.recipientEmail, who.email),
          sql`${schema.emailLog.templateSlug} IN ('admin_cancel_pt', 'pt_request_cancelled', 'pt_cancelled_session_returned')`,
        ),
      )

  test('PKG-56 an Admin removing a Complimentary package that paid for a scheduled request with no session ends that request cancelled_after_scheduled as a system cancel naming the Admin, touching no session, booking or cancellation and telling the member nothing, and the package is gone', async () => {
    for (const how of ['never', 'cleared'] as const) {
      const who = await member(one, `Cora Sessionless ${how}`)
      const comp = await giveComp(who)
      const requestId = await requestOk(one, who, { sessionType: '1on1', clientPackageId: comp })
      if (how !== 'never') await scheduled(requestId, { startsAt: compSlot() })
      await withoutSession(requestId, how)
      // A second request on the same comp, still pending, goes with it as it always did.
      const pendingId = await requestOk(one, who, {
        sessionType: '1on1',
        clientPackageId: comp,
        slots: [{ proposedDate, startTime: '11:00', endTime: '12:00' }],
      })
      // Bystander: another member's scheduled session.
      const other = await member(one, `Cora Bystander ${how}`)
      const otherPackage = await givePt(one, other, '1on1')
      const otherSession = await scheduled(await requestOk(one, other, { sessionType: '1on1', clientPackageId: otherPackage }), {
        startsAt: compSlot(),
      })
      const sessionsBefore = await ptSessionCount()
      const cancellationsBefore = (await cancellationsOf(who)).length

      await expectStatus(await removeComp(who, comp), 200)

      const row = await requestRow(requestId)
      assert.equal(row.status, 'cancelled_after_scheduled', how)
      assert.equal(row.cancelSource, 'system', how)
      assert.equal(row.resolvedByStaffId, adminAtOne.staffId, `${how}: the Admin who took the package back is named`)
      assert.ok(row.resolvedAt, how)
      assert.equal(row.scheduledPtSessionId, null, how)
      assert.equal((await requestRow(pendingId)).status, 'cancelled_before_scheduled', how)
      assert.deepEqual(
        await harness.db.select().from(schema.clientPackages).where(eq(schema.clientPackages.id, comp)),
        [],
        `${how}: the package is removed`,
      )
      assert.equal(await ptSessionCount(), sessionsBefore, how)
      assert.equal((await cancellationsOf(who)).length, cancellationsBefore, `${how}: no cancellations row`)
      assert.equal((await sessionRow(otherSession)).lifecycle, 'active', how)
      assert.equal(await sessionsLeft(otherPackage), 9, how)
      assert.deepEqual(await ptCancelMails(who), [], `${how}: a Remove tells the member nothing, as for its other PT cancels`)
    }
  })

  test('PKG-57 an Admin removing a Complimentary package whose scheduled request lost its session id while its session still names the request cancels that session the normal way as a system cancel: the booking is cancelled, no live session is left, and the request names the session again', async () => {
    const who = await member(one, 'Cora Unlinked')
    const comp = await giveComp(who)
    const requestId = await requestOk(one, who, { sessionType: '1on1', clientPackageId: comp })
    const sessionId = await scheduled(requestId, { startsAt: compSlot() })
    await harness.db.execute(sql`UPDATE pt_requests SET scheduled_pt_session_id = NULL WHERE id = ${requestId}`)

    await expectStatus(await removeComp(who, comp), 200)

    const row = await requestRow(requestId)
    assert.equal(row.status, 'cancelled_after_scheduled')
    assert.equal(row.cancelSource, 'system')
    assert.equal(row.resolvedByStaffId, adminAtOne.staffId)
    assert.equal(row.scheduledPtSessionId, sessionId, 'the request names its session again')
    assert.equal((await sessionRow(sessionId)).lifecycle, 'cancelled')
    assert.equal((await bookingOf(sessionId, who))?.state, 'cancelled')
    assert.deepEqual(
      (await cancellationsOf(who)).map(c => [c.source, c.cancelledByStaffId]),
      [['system', null]],
    )
    assert.deepEqual(
      await harness.db.select().from(schema.clientPackages).where(eq(schema.clientPackages.id, comp)),
      [],
      'the package is removed',
    )
    assert.deepEqual(await ptCancelMails(who), [])
  })

  test('PKG-58 a system cancel that is not a Complimentary Remove, called for a scheduled request with no session, is still refused 404 pt_session_not_found and changes nothing', async () => {
    const who = await member(one, 'Cora Job')
    const packageId = await givePt(one, who, '1on1')
    const requestId = await requestOk(one, who, { sessionType: '1on1', clientPackageId: packageId })
    await withoutSession(requestId, 'never')
    const movements = (await movementsOn(packageId)).length

    await assert.rejects(
      cancelSvc.cancelPtRequest(one.id, { ptRequestId: requestId, source: 'system', actorStaffId: adminAtOne.staffId }),
      (err: any) => err.status === 404 && err.code === 'pt_session_not_found',
    )

    assert.equal((await requestRow(requestId)).status, 'scheduled')
    assert.equal(await sessionsLeft(packageId), 9)
    assert.equal((await movementsOn(packageId)).length, movements)
  })

  test('CUS-26 a pending private session request cancelled by removing its Complimentary Package reads Automatic on the profile, not as the admin’s cancel', async () => {
    const pia = await member(one, 'Pia Removed')
    const comp = await giveComp(pia)
    const pending = await requestOk(one, pia, { sessionType: '1on1', clientPackageId: comp })
    await expectStatus(
      await harness.app.request(`/api/v1/portal/admin/clients/${pia.clientId}/packages/${comp}/remove`, {
        method: 'POST',
        headers: { ...adminAtOne.headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason: 'Given to the wrong member' }),
      }),
      200,
    )

    const profile = await profileOf(pia)
    assert.deepEqual(
      profile.cancelled_bookings.map((b: any) => [b.pt_request_id, b.cancelled_by, b.cancelled_by_name, b.who_line]),
      [[pending, 'automatic', null, 'Automatic']],
    )
    // The member reads it as the studio's, not their own withdrawal.
    const [mine] = (await myRequests(pia)).filter(r => r.id === pending)
    assert.equal(mine.cancelled_by, 'studio')
  })

  // ── Package expiry ────────────────────────────────────────────────

  const setExpiry = (clientPackageId: string, expiresAt: Date) =>
    harness.db.update(schema.clientPackages).set({ expiresAt }).where(eq(schema.clientPackages.id, clientPackageId))

  const setValidityDays = (clientPackageId: string, validityDays: number) =>
    harness.db.update(schema.clientPackages).set({ validityDays }).where(eq(schema.clientPackages.id, clientPackageId))

  const sgDayPlus = (days: number) => new Date(Date.now() + 8 * HOUR + days * DAY).toISOString().slice(0, 10)
  const sgAt = (day: string, time: string) => new Date(`${day}T${time}:00+08:00`)

  function assertPastExpiry(refused: any, expiresAt: number) {
    assert.equal(refused.error, 'package_expires_before_session')
    assert.ok(withinMinutes(new Date(refused.expires_at), expiresAt), `expires_at ${refused.expires_at}`)
    assert.match(refused.message, /^The package paying for this session ends at \d{1,2}:\d{2} [ap]m on /)
  }

  const movePatch = (sessionId: string, startsAt: Date) =>
    harness.app.request(`/api/v1/portal/admin/pt-sessions/sessions/${sessionId}`, {
      method: 'PATCH',
      headers: { ...adminAtOne.headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ starts_at: startsAt.toISOString(), ends_at: new Date(startsAt.getTime() + HOUR).toISOString() }),
    })

  test('PT-138 a member proposing a slot after their running package expires is refused, and nothing is debited or written; a slot starting at the expiry instant on the expiry day is accepted', async () => {
    await expectStatus(await setPtWindow({ min_book_in_advance_days: 1, book_in_advance_days: 14 }), 200)
    const una = await member(one, 'Una Expiring')
    const packageId = await givePt(one, una, '1on1')
    const expiryDay = sgDayPlus(5)
    const expiresAt = sgAt(expiryDay, '09:00')
    await setExpiry(packageId, expiresAt)

    for (const slot of [
      { proposedDate: sgDayPlus(6), startTime: '09:00', endTime: '10:00' },
      { proposedDate: expiryDay, startTime: '09:30', endTime: '10:30' },
    ]) {
      const refused = await expectStatus(
        await submit(one, una, {
          sessionType: '1on1',
          clientPackageId: packageId,
          slots: [{ proposedDate: sgDayPlus(2), startTime: '09:00', endTime: '10:00' }, slot],
        }),
        409,
      )
      assertPastExpiry(refused, expiresAt.getTime())
    }
    assert.equal((await requestsOf(una)).length, 0)
    assert.equal(await sessionsLeft(packageId), 10)
    assert.equal((await movementsOn(packageId)).length, 0)

    await requestOk(one, una, {
      sessionType: '1on1',
      clientPackageId: packageId,
      slots: [{ proposedDate: expiryDay, startTime: '09:00', endTime: '10:00' }],
    })
    assert.equal(await sessionsLeft(packageId), 9)
  })

  /**
   * Run `body` with studio two's Book in advance window set and the app's clock
   * at 00:30 on 12 August 2031 in Sydney (UTC+10) — 22:30 on the 11th in
   * Singapore — putting both back afterwards.
   */
  async function atSydneyPastMidnight(
    window: { min_book_in_advance_days: number; book_in_advance_days: number },
    body: () => Promise<void>,
    at = new Date('2031-08-11T14:30:00Z'),
  ) {
    const [before] = await harness.db
      .select()
      .from(schema.ptBookingConfig)
      .where(eq(schema.ptBookingConfig.tenantId, two.id))
    harness.clock.set(at)
    try {
      await expectStatus(
        await harness.app.request('/api/v1/portal/admin/policy/pt', {
          method: 'PATCH',
          headers: { ...adminAtTwo.headers, 'Content-Type': 'application/json' },
          body: JSON.stringify(window),
        }),
        200,
      )
      await body()
    } finally {
      harness.clock.reset()
      if (before) {
        await harness.db
          .update(schema.ptBookingConfig)
          .set({
            bookInAdvanceDays: before.bookInAdvanceDays,
            minBookInAdvanceDays: before.minBookInAdvanceDays,
            updatedAt: before.updatedAt,
            updatedByStaffId: before.updatedByStaffId,
          })
          .where(eq(schema.ptBookingConfig.tenantId, two.id))
      }
    }
  }

  test('TEN-67 the Book in advance window counts the studio\'s calendar days: at 00:30 in Sydney, a slot 2 days on is too soon and 7 days on is the last day, where Singapore is still the day before', async () => {
    await atSydneyPastMidnight({ min_book_in_advance_days: 3, book_in_advance_days: 7 }, async () => {
      const kit = await member(two, 'Kit Sydney')
      const solo = await givePt(two, kit, '1on1')
      const slot = (proposedDate: string) => ({ proposedDate, startTime: '09:00', endTime: '10:00' })

      // Sydney's today is 12 August: the 14th is 2 days on, the 15th is 3, the 19th is 7 and the 20th is 8.
      const soon = await expectStatus(await submit(two, kit, { sessionType: '1on1', clientPackageId: solo, slots: [slot('2031-08-14')] }), 400)
      assert.equal(soon.error, 'slot_date_too_soon')
      assert.equal(soon.min_book_in_advance_days, 3)
      const far = await expectStatus(await submit(two, kit, { sessionType: '1on1', clientPackageId: solo, slots: [slot('2031-08-20')] }), 400)
      assert.equal(far.error, 'slot_date_too_far')
      assert.equal((await requestsOf(kit)).length, 0)
      assert.equal(await sessionsLeft(solo), 10)

      const first = await requestOk(two, kit, { sessionType: '1on1', clientPackageId: solo, slots: [slot('2031-08-15')] })
      const last = await requestOk(two, kit, { sessionType: '1on1', clientPackageId: solo, slots: [slot('2031-08-19')] })
      assert.equal(await sessionsLeft(solo), 8)

      // The request lapses a Book in advance window on: 7 days later at the same Sydney wall time.
      for (const id of [first, last]) {
        assert.equal((await requestRow(id)).expiresAt?.toISOString(), '2031-08-18T14:30:00.000Z')
      }
    })
  })

  test('TEN-67 a request waits as many calendar days as the window reaches ahead, so across a daylight-saving change it waits 167 or 169 hours, not 168', async () => {
    const lapse = async (at: Date, name: string, slot: string) => {
      let hours = 0
      await atSydneyPastMidnight(
        { min_book_in_advance_days: 1, book_in_advance_days: 7 },
        async () => {
          const who = await member(two, name)
          const solo = await givePt(two, who, '1on1')
          const id = await requestOk(two, who, {
            sessionType: '1on1',
            clientPackageId: solo,
            slots: [{ proposedDate: slot, startTime: '09:00', endTime: '10:00' }],
          })
          hours = ((await requestRow(id)).expiresAt!.getTime() - at.getTime()) / HOUR
        },
        at,
      )
      return hours
    }
    // 10:00 on Thursday 3 October 2030 in Sydney (UTC+10); daylight saving starts on the 6th (UTC+11).
    assert.equal(await lapse(new Date('2030-10-03T00:00:00Z'), 'Spring Sydney', '2030-10-05'), 167)
    // 11:00 on Wednesday 2 April 2031 (UTC+11); daylight saving ends on the 6th (UTC+10).
    assert.equal(await lapse(new Date('2031-04-02T00:00:00Z'), 'Autumn Sydney', '2031-04-05'), 169)
  })

  test('TEN-68 a staff member scheduling a private session after the package ends is refused in the studio\'s time: a Sydney admin reads 9:00 am on the day, not Singapore\'s hour', async () => {
    const coach = await staff(two, 'coach-sydney-desk', 'instructor')
    const mia = await member(two, 'Mia Staff Sydney')
    const packageId = await givePt(two, mia, '1on1')
    // Ends at 09:00 on 20 August 2031 in Sydney, which is 23:00 UTC on the 19th.
    await setExpiry(packageId, new Date('2031-08-20T09:00:00+10:00'))
    const startsAt = new Date('2031-08-20T09:30:00+10:00')
    const place = two.places[0]!
    const refused = await expectStatus(
      await harness.app.request('/api/v1/portal/admin/pt-sessions/manual', {
        method: 'POST',
        headers: { ...adminAtTwo.headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          location_id: place.locationId,
          room_id: place.roomId,
          starts_at: startsAt.toISOString(),
          ends_at: new Date(startsAt.getTime() + HOUR).toISOString(),
          session_type: '1on1',
          instructor_pay_sgd: 60,
          instructor_id: coach.staffId,
          members: [{ client_id: mia.clientId, client_package_id: packageId }],
        }),
      }),
      409,
    )
    assert.equal(refused.error, 'package_expires_before_session')
    assert.match(refused.message, /ends at 9:00 am on \w{3},? 20 Aug 2031\./)
  })

  test('TEN-68 a proposed slot is a wall-clock time at the studio and the package expiry is judged on that clock: at Sydney a slot at 08:30 on the expiry day is covered, one at 09:30 is refused naming 9:00 am', async () => {
    await atSydneyPastMidnight({ min_book_in_advance_days: 1, book_in_advance_days: 14 }, async () => {
      const lou = await member(two, 'Lou Sydney')
      const packageId = await givePt(two, lou, '1on1')
      // Expires at 09:00 on 20 August in Sydney, which is 23:00 UTC on the 19th.
      const expiresAt = new Date('2031-08-20T09:00:00+10:00')
      await setExpiry(packageId, expiresAt)

      const refused = await expectStatus(
        await submit(two, lou, {
          sessionType: '1on1',
          clientPackageId: packageId,
          slots: [
            { proposedDate: '2031-08-18', startTime: '09:00', endTime: '10:00' },
            { proposedDate: '2031-08-20', startTime: '09:30', endTime: '10:30' },
          ],
        }),
        409,
      )
      assert.equal(refused.error, 'package_expires_before_session')
      assert.equal(refused.expires_at, expiresAt.toISOString())
      assert.match(refused.message, /ends at 9:00 am on \w{3},? 20 Aug 2031\./)
      assert.equal((await requestsOf(lou)).length, 0)
      assert.equal(await sessionsLeft(packageId), 10)

      await requestOk(two, lou, {
        sessionType: '1on1',
        clientPackageId: packageId,
        slots: [{ proposedDate: '2031-08-20', startTime: '08:30', endTime: '09:00' }],
      })
      await requestOk(two, lou, {
        sessionType: '1on1',
        clientPackageId: packageId,
        slots: [{ proposedDate: '2031-08-20', startTime: '09:00', endTime: '10:00' }],
      })
      assert.equal(await sessionsLeft(packageId), 8)
    })
  })

  test('PT-139 a member proposing a slot after the expiry a Dormant package would get by Activating now is refused; a slot before it is accepted and the package stays Dormant', async () => {
    await expectStatus(await setPtWindow({ min_book_in_advance_days: 1, book_in_advance_days: 14 }), 200)
    const vic = await member(one, 'Vic Dormant Short')
    const packageId = await givePt(one, vic, '1on1')
    await setValidityDays(packageId, 3)

    const before = Date.now()
    const refused = await expectStatus(
      await submit(one, vic, {
        sessionType: '1on1',
        clientPackageId: packageId,
        slots: [{ proposedDate: sgDayPlus(5), startTime: '09:00', endTime: '10:00' }],
      }),
      409,
    )
    assertPastExpiry(refused, before + 3 * DAY)
    assert.equal((await requestsOf(vic)).length, 0)
    assert.equal(await sessionsLeft(packageId), 10)

    await requestOk(one, vic, {
      sessionType: '1on1',
      clientPackageId: packageId,
      slots: [{ proposedDate: sgDayPlus(2), startTime: '09:00', endTime: '10:00' }],
    })
    assert.equal((await pkg(packageId)).expiresAt, null)
  })

  test('PT-140 staff scheduling a request after its running package expires is refused on the admin and instructor routes, and nothing is made; a start at the expiry instant is accepted', async () => {
    const wyn = await member(one, 'Wyn Late Schedule')
    const packageId = await givePt(one, wyn, '1on1')
    const requestId = await requestOk(one, wyn, { sessionType: '1on1', clientPackageId: packageId })
    const startsAt = far()
    await setExpiry(packageId, new Date(startsAt.getTime() - MINUTE))

    assertPastExpiry(await expectStatus(await adminSchedule(one, adminAtOne, requestId, { startsAt }), 409), startsAt.getTime() - MINUTE)
    assertPastExpiry(await expectStatus(await instructorSchedule(one, coachA, requestId, { startsAt }), 409), startsAt.getTime() - MINUTE)
    assert.equal((await requestRow(requestId)).status, 'pending')
    assert.equal((await sessionsFor(requestId)).length, 0)
    assert.equal(await sessionsLeft(packageId), 9)

    await setExpiry(packageId, startsAt)
    await scheduled(requestId, { startsAt })
    assert.equal((await pkg(packageId)).expiresAt?.getTime(), startsAt.getTime())
  })

  test('PT-141 staff scheduling a Dormant package\'s request after the expiry it would get by Activating now is refused and the package stays Dormant; an earlier start Activates it', async () => {
    const xia = await member(one, 'Xia Dormant Schedule')
    const packageId = await givePt(one, xia, '1on1')
    await setValidityDays(packageId, 3)
    const requestId = await requestOk(one, xia, {
      sessionType: '1on1',
      clientPackageId: packageId,
      slots: [{ proposedDate: sgDayPlus(1), startTime: '09:00', endTime: '10:00' }],
    })

    const before = Date.now()
    const startsAt = new Date(before + 3 * DAY + HOUR)
    assertPastExpiry(await expectStatus(await adminSchedule(one, adminAtOne, requestId, { startsAt }), 409), before + 3 * DAY)
    const dormant = await pkg(packageId)
    assert.equal(dormant.expiresAt, null)
    assert.equal(dormant.activatedByPtSessionId, null)
    assert.equal((await requestRow(requestId)).status, 'pending')
    assert.equal((await sessionsFor(requestId)).length, 0)

    const sessionId = await scheduled(requestId, { startsAt: near() })
    assert.equal((await pkg(packageId)).activatedByPtSessionId, sessionId)
  })

  test('PT-142 staff moving a session after the expiry of the package paying for it is refused and the session keeps its time; a move to the expiry instant is accepted', async () => {
    const yan = await member(one, 'Yan Moved Late')
    const packageId = await givePt(one, yan, '1on1')
    const requestId = await requestOk(one, yan, { sessionType: '1on1', clientPackageId: packageId })
    const first = far()
    const later = far()
    const sessionId = await scheduled(requestId, { startsAt: first })
    await setExpiry(packageId, new Date(later.getTime() - MINUTE))

    assertPastExpiry(await expectStatus(await movePatch(sessionId, later), 409), later.getTime() - MINUTE)
    assert.equal((await sessionRow(sessionId)).startsAt.getTime(), first.getTime())

    await setExpiry(packageId, later)
    await expectStatus(await movePatch(sessionId, later), 200)
    assert.equal((await sessionRow(sessionId)).startsAt.getTime(), later.getTime())
  })

  test('PT-143 a manual session after the expiry of a seat\'s package, running or Dormant, is refused and nothing is made or debited; moving a manual session past a seat\'s expiry is refused', async () => {
    const zed = await member(one, 'Zed Manual Late')
    const running = await givePt(one, zed, '1on1')
    const startsAt = far()
    await setExpiry(running, new Date(startsAt.getTime() - MINUTE))
    const sessionsBefore = await ptSessionCount()

    assertPastExpiry(
      await expectStatus(await adminManual(adminAtOne, [{ client_id: zed.clientId, client_package_id: running }], { startsAt }), 409),
      startsAt.getTime() - MINUTE,
    )
    assert.equal(await ptSessionCount(), sessionsBefore)
    assert.equal(await sessionsLeft(running), 10)

    const amy = await member(one, 'Amy Manual Dormant')
    const dormant = await givePt(one, amy, '1on1')
    await setValidityDays(dormant, 3)
    const before = Date.now()
    assertPastExpiry(
      await expectStatus(
        await adminManual(adminAtOne, [{ client_id: amy.clientId }], { startsAt: new Date(before + 3 * DAY + HOUR) }),
        409,
      ),
      before + 3 * DAY,
    )
    assert.equal(await ptSessionCount(), sessionsBefore)
    assert.equal((await pkg(dormant)).expiresAt, null)

    await setExpiry(running, startsAt)
    const { sessionId } = await manualSession(
      await adminManual(adminAtOne, [{ client_id: zed.clientId, client_package_id: running }], { startsAt }),
    )
    const later = far()
    assertPastExpiry(await expectStatus(await movePatch(sessionId, later), 409), startsAt.getTime())
    assert.equal((await sessionRow(sessionId)).startsAt.getTime(), startsAt.getTime())
  })

  const adminBookingCancel = (bookingId: string, credit: 'return' | 'keep') =>
    harness.app.request(`/api/v1/portal/admin/bookings/${bookingId}/cancel`, {
      method: 'POST',
      headers: { ...adminAtOne.headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ credit }),
    })

  async function voidPackage(who: Member, clientPackageId: string) {
    const [purchase] = await harness.db
      .insert(schema.purchases)
      .values({ tenantId: one.id, clientId: who.clientId, kind: 'pt_package', totalSgd: '900.00', status: 'refunded' })
      .returning({ id: schema.purchases.id })
    await harness.db
      .update(schema.clientPackages)
      .set({ purchaseId: purchase!.id, active: false })
      .where(eq(schema.clientPackages.id, clientPackageId))
  }

  test('PT-152 an Admin cancelling the booking of a private session that has started, or ended unticked, is refused whichever way the credit points: the booking, the session and its request stand and nothing is returned', async () => {
    for (const credit of ['return', 'keep'] as const) {
      for (const minutesAgo of [10, 120]) {
        const label = `${credit}, ${minutesAgo} minutes after it started`
        const who = await member(one, `Bo Started ${credit} ${minutesAgo}`)
        const packageId = await givePt(one, who, '1on1')
        const requestId = await requestOk(one, who, { sessionType: '1on1', clientPackageId: packageId })
        const sessionId = await scheduled(requestId)
        const pair = await fullPair(`Bo Manual ${credit} ${minutesAgo}`)
        await startedAgo(sessionId, minutesAgo)
        await startedAgo(pair.sessionId, minutesAgo)

        for (const [seatOf, paidBy, onSession, onRequest] of [
          [who, packageId, sessionId, requestId],
          [pair.first, pair.firstPackage, pair.sessionId, pair.requestId],
        ] as const) {
          const seat = (await bookingOf(onSession, seatOf))!
          const movements = (await movementsOn(paidBy)).length

          const refused = await expectStatus(await adminBookingCancel(seat.id, credit), 422)

          assert.equal(refused.error, 'session_already_started', label)
          assert.equal((await bookingOf(onSession, seatOf))?.state, 'confirmed', label)
          assert.equal((await sessionRow(onSession)).lifecycle, 'active', label)
          assert.equal((await requestRow(onRequest)).status, 'scheduled', label)
          assert.equal(await sessionsLeft(paidBy), 9, label)
          assert.equal((await movementsOn(paidBy)).length, movements, label)
          assert.equal((await cancellationsOf(seatOf)).length, 0, label)
        }
      }
    }
  })

  test('PT-153 staff removing a member from a manual session that is under way is refused: the seat stands and its session is not returned', async () => {
    for (const [by, remove, source] of [
      [adminAtOne, adminRemoveMember, 'admin'],
      [coachA, instructorRemoveMember, 'instructor'],
    ] as const) {
      const { first, second, secondPackage, requestId, sessionId } = await fullPair(`Rio Under Way ${source}`)
      await startedAgo(sessionId, 10)

      const refused = await expectStatus(await remove(by, sessionId, second.clientId), 422)

      assert.equal(refused.error, 'session_already_started', source)
      assert.equal((await bookingOf(sessionId, second))?.state, 'confirmed', source)
      assert.equal(await sessionsLeft(secondPackage), 9, source)
      assert.equal((await cancellationsOf(second)).length, 0, source)
      const req = await requestRow(requestId)
      assert.deepEqual([req.clientId, req.coClientId], [first.clientId, second.clientId], source)
    }
  })

  test('PT-154 once the completion job has marked an ended session attended, a staff cancel of it is refused, not passed over: nothing is returned and the request stays attended', async () => {
    const who = await member(one, 'Ada Attended')
    const packageId = await givePt(one, who, '1on1')
    const requestId = await requestOk(one, who, { sessionType: '1on1', clientPackageId: packageId })
    const sessionId = await scheduled(requestId, { instructor: coachA })
    const pair = await fullPair('Ada Attended Manual')
    await startedAgo(sessionId, 120)
    await startedAgo(pair.sessionId, 120)
    await jobs.scheduledJobs.completeEndedPtSessions()
    assert.equal((await requestRow(requestId)).status, 'attended')
    assert.equal((await requestRow(pair.requestId)).status, 'attended')

    for (const [by, cancel, onRequest, paidBy] of [
      [adminAtOne, adminCancel, requestId, packageId],
      [coachA, instructorCancel, requestId, packageId],
      [adminAtOne, adminCancel, pair.requestId, pair.firstPackage],
    ] as const) {
      const refused = await expectStatus(await cancel(by, onRequest), 422)

      assert.equal(refused.error, 'session_already_started')
      assert.equal((await requestRow(onRequest)).status, 'attended')
      assert.equal(await sessionsLeft(paidBy), 9)
    }
    assert.equal((await sessionRow(sessionId)).lifecycle, 'active')
    assert.equal((await cancellationsOf(who)).length, 0)
  })

  test('PT-155 staff are refused at the very instant a private session starts, and a millisecond before it the cancel and the removal go through', async () => {
    const who = await member(one, 'Eli Instant')
    const packageId = await givePt(one, who, '1on1')
    const requestId = await requestOk(one, who, { sessionType: '1on1', clientPackageId: packageId })
    const startsAt = far()
    const sessionId = await scheduled(requestId, { startsAt })
    const pair = await fullPair('Eli Instant Manual')
    const pairStartsAt = (await sessionRow(pair.sessionId)).startsAt
    try {
      harness.clock.set(startsAt)
      const seat = (await bookingOf(sessionId, who))!
      assert.equal((await expectStatus(await adminCancel(adminAtOne, requestId), 422)).error, 'session_already_started')
      assert.equal((await expectStatus(await adminBookingCancel(seat.id, 'return'), 422)).error, 'session_already_started')
      assert.equal((await requestRow(requestId)).status, 'scheduled')
      assert.equal(await sessionsLeft(packageId), 9)

      harness.clock.set(pairStartsAt)
      const removal = await expectStatus(await adminRemoveMember(adminAtOne, pair.sessionId, pair.second.clientId), 422)
      assert.equal(removal.error, 'session_already_started')
      assert.equal(await sessionsLeft(pair.secondPackage), 9)

      harness.clock.set(new Date(startsAt.getTime() - 1))
      await expectStatus(await adminCancel(adminAtOne, requestId), 200)
      assert.equal((await requestRow(requestId)).status, 'cancelled_after_scheduled')
      assert.equal(await sessionsLeft(packageId), 10)

      harness.clock.set(new Date(pairStartsAt.getTime() - 1))
      await expectStatus(await adminRemoveMember(adminAtOne, pair.sessionId, pair.second.clientId), 200)
      assert.equal(await sessionsLeft(pair.secondPackage), 10)
    } finally {
      harness.clock.reset()
    }
  })

  /** A member's 2on1 request session, scheduled; the requester's package paid its two sessions. */
  async function requestPair(name: string, opts: { instructor?: Staff } = {}) {
    const who = await member(one, `${name} One`)
    const partner = await member(one, `${name} Two`)
    const packageId = await givePt(one, who, '2on1')
    const requestId = await requestOk(one, who, {
      sessionType: '2on1',
      clientPackageId: packageId,
      partner: { kind: 'existing', coClientId: partner.clientId },
    })
    const sessionId = await scheduled(requestId, opts.instructor ? { instructor: opts.instructor } : {})
    assert.equal(await sessionsLeft(packageId), 8)
    return { who, partner, packageId, requestId, sessionId }
  }

  test('PT-163 changing a 2on1 private session to 1on1 is refused once it has started, on a member request and on a manual session, ended and marked attended included: nothing is returned and the type stays; a millisecond before the start it goes through, and a started session saves an edit that leaves its type alone', async () => {
    const type = (sessionId: string) => sessionRow(sessionId).then(s => s.sessionType)
    const confirmedOn = async (sessionId: string) =>
      (await bookingsOn(sessionId)).filter(b => b.state === 'confirmed').length

    // Its own Instructor, so editing its pay is not an overlap with the manual session beside it.
    const started = await requestPair('Ned Started Request', { instructor: coachB })
    const manual = await fullPair('Ned Started Manual')
    const attended = await requestPair('Ned Attended Request')
    await startedAgo(started.sessionId, 10)
    await startedAgo(manual.sessionId, 10)
    await startedAgo(attended.sessionId, 120)
    await jobs.scheduledJobs.completeEndedPtSessions()
    assert.equal((await requestRow(attended.requestId)).status, 'attended')

    for (const [label, sessionId, requestId, balances] of [
      ['a member request, ten minutes in', started.sessionId, started.requestId, [[started.packageId, 8]]],
      ['a manual session, ten minutes in', manual.sessionId, manual.requestId, [[manual.firstPackage, 9], [manual.secondPackage, 9]]],
      ['a member request that ended and was marked attended', attended.sessionId, attended.requestId, [[attended.packageId, 8]]],
    ] as const) {
      const movements = await Promise.all(balances.map(([id]) => movementsOn(id).then(m => m.length)))

      const refused = await expectStatus(await retype(sessionId, { session_type: '1on1' }), 422)

      assert.equal(refused.error, 'session_already_started', label)
      assert.match(refused.message, /type can no longer change/, label)
      assert.equal(await type(sessionId), '2on1', label)
      assert.equal((await requestRow(requestId)).sessionType, '2on1', label)
      assert.equal(await confirmedOn(sessionId), 2, label)
      for (const [i, [id, left]] of balances.entries()) {
        assert.equal(await sessionsLeft(id), left, label)
        assert.equal((await movementsOn(id)).length, movements[i], label)
      }
    }

    // A started session still saves an edit that does not change its type, one
    // that names the type it already has among them.
    await expectStatus(await retype(started.sessionId, { session_type: '2on1', instructor_pay_sgd: 80 }), 200)
    assert.equal((await sessionRow(started.sessionId)).instructorPaySgd, '80.00')

    const request = await requestPair('Ned Instant Request')
    const pair = await fullPair('Ned Instant Manual')
    const requestStartsAt = (await sessionRow(request.sessionId)).startsAt
    const pairStartsAt = (await sessionRow(pair.sessionId)).startsAt
    try {
      harness.clock.set(requestStartsAt)
      assert.equal((await expectStatus(await retype(request.sessionId, { session_type: '1on1' }), 422)).error, 'session_already_started')
      harness.clock.set(pairStartsAt)
      assert.equal((await expectStatus(await retype(pair.sessionId, { session_type: '1on1' }), 422)).error, 'session_already_started')
      assert.equal(await sessionsLeft(request.packageId), 8)
      assert.equal(await sessionsLeft(pair.secondPackage), 9)

      harness.clock.set(new Date(requestStartsAt.getTime() - 1))
      await expectStatus(await retype(request.sessionId, { session_type: '1on1' }), 200)
      assert.equal(await sessionsLeft(request.packageId), 9, 'the requester gets one of the two sessions back')
      harness.clock.set(new Date(pairStartsAt.getTime() - 1))
      await expectStatus(await retype(pair.sessionId, { session_type: '1on1' }), 200)
      assert.equal(await sessionsLeft(pair.secondPackage), 10, 'the leaving partner gets theirs back')
    } finally {
      harness.clock.reset()
    }
  })

  test('PT-164 scheduling a pending request whose package has been refunded is refused 409 package_voided with a sentence, by an Admin and by the request\'s Instructor: no session is made, the package is not Activated and the request still waits', async () => {
    const who = await member(one, 'Pru Voided Pending')
    const packageId = await givePt(one, who, '1on1')
    const requestId = await requestOk(one, who, { sessionType: '1on1', clientPackageId: packageId })
    await voidPackage(who, packageId)
    const sessionsBefore = await ptSessionCount()
    const movements = (await movementsOn(packageId)).length

    for (const [label, schedule] of [
      ['an Admin', () => adminSchedule(one, adminAtOne, requestId)],
      ['an Instructor', () => instructorSchedule(one, coachA, requestId)],
    ] as const) {
      const refused = await expectStatus(await schedule(), 409)

      assert.equal(refused.error, 'package_voided', label)
      assert.match(refused.message, /refunded/, label)
      assert.match(refused.message, /Cancel the request instead/, label)
      assert.equal((await requestRow(requestId)).status, 'pending', label)
      assert.deepEqual(await sessionsFor(requestId), [], label)
      assert.equal(await ptSessionCount(), sessionsBefore, label)
      assert.deepEqual(await bookingsOwnedBy(who), [], label)
      const after = await pkg(packageId)
      assert.equal(after.expiresAt, null, `${label}: the refunded package is not Activated`)
      assert.equal(after.activatedByPtSessionId, null, label)
      assert.equal(after.creditsOrSessionsRemaining, 9, label)
      assert.equal((await movementsOn(packageId)).length, movements, label)
    }

    await expectStatus(await adminCancel(adminAtOne, requestId), 200)
    assert.equal(await sessionsLeft(packageId), 9, 'cancelling the request puts nothing back on the refunded package')
  })

  const bookingsOwnedBy = (who: Member) =>
    harness.db.select().from(schema.bookings).where(eq(schema.bookings.clientId, who.clientId))

  test('RFD-32 a private-session request still pending when its package is Voided returns nothing to it, cancelled by the member or an Admin or expired', async () => {
    for (const how of ['member', 'admin', 'expiry'] as const) {
      const who = await member(one, `Val Pending ${how}`)
      const packageId = await givePt(one, who, '1on1')
      const requestId = await requestOk(one, who, { sessionType: '1on1', clientPackageId: packageId })
      await voidPackage(who, packageId)
      const movements = (await movementsOn(packageId)).length

      if (how === 'member') await expectStatus(await memberCancel(who, requestId), 200)
      if (how === 'admin') await expectStatus(await adminCancel(adminAtOne, requestId), 200)
      if (how === 'expiry') {
        await harness.db
          .update(schema.ptRequests)
          .set({ expiresAt: new Date(Date.now() - MINUTE) })
          .where(eq(schema.ptRequests.id, requestId))
        await jobs.scheduledJobs.expireStaleSessions()
      }

      assert.equal((await requestRow(requestId)).status, 'cancelled_before_scheduled', how)
      const after = await pkg(packageId)
      assert.equal(after.creditsOrSessionsRemaining, 9, how)
      assert.equal(after.active, false, how)
      assert.equal((await movementsOn(packageId)).length, movements, how)

      // Nobody is told a session came back: the member, the queue and the profile.
      const mine = (await myRequests(who)).find(r => r.id === requestId)
      assert.equal(mine.refund_outcome, 'n_a', how)
      assert.doesNotMatch(mine.outcome_line, /returned/, how)
      // The queue lists pending requests unless asked for another status.
      const queued = (await adminQueue(adminAtOne, '?status=cancelled_before_scheduled')).find(r => r.id === requestId)
      assert.equal(queued.refund_outcome, 'n_a', how)
      const listed = (await profileOf(who)).cancelled_bookings.find((b: any) => b.pt_request_id === requestId)
      assert.equal(listed.outcome, 'nothing_to_return', how)
    }

    // One cancelled before the Refund had its session back, and still says so.
    const early = await member(one, 'Val Before')
    const packageId = await givePt(one, early, '1on1')
    const requestId = await requestOk(one, early, { sessionType: '1on1', clientPackageId: packageId })
    await expectStatus(await memberCancel(early, requestId), 200)
    await voidPackage(early, packageId)
    assert.equal((await myRequests(early)).find(r => r.id === requestId).refund_outcome, 'session_returned')
    assert.equal((await profileOf(early)).cancelled_bookings[0].outcome, 'credit_returned')
  })

  test("RFD-33 staff cancelling a private session before it starts return nothing to a Voided package that paid for it: a member's request session the Void left standing, and a manual seat the Void could not cancel", async () => {
    const who = await member(one, 'Vic Scheduled After')
    const packageId = await givePt(one, who, '1on1')
    const requestId = await requestOk(one, who, { sessionType: '1on1', clientPackageId: packageId })
    const sessionId = await scheduled(requestId)
    await voidPackage(who, packageId)
    const activated = await pkg(packageId)
    const movements = (await movementsOn(packageId)).length

    await expectStatus(await adminCancel(adminAtOne, requestId), 200)

    assert.equal((await requestRow(requestId)).status, 'cancelled_after_scheduled')
    assert.equal((await bookingOf(sessionId, who))?.refundOutcome, 'n_a')
    const after = await pkg(packageId)
    assert.equal(after.creditsOrSessionsRemaining, 9)
    assert.equal(after.active, false)
    assert.equal(after.expiresAt?.getTime(), activated.expiresAt?.getTime(), 'a Voided package is not put back to Dormant')
    assert.equal((await movementsOn(packageId)).length, movements)

    const reversalsOn = async (clientPackageId: string) =>
      (
        await harness.db
          .select()
          .from(schema.manualAdjustments)
          .where(eq(schema.manualAdjustments.clientPackageId, clientPackageId))
      ).filter(a => a.reason === 'pt_activation_reversed')
    assert.deepEqual(await reversalsOn(packageId), [])

    const pair = await fullPair('Vic Seat Stands')
    await voidPackage(pair.first, pair.firstPackage)
    const seatActivated = await pkg(pair.firstPackage)
    assert.ok(seatActivated.expiresAt, "the seat's session started the package")

    const removed = await expectStatus(await adminRemoveMember(adminAtOne, pair.sessionId, pair.first.clientId), 200)
    assert.equal(removed.refund_outcome, 'n_a')
    assert.equal((await bookingOf(pair.sessionId, pair.first))?.refundOutcome, 'n_a')
    assert.equal(await sessionsLeft(pair.firstPackage), 9)
    const seatAfter = await pkg(pair.firstPackage)
    assert.equal(seatAfter.expiresAt?.getTime(), seatActivated.expiresAt?.getTime(), "a Voided seat's package is not put back to Dormant")
    assert.equal(seatAfter.activatedByPtSessionId, seatActivated.activatedByPtSessionId)
    assert.deepEqual(await reversalsOn(pair.firstPackage), [])

    const again = await fullPair('Vic Session Cancelled')
    await voidPackage(again.first, again.firstPackage)
    const againActivated = await pkg(again.firstPackage)
    await expectStatus(await adminCancel(adminAtOne, again.requestId), 200)
    assert.equal((await bookingOf(again.sessionId, again.first))?.refundOutcome, 'n_a')
    assert.equal(await sessionsLeft(again.firstPackage), 9)
    assert.equal(await sessionsLeft(again.secondPackage), 10, 'the other seat is returned to its own package')
    const againAfter = await pkg(again.firstPackage)
    assert.equal(againAfter.expiresAt?.getTime(), againActivated.expiresAt?.getTime(), "a Voided seat's package is not put back to Dormant")
    assert.deepEqual(await reversalsOn(again.firstPackage), [])
  })

  test('RFD-34 a private session switched from 2on1 to 1on1 returns nothing to a Voided package: the requester of a member request, or the partner leaving a manual session', async () => {
    const who = await member(one, 'Wyn Downgraded')
    const partner = await member(one, 'Wyn Partner')
    const packageId = await givePt(one, who, '2on1')
    const requestId = await requestOk(one, who, {
      sessionType: '2on1',
      clientPackageId: packageId,
      partner: { kind: 'existing', coClientId: partner.clientId },
    })
    const sessionId = await scheduled(requestId)
    await voidPackage(who, packageId)
    assert.equal(await sessionsLeft(packageId), 8)

    await expectStatus(await retype(sessionId, { session_type: '1on1' }), 200)

    assert.equal((await sessionRow(sessionId)).sessionType, '1on1')
    assert.equal(await sessionsLeft(packageId), 8)

    const pair = await fullPair('Wyn Manual Partner')
    await voidPackage(pair.second, pair.secondPackage)

    await expectStatus(await retype(pair.sessionId, { session_type: '1on1' }), 200)

    assert.equal((await bookingOf(pair.sessionId, pair.second))?.refundOutcome, 'n_a')
    assert.equal(await sessionsLeft(pair.secondPackage), 9)
    assert.equal(await sessionsLeft(pair.firstPackage), 9)
  })

  // ── Entities (#559): a private session's Class Type is in its package's Entity ──

  /**
   * Two Entities at studio one, a PT package and a Class Type in each, and a
   * member holding the Yoga 1on1 package. `pilatesPackage` is the other
   * Entity's, for a held package of a different Entity.
   */
  async function entityFixture(scenario: string) {
    // Names are unique per studio and the test database outlives a run.
    const label = `${scenario} ${run}`
    const [yoga, pilates] = await harness.db
      .insert(schema.entities)
      .values([
        { tenantId: one.id, name: `${label} Yoga`, slug: `${run}-${scenario}-yoga`.toLowerCase(), position: 90 },
        { tenantId: one.id, name: `${label} Pilates`, slug: `${run}-${scenario}-pilates`.toLowerCase(), position: 91 },
      ])
      .returning({ id: schema.entities.id })
    const [yogaType, pilatesType, bareType] = await harness.db
      .insert(schema.classTypes)
      .values([
        { tenantId: one.id, name: `${label} yoga type`, entityId: yoga!.id },
        { tenantId: one.id, name: `${label} pilates type`, entityId: pilates!.id },
        { tenantId: one.id, name: `${label} bare type` },
      ])
      .returning({ id: schema.classTypes.id })
    const [yogaPackage, pilatesPackage, barePackage] = await harness.db
      .insert(schema.ptPackages)
      .values(
        [
          { name: `${label} yoga PT`, entityId: yoga!.id },
          { name: `${label} pilates PT`, entityId: pilates!.id },
          { name: `${label} legacy PT`, entityId: null },
        ].map(p => ({
          tenantId: one.id,
          ...p,
          sessionType: '1on1' as const,
          numSessions: 10,
          validityDays: 90,
          priceSgd: '900.00',
        })),
      )
      .returning({ id: schema.ptPackages.id })
    return {
      yoga: yoga!.id,
      pilates: pilates!.id,
      yogaType: yogaType!.id,
      pilatesType: pilatesType!.id,
      bareType: bareType!.id,
      yogaPackage: yogaPackage!.id,
      pilatesPackage: pilatesPackage!.id,
      barePackage: barePackage!.id,
    }
  }

  async function holding(who: Member, ptPackageId: string): Promise<string> {
    const { clientPackageId } = await purchaseSvc.grantPackage(one.id, {
      clientId: who.clientId,
      purchaseId: null,
      amountSgd: '900.00',
      packageKind: 'pt',
      packageId: ptPackageId,
    })
    return clientPackageId
  }

  test('PT-186 a request whose Class Type is in another Entity than the paying PT package is refused with class_type_not_in_entity, and nothing is created or debited', async () => {
    const fx = await entityFixture('PT186')
    const ada = await member(one, 'Ada Elsewhere')
    const held = await holding(ada, fx.yogaPackage)

    const res = await expectStatus(
      await submit(one, ada, { sessionType: '1on1', clientPackageId: held, classTypeId: fx.pilatesType }),
      409,
    )
    assert.equal(res.error, 'class_type_not_in_entity')

    assert.equal((await requestsOf(ada)).length, 0)
    assert.equal(await sessionsLeft(held), 10)
    assert.equal((await movementsOn(held)).length, 0)
  })

  test('PT-187 a request whose Class Type is in the paying PT package\'s Entity is accepted and debits one session', async () => {
    const fx = await entityFixture('PT187')
    const bea = await member(one, 'Bea Inside')
    const held = await holding(bea, fx.pilatesPackage)

    const requestId = await requestOk(one, bea, {
      sessionType: '1on1',
      clientPackageId: held,
      classTypeId: fx.pilatesType,
    })

    assert.equal((await requestRow(requestId)).classTypeId, fx.pilatesType)
    assert.equal(await sessionsLeft(held), 9)
  })

  test('PT-188 a request naming no Class Type is accepted whichever Entity the PT package is in', async () => {
    const fx = await entityFixture('PT188')
    const cal = await member(one, 'Cal Anything')
    const held = await holding(cal, fx.yogaPackage)

    const res = await expectStatus(
      await harness.app.request('/api/v1/me/pt-sessions/request', {
        method: 'POST',
        headers: { ...cal.headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          locationId: one.places[0]!.locationId,
          sessionType: '1on1',
          clientPackageId: held,
          slots: [{ proposedDate, startTime: '09:00', endTime: '10:00' }],
        }),
      }),
      201,
    )

    assert.equal((await requestRow(res.pt_request_id)).classTypeId, null)
    assert.equal(await sessionsLeft(held), 9)
  })

  test('PT-189 a PT package or Class Type with no Entity (made before Entities) restricts nothing: the request is accepted either way round', async () => {
    const fx = await entityFixture('PT189')
    const dee = await member(one, 'Dee Legacy')
    const legacyPackage = await holding(dee, fx.barePackage)
    const yogaPackage = await holding(dee, fx.yogaPackage)

    // A package with no Entity pays for a Class Type in any Entity.
    await requestOk(one, dee, { sessionType: '1on1', clientPackageId: legacyPackage, classTypeId: fx.pilatesType })
    // A Class Type with no Entity is open to a package of any Entity.
    await requestOk(one, dee, { sessionType: '1on1', clientPackageId: yogaPackage, classTypeId: fx.bareType })

    assert.equal(await sessionsLeft(legacyPackage), 9)
    assert.equal(await sessionsLeft(yogaPackage), 9)
  })

  test('PT-190 the Entity check never changes what an unknown or archived Class Type answers: still 404 class_type_not_found, before the Entity is looked at', async () => {
    const fx = await entityFixture('PT190')
    const eve = await member(one, 'Eve Missing')
    const held = await holding(eve, fx.yogaPackage)
    await harness.db.update(schema.classTypes).set({ archivedAt: new Date() }).where(eq(schema.classTypes.id, fx.pilatesType))

    for (const classTypeId of [fx.pilatesType, randomUUID()]) {
      const res = await expectStatus(
        await submit(one, eve, { sessionType: '1on1', clientPackageId: held, classTypeId }),
        404,
      )
      assert.equal(res.error, 'class_type_not_found')
    }
    assert.equal((await requestsOf(eve)).length, 0)
    assert.equal(await sessionsLeft(held), 10)
  })

  test('PT-191 the member app can narrow: the public Class Type read and the member\'s package wallet each name their Entity', async () => {
    const fx = await entityFixture('PT191')
    const fay = await member(one, 'Fay Narrow')
    const held = await holding(fay, fx.pilatesPackage)

    const types = await expectStatus(
      await harness.app.request('/api/v1/public/class-types', { headers: { 'X-Tenant-Slug': one.slug } }),
      200,
    )
    const entityOf = (id: string) => types.class_types.find((t: any) => t.id === id)?.entity_id
    assert.equal(entityOf(fx.yogaType), fx.yoga)
    assert.equal(entityOf(fx.pilatesType), fx.pilates)
    assert.equal(entityOf(fx.bareType), null)

    const wallet = await expectStatus(await harness.app.request('/api/v1/me/packages', { headers: fay.headers }), 200)
    const mine = wallet.client_packages.find((p: any) => p.id === held)
    assert.equal(mine.entity_id, fx.pilates)
  })

  // ── A session's time against the clock ───────────────────────────────────

  /** `startsAt` for an hour, as the session edit takes it. */
  const hourFrom = (startsAt: Date) => ({
    starts_at: startsAt.toISOString(),
    ends_at: new Date(startsAt.getTime() + HOUR).toISOString(),
  })

  const adminCancelBody = (requestId: string) =>
    harness.app.request(`/api/v1/portal/admin/pt-sessions/${requestId}/cancel`, {
      method: 'POST',
      headers: { ...adminAtOne.headers, 'Content-Type': 'application/json' },
      body: '{}',
    })

  /** Held an hour ago, and marked attended by the completion job, as the job leaves it. */
  async function held(requestId: string, sessionId: string) {
    await startedAgo(sessionId, 180)
    await jobs.scheduledJobs.completeEndedPtSessions()
    assert.equal((await requestRow(requestId)).status, 'attended')
  }

  test('PT-200 moving an upcoming private session to a start already past is refused, member-requested or manual, and the session stays where it was and cancellable', async () => {
    const ann = await member(one, 'Ann Typo')
    const packageId = await givePt(one, ann, '1on1')
    const requestId = await requestOk(one, ann, { sessionType: '1on1', clientPackageId: packageId })
    const requested = { requestId, sessionId: await scheduled(requestId) }
    const pair = await fullPair('Abe Typo')

    for (const { requestId, sessionId } of [requested, pair]) {
      const before = await sessionRow(sessionId)
      for (const startsAt of [new Date(before.startsAt.getTime() - 365 * DAY), new Date(Date.now() - MINUTE)]) {
        const refused = await expectStatus(await retype(sessionId, hourFrom(startsAt)), 400)
        assert.equal(refused.error, 'starts_at_in_past')
      }
      assert.deepEqual(await sessionRow(sessionId), before)
      await jobs.scheduledJobs.completeEndedPtSessions()
      assert.equal((await requestRow(requestId)).status, 'scheduled')
      assert.equal((await expectStatus(await adminCancelBody(requestId), 200)).result.status, 'cancelled_after_scheduled')
    }
    assert.equal(await sessionsLeft(packageId), 10)
  })

  test('PT-201 a held private session the completion job marked attended, moved to a time still to come, is scheduled again: its member sees it upcoming, and they or staff can cancel it for the session back', async () => {
    for (const by of ['member', 'staff', 'manual'] as const) {
      const who = await member(one, `Bea Again ${by}`)
      const packageId = await givePt(one, who, '1on1')
      let requestId: string
      let sessionId: string
      if (by === 'manual') {
        ;({ requestId, sessionId } = await manualSession(await adminManual(adminAtOne, [{ client_id: who.clientId }])))
      } else {
        requestId = await requestOk(one, who, { sessionType: '1on1', clientPackageId: packageId })
        sessionId = await scheduled(requestId)
      }
      await held(requestId, sessionId)

      const startsAt = far()
      await expectStatus(await retype(sessionId, hourFrom(startsAt)), 200)

      assert.equal((await requestRow(requestId)).status, 'scheduled', by)
      const [mine] = await myRequests(who)
      assert.equal(mine.status, 'scheduled')
      assert.equal(mine.session.starts_at, startsAt.toISOString())
      await expectStatus(by === 'staff' ? await adminCancelBody(requestId) : await memberCancel(who, requestId), 200)
      assert.equal((await sessionRow(sessionId)).lifecycle, 'cancelled', by)
      assert.equal(await sessionsLeft(packageId), 10, by)
    }
  })

  test('PT-202 a held private session with a member marked attended or no-show cannot be moved to a time still to come; its past time can still be corrected', async () => {
    for (const mark of ['attended', 'no_show'] as const) {
      const who = await member(one, `Cat Marked ${mark}`)
      const packageId = await givePt(one, who, '1on1')
      const requestId = await requestOk(one, who, { sessionType: '1on1', clientPackageId: packageId })
      const sessionId = await scheduled(requestId, { instructor: await staff(one, `coach-marked-${mark}`, 'instructor') })
      await held(requestId, sessionId)
      await harness.db
        .update(schema.bookings)
        .set(mark === 'attended' ? { checkInState: mark } : { checkInState: mark, state: mark })
        .where(eq(schema.bookings.ptSessionId, sessionId))
      const before = await sessionRow(sessionId)

      const refused = await expectStatus(await retype(sessionId, hourFrom(far())), 409)
      assert.equal(refused.error, 'session_already_marked', mark)
      assert.ok(refused.message)
      assert.deepEqual(await sessionRow(sessionId), before)
      assert.equal((await requestRow(requestId)).status, 'attended')

      const earlier = new Date(before.startsAt.getTime() - (mark === 'attended' ? 300 : 400) * DAY)
      await expectStatus(await retype(sessionId, hourFrom(earlier)), 200)
      assert.equal((await sessionRow(sessionId)).startsAt.getTime(), earlier.getTime())
      assert.equal((await requestRow(requestId)).status, 'attended', 'still held')
    }
  })

  test('PT-203 a request cannot be scheduled at a start already past, nor a manual session created once it would have ended; a manual session already running can be', async () => {
    const coach = await staff(one, 'coach-past', 'instructor')
    const dan = await member(one, 'Dan Past')
    const packageId = await givePt(one, dan, '1on1')
    const requestId = await requestOk(one, dan, { sessionType: '1on1', clientPackageId: packageId })
    const at = { instructor: coach, place: one.places[1]! }

    for (const minutesAgo of [1, 60 * 24]) {
      const startsAt = new Date(Date.now() - minutesAgo * MINUTE)
      const refused = await expectStatus(await adminSchedule(one, adminAtOne, requestId, { ...at, startsAt }), 400)
      assert.equal(refused.error, 'starts_at_in_past')
      const byCoach = await expectStatus(await instructorSchedule(one, coach, requestId, { ...at, startsAt }), 400)
      assert.equal(byCoach.error, 'starts_at_in_past')
    }
    assert.equal((await requestRow(requestId)).status, 'pending')
    assert.equal((await sessionsFor(requestId)).length, 0)

    const over = await expectStatus(
      await adminManual(adminAtOne, [{ client_id: dan.clientId }], { ...at, startsAt: new Date(Date.now() - 61 * MINUTE) }),
      400,
    )
    assert.equal(over.error, 'starts_at_in_past')
    assert.equal(await sessionsLeft(packageId), 9, 'only the request’s own session is held')

    await manualSession(
      await adminManual(adminAtOne, [{ client_id: dan.clientId }], { ...at, startsAt: new Date(Date.now() - 20 * MINUTE) }),
    )
    assert.equal(await sessionsLeft(packageId), 8)
  })

  test('PT-204 who taught a private session that has started, its room and its pay are corrected whatever the calendar says of them; its time still is not free of a clash', async () => {
    const taught = await staff(one, 'coach-really-taught', 'instructor')
    const gil = await member(one, 'Gil Correct')
    const make = async () => {
      const packageId = await givePt(one, gil, '1on1')
      const requestId = await requestOk(one, gil, { sessionType: '1on1', clientPackageId: packageId })
      return scheduled(requestId)
    }
    const sessionId = await make()
    const other = await make()
    const startsAt = new Date(Date.now() - 200 * DAY)
    for (const id of [sessionId, other]) {
      await harness.db
        .update(schema.ptSessions)
        .set({ startsAt, endsAt: new Date(startsAt.getTime() + HOUR), ...(id === other ? { instructorId: taught.staffId } : {}) })
        .where(eq(schema.ptSessions.id, id))
    }

    // As the portal's form sends it: every field, the times left out.
    await expectStatus(
      await retype(sessionId, {
        instructor_id: taught.staffId,
        instructor_pay_sgd: 75,
        supporting_instructors: [],
        location_id: one.places[0]!.locationId,
        room_id: one.places[0]!.roomId,
      }),
      200,
    )
    const row = await sessionRow(sessionId)
    assert.deepEqual([row.instructorId, row.instructorPaySgd], [taught.staffId, '75.00'])

    // The same times, sent, are no move.
    await expectStatus(await retype(sessionId, { instructor_id: coachA.staffId, ...hourFrom(startsAt) }), 200)
    const clash = await expectStatus(await retype(sessionId, hourFrom(new Date(startsAt.getTime() + 10 * MINUTE))), 409)
    assert.equal(clash.error, 'schedule_conflict')
  })

  test('PT-205 a member cannot be added to a manual session that has ended, and is not debited; they can while it runs', async () => {
    const { sessionId } = await openPair('Hal Late')
    const late = await member(one, 'Hal Joins Late')
    const packageId = await givePt(one, late, '2on1')

    await startedAgo(sessionId, 61)
    const refused = await expectStatus(await adminAddMember(adminAtOne, sessionId, { client_id: late.clientId }), 409)
    assert.equal(refused.error, 'session_ended')
    const byCoach = await expectStatus(await instructorAddMember(coachA, sessionId, { client_id: late.clientId }), 409)
    assert.equal(byCoach.error, 'session_ended')
    assert.equal(await sessionsLeft(packageId), 10)
    assert.equal(await bookingOf(sessionId, late), undefined)

    await startedAgo(sessionId, 20)
    await expectStatus(await adminAddMember(adminAtOne, sessionId, { client_id: late.clientId }), 201)
    assert.equal(await sessionsLeft(packageId), 9)
  })

  test('PT-206 a request whose requester or partner has been blocked cannot be scheduled, by an Admin or an Instructor; unblocked, it can', async () => {
    for (const blocked of ['requester', 'partner'] as const) {
      const host = await member(one, `Ivy Host ${blocked}`)
      const guest = await member(one, `Ivy Guest ${blocked}`)
      const requestId = await requestOk(one, host, {
        sessionType: '2on1',
        clientPackageId: await givePt(one, host, '2on1'),
        partner: { kind: 'existing', coClientId: guest.clientId },
      })
      const who = blocked === 'requester' ? host : guest
      const setBlocked = (deletedAt: Date | null) =>
        harness.db.update(schema.clients).set({ deletedAt }).where(eq(schema.clients.id, who.clientId))
      await setBlocked(new Date())

      for (const res of [await adminSchedule(one, adminAtOne, requestId), await instructorSchedule(one, coachB, requestId)]) {
        const refused = await expectStatus(res, 409)
        assert.equal(refused.error, 'client_blocked', blocked)
        assert.ok(refused.message.includes(who.name))
      }
      assert.equal((await requestRow(requestId)).status, 'pending')
      assert.equal((await sessionsFor(requestId)).length, 0)

      await setBlocked(null)
      await scheduled(requestId)
    }
  })

  test('PT-207 a request waits no longer than the package it holds a session of: it lapses when the package ends, and a longer package or a Dormant one leaves it the studio’s own window', async () => {
    const [config] = await harness.db.select().from(schema.ptBookingConfig).where(eq(schema.ptBookingConfig.tenantId, one.id))
    const jan = await member(one, 'Jan Ends Soon')
    const slots = [{ proposedDate, startTime: '09:00', endTime: '10:00' }]
    const lifeOn = async (expiresAt: Date | null) => {
      const packageId = await givePt(one, jan, '1on1')
      await harness.db.update(schema.clientPackages).set({ expiresAt }).where(eq(schema.clientPackages.id, packageId))
      const row = await requestRow(await requestOk(one, jan, { sessionType: '1on1', clientPackageId: packageId, slots }))
      await expectStatus(await memberCancel(jan, row.id), 200)
      return row.expiresAt!.getTime()
    }

    const soon = new Date(Date.now() + 6 * DAY)
    assert.ok(config!.bookInAdvanceDays > 6, 'the window outlasts the package')
    assert.equal(await lifeOn(soon), soon.getTime())
    const window = Date.now() + config!.bookInAdvanceDays * DAY
    assert.ok(Math.abs((await lifeOn(null)) - window) < 5 * MINUTE)
    assert.ok(Math.abs((await lifeOn(new Date(window + 30 * DAY))) - window) < 5 * MINUTE)
  })

  test('PT-208 a member’s own read says which private sessions they may cancel: each seat on a manual 2on1, but not a partner’s place on the host’s request', async () => {
    const { first, second, secondPackage, requestId, sessionId } = await fullPair('Kay Seats')
    const mine = async (who: Member) => (await myRequests(who)).find(r => r.id === requestId)
    assert.deepEqual([(await mine(first)).role, (await mine(first)).can_cancel], ['requester', true])
    assert.deepEqual([(await mine(second)).role, (await mine(second)).can_cancel], ['partner', true])

    await expectStatus(await memberCancel(second, requestId), 200)
    assert.equal(await sessionsLeft(secondPackage), 10)
    assert.equal((await mine(second)).can_cancel, false, 'the seat is gone')
    assert.equal((await mine(first)).can_cancel, true)
    await startedAgo(sessionId, 180)
    await jobs.scheduledJobs.completeEndedPtSessions()
    assert.equal((await mine(first)).can_cancel, false, 'held')

    const host = await member(one, 'Kit Host')
    const guest = await member(one, 'Kit Guest')
    const requested = await requestOk(one, host, {
      sessionType: '2on1',
      clientPackageId: await givePt(one, host, '2on1'),
      partner: { kind: 'existing', coClientId: guest.clientId },
    })
    for (const step of ['pending', 'scheduled']) {
      if (step === 'scheduled') await scheduled(requested)
      assert.equal((await myRequests(host))[0].can_cancel, true, step)
      assert.equal((await myRequests(guest))[0].can_cancel, false, step)
    }
    await expectStatus(await memberCancel(guest, requested), 403)
  })

  test('PT-209 a request left attended beside a session still to come, as a move once left it, is cancelled by staff with the session back', async () => {
    const lea = await member(one, 'Lea Stranded')
    const packageId = await givePt(one, lea, '1on1')
    const requestId = await requestOk(one, lea, { sessionType: '1on1', clientPackageId: packageId })
    const sessionId = await scheduled(requestId)
    await harness.db.update(schema.ptRequests).set({ status: 'attended' }).where(eq(schema.ptRequests.id, requestId))

    await expectStatus(await adminCancelBody(requestId), 200)
    assert.equal((await sessionRow(sessionId)).lifecycle, 'cancelled')
    assert.equal((await requestRow(requestId)).status, 'cancelled_after_scheduled')
    assert.equal(await sessionsLeft(packageId), 10)
  })

  // ── Recording a session whose time has passed ────────────────────────────

  let pastSlots = 0
  /** Days back, each a day of its own, clear of the other tests' past sessions. */
  const past = () => new Date(Date.now() - (600 + pastSlots++) * DAY)

  const approvalsTo = (who: Member) => mailsTo(who, 'pt_session_approved').then(rows => rows.length)

  const staffCancel = (surface: 'admin' | 'instructor', by: Staff, requestId: string) =>
    harness.app.request(
      surface === 'admin'
        ? `/api/v1/portal/admin/pt-sessions/${requestId}/cancel`
        : `/api/v1/portal/instructor/pt-requests/${requestId}/cancel`,
      {
        method: 'POST',
        headers: { ...by.headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ allow_started: true }),
      },
    )

  const setStatus = (bookingId: string, from: string, to: string) =>
    harness.app.request(`/api/v1/portal/admin/bookings/${bookingId}/status`, {
      method: 'POST',
      headers: { ...adminAtOne.headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from, to }),
    })

  const detailOf = async (sessionId: string) =>
    expectStatus(
      await harness.app.request(`/api/v1/portal/admin/schedule/pt/${sessionId}`, { headers: adminAtOne.headers }),
      200,
    )

  /** A running package's end, set as the sweep would leave one already ended. */
  const endPackage = (clientPackageId: string, expiresAt: Date) =>
    harness.db
      .update(schema.clientPackages)
      .set({ expiresAt, active: false })
      .where(eq(schema.clientPackages.id, clientPackageId))

  test('PT-224 an Admin or an Instructor adds a manual session in the past only with allow_past: held at once, one session paid, nothing emailed, and the completion job leaves it alone', async () => {
    const coach = await staff(one, 'coach-records', 'instructor')
    for (const surface of ['admin', 'instructor'] as const) {
      const who = await member(one, `Pia Past ${surface}`)
      const packageId = await givePt(one, who, '1on1')
      const startsAt = past()
      const add = (allowPast: boolean) => {
        const opts = { startsAt, instructor: coach, allowPast }
        return surface === 'admin'
          ? adminManual(adminAtOne, [{ client_id: who.clientId }], opts)
          : instructorManual(coach, [{ client_id: who.clientId }], opts)
      }

      const refused = await expectStatus(await add(false), 400)
      assert.equal(refused.error, 'starts_at_in_past', surface)
      assert.equal(await sessionsLeft(packageId), 10, surface)

      const { requestId, sessionId } = await manualSession(await add(true))

      assert.equal((await requestRow(requestId)).status, 'attended', surface)
      const [booking, ...more] = await bookingsOn(sessionId)
      assert.equal(more.length, 0, surface)
      assert.deepEqual([booking!.state, booking!.checkInState], ['confirmed', 'pending'], surface)
      assert.equal(await sessionsLeft(packageId), 9, surface)
      assert.ok((await pkg(packageId)).expiresAt! > new Date(), 'a Dormant package starts its clock today')
      assert.equal(await approvalsTo(who), 0, surface)
      // An Instructor names no pay: it waits for an Admin, as any of theirs does.
      assert.equal((await sessionRow(sessionId)).instructorPaySgd, surface === 'admin' ? '60.00' : null)
      const audit = await harness.db
        .select({ payload: schema.auditLog.payload })
        .from(schema.auditLog)
        .where(and(eq(schema.auditLog.targetTable, 'pt_requests'), eq(schema.auditLog.targetId, requestId)))
      assert.match(JSON.stringify(audit), /allow_past/, surface)

      await jobs.scheduledJobs.completeEndedPtSessions()
      await jobs.scheduledJobs.completeEndedPtSessions()
      assert.equal((await requestRow(requestId)).status, 'attended', surface)
      assert.equal(await sessionsLeft(packageId), 9, surface)

      await expectStatus(await setStatus(booking!.id, 'booked', 'attended'), 200)
      await expectStatus(await setStatus(booking!.id, 'attended', 'no_show'), 200)
    }
  })

  test("PT-225 a member's request is scheduled at a past time only with allow_past: by an Admin or the Instructor, held at once, no session debited again and no email", async () => {
    const coach = await staff(one, 'coach-late-entry', 'instructor')
    for (const surface of ['admin', 'instructor'] as const) {
      const who = await member(one, `Rae Record ${surface}`)
      const packageId = await givePt(one, who, '1on1')
      const requestId = await requestOk(one, who, { sessionType: '1on1', clientPackageId: packageId })
      const startsAt = past()
      const schedule = (allowPast: boolean) => {
        const opts = { startsAt, instructor: coach, allowPast }
        return surface === 'admin'
          ? adminSchedule(one, adminAtOne, requestId, opts)
          : instructorSchedule(one, coach, requestId, opts)
      }

      assert.equal((await expectStatus(await schedule(false), 400)).error, 'starts_at_in_past', surface)
      assert.equal((await requestRow(requestId)).status, 'pending', surface)

      const res = await expectStatus(await schedule(true), 201)

      assert.equal(res.pt_request.status, 'attended', surface)
      assert.equal((await requestRow(requestId)).approvalUnseen, false, surface)
      assert.equal(await sessionsLeft(packageId), 9, surface)
      assert.equal(await approvalsTo(who), 0, surface)
      await jobs.scheduledJobs.completeEndedPtSessions()
      assert.equal((await requestRow(requestId)).status, 'attended', surface)
    }
  })

  test("PT-226 a past session is paid by a package that was running on its day, though it has ended since; one that ended before it is refused, and a refusal debits nothing", async () => {
    const who = await member(one, 'Lee Lapsed')
    const packageId = await givePt(one, who, '1on1')
    const startsAt = past()
    await endPackage(packageId, new Date(startsAt.getTime() - DAY))

    const refused = await expectStatus(
      await adminManual(adminAtOne, [{ client_id: who.clientId }], { startsAt, allowPast: true }),
      409,
    )
    assert.equal(refused.error, 'package_expired')
    assert.equal(await sessionsLeft(packageId), 10)

    await endPackage(packageId, new Date(startsAt.getTime() + DAY))
    const read = await expectStatus(
      await harness.app.request(
        `/api/v1/portal/admin/pt-sessions/seat-candidates?client_id=${who.clientId}&session_type=1on1&instructor_id=${coachA.staffId}&starts_at=${startsAt.toISOString()}`,
        { headers: adminAtOne.headers },
      ),
      200,
    )
    assert.equal(read.default_client_package_id, packageId)

    await manualSession(await adminManual(adminAtOne, [{ client_id: who.clientId }], { startsAt, allowPast: true }))
    assert.equal(await sessionsLeft(packageId), 9)
    assert.equal((await pkg(packageId)).active, false, 'spending from it does not bring an ended package back')

    // Never below zero.
    await harness.db
      .update(schema.clientPackages)
      .set({ creditsOrSessionsRemaining: 0 })
      .where(eq(schema.clientPackages.id, packageId))
    const spent = await expectStatus(
      await adminManual(adminAtOne, [{ client_id: who.clientId }], { startsAt: past(), allowPast: true }),
      409,
    )
    assert.equal(spent.error, 'insufficient_pt_credit')
    assert.equal(await sessionsLeft(packageId), 0)
  })

  test('PT-227 a second member is added to a held 2on1 only with allow_past: one session paid, no email, and one marked a no-show is not charged twice', async () => {
    const first = await member(one, 'Kit First')
    const second = await member(one, 'Kit Second')
    await givePt(one, first, '2on1')
    const secondPackage = await givePt(one, second, '2on1')
    const { requestId, sessionId } = await manualSession(
      await adminManual(adminAtOne, [{ client_id: first.clientId }], {
        sessionType: '2on1',
        startsAt: past(),
        allowPast: true,
      }),
    )

    const refused = await expectStatus(await adminAddMember(adminAtOne, sessionId, { client_id: second.clientId }), 409)
    assert.equal(refused.error, 'session_ended')

    await expectStatus(
      await adminAddMember(adminAtOne, sessionId, { client_id: second.clientId, allow_past: true }),
      201,
    )
    assert.equal(await sessionsLeft(secondPackage), 9)
    assert.equal(await approvalsTo(second), 0)
    assert.equal((await requestRow(requestId)).status, 'attended')
    assert.equal((await requestRow(requestId)).coClientId, second.clientId)

    const seat = (await bookingOf(sessionId, second))!
    await expectStatus(await setStatus(seat.id, 'booked', 'no_show'), 200)
    const again = await expectStatus(
      await adminAddMember(adminAtOne, sessionId, { client_id: second.clientId, allow_past: true }),
      409,
    )
    assert.equal(again.error, 'already_no_show')
    assert.equal(await sessionsLeft(secondPackage), 9)
  })

  test('PT-228 an Admin takes back a manual session recorded by mistake, with allow_started: each session returns once, a package it started goes back to Dormant, and nobody is emailed', async () => {
    const who = await member(one, 'Uma Undo')
    const packageId = await givePt(one, who, '1on1')
    const { requestId, sessionId } = await manualSession(
      await adminManual(adminAtOne, [{ client_id: who.clientId }], { startsAt: past(), allowPast: true }),
    )
    assert.equal((await detailOf(sessionId)).cancellable_after_start, true)

    // Without saying so, and from an Instructor either way, it is refused as before.
    assert.equal((await expectStatus(await adminCancel(adminAtOne, requestId), 422)).error, 'session_already_started')
    assert.equal(
      (await expectStatus(await staffCancel('instructor', coachA, requestId), 422)).error,
      'session_already_started',
    )

    // A mark is attendance: it is taken back first.
    const booking = (await bookingsOn(sessionId))[0]!
    await expectStatus(await setStatus(booking.id, 'booked', 'attended'), 200)
    assert.equal((await expectStatus(await staffCancel('admin', adminAtOne, requestId), 409)).error, 'session_already_marked')
    assert.equal(await sessionsLeft(packageId), 9)
    await expectStatus(await setStatus(booking.id, 'attended', 'booked'), 200)

    await expectStatus(await staffCancel('admin', adminAtOne, requestId), 200)

    assert.equal((await requestRow(requestId)).status, 'cancelled_after_scheduled')
    assert.equal((await sessionRow(sessionId)).lifecycle, 'cancelled')
    assert.equal(await sessionsLeft(packageId), 10)
    assert.equal((await pkg(packageId)).expiresAt, null, 'Dormant again')
    assert.equal((await mailTo(who)).length, 0)

    await expectStatus(await staffCancel('admin', adminAtOne, requestId), 200)
    assert.equal(await sessionsLeft(packageId), 10, 'once')
  })

  test('PT-229 allow_started takes back a request scheduled after its time, but not one scheduled ahead that has since started', async () => {
    const who = await member(one, 'Vic Versus')
    const packageId = await givePt(one, who, '1on1')
    const recorded = await requestOk(one, who, { sessionType: '1on1', clientPackageId: packageId })
    await expectStatus(await adminSchedule(one, adminAtOne, recorded, { startsAt: past(), allowPast: true }), 201)
    const ahead = await requestOk(one, who, { sessionType: '1on1', clientPackageId: packageId })
    const aheadSession = await scheduled(ahead)
    await startedAgo(aheadSession, 10)
    // Booked the day before its start, as a session scheduled ahead is.
    await harness.db
      .update(schema.ptSessions)
      .set({ scheduledAt: new Date(Date.now() - DAY) })
      .where(eq(schema.ptSessions.id, aheadSession))
    assert.equal((await detailOf(aheadSession)).cancellable_after_start, false)

    assert.equal((await expectStatus(await staffCancel('admin', adminAtOne, ahead), 422)).error, 'session_already_started')
    await expectStatus(await staffCancel('admin', adminAtOne, recorded), 200)

    assert.equal(await sessionsLeft(packageId), 9, 'only the recorded one comes back')
    assert.ok(!(await mailTo(who)).includes('pt_request_cancelled'))
  })

  test('PT-232 taking back the session that started a package, after the package has ended, returns it Dormant and usable', async () => {
    const who = await member(one, 'Wes Ended')
    const packageId = await givePt(one, who, '1on1')
    const { requestId } = await manualSession(
      await adminManual(adminAtOne, [{ client_id: who.clientId }], { startsAt: past(), allowPast: true }),
    )
    await endPackage(packageId, new Date(Date.now() - MINUTE))

    await expectStatus(await staffCancel('admin', adminAtOne, requestId), 200)

    const after = await pkg(packageId)
    assert.deepEqual([after.creditsOrSessionsRemaining, after.expiresAt, after.active], [10, null, true])
    await manualSession(await adminManual(adminAtOne, [{ client_id: who.clientId }]))
    assert.equal(await sessionsLeft(packageId), 9)
  })

  test('PT-233 taking back the session that started a package leaves its clock running while another booking still sits on it', async () => {
    const who = await member(one, 'Xia Two')
    const packageId = await givePt(one, who, '1on1')
    const first = await manualSession(
      await adminManual(adminAtOne, [{ client_id: who.clientId }], { startsAt: past(), allowPast: true }),
    )
    await manualSession(await adminManual(adminAtOne, [{ client_id: who.clientId }]))
    const ends = (await pkg(packageId)).expiresAt

    await expectStatus(await staffCancel('admin', adminAtOne, first.requestId), 200)

    assert.equal(await sessionsLeft(packageId), 9)
    assert.deepEqual((await pkg(packageId)).expiresAt, ends)
  })

  /** An hour that ended a day and more ago: what the check-in nag looks back over. */
  const hoursAgo = (hours: number) => new Date(Date.now() - hours * HOUR)

  test('PT-234 a private session recorded a day or more late sends its Instructor no check-in nag', async () => {
    const coach = await staff(one, 'coach-nag', 'instructor')
    const who = await member(one, 'Yan Late')
    const packageId = await givePt(one, who, '1on1')
    await manualSession(
      await adminManual(adminAtOne, [{ client_id: who.clientId }], { startsAt: hoursAgo(30), instructor: coach, allowPast: true }),
    )
    const requestId = await requestOk(one, who, { sessionType: '1on1', clientPackageId: packageId })
    await expectStatus(
      await adminSchedule(one, adminAtOne, requestId, { startsAt: hoursAgo(40), instructor: coach, allowPast: true }),
      201,
    )

    await jobs.scheduledJobs.sendCheckInNags()

    const nags = await harness.db
      .select()
      .from(schema.emailLog)
      .where(and(eq(schema.emailLog.recipientEmail, emailFor(`coach-nag-${one.slug}`)), eq(schema.emailLog.templateSlug, 'checkin_nag')))
    assert.equal(nags.length, 0)
  })

  test('PT-235 the Instructor gets no bell Update for a session recorded after it ended, nor when it is taken back', async () => {
    const coach = await staff(one, 'coach-quiet', 'instructor')
    const who = await member(one, 'Zed Quiet')
    const packageId = await givePt(one, who, '1on1')
    const updates = () =>
      harness.db.select().from(schema.staffUpdates).where(eq(schema.staffUpdates.recipientStaffId, coach.staffId))

    const manual = await manualSession(
      await adminManual(adminAtOne, [{ client_id: who.clientId }], { startsAt: past(), instructor: coach, allowPast: true }),
    )
    assert.equal((await updates()).length, 0, 'manual add')
    const requestId = await requestOk(one, who, { sessionType: '1on1', clientPackageId: packageId })
    await expectStatus(
      await adminSchedule(one, adminAtOne, requestId, { startsAt: past(), instructor: coach, allowPast: true }),
      201,
    )
    assert.equal((await updates()).length, 0, 'request')

    for (const taken of [manual.requestId, requestId]) {
      await expectStatus(await staffCancel('admin', adminAtOne, taken), 200)
    }
    assert.equal((await updates()).length, 0, 'taken back')
  })

  test('PT-236 allow_started does not take back a manual session that was booked ahead and then held', async () => {
    const who = await member(one, 'Abi Ahead')
    const packageId = await givePt(one, who, '1on1')
    const { requestId, sessionId } = await manualSession(await adminManual(adminAtOne, [{ client_id: who.clientId }]))
    await startedAgo(sessionId, 120)
    // Booked the day before its start, as a session scheduled ahead is.
    await harness.db
      .update(schema.ptSessions)
      .set({ scheduledAt: new Date(Date.now() - DAY) })
      .where(eq(schema.ptSessions.id, sessionId))

    assert.equal((await detailOf(sessionId)).cancellable_after_start, false)
    assert.equal((await expectStatus(await staffCancel('admin', adminAtOne, requestId), 422)).error, 'session_already_started')
    assert.equal(await sessionsLeft(packageId), 9)
  })

  // ── A member permanently deleted ─────────────────────────────────────────

  const deletePermanently = (who: Member) =>
    harness.app.request(`/api/v1/portal/admin/clients/${who.clientId}/permanently`, {
      method: 'DELETE',
      headers: adminAtOne.headers,
    })

  const mailTo = async (who: Member) =>
    (
      await harness.db
        .select({ slug: schema.emailLog.templateSlug })
        .from(schema.emailLog)
        .where(eq(schema.emailLog.recipientEmail, who.email))
    ).map(m => m.slug)

  test('CUS-45 permanently deleting a member cancels the private sessions they still had to come, freeing the coach and room and telling a 2-on-1 partner with their session back, and keeps the ones held', async () => {
    const kept: string[] = []
    try {
      // Their own request: 1on1, and a 2on1 whose partner paid nothing.
      const max = await member(one, 'Max Leaves')
      const guest = await member(one, 'Max Guest')
      const own = await requestOk(one, max, { sessionType: '1on1', clientPackageId: await givePt(one, max, '1on1') })
      const ownAt = far()
      const ownSession = await scheduled(own, { startsAt: ownAt })
      const pairs = await givePt(one, max, '2on1')
      const askPair = () =>
        requestOk(one, max, { sessionType: '2on1', clientPackageId: pairs, partner: { kind: 'existing', coClientId: guest.clientId } })
      const pairSession = await scheduled(await askPair())
      const heldRequest = await askPair()
      const heldSession = await scheduled(heldRequest)
      await held(heldRequest, heldSession)
      kept.push(ownSession, pairSession, heldSession)
      await expectStatus(await deletePermanently(max), 200)

      for (const id of [ownSession, pairSession]) assert.equal((await sessionRow(id)).lifecycle, 'cancelled')
      assert.deepEqual((await bookingsOn(pairSession)).map(b => [b.clientId, b.state]), [[guest.clientId, 'cancelled']])
      const heldRow = await sessionRow(heldSession)
      assert.deepEqual([heldRow.lifecycle, heldRow.instructorPaySgd], ['active', '60.00'], 'its instructor is still owed')
      assert.equal((await mailTo(guest)).filter(s => s === 'pt_request_cancelled').length, 1)
      assert.ok(!(await mailTo(max)).includes('pt_request_cancelled'), 'nothing is sent to the address deleted')
      // The coach is told, without the member's name.
      const told = await harness.db
        .select()
        .from(schema.staffUpdates)
        .where(and(eq(schema.staffUpdates.recipientStaffId, coachA.staffId), eq(schema.staffUpdates.kind, 'session_cancelled_by_admin')))
      for (const id of [ownSession, pairSession]) {
        const updates = told.filter(u => (u.payload as { sessionId?: string }).sessionId === id)
        assert.equal(updates.length, 1)
        assert.ok(!JSON.stringify(updates[0]).includes(max.name))
      }
      // The slot is free again.
      const nia = await member(one, 'Nia Takes Slot')
      await scheduled(await requestOk(one, nia, { sessionType: '1on1', clientPackageId: await givePt(one, nia, '1on1') }), {
        startsAt: ownAt,
      })

      // A manual 2on1, each seat paid on its own: whichever of the two is deleted.
      for (const leaver of ['first', 'second'] as const) {
        const pair = await fullPair(`Oz Deleted ${leaver}`)
        kept.push(pair.sessionId)
        const [gone, stays, staysOn] =
          leaver === 'first' ? [pair.first, pair.second, pair.secondPackage] : [pair.second, pair.first, pair.firstPackage]
        await expectStatus(await deletePermanently(gone), 200)

        assert.equal((await sessionRow(pair.sessionId)).lifecycle, 'cancelled', leaver)
        assert.equal(await sessionsLeft(staysOn), 10, leaver)
        assert.equal((await bookingOf(pair.sessionId, stays))?.refundOutcome, 'session_returned')
        assert.ok((await mailTo(stays)).includes('admin_cancel_pt'), leaver)
        const [mine] = await myRequests(stays)
        assert.equal(mine?.status, 'cancelled_after_scheduled', 'their app still says what became of it')
      }
    } finally {
      // Kept without the request this file's cleanup finds a session by.
      for (const id of kept) {
        await harness.db.execute(sql`UPDATE pt_requests SET scheduled_pt_session_id = NULL WHERE scheduled_pt_session_id = ${id}`)
        await harness.db.execute(sql`DELETE FROM cancellations WHERE booking_id IN (SELECT id FROM bookings WHERE pt_session_id = ${id})`)
        await harness.db.execute(sql`DELETE FROM bookings WHERE pt_session_id = ${id}`)
        await harness.db.execute(sql`DELETE FROM pt_session_clients WHERE pt_session_id = ${id}`)
        await harness.db.execute(sql`DELETE FROM pt_sessions WHERE id = ${id}`)
      }
      // The packages stay as the studio's accounts, nobody's now.
      await harness.db.execute(
        sql`DELETE FROM client_packages WHERE client_id IS NULL AND source_pt_package_id IN (${one.pt['1on1']}, ${one.pt['2on1']})`,
      )
    }
  })
})
