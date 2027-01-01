import { after, before, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { and, eq, lte, sql } from 'drizzle-orm'
import { frontendOrigin, integrationTestsEnabled, SKIP_REASON, startTestApp, inTenantContext, type TestApp } from '../../../src/test/harness'
import { withEnv } from '../../../src/test/with-env'
import { buildEmailTemplates } from '../../../src/db/seed/email-copy'

const OPERATOR = 'mindbody-operator@platform.test'

/**
 * The Mindbody migration's first slice, end to end, at the one seam that
 * matters: fixture reports and a fixture config go through the transform, the
 * zip goes through the super portal's own import route into a Tenant
 * provisioned the way the runbook says (no first admin), and everything after
 * that is asked of the platform the way a member, an admin or the operator
 * would ask it. Nothing here reads the transform's row JSON.
 *
 * The fixture studio and its people are invented (`fixtures/` beside this file).
 */
describe('a Mindbody studio, transformed and imported', { skip: integrationTestsEnabled ? false : SKIP_REASON }, () => {
  withEnv({ PLATFORM_ADMIN_EMAIL: OPERATOR })

  let harness!: TestApp
  let schema!: typeof import('../../../src/db/schema')
  let provision!: typeof import('../../../src/services/tenants/provision')
  let tenants!: typeof import('../../../src/services/tenants/tenants')
  let transform!: typeof import('./transform')
  let ensureAuthUser!: typeof import('../../../src/services/auth/auth-users')['ensureAuthUser']
  let operator!: Record<string, string>

  const FIXTURES = path.join(__dirname, 'fixtures')
  const run = Date.now().toString(36)
  let studios = 0

  before(async () => {
    harness = await startTestApp()
    schema = await import('../../../src/db/schema')
    provision = await import('../../../src/services/tenants/provision')
    tenants = await import('../../../src/services/tenants/tenants')
    transform = await import('./transform')
    ;({ ensureAuthUser } = await import('../../../src/services/auth/auth-users'))
    operator = await harness.signInAs('platform', OPERATOR, null)
    // A run killed mid-flight never reaches `after`, so clear any studio an
    // earlier run left behind before making new ones. Only stale ones: a run
    // going on beside this one (another checkout, a hook) is still using its own.
    await deleteStudios('mb-%', 60 * 60 * 1000)
  })

  after(async () => {
    // `before` may have thrown — don't mask the real failure with a teardown one.
    if (!harness) return
    // Every studio this run made. Left behind, their catalogues (a "Vinyasa
    // Flow", members, bookings) pile up in the shared test database under
    // names another suite's purge may also match.
    await deleteStudios(`mb-${run}-%`)
    for (const dir of reportCopies) rmSync(dir, { recursive: true, force: true })
    await harness.close()
  })

  /** Delete every fixture studio whose Slug matches, the way the super portal does: suspend, then delete by name. */
  async function deleteStudios(pattern: string, olderThanMs = 0) {
    const { deleteTenant } = await import('../../../src/services/tenants/delete')
    const cutoff = new Date(Date.now() - olderThanMs)
    const doomed = await harness.db
      .select({ id: schema.tenants.id, slug: schema.tenants.slug })
      .from(schema.tenants)
      .where(and(sql`${schema.tenants.slug} LIKE ${pattern}`, lte(schema.tenants.createdAt, cutoff)))
    for (const studio of doomed) {
      await harness.db.update(schema.tenants).set({ status: 'suspended' }).where(eq(schema.tenants.id, studio.id))
      await deleteTenant({ tenantId: studio.id, confirmSlug: studio.slug })
    }
  }

  /** A change to the fixture config, for a studio that wants something else of it. */
  type Edit = (config: Record<string, any>) => void

  /** The fixture, transformed for one Tenant: from its own reports, or from another folder of them. */
  async function transformFor(tenant: { id: string; slug: string }, edit?: Edit, reportsDir = path.join(FIXTURES, 'reports')) {
    const config = JSON.parse(readFileSync(path.join(FIXTURES, 'config.json'), 'utf8')) as Record<string, any>
    config.studio.slug = tenant.slug
    // The links in the email copy are this environment's, as they would be on staging.
    config.originPatterns = process.env.TENANT_ORIGIN_PATTERNS
    edit?.(config)
    return transform.transformMindbody({ reportsDir, config, tenantId: tenant.id, local: true })
  }

  /** A Tenant provisioned the way the runbook says — no first admin — and the fixture transformed for it. */
  async function transformedStudio(edit?: Edit, reportsDir?: string) {
    const slug = `mb-${run}-${++studios}`
    const { tenant } = await provision.provisionTenant({ slug, name: 'Mindbody Fixture Studio' })
    return { tenant, slug, ...(await transformFor(tenant, edit, reportsDir)) }
  }

  /**
   * The fixture's reports, with a Sales (Detail Accrual) workbook saying how
   * its own Big Spenders sales were paid — the fixture's is invented sales of
   * its own — as `[sale number, Mindbody's method, amount]`. A folder of its own,
   * removed when the run ends.
   */
  const reportCopies: string[] = []
  async function reportsPaidBy(payments: [string, string, number][]) {
    const { writeXlsx } = await import('../download/xlsx-write')
    const dir = mkdtempSync(path.join(os.tmpdir(), 'mb-sales-'))
    reportCopies.push(dir)
    cpSync(path.join(FIXTURES, 'reports'), dir, { recursive: true })
    const rows = [
      ['Sale ID', 'Item Total', 'Total Paid w/ Payment Method', 'Payment Method'],
      ...payments.map(([sale, method, amount]) => [sale, String(amount), String(amount), method]),
    ]
    writeFileSync(path.join(dir, 'Sales', '44 Sales', '44 Sales - Detail Accrual.xlsx'), await writeXlsx(rows, 'Sales'))
    return dir
  }

  /** The studio as it is with its past brought across from a cutoff. */
  const withHistory = (purchases = false): Edit => config => {
    config.history = { from: '2026-06-01', purchases }
  }

  async function importZip(tenantId: string, zip: Buffer, fields: Record<string, string> = {}) {
    const form = new FormData()
    form.append('archive', new File([new Uint8Array(zip)], 'studio.zip', { type: 'application/zip' }))
    for (const [name, value] of Object.entries(fields)) form.append(name, value)
    const res = await harness.app.request(`/api/v1/platform/tenants/${tenantId}/import`, {
      method: 'POST',
      headers: operator,
      body: form,
    })
    return { status: res.status, body: (await res.json()) as Record<string, any> }
  }

  const get = (url: string, headers: Record<string, string>) => harness.app.request(url, { headers })
  const post = (url: string, headers: Record<string, string>) =>
    harness.app.request(url, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: '{}' })

  const count = async (table: string, tenantId: string) => {
    const [row] = await harness.db.execute<{ n: number }>(
      sql`SELECT count(*)::int AS n FROM ${sql.identifier(table)} WHERE tenant_id = ${tenantId}`,
    )
    return row!.n
  }

  test('the zip imports into a freshly provisioned studio, which opens, and its people can sign in', async () => {
    // A member who is already on the platform at another studio has a login
    // there. Logins are per studio: the import makes this studio its own,
    // and leaves the other studio's alone.
    const existing = await ensureAuthUser(harness.db, 'client', {
      tenantId: harness.tenants.one.id,
      email: 'ada.reuse@example.test',
      name: 'Ada Reuse',
    })

    const studio = await transformedStudio()
    assert.equal((await tenants.loadTenantById(studio.tenant.id))?.status, 'suspended')

    const imported = await importZip(studio.tenant.id, studio.zip)
    assert.equal(imported.status, 200, JSON.stringify(imported.body))
    assert.equal(imported.body.opened, true, 'the archive brought an admin, so the studio opens')
    assert.equal(imported.body.remapped, false, 'ids are kept as the transform wrote them')
    assert.equal((await tenants.loadTenantById(studio.tenant.id))?.status, 'active')

    // A member signs in with the email they used at the studio, and is themselves.
    const jane = await harness.signInAs('client', 'jane.doe@example.test', studio)
    const me = await get('/api/v1/me', jane)
    assert.equal(me.status, 200, await me.clone().text())
    assert.equal(((await me.json()) as { name: string }).name, 'Jane Doe')

    const [ada] = await harness.db
      .select({ authUserId: schema.clients.authUserId })
      .from(schema.clients)
      .where(and(eq(schema.clients.tenantId, studio.tenant.id), eq(schema.clients.email, 'ada.reuse@example.test')))
    assert.ok(ada?.authUserId, 'the imported member has a login')
    assert.notEqual(ada.authUserId, existing, "an email at another studio gets a login of this studio's own")
    const [elsewhere] = await harness.db
      .select({ id: schema.clientAuthUsers.id })
      .from(schema.clientAuthUsers)
      .where(eq(schema.clientAuthUsers.id, existing))
    assert.ok(elsewhere, "the other studio's login is untouched")

    // The owner is an active Admin from the first minute.
    const owner = await harness.signInAs('staff', 'owner@example.test', studio)
    const ownerMe = await get('/api/v1/portal/auth/me', owner)
    assert.equal(ownerMe.status, 200, await ownerMe.clone().text())
    assert.equal(((await ownerMe.json()) as { role: string }).role, 'admin')

    // Everyone else is pending, with an invitation the owner can resend.
    const listed = await get('/api/v1/portal/admin/staff', owner)
    assert.equal(listed.status, 200, await listed.clone().text())
    const { invitations } = (await listed.json()) as { invitations: { id: string; email: string; status: string }[] }
    assert.deepEqual(
      invitations.map(i => i.email).sort(),
      ['frank@example.test', 'ivy@example.test'],
    )
    const ivy = invitations.find(i => i.email === 'ivy@example.test')!
    const resent = await post(`/api/v1/portal/admin/staff/invitations/${ivy.id}/resend`, owner)
    assert.equal(resent.status, 200, await resent.clone().text())

    // A teacher who is only history is archived, and cannot get in.
    const oldTeacherEmail = studio.archive.rows.staff_users!.find(r => r.status === 'archived')!.email as string
    const oldTeacher = await harness.signInAs('staff', oldTeacherEmail, studio)
    const refused = await get('/api/v1/portal/auth/me', oldTeacher)
    assert.equal(refused.status, 403, await refused.clone().text())

    // The studio shell.
    const rooms = await harness.db
      .select({ name: schema.rooms.name, capacity: schema.rooms.capacity })
      .from(schema.rooms)
      .where(eq(schema.rooms.tenantId, studio.tenant.id))
    assert.deepEqual(
      rooms.map(r => `${r.name}:${r.capacity}`).sort(),
      ['Hot Room:15', 'Riverside Studio:12', 'Studio 2 - Normal Room:20'],
    )
    assert.equal(await count('locations', studio.tenant.id), 2)
    // Hatha and Vinyasa Flow, plus the Personal Training focus the PT import needs.
    assert.equal(await count('class_types', studio.tenant.id), 3)
    // All of them in the studio's one Entity, which came across in the archive.
    const studioEntities = await harness.db.select({ id: schema.entities.id }).from(schema.entities).where(eq(schema.entities.tenantId, studio.tenant.id))
    assert.equal(studioEntities.length, 1)
    const placed = await harness.db.select({ entityId: schema.classTypes.entityId }).from(schema.classTypes).where(eq(schema.classTypes.tenantId, studio.tenant.id))
    assert.deepEqual(placed.map(r => r.entityId), [studioEntities[0]!.id, studioEntities[0]!.id, studioEntities[0]!.id])
    // Every template a provisioned studio gets: exactly the ones the seed builds.
    assert.equal(
      await count('email_templates', studio.tenant.id),
      buildEmailTemplates({ clientUrl: 'https://app.test', portalUrl: 'https://portal.test', studio: { name: 'Test Studio' } }).length,
    )
    assert.equal(await count('clients', studio.tenant.id), 8)

    // A member cancellation reads the policy, and finds the studio's own.
    const policy = inTenantContext(await import('../../../src/services/policy/evaluate-cancellation'))
    const [client] = await harness.db
      .select({ id: schema.clients.id })
      .from(schema.clients)
      .where(and(eq(schema.clients.tenantId, studio.tenant.id), eq(schema.clients.email, 'jane.doe@example.test')))
    const verdict = await policy.evaluateCancellation({
      tenantId: studio.tenant.id,
      clientId: client!.id,
      kind: 'class',
      sessionStartsAt: new Date(Date.now() + 48 * 3_600_000),
      now: new Date(),
    })
    assert.equal(verdict.windowHours, 12)
  })

  test('every admin the config lists signs in to the portal as an Admin, with no invitation to accept', async () => {
    const studio = await transformedStudio(config => {
      config.studio.admins = [
        { email: 'owner@example.test', name: null },
        { email: 'helper@agency.example', name: 'Agency Helper' },
      ]
    })
    const imported = await importZip(studio.tenant.id, studio.zip)
    assert.equal(imported.status, 200, JSON.stringify(imported.body))

    for (const email of ['owner@example.test', 'helper@agency.example']) {
      const admin = await harness.signInAs('staff', email, studio)
      const me = await get('/api/v1/portal/auth/me', admin)
      assert.equal(me.status, 200, `${email}: ${await me.clone().text()}`)
      assert.equal(((await me.json()) as { role: string }).role, 'admin', email)
    }
    const helper = await harness.signInAs('staff', 'helper@agency.example', studio)
    const listed = await get('/api/v1/portal/admin/staff', helper)
    assert.equal(listed.status, 200, await listed.clone().text())
    const { invitations } = (await listed.json()) as { invitations: { email: string }[] }
    assert.ok(!invitations.some(i => i.email === 'helper@agency.example'), 'an admin who can already sign in is not invited')
  })

  test('staff onboarded on import: active by name, no invitations, a first password by reset; no email means no login', async () => {
    const studio = await transformedStudio(config => {
      config.staffOnboarding = 'active'
      config.staff.push({ mindbodyName: 'Nora Noemail', migrate: 'active', email: null, role: 'instructor', teaches: true, noLogin: true })
    })
    const imported = await importZip(studio.tenant.id, studio.zip)
    assert.equal(imported.status, 200, JSON.stringify(imported.body))

    const owner = await harness.signInAs('staff', 'owner@example.test', studio)
    const listed = await get('/api/v1/portal/admin/staff', owner)
    assert.equal(listed.status, 200, await listed.clone().text())
    const { staff, invitations } = (await listed.json()) as {
      staff: { id: string; name: string; email: string; role: string; status: string }[]
      invitations: unknown[]
    }
    assert.deepEqual(invitations, [], 'nobody is waiting on an invitation')
    const byName = new Map(staff.map(s => [s.name, s]))
    assert.deepEqual([byName.get('Ivy Instructor')?.status, byName.get('Ivy Instructor')?.role], ['active', 'instructor'])
    const nora = byName.get('Nora Noemail')!
    assert.deepEqual([nora.status, nora.role], ['active', 'instructor'], 'listed by name among the instructors')

    // Ivy has no password yet: she asks for a reset on her studio's portal, follows the link, and is in.
    const { discardedMail } = await import('../../../src/lib/mailer')
    const portal = { 'X-Tenant-Slug': studio.slug, Origin: frontendOrigin('staff', studio) }
    const json = { ...portal, 'Content-Type': 'application/json' }
    const requested = await harness.app.request('/api/v1/auth/staff/request-password-reset', {
      method: 'POST',
      headers: json,
      body: JSON.stringify({ email: 'ivy@example.test', redirectTo: `${portal.Origin}/reset-password` }),
    })
    assert.equal(requested.status, 200, await requested.clone().text())
    const mail = [...discardedMail].reverse().find(m => m.to === 'ivy@example.test')
    assert.ok(mail, 'the reset went to Ivy (the test transport, never Resend)')
    const link = new URL(mail.html.match(/href="([^"]*\/reset-password\/[^"]+)"/)![1]!.replace(/&amp;/g, '&'))
    const opened = await harness.app.request(link.pathname + link.search)
    const token = new URL(opened.headers.get('location')!).searchParams.get('token')!
    const reset = await harness.app.request('/api/v1/auth/staff/reset-password', {
      method: 'POST',
      headers: json,
      body: JSON.stringify({ token, newPassword: 'correct horse battery staple' }),
    })
    assert.equal(reset.status, 200, await reset.clone().text())
    const signedIn = await harness.app.request('/api/v1/auth/staff/sign-in/email', {
      method: 'POST',
      headers: json,
      body: JSON.stringify({ email: 'ivy@example.test', password: 'correct horse battery staple' }),
    })
    assert.equal(signedIn.status, 200, await signedIn.clone().text())
    const me = await get('/api/v1/portal/auth/me', { ...portal, Authorization: `Bearer ${signedIn.headers.get('set-auth-token')}` })
    assert.equal(me.status, 200, await me.clone().text())
    assert.equal(((await me.json()) as { role: string }).role, 'instructor')

    // Nora has no mailbox: no set-password link is sent anywhere.
    const before = discardedMail.length
    const refused = await post(`/api/v1/portal/admin/staff/${nora.id}/resend-invitation`, owner)
    assert.equal(refused.status, 400, await refused.clone().text())
    assert.equal(discardedMail.length, before)
  })

  /* ── Packages ─────────────────────────────────────────────────────── */

  type MemberPackage = {
    id: string
    kind: string
    package_name: string
    credits_or_sessions_remaining: number | null
    expires_at: string | null
    active: boolean
    dormant: boolean
    validity_days: number | null
    unlimited_location: { name: string } | string | null
    cross_location_paid_sgd: string | null
  }

  /** A studio imported and open, with what the tests below need to put a class on its timetable. */
  async function importedStudio(edit?: Edit, reportsDir?: string) {
    const studio = await transformedStudio(edit, reportsDir)
    const imported = await importZip(studio.tenant.id, studio.zip)
    assert.equal(imported.status, 200, JSON.stringify(imported.body))

    const tenantId = studio.tenant.id
    const classesSvc = inTenantContext(await import('../../../src/services/schedule/classes'))
    const [owner] = await harness.db
      .select({ id: schema.staffUsers.id })
      .from(schema.staffUsers)
      .where(and(eq(schema.staffUsers.tenantId, tenantId), eq(schema.staffUsers.email, 'owner@example.test')))
    // A class is taught by someone whose role is instructor; the owner is an Admin.
    const [ivy] = await harness.db
      .select({ id: schema.staffUsers.id })
      .from(schema.staffUsers)
      .where(and(eq(schema.staffUsers.tenantId, tenantId), eq(schema.staffUsers.email, 'ivy@example.test')))
    const rooms = await harness.db.select().from(schema.rooms).where(eq(schema.rooms.tenantId, tenantId))
    // By name: the imported PT focus is a Class Type too, and no class is held under it.
    const [classType] = await harness.db
      .select()
      .from(schema.classTypes)
      .where(and(eq(schema.classTypes.tenantId, tenantId), eq(schema.classTypes.name, 'Hatha')))
    let classes = 0

    /** A class a few days out, in the named room. */
    const newClass = async (roomName: string) => {
      const room = rooms.find(r => r.name === roomName)!
      const startsAt = new Date(Date.now() + (3 + classes++) * 24 * 3_600_000)
      const cls = await classesSvc.createClass(tenantId, {
        classTypeId: classType!.id,
        mainInstructorId: ivy!.id,
        locationId: room.locationId,
        roomId: room.id,
        startsAt,
        endsAt: new Date(startsAt.getTime() + 3_600_000),
        capacityOnline: 10,
        capacityWaitlist: 0,
        capacityBuffer: 0,
        creditCost: 1,
        instructorPaySgd: 50,
        createdByStaffId: owner!.id,
      })
      return cls.id
    }

    const member = async (email: string) => {
      const headers = await harness.signInAs('client', email, studio)
      const packages = async () => {
        const res = await get('/api/v1/me/packages', headers)
        assert.equal(res.status, 200, await res.clone().text())
        return ((await res.json()) as { client_packages: MemberPackage[] }).client_packages
      }
      /** Books the class, paid by the package named, else by the Default payer. */
      const book = async (classId: string, clientPackageId?: string) => {
        const res = await harness.app.request('/api/v1/me/bookings/class', {
          method: 'POST',
          headers: { ...headers, 'Content-Type': 'application/json' },
          body: JSON.stringify({ class_id: classId, ...(clientPackageId ? { client_package_id: clientPackageId } : {}) }),
        })
        const body = (await res.json()) as Record<string, any>
        assert.equal(res.status, 201, JSON.stringify(body))
        return body.booking_id as string
      }
      const cancel = async (bookingId: string) => {
        const res = await harness.app.request(`/api/v1/me/bookings/${bookingId}`, { method: 'DELETE', headers })
        assert.equal(res.status, 200, await res.clone().text())
        return (await res.json()) as { refund_outcome: string }
      }
      return { headers, packages, book, cancel }
    }

    return { ...studio, tenantId, ownerId: owner!.id, newClass, member }
  }

  test('CXL-01 a migrated class pack keeps its credits and expiry; booking spends one and cancelling returns it', async () => {
    const studio = await importedStudio()
    const jane = await studio.member('jane.doe@example.test')
    const pack = async () => (await jane.packages()).find(p => p.package_name === 'Class Pack - Bundle of 10')!

    const before = await pack()
    assert.equal(before.credits_or_sessions_remaining, 5, 'six left in Mindbody, one of them already booked')
    assert.equal(before.expires_at, '2090-03-01T15:59:59.000Z')
    assert.equal(before.dormant, false)

    const bookingId = await jane.book(await studio.newClass('Hot Room'))
    assert.equal((await pack()).credits_or_sessions_remaining, 4)

    const cancelled = await jane.cancel(bookingId)
    assert.equal(cancelled.refund_outcome, 'credit_returned')
    assert.equal((await pack()).credits_or_sessions_remaining, 5)
  })

  test('a second live class pack runs beside the first with its own expiry: the soonest-ending pays by default, and the member may pick the other', async () => {
    const studio = await importedStudio()
    const jane = await studio.member('jane.doe@example.test')
    const held = await jane.packages()
    const first = held.find(p => p.package_name === 'Class Pack - Bundle of 10')!
    const second = held.find(p => p.package_name === 'Class Pack - Bundle of 20')!
    assert.deepEqual(
      [second.dormant, second.expires_at, second.credits_or_sessions_remaining, second.validity_days],
      [false, '2090-06-01T15:59:59.000Z', 20, 120],
      'started in Mindbody, so running with its Mindbody expiry and the catalogue s validity',
    )
    const balances = async () => {
      const now = await jane.packages()
      return [first, second].map(p => now.find(n => n.id === p.id)!.credits_or_sessions_remaining)
    }

    // Nobody picks: the Default payer, the one ending soonest.
    await jane.book(await studio.newClass('Hot Room'))
    assert.deepEqual(await balances(), [4, 20])

    // Jane picks the later one: it pays, and its expiry stays its own.
    await jane.book(await studio.newClass('Hot Room'), second.id)
    assert.deepEqual(await balances(), [4, 19])
    assert.equal((await jane.packages()).find(p => p.id === second.id)!.expires_at, '2090-06-01T15:59:59.000Z')
  })

  test('a migrated Unlimited Plan keeps its expiry and Home Location, and with a migrated access pass covers both', async () => {
    const studio = await importedStudio()
    const rick = await studio.member('rick.roe@example.test')
    const [plan, ...others] = await rick.packages()
    assert.deepEqual(others, [])
    assert.deepEqual([plan!.kind, plan!.expires_at, plan!.cross_location_paid_sgd], ['unlimited', '2090-02-01T15:59:59.000Z', '120.00'])
    assert.match(JSON.stringify(plan!.unlimited_location), /Main Hall/)

    await rick.book(await studio.newClass('Hot Room'))
    await rick.book(await studio.newClass('Riverside Studio'))
  })

  test('a migrated PT package keeps its sessions and expiry', async () => {
    const studio = await importedStudio()
    const mei = await studio.member('mei@example.test')
    const [pt] = await mei.packages()
    assert.deepEqual(
      [pt!.kind, pt!.package_name, pt!.credits_or_sessions_remaining, pt!.expires_at],
      ['pt', 'PT - Bundle of 10', 7, '2090-04-01T15:59:59.000Z'],
    )
  })

  test('a ClassPass member s live pass is a $0 package that books a class', async () => {
    const studio = await importedStudio()
    const ada = await studio.member('ada.reuse@example.test')
    const [pass] = await ada.packages()
    assert.deepEqual([pass!.package_name, pass!.credits_or_sessions_remaining], ['ClassPass', 1])
    await ada.book(await studio.newClass('Hot Room'))
    assert.equal((await ada.packages())[0]!.credits_or_sessions_remaining, 0)
  })

  test('a member who had a trial in Mindbody cannot have another', async () => {
    const studio = await importedStudio()
    const staffSale = inTenantContext(await import('../../../src/services/packages/staff-sale'))
    const [jane] = await harness.db
      .select({ id: schema.clients.id })
      .from(schema.clients)
      .where(and(eq(schema.clients.tenantId, studio.tenantId), eq(schema.clients.email, 'jane.doe@example.test')))
    const [trial] = await harness.db
      .select({ id: schema.classPackages.id })
      .from(schema.classPackages)
      .where(and(eq(schema.classPackages.tenantId, studio.tenantId), eq(schema.classPackages.isTrial, true)))

    await assert.rejects(
      staffSale.addPackageByStaff(studio.tenantId, {
        requestId: randomUUID(),
        clientId: jane!.id,
        packageKind: 'class',
        packageId: trial!.id,
        priceSgd: '0',
        totalSgd: '0',
        method: 'gift',
        note: 'a second trial',
        processedBy: 'customer',
        actedByStaffId: studio.ownerId,
      }),
      (err: { code?: string }) => err.code === 'trial_already_used',
    )
    const jane2 = await studio.member('jane.doe@example.test')
    const res = await get('/api/v1/me/packages', jane2.headers)
    assert.equal(((await res.json()) as { entitlements: { trial_used: boolean } }).entitlements.trial_used, true)
  })

  test('sell products are on sale at the config s price; legacy ones are not on sale', async () => {
    const studio = await importedStudio()
    // Signed out, as the studio's own site would ask.
    const res = await get('/api/v1/public/packages', { Origin: frontendOrigin('client', studio), 'X-Tenant-Slug': studio.slug })
    assert.equal(res.status, 200, await res.clone().text())
    const body = (await res.json()) as { class_packages: { name: string; price_sgd: string }[]; pt_packages: { name: string; price_sgd: string }[] }
    assert.deepEqual(
      body.class_packages.map(p => `${p.name}:${p.price_sgd}`).sort(),
      ['2 Trial Classes:10.00', 'Class Pack - Bundle of 10:260.00', 'Unlimited 12:1700.00'],
      'Bundle of 20 and ClassPass are legacy: held, and not sold',
    )
    assert.deepEqual(body.pt_packages.map(p => `${p.name}:${p.price_sgd}`), ['PT - Bundle of 10:1200.00'])
  })

  test('SUP-43 every imported package, sold or held, is in the studio\'s one Entity, which the zip carries', async () => {
    const studio = await importedStudio()
    const owner = await harness.signInAs('staff', 'owner@example.test', studio)
    const read = async (path: string) => {
      const res = await get(`/api/v1/portal/admin/${path}`, owner)
      assert.equal(res.status, 200, await res.clone().text())
      return (await res.json()) as Record<string, any>
    }

    const { entities } = await read('entities')
    assert.equal(entities.length, 1, 'the studio arrives with exactly one Entity')
    const [all] = entities
    assert.equal(all.name, 'All classes')
    assert.equal(all.position, 0)

    // `status` is left out, so the legacy packages that are held and no longer sold are read too.
    const classPackages = (await read('class-packages')).class_packages as { name: string; entity_id: string; entity: { name: string } }[]
    const ptPackages = (await read('pt-packages')).pt_packages as { name: string; entity_id: string }[]
    assert.ok(classPackages.length >= 5 && ptPackages.length >= 1, 'sold and legacy packages alike were imported')
    for (const p of [...classPackages, ...ptPackages]) assert.equal(p.entity_id, all.id, `${p.name} is in the studio's Entity`)
    assert.equal(classPackages[0]!.entity.name, 'All classes')
    // What is on sale is what keeps the Entity from being archived: the sold ones, not the legacy.
    assert.deepEqual(
      { class_packages: all.in_use.class_packages, pt_packages: all.in_use.pt_packages },
      { class_packages: 3, pt_packages: 1 },
    )
  })

  /* ── The timetable to come ──────────────────────────────────────── */

  /** The whole imported timetable, as the portal lists it. */
  const timetableOf = async (headers: Record<string, string>, query = '') => {
    const res = await get(`/api/v1/portal/admin/schedule?from=2089-12-01&to=2090-03-01${query}`, headers)
    assert.equal(res.status, 200, await res.clone().text())
    return ((await res.json()) as { entries: Record<string, any>[] }).entries
  }

  test('the imported timetable is in the portal, empty classes and all, with its room, capacity and pay', async () => {
    const studio = await importedStudio()
    const owner = await harness.signInAs('staff', 'owner@example.test', studio)
    const entries = await timetableOf(owner)

    const classes = entries.filter(e => e.kind === 'class')
    assert.equal(classes.length, 5)
    const rooms = await harness.db.select().from(schema.rooms).where(eq(schema.rooms.tenantId, studio.tenantId))
    const hotRoom = rooms.find(r => r.name === 'Hot Room')!

    const hatha = classes.find(e => e.starts_at === '2090-01-02T11:00:00.000Z')!
    assert.deepEqual([hatha.label, hatha.room_id, hatha.capacity, hatha.booked_count], ['Hatha', hotRoom.id, 15, 2])

    // Nobody booked it in Mindbody, and it is still on the timetable.
    const empty = classes.find(e => e.starts_at === '2090-01-23T11:00:00.000Z')!
    assert.equal(empty.booked_count, 0)

    // The pay is on the class itself, which the list does not carry.
    const detail = await get(`/api/v1/portal/admin/schedule/classes/${hatha.id}`, owner)
    assert.equal(detail.status, 200, await detail.clone().text())
    const body = (await detail.json()) as Record<string, any>
    assert.equal(body.instructor_pay_sgd, 35)
    assert.equal(body.credit_cost, 1)

    // Olive is paid per head in Mindbody, which the platform has no rate for.
    const unpriced = classes.find(e => e.starts_at === '2090-01-03T02:00:00.000Z')!
    const covered = await get(`/api/v1/portal/admin/schedule/classes/${unpriced.id}`, owner)
    assert.equal(((await covered.json()) as Record<string, any>).instructor_pay_sgd, null)
  })

  test('CXL-01 an imported booking is the member s, with a working code, and cancelling it returns the credit', async () => {
    const studio = await importedStudio()
    const jane = await studio.member('jane.doe@example.test')
    const pack = async () => (await jane.packages()).find(p => p.package_name === 'Class Pack - Bundle of 10')!

    const res = await get('/api/v1/me/bookings/upcoming', jane.headers)
    assert.equal(res.status, 200, await res.clone().text())
    const bookings = ((await res.json()) as { bookings: Record<string, any>[] }).bookings
    const imported = bookings.find(b => b.starts_at === '2090-01-02T11:00:00.000Z')!
    assert.equal(imported.name, 'Hatha')
    assert.equal(imported.state, 'confirmed')
    assert.match(String(imported.code), /^RT-[0-9A-Z]{6}$/)

    // The code and token work: the booking reads back by its own id.
    const one = await get(`/api/v1/me/bookings/${imported.booking_id}`, jane.headers)
    assert.equal(one.status, 200, await one.clone().text())
    assert.equal(((await one.json()) as { code: string }).code, imported.code)

    assert.equal((await pack()).credits_or_sessions_remaining, 5, 'the unbooked balance: the seat was already paid for in Mindbody')
    const cancelled = await jane.cancel(imported.booking_id)
    assert.equal(cancelled.refund_outcome, 'credit_returned')
    assert.equal((await pack()).credits_or_sessions_remaining, 6)
  })

  test('an imported pack opens with its Credit history: every visit where they account for its balance, else from the download', async () => {
    // Jane has used two of her ten: one class she came to, and the one she is booked on.
    const studio = await importedStudio(withHistory())
    const jane = await studio.member('jane.doe@example.test')
    type History = { history_from: string; movements: { cause: string; delta: number; balance_after: number; booking: { title: string } | null }[] }
    const historyOf = async (packageId: string) => {
      const res = await get(`/api/v1/me/packages/${packageId}/credit-history`, jane.headers)
      assert.equal(res.status, 200, await res.clone().text())
      return (await res.json()) as History
    }
    const written = studio.archive.rows.credit_movements!
    const stored = await harness.db.select().from(schema.creditMovements).where(eq(schema.creditMovements.tenantId, studio.tenantId))
    assert.equal(stored.length, written.length, 'every movement in the archive is in the studio')

    const pack = (await jane.packages()).find(p => p.package_name === 'Class Pack - Bundle of 10')!
    const opened = await historyOf(pack.id)
    assert.deepEqual(opened.movements, [], 'her visits do not add up to the five left, so none is claimed')
    assert.equal(opened.history_from, '2026-09-16T18:00:00.000Z', 'it starts at the download')

    // From there it is the platform's own ledger.
    await jane.book(await studio.newClass('Hot Room'), pack.id)
    assert.deepEqual(
      (await historyOf(pack.id)).movements.map(m => [m.cause, m.delta, m.balance_after, m.booking?.title]),
      [['booked', -1, 4, 'Hatha']],
    )

    // A pack whose visits do add up lists them, newest first, down to what is left.
    const told = written.filter(m => m.cause === 'booked')
    assert.ok(told.length > 0, 'the fixture has one')
    const { creditHistory } = inTenantContext(await import('../../../src/services/packages/credit-history'))
    const { client_id: clientId, client_package_id: packageId } = told[0] as { client_id: string; client_package_id: string }
    const read = await creditHistory(studio.tenantId, clientId, packageId)
    const mine = written.filter(m => m.client_package_id === packageId)
    assert.deepEqual(
      read.movements.map(m => [m.cause, m.balanceAfter]),
      mine.map(m => [m.cause, m.balance_after]).reverse(),
    )
    assert.ok(read.movements.every(m => m.booking), 'each names its booking')
  })

  test('an imported PT appointment is on both sides: the member s list and the instructor s schedule', async () => {
    const studio = await importedStudio()
    const mei = await harness.signInAs('client', 'mei@example.test', studio)
    const mine = await get('/api/v1/me/pt-sessions', mei)
    assert.equal(mine.status, 200, await mine.clone().text())
    const requests = ((await mine.json()) as { pt_requests: Record<string, any>[] }).pt_requests
    assert.equal(requests.length, 1)
    assert.equal(requests[0]!.status, 'scheduled')
    assert.equal(requests[0]!.session?.starts_at, '2090-01-02T01:00:00.000Z')
    assert.match(String(requests[0]!.booking?.code), /^RT-[0-9A-Z]{6}$/)

    // Olive teaches it, and sees it on her own schedule.
    const olive = await harness.signInAs('staff', 'owner@example.test', studio)
    const hers = await get('/api/v1/portal/instructor/schedule?from=2089-12-01&to=2090-03-01&type=pt', olive)
    assert.equal(hers.status, 200, await hers.clone().text())
    const entries = ((await hers.json()) as { entries: Record<string, any>[] }).entries
    assert.deepEqual(
      entries.map(e => e.starts_at),
      ['2090-01-02T01:00:00.000Z'],
    )
  })

  test('a past PT no-show is still a no-show after the platform s PT jobs have run over it', async () => {
    const studio = await importedStudio(withHistory())
    const mei = await harness.signInAs('client', 'mei@example.test', studio)
    const noShow = async () => {
      const res = await get('/api/v1/me/pt-sessions', mei)
      assert.equal(res.status, 200, await res.clone().text())
      const requests = ((await res.json()) as { pt_requests: Record<string, any>[] }).pt_requests
      const r = requests.find(x => x.session?.starts_at === '2026-09-03T01:00:00.000Z')!
      return { status: r.status, checkIn: r.booking?.check_in_state }
    }
    const before = await noShow()
    // She did not come: her booking says so, and the request is where the
    // platform leaves any session that is over.
    assert.deepEqual(before, { status: 'attended', checkIn: 'no_show' })

    // The two PT jobs the platform runs every five minutes (`src/jobs/index.ts`).
    const jobs = await import('../../../src/services/pt-sessions/cancel')
    await jobs.completeEndedPtSessions()
    await jobs.expireStaleSessions()
    assert.deepEqual(await noShow(), before, 'nothing relabelled her no-show')
  })

  test('SCH-15 an imported series extends from the portal without duplicating a class that already came across', async () => {
    const studio = await importedStudio()
    const owner = await harness.signInAs('staff', 'owner@example.test', studio)
    const seriesId = studio.archive.rows.class_series![0]!.id as string

    const before = (await timetableOf(owner)).filter(e => e.series_id === seriesId).map(e => e.starts_at)
    assert.deepEqual(before.sort(), ['2090-01-02T11:00:00.000Z', '2090-01-09T11:00:00.000Z', '2090-01-23T11:00:00.000Z'])

    // Back over what is already there and on to the following Monday.
    const res = await harness.app.request(`/api/v1/portal/admin/schedule/series/${seriesId}/extend`, {
      method: 'POST',
      headers: { ...owner, 'Content-Type': 'application/json' },
      body: JSON.stringify({ last_date: '2090-01-30' }),
    })
    assert.equal(res.status, 200, await res.clone().text())

    const after = (await timetableOf(owner)).filter(e => e.series_id === seriesId).map(e => e.starts_at)
    assert.deepEqual(
      after.sort(),
      [...before.sort(), '2090-01-30T11:00:00.000Z'],
      'the 16th stays excluded and the imported Mondays are not written twice',
    )
  })

  /* ── Workshops and retreats to come ─────────────────────────────── */

  test('an imported workshop is in the portal with its days, tiers, instructors and attendees', async () => {
    const studio = await importedStudio()
    const owner = await harness.signInAs('staff', 'owner@example.test', studio)

    // One tile per day, as the schedule renders a workshop, each carrying the
    // number of members with a place — the attendee count the admin sees.
    const days = (await timetableOf(owner)).filter(e => e.kind === 'workshop')
    assert.deepEqual(
      days.map(e => `${e.label} ${e.starts_at} day ${e.day_index} booked ${e.booked_count}`),
      [
        'Handstand Workshop 2090-01-07T01:00:00.000Z day 1 booked 2',
        'Handstand Workshop 2090-01-08T01:00:00.000Z day 2 booked 2',
      ],
    )

    const workshopId = studio.archive.rows.workshops![0]!.id as string
    const detail = await get(`/api/v1/portal/admin/workshops/${workshopId}`, owner)
    assert.equal(detail.status, 200, await detail.clone().text())
    const body = (await detail.json()) as Record<string, any>
    assert.equal(body.name, 'Handstand Workshop')
    assert.deepEqual(
      (body.tiers as Record<string, any>[]).map(t => `${t.name}:${t.regular_price_sgd}:${t.day_ids.length}`),
      ['Twin room:500.00:2', 'Single room:700.00:2'],
      'both room types, each granting both days',
    )

    // Ivy leads both days and Olive one, so Ivy is the main instructor.
    const [ivy, olive] = await Promise.all(
      ['ivy@example.test', 'owner@example.test'].map(async email => {
        const [row] = await harness.db
          .select({ id: schema.staffUsers.id })
          .from(schema.staffUsers)
          .where(and(eq(schema.staffUsers.tenantId, studio.tenantId), eq(schema.staffUsers.email, email)))
        return row!.id
      }),
    )
    assert.equal(body.main_instructor_id, ivy)
    assert.deepEqual(body.supporting_instructor_ids, [olive])
  })

  test('FIN-13 a member who paid for a workshop finds their place, and Finance finds the money', async () => {
    const studio = await importedStudio()

    // A deposit on a twin and a top-up to a single: one place, at the single room.
    const jane = await harness.signInAs('client', 'jane.doe@example.test', studio)
    const mine = await get('/api/v1/me/workshop-bookings', jane)
    assert.equal(mine.status, 200, await mine.clone().text())
    const places = ((await mine.json()) as { workshop_bookings: Record<string, any>[] }).workshop_bookings
    assert.equal(places.length, 1)
    assert.deepEqual(
      [places[0]!.workshop_name, places[0]!.tier_name, places[0]!.amount_paid_sgd, places[0]!.state],
      ['Handstand Workshop', 'Single room', '450.00', 'confirmed'],
    )
    assert.equal(new Date(places[0]!.starts_at as string).toISOString(), '2090-01-07T01:00:00.000Z')
    assert.match(String(places[0]!.code), /^RT-[0-9A-Z]{6}$/)

    // Workshop money, on the day of the download: the booking carries it.
    const owner = await harness.signInAs('staff', 'owner@example.test', studio)
    const finance = await get('/api/v1/portal/admin/finance?from=2026-09-01&to=2026-09-30', owner)
    assert.equal(finance.status, 200, await finance.clone().text())
    const rows = ((await finance.json()) as { rows: Record<string, any>[] }).rows.filter(r => r.kind === 'workshop_ticket')
    assert.deepEqual(
      rows.map(r => `${r.variant} ${r.user_name} ${r.paid_sgd} of ${r.list_price_sgd}`).sort(),
      ['Handstand Workshop Jane Doe 450 of 700', 'Handstand Workshop Rick Roe 500 of 500'],
    )
  })

  test('verify passes on a clean import, and fails naming the member when one balance is altered', async () => {
    const studio = await importedStudio()
    const exported = async () => {
      const res = await get(`/api/v1/platform/tenants/${studio.tenantId}/export`, operator)
      assert.equal(res.status, 200, await res.clone().text())
      return Buffer.from(await res.arrayBuffer())
    }
    assert.deepEqual(await transform.verifyImport(studio.expected, await exported()), [])

    await harness.db.execute(sql`
      UPDATE client_packages SET credits_or_sessions_remaining = 6
      WHERE tenant_id = ${studio.tenantId} AND kind = 'pt'
    `)
    assert.deepEqual(await transform.verifyImport(studio.expected, await exported()), [
      'PT sessions left, in total: expected 7, found 6',
      'Mei 林 <mei@example.test>: PT sessions left: expected 7, found 6',
    ])
  })

  /* ── The studio's past ──────────────────────────────────────────── */

  test('a member s past reads back as it happened: attended, a no-show, and a late cancel that is not a seat', async () => {
    const studio = await importedStudio(withHistory())
    const jane = await harness.signInAs('client', 'jane.doe@example.test', studio)
    const res = await get('/api/v1/me/bookings/past', jane)
    assert.equal(res.status, 200, await res.clone().text())
    const past = ((await res.json()) as { bookings: Record<string, any>[] }).bookings
    const cancelledRes = await get('/api/v1/me/bookings/cancelled', jane)
    assert.equal(cancelledRes.status, 200, await cancelledRes.clone().text())
    const gone = ((await cancelledRes.json()) as { bookings: Record<string, any>[] }).bookings
    const line = (b: Record<string, any>) =>
      `${new Date(b.starts_at as string).toISOString()} ${b.name} ${b.state}/${b.check_in_state}`

    // Past holds what was held; a cancellation is on Cancelled from the
    // moment it is cancelled (fe-client-features §8.3).
    assert.deepEqual(
      past.map(line).sort(),
      [
        '2026-08-24T11:00:00.000Z Hatha confirmed/attended',
        '2026-08-31T11:00:00.000Z Hatha no_show/no_show',
        // Only the roster knew this class ran, and her visit to it came across all the same.
        '2026-09-10T11:00:00.000Z Hatha confirmed/attended',
      ],
      'only what was held is on Past',
    )
    assert.deepEqual(
      gone.map(b => `${line(b)} late=${b.late}`),
      ['2026-07-06T11:00:00.000Z Hatha cancelled/n_a late=true'],
      'a late cancel reads back cancelled — never as a class she went to — and an early cancel never happened at all',
    )

    // The late cancel is a cancellation of its own, and the studio's rather
    // than hers, so her allowance on the platform starts clean. The one the
    // Cancellations report has a line for carries its real time.
    const cancelled = await harness.db
      .select({ source: schema.cancellations.source, at: schema.cancellations.cancelledAt })
      .from(schema.cancellations)
      .where(eq(schema.cancellations.tenantId, studio.tenantId))
    assert.deepEqual(
      cancelled.map(c => `${c.at.toISOString()} ${c.source}`).sort(),
      ['2026-07-06T09:30:00.000Z client', '2026-09-07T11:00:00.000Z admin'],
    )
    // Phones as sign-up writes them.
    const [janeRow] = await harness.db
      .select({ phone: schema.clients.phone })
      .from(schema.clients)
      .where(and(eq(schema.clients.tenantId, studio.tenantId), eq(schema.clients.email, 'jane.doe@example.test')))
    assert.equal(janeRow?.phone, '+6591234567')
  })

  test('the imported check-ins are on the classes they were at, and Finance has the pay payroll actually gave', async () => {
    const studio = await importedStudio(withHistory())
    const owner = await harness.signInAs('staff', 'owner@example.test', studio)

    const attended = await harness.db.execute<{ name: string; n: number }>(sql`
      SELECT ct.name, count(*)::int AS n
      FROM bookings b JOIN classes c ON c.id = b.class_id JOIN class_types ct ON ct.id = c.class_type_id
      WHERE b.tenant_id = ${studio.tenantId} AND b.check_in_state = 'attended'
        AND c.starts_at >= '2026-08-01' AND c.starts_at < '2026-09-17'
      GROUP BY ct.name`)
    assert.deepEqual(
      attended.map(c => `${c.name}: ${c.n}`),
      ['Hatha: 3'],
      'three members were signed in at a Hatha in that window, and nobody at a Vinyasa Flow',
    )

    // Historical Instructor Pay is the studio's own money, not a rate applied
    // after the fact — and Olive, who has no per-class rate at all, still has it.
    // Payroll that fits no class or session that came across arrives as Manual
    // Payroll Entries: Ivy's workshop (30), Olive's PT line with no session (54)
    // and her retreat share (100) — so the totals are Mindbody's own.
    const finance = await get('/api/v1/portal/admin/finance?from=2026-08-01&to=2026-09-17', owner)
    assert.equal(finance.status, 200, await finance.clone().text())
    const body = (await finance.json()) as { instructor_totals: Record<string, any>[]; unpriced_count: number }
    assert.deepEqual(
      body.instructor_totals.map(i => `${i.instructor_name} ${i.total_sgd} over ${i.session_count}`).sort(),
      ['Ivy Instructor 178 over 5', 'Olive Owner 210 over 4'],
    )
    assert.equal(await count('manual_payroll_entries', studio.tenantId), 3)
    // The past class payroll has no line for, and the two past PT sessions
    // (one a no-show) payroll has no line for and Mindbody never marked unpaid.
    assert.equal(body.unpriced_count, 3)
  })

  test('past purchases are the studio s own decision: opted in they are pre-launch revenue, and otherwise nothing', async () => {
    // Narrower than the packages members still hold, which were bought in August
    // and come across whether or not anybody asked for history.
    const period = 'from=2026-06-01&to=2026-07-15'
    const preLaunchSales = async (studio: { tenantId: string; slug: string }) => {
      const owner = await harness.signInAs('staff', 'owner@example.test', studio)
      const res = await get(`/api/v1/portal/admin/finance?${period}`, owner)
      assert.equal(res.status, 200, await res.clone().text())
      return ((await res.json()) as { rows: Record<string, any>[] }).rows
        .filter(r => r.kind === 'package_sale' || r.type === 'credit')
        .map(r => `${r.user_name} ${r.paid_sgd}`)
        .sort()
    }

    const without = await importedStudio(withHistory(false))
    assert.deepEqual(await preLaunchSales(without), [], 'nobody asked for the studio s pre-launch takings')

    const opted = await importedStudio(withHistory(true))
    assert.deepEqual(
      await preLaunchSales(opted),
      // One per sale line, on its sale date. Kim's was used up before launch but
      // had not expired, so Visits Remaining does not hold it either: money the
      // studio took that nothing else counts. Rick's $0 ClassPass is a comp.
      ['Jane Doe 250', 'Kim Lee 250', 'Rick Roe 0', 'Rick Roe 240', 'Rick Roe 250'],
    )
  })

  test('a past sale and its return: one purchase, tagged refunded, and one Refund on the day of the return that Finance nets', async () => {
    const studio = await importedStudio(withHistory(true))
    const owner = await harness.signInAs('staff', 'owner@example.test', studio)
    const finance = async (period: string) => {
      const res = await get(`/api/v1/portal/admin/finance?${period}`, owner)
      assert.equal(res.status, 200, await res.clone().text())
      return (await res.json()) as { rows: Record<string, any>[]; totals: { gross_sgd: number; discounts_sgd: number; refunds_sgd: number } }
    }

    // Days at the studio (UTC+8): the sale on 1 July, and the return on the 3rd.
    const day = (d: string, t: string) => encodeURIComponent(`${d}T${t}+08:00`)
    const july = await finance(`from=${day('2026-07-01', '00:00:00')}&to=${day('2026-07-03', '23:59:59')}`)
    const rick = july.rows.filter(r => r.user_name === 'Rick Roe' && r.kind !== 'instructor_pay')
    assert.deepEqual(
      rick.map(r => [r.kind, r.paid_sgd, r.refunded, r.complimentary]).sort(),
      [
        ['purchase', 250, true, false],
        ['refund', -250, true, false],
      ],
    )
    assert.equal(july.totals.refunds_sgd, 250)
    // Jane's and Kim's packs are July's takings; Rick's came back.
    assert.equal(july.totals.gross_sgd - july.totals.discounts_sgd - july.totals.refunds_sgd, 500)

    // The Refund belongs to the day it was given, so a period that ends before it has the sale and no Refund.
    const beforeReturn = await finance(`from=${day('2026-07-01', '00:00:00')}&to=${day('2026-07-02', '23:59:59')}`)
    assert.ok(!beforeReturn.rows.some(r => r.kind === 'refund'))
  })

  test('FIN-56 a past Mindbody sale imports as a Purchase carrying its sale number and method; Finance shows the method and counts each sale once', async () => {
    const paidBy = await reportsPaidBy([
      ['7500', 'Cash', 250], // Jane's pack
      ['7620', 'Credit card (Visa-Keyed)', 250], // Rick's pack, returned
      ['7700', 'Misc. (PayNow QR)', 150], // Kim's pack, paid two ways
      ['7700', 'Cash', 100],
    ])
    const table = { Cash: 'cash', 'Credit card (Visa-Keyed)': 'card', 'Misc. (PayNow QR)': 'paynow' }
    const withMethods = (config: Record<string, any>) => {
      withHistory(true)(config)
      config.paymentMethods = { ...table }
    }
    // Refused before the zip is written while a method it needs is unmapped, naming it.
    const { tenant } = await provision.provisionTenant({ slug: `mb-${run}-${++studios}`, name: 'Mindbody Fixture Studio' })
    await assert.rejects(
      transformFor(tenant, config => (withMethods(config), delete config.paymentMethods['Misc. (PayNow QR)']), paidBy),
      /"Misc\. \(PayNow QR\)" is on past purchases and is not mapped/,
    )

    const studio = await importedStudio(withMethods, paidBy)
    const [jane] = await harness.db
      .select()
      .from(schema.purchases)
      .where(and(eq(schema.purchases.tenantId, studio.tenantId), eq(schema.purchases.sourceSaleId, '7500')))
    assert.deepEqual(
      [jane!.status, jane!.totalSgd, jane!.offlineMethod, jane!.offlineMethodLabel],
      ['paid', '250.00', 'cash', 'Cash'],
    )
    const bought = await harness.db
      .select({ id: schema.clientPackages.id })
      .from(schema.clientPackages)
      .where(and(eq(schema.clientPackages.tenantId, studio.tenantId), eq(schema.clientPackages.purchaseId, jane!.id)))
    assert.equal(bought.length, 1, 'linked from the package it bought')

    const owner = await harness.signInAs('staff', 'owner@example.test', studio)
    const finance = async (tenantPeriod: string, headers: Record<string, string>) => {
      const res = await get(`/api/v1/portal/admin/finance?${tenantPeriod}`, headers)
      assert.equal(res.status, 200, await res.clone().text())
      return (await res.json()) as { rows: Record<string, any>[]; totals: Record<string, number> }
    }
    const period = 'from=2026-06-01&to=2026-07-15'
    const july = await finance(period, owner)
    assert.deepEqual(
      july.rows
        .filter(r => r.kind === 'purchase' || r.kind === 'refund')
        .map(r => `${r.user_name} ${r.kind} ${r.paid_sgd} ${r.method_label}`)
        .sort(),
      [
        'Jane Doe purchase 250 Cash',
        'Kim Lee purchase 250 Other (Misc. (PayNow QR) + Cash)',
        // A PT pack still held at the download: a live package, which is no past sale.
        'Mei 林 purchase 1200 null',
        // A $0 ClassPass is a comp: no Purchase, no method.
        'Rick Roe purchase 0 null',
        // The June pack has no row in this Sales report.
        'Rick Roe purchase 240 null',
        'Rick Roe purchase 250 Card (Credit card (Visa-Keyed))',
        'Rick Roe refund -250 Card (Credit card (Visa-Keyed))',
      ],
      'each sale once, from its package, and its Refund once',
    )
    const cash = await finance(`${period}&method=cash`, owner)
    assert.deepEqual(cash.rows.map(r => r.user_name).sort(), ['Jane Doe'])

    // The takings are the sales listed above, each once: 2,190.00 sold, 250.00 of it given back.
    assert.equal(july.totals.gross_sgd! - july.totals.discounts_sgd!, 2190)
    assert.equal(july.totals.refunds_sgd, 250)
    // And what the same studio imported with no methods at all shows.
    const plain = await importedStudio(withHistory(true))
    const before = await finance(period, await harness.signInAs('staff', 'owner@example.test', plain))
    assert.deepEqual(july.totals, before.totals)
  })

  test('a live package and a spent trial import with their sale s Purchase: Finance shows the method and the same takings, and the package works and is refunded by hand as before', async () => {
    const paidBy = await reportsPaidBy([
      ['8001', 'Cash', 250], // Jane's live pack
      ['7000', 'Misc. (PayNow QR)', 1700], // Rick's live plan, with an Add-On
      ['7900', 'Cash', 1200], // Mei's live PT pack
      ['351', 'Cash', 10], // Jane's trial, long spent
    ])
    const withMethods = (purchases: boolean): Edit => config => {
      withHistory(purchases)(config)
      config.paymentMethods = { Cash: 'cash', 'Misc. (PayNow QR)': 'paynow' }
    }
    const studio = await importedStudio(withMethods(true), paidBy)
    const owner = await harness.signInAs('staff', 'owner@example.test', studio)
    // To well after today: a Refund made below is on the day the test runs.
    const finance = async (headers = owner, period = 'from=2023-01-01&to=2089-12-31') => {
      const res = await get(`/api/v1/portal/admin/finance?${period}`, headers)
      assert.equal(res.status, 200, await res.clone().text())
      return (await res.json()) as { rows: Record<string, any>[]; totals: Record<string, number> }
    }
    const send = async (url: string, body: object) => {
      const res = await harness.app.request(url, { method: 'POST', headers: { ...owner, 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
      assert.equal(res.status, 200, await res.clone().text())
      return (await res.json()) as Record<string, any>
    }
    const sales = (rows: Record<string, any>[], name: string) =>
      rows
        .filter(r => r.user_name === name && ['purchase', 'addon', 'refund'].includes(r.kind))
        .map(r => [r.kind, r.paid_sgd, r.method_label, r.refunded])
        .sort((a, b) => String(a).localeCompare(String(b)))

    // Each once, with its method; the Add-On is a line of its own, at its own amount.
    const all = await finance()
    const of = (kind: string, amount: number) => all.rows.filter(r => r.kind === kind && r.paid_sgd === amount).map(r => [r.user_name, r.method_label, r.refunded])
    assert.deepEqual(of('purchase', 1200), [['Mei 林', 'Cash', false]])
    assert.deepEqual(of('purchase', 10), [['Jane Doe', 'Cash', false]])
    assert.deepEqual(of('addon', 120), [['Rick Roe', 'PayNow (Misc. (PayNow QR))', false]])
    assert.deepEqual(
      all.rows.filter(r => r.kind === 'purchase' && r.paid_sgd === 1700).map(r => [r.user_name, r.method_label]).sort(),
      // His other plan is a past sale the Sales report has no row for.
      [['Rick Roe', null], ['Rick Roe', 'PayNow (Misc. (PayNow QR))']],
    )

    // The month's takings are what they are with no live package's Purchase at all.
    const months = ['2023-04', '2026-02', '2026-07', '2026-08'].map(m => `from=${m}-01&to=${m}-28`)
    const takings = async () => Promise.all(months.map(async m => (await finance(owner, m)).totals))
    const before = await takings()
    const unlink = async (purchaseIds: string[]) => {
      const linked = await harness.db
        .select({ id: schema.clientPackages.id, purchaseId: schema.clientPackages.purchaseId })
        .from(schema.clientPackages)
        .where(and(eq(schema.clientPackages.tenantId, studio.tenantId), sql`${schema.clientPackages.purchaseId} IS NOT NULL`))
      const held = linked.filter(p => purchaseIds.includes(p.purchaseId!))
      for (const p of held) await harness.db.update(schema.clientPackages).set({ purchaseId: null }).where(eq(schema.clientPackages.id, p.id))
      return async () => {
        for (const p of held) await harness.db.update(schema.clientPackages).set({ purchaseId: p.purchaseId }).where(eq(schema.clientPackages.id, p.id))
      }
    }
    const made = await harness.db.select().from(schema.purchases).where(eq(schema.purchases.tenantId, studio.tenantId))
    const heldSales = made.filter(p => ['8001', '8120', '7000', '7900', '351'].includes(p.sourceSaleId!))
    assert.equal(heldSales.length, 5)
    const relink = await unlink(heldSales.map(p => p.id))
    assert.deepEqual(await takings(), before)
    await relink()

    // It is spent and extended as any package is.
    const jane = await studio.member('jane.doe@example.test')
    const pack = (await jane.packages()).find(p => p.package_name.includes('Bundle of 10') && p.active)!
    const booked = await jane.book(await studio.newClass('Hot Room'), pack.id)
    const left = async () => (await jane.packages()).find(p => p.id === pack.id)!.credits_or_sessions_remaining
    assert.equal(await left(), pack.credits_or_sessions_remaining! - 1)
    const idOf = async (email: string) => {
      const [row] = await harness.db
        .select({ id: schema.clients.id })
        .from(schema.clients)
        .where(and(eq(schema.clients.tenantId, studio.tenantId), eq(schema.clients.email, email)))
      return row!.id
    }
    const janeId = await idOf('jane.doe@example.test')
    await send(`/api/v1/portal/admin/clients/${janeId}/packages/${pack.id}/expiry`, { expires_at: '2091-01-01T15:59:59.000Z', reason: 'Goodwill' })
    assert.equal((await jane.packages()).find(p => p.id === pack.id)!.expires_at, '2091-01-01T15:59:59.000Z')

    // Mark as refunded: by hand, at what was paid for it, once.
    const card = async (clientId: string, packageId: string) => {
      const res = await get(`/api/v1/portal/admin/clients/${clientId}`, owner)
      assert.equal(res.status, 200, await res.clone().text())
      const body = (await res.json()) as { packages: Record<string, any>[]; past_packages: Record<string, any>[] }
      return [...body.packages, ...body.past_packages].find(p => p.id === packageId)!
    }
    const offer = async (clientId: string, packageId: string) => {
      const c = await card(clientId, packageId)
      return [c.refundable, c.paid_elsewhere, c.refund_by_hand, c.refund_amount_sgd, c.refund_includes_add_on]
    }
    assert.deepEqual(await offer(janeId, pack.id), [true, true, true, '250.00', null])
    assert.equal((await card(janeId, pack.id)).paid_online, false, 'paid for in Mindbody, not here')
    await send(`/api/v1/portal/admin/clients/${janeId}/packages/${pack.id}/refund`, { reason: 'Moving away' })
    assert.equal((await card(janeId, pack.id)).voided, true)
    const [seat] = await harness.db.select({ state: schema.bookings.state }).from(schema.bookings).where(eq(schema.bookings.id, booked))
    assert.equal(seat!.state, 'cancelled')
    const afterJane = await finance()
    const refunds = (rows: Record<string, any>[], name: string) => sales(rows, name).filter(r => r[0] === 'refund')
    assert.deepEqual(refunds(afterJane.rows, 'Jane Doe'), [['refund', -250, 'Cash', true]])
    assert.equal(afterJane.totals.refunds_sgd! - all.totals.refunds_sgd!, 250)
    assert.equal(afterJane.totals.gross_sgd, all.totals.gross_sgd, 'the sale stays in the month it was made')

    // A plan's Refund is the plan and its Add-On together, and says so.
    const rickId = await idOf('rick.roe@example.test')
    const rick = await studio.member('rick.roe@example.test')
    const plan = (await rick.packages()).find(p => p.cross_location_paid_sgd !== null)!
    assert.deepEqual(await offer(rickId, plan.id), [true, true, true, '1820.00', true])
    // Staff correcting what the Add-On cost changes neither what was charged nor what goes back.
    for (const corrected of ['300.00', '100.00']) {
      await harness.db.update(schema.clientPackages).set({ crossLocationPaidSgd: corrected }).where(eq(schema.clientPackages.id, plan.id))
      assert.deepEqual(await offer(rickId, plan.id), [true, true, true, '1820.00', true])
    }
    await send(`/api/v1/portal/admin/clients/${rickId}/packages/${plan.id}/refund`, { reason: 'Moving away' })
    const afterRick = await finance()
    assert.equal(afterRick.totals.refunds_sgd! - afterJane.totals.refunds_sgd!, 1820)
    assert.deepEqual(afterRick.rows.filter(r => r.kind === 'addon' && r.user_name === 'Rick Roe').map(r => r.paid_sgd), [120])
    assert.equal(afterRick.totals.gross_sgd, all.totals.gross_sgd)
  })

  test('verify compares the studio s past as well as its future, and names the year that lost something', async () => {
    const studio = await importedStudio(withHistory(true))
    const exported = async () => {
      const res = await get(`/api/v1/platform/tenants/${studio.tenantId}/export`, operator)
      assert.equal(res.status, 200, await res.clone().text())
      return Buffer.from(await res.arrayBuffer())
    }
    assert.deepEqual(await transform.verifyImport(studio.expected, await exported()), [])

    // A visit lost on the way in is named by the year it happened in.
    await harness.db.execute(sql`
      UPDATE bookings SET check_in_state = 'pending'
      WHERE tenant_id = ${studio.tenantId} AND check_in_state = 'attended'
        AND class_id IN (SELECT id FROM classes WHERE tenant_id = ${studio.tenantId} AND starts_at < '2026-09-01')
    `)
    const differences = await transform.verifyImport(studio.expected, await exported())
    assert.ok(differences.includes('2026: visits attended: expected 3, found 1'), differences.join(' | '))
  })

  test('the same archive without the ensure-accounts flag is refused, as a restore always was', async () => {
    const studio = await transformedStudio()
    studio.archive.manifest.ensureAccounts = false
    const { packArchive } = await import('../../../src/services/tenants/transfer-archive')
    const imported = await importZip(studio.tenant.id, await packArchive(studio.archive))
    assert.equal(imported.status, 409)
    assert.match(imported.body.message, /auth_user_id/)
    assert.equal(await count('clients', studio.tenant.id), 0)
  })

  test('an archive built for one slug is refused by a studio with another', async () => {
    const studio = await transformedStudio()
    const { tenant: other } = await provision.provisionTenant({ slug: `mb-${run}-other`, name: 'Another Fixture' })
    const imported = await importZip(other.id, studio.zip)
    assert.equal(imported.status, 409)
    assert.match(imported.body.message, /built for mb-/)
    assert.equal(await count('clients', other.id), 0)
  })

  test('the transform checks every CHECK rule the database has on the tables it writes', async () => {
    const { CHECKS } = await import('./constraints')
    const studio = await transformedStudio()
    const tables = studio.archive.manifest.tables
    const found = await harness.db.execute<{ table: string; name: string }>(sql`
      SELECT c.relname AS table, o.conname AS name
      FROM pg_constraint o JOIN pg_class c ON c.oid = o.conrelid
      WHERE o.contype = 'c' AND c.relname IN ${sql.raw(`(${tables.map(t => `'${t}'`).join(',')})`)}`)
    const missing = [...found].filter(r => !CHECKS[r.table]?.[r.name]).map(r => `${r.table}.${r.name}`)
    assert.deepEqual(missing, [], 'a CHECK the transform does not test would fail an import at its very end: add it to tools/mindbody/transform/constraints.ts')
  })

  test('a row the database refuses is reported by table and rule, never as the SQL or the row', async () => {
    const studio = await transformedStudio()
    studio.archive.rows.client_packages![0]!.credits_or_sessions_remaining = -1
    const { packArchive } = await import('../../../src/services/tenants/transfer-archive')
    const imported = await importZip(studio.tenant.id, await packArchive(studio.archive))
    assert.equal(imported.status, 409, JSON.stringify(imported.body))
    const message = String(imported.body.message)
    assert.match(
      message,
      /^The database refused the import \(23514; table client_packages, rule client_packages_non_negative_balance\): new row for relation "client_packages" violates check constraint/,
    )
    assert.doesNotMatch(message, /Failed query|INSERT INTO|@example\.test/)
    assert.equal(await count('client_packages', studio.tenant.id), 0)
  })

  test('a failed import leaves neither rows nor accounts behind', async () => {
    const fresh = `rollback-${run}@example.test`
    const studio = await transformedStudio()
    studio.archive.rows.clients![0]!.email = fresh
    // Two templates with one slug: refused by the unique key, long after every
    // member's account has been ensured.
    const templates = studio.archive.rows.email_templates!
    templates.push({ ...templates[0]!, id: '00000000-0000-4000-8000-00000000abcd' })
    studio.archive.manifest.counts.email_templates = templates.length
    const { packArchive } = await import('../../../src/services/tenants/transfer-archive')

    const imported = await importZip(studio.tenant.id, await packArchive(studio.archive))
    assert.equal(imported.status, 409, JSON.stringify(imported.body))

    for (const table of ['clients', 'staff_users', 'locations', 'email_templates']) {
      assert.equal(await count(table, studio.tenant.id), 0, `${table} must be empty after a failed import`)
    }
    const accounts = await harness.db
      .select({ id: schema.clientAuthUsers.id })
      .from(schema.clientAuthUsers)
      .where(eq(schema.clientAuthUsers.email, fresh))
    assert.deepEqual(accounts, [], 'no account outlives the import that made it')
    assert.equal((await tenants.loadTenantById(studio.tenant.id))?.status, 'suspended')

    // And the studio is still empty, so the operator can import again.
    const corrected = await transformFor(studio.tenant)
    assert.equal((await importZip(studio.tenant.id, corrected.zip)).status, 200)
  })

  test('the import keeps the branding the super portal set, where the archive has none of its own', async () => {
    const studio = await transformedStudio()
    await harness.db.execute(sql`
      UPDATE tenant_settings SET logo_url = 'https://cdn.example.test/logo.png', tagline = 'Breathe in',
        theme = '{"primary":"#123456"}'::jsonb, mail_from_name = 'Fixture Front Desk'
      WHERE tenant_id = ${studio.tenant.id}`)

    const imported = await importZip(studio.tenant.id, studio.zip)
    assert.equal(imported.status, 200, JSON.stringify(imported.body))

    const [settings] = await harness.db.execute<Record<string, unknown>>(
      sql`SELECT * FROM tenant_settings WHERE tenant_id = ${studio.tenant.id}`,
    )
    assert.deepEqual(
      [settings!.logo_url, settings!.tagline, settings!.theme, settings!.mail_from_name],
      ['https://cdn.example.test/logo.png', 'Breathe in', { primary: '#123456' }, 'Fixture Front Desk'],
    )
    // What the archive does say still lands.
    assert.equal(settings!.display_name, 'Mindbody Fixture Studio')
    assert.equal(settings!.mail_reply_to, 'owner@example.test')
  })

  test('the import writes the logo and Business details the config names, and keeps the Tenant\'s own where it names none', async () => {
    const detailsOf = async (tenantId: string) => {
      const [row] = await harness.db.execute<Record<string, unknown>>(sql`
        SELECT logo_url, business_name, receipt_prefix, receipt_registration_number, receipt_address, receipt_footer
        FROM tenant_settings WHERE tenant_id = ${tenantId}`)
      return Object.values(row!)
    }
    const own = ['https://cdn.example.test/own.png', 'Own Name Pte Ltd', 'OWN', '200000001A', '1 Own Lane', 'Own footer']
    const setOwn = (tenantId: string) =>
      harness.db.execute(sql`
        UPDATE tenant_settings SET logo_url = ${own[0]}, business_name = ${own[1]}, receipt_prefix = ${own[2]},
          receipt_registration_number = ${own[3]}, receipt_address = ${own[4]}, receipt_footer = ${own[5]}
        WHERE tenant_id = ${tenantId}`)

    const silent = await transformedStudio()
    await setOwn(silent.tenant.id)
    assert.equal((await importZip(silent.tenant.id, silent.zip)).status, 200)
    assert.deepEqual(await detailsOf(silent.tenant.id), own)

    const named = await transformedStudio()
    await setOwn(named.tenant.id)
    Object.assign(named.archive.rows.tenant_settings![0]!, {
      logo_url: `https://cdn.example.test/t/${named.tenant.id}/branding/logo.png`,
      business_name: 'Fixture Studio Pte Ltd',
      receipt_registration_number: '209912345N',
    })
    const { packArchive } = await import('../../../src/services/tenants/transfer-archive')
    assert.equal((await importZip(named.tenant.id, await packArchive(named.archive))).status, 200)
    assert.deepEqual(await detailsOf(named.tenant.id), [
      `https://cdn.example.test/t/${named.tenant.id}/branding/logo.png`,
      'Fixture Studio Pte Ltd',
      'OWN',
      '209912345N',
      '1 Own Lane',
      'Own footer',
    ])
  })

  test('the ClassPass switch and Location names arrive with the import; a replace keeps the address Gmail forwards to', async () => {
    const studio = await transformedStudio(config => {
      config.classpass = { enabled: true, locations: { 'Fixture Studio-Main Hall': 'location-1', 'Fixture Studio – Riverside': 'location-2' } }
    })
    const settingsNow = async () =>
      (await harness.db.select().from(schema.classpassSettings).where(eq(schema.classpassSettings.tenantId, studio.tenant.id)))[0]!
    const namesNow = async () =>
      (
        await harness.db
          .select({ name: schema.classpassLocationMappings.locationName, location: schema.locations.name })
          .from(schema.classpassLocationMappings)
          .innerJoin(schema.locations, eq(schema.locations.id, schema.classpassLocationMappings.locationId))
          .where(eq(schema.classpassLocationMappings.tenantId, studio.tenant.id))
      ).sort((a, b) => a.name.localeCompare(b.name))
    const names = [
      { name: 'fixture studio - main hall', location: 'Main Hall' },
      { name: 'fixture studio - riverside', location: 'Riverside' },
    ]

    const restored = await importZip(studio.tenant.id, studio.zip)
    assert.equal(restored.status, 200, JSON.stringify(restored.body))
    const first = await settingsNow()
    assert.equal(first.enabled, true)
    assert.notEqual(first.addressToken, studio.archive.rows.classpass_settings![0]!.address_token, 'a new studio gets an address of its own')
    assert.deepEqual(await namesNow(), names)

    // Gmail is set up on that address, and the studio is built again.
    await harness.db
      .update(schema.classpassSettings)
      .set({ gmailConfirmationCode: '123456789', gmailConfirmationAt: new Date() })
      .where(eq(schema.classpassSettings.tenantId, studio.tenant.id))
    const before = await settingsNow()
    const replaced = await importZip(studio.tenant.id, studio.zip, { mode: 'replace', confirm_slug: studio.slug })
    assert.equal(replaced.status, 200, JSON.stringify(replaced.body))
    assert.deepEqual(await settingsNow(), before, 'the address, its confirmation and the switch are left as they were')
    assert.deepEqual(await namesNow(), names)

    await assert.rejects(
      transformedStudio(config => {
        config.classpass = { enabled: true, locations: { 'A-B': 'location-1', 'a - b': 'location-9', 'A-B ': 'location-2', ' ': 'location-1' } }
      }),
      (err: Error) =>
        /"location-9" names no Location/.test(err.message) &&
        /"a - b" is listed twice/.test(err.message) &&
        /"A-B " is listed twice/.test(err.message) &&
        /a ClassPass name is blank/.test(err.message),
    )
  })

  test('the PayNow WhatsApp number arrives with a first import, PayNow off; a replace keeps the studio\'s own settings and QR', async () => {
    const studio = await transformedStudio(config => {
      config.paynow = { whatsappNumber: '+65 8000 0000' }
    })
    const paynowNow = async () =>
      (await harness.db.select().from(schema.tenantPaynowSettings).where(eq(schema.tenantPaynowSettings.tenantId, studio.tenant.id)))[0]!
    const restored = await importZip(studio.tenant.id, studio.zip)
    assert.equal(restored.status, 200, JSON.stringify(restored.body))
    const first = await paynowNow()
    assert.deepEqual([first.whatsappNumber, first.enabled, first.qrR2Key], ['6580000000', false, null])

    // The studio uploads its QR, turns PayNow on and changes the number; then it is built again.
    await harness.db
      .update(schema.tenantPaynowSettings)
      .set({ enabled: true, qrR2Key: `t/${studio.tenant.id}/paynow/qr.jpg`, whatsappNumber: '6581111111' })
      .where(eq(schema.tenantPaynowSettings.tenantId, studio.tenant.id))
    const before = await paynowNow()
    const replaced = await importZip(studio.tenant.id, studio.zip, { mode: 'replace', confirm_slug: studio.slug })
    assert.equal(replaced.status, 200, JSON.stringify(replaced.body))
    assert.deepEqual(await paynowNow(), before)

    await assert.rejects(
      transformedStudio(config => {
        config.paynow = { whatsappNumber: '8000 0000' }
      }),
      /paynow\.whatsappNumber "8000 0000" is not a full number with its country code/,
    )
  })

  test('an import run 10 days after the download has invitations that are still valid', async () => {
    const studio = await transformedStudio()
    // As the transform writes them for a download 10 days ago: sent then, lapsed 3 days since.
    const downloaded = Date.now() - 10 * 86_400_000
    for (const invitation of studio.archive.rows.staff_invitations!) {
      invitation.created_at = new Date(downloaded).toISOString()
      invitation.expires_at = new Date(downloaded + 7 * 86_400_000).toISOString()
    }
    const { packArchive } = await import('../../../src/services/tenants/transfer-archive')
    const importedAt = Date.now()
    const imported = await importZip(studio.tenant.id, await packArchive(studio.archive))
    assert.equal(imported.status, 200, JSON.stringify(imported.body))

    const invitations = await harness.db
      .select({ email: schema.staffInvitations.email, expiresAt: schema.staffInvitations.expiresAt })
      .from(schema.staffInvitations)
      .where(and(eq(schema.staffInvitations.tenantId, studio.tenant.id), eq(schema.staffInvitations.status, 'pending')))
    assert.ok(invitations.length > 0)
    for (const i of invitations) {
      assert.ok(i.expiresAt.getTime() >= importedAt + 7 * 86_400_000 - 60_000, `${i.email}: a week from the import, not from the download`)
    }
  })
})
