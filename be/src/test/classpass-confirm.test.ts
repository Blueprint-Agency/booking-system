import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import { eq } from 'drizzle-orm'
import { integrationTestsEnabled, inTenantContext, SKIP_REASON, startTestApp, type TestApp } from './harness'
import { connectPayments, usePaymentKey } from './attention-payments'

/**
 * Confirming ClassPass bookings: the import books a ClassPass member straight
 * onto the class, and the ClassPass page lists the booking as New until an
 * Admin confirms it. New ones count on the ClassPass sidebar badge, never in
 * the bell. Every booking here is made by the real import
 * (`receiveClassPassEmail`) or by ClassPass review, and read over HTTP.
 */
describe('Confirming ClassPass bookings', { skip: integrationTestsEnabled ? false : SKIP_REASON }, () => {
  usePaymentKey()
  let harness!: TestApp
  let schema!: typeof import('../db/schema')
  let provision!: typeof import('../services/tenants/provision')
  let receiveSvc!: typeof import('../services/classpass/receive')
  let classPassEmail!: typeof import('./classpass-email').classPassEmail

  const run = Date.now().toString(36) + Math.floor(Math.random() * 1e4).toString(36)
  const HOUR = 60 * 60 * 1000
  const DAY = 24 * HOUR
  let studios = 0

  type Staff = { headers: Record<string, string>; id: string; name: string }
  type Studio = { id: string; slug: string; timezone: string; locationId: string; typeName: string; admin: Staff; coachId: string }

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

  const staffAt = async (tenant: { id: string; slug: string }, name: string, role: 'admin' | 'instructor'): Promise<Staff> => {
    const email = `${name}@${tenant.slug}.test`
    const headers = await harness.signInAs('staff', email, tenant)
    const [user] = await harness.db.select().from(schema.staffAuthUsers).where(eq(schema.staffAuthUsers.email, email))
    const [row] = await harness.db
      .insert(schema.staffUsers)
      .values({ tenantId: tenant.id, email, name, role, status: 'active', authUserId: user!.id })
      .returning()
    if (role === 'instructor') await harness.db.insert(schema.instructors).values({ tenantId: tenant.id, staffUserId: row!.id })
    return { headers, id: row!.id, name }
  }

  /** A studio with the import on, one Location mapped as "Northwind - Harbour", and one Class Type. */
  const freshStudio = async (): Promise<Studio> => {
    const slug = `cpconf-${run}-${++studios}`
    const { tenant } = await provision.provisionTenant({ slug, name: 'ClassPass Confirm', adminEmail: `owner@${slug}.test` })
    await connectPayments(tenant.id)
    const [location] = await harness.db
      .insert(schema.locations)
      .values({ tenantId: tenant.id, name: `${slug} Studio`, address: '1 Test Street' })
      .returning({ id: schema.locations.id })
    const typeName = `${slug} Hatha`
    await harness.db.insert(schema.classTypes).values({ tenantId: tenant.id, name: typeName })
    const admin = await staffAt({ id: tenant.id, slug }, `admin-${studios}`, 'admin')
    const coach = await staffAt({ id: tenant.id, slug }, 'coach', 'instructor')
    await json(await send('/portal/admin/classpass', admin.headers, 'PATCH', { enabled: true }), 200)
    await harness.db
      .insert(schema.classpassLocationMappings)
      .values({ tenantId: tenant.id, locationName: 'northwind - harbour', locationId: location!.id })
    const [row] = await harness.db.select({ tz: schema.tenants.timezone }).from(schema.tenants).where(eq(schema.tenants.id, tenant.id))
    return { id: tenant.id, slug, timezone: row!.tz, locationId: location!.id, typeName, admin, coachId: coach.id }
  }

  const futureClass = async (studio: Studio, startsAt: Date) => {
    const [type] = await harness.db
      .select({ id: schema.classTypes.id })
      .from(schema.classTypes)
      .where(eq(schema.classTypes.name, studio.typeName))
    const [row] = await harness.db
      .insert(schema.classes)
      .values({
        tenantId: studio.id,
        classTypeId: type!.id,
        mainInstructorId: studio.coachId,
        locationId: studio.locationId,
        startsAt,
        endsAt: new Date(startsAt.getTime() + HOUR),
        capacityOnline: 10,
        capacityBuffer: 0,
        creditCost: 1,
        createdByStaffId: studio.coachId,
      })
      .returning({ id: schema.classes.id })
    return row!.id
  }

  /** On the hour plus 30 minutes, so the email's minute is the class's exactly. */
  const slot = (days: number) => new Date(Math.floor((Date.now() + days * DAY) / HOUR) * HOUR + 30 * 60 * 1000)

  const emailFor = (studio: Studio, startsAt: Date, who: string, location = 'Northwind - Harbour') => {
    const plain = (s: string) => s.replace(/\s/g, ' ')
    return classPassEmail({
      className: studio.typeName,
      location,
      date: plain(new Intl.DateTimeFormat('en-US', { timeZone: studio.timezone, month: 'short', day: 'numeric', year: 'numeric' }).format(startsAt)),
      time: plain(new Intl.DateTimeFormat('en-US', { timeZone: studio.timezone, hour: 'numeric', minute: '2-digit', hour12: true }).format(startsAt)),
      memberName: who,
      memberEmail: `${who.toLowerCase().replace(/\s/g, '.')}@${studio.slug}.test`,
    })
  }

  const listed = async (who: Staff, range: 'upcoming' | 'past' = 'upcoming') =>
    (await json(await send(`/portal/admin/classpass/bookings?range=${range}`, who.headers), 200)).bookings as Array<Record<string, any>>
  const summary = async (who: Staff) => json(await send('/portal/attention/summary', who.headers), 200)
  const confirm = async (who: Staff, ids: string[]) =>
    (await json(await send('/portal/admin/classpass/bookings/confirm', who.headers, 'POST', { booking_ids: ids }), 200)).confirmed

  before(async () => {
    harness = await startTestApp()
    schema = await import('../db/schema')
    provision = await import('../services/tenants/provision')
    receiveSvc = inTenantContext(await import('../services/classpass/receive'))
    classPassEmail = (await import('./classpass-email')).classPassEmail
  })

  after(async () => {
    await harness?.close()
  })

  test('CPS-118 an imported ClassPass booking is listed as New and counts on the ClassPass badge, not the bell, until an Admin confirms it', async () => {
    const studio = await freshStudio()
    const startsAt = slot(3)
    const classId = await futureClass(studio, startsAt)
    const placed = await receiveSvc.receiveClassPassEmail(studio.id, emailFor(studio, startsAt, 'Maya Tan'))
    assert.equal(placed.outcome, 'imported')

    const [row] = await listed(studio.admin)
    assert.equal(row!.booking_id, placed.bookingId)
    assert.equal(row!.client.name, 'Maya Tan')
    assert.equal(row!.class.id, classId)
    assert.equal(row!.class.location_name, `${studio.slug} Studio`)
    assert.equal(row!.state, 'confirmed')
    assert.equal(row!.confirmed_at, null)

    const before = await summary(studio.admin)
    assert.equal(before.by_group.classpass, 1, 'the New booking is on the badge')
    assert.equal(before.needs_action, 0, 'and not in the bell')

    assert.equal(await confirm(studio.admin, [placed.bookingId!]), 1)
    const [done] = await listed(studio.admin)
    assert.ok(done!.confirmed_at, 'confirmed, with when')
    assert.equal(done!.confirmed_by, studio.admin.name)
    assert.equal((await summary(studio.admin)).by_group.classpass ?? 0, 0)

    assert.equal(await confirm(studio.admin, [placed.bookingId!]), 0, 'confirming twice changes nothing')
  })

  test('CPS-119 a booking an Admin makes from ClassPass review is confirmed as they make it', async () => {
    const studio = await freshStudio()
    const startsAt = slot(4)
    const classId = await futureClass(studio, startsAt)
    const held = await receiveSvc.receiveClassPassEmail(studio.id, emailFor(studio, startsAt, 'Lee Wei', 'Northwind - Elsewhere'))
    assert.equal(held.reason, 'unmapped_location')

    await json(await send(`/portal/admin/classpass/review/${held.id}/book`, studio.admin.headers, 'POST', { class_id: classId }), 200)
    const [row] = await listed(studio.admin)
    assert.equal(row!.client.name, 'Lee Wei')
    assert.equal(row!.confirmed_by, studio.admin.name)
    assert.equal((await summary(studio.admin)).by_group.classpass ?? 0, 0)
  })

  test('CPS-120 a cancelled or ended ClassPass booking is not New; Past lists the last week, cancelled ones included', async () => {
    const studio = await freshStudio()
    const soon = slot(2)
    await futureClass(studio, soon)
    const cancelled = await receiveSvc.receiveClassPassEmail(studio.id, emailFor(studio, soon, 'Ana Lim'))
    await harness.db.update(schema.bookings).set({ state: 'cancelled' }).where(eq(schema.bookings.id, cancelled.bookingId!))
    assert.equal((await summary(studio.admin)).by_group.classpass ?? 0, 0, 'a cancelled booking is not New')
    assert.equal((await listed(studio.admin))[0]!.state, 'cancelled', 'but it is still listed, so staff see it went')

    const ended = slot(-1)
    await futureClass(studio, ended)
    const old = await receiveSvc.receiveClassPassEmail(studio.id, emailFor(studio, ended, 'Bo Chen'))
    assert.equal(old.outcome, 'imported')
    assert.equal((await summary(studio.admin)).by_group.classpass ?? 0, 0, 'a class that has ended is not New')
    const past = await listed(studio.admin, 'past')
    assert.deepEqual(past.map(b => b.client.name), ['Bo Chen'])
    assert.ok(!(await listed(studio.admin)).some(b => b.client.name === 'Bo Chen'), 'and it is not upcoming')
  })

  test('CPS-121 another studio never sees or confirms a studio’s ClassPass bookings, and an Instructor is refused', async () => {
    const studio = await freshStudio()
    const other = await freshStudio()
    const teacher = await staffAt(studio, 'teacher', 'instructor')
    const startsAt = slot(5)
    await futureClass(studio, startsAt)
    const placed = await receiveSvc.receiveClassPassEmail(studio.id, emailFor(studio, startsAt, 'Kai Ng'))

    assert.deepEqual(await listed(other.admin), [])
    assert.equal(await confirm(other.admin, [placed.bookingId!]), 0)
    assert.equal((await listed(studio.admin))[0]!.confirmed_at, null, 'still New in its own studio')

    await json(await send('/portal/admin/classpass/bookings', teacher.headers), 403)
    await json(await send('/portal/admin/classpass/bookings/confirm', teacher.headers, 'POST', { booking_ids: [placed.bookingId] }), 403)
  })

  test('CPS-160 the bookings list, waitlisted members included, and the ClassPass badge follow the location asked for', async () => {
    const studio = await freshStudio()
    const [annex] = await harness.db
      .insert(schema.locations)
      .values({ tenantId: studio.id, name: `${studio.slug} Annex`, address: '2 Test Street' })
      .returning({ id: schema.locations.id })
    await harness.db
      .insert(schema.classpassLocationMappings)
      .values({ tenantId: studio.id, locationName: 'northwind - annex', locationId: annex!.id })
    const startsAt = slot(3)
    await futureClass(studio, startsAt)
    const annexClass = await futureClass({ ...studio, locationId: annex!.id }, startsAt)
    await harness.db.update(schema.classes).set({ capacityOnline: 1 }).where(eq(schema.classes.id, annexClass))
    const receive = (who: string, location?: string, at = startsAt) =>
      receiveSvc.receiveClassPassEmail(studio.id, emailFor(studio, at, who, location))
    assert.equal((await receive('Maya Tan')).outcome, 'imported')
    assert.equal((await receive('Lee Wei', 'Northwind - Annex')).outcome, 'imported')
    assert.equal((await receive('Ana Lim', 'Northwind - Annex')).outcome, 'waitlisted')
    // For review: two at the first location, one at no location yet.
    assert.equal((await receive('Bo Chen', undefined, slot(4))).reason, 'no_class')
    assert.equal((await receive('Cy Koh', undefined, slot(4))).reason, 'no_class')
    assert.equal((await receive('Di Ong', 'Northwind - Nowhere')).reason, 'unmapped_location')

    const names = async (locationId: string) =>
      (await json(await send(`/portal/admin/classpass/bookings?location_id=${locationId}`, studio.admin.headers), 200)).bookings.map(
        (b: Record<string, any>) => b.client.name,
      )
    assert.deepEqual(await names(studio.locationId), ['Maya Tan'])
    assert.deepEqual(await names(annex!.id), ['Lee Wei', 'Ana Lim'])
    assert.equal((await listed(studio.admin)).length, 3, 'every location with none asked for')

    const badge = async (locationId: string) => {
      const s = await json(await send(`/portal/attention/summary?location_id=${locationId}`, studio.admin.headers), 200)
      return [s.by_group.classpass, s.needs_action]
    }
    assert.deepEqual(await badge(studio.locationId), [4, 3], 'its New booking, its two review items, and the unmapped one')
    assert.deepEqual(await badge(annex!.id), [2, 3], 'its New booking and the unmapped one; the bell does not move')
  })
})
