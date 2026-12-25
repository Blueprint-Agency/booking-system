import assert from 'node:assert/strict'
import { after, afterEach, before, describe, test } from 'node:test'
import { eq } from 'drizzle-orm'
import { integrationTestsEnabled, SKIP_REASON, startTestApp, type TestApp } from './harness'
import { connectPayments, usePaymentKey } from './attention-payments'

/**
 * Staff attention, staff logins: `staff_invitation_expired`, and what the
 * Staff page says instead of the bell, read over HTTP.
 * Every test makes a studio of its own, so a count says only what it filed.
 */
describe('Staff attention: staff logins', { skip: integrationTestsEnabled ? false : SKIP_REASON }, () => {
  usePaymentKey()
  let harness!: TestApp
  let schema!: typeof import('../db/schema')
  let provision!: typeof import('../services/tenants/provision')

  const run = Date.now().toString(36) + Math.floor(Math.random() * 1e4).toString(36)
  // Sunday 1 Nov 2026, noon in Singapore: the days below are worked out from it.
  const START = new Date('2026-11-01T04:00:00Z')
  const DAY = 24 * 60 * 60 * 1000

  type Studio = { id: string; slug: string }
  type Staff = { headers: Record<string, string>; id: string; email: string }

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

  const freshStudio = async (): Promise<Studio> => {
    const slug = `attsl-${run}-${++studios}`
    const { tenant } = await provision.provisionTenant({ slug, name: 'Attention Logins Studio', adminEmail: `owner@${slug}.test` })
    await connectPayments(tenant.id)
    // The studio's first admin was invited and never arrived; settle that invitation so a test counts only its own.
    await harness.db
      .update(schema.staffInvitations)
      .set({ status: 'accepted', acceptedAt: new Date() })
      .where(eq(schema.staffInvitations.tenantId, tenant.id))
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
    return { headers, id: row!.id, email }
  }

  /** A staff row as an import leaves it: its own login, and whatever address it was given. */
  const importedStaff = async (studio: Studio, name: string, email: string, status: 'active' | 'pending' | 'archived') => {
    const { ensureAuthUser } = await import('../services/auth/auth-users')
    const authUserId = await ensureAuthUser(harness.db as any, 'staff', { tenantId: studio.id, email, name })
    const [row] = await harness.db
      .insert(schema.staffUsers)
      .values({ tenantId: studio.id, email, name, role: 'instructor', status, authUserId })
      .returning()
    return row!.id
  }

  const panel = async (who: Staff) => json(await send('/portal/attention', who.headers), 200)
  const summary = async (who: Staff) => json(await send('/portal/attention/summary', who.headers), 200)
  const loginItems = async (who: Staff, kind = 'staff_invitation_expired') =>
    ((await panel(who)).needs_action.groups as Array<{ items: Array<Record<string, any>> }>)
      .flatMap(g => g.items)
      .filter(i => i.kind === kind)
  /** One person as the Staff page lists them. */
  const staffRow = async (admin: Staff, id: string) =>
    ((await json(await send('/portal/admin/staff', admin.headers), 200)).staff as Array<Record<string, any>>).find(s => s.id === id)!

  /** Invite over HTTP at the stood-still clock; the invitee is named `name`. */
  const invite = async (admin: Staff, studio: Studio, name: string, role: 'admin' | 'instructor' = 'instructor') => {
    const email = `${name}@${studio.slug}.test`
    const created = await json(await send('/portal/admin/staff/invite', admin.headers, 'POST', { email, role }), 201)
    const [inv] = await harness.db.select().from(schema.staffInvitations).where(eq(schema.staffInvitations.id, created.id))
    await harness.db.update(schema.staffUsers).set({ name }).where(eq(schema.staffUsers.id, inv!.staffUserId!))
    return { id: created.id as string, staffId: inv!.staffUserId!, email }
  }

  before(async () => {
    harness = await startTestApp()
    schema = await import('../db/schema')
    provision = await import('../services/tenants/provision')
  })

  afterEach(() => harness.clock.reset())

  after(async () => {
    await harness?.close()
  })

  test('ATN-110 an invitation still pending past its expiry is an item titled with the invitee and role, linked to Staff with the invitation open; a pending one that has not expired is not', async () => {
    const studio = await freshStudio()
    const admin = await staffAt(studio, 'anna')
    harness.clock.set(START)
    const dana = await invite(admin, studio, 'Dana', 'instructor')
    const eli = await invite(admin, studio, 'Eli', 'admin')

    assert.deepEqual(await loginItems(admin), [], 'a fresh invitation is not an item')

    // Dana's runs out at 7 days; Eli's is sent later, so it is still live.
    await harness.db
      .update(schema.staffInvitations)
      .set({ expiresAt: new Date(START.getTime() + 7 * DAY) })
      .where(eq(schema.staffInvitations.id, dana.id))
    harness.clock.set(new Date(START.getTime() + 7 * DAY + 1000))
    await harness.db
      .update(schema.staffInvitations)
      .set({ expiresAt: new Date(START.getTime() + 8 * DAY) })
      .where(eq(schema.staffInvitations.id, eli.id))

    const items = await loginItems(admin, 'staff_invitation_expired')
    assert.equal(items.length, 1)
    const [item] = items
    assert.equal(item!.id, `staff_invitation_expired:${dana.id}`)
    assert.equal(item!.title, 'Invitation expired: Dana')
    assert.equal(item!.detail, 'Instructor · Sun 8 Nov')
    assert.equal(item!.href, `/admin/staff?invitation=${dana.id}`)
    assert.equal(item!.location, null)
    assert.equal(item!.dismissable, false)

    const body = await panel(admin)
    const group = body.needs_action.groups.find((g: any) => g.key === 'people_email')
    assert.equal(group.count, 1)
    assert.equal((await summary(admin)).needs_action, 1)
  })

  test('ATN-111 an expired invitation leaves the bell when it is resent, revoked or accepted', async () => {
    const studio = await freshStudio()
    const admin = await staffAt(studio, 'anna')
    harness.clock.set(START)
    const resent = await invite(admin, studio, 'Resent')
    const revoked = await invite(admin, studio, 'Revoked')
    const accepted = await invite(admin, studio, 'Accepted')
    harness.clock.set(new Date(START.getTime() + 7 * DAY + 1000))
    assert.equal((await loginItems(admin)).length, 3)

    await json(await send(`/portal/admin/staff/invitations/${resent.id}/resend`, admin.headers, 'POST'), 200)
    assert.deepEqual((await loginItems(admin)).map(i => i.id).sort(), [
      `staff_invitation_expired:${accepted.id}`,
      `staff_invitation_expired:${revoked.id}`,
    ].sort())

    await json(await send(`/portal/admin/staff/invitations/${revoked.id}/revoke`, admin.headers, 'POST'), 200)
    assert.deepEqual((await loginItems(admin)).map(i => i.id), [`staff_invitation_expired:${accepted.id}`])

    await harness.db
      .update(schema.staffInvitations)
      .set({ status: 'accepted', acceptedAt: new Date() })
      .where(eq(schema.staffInvitations.id, accepted.id))
    assert.deepEqual(await loginItems(admin), [])
    assert.equal((await summary(admin)).needs_action, 0)
  })

  test('ATN-112 a lapsed email change is not in the bell; the Staff list carries it, expired, on the person’s row', async () => {
    const studio = await freshStudio()
    const admin = await staffAt(studio, 'anna')
    const teacher = await staffAt(studio, 'teacher', 'instructor')
    const newEmail = `tess-new@${studio.slug}.test`

    harness.clock.set(START)
    await json(await send(`/portal/admin/staff/${teacher.id}/email`, admin.headers, 'POST', { email: newEmail }), 200)
    harness.clock.advance(25 * 60 * 60_000)

    assert.deepEqual((await panel(admin)).needs_action.groups, [])
    assert.equal((await summary(admin)).needs_action, 0)
    const row = await staffRow(admin, teacher.id)
    assert.equal(row.pending_email.email, newEmail)
    assert.equal(row.pending_email.expired, true)
  })

  test('ATN-114 a staff member with a placeholder address is not in the bell; the Staff list carries the address its "No email" mark is read from', async () => {
    const studio = await freshStudio()
    const admin = await staffAt(studio, 'anna')
    const noMail = await importedStaff(studio, 'Nico', `nico-${run}@imported.invalid`, 'active')

    assert.deepEqual((await panel(admin)).needs_action.groups, [])
    assert.equal((await summary(admin)).needs_action, 0)
    assert.match((await staffRow(admin, noMail)).email, /\.invalid$/)
  })

  test('ATN-115 an expired invitation is for admins only, and never crosses studios', async () => {
    const studio = await freshStudio()
    const other = await freshStudio()
    const admin = await staffAt(studio, 'anna')
    const otherAdmin = await staffAt(other, 'olga')
    const teacher = await staffAt(studio, 'teacher', 'instructor')
    harness.clock.set(START)
    await invite(admin, studio, 'Dana')
    harness.clock.advance(8 * DAY)

    assert.equal((await loginItems(admin)).length, 1)
    assert.deepEqual(await loginItems(teacher), [])
    assert.deepEqual(await loginItems(otherAdmin), [])
    assert.equal((await summary(teacher)).needs_action, 0)
  })
})
