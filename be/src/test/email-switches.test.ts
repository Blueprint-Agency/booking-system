import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import { and, eq, sql } from 'drizzle-orm'
import { switchEmails, switchOnEveryEmail } from './email-switches'
import { integrationTestsEnabled, SKIP_REASON, startTestApp, type TestApp } from './harness'

const run = Date.now().toString(36)
const DOMAIN = `${run}.email-switches.test`
const EMAILS_PATH = '/api/v1/portal/admin/emails'

/**
 * A studio switches individual emails off and on: the admin API that
 * lists and changes them, and the one send path that honours them. A
 * switched-off email is not sent and leaves a `skipped` row in `email_log`; one
 * the studio never switched is at its default.
 */
describe('email switches', { skip: integrationTestsEnabled ? false : SKIP_REASON }, () => {
  let harness!: TestApp
  let schema!: typeof import('../db/schema')
  let mailer!: typeof import('../lib/mailer')
  let send!: typeof import('../services/notifications/send')
  let withTenant!: typeof import('../db').withTenant

  type Tenant = { id: string; slug: string }
  type Staff = { id: string; email: string; headers: Record<string, string> }
  type Email = { slug: string; name: string; audience: 'member' | 'staff'; enabled: boolean }

  const json = { 'Content-Type': 'application/json' }
  async function expectStatus(res: Response, status: number, error?: string): Promise<Record<string, any>> {
    const text = await res.text()
    assert.equal(res.status, status, text)
    const body = text ? JSON.parse(text) : {}
    if (error !== undefined) assert.equal(body.error, error, text)
    return body
  }

  let people = 0
  async function staffAt(tenant: Tenant, role: 'admin' | 'instructor'): Promise<Staff> {
    const email = `${role}-${people++}-${tenant.slug}@${DOMAIN}`
    const headers = await harness.signInAs('staff', email, tenant)
    const [user] = await harness.db
      .select({ id: schema.staffAuthUsers.id })
      .from(schema.staffAuthUsers)
      .where(and(eq(schema.staffAuthUsers.email, email), eq(schema.staffAuthUsers.tenantId, tenant.id)))
    const [row] = await harness.db
      .insert(schema.staffUsers)
      .values({ tenantId: tenant.id, email, name: `Staff ${people}`, role, status: 'active', authUserId: user!.id })
      .returning({ id: schema.staffUsers.id })
    if (role === 'instructor') await harness.db.insert(schema.instructors).values({ tenantId: tenant.id, staffUserId: row!.id })
    return { id: row!.id, email, headers }
  }

  const list = (as: Staff) => harness.app.request(EMAILS_PATH, { headers: as.headers })
  const change = (as: Staff, slug: string, enabled: boolean) =>
    harness.app.request(`${EMAILS_PATH}/${slug}`, { method: 'PATCH', headers: { ...as.headers, ...json }, body: JSON.stringify({ enabled }) })

  let addresses = 0
  const address = (label: string) => `${label}-${addresses++}@${DOMAIN}`

  /** Send one templated email at `tenant` to a fresh address, and say what reached the transport and what the log holds. */
  async function sendTo(tenant: Tenant, slug: import('../services/notifications/switches').StudioEmailSlug, userKind: 'client' | 'staff' = 'client') {
    const email = address(slug)
    await withTenant(tenant.id, () => send.sendTemplatedEmail({ tenantId: tenant.id, slug, recipient: { email, userKind }, variables: {} }))
    return outcome(tenant, email)
  }

  async function outcome(tenant: Tenant, email: string) {
    const mailed = mailer.discardedMail.filter(m => m.to === email).length
    const logged = await harness.db
      .select({ status: schema.emailLog.status, slug: schema.emailLog.templateSlug })
      .from(schema.emailLog)
      .where(and(eq(schema.emailLog.tenantId, tenant.id), eq(schema.emailLog.recipientEmail, email)))
    return { mailed, statuses: logged.map(r => r.status), slugs: logged.map(r => r.slug) }
  }

  /** Both studios as the harness leaves them: every email on. */
  async function everyEmailOn() {
    const { one, two } = harness.tenants
    await switchOnEveryEmail(harness.db, one.id)
    await switchOnEveryEmail(harness.db, two.id)
  }

  let admin!: Staff
  let otherAdmin!: Staff
  let instructor!: Staff
  let theirAdmin!: Staff

  before(async () => {
    harness = await startTestApp()
    schema = await import('../db/schema')
    mailer = await import('../lib/mailer')
    send = await import('../services/notifications/send')
    ;({ withTenant } = await import('../db'))
    await everyEmailOn()
    admin = await staffAt(harness.tenants.one, 'admin')
    otherAdmin = await staffAt(harness.tenants.one, 'admin')
    instructor = await staffAt(harness.tenants.one, 'instructor')
    theirAdmin = await staffAt(harness.tenants.two, 'admin')
  })

  after(async () => {
    if (!harness) return
    try {
      const ours = `%@${DOMAIN}`
      const staff = sql`SELECT id FROM staff_users WHERE email LIKE ${ours}`
      await everyEmailOn()
      await harness.db.execute(sql`DELETE FROM email_log WHERE recipient_email LIKE ${ours}`)
      await harness.db.execute(sql`DELETE FROM audit_log WHERE actor_staff_id IN (${staff})`)
      await harness.db.execute(sql`DELETE FROM instructors WHERE staff_user_id IN (${staff})`)
      await harness.db.execute(sql`DELETE FROM staff_users WHERE email LIKE ${ours}`)
    } finally {
      await harness.close()
    }
  })

  test('NTF-39 an admin lists every email the studio sends, grouped by who receives it, each by its name and as it is switched', async () => {
    const { STUDIO_EMAILS } = await import('../services/notifications/switches')
    const body = await expectStatus(await list(admin), 200)
    for (const audience of ['member', 'staff'] as const) {
      const group: Email[] = body[audience]
      const expected = Object.entries(STUDIO_EMAILS).filter(([, e]) => e.audience === audience)
      assert.deepEqual(
        group.map(e => e.slug).sort(),
        expected.map(([slug]) => slug).sort(),
      )
      for (const email of group) {
        assert.equal(email.audience, audience)
        assert.equal(email.enabled, true, `${email.slug} is switched on here`)
      }
    }
    const byslug = new Map<string, Email>([...body.member, ...body.staff].map((e: Email) => [e.slug, e]))
    assert.equal(byslug.get('welcome'), undefined, 'an email no sender sends is not listed')
    assert.equal(byslug.get('classpass_overbooked'), undefined, 'an email no sender sends is not listed')
    assert.equal(byslug.get('class_booking_confirmed')?.name, 'Class booking confirmed')
    assert.equal(byslug.get('checkin_nag')?.name, 'Attendance reminder to the instructor')
    for (const email of byslug.values()) assert.ok(email.name, `${email.slug} is listed without a name`)
  })

  test('NTF-40 a switched-off email is not sent and its log row is skipped; switched back on, it sends', async () => {
    const { one } = harness.tenants
    const off = await expectStatus(await change(admin, 'class_booking_confirmed', false), 200)
    assert.deepEqual(off, { slug: 'class_booking_confirmed', name: 'Class booking confirmed', audience: 'member', enabled: false })
    const listed = await expectStatus(await list(admin), 200)
    assert.equal(listed.member.find((e: Email) => e.slug === 'class_booking_confirmed').enabled, false)

    assert.deepEqual(await sendTo(one, 'class_booking_confirmed'), { mailed: 0, statuses: ['skipped'], slugs: ['class_booking_confirmed'] })

    await expectStatus(await change(admin, 'class_booking_confirmed', true), 200)
    assert.deepEqual(await sendTo(one, 'class_booking_confirmed'), { mailed: 1, statuses: ['sent'], slugs: ['class_booking_confirmed'] })
  })

  test('NTF-41 a switched-off staff email sent to every admin reaches none of them, each logged skipped', async () => {
    const { one } = harness.tenants
    await expectStatus(await change(admin, 'leave_request_submitted', false), 200)
    await withTenant(one.id, () => send.emailEveryAdmin(one.id, 'leave_request_submitted', async () => ({})))
    for (const who of [admin, otherAdmin]) {
      assert.deepEqual(await outcome(one, who.email), { mailed: 0, statuses: ['skipped'], slugs: ['leave_request_submitted'] })
    }
    await expectStatus(await change(admin, 'leave_request_submitted', true), 200)
  })

  test('NTF-42 any email can be switched off, a sign-in code, a refund and a studio cancellation included, and is then not sent', async () => {
    const { one } = harness.tenants
    for (const slug of ['sign_in_code', 'purchase_refunded', 'admin_cancel_class'] as const) {
      await expectStatus(await change(admin, slug, false), 200)
      assert.deepEqual(await sendTo(one, slug), { mailed: 0, statuses: ['skipped'], slugs: [slug] })
      await expectStatus(await change(admin, slug, true), 200)
      assert.deepEqual(await sendTo(one, slug), { mailed: 1, statuses: ['sent'], slugs: [slug] })
    }
  })

  test("NTF-43 one studio's switch does not reach another studio", async () => {
    const { one, two } = harness.tenants
    await expectStatus(await change(admin, 'credit_expiry_reminder', false), 200)

    const theirs = await expectStatus(await list(theirAdmin), 200)
    assert.equal(theirs.member.find((e: Email) => e.slug === 'credit_expiry_reminder').enabled, true)
    assert.deepEqual(await sendTo(two, 'credit_expiry_reminder'), { mailed: 1, statuses: ['sent'], slugs: ['credit_expiry_reminder'] })
    assert.deepEqual(await sendTo(one, 'credit_expiry_reminder'), { mailed: 0, statuses: ['skipped'], slugs: ['credit_expiry_reminder'] })

    await expectStatus(await change(theirAdmin, 'credit_expiry_reminder', true), 200)
    assert.deepEqual(await sendTo(one, 'credit_expiry_reminder'), { mailed: 0, statuses: ['skipped'], slugs: ['credit_expiry_reminder'] })
    await expectStatus(await change(admin, 'credit_expiry_reminder', true), 200)
  })

  test('NTF-44 an instructor can neither list nor change the switches, and an email the studio does not send is not found', async () => {
    await expectStatus(await list(instructor), 403)
    await expectStatus(await change(instructor, 'checkin_nag', false), 403)
    await expectStatus(await change(admin, 'welcome', false), 404, 'email_not_found')
    const listed = await expectStatus(await list(admin), 200)
    assert.equal(listed.staff.find((e: Email) => e.slug === 'checkin_nag').enabled, true)
  })

  test('NTF-45 each change writes an audit row naming who, the email, and what it went from and to', async () => {
    const { one } = harness.tenants
    await expectStatus(await change(otherAdmin, 'checkin_nag', false), 200)
    await expectStatus(await change(otherAdmin, 'checkin_nag', false), 200)
    await expectStatus(await change(otherAdmin, 'checkin_nag', true), 200)
    const rows = await harness.db
      .select({ actor: schema.auditLog.actorStaffId, action: schema.auditLog.action, payload: schema.auditLog.payload })
      .from(schema.auditLog)
      .where(
        and(
          eq(schema.auditLog.tenantId, one.id),
          eq(schema.auditLog.actorStaffId, otherAdmin.id),
          eq(schema.auditLog.targetTable, 'email_switches'),
        ),
      )
      .orderBy(schema.auditLog.createdAt)
    assert.deepEqual(rows, [
      { actor: otherAdmin.id, action: 'email_switch_changed', payload: { slug: 'checkin_nag', from: true, to: false } },
      { actor: otherAdmin.id, action: 'email_switch_changed', payload: { slug: 'checkin_nag', from: false, to: true } },
    ])
  })

  /** A studio with settings and nothing else: no switches. */
  async function emptyStudio(label: string): Promise<string> {
    const slug = `switches-${label}-${run}`
    const [row] = await harness.db.execute<{ id: string }>(sql`
      INSERT INTO tenants (slug, name, timezone, status) VALUES (${slug}, ${slug}, 'Asia/Singapore', 'active') RETURNING id
    `)
    await harness.db.execute(sql`INSERT INTO tenant_settings (tenant_id, display_name) VALUES (${row!.id}, ${slug})`)
    return row!.id
  }

  test("NTF-46 a studio's archive carries its switches, and restoring it switches the same emails off and on", async () => {
    const transfer = await import('../services/tenants/transfer')
    const { listStudioEmails } = await import('../services/notifications/switch-state')
    const source = await emptyStudio('source')
    // Each against its default, so a restore that dropped one would show.
    await switchEmails(harness.db, source, ['instructor_cancel_class'], false)
    await switchEmails(harness.db, source, ['class_booking_confirmed'], true)

    const archive = await transfer.exportTenant(source)
    const target = await emptyStudio('target')
    await transfer.importTenant(target, archive)

    const restored = await withTenant(target, () => listStudioEmails(target))
    const { STUDIO_EMAILS } = await import('../services/notifications/switches')
    const changed = [...restored.member, ...restored.staff].filter(e => e.enabled !== STUDIO_EMAILS[e.slug].onByDefault)
    assert.deepEqual(changed.map(e => [e.slug, e.enabled]), [['class_booking_confirmed', true], ['instructor_cancel_class', false]])
  })

  test('NTF-85 a studio that has switched nothing sends what is on by default and skips the rest, and its first change is audited from the default', async () => {
    const studio = { id: await emptyStudio('defaults'), slug: '' }
    const { listStudioEmails, setEmailSwitch } = await import('../services/notifications/switch-state')
    const { STUDIO_EMAILS } = await import('../services/notifications/switches')
    const listed = await withTenant(studio.id, () => listStudioEmails(studio.id))
    for (const email of [...listed.member, ...listed.staff]) {
      assert.equal(email.enabled, STUDIO_EMAILS[email.slug].onByDefault, email.slug)
    }
    assert.deepEqual(await sendTo(studio, 'purchase_receipt'), { mailed: 0, statuses: ['skipped'], slugs: ['purchase_receipt'] })

    const { staffId } = await withTenant(studio.id, async () => {
      const [row] = await harness.db
        .insert(schema.staffUsers)
        .values({ tenantId: studio.id, email: address('switcher'), name: 'Admin', role: 'admin', status: 'active', authUserId: `defaults-${run}` })
        .returning({ staffId: schema.staffUsers.id })
      await setEmailSwitch(studio.id, 'purchase_receipt', false, row!.staffId)
      await setEmailSwitch(studio.id, 'class_booking_confirmed', true, row!.staffId)
      return row!
    })
    const rows = await harness.db
      .select({ actor: schema.auditLog.actorStaffId, payload: schema.auditLog.payload })
      .from(schema.auditLog)
      .where(and(eq(schema.auditLog.tenantId, studio.id), eq(schema.auditLog.action, 'email_switch_changed')))
    assert.deepEqual(rows, [{ actor: staffId, payload: { slug: 'class_booking_confirmed', from: false, to: true } }])
  })

  test('NTF-50 a switched-off email is logged skipped and never built, at a studio with nothing but its settings', async () => {
    const studio = { id: await emptyStudio('untemplated'), slug: '' }
    await harness.db.insert(schema.emailSwitches).values({ tenantId: studio.id, slug: 'credit_expiry_reminder', enabled: false })

    assert.deepEqual(await sendTo(studio, 'credit_expiry_reminder'), { mailed: 0, statuses: ['skipped'], slugs: ['credit_expiry_reminder'] })

    const admin = address('admin')
    await harness.db.insert(schema.emailSwitches).values({ tenantId: studio.id, slug: 'leave_request_submitted', enabled: false })
    await harness.db.insert(schema.staffUsers).values({ tenantId: studio.id, email: admin, name: 'Admin', role: 'admin', status: 'active', authUserId: `untemplated-${run}` })
    let built = false
    await withTenant(studio.id, () =>
      send.emailEveryAdmin(studio.id, 'leave_request_submitted', async () => {
        built = true
        return {}
      }),
    )
    assert.deepEqual(await outcome(studio, admin), { mailed: 0, statuses: ['skipped'], slugs: ['leave_request_submitted'] })
    assert.equal(built, false, 'a switched-off email builds no variables')
  })
})
