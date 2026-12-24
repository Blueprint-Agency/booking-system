import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import { eq } from 'drizzle-orm'
import { integrationTestsEnabled, SKIP_REASON, startTestApp, type TestApp } from './harness'
import { instantAt } from '../lib/studio-time'

// The studios here are provisioned on Singapore, the zone every fresh studio starts with.
const sgInstant = (date: string, time: string) => instantAt('Asia/Singapore', date, time)
import { connectPayments, usePaymentKey } from './attention-payments'

/**
 * Completed sessions with no instructor pay: a standing backlog, so Finance's
 * Needs pay says it and the bell does not. Every test makes a studio of its own
 * and holds the clock at one instant.
 */
describe('Staff attention: instructor pay stays in Finance', { skip: integrationTestsEnabled ? false : SKIP_REASON }, () => {
  usePaymentKey()
  let harness!: TestApp
  let schema!: typeof import('../db/schema')
  let provision!: typeof import('../services/tenants/provision')

  const run = Date.now().toString(36) + Math.floor(Math.random() * 1e4).toString(36)
  const HOUR = 60 * 60 * 1000

  type Studio = { id: string; slug: string; locationId: string; roomId: string; classTypeId: string }
  type Staff = { headers: Record<string, string>; id: string }

  let studios = 0

  const send = (path: string, headers: Record<string, string>) => harness.app.request(`/api/v1${path}`, { headers })

  const json = async (res: Response, status: number) => {
    const text = await res.text()
    assert.equal(res.status, status, `expected ${status}, got ${res.status}: ${text}`)
    return (text ? JSON.parse(text) : {}) as Record<string, any>
  }

  const freshStudio = async (timezone?: string): Promise<Studio> => {
    const slug = `atp-${run}-${++studios}`
    const { tenant } = await provision.provisionTenant({
      slug,
      name: 'Attention Pay Studio',
      adminEmail: `owner@${slug}.test`,
      ...(timezone ? { timezone } : {}),
    })
    await connectPayments(tenant.id)
    const [location] = await harness.db
      .insert(schema.locations)
      .values({ tenantId: tenant.id, name: `${slug} Studio`, address: '1 Test Street' })
      .returning({ id: schema.locations.id })
    const [room] = await harness.db
      .insert(schema.rooms)
      .values({ tenantId: tenant.id, locationId: location!.id, name: `${slug} Room`, capacity: 20 })
      .returning({ id: schema.rooms.id })
    const [type] = await harness.db
      .insert(schema.classTypes)
      .values({ tenantId: tenant.id, name: 'Hatha' })
      .returning({ id: schema.classTypes.id })
    return { id: tenant.id, slug, locationId: location!.id, roomId: room!.id, classTypeId: type!.id }
  }

  const staffAt = async (studio: Studio, name: string, role: 'admin' | 'instructor'): Promise<Staff> => {
    const email = `${name}@${studio.slug}.test`
    const headers = await harness.signInAs('staff', email, studio)
    const [user] = await harness.db.select().from(schema.staffAuthUsers).where(eq(schema.staffAuthUsers.email, email))
    const [row] = await harness.db
      .insert(schema.staffUsers)
      .values({ tenantId: studio.id, email, name, role, status: 'active', authUserId: user!.id })
      .returning()
    if (role === 'instructor') await harness.db.insert(schema.instructors).values({ tenantId: studio.id, staffUserId: row!.id })
    return { headers, id: row!.id }
  }

  /** A class that ended at `endsAt`, with the given pay (null is unpriced). */
  const classEnded = async (studio: Studio, instructor: Staff, endsAt: Date, pay: string | null = null) => {
    const [cls] = await harness.db
      .insert(schema.classes)
      .values({
        tenantId: studio.id,
        classTypeId: studio.classTypeId,
        mainInstructorId: instructor.id,
        locationId: studio.locationId,
        roomId: studio.roomId,
        startsAt: new Date(endsAt.getTime() - HOUR),
        endsAt,
        capacityOnline: 10,
        creditCost: 1,
        createdByStaffId: instructor.id,
        instructorPaySgd: pay,
      })
      .returning({ id: schema.classes.id })
    return cls!.id
  }

  /** Finance on its Needs pay filter, over September and October to the 15th. */
  const needsPay = async (admin: Staff) => {
    const from = sgInstant('2026-09-01', '00:00').toISOString()
    const to = sgInstant('2026-10-15', '23:59').toISOString()
    return json(await send(`/portal/admin/finance?needs_pay=true&from=${from}&to=${to}`, admin.headers), 200)
  }

  before(async () => {
    harness = await startTestApp()
    schema = await import('../db/schema')
    provision = await import('../services/tenants/provision')
  })

  after(async () => {
    await harness?.close()
  })

  test('ATN-100 completed sessions with no instructor pay are not in the bell, for an admin or the instructor; Finance counts and lists them', async () => {
    const studio = await freshStudio()
    const admin = await staffAt(studio, 'admin', 'admin')
    const teacher = await staffAt(studio, 'teacher', 'instructor')
    harness.clock.set(new Date('2026-10-15T08:00:00Z'))
    const now = harness.clock.now()
    for (const daysAgo of [1, 2, 3]) await classEnded(studio, teacher, new Date(now.getTime() - daysAgo * 24 * HOUR))

    for (const who of [admin, teacher]) {
      assert.equal((await json(await send('/portal/attention/summary', who.headers), 200)).needs_action, 0)
      assert.deepEqual((await json(await send('/portal/attention', who.headers), 200)).needs_action.groups, [])
    }

    const finance = await needsPay(admin)
    assert.equal(finance.unpriced_count, 3)
    assert.equal(finance.rows.length, 3)
  })

  test('ATN-199 Finance’s unpriced count covers all five pay sources, main and supporting', async () => {
    const studio = await freshStudio()
    const admin = await staffAt(studio, 'admin', 'admin')
    const teacher = await staffAt(studio, 'teacher', 'instructor')
    const mate = await staffAt(studio, 'mate', 'instructor')
    harness.clock.set(new Date('2026-10-15T08:00:00Z'))
    const ended = new Date(harness.clock.now().getTime() - 24 * HOUR)

    // A class: main and supporting both unpriced (2). Another: both priced (0).
    const unpriced = await classEnded(studio, teacher, ended)
    await harness.db.insert(schema.classSupportingInstructors).values({ tenantId: studio.id, classId: unpriced, instructorId: mate.id })
    const priced = await classEnded(studio, teacher, ended, '30.00')
    await harness.db
      .insert(schema.classSupportingInstructors)
      .values({ tenantId: studio.id, classId: priced, instructorId: mate.id, paySgd: '10.00' })

    // A private session: main and supporting both unpriced (2).
    const { ensureAuthUser } = await import('../services/auth/auth-users')
    const email = `m@${studio.slug}.test`
    const authUserId = await ensureAuthUser(harness.db, 'client', { email, name: 'Mia', tenantId: studio.id })
    const [member] = await harness.db
      .insert(schema.clients)
      .values({ tenantId: studio.id, email, name: 'Mia', phone: '+6580000000', authUserId })
      .returning({ id: schema.clients.id })
    const [request] = await harness.db
      .insert(schema.ptRequests)
      .values({ tenantId: studio.id, clientId: member!.id, locationId: studio.locationId, sessionType: '1on1', status: 'scheduled', expiresAt: ended })
      .returning({ id: schema.ptRequests.id })
    const [pt] = await harness.db
      .insert(schema.ptSessions)
      .values({
        tenantId: studio.id,
        ptRequestId: request!.id,
        instructorId: teacher.id,
        locationId: studio.locationId,
        roomId: studio.roomId,
        startsAt: new Date(ended.getTime() - HOUR),
        endsAt: ended,
        sessionType: '1on1',
        capacityOnline: 1,
        scheduledAt: new Date(ended.getTime() - 48 * HOUR),
        scheduledByStaffId: admin.id,
      })
      .returning({ id: schema.ptSessions.id })
    await harness.db
      .insert(schema.ptSessionSupportingInstructors)
      .values({ tenantId: studio.id, ptSessionId: pt!.id, instructorId: mate.id })

    // Workshops: one over, main unpriced and supporting priced (1); one still to come (0).
    const workshop = async (name: string, endsAt: Date) => {
      const [w] = await harness.db
        .insert(schema.workshops)
        .values({ tenantId: studio.id, name, locationId: studio.locationId, createdByStaffId: admin.id })
        .returning({ id: schema.workshops.id })
      await harness.db.insert(schema.workshopDays).values({
        tenantId: studio.id,
        workshopId: w!.id,
        ord: 1,
        roomId: studio.roomId,
        startsAt: new Date(endsAt.getTime() - 2 * HOUR),
        endsAt,
        basePriceSgd: '100.00',
        capacityOnline: 10,
      })
      await harness.db.insert(schema.workshopInstructors).values([
        { tenantId: studio.id, workshopId: w!.id, instructorId: teacher.id, role: 'main' },
        { tenantId: studio.id, workshopId: w!.id, instructorId: mate.id, role: 'supporting', paySgd: '10.00' },
      ])
    }
    await workshop('Done', ended)
    await workshop('Later', new Date(harness.clock.now().getTime() + 48 * HOUR))

    assert.equal((await needsPay(admin)).unpriced_count, 5)
  })

  test('ATN-103 a session leaves Finance’s count once it is priced', async () => {
    const studio = await freshStudio()
    const admin = await staffAt(studio, 'admin', 'admin')
    const teacher = await staffAt(studio, 'teacher', 'instructor')
    harness.clock.set(new Date('2026-10-15T08:00:00Z'))
    const id = await classEnded(studio, teacher, new Date(harness.clock.now().getTime() - 24 * HOUR))
    assert.equal((await needsPay(admin)).unpriced_count, 1)

    await harness.db.update(schema.classes).set({ instructorPaySgd: '35.00' }).where(eq(schema.classes.id, id))

    assert.equal((await needsPay(admin)).unpriced_count, 0)
  })
})
