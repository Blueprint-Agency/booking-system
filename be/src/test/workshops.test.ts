import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, describe, test } from 'node:test'
import { and, eq, sql } from 'drizzle-orm'
import { integrationTestsEnabled, inTenantContext, SKIP_REASON, startTestApp, type TestApp } from './harness'
import { stripeWebhookPath, type StripeFake } from './stripe-fake'
import { billed } from './billing-details-fixture'

const run = Date.now().toString(36)
const DOMAIN = `${run}.workshops.test`
// Not ending in "Flow" / "Bundle": isolation.test.ts purges by those suffixes.
const PACKAGE_NAME = `Workshop-suite pass ${run}`
const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR

/**
 * Workshops over real HTTP: the admin editor's routes, the member
 * catalogue, and buying a place — paid through checkout, free by Register.
 *
 * Written from the WSP rows of the Scenario Inventory (`docs/md/test-scenarios.md`).
 * Each studio gets premises of its own, so no other file's classes can clash
 * with a workshop day's room.
 */
describe('workshops over HTTP', { skip: integrationTestsEnabled ? false : SKIP_REASON }, () => {
  let harness!: TestApp
  let schema!: typeof import('../db/schema')
  let stripe!: StripeFake
  let bookSvc!: typeof import('../services/workshops/book')

  type Studio = { id: string; slug: string; locationId: string; roomId: string; otherLocationId: string; otherRoomId: string }
  type Staff = { staffId: string; headers: Record<string, string> }
  type Member = { clientId: string; headers: Record<string, string> }

  let one!: Studio
  let two!: Studio
  let adminAtOne!: Staff
  let teacherAtOne!: Staff
  let adminAtTwo!: Staff
  let teacherAtTwo!: Staff

  const emailFor = (name: string) => `${name.toLowerCase().replace(/\s+/g, '-')}@${DOMAIN}`
  const json = (headers: Record<string, string>) => ({ ...headers, 'Content-Type': 'application/json' })

  /** Premises of the test's own at `tenant`: two locations, a room in each. */
  async function studio(tenant: { id: string; slug: string }): Promise<Studio> {
    const premises = async (name: string) => {
      const [location] = await harness.db
        .insert(schema.locations)
        .values({ tenantId: tenant.id, name: `${name} ${run}` })
        .returning({ id: schema.locations.id })
      const [room] = await harness.db
        .insert(schema.rooms)
        .values({ tenantId: tenant.id, locationId: location!.id, name: `${name} room`, capacity: 30 })
        .returning({ id: schema.rooms.id })
      return { locationId: location!.id, roomId: room!.id }
    }
    const a = await premises('Workshop hall')
    const b = await premises('Workshop annex')
    return { ...tenant, ...a, otherLocationId: b.locationId, otherRoomId: b.roomId }
  }

  async function staff(at: Studio, name: string, role: 'admin' | 'instructor'): Promise<Staff> {
    const email = emailFor(`${name}-${at.slug}`)
    const headers = await harness.signInAs('staff', email, at)
    const [authUser] = await harness.db
      .select({ id: schema.staffAuthUsers.id })
      .from(schema.staffAuthUsers)
      .where(eq(schema.staffAuthUsers.email, email))
    const [row] = await harness.db
      .insert(schema.staffUsers)
      .values({ tenantId: at.id, email, name, role, status: 'active', authUserId: authUser!.id })
      .returning({ id: schema.staffUsers.id })
    await harness.db.insert(schema.instructors).values({ tenantId: at.id, staffUserId: row!.id })
    return { staffId: row!.id, headers }
  }

  async function member(at: { id: string; slug: string }, name: string): Promise<Member> {
    const email = emailFor(`${name}-${at.slug}`)
    const headers = await harness.signInAs('client', email, at)
    const [user] = await harness.db
      .select({ id: schema.clientAuthUsers.id })
      .from(schema.clientAuthUsers)
      .where(eq(schema.clientAuthUsers.email, email))
    const [client] = await harness.db
      .insert(schema.clients)
      .values({ tenantId: at.id, email, name, phone: '+6580000000', authUserId: user!.id })
      .returning({ id: schema.clients.id })
    return { clientId: client!.id, headers }
  }

  async function call(path: string, headers: Record<string, string>, init: { method?: string; body?: unknown } = {}) {
    const res = await harness.app.request(path, {
      method: init.method ?? 'GET',
      headers: init.body === undefined ? headers : json(headers),
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    })
    const text = await res.text()
    let body: any = null
    try {
      body = JSON.parse(text)
    } catch {
      body = text
    }
    return { status: res.status, body, text }
  }

  /** Days are placed far enough apart that no two workshops in this file share a room slot. */
  let slot = 0
  const nextStart = () => new Date(Date.now() + 30 * DAY + slot++ * 3 * HOUR)

  type DaySpec = { capacity: number; startsAt?: Date; roomId?: string }
  type TierSpec = { name: string; price: string; days: number[]; earlyBird?: { price: string; cutoff: Date } }
  type Workshop = { id: string; dayIds: string[]; tierIds: string[] }

  /** A workshop built through the admin editor's own routes, as the portal does. */
  async function workshop(
    at: Studio,
    admin: Staff,
    teacher: Staff,
    spec: { name: string; days: DaySpec[]; tiers: TierSpec[]; locationId?: string },
  ): Promise<Workshop> {
    const created = await call('/api/v1/portal/admin/workshops', admin.headers, {
      method: 'POST',
      body: {
        name: `${spec.name} ${run}`,
        location_id: spec.locationId ?? at.locationId,
        main_instructor_id: teacher.staffId,
        main_instructor_pay_sgd: 100,
      },
    })
    assert.equal(created.status, 201, created.text)
    const id = created.body.id as string
    const dayIds: string[] = []
    for (const [i, d] of spec.days.entries()) {
      const startsAt = d.startsAt ?? nextStart()
      const day = await call(`/api/v1/portal/admin/workshops/${id}/days`, admin.headers, {
        method: 'POST',
        body: {
          ord: i + 1,
          room_id: d.roomId ?? at.roomId,
          starts_at: startsAt.toISOString(),
          ends_at: new Date(startsAt.getTime() + 2 * HOUR).toISOString(),
          capacity_online: d.capacity,
        },
      })
      assert.equal(day.status, 201, day.text)
      dayIds.push(day.body.id)
    }
    const tierIds: string[] = []
    for (const [i, t] of spec.tiers.entries()) {
      const tier = await call(`/api/v1/portal/admin/workshops/${id}/tiers`, admin.headers, {
        method: 'POST',
        body: {
          name: t.name,
          regular_price_sgd: t.price,
          early_bird_price_sgd: t.earlyBird?.price,
          early_bird_cutoff_at: t.earlyBird?.cutoff.toISOString(),
          ord: i + 1,
          day_ids: t.days.map(n => dayIds[n]!),
        },
      })
      assert.equal(tier.status, 201, tier.text)
      tierIds.push(tier.body.id)
    }
    return { id, dayIds, tierIds }
  }

  const checkout = async (who: Member, w: Workshop, tier = 0) =>
    call('/api/v1/me/checkout/workshop', who.headers, {
      method: 'POST',
      body: await billed(harness.app, who.headers, { workshop_id: w.id, workshop_tier_id: w.tierIds[tier] }),
    })

  const bookingsOf = (who: Member, w: Workshop) =>
    harness.db
      .select()
      .from(schema.bookings)
      .where(and(eq(schema.bookings.clientId, who.clientId), eq(schema.bookings.workshopId, w.id)))

  let sessions = 0
  const newSession = () => {
    sessions++
    return { id: `cs_${run}_${sessions}`, url: `https://checkout.stripe.test/${run}/${sessions}` }
  }

  const GOOD_SIGNATURE = 't=1,v1=workshops'
  type SessionParams = { metadata: Record<string, string>; line_items: { price_data: { unit_amount: number } }[] }
  const lastSession = () => stripe.callsTo('checkout.sessions.create').at(-1)!.args[0] as SessionParams

  const paidSession = (params: SessionParams, intent: string) => ({
    id: `cs_${intent}`,
    payment_intent: intent,
    payment_status: 'paid',
    amount_total: params.line_items.reduce((n, l) => n + l.price_data.unit_amount, 0),
    metadata: params.metadata,
  })

  const deliverPaid = (session: object) =>
    harness.app.request(stripeWebhookPath(one.slug), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'stripe-signature': GOOD_SIGNATURE },
      body: JSON.stringify({ id: `evt_${randomUUID()}`, type: 'checkout.session.completed', data: { object: session } }),
    })

  const workshopSalesOf = (who: Member) =>
    harness.db
      .select()
      .from(schema.purchases)
      .where(and(eq(schema.purchases.clientId, who.clientId), eq(schema.purchases.kind, 'workshop')))

  async function untilQueued(
    answered: () => boolean,
    what: string,
    { waiting = 1, on = harness.db }: { waiting?: number; on?: Pick<TestApp['db'], 'execute'> } = {},
  ): Promise<void> {
    const deadline = Date.now() + 10_000
    for (;;) {
      // Inside a transaction Postgres shows the activity it first saw until told to look again.
      await on.execute(sql`SELECT pg_stat_clear_snapshot()`)
      const [row] = await on.execute<{ n: number }>(sql`
        SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0`)
      if (row!.n >= waiting) return
      assert.equal(answered(), false, `${what} answered before it queued`)
      assert.ok(Date.now() < deadline, `${what} never queued`)
      await new Promise(resolve => setTimeout(resolve, 10))
    }
  }

  before(async () => {
    harness = await startTestApp()
    schema = await import('../db/schema')
    bookSvc = inTenantContext(await import('../services/workshops/book'))
    stripe = (await import('./stripe-fake')).installStripeFake()
    stripe.reply('customers.create', () => ({ id: `cus_${run}_${sessions}` }))
    stripe.reply('checkout.sessions.create', newSession)
    stripe.reply('webhooks.constructEvent', (body: unknown, signature: unknown) => {
      if (signature !== GOOD_SIGNATURE) throw new Error('No signatures found matching the expected signature for payload')
      return JSON.parse(String(body))
    })
    stripe.reply('paymentIntents.retrieve', (id: unknown) => ({
      id,
      latest_charge: { id: `ch_${String(id)}`, receipt_url: null },
    }))

    one = await studio(harness.tenants.one)
    two = await studio(harness.tenants.two)
    // Each studio sells on an account of its own — the only way a studio sells
    // at all.
    stripe.ownAccount(one)
    stripe.ownAccount(two)
    adminAtOne = await staff(one, 'Ada Admin', 'admin')
    teacherAtOne = await staff(one, 'Tia Teacher', 'instructor')
    adminAtTwo = await staff(two, 'Ada Admin', 'admin')
    teacherAtTwo = await staff(two, 'Tia Teacher', 'instructor')
  })

  after(async () => {
    stripe?.restore()
    if (!harness) return
    const ours = `%@${DOMAIN}`
    const clients = sql`SELECT id FROM clients WHERE email LIKE ${ours}`
    const staffIds = sql`SELECT id FROM staff_users WHERE email LIKE ${ours}`
    const workshops = sql`SELECT id FROM workshops WHERE created_by_staff_id IN (${staffIds})`
    const locations = sql`SELECT id FROM locations WHERE name LIKE ${`% ${run}`}`
    await harness.db.execute(sql`DELETE FROM audit_log WHERE actor_staff_id IN (${staffIds})`)
    // Before the bookings: a payment that booked a place points at it.
    await harness.db.execute(sql`DELETE FROM stripe_payments WHERE client_id IN (${clients})`)
    await harness.db.execute(sql`DELETE FROM bookings WHERE workshop_id IN (${workshops}) OR client_id IN (${clients})`)
    await harness.db.execute(sql`DELETE FROM receipts WHERE client_id IN (${clients})`)
    const codes = sql`SELECT id FROM promo_codes WHERE created_by_staff_id IN (${staffIds})`
    await harness.db.execute(sql`DELETE FROM promo_code_redemptions WHERE promo_code_id IN (${codes})`)
    await harness.db.execute(sql`DELETE FROM promo_codes WHERE id IN (${codes})`)
    await harness.db.execute(sql`DELETE FROM purchases WHERE client_id IN (${clients})`)
    await harness.db.execute(sql`DELETE FROM payment_customers WHERE client_id IN (${clients})`)
    await harness.db.execute(sql`DELETE FROM client_packages WHERE client_id IN (${clients})`)
    await harness.db.execute(sql`DELETE FROM class_packages WHERE name = ${PACKAGE_NAME}`)
    await harness.db.execute(sql`DELETE FROM promotions WHERE parent_id IN (${workshops})`)
    await harness.db.execute(sql`DELETE FROM workshop_tier_days WHERE workshop_tier_id IN (SELECT id FROM workshop_tiers WHERE workshop_id IN (${workshops}))`)
    await harness.db.execute(sql`DELETE FROM workshop_tiers WHERE workshop_id IN (${workshops})`)
    await harness.db.execute(sql`DELETE FROM workshop_days WHERE workshop_id IN (${workshops})`)
    await harness.db.execute(sql`DELETE FROM workshop_instructors WHERE workshop_id IN (${workshops})`)
    await harness.db.execute(sql`DELETE FROM workshops WHERE id IN (${workshops})`)
    await harness.db.execute(sql`DELETE FROM rooms WHERE location_id IN (${locations})`)
    await harness.db.execute(sql`DELETE FROM locations WHERE id IN (${locations})`)
    await harness.db.execute(sql`DELETE FROM email_log WHERE recipient_email LIKE ${ours}`)
    await harness.db.execute(sql`DELETE FROM client_billing_details WHERE client_id IN (SELECT id FROM clients WHERE email LIKE ${ours})`)
    await harness.db.execute(sql`DELETE FROM clients WHERE email LIKE ${ours}`)
    await harness.db.execute(sql`DELETE FROM instructors WHERE staff_user_id IN (${staffIds})`)
    await harness.db.execute(sql`DELETE FROM staff_users WHERE email LIKE ${ours}`)
    await harness.db.execute(sql`DELETE FROM client_auth_users WHERE email LIKE ${ours}`)
    await harness.db.execute(sql`DELETE FROM staff_auth_users WHERE email LIKE ${ours}`)
    await harness.close()
  })

  /* ── the admin editor ──────────────────────────────────────────────── */

  test('WSP-01 an admin lists workshops at every location of the studio, and only its own', async () => {
    const here = await workshop(one, adminAtOne, teacherAtOne, {
      name: 'Hall retreat',
      days: [{ capacity: 10 }],
      tiers: [{ name: 'Full', price: '100.00', days: [0] }],
    })
    const there = await workshop(one, adminAtOne, teacherAtOne, {
      name: 'Annex retreat',
      locationId: one.otherLocationId,
      days: [{ capacity: 10, roomId: one.otherRoomId }],
      tiers: [{ name: 'Full', price: '100.00', days: [0] }],
    })
    const elsewhere = await workshop(two, adminAtTwo, teacherAtTwo, {
      name: 'Other studio retreat',
      days: [{ capacity: 10 }],
      tiers: [{ name: 'Full', price: '100.00', days: [0] }],
    })

    const listed = await call('/api/v1/portal/admin/workshops', adminAtOne.headers)
    assert.equal(listed.status, 200, listed.text)
    const ids = (listed.body.workshops as { id: string }[]).map(w => w.id)
    assert.ok(ids.includes(here.id), 'the workshop at the first location is listed')
    assert.ok(ids.includes(there.id), 'the workshop at the second location is listed')
    assert.ok(!ids.includes(elsewhere.id), "another studio's workshop is not")
  })

  /* ── the Workshops & Retreats page ─────────────────────────────────── */

  type Listed = {
    id: string
    name: string
    location_name: string
    starts_at: string | null
    ends_at: string | null
    days_count: number
    tiers: {
      name: string
      regular_price_sgd: string
      price_sgd: string
      reduction: { by: string; until: string } | null
      places_left: number | null
    }[]
  }
  /** Every workshop in a view, a page at a time, as the portal reads them. */
  async function priceList(view: string, who = adminAtOne, pageSize = 100): Promise<Listed[]> {
    const all: Listed[] = []
    for (let page = 1; ; page++) {
      const res = await call(`/api/v1/portal/admin/workshops/price-list?view=${view}&page=${page}&page_size=${pageSize}`, who.headers)
      assert.equal(res.status, 200, res.text)
      assert.equal(res.body.total, res.body.counts[view])
      assert.ok(res.body.workshops.length <= pageSize)
      all.push(...res.body.workshops)
      if (res.body.workshops.length === 0) {
        assert.equal(all.length, res.body.total)
        return all
      }
    }
  }
  const listedIn = async (view: string, w: Workshop) => (await priceList(view)).find(x => x.id === w.id)

  test('WSP-72 the price list shows each tier at the price checkout charges now: early bird until its cutoff, then a promotion, then the regular price, and free at 0', async () => {
    const cutoff = new Date(Math.floor((Date.now() + 5 * DAY) / 60_000) * 60_000)
    const promotionEnds = new Date(cutoff.getTime() + 2 * DAY)
    const w = await workshop(one, adminAtOne, teacherAtOne, {
      name: 'Priced retreat',
      days: [{ capacity: 10 }],
      tiers: [
        { name: 'Shared room', price: '200.00', days: [0], earlyBird: { price: '150.00', cutoff } },
        { name: 'Own room', price: '300.00', days: [0] },
        { name: 'Helper', price: '0.00', days: [0] },
      ],
    })
    const promos = await call(`/api/v1/portal/admin/workshops/${w.id}/promotions`, adminAtOne.headers, {
      method: 'PUT',
      body: {
        promotions: [
          {
            label: 'Tenth off',
            kind: 'percent',
            percent_off: 10,
            starts_at: new Date(Date.now() - DAY).toISOString(),
            ends_at: promotionEnds.toISOString(),
          },
        ],
      },
    })
    assert.equal(promos.status, 200, promos.text)

    const prices = async () =>
      (await listedIn('upcoming', w))!.tiers.map(t => [t.name, t.regular_price_sgd, t.price_sgd, t.reduction])
    const byPromotion = { by: 'promotion', until: promotionEnds.toISOString() }
    const ownRoom = ['Own room', '300.00', '270.00', byPromotion]
    const helper = ['Helper', '0.00', '0.00', null]
    try {
      harness.clock.set(new Date(cutoff.getTime() - 1000))
      assert.deepEqual(await prices(), [
        ['Shared room', '200.00', '150.00', { by: 'early_bird', until: cutoff.toISOString() }],
        ownRoom,
        helper,
      ])
      harness.clock.set(cutoff)
      assert.deepEqual(await prices(), [['Shared room', '200.00', '180.00', byPromotion], ownRoom, helper])
      harness.clock.set(new Date(promotionEnds.getTime() + 1000))
      assert.deepEqual(await prices(), [
        ['Shared room', '200.00', '200.00', null],
        ['Own room', '300.00', '300.00', null],
        helper,
      ])
    } finally {
      harness.clock.reset()
    }
  })

  test('WSP-73 the price list files a workshop under upcoming until its last day ends, then past, and under cancelled once it is, at every location and never another studio’s', async () => {
    // Beyond every slot `nextStart` hands out, so its second day takes nobody's.
    const first = new Date(Date.now() + 200 * DAY)
    const second = new Date(first.getTime() + DAY)
    const tiers = [{ name: 'Full', price: '100.00', days: [0] }]
    const twoDays = await workshop(one, adminAtOne, teacherAtOne, {
      name: 'Two-day retreat',
      days: [{ capacity: 10, startsAt: first }, { capacity: 10, startsAt: second }],
      tiers,
    })
    const annex = await workshop(one, adminAtOne, teacherAtOne, {
      name: 'Annex evening',
      locationId: one.otherLocationId,
      days: [{ capacity: 10, roomId: one.otherRoomId, startsAt: new Date(first.getTime() + HOUR) }],
      tiers,
    })
    const calledOff = await workshop(one, adminAtOne, teacherAtOne, { name: 'Called off', days: [{ capacity: 10 }], tiers })
    const cancelled = await call(`/api/v1/portal/admin/workshops/${calledOff.id}/cancel`, adminAtOne.headers, { method: 'POST' })
    assert.equal(cancelled.status, 200, cancelled.text)
    const unscheduled = await workshop(one, adminAtOne, teacherAtOne, { name: 'No day yet', days: [], tiers: [] })
    const elsewhere = await workshop(two, adminAtTwo, teacherAtTwo, { name: 'Not ours', days: [{ capacity: 10 }], tiers })

    const ours = new Set([twoDays.id, annex.id, calledOff.id, unscheduled.id, elsewhere.id])
    const filed = async () => {
      const views: Record<string, string[]> = {}
      for (const view of ['upcoming', 'past', 'cancelled']) {
        views[view] = (await priceList(view)).map(w => w.id).filter(id => ours.has(id))
      }
      return views
    }
    assert.deepEqual(await filed(), {
      upcoming: [twoDays.id, annex.id, unscheduled.id],
      past: [],
      cancelled: [calledOff.id],
    })
    const shown = (await listedIn('upcoming', twoDays))!
    assert.deepEqual(
      [shown.starts_at, shown.ends_at, shown.days_count, shown.location_name],
      [first.toISOString(), new Date(second.getTime() + 2 * HOUR).toISOString(), 2, `Workshop hall ${run}`],
    )
    assert.equal((await listedIn('upcoming', annex))!.location_name, `Workshop annex ${run}`)
    assert.ok((await priceList('upcoming', adminAtTwo)).some(w => w.id === elsewhere.id))

    try {
      // Between its days it is still to come, and sorted by the day that is next.
      harness.clock.set(new Date(first.getTime() + 2 * HOUR + 1000))
      assert.deepEqual((await filed()).upcoming, [annex.id, twoDays.id, unscheduled.id])
      harness.clock.set(new Date(second.getTime() + 2 * HOUR))
      assert.deepEqual(await filed(), {
        upcoming: [unscheduled.id],
        past: [twoDays.id, annex.id],
        cancelled: [calledOff.id],
      })
    } finally {
      harness.clock.reset()
    }

    // A page at a time, the same list in the same order.
    assert.deepEqual(await priceList('upcoming', adminAtOne, 1), await priceList('upcoming'))
  })

  test('WSP-74 the price list counts the places left on the fullest day a tier covers, across every tier on that day', async () => {
    const w = await workshop(one, adminAtOne, teacherAtOne, {
      name: 'Filling retreat',
      days: [{ capacity: 1 }, { capacity: 5 }],
      tiers: [
        { name: 'Both days', price: '0.00', days: [0, 1] },
        { name: 'Second day', price: '0.00', days: [1] },
      ],
    })
    const left = async () => (await listedIn('upcoming', w))!.tiers.map(t => t.places_left)
    assert.deepEqual(await left(), [1, 5])
    const booked = await checkout(await member(one, 'Ana Filling'), w)
    assert.equal(booked.status, 201, booked.text)
    assert.deepEqual(await left(), [0, 4])
  })

  test('WSP-75 only an admin reads the price list, and a view that is not one is refused', async () => {
    const path = '/api/v1/portal/admin/workshops/price-list'
    assert.equal((await call(path, teacherAtOne.headers)).status, 403)
    assert.equal((await call(`${path}?view=deleted`, adminAtOne.headers)).status, 400)
  })

  test('an instructor and a member are refused the admin workshop routes', async () => {
    const asInstructor = await call('/api/v1/portal/admin/workshops', teacherAtOne.headers)
    assert.equal(asInstructor.status, 403, asInstructor.text)
    const creating = await call('/api/v1/portal/admin/workshops', teacherAtOne.headers, {
      method: 'POST',
      body: { name: `Sneaky ${run}`, location_id: one.locationId, main_instructor_id: teacherAtOne.staffId, main_instructor_pay_sgd: 0 },
    })
    assert.equal(creating.status, 403, creating.text)

    // A member's session is not a staff session at all.
    const ana = await member(one, 'Ana Portal')
    const asMember = await call('/api/v1/portal/admin/workshops', ana.headers)
    assert.equal(asMember.status, 401, asMember.text)
  })

  test("staff are refused the member's workshop routes", async () => {
    const w = await workshop(one, adminAtOne, teacherAtOne, {
      name: 'Members only',
      days: [{ capacity: 10 }],
      tiers: [{ name: 'Free', price: '0.00', days: [0] }],
    })
    for (const who of [adminAtOne, teacherAtOne]) {
      const browsing = await call('/api/v1/me/workshops', who.headers)
      assert.equal(browsing.status, 401, browsing.text)
      const buying = await call('/api/v1/me/checkout/workshop', who.headers, {
        method: 'POST',
        body: { workshop_id: w.id, workshop_tier_id: w.tierIds[0] },
      })
      assert.equal(buying.status, 401, buying.text)
    }
    const booked = await harness.db.select().from(schema.bookings).where(eq(schema.bookings.workshopId, w.id))
    assert.equal(booked.length, 0)
  })

  test("another studio's admin cannot read, change or cancel a workshop", async () => {
    const w = await workshop(one, adminAtOne, teacherAtOne, {
      name: 'Guarded retreat',
      days: [{ capacity: 10 }],
      tiers: [{ name: 'Full', price: '100.00', days: [0] }],
    })
    const read = await call(`/api/v1/portal/admin/workshops/${w.id}`, adminAtTwo.headers)
    assert.equal(read.status, 404, read.text)
    const renamed = await call(`/api/v1/portal/admin/workshops/${w.id}`, adminAtTwo.headers, {
      method: 'PATCH',
      body: { name: 'Taken over' },
    })
    assert.equal(renamed.status, 404, renamed.text)
    const cancelled = await call(`/api/v1/portal/admin/workshops/${w.id}/cancel`, adminAtTwo.headers, { method: 'POST' })
    assert.equal(cancelled.status, 404, cancelled.text)

    const [row] = await harness.db.select().from(schema.workshops).where(eq(schema.workshops.id, w.id))
    assert.equal(row!.name, `Guarded retreat ${run}`)
    assert.equal(row!.lifecycle, 'active')
  })

  test('WSP-04 a workshop day in a room at another location is refused', async () => {
    const w = await workshop(one, adminAtOne, teacherAtOne, { name: 'Hall only', days: [], tiers: [] })
    const startsAt = nextStart()
    const day = await call(`/api/v1/portal/admin/workshops/${w.id}/days`, adminAtOne.headers, {
      method: 'POST',
      body: {
        ord: 1,
        room_id: one.otherRoomId,
        starts_at: startsAt.toISOString(),
        ends_at: new Date(startsAt.getTime() + HOUR).toISOString(),
        capacity_online: 10,
      },
    })
    assert.equal(day.status, 400, day.text)
    assert.equal(day.body.error, 'room_location_mismatch')
    const days = await harness.db.select().from(schema.workshopDays).where(eq(schema.workshopDays.workshopId, w.id))
    assert.equal(days.length, 0)
  })

  test('WSP-23 a workshop day with no online, waitlist or buffer place is refused with a sentence, and nothing is written', async () => {
    const w = await workshop(one, adminAtOne, teacherAtOne, {
      name: 'Placeless day',
      days: [{ capacity: 10 }],
      tiers: [{ name: 'Full', price: '80.00', days: [0] }],
    })
    const none = { capacity_online: 0, capacity_waitlist: 0, capacity_buffer: 0 }
    const detailPath = `/api/v1/portal/admin/workshops/${w.id}`
    const stored = async () => {
      const res = await call(detailPath, adminAtOne.headers)
      assert.equal(res.status, 200, res.text)
      return res.body.days as { id: string; starts_at: string; ends_at: string; capacity_online: number }[]
    }
    const before = await stored()
    const startsAt = nextStart()

    const refusals = [
      await call(`${detailPath}/days`, adminAtOne.headers, {
        method: 'POST',
        body: {
          ord: 2,
          room_id: one.roomId,
          starts_at: startsAt.toISOString(),
          ends_at: new Date(startsAt.getTime() + HOUR).toISOString(),
          ...none,
        },
      }),
      await call(`${detailPath}/days/${w.dayIds[0]}`, adminAtOne.headers, { method: 'PATCH', body: none }),
      await call(`${detailPath}/schedule`, adminAtOne.headers, {
        method: 'PUT',
        body: {
          days: [
            { id: before[0]!.id, ref: 'kept', room_id: one.roomId, starts_at: before[0]!.starts_at, ends_at: before[0]!.ends_at, capacity_online: 10 },
            {
              ref: 'empty',
              room_id: one.roomId,
              starts_at: startsAt.toISOString(),
              ends_at: new Date(startsAt.getTime() + HOUR).toISOString(),
              ...none,
            },
          ],
          tiers: [{ id: w.tierIds[0], name: 'Full', regular_price_sgd: '80.00', day_refs: ['kept', 'empty'] }],
        },
      }),
    ]
    for (const res of refusals) {
      assert.equal(res.status, 400, res.text)
      assert.equal(res.body.error, 'capacity_required', res.text)
      assert.match(String(res.body.message), /at least one/i, `says why: ${res.text}`)
    }
    assert.deepEqual(await stored(), before, 'a refused day changes nothing')
  })

  test('WSP-05 each day of a three-day workshop is its own timetable tile, marked day N of 3', async () => {
    const w = await workshop(one, adminAtOne, teacherAtOne, {
      name: 'Three-day immersion',
      days: [{ capacity: 10 }, { capacity: 10 }, { capacity: 10 }],
      tiers: [{ name: 'Full', price: '300.00', days: [0, 1, 2] }],
    })
    const from = new Date(Date.now() + 29 * DAY).toISOString()
    const to = new Date(Date.now() + 60 * DAY).toISOString()
    const res = await call(
      `/api/v1/portal/admin/schedule?type=workshop&location_id=${one.locationId}&from=${from}&to=${to}`,
      adminAtOne.headers,
    )
    assert.equal(res.status, 200, res.text)
    const tiles = (res.body.entries as { kind: string; workshop_id: string; id: string; day_index: number; day_count: number }[])
      .filter(e => e.workshop_id === w.id)
    assert.equal(tiles.length, 3)
    assert.deepEqual(tiles.map(t => t.id).sort(), [...w.dayIds].sort())
    assert.deepEqual(tiles.map(t => t.day_index).sort(), [1, 2, 3])
    for (const t of tiles) {
      assert.equal(t.kind, 'workshop')
      assert.equal(t.day_count, 3)
    }
  })

  /* ── the member side ───────────────────────────────────────────────── */

  test("a member browses their studio's workshops, and never another studio's", async () => {
    const w = await workshop(one, adminAtOne, teacherAtOne, {
      name: 'Browsable retreat',
      days: [{ capacity: 10 }],
      tiers: [{ name: 'Full', price: '120.00', days: [0] }],
    })
    const ana = await member(one, 'Ana Browse')
    const list = await call('/api/v1/me/workshops', ana.headers)
    assert.equal(list.status, 200, list.text)
    assert.ok((list.body.workshops as { id: string }[]).some(x => x.id === w.id))
    const detail = await call(`/api/v1/me/workshops/${w.id}`, ana.headers)
    assert.equal(detail.status, 200, detail.text)
    assert.equal(detail.body.tiers[0].id, w.tierIds[0])

    const bo = await member(two, 'Bo Browse')
    const theirs = await call('/api/v1/me/workshops', bo.headers)
    assert.equal(theirs.status, 200, theirs.text)
    assert.ok(!(theirs.body.workshops as { id: string }[]).some(x => x.id === w.id))
    const peek = await call(`/api/v1/me/workshops/${w.id}`, bo.headers)
    assert.equal(peek.status, 404, peek.text)
  })

  test('WSP-32 a member opening a workshop by an id that is not one, or by one no workshop has, is answered 404 workshop_not_found', async () => {
    const ana = await member(one, 'Ana Typo')
    for (const id of ['not-a-uuid', '123', `${randomUUID()}x`, randomUUID()]) {
      const reply = await call(`/api/v1/me/workshops/${id}`, ana.headers)
      assert.deepEqual([reply.status, reply.body?.error], [404, 'workshop_not_found'], `${id}: ${reply.text}`)
    }
  })

  test('WSP-03 a workshop with no tier is not offered to members, and its last tier cannot be removed', async () => {
    const w = await workshop(one, adminAtOne, teacherAtOne, {
      name: 'Unpriced retreat',
      days: [{ capacity: 10 }],
      tiers: [],
    })
    const ana = await member(one, 'Ana Unpriced')
    const listed = async () =>
      ((await call('/api/v1/me/workshops', ana.headers)).body.workshops as { id: string }[]).some(x => x.id === w.id)
    assert.equal(await listed(), false, 'a workshop no one can buy is not in the catalogue')
    const peek = await call(`/api/v1/me/workshops/${w.id}`, ana.headers)
    assert.equal(peek.status, 404, peek.text)

    const tierAt = (name: string) =>
      call(`/api/v1/portal/admin/workshops/${w.id}/tiers`, adminAtOne.headers, {
        method: 'POST',
        body: { name, regular_price_sgd: '80.00', ord: 1, day_ids: [w.dayIds[0]] },
      })
    const first = await tierAt('Full')
    assert.equal(first.status, 201, first.text)
    assert.equal(await listed(), true, 'priced, it is on sale')

    const tiersPath = `/api/v1/portal/admin/workshops/${w.id}/tiers`
    const last = await call(`${tiersPath}/${first.body.id}`, adminAtOne.headers, { method: 'DELETE' })
    assert.equal(last.status, 409, last.text)
    assert.equal(last.body.error, 'workshop_tier_required')
    assert.equal((await call(tiersPath, adminAtOne.headers)).body.tiers.length, 1, 'the tier is still there')

    // With another tier in its place, the first one may go.
    const second = await tierAt('Replacement')
    assert.equal(second.status, 201, second.text)
    const gone = await call(`${tiersPath}/${first.body.id}`, adminAtOne.headers, { method: 'DELETE' })
    assert.equal(gone.status, 200, gone.text)
    assert.deepEqual(
      ((await call(tiersPath, adminAtOne.headers)).body.tiers as { id: string }[]).map(t => t.id),
      [second.body.id],
    )
  })

  test('WSP-20 a workshop save the API refuses changes none of its days or tiers, so saving it again adds nothing', async () => {
    const w = await workshop(one, adminAtOne, teacherAtOne, {
      name: 'Booked swap',
      days: [{ capacity: 10 }],
      tiers: [{ name: 'Free', price: '0.00', days: [0] }],
    })
    const ana = await member(one, 'Ana Booked Swap')
    assert.equal((await checkout(ana, w)).status, 201)

    const detailPath = `/api/v1/portal/admin/workshops/${w.id}`
    const stored = async () => {
      const res = await call(detailPath, adminAtOne.headers)
      assert.equal(res.status, 200, res.text)
      return {
        days: (res.body.days as { id: string }[]).map(d => d.id).sort(),
        tiers: (res.body.tiers as { id: string; name: string }[]).map(t => `${t.id} ${t.name}`).sort(),
      }
    }
    const before = await stored()
    const [day] = (await call(detailPath, adminAtOne.headers)).body.days as {
      id: string
      starts_at: string
      ends_at: string
    }[]
    const added = nextStart()
    const schedule = (tiers: object[]) =>
      call(`${detailPath}/schedule`, adminAtOne.headers, {
        method: 'PUT',
        body: {
          days: [
            { id: day!.id, ref: day!.id, room_id: one.roomId, starts_at: day!.starts_at, ends_at: day!.ends_at, capacity_online: 10 },
            {
              ref: 'added',
              room_id: one.roomId,
              starts_at: added.toISOString(),
              ends_at: new Date(added.getTime() + 2 * HOUR).toISOString(),
              capacity_online: 10,
            },
          ],
          tiers,
        },
      })
    const replacement = { name: 'Replacement', regular_price_sgd: '95.00', day_refs: [day!.id, 'added'] }

    for (const attempt of ['first', 'second']) {
      const refused = await schedule([replacement])
      assert.equal(refused.status, 409, refused.text)
      assert.equal(refused.body.error, 'workshop_tier_has_bookings')
      assert.deepEqual(await stored(), before, `the ${attempt} refused save wrote nothing`)
    }

    const none = await schedule([])
    assert.equal(none.status, 409, none.text)
    assert.equal(none.body.error, 'workshop_tier_required')
    assert.deepEqual(await stored(), before, 'a save with no tier wrote nothing')

    const kept = await schedule([{ id: w.tierIds[0], name: 'Free', regular_price_sgd: '0.00', day_refs: [day!.id] }, replacement])
    assert.equal(kept.status, 200, kept.text)
    const after = await stored()
    assert.equal(after.days.length, 2, 'the added day is saved once')
    assert.deepEqual(
      ((await call(detailPath, adminAtOne.headers)).body.tiers as { name: string }[]).map(t => t.name),
      ['Free', 'Replacement'],
    )
  })

  test('WSP-24 a workshop save refused for a booked tier or for leaving no tier says why in a sentence, and writes nothing', async () => {
    const w = await workshop(one, adminAtOne, teacherAtOne, {
      name: 'Refusal sentences',
      days: [{ capacity: 10 }],
      tiers: [{ name: 'Free', price: '0.00', days: [0] }],
    })
    const bea = await member(one, 'Bea Refusal Sentences')
    assert.equal((await checkout(bea, w)).status, 201)

    const detailPath = `/api/v1/portal/admin/workshops/${w.id}`
    const detail = await call(detailPath, adminAtOne.headers)
    const [day] = detail.body.days as { id: string; starts_at: string; ends_at: string }[]
    const tierIds = () =>
      call(detailPath, adminAtOne.headers).then(res => (res.body.tiers as { id: string }[]).map(t => t.id).sort())
    const before = await tierIds()
    const schedule = (tiers: object[]) =>
      call(`${detailPath}/schedule`, adminAtOne.headers, {
        method: 'PUT',
        body: {
          days: [{ id: day!.id, ref: day!.id, room_id: one.roomId, starts_at: day!.starts_at, ends_at: day!.ends_at, capacity_online: 10 }],
          tiers,
        },
      })

    const booked = await schedule([{ name: 'Replacement', regular_price_sgd: '95.00', day_refs: [day!.id] }])
    assert.equal(booked.status, 409, booked.text)
    assert.equal(booked.body.error, 'workshop_tier_has_bookings')
    assert.match(String(booked.body.message), /1 confirmed booking\b/, booked.text)

    const none = await schedule([])
    assert.equal(none.status, 409, none.text)
    assert.equal(none.body.error, 'workshop_tier_required')
    assert.match(String(none.body.message), /at least one tier/i, none.text)

    assert.deepEqual(await tierIds(), before, 'neither refused save changed a tier')
  })

  test('WSP-25 a tier with a sale still open on it, unpaid on a live payment page or part-paid, cannot be removed, and one left unpaid past its payment page can', async () => {
    const w = await workshop(one, adminAtOne, teacherAtOne, {
      name: 'Open sale tier',
      days: [{ capacity: 10 }],
      tiers: [
        { name: 'Full', price: '150.00', days: [0] },
        { name: 'Other', price: '90.00', days: [0] },
      ],
    })
    const cara = await member(one, 'Cara Open Sale')
    const started = await checkout(cara, w)
    assert.equal(started.status, 200, started.text)
    const [sale] = await harness.db
      .select({ id: schema.purchases.id })
      .from(schema.purchases)
      .where(and(eq(schema.purchases.clientId, cara.clientId), eq(schema.purchases.kind, 'workshop')))
    assert.ok(sale, 'the checkout opened a Purchase')

    const tiersPath = `/api/v1/portal/admin/workshops/${w.id}/tiers`
    const remove = () => call(`${tiersPath}/${w.tierIds[0]}`, adminAtOne.headers, { method: 'DELETE' })
    const tierIds = async () =>
      ((await call(tiersPath, adminAtOne.headers)).body.tiers as { id: string }[]).map(t => t.id).sort()
    const both = [...w.tierIds].sort()

    const unpaid = await remove()
    assert.equal(unpaid.status, 409, unpaid.text)
    assert.equal(unpaid.body.error, 'workshop_tier_has_open_purchases')
    assert.match(String(unpaid.body.message), /1 unfinished purchase\b/, unpaid.text)
    assert.deepEqual(await tierIds(), both, 'the tier on an unpaid sale is still there')

    await harness.db.execute(
      sql`UPDATE purchases SET created_at = now() - interval '3 days', part_paid_at = now() - interval '3 days', amount_paid_sgd = '50.00' WHERE id = ${sale!.id}`,
    )
    const partPaid = await remove()
    assert.equal(partPaid.status, 409, partPaid.text)
    assert.equal(partPaid.body.error, 'workshop_tier_has_open_purchases')
    assert.deepEqual(await tierIds(), both, 'the tier on a part-paid sale is still there')

    await harness.db.execute(
      sql`UPDATE purchases SET part_paid_at = null, amount_paid_sgd = '0.00' WHERE id = ${sale!.id}`,
    )
    const lapsed = await remove()
    assert.equal(lapsed.status, 200, lapsed.text)
    assert.deepEqual(await tierIds(), [w.tierIds[1]], 'a sale nobody can pay into any more holds no tier')
  })

  test('WSP-26 a sale started with its tier id in capitals holds the tier, and so does a sale whose tier is removed by its id in capitals', async () => {
    const w = await workshop(one, adminAtOne, teacherAtOne, {
      name: 'Capital tier',
      days: [{ capacity: 10 }],
      tiers: [
        { name: 'Full', price: '150.00', days: [0] },
        { name: 'Half', price: '90.00', days: [0] },
        { name: 'Other', price: '60.00', days: [0] },
      ],
    })
    const dee = await member(one, 'Dee Capital Tier')
    const started = await call('/api/v1/me/checkout/workshop', dee.headers, {
      method: 'POST',
      body: await billed(harness.app, dee.headers, { workshop_id: w.id, workshop_tier_id: w.tierIds[0]!.toUpperCase() }),
    })
    assert.equal(started.status, 200, started.text)
    const eve = await member(one, 'Eve Lower Tier')
    assert.equal((await checkout(eve, w, 1)).status, 200)

    const tiersPath = `/api/v1/portal/admin/workshops/${w.id}/tiers`
    const capitalSale = await call(`${tiersPath}/${w.tierIds[0]}`, adminAtOne.headers, { method: 'DELETE' })
    assert.equal(capitalSale.status, 409, capitalSale.text)
    assert.equal(capitalSale.body.error, 'workshop_tier_has_open_purchases')
    const capitalRemoval = await call(`${tiersPath}/${w.tierIds[1]!.toUpperCase()}`, adminAtOne.headers, { method: 'DELETE' })
    assert.equal(capitalRemoval.status, 409, capitalRemoval.text)
    assert.equal(capitalRemoval.body.error, 'workshop_tier_has_open_purchases')
    assert.deepEqual(
      ((await call(tiersPath, adminAtOne.headers)).body.tiers as { id: string }[]).map(t => t.id).sort(),
      [...w.tierIds].sort(),
      'both held tiers are still there',
    )
  })

  test("WSP-27 a payment made on a tier's payment page that lands after the tier was removed is recorded, given back once and its Purchase closed Abandoned, and the confirmation page says nothing was granted", async () => {
    const w = await workshop(one, adminAtOne, teacherAtOne, {
      name: 'Late payment tier',
      days: [{ capacity: 10 }],
      tiers: [
        { name: 'Full', price: '150.00', days: [0] },
        { name: 'Other', price: '90.00', days: [0] },
      ],
    })
    const eli = await member(one, 'Eli Late Payment')
    assert.equal((await checkout(eli, w)).status, 200)
    const params = lastSession()
    const [sale] = await workshopSalesOf(eli)
    await harness.db.execute(sql`UPDATE purchases SET created_at = now() - interval '25 hours' WHERE id = ${sale!.id}`)
    const removed = await call(`/api/v1/portal/admin/workshops/${w.id}/tiers/${w.tierIds[0]}`, adminAtOne.headers, {
      method: 'DELETE',
    })
    assert.equal(removed.status, 200, removed.text)

    const intent = `pi_${randomUUID()}`
    const asked = stripe.callsTo('refunds.create').length
    const delivered = await deliverPaid(paidSession(params, intent))
    assert.equal(delivered.status, 200, await delivered.text())

    assert.equal((await bookingsOf(eli, w)).length, 0, 'a place was booked on a removed tier')
    const [closed] = await workshopSalesOf(eli)
    assert.equal(closed!.status, 'abandoned')
    const [payment] = await harness.db
      .select()
      .from(schema.stripePayments)
      .where(eq(schema.stripePayments.paymentIntentId, intent))
    assert.ok(payment, 'the payment is recorded nowhere')
    assert.equal(payment.purchaseId, sale!.id)
    assert.ok(payment.refundRequestedAt, 'its return is on its way')
    assert.deepEqual(
      stripe.callsTo('refunds.create').slice(asked).map(c => (c.args[0] as { payment_intent: string }).payment_intent),
      [intent],
      'the payment, and only it, is given back',
    )

    stripe.reply('checkout.sessions.retrieve', () => paidSession(params, intent))
    const confirmation = await call('/api/v1/me/checkout/sync-session', eli.headers, {
      method: 'POST',
      body: { session_id: `cs_${intent}` },
    })
    assert.equal(confirmation.status, 200, confirmation.text)
    assert.equal(confirmation.body.status, 'abandoned')
    assert.equal(stripe.callsTo('refunds.create').length, asked + 1, 'the replay asked for it twice')
  })

  /** The intents asked back from the provider since its `from`th refund. */
  const givenBack = (from: number) =>
    stripe.callsTo('refunds.create').slice(from).map(c => (c.args[0] as { payment_intent: string }).payment_intent)

  test('WSP-42 members registering for the last free place at the same moment: one gets it and the rest are told it is full, a day shared with another tier included', async () => {
    const w = await workshop(one, adminAtOne, teacherAtOne, {
      name: 'Last free place',
      days: [{ capacity: 1 }, { capacity: 5 }],
      tiers: [
        { name: 'Both days', price: '0.00', days: [1, 0] },
        { name: 'Day one', price: '0.00', days: [0] },
      ],
    })
    const members: Member[] = []
    for (const name of ['Ona', 'Oto', 'Ori', 'Oki']) members.push(await member(one, `${name} Last Place`))

    // No booking can be written until every one of them is waiting, so none sees another's.
    const registering = await harness.db.transaction(async tx => {
      await tx.execute(sql`LOCK TABLE bookings IN SHARE MODE`)
      let answered = false
      const all = Promise.all(members.map((who, i) => checkout(who, w, i % 2))).finally(() => (answered = true))
      await untilQueued(() => answered, 'the registrations', { waiting: members.length, on: tx })
      return { all }
    })
    const answers = await registering.all
    assert.deepEqual(answers.map(a => a.status).sort(), [201, 409, 409, 409], answers.map(a => a.text).join(' / '))
    for (const a of answers) if (a.status === 409) assert.equal(a.body.error, 'workshop_full')

    const places = await Promise.all(members.map(who => bookingsOf(who, w)))
    assert.equal(places.flat().length, 1)
    const sales = await Promise.all(members.map(who => workshopSalesOf(who)))
    assert.equal(sales.flat().length, 1, 'a refused registration opens no Purchase')
  })

  test('WSP-43 two members who paid for the last place at once: one is booked, and the other is given their money back once with their Purchase closed Abandoned', async () => {
    const w = await workshop(one, adminAtOne, teacherAtOne, {
      name: 'Last paid place',
      days: [{ capacity: 1 }],
      tiers: [{ name: 'Full', price: '150.00', days: [0] }],
    })
    const buyers = []
    for (const name of ['Pia Last Paid', 'Poe Last Paid']) {
      const who = await member(one, name)
      assert.equal((await checkout(who, w)).status, 200)
      const intent = `pi_${randomUUID()}`
      buyers.push({ who, intent, session: paidSession(lastSession(), intent) })
    }
    const asked = stripe.callsTo('refunds.create').length
    const delivered = await Promise.all(buyers.map(b => deliverPaid(b.session)))
    for (const res of delivered) assert.equal(res.status, 200, await res.text())

    const places = await Promise.all(buyers.map(b => bookingsOf(b.who, w)))
    assert.deepEqual(places.map(p => p.length).sort(), [0, 1], 'one place, one booking')
    const loser = buyers[places[0]!.length === 0 ? 0 : 1]!
    const winner = buyers.find(b => b !== loser)!
    assert.equal((await workshopSalesOf(winner.who))[0]!.status, 'paid')
    assert.equal((await workshopSalesOf(loser.who))[0]!.status, 'abandoned')
    assert.deepEqual(givenBack(asked), [loser.intent])

    // The provider delivering both again changes nothing.
    for (const b of buyers) assert.equal((await deliverPaid(b.session)).status, 200)
    assert.deepEqual(givenBack(asked), [loser.intent])
    assert.equal((await bookingsOf(winner.who, w)).length, 1)
    assert.equal((await bookingsOf(loser.who, w)).length, 0)
  })

  test('WSP-43 a payment that lands after the workshop filled books no place, is recorded and given back, and the confirmation page says nothing was granted', async () => {
    const w = await workshop(one, adminAtOne, teacherAtOne, {
      name: 'Filled while paying',
      days: [{ capacity: 1 }],
      tiers: [
        { name: 'Full', price: '150.00', days: [0] },
        { name: 'Free', price: '0.00', days: [0] },
      ],
    })
    const late = await member(one, 'Quin Late Payer')
    assert.equal((await checkout(late, w)).status, 200)
    const intent = `pi_${randomUUID()}`
    const session = paidSession(lastSession(), intent)
    assert.equal((await checkout(await member(one, 'Quy Took It'), w, 1)).status, 201)

    const asked = stripe.callsTo('refunds.create').length
    const delivered = await deliverPaid(session)
    assert.equal(delivered.status, 200, await delivered.text())
    assert.equal((await bookingsOf(late, w)).length, 0)
    assert.deepEqual(givenBack(asked), [intent])
    const [payment] = await harness.db
      .select()
      .from(schema.stripePayments)
      .where(eq(schema.stripePayments.paymentIntentId, intent))
    assert.ok(payment?.refundRequestedAt, 'the payment is recorded and its return is on its way')

    stripe.reply('checkout.sessions.retrieve', () => session)
    const confirmation = await call('/api/v1/me/checkout/sync-session', late.headers, {
      method: 'POST',
      body: { session_id: session.id },
    })
    assert.equal(confirmation.body.status, 'abandoned', confirmation.text)
    assert.deepEqual(givenBack(asked), [intent], 'the replay did not ask again')
  })

  test('WSP-46 a member whose paid place was gone is emailed once that their money is back, however often the provider delivers the payment or its refund', async () => {
    const w = await workshop(one, adminAtOne, teacherAtOne, {
      name: 'Filled and told',
      days: [{ capacity: 1 }],
      tiers: [
        { name: 'Full', price: '150.00', days: [0] },
        { name: 'Free', price: '0.00', days: [0] },
      ],
    })
    const late = await member(one, 'Rae Told')
    assert.equal((await checkout(late, w)).status, 200)
    const intent = `pi_${randomUUID()}`
    const session = paidSession(lastSession(), intent)
    assert.equal((await checkout(await member(one, 'Roy Took It'), w, 1)).status, 201)

    const mailed = () =>
      harness.db
        .select()
        .from(schema.emailLog)
        .where(eq(schema.emailLog.recipientEmail, emailFor(`Rae Told-${one.slug}`)))

    // The provider refusing the refund fails the delivery, which leaves nothing behind and mails nobody.
    stripe.reply('refunds.create', () => {
      throw new Error('the provider is down')
    })
    assert.equal((await deliverPaid(session)).status, 500)
    assert.deepEqual(await mailed(), [])
    stripe.reply('refunds.create', () => ({ id: `re_${randomUUID()}` }))

    const both = await Promise.all([deliverPaid(session), deliverPaid(session)])
    assert.deepEqual(both.map(r => r.status), [200, 200])
    const [told, ...more] = await mailed()
    assert.deepEqual(more, [], 'one email')
    assert.equal(told!.templateSlug, 'purchase_refunded')
    assert.match(told!.bodyRendered, /S\$150\.00/)
    assert.match(told!.bodyRendered, /Filled and told/)

    assert.equal((await deliverPaid(session)).status, 200)
    const refunded = await harness.app.request(stripeWebhookPath(one.slug), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'stripe-signature': GOOD_SIGNATURE },
      body: JSON.stringify({
        id: `evt_${randomUUID()}`,
        type: 'charge.refunded',
        data: {
          object: { id: `ch_${intent}`, payment_intent: intent, amount: 15000, amount_captured: 15000, amount_refunded: 15000, metadata: { tenant_id: one.id } },
        },
      }),
    })
    assert.equal(refunded.status, 200, await refunded.text())
    assert.equal((await mailed()).length, 1, 'still one email')
  })

  /** How many times the member was told their money is back. */
  const toldMoneyIsBack = async (name: string) =>
    (
      await harness.db
        .select()
        .from(schema.emailLog)
        .where(and(eq(schema.emailLog.recipientEmail, emailFor(`${name}-${one.slug}`)), eq(schema.emailLog.templateSlug, 'purchase_refunded')))
    ).length

  const cancelIt = async (w: Workshop) => {
    const cancelled = await call(`/api/v1/portal/admin/workshops/${w.id}/cancel`, adminAtOne.headers, { method: 'POST' })
    assert.equal(cancelled.status, 200, cancelled.text)
  }

  test('WSP-63 a payment that lands after the workshop was cancelled books no place, and every card paid on it is given back once with one email', async () => {
    const w = await workshop(one, adminAtOne, teacherAtOne, {
      name: 'Cancelled while paying',
      days: [{ capacity: 10 }],
      tiers: [{ name: 'Full', price: '150.00', days: [0] }],
    })
    const late = await member(one, 'Val Cancelled On')
    assert.equal((await checkout(late, w)).status, 200)
    const first = `pi_${randomUUID()}`
    assert.equal((await deliverPaid({ ...paidSession(lastSession(), first), amount_total: 5000 })).status, 200)
    const [sale] = await workshopSalesOf(late)
    const resumed = await call(`/api/v1/me/purchases/${sale!.id}/resume`, late.headers, { method: 'POST', body: {} })
    assert.equal(resumed.status, 200, resumed.text)
    const second = `pi_${randomUUID()}`
    const rest = { ...paidSession(lastSession(), second), amount_total: 10000 }

    await cancelIt(w)

    const asked = stripe.callsTo('refunds.create').length
    const delivered = await deliverPaid(rest)
    assert.equal(delivered.status, 200, await delivered.text())
    assert.deepEqual((await bookingsOf(late, w)).map(b => b.state), [], 'a place was booked on a cancelled workshop')
    assert.equal((await workshopSalesOf(late))[0]!.status, 'abandoned')
    assert.deepEqual(givenBack(asked).sort(), [first, second].sort(), 'both cards go back')

    assert.equal((await deliverPaid(rest)).status, 200)
    assert.equal(givenBack(asked).length, 2, 'the redelivery asked again')
    assert.equal(await toldMoneyIsBack('Val Cancelled On'), 1)
  })

  test('WSP-63 a place booked before the workshop was cancelled is left as the cancel left it when its payment is delivered again', async () => {
    const w = await workshop(one, adminAtOne, teacherAtOne, {
      name: 'Cancelled after paying',
      days: [{ capacity: 10 }],
      tiers: [{ name: 'Full', price: '150.00', days: [0] }],
    })
    const who = await member(one, 'Vic Booked First')
    assert.equal((await checkout(who, w)).status, 200)
    const session = paidSession(lastSession(), `pi_${randomUUID()}`)
    assert.equal((await deliverPaid(session)).status, 200)
    await cancelIt(w)

    const asked = stripe.callsTo('refunds.create').length
    assert.equal((await deliverPaid(session)).status, 200)
    assert.deepEqual((await bookingsOf(who, w)).map(b => b.state), ['cancelled'])
    assert.equal((await workshopSalesOf(who))[0]!.status, 'paid', 'the studio decides that Refund, one member at a time')
    assert.deepEqual(givenBack(asked), [])
  })

  test('WSP-63 a payment that lands after the workshop ended still books the place it paid for', async () => {
    const w = await workshop(one, adminAtOne, teacherAtOne, {
      name: 'Ended while paying',
      days: [{ capacity: 10 }],
      tiers: [{ name: 'Full', price: '150.00', days: [0] }],
    })
    const who = await member(one, 'Viv Ended On')
    assert.equal((await checkout(who, w)).status, 200)
    const session = paidSession(lastSession(), `pi_${randomUUID()}`)
    const [day] = await harness.db.select().from(schema.workshopDays).where(eq(schema.workshopDays.workshopId, w.id))
    harness.clock.set(new Date(day!.endsAt.getTime() + HOUR))
    try {
      assert.equal((await deliverPaid(session)).status, 200)
    } finally {
      harness.clock.reset()
    }
    assert.deepEqual((await bookingsOf(who, w)).map(b => b.state), ['confirmed'])
  })

  test('WSP-64 the rest of a part-paid place in a cancelled workshop cannot be paid: the member is told why, and no payment page is made', async () => {
    const w = await workshop(one, adminAtOne, teacherAtOne, {
      name: 'Cancelled part paid',
      days: [{ capacity: 10 }],
      tiers: [{ name: 'Full', price: '150.00', days: [0] }],
    })
    const who = await member(one, 'Wyn Part Paid')
    assert.equal((await checkout(who, w)).status, 200)
    assert.equal((await deliverPaid({ ...paidSession(lastSession(), `pi_${randomUUID()}`), amount_total: 5000 })).status, 200)
    const [sale] = await workshopSalesOf(who)
    await cancelIt(w)

    const pages = stripe.callsTo('checkout.sessions.create').length
    const resumed = await call(`/api/v1/me/purchases/${sale!.id}/resume`, who.headers, { method: 'POST', body: {} })
    assert.equal(resumed.status, 400, resumed.text)
    assert.equal(resumed.body.error, 'workshop_not_active')
    assert.match(String(resumed.body.message), /cancelled/)
    assert.equal(stripe.callsTo('checkout.sessions.create').length, pages, 'a payment page was made')
  })

  test('WSP-65 a member who pays two checkouts for one workshop holds one place, and the second payment is given back once with one email', async () => {
    const w = await workshop(one, adminAtOne, teacherAtOne, {
      name: 'Paid twice',
      days: [{ capacity: 10 }],
      tiers: [
        { name: 'Full', price: '150.00', days: [0] },
        { name: 'Half', price: '90.00', days: [0] },
      ],
    })
    for (const [name, together] of [['Xan One By One', false], ['Xia At Once', true]] as const) {
      const who = await member(one, name)
      const paid = []
      for (const tier of [0, 1]) {
        assert.equal((await checkout(who, w, tier)).status, 200)
        const intent = `pi_${randomUUID()}`
        paid.push({ intent, session: paidSession(lastSession(), intent) })
      }
      const asked = stripe.callsTo('refunds.create').length
      const delivered = together
        ? await Promise.all(paid.map(p => deliverPaid(p.session)))
        : [await deliverPaid(paid[0]!.session), await deliverPaid(paid[1]!.session)]
      for (const res of delivered) assert.equal(res.status, 200, await res.text())

      const places = await bookingsOf(who, w)
      assert.equal(places.length, 1, `${name}: one member, one place`)
      const sales = await workshopSalesOf(who)
      assert.deepEqual(sales.map(s => s.status).sort(), ['abandoned', 'paid'])
      assert.equal(sales.find(s => s.status === 'paid')!.id, places[0]!.purchaseId)
      assert.equal(givenBack(asked).length, 1, `${name}: one payment goes back`)

      for (const p of paid) assert.equal((await deliverPaid(p.session)).status, 200)
      assert.equal(givenBack(asked).length, 1, `${name}: a redelivery asked again`)
      assert.equal((await bookingsOf(who, w)).length, 1)
      assert.equal(await toldMoneyIsBack(name), 1)
    }
  })

  test('WSP-47 a free place and a paid place bought with one promo code at the same moment are both booked', async () => {
    const w = await workshop(one, adminAtOne, teacherAtOne, {
      name: 'One code two places',
      days: [{ capacity: 5 }],
      tiers: [
        { name: 'Full', price: '150.00', days: [0] },
        { name: 'Short', price: '50.00', days: [0] },
      ],
    })
    const made = await call('/api/v1/portal/admin/promo-codes', adminAtOne.headers, {
      method: 'POST',
      body: { code: `W${run}`.toUpperCase(), label: `S$50 off ${run}`, kind: 'amount', amount_off_sgd: '50.00', applies_to_all: true, max_redemptions: 5 },
    })
    assert.equal(made.status, 201, made.text)
    const buy = async (who: Member, tier: number) =>
      call('/api/v1/me/checkout/workshop', who.headers, {
        method: 'POST',
        body: await billed(harness.app, who.headers, {
          workshop_id: w.id,
          workshop_tier_id: w.tierIds[tier],
          promo_code: made.body.code,
        }),
      })
    const payer = await member(one, 'Sam Pays')
    const free = await member(one, 'Sia Free')
    assert.equal((await buy(payer, 0)).status, 200)
    const session = paidSession(lastSession(), `pi_${randomUUID()}`)

    // The paid place holds the day and is stopped short of writing its booking, until
    // the free one has the code and waits for the day.
    const racing = await harness.db.transaction(async tx => {
      await tx.execute(sql`LOCK TABLE bookings IN SHARE MODE`)
      let answered = false
      const done = () => (answered = true)
      const paid = Promise.resolve(deliverPaid(session)).finally(done)
      await untilQueued(() => answered, 'the paid place', { on: tx })
      const registered = buy(free, 1).finally(done)
      await untilQueued(() => answered, 'the free place', { waiting: 2, on: tx })
      return { paid, registered }
    })
    const [paid, registered] = await Promise.all([racing.paid, racing.registered])
    assert.deepEqual([paid.status, registered.status], [200, 201], `${await paid.text()} / ${registered.text}`)
    assert.equal((await bookingsOf(payer, w)).length, 1)
    assert.equal((await bookingsOf(free, w)).length, 1)
  })

  test('PRM-29 of members after the last place on a promo code at the same moment, one gets it and the rest are told it is fully claimed', async () => {
    const w = await workshop(one, adminAtOne, teacherAtOne, {
      name: 'Last use of a code',
      days: [{ capacity: 10 }],
      tiers: [{ name: 'Full', price: '150.00', days: [0] }],
    })
    const made = await call('/api/v1/portal/admin/promo-codes', adminAtOne.headers, {
      method: 'POST',
      body: { code: `L${run}`.toUpperCase(), label: `Last one ${run}`, kind: 'amount', amount_off_sgd: '50.00', applies_to_all: true, max_redemptions: 1 },
    })
    assert.equal(made.status, 201, made.text)
    const members: Member[] = []
    for (const name of ['Una', 'Uri', 'Ugo']) members.push(await member(one, `${name} Last Code`))

    // Nobody is let at the code until all of them wait for it.
    const racing = await harness.db.transaction(async tx => {
      await tx.execute(sql`SELECT id FROM promo_codes WHERE id = ${made.body.id} FOR UPDATE`)
      let answered = false
      const all = Promise.all(
        members.map(async who =>
          call('/api/v1/me/checkout/workshop', who.headers, {
            method: 'POST',
            body: await billed(harness.app, who.headers, { workshop_id: w.id, workshop_tier_id: w.tierIds[0], promo_code: made.body.code }),
          }),
        ),
      ).finally(() => (answered = true))
      await untilQueued(() => answered, 'the checkouts', { waiting: members.length, on: tx })
      return { all }
    })
    const answers = await racing.all
    assert.deepEqual(answers.map(a => a.status).sort(), [200, 400, 400], answers.map(a => a.text).join(' / '))
    for (const a of answers) if (a.status === 400) assert.equal(a.body.reason, 'fully_claimed', a.text)
    const held = await harness.db
      .select()
      .from(schema.promoCodeRedemptions)
      .where(eq(schema.promoCodeRedemptions.promoCodeId, made.body.id))
    assert.equal(held.length, 1)
  })

  test('WSP-48 the provider is never asked anything while a paid place holds its workshop day', async () => {
    const w = await workshop(one, adminAtOne, teacherAtOne, {
      name: 'Slow provider',
      days: [{ capacity: 5 }],
      tiers: [{ name: 'Full', price: '150.00', days: [0] }],
    })
    const who = await member(one, 'Tam Waits')
    assert.equal((await checkout(who, w)).status, 200)
    const intent = `pi_${randomUUID()}`
    const charge = (id: unknown) => ({
      id,
      latest_charge: { id: `ch_${String(id)}`, receipt_url: `https://pay.stripe.test/${String(id)}`, payment_method_details: { type: 'paynow' } },
    })
    let asked = 0
    let held = 0
    stripe.reply('paymentIntents.retrieve', async (id: unknown) => {
      asked++
      // Another booking on the day takes this lock first: is it free while the provider answers?
      await harness.db
        .transaction(tx => tx.execute(sql`SELECT id FROM workshop_days WHERE id = ${w.dayIds[0]} FOR NO KEY UPDATE NOWAIT`))
        .catch(() => held++)
      return charge(id)
    })
    try {
      const delivered = await deliverPaid(paidSession(lastSession(), intent))
      assert.equal(delivered.status, 200, await delivered.text())
    } finally {
      stripe.reply('paymentIntents.retrieve', (id: unknown) => ({ id, latest_charge: { id: `ch_${String(id)}`, receipt_url: null } }))
    }
    assert.ok(asked > 0, 'the charge was read')
    assert.equal(held, 0, 'the day was held while the provider was asked')

    assert.equal((await bookingsOf(who, w)).length, 1)
    const [payment] = await harness.db
      .select()
      .from(schema.stripePayments)
      .where(eq(schema.stripePayments.paymentIntentId, intent))
    assert.equal(payment!.receiptUrl, `https://pay.stripe.test/${intent}`)
    assert.equal(payment!.method, 'paynow')
  })

  test('WSP-44 a workshop description is cleaned when it is saved, and one stored before is cleaned wherever it is read', async () => {
    const w = await workshop(one, adminAtOne, teacherAtOne, {
      name: 'Described retreat',
      days: [{ capacity: 5 }],
      tiers: [{ name: 'Full', price: '20.00', days: [0] }],
    })
    const path = `/api/v1/portal/admin/workshops/${w.id}`
    const stored = async () => {
      const [row] = await harness.db.select().from(schema.workshops).where(eq(schema.workshops.id, w.id))
      return row!.descriptionHtml
    }
    const typed = '<p onclick="x()">Breathe <strong>deep</strong></p><script>x()</script>'
    const clean = '<p>Breathe <strong>deep</strong></p>'

    const saved = await call(path, adminAtOne.headers, { method: 'PATCH', body: { description_html: typed } })
    assert.equal(saved.status, 200, saved.text)
    assert.equal(saved.body.description_html, clean)
    assert.equal(await stored(), clean)
    const made = await call('/api/v1/portal/admin/workshops', adminAtOne.headers, {
      method: 'POST',
      body: { name: `Described anew ${run}`, location_id: one.locationId, main_instructor_id: teacherAtOne.staffId, description_html: typed },
    })
    assert.equal(made.status, 201, made.text)
    assert.equal(made.body.description_html, clean)

    // A row from before the rule, or from an archive.
    await harness.db.update(schema.workshops).set({ descriptionHtml: typed }).where(eq(schema.workshops.id, w.id))
    const ana = await member(one, 'Ana Reader')
    const inList = (body: { workshops: { id: string }[] }) => body.workshops.find(x => x.id === w.id)
    const reads = {
      'the member page': (await call(`/api/v1/me/workshops/${w.id}`, ana.headers)).body,
      'the member list': inList((await call('/api/v1/me/workshops', ana.headers)).body),
      'the admin page': (await call(path, adminAtOne.headers)).body,
      'the admin list': inList((await call('/api/v1/portal/admin/workshops', adminAtOne.headers)).body),
    }
    for (const [where, body] of Object.entries(reads)) {
      const html = body.description_html ?? body.workshop?.description_html
      assert.equal(html, clean, where)
    }
  })

  test('WSP-28 a tier removal and a checkout for that tier at the same moment take turns: a removal mid-checkout waits and is refused for the new sale, and a checkout mid-removal waits and finds no tier', async () => {
    const w = await workshop(one, adminAtOne, teacherAtOne, {
      name: 'Racing tier',
      days: [{ capacity: 10 }],
      tiers: [
        { name: 'Full', price: '150.00', days: [0] },
        { name: 'Other', price: '90.00', days: [0] },
      ],
    })
    const tiersPath = `/api/v1/portal/admin/workshops/${w.id}/tiers`
    const tierIds = async () =>
      ((await call(tiersPath, adminAtOne.headers)).body.tiers as { id: string }[]).map(t => t.id).sort()

    const fay = await member(one, 'Fay Mid Checkout')
    let reach!: () => void
    let release!: () => void
    const reached = new Promise<void>(resolve => (reach = resolve))
    const released = new Promise<void>(resolve => (release = resolve))
    stripe.reply('checkout.sessions.create', async () => {
      reach()
      await released
      return newSession()
    })
    try {
      const paying = checkout(fay, w)
      await reached
      let answered = false
      const removing = call(`${tiersPath}/${w.tierIds[0]}`, adminAtOne.headers, { method: 'DELETE' }).finally(
        () => (answered = true),
      )
      await untilQueued(() => answered, 'the removal')
      release()
      assert.equal((await paying).status, 200)
      const removal = await removing
      assert.equal(removal.status, 409, removal.text)
      assert.equal(removal.body.error, 'workshop_tier_has_open_purchases')
      assert.deepEqual(await tierIds(), [...w.tierIds].sort(), 'the tier on the sale made mid-removal is still there')
    } finally {
      release()
      stripe.reply('checkout.sessions.create', newSession)
    }

    const gus = await member(one, 'Gus Mid Removal')
    const { withTenant } = await import('../db')
    const tiersSvc = await import('../services/workshops/tiers')
    let letGo!: () => void
    const held = new Promise<void>(resolve => (letGo = resolve))
    let removed!: () => void
    const tierGone = new Promise<void>(resolve => (removed = resolve))
    const removal = withTenant(one.id, async () => {
      await tiersSvc.deleteTier(one.id, w.id, w.tierIds[1]!)
      removed()
      await held
    })
    try {
      await Promise.race([tierGone, removal])
      let answered = false
      const buying = checkout(gus, w, 1).finally(() => (answered = true))
      await untilQueued(() => answered, 'the checkout')
      letGo()
      await removal
      const bought = await buying
      assert.equal(bought.status, 404, bought.text)
      assert.equal(bought.body.error, 'workshop_tier_not_found')
      assert.equal((await workshopSalesOf(gus)).length, 0, 'a sale was opened on a removed tier')
    } finally {
      letGo()
      await removal.catch(() => undefined)
    }
  })

  test('WSP-29 a tier whose only bookings were cancelled cannot be removed, and the refusal says why in a sentence', async () => {
    const w = await workshop(one, adminAtOne, teacherAtOne, {
      name: 'Cancelled history tier',
      days: [{ capacity: 10 }],
      tiers: [
        { name: 'Free', price: '0.00', days: [0] },
        { name: 'Other', price: '90.00', days: [0] },
      ],
    })
    const hal = await member(one, 'Hal Cancelled')
    assert.equal((await checkout(hal, w)).status, 201)
    await harness.db.execute(sql`UPDATE bookings SET state = 'cancelled', cancelled_at = now() WHERE client_id = ${hal.clientId}`)

    const tiersPath = `/api/v1/portal/admin/workshops/${w.id}/tiers`
    const refused = await call(`${tiersPath}/${w.tierIds[0]}`, adminAtOne.headers, { method: 'DELETE' })
    assert.equal(refused.status, 409, refused.text)
    assert.equal(refused.body.error, 'workshop_tier_has_booking_history')
    assert.match(String(refused.body.message), /1 cancelled or no-show booking\b/, refused.text)
    assert.deepEqual(
      ((await call(tiersPath, adminAtOne.headers)).body.tiers as { id: string }[]).map(t => t.id).sort(),
      [...w.tierIds].sort(),
    )
  })

  test('WSP-30 a workshop save that removes a tier with an unpaid sale is refused, saying the hold clears within a day, and writes nothing until the payment page has closed', async () => {
    const w = await workshop(one, adminAtOne, teacherAtOne, {
      name: 'Save held tier',
      days: [{ capacity: 10 }],
      tiers: [
        { name: 'Full', price: '150.00', days: [0] },
        { name: 'Other', price: '90.00', days: [0] },
      ],
    })
    const ivy = await member(one, 'Ivy Save Held')
    assert.equal((await checkout(ivy, w)).status, 200)
    const [sale] = await workshopSalesOf(ivy)

    const detailPath = `/api/v1/portal/admin/workshops/${w.id}`
    const detail = async () => {
      const res = await call(detailPath, adminAtOne.headers)
      assert.equal(res.status, 200, res.text)
      return res.body as { days: { id: string; starts_at: string; ends_at: string; capacity_online: number }[]; tiers: { id: string }[] }
    }
    const [day] = (await detail()).days
    const save = () =>
      call(`${detailPath}/schedule`, adminAtOne.headers, {
        method: 'PUT',
        body: {
          days: [{ id: day!.id, ref: day!.id, room_id: one.roomId, starts_at: day!.starts_at, ends_at: day!.ends_at, capacity_online: 12 }],
          tiers: [{ id: w.tierIds[1], name: 'Other', regular_price_sgd: '90.00', day_refs: [day!.id] }],
        },
      })

    const opened = sale!.createdAt.getTime()
    try {
      harness.clock.set(new Date(opened + DAY - 60_000))
      const refused = await save()
      assert.equal(refused.status, 409, refused.text)
      assert.equal(refused.body.error, 'workshop_tier_has_open_purchases')
      assert.match(String(refused.body.message), /1 unfinished purchase\b/, refused.text)
      assert.match(String(refused.body.message), /within a day/, refused.text)
      const unchanged = await detail()
      assert.equal(unchanged.days[0]!.capacity_online, 10, 'the refused save edited the day')
      assert.deepEqual(unchanged.tiers.map(t => t.id).sort(), [...w.tierIds].sort())

      harness.clock.set(new Date(opened + DAY + 60_000))
      const saved = await save()
      assert.equal(saved.status, 200, saved.text)
      const after = await detail()
      assert.equal(after.days[0]!.capacity_online, 12)
      assert.deepEqual(after.tiers.map(t => t.id), [w.tierIds[1]])
    } finally {
      harness.clock.reset()
    }
  })

  type SavedWorkshop = {
    days: { id: string; starts_at: string; ends_at: string; capacity_online: number }[]
    tiers: { id: string; name: string; regular_price_sgd: string; day_ids: string[] }[]
  }

  const detailOf = async (w: Workshop): Promise<SavedWorkshop> => {
    const res = await call(`/api/v1/portal/admin/workshops/${w.id}`, adminAtOne.headers)
    assert.equal(res.status, 200, res.text)
    return res.body as SavedWorkshop
  }

  /** The editor's save of the days and tiers as they stand, with `change` made to the body first. */
  const resave = async (w: Workshop, change: (body: { days: any[]; tiers: any[] }) => void) => {
    const { days, tiers } = await detailOf(w)
    const body = {
      days: days.map(d => ({
        id: d.id,
        ref: d.id,
        room_id: one.roomId,
        starts_at: d.starts_at,
        ends_at: d.ends_at,
        capacity_online: d.capacity_online,
      })),
      tiers: tiers.map(t => ({ id: t.id, name: t.name, regular_price_sgd: t.regular_price_sgd, day_refs: t.day_ids })),
    }
    change(body)
    return call(`/api/v1/portal/admin/workshops/${w.id}/schedule`, adminAtOne.headers, { method: 'PUT', body })
  }

  const daysOfTier = async (w: Workshop, tier = 0) =>
    (await detailOf(w)).tiers.find(t => t.id === w.tierIds[tier])!.day_ids.slice().sort()

  test('WSP-56 a day cannot be taken off a tier with a confirmed booking, alone or by a workshop save, and the refusal says why; adding a day or sending the same days still saves', async () => {
    const w = await workshop(one, adminAtOne, teacherAtOne, {
      name: 'Booked days tier',
      days: [{ capacity: 10 }, { capacity: 10 }, { capacity: 10 }],
      tiers: [{ name: 'Free', price: '0.00', days: [0, 1] }],
    })
    const [first, second, third] = w.dayIds as [string, string, string]
    const ola = await member(one, 'Ola Booked Days')
    assert.equal((await checkout(ola, w)).status, 201)
    const tierPath = `/api/v1/portal/admin/workshops/${w.id}/tiers/${w.tierIds[0]}`
    const patch = (day_ids: string[]) =>
      call(tierPath, adminAtOne.headers, { method: 'PATCH', body: { name: 'Free', day_ids } })

    const alone = await patch([first])
    assert.equal(alone.status, 409, alone.text)
    assert.equal(alone.body.error, 'workshop_tier_has_bookings')
    assert.equal(alone.body.bookings, 1)
    assert.match(String(alone.body.message), /1 confirmed booking\b.*day/, alone.text)
    assert.deepEqual(await daysOfTier(w), [first, second].sort())

    const swapped = await resave(w, body => (body.tiers[0].day_refs = [first, third]))
    assert.equal(swapped.status, 409, swapped.text)
    assert.equal(swapped.body.error, 'workshop_tier_has_bookings')
    assert.deepEqual(await daysOfTier(w), [first, second].sort())

    const same = await patch([second.toUpperCase(), first])
    assert.equal(same.status, 200, same.text)
    const added = await patch([first, second, third])
    assert.equal(added.status, 200, added.text)
    assert.deepEqual(await daysOfTier(w), [first, second, third].sort())
    const resaved = await resave(w, () => undefined)
    assert.equal(resaved.status, 200, resaved.text)
  })

  test('WSP-57 a day cannot be taken off a tier while a member is buying it: the edit waits for the checkout and is refused for the new sale, until the payment page has closed', async () => {
    const w = await workshop(one, adminAtOne, teacherAtOne, {
      name: 'Bought days tier',
      days: [{ capacity: 10 }, { capacity: 10 }],
      tiers: [{ name: 'Full', price: '150.00', days: [0, 1] }],
    })
    const pia = await member(one, 'Pia Buying Days')
    const removeDay = () =>
      call(`/api/v1/portal/admin/workshops/${w.id}/tiers/${w.tierIds[0]}`, adminAtOne.headers, {
        method: 'PATCH',
        body: { name: 'Full', day_ids: [w.dayIds[0]] },
      })
    let reach!: () => void
    let release!: () => void
    const reached = new Promise<void>(resolve => (reach = resolve))
    const released = new Promise<void>(resolve => (release = resolve))
    stripe.reply('checkout.sessions.create', async () => {
      reach()
      await released
      return newSession()
    })
    try {
      const paying = checkout(pia, w)
      await reached
      let answered = false
      const removing = removeDay().finally(() => (answered = true))
      await untilQueued(() => answered, 'the edit')
      release()
      assert.equal((await paying).status, 200)
      const refused = await removing
      assert.equal(refused.status, 409, refused.text)
      assert.equal(refused.body.error, 'workshop_tier_has_open_purchases')
      assert.match(String(refused.body.message), /1 unfinished purchase\b.*day/, refused.text)
      assert.deepEqual(await daysOfTier(w), [...w.dayIds].sort())
    } finally {
      release()
      stripe.reply('checkout.sessions.create', newSession)
    }

    const [sale] = await workshopSalesOf(pia)
    await harness.db.execute(sql`UPDATE purchases SET created_at = now() - interval '25 hours' WHERE id = ${sale!.id}`)
    const lapsed = await removeDay()
    assert.equal(lapsed.status, 200, lapsed.text)
    assert.deepEqual(await daysOfTier(w), [w.dayIds[0]])
  })

  test('WSP-71 a day of a tier a member may still pay for cannot be deleted, on its own or by a workshop save, and a checkout under way is waited for', async () => {
    const w = await workshop(one, adminAtOne, teacherAtOne, {
      name: 'Deleted days tier',
      days: [{ capacity: 10 }, { capacity: 10 }, { capacity: 10 }],
      tiers: [{ name: 'Full', price: '150.00', days: [0, 1] }],
    })
    const [first, second, third] = w.dayIds as [string, string, string]
    const deleteDay = (id: string) =>
      call(`/api/v1/portal/admin/workshops/${w.id}/days/${id}`, adminAtOne.headers, { method: 'DELETE' })
    const refusedForSale = (res: Awaited<ReturnType<typeof deleteDay>>) => {
      assert.equal(res.status, 409, res.text)
      assert.equal(res.body.error, 'workshop_tier_has_open_purchases')
      assert.match(String(res.body.message), /1 unfinished purchase\b.*day/, res.text)
    }

    const paz = await member(one, 'Paz Buying Days')
    let reach!: () => void
    let release!: () => void
    const reached = new Promise<void>(resolve => (reach = resolve))
    const released = new Promise<void>(resolve => (release = resolve))
    stripe.reply('checkout.sessions.create', async () => {
      reach()
      await released
      return newSession()
    })
    try {
      const paying = checkout(paz, w)
      await reached
      let answered = false
      const deleting = deleteDay(second).finally(() => (answered = true))
      await untilQueued(() => answered, 'the delete')
      release()
      assert.equal((await paying).status, 200)
      refusedForSale(await deleting)
    } finally {
      release()
      stripe.reply('checkout.sessions.create', newSession)
    }

    refusedForSale(
      await resave(w, body => {
        body.days = body.days.filter(d => d.id !== second)
        body.tiers[0].day_refs = [first]
      }),
    )
    assert.deepEqual(await daysOfTier(w), [first, second].sort())

    const free = await deleteDay(third)
    assert.equal(free.status, 200, 'a day no tier covers is not held by the sale')
  })

  test('WSP-58 a workshop day keeps at least as many online places as are booked, alone or by a workshop save; a day already oversold can be saved as it is or raised', async () => {
    const w = await workshop(one, adminAtOne, teacherAtOne, {
      name: 'Shrinking day',
      days: [{ capacity: 10 }],
      tiers: [
        { name: 'Free', price: '0.00', days: [0] },
        { name: 'Guest', price: '0.00', days: [0] },
      ],
    })
    for (const [i, name] of ['Quin Shrinking', 'Rae Shrinking', 'Sol Shrinking'].entries()) {
      assert.equal((await checkout(await member(one, name), w, i % 2)).status, 201)
    }
    const capacity = async () => (await detailOf(w)).days[0]!.capacity_online
    const patch = (capacity_online: number) =>
      call(`/api/v1/portal/admin/workshops/${w.id}/days/${w.dayIds[0]}`, adminAtOne.headers, {
        method: 'PATCH',
        body: { capacity_online },
      })
    const save = (capacity_online: number) => resave(w, body => (body.days[0].capacity_online = capacity_online))

    for (const [route, lower] of [['the day edit', patch], ['the workshop save', save]] as const) {
      const refused = await lower(2)
      assert.equal(refused.status, 409, `${route}: ${refused.text}`)
      assert.equal(refused.body.error, 'capacity_below_bookings')
      assert.equal(refused.body.confirmed, 3)
      assert.match(String(refused.body.message), /3 confirmed bookings/, refused.text)
      assert.equal(await capacity(), 10, `${route} wrote nothing`)
    }
    assert.equal((await patch(3)).status, 200, 'down to the places booked')

    // Oversold before this rule was kept.
    await harness.db.execute(sql`UPDATE workshop_days SET capacity_online = 1 WHERE id = ${w.dayIds[0]}`)
    const unchanged = await save(1)
    assert.equal(unchanged.status, 200, unchanged.text)
    const raised = await patch(2)
    assert.equal(raised.status, 200, raised.text)
    assert.equal(await capacity(), 2)
    assert.equal((await patch(1)).status, 409, 'and not lowered again')
  })

  test('WSP-59 a member registering for a workshop day while an Admin lowers its places below that: the edit waits, is refused, and the booking stands', async () => {
    const w = await workshop(one, adminAtOne, teacherAtOne, {
      name: 'Racing capacity',
      days: [{ capacity: 2 }],
      tiers: [{ name: 'Free', price: '0.00', days: [0] }],
    })
    assert.equal((await checkout(await member(one, 'Tam Racing Capacity'), w)).status, 201)
    const uma = await member(one, 'Uma Racing Capacity')
    const { withTenant } = await import('../db')
    const book = await import('../services/workshops/book')
    const { saleLine } = await import('../services/billing/purchase-lines')
    let letGo!: () => void
    const held = new Promise<void>(resolve => (letGo = resolve))
    let booked!: () => void
    const placed = new Promise<void>(resolve => (booked = resolve))
    const registering = withTenant(one.id, async () => {
      await book.bookWorkshopFree(one.id, {
        clientId: uma.clientId,
        workshopId: w.id,
        workshopTierId: w.tierIds[0]!,
        lines: [saleLine({ description: 'Racing capacity', listPriceSgd: '0.00' })],
      })
      booked()
      await held
    })
    try {
      await Promise.race([placed, registering])
      let answered = false
      const lowering = call(`/api/v1/portal/admin/workshops/${w.id}/days/${w.dayIds[0]}`, adminAtOne.headers, {
        method: 'PATCH',
        body: { capacity_online: 1 },
      }).finally(() => (answered = true))
      await untilQueued(() => answered, 'the edit')
      letGo()
      await registering
      const refused = await lowering
      assert.equal(refused.status, 409, refused.text)
      assert.equal(refused.body.error, 'capacity_below_bookings')
      assert.equal(refused.body.confirmed, 2)
      assert.equal((await bookingsOf(uma, w)).length, 1)
    } finally {
      letGo()
      await registering.catch(() => undefined)
    }
  })

  test('WSP-31 a new workshop is made with its days, tiers and promotions in one request, so a refused create leaves no workshop behind and trying again makes one', async () => {
    const name = `One request retreat ${run}`
    const startsAt = nextStart()
    const endsAt = new Date(startsAt.getTime() + 2 * HOUR)
    const create = (tierDayRef: string) =>
      call('/api/v1/portal/admin/workshops', adminAtOne.headers, {
        method: 'POST',
        body: {
          name,
          location_id: one.locationId,
          main_instructor_id: teacherAtOne.staffId,
          main_instructor_pay_sgd: 100,
          days: [{ ref: 'first', room_id: one.roomId, starts_at: startsAt.toISOString(), ends_at: endsAt.toISOString(), capacity_online: 10 }],
          tiers: [{ name: 'Full', regular_price_sgd: '120.00', day_refs: [tierDayRef] }],
          promotions: [
            {
              label: 'Launch',
              kind: 'percent',
              percent_off: 10,
              starts_at: new Date(Date.now() - DAY).toISOString(),
              ends_at: new Date(Date.now() + DAY).toISOString(),
            },
          ],
        },
      })
    const named = () =>
      harness.db.select({ id: schema.workshops.id }).from(schema.workshops).where(eq(schema.workshops.name, name))

    const refused = await create('missing')
    assert.equal(refused.status, 400, refused.text)
    assert.equal(refused.body.error, 'invalid_workshop_day_ids')
    assert.deepEqual(await named(), [], 'the refused create left a workshop behind')

    const created = await create('first')
    assert.equal(created.status, 201, created.text)
    assert.deepEqual(await named(), [{ id: created.body.id }], 'trying again made more than one workshop')
    const detail = await call(`/api/v1/portal/admin/workshops/${created.body.id}`, adminAtOne.headers)
    assert.equal(detail.body.days.length, 1)
    assert.deepEqual((detail.body.tiers as { name: string; day_ids: string[] }[]).map(t => [t.name, t.day_ids]), [
      ['Full', [detail.body.days[0].id]],
    ])
    assert.deepEqual((detail.body.promotions as { label: string }[]).map(p => p.label), ['Launch'])
  })

  describe('the List Price a paid workshop place records', () => {
    const FULL = '150.00'
    const RAISED = '200.00'

    /** A workshop with one tier at S$150, and a member who has opened its payment page. */
    async function onPaymentPage(name: string, who: string) {
      const w = await workshop(one, adminAtOne, teacherAtOne, {
        name,
        days: [{ capacity: 10 }],
        tiers: [{ name: 'Full', price: FULL, days: [0] }],
      })
      const payer = await member(one, who)
      assert.equal((await checkout(payer, w)).status, 200)
      const [sale] = await workshopSalesOf(payer)
      return { w, payer, sale: sale!, params: lastSession() }
    }

    const raiseTier = async (w: Workshop, price: string) => {
      const edited = await call(`/api/v1/portal/admin/workshops/${w.id}/tiers/${w.tierIds[0]}`, adminAtOne.headers, {
        method: 'PATCH',
        body: { regular_price_sgd: price },
      })
      assert.equal(edited.status, 200, edited.text)
    }

    const setStoredMetadata = (purchaseId: string, key: string, value: string | null) =>
      value === null
        ? harness.db.execute(sql`UPDATE purchases SET metadata = metadata - ${key}::text WHERE id = ${purchaseId}::uuid`)
        : harness.db.execute(
            sql`UPDATE purchases SET metadata = jsonb_set(metadata, ARRAY[${key}::text], to_jsonb(${value}::text)) WHERE id = ${purchaseId}::uuid`,
          )

    test('WSP-33 a place paid in one go is recorded at the List Price checkout showed, whatever an Admin did to the tier after', async () => {
      const { w, payer, params } = await onPaymentPage('Frozen price workshop', 'Fay Frozen Price')
      await raiseTier(w, RAISED)

      const delivered = await deliverPaid(paidSession(params, `pi_${randomUUID()}`))
      assert.equal(delivered.status, 200, await delivered.text())

      const [place, ...more] = await bookingsOf(payer, w)
      assert.equal(more.length, 0)
      assert.equal(place!.listPriceSgd, FULL, 'the List Price the member was shown')
      assert.equal(place!.amountPaidSgd, FULL, 'the amount charged')
    })

    test('WSP-33 a place part-paid across two cards is recorded at the List Price checkout showed, even when the tier is repriced before the Balance is cleared', async () => {
      const { w, payer, sale, params } = await onPaymentPage('Frozen part payment workshop', 'Gus Part Payment')
      const first = await deliverPaid({ ...paidSession(params, `pi_${randomUUID()}`), amount_total: 5000 })
      assert.equal(first.status, 200, await first.text())
      assert.equal((await bookingsOf(payer, w)).length, 0, 'no place is held while a Balance is owed')

      await raiseTier(w, RAISED)

      const resumed = await call(`/api/v1/me/purchases/${sale.id}/resume`, payer.headers, { method: 'POST', body: {} })
      assert.equal(resumed.status, 200, resumed.text)
      const settled = await deliverPaid(paidSession(lastSession(), `pi_${randomUUID()}`))
      assert.equal(settled.status, 200, await settled.text())

      const [place, ...more] = await bookingsOf(payer, w)
      assert.equal(more.length, 0)
      assert.equal(place!.listPriceSgd, FULL, 'the List Price at the first card')
      assert.equal(place!.amountPaidSgd, FULL)
    })

    test('WSP-34 a sale whose stored copy carries no List Price is booked at the tier price as it stands', async () => {
      const { w, payer, sale, params } = await onPaymentPage('Old workshop sale', 'Hana Old Sale')
      await setStoredMetadata(sale.id, 'list_price_sgd', null)
      await raiseTier(w, RAISED)

      const delivered = await deliverPaid(paidSession(params, `pi_${randomUUID()}`))
      assert.equal(delivered.status, 200, await delivered.text())

      const [place, ...more] = await bookingsOf(payer, w)
      assert.equal(more.length, 0)
      assert.equal(place!.listPriceSgd, RAISED)
      assert.equal(place!.amountPaidSgd, FULL)
    })

    test('WSP-34 a delivery that loses the race for a sale with no recorded List Price returns the place the other booked and does not log it as booked at the tier price', async () => {
      const { w, payer, sale, params } = await onPaymentPage('Old workshop race', 'Hana Old Race')
      await setStoredMetadata(sale.id, 'list_price_sgd', null)
      const intent = `pi_${randomUUID()}`
      const lateDelivery = () =>
        bookSvc.bookWorkshopPaid(one.id, {
          clientId: payer.clientId,
          workshopId: w.id,
          workshopTierId: w.tierIds[0]!,
          paymentIntentId: intent,
          purchaseId: sale.id,
          amountSgd: FULL,
          frozenListPriceSgd: null,
        })
      const fallbackLines = () =>
        harness.logs.lines().filter(l => l.purchaseId === sale.id && String(l.msg).includes('before its List Price was recorded'))

      harness.logs.clear()
      assert.equal((await deliverPaid(paidSession(params, intent))).status, 200)
      assert.equal(fallbackLines().length, 1, 'the delivery that books the place says it did')

      harness.logs.clear()
      const loser = await lateDelivery()
      assert.equal(loser.created, false, 'the place was already booked')
      assert.equal(fallbackLines().length, 0, 'the loser booked nothing, so it has nothing to say')
      assert.equal((await bookingsOf(payer, w)).length, 1)
    })

    for (const bad of ['abc', '-5.00', '150.001', '1e2']) {
      test(`WSP-34 a sale whose stored List Price is ${JSON.stringify(bad)} fails its delivery and books and records nothing`, async () => {
        const { w, payer, sale, params } = await onPaymentPage(`Corrupt workshop sale ${bad}`, `Ivy Corrupt ${bad.replace(/\W/g, '')}`)
        await setStoredMetadata(sale.id, 'list_price_sgd', bad)
        const intent = `pi_${randomUUID()}`

        const delivered = await deliverPaid(paidSession(params, intent))

        assert.equal(delivered.status, 500, await delivered.text())
        assert.equal((await bookingsOf(payer, w)).length, 0, 'a place was booked on corrupt terms')
        const payments = await harness.db
          .select()
          .from(schema.stripePayments)
          .where(eq(schema.stripePayments.paymentIntentId, intent))
        assert.equal(payments.length, 0, 'a payment row was left behind')
        const [still] = await workshopSalesOf(payer)
        assert.equal(still!.status, sale.status, 'the Purchase changed')
      })
    }
  })

  test('SCH-37 a workshop roster naming one supporting instructor twice, once in capitals, keeps them once at the pay given, and the main instructor in capitals as supporting is refused', async () => {
    const sam = await staff(one, `Sam Support ${run}`, 'instructor')
    const w = await workshop(one, adminAtOne, teacherAtOne, {
      name: 'Two spellings roster',
      days: [{ capacity: 10 }],
      tiers: [{ name: 'Full', price: '100.00', days: [0] }],
    })
    const detailPath = `/api/v1/portal/admin/workshops/${w.id}`
    const twice = await call(detailPath, adminAtOne.headers, {
      method: 'PATCH',
      body: {
        supporting_instructors: [
          { instructor_id: sam.staffId, pay_sgd: 45 },
          { instructor_id: sam.staffId.toUpperCase() },
        ],
      },
    })
    assert.equal(twice.status, 200, twice.text)
    const roster = (await call(detailPath, adminAtOne.headers)).body.supporting_instructors as {
      instructor_id: string
      pay_sgd: number | string | null
    }[]
    assert.deepEqual(
      roster.map(s => [s.instructor_id.toLowerCase(), Number(s.pay_sgd)]),
      [[sam.staffId.toLowerCase(), 45]],
    )

    const mainAsSupporting = await call(detailPath, adminAtOne.headers, {
      method: 'PATCH',
      body: { supporting_instructors: [{ instructor_id: teacherAtOne.staffId.toUpperCase(), pay_sgd: 10 }] },
    })
    assert.equal(mainAsSupporting.status, 400, mainAsSupporting.text)
    assert.equal(mainAsSupporting.body.error, 'supporting_instructor_duplicates_main')
  })

  /* ── the editor's one save ──────────────────────────────────── */

  describe('an Admin edits a workshop in one request', () => {
    type Detail = {
      name: string
      days: { id: string; room_id: string; starts_at: string; ends_at: string; capacity_online: number }[]
      tiers: { id: string; name: string; regular_price_sgd: string; day_ids: string[] }[]
      promotions: { label: string }[]
      supporting_instructors: { instructor_id: string }[]
    }
    const detailOf = async (w: Workshop) => {
      const res = await call(`/api/v1/portal/admin/workshops/${w.id}`, adminAtOne.headers)
      assert.equal(res.status, 200, res.text)
      return res.body as Detail
    }

    /** The body the editor sends: every day and tier as stored, with `change` applied on top. */
    const editBody = (before: Detail, change: Record<string, unknown> = {}) => ({
      name: before.name,
      days: before.days.map(d => ({
        id: d.id,
        ref: d.id,
        room_id: d.room_id,
        starts_at: d.starts_at,
        ends_at: d.ends_at,
        capacity_online: d.capacity_online,
      })),
      tiers: before.tiers.map(t => ({ id: t.id, name: t.name, regular_price_sgd: t.regular_price_sgd, day_refs: t.day_ids })),
      ...change,
    })
    const save = (w: Workshop, body: unknown) =>
      call(`/api/v1/portal/admin/workshops/${w.id}`, adminAtOne.headers, { method: 'PATCH', body })
    const launch = () => ({
      label: 'Launch',
      kind: 'percent',
      percent_off: 10,
      starts_at: new Date(Date.now() - DAY).toISOString(),
      ends_at: new Date(Date.now() + DAY).toISOString(),
    })
    /** Half an hour: a moved day stays clear of the next workshop's slot, which `nextStart` puts three hours on. */
    const SHIFT = HOUR / 2
    const movedBy = (day: Detail['days'][number], by: number) => ({
      id: day.id,
      ref: day.id,
      room_id: day.room_id,
      starts_at: new Date(Date.parse(day.starts_at) + by).toISOString(),
      ends_at: new Date(Date.parse(day.ends_at) + by).toISOString(),
      capacity_online: day.capacity_online,
    })

    test('WSP-35 one save renames a workshop, changes its instructors, day, tiers and promotions together, and a save the API refuses leaves every part as it was', async () => {
      const sam = await staff(one, `Sam Edit ${run}`, 'instructor')
      const w = await workshop(one, adminAtOne, teacherAtOne, {
        name: 'One save retreat',
        days: [{ capacity: 10 }],
        tiers: [
          { name: 'Full', price: '150.00', days: [0] },
          { name: 'Other', price: '90.00', days: [0] },
        ],
      })
      const cara = await member(one, 'Cara One Save')
      assert.equal((await checkout(cara, w)).status, 200)
      const before = await detailOf(w)
      const [day] = before.days
      const renamed = `Renamed one save ${run}`

      // The held tier (the first) is dropped in the same save as everything else.
      const refused = await save(
        w,
        editBody(before, {
          name: renamed,
          supporting_instructors: [{ instructor_id: sam.staffId, pay_sgd: 40 }],
          days: [movedBy(day!, SHIFT)],
          tiers: [{ id: w.tierIds[1], name: 'Other', regular_price_sgd: '90.00', day_refs: [day!.id] }],
          promotions: [launch()],
        }),
      )
      assert.equal(refused.status, 409, refused.text)
      assert.equal(refused.body.error, 'workshop_tier_has_open_purchases')
      assert.match(String(refused.body.message), /1 unfinished purchase\b/, refused.text)
      assert.deepEqual(await detailOf(w), before, 'the refused save changed the workshop')

      const kept = await save(
        w,
        editBody(before, {
          name: renamed,
          supporting_instructors: [{ instructor_id: sam.staffId, pay_sgd: 40 }],
          days: [movedBy(day!, SHIFT)],
          promotions: [launch()],
        }),
      )
      assert.equal(kept.status, 200, kept.text)
      const after = await detailOf(w)
      assert.equal(after.name, renamed)
      assert.deepEqual(after.supporting_instructors.map(s => s.instructor_id), [sam.staffId])
      assert.deepEqual(after.days.map(d => [d.id, d.starts_at]), [[day!.id, new Date(Date.parse(day!.starts_at) + SHIFT).toISOString()]])
      assert.deepEqual(after.tiers.map(t => t.id), w.tierIds, 'the tiers were duplicated or dropped')
      assert.deepEqual(after.promotions.map(p => p.label), ['Launch'])
    })

    test('WSP-36 a save whose promotions cannot be written leaves the name, instructors, days and tiers as they were', async () => {
      const w = await workshop(one, adminAtOne, teacherAtOne, {
        name: 'Promotion fault retreat',
        days: [{ capacity: 10 }],
        tiers: [{ name: 'Full', price: '150.00', days: [0] }],
      })
      const before = await detailOf(w)
      const [day] = before.days
      const fault = `wsp36_${run}`
      await harness.db.execute(
        sql.raw(`CREATE FUNCTION ${fault}() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$
          BEGIN
            IF NEW.parent_id = '${w.id}' THEN RAISE EXCEPTION 'promotions are not writable here'; END IF;
            RETURN NEW;
          END $$`),
      )
      await harness.db.execute(
        sql.raw(`CREATE TRIGGER ${fault} BEFORE INSERT ON promotions FOR EACH ROW EXECUTE FUNCTION ${fault}()`),
      )
      try {
        const failed = await save(
          w,
          editBody(before, {
            name: `Never saved ${run}`,
            days: [movedBy(day!, SHIFT)],
            tiers: [
              { id: w.tierIds[0], name: 'Full', regular_price_sgd: '175.00', day_refs: [day!.id] },
              { name: 'Added', regular_price_sgd: '60.00', day_refs: [day!.id] },
            ],
            promotions: [launch()],
          }),
        )
        assert.ok(failed.status >= 500, `the save should fail: ${failed.status} ${failed.text}`)
      } finally {
        await harness.db.execute(sql.raw(`DROP TRIGGER IF EXISTS ${fault} ON promotions`))
        await harness.db.execute(sql.raw(`DROP FUNCTION IF EXISTS ${fault}()`))
      }
      assert.deepEqual(await detailOf(w), before, 'the failed save changed the workshop')
    })

    test('WSP-37 a save naming days without tiers, or tiers without days, is refused as an invalid body and writes nothing', async () => {
      const w = await workshop(one, adminAtOne, teacherAtOne, {
        name: 'Half schedule retreat',
        days: [{ capacity: 10 }],
        tiers: [{ name: 'Full', price: '150.00', days: [0] }],
      })
      const before = await detailOf(w)
      const full = editBody(before, { name: `Half schedule renamed ${run}` })

      const daysOnly = await save(w, { name: full.name, days: full.days })
      assert.equal(daysOnly.status, 400, daysOnly.text)
      assert.match(daysOnly.text, /send both or neither/, daysOnly.text)
      const tiersOnly = await save(w, { name: full.name, tiers: full.tiers })
      assert.equal(tiersOnly.status, 400, tiersOnly.text)
      assert.match(tiersOnly.text, /send both or neither/, tiersOnly.text)
      assert.deepEqual(await detailOf(w), before, 'a refused body wrote something')
    })
  })

  test('WSP-21 removing one of two tiers while the other is being removed leaves the workshop one tier', async () => {
    const w = await workshop(one, adminAtOne, teacherAtOne, {
      name: 'Two tier race',
      days: [{ capacity: 10 }],
      tiers: [
        { name: 'Morning', price: '50.00', days: [0] },
        { name: 'Evening', price: '60.00', days: [0] },
      ],
    })
    const { withTenant } = await import('../db')
    const tiersSvc = await import('../services/workshops/tiers')
    let letGo!: () => void
    const released = new Promise<void>(resolve => (letGo = resolve))
    let removed!: () => void
    const firstRemoved = new Promise<void>(resolve => (removed = resolve))
    const first = withTenant(one.id, async () => {
      await tiersSvc.deleteTier(one.id, w.id, w.tierIds[0]!)
      removed()
      await released
    })
    await Promise.race([firstRemoved, first])

    const tiersPath = `/api/v1/portal/admin/workshops/${w.id}/tiers`
    let answered = false
    const second = call(`${tiersPath}/${w.tierIds[1]}`, adminAtOne.headers, { method: 'DELETE' }).finally(
      () => (answered = true),
    )
    while (!answered) {
      const [row] = (await harness.db.execute(sql`
        SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'`)) as unknown as { n: number }[]
      if (Number(row?.n ?? 0) >= 1) break
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    letGo()
    await first

    const res = await second
    assert.equal(res.status, 409, res.text)
    assert.equal(res.body.error, 'workshop_tier_required')
    assert.deepEqual(
      ((await call(tiersPath, adminAtOne.headers)).body.tiers as { id: string }[]).map(t => t.id),
      [w.tierIds[1]],
      'the tier removed second is still there',
    )
  })

  test("a member of another studio cannot buy a place in this studio's workshop", async () => {
    const w = await workshop(one, adminAtOne, teacherAtOne, {
      name: 'Members-only retreat',
      days: [{ capacity: 10 }],
      tiers: [{ name: 'Free', price: '0.00', days: [0] }],
    })
    const bo = await member(two, 'Bo Trespass')
    const res = await checkout(bo, w)
    assert.equal(res.status, 404, res.text)
    assert.equal((await bookingsOf(bo, w)).length, 0)
  })

  test('WSP-07 a member holding credits pays a paid tier through checkout, and no credit is spent', async () => {
    const w = await workshop(one, adminAtOne, teacherAtOne, {
      name: 'Paid retreat',
      days: [{ capacity: 10 }],
      tiers: [{ name: 'Full', price: '150.00', days: [0] }],
    })
    const ana = await member(one, 'Ana Credits')
    const [pkg] = await harness.db
      .insert(schema.classPackages)
      .values({ tenantId: one.id, name: PACKAGE_NAME, kind: 'credit_bundle', credits: 10, validityDays: 90, priceSgd: '200.00' })
      .returning({ id: schema.classPackages.id })
    const { clientPackageId } = await inTenantContext(await import('../services/packages/purchase')).grantPackage(one.id, {
      clientId: ana.clientId,
      purchaseId: null,
      amountSgd: '200.00',
      packageKind: 'class',
      packageId: pkg!.id,
    })
    const before = stripe.callsTo('checkout.sessions.create').length

    const res = await checkout(ana, w)
    assert.equal(res.status, 200, res.text)
    assert.match(res.body.url, /^https:\/\/checkout\.stripe\.test\//)

    const created = stripe.callsTo('checkout.sessions.create').slice(before)
    assert.equal(created.length, 1)
    const params = created[0]!.args[0] as { line_items: { price_data: { unit_amount: number } }[] }
    assert.equal(params.line_items[0]!.price_data.unit_amount, 15000)

    const [held] = await harness.db
      .select({ remaining: schema.clientPackages.creditsOrSessionsRemaining })
      .from(schema.clientPackages)
      .where(eq(schema.clientPackages.id, clientPackageId))
    assert.equal(held!.remaining, 10, 'no credit was deducted')
    assert.equal((await bookingsOf(ana, w)).length, 0, 'the place is not booked until the payment lands')
  })

  test('WSP-08 a free tier is registered at once without checkout, and the confirmation is logged under the studio', async () => {
    const w = await workshop(one, adminAtOne, teacherAtOne, {
      name: 'Free open day',
      days: [{ capacity: 10 }],
      tiers: [{ name: 'Free', price: '0.00', days: [0] }],
    })
    const ana = await member(one, 'Ana Free')
    const before = stripe.callsTo('checkout.sessions.create').length

    const res = await checkout(ana, w)
    assert.equal(res.status, 201, res.text)
    assert.equal(res.body.outcome, 'granted')
    assert.equal(stripe.callsTo('checkout.sessions.create').length, before, 'checkout was skipped')

    const booked = await bookingsOf(ana, w)
    assert.equal(booked.length, 1)
    assert.equal(booked[0]!.id, res.body.booking_id)
    assert.equal(booked[0]!.state, 'confirmed')
    assert.equal(booked[0]!.amountPaidSgd, '0.00')

    const mine = await call('/api/v1/me/workshop-bookings', ana.headers)
    assert.equal(mine.status, 200, mine.text)
    assert.ok(JSON.stringify(mine.body).includes(res.body.booking_id), 'the booking is on the member’s own list')

    const logged = await harness.db
      .select()
      .from(schema.emailLog)
      .where(eq(schema.emailLog.recipientEmail, emailFor(`Ana Free-${one.slug}`)))
    assert.equal(logged.length, 1)
    assert.equal(logged[0]!.tenantId, one.id)
    assert.equal(logged[0]!.templateSlug, 'workshop_purchase_confirmed')
    assert.equal(logged[0]!.recipientUserId, ana.clientId)
    assert.equal(logged[0]!.status, 'sent')
    assert.ok(logged[0]!.queuedAt instanceof Date && logged[0]!.sentAt instanceof Date)
  })

  const purchasesOf = (who: Member) =>
    harness.db.select().from(schema.purchases).where(eq(schema.purchases.clientId, who.clientId))

  test('WSP-18 a free registration opens one settled S$0.00 workshop Purchase, and the place points at it', async () => {
    const w = await workshop(one, adminAtOne, teacherAtOne, {
      name: 'Free settled open day',
      days: [{ capacity: 10 }],
      tiers: [{ name: 'Free', price: '0.00', days: [0] }],
    })
    const ana = await member(one, 'Ana Settled')

    const res = await checkout(ana, w)
    assert.equal(res.status, 201, res.text)
    assert.equal(res.body.outcome, 'granted')

    const bought = await purchasesOf(ana)
    assert.equal(bought.length, 1, 'one Purchase for one place')
    assert.equal(bought[0]!.tenantId, one.id)
    assert.equal(bought[0]!.kind, 'workshop')
    assert.equal(bought[0]!.status, 'paid')
    assert.equal(bought[0]!.totalSgd, '0.00')
    assert.equal(bought[0]!.amountPaidSgd, '0.00')
    assert.ok(bought[0]!.settledAt instanceof Date, 'the Purchase is settled')
    assert.deepEqual(bought[0]!.lines, [
      {
        description: `Free settled open day ${run} — Free`,
        quantity: 1,
        listPriceSgd: '0.00',
        discountSgd: '0.00',
        discounts: [],
        amountSgd: '0.00',
      },
    ])

    const [place] = await bookingsOf(ana, w)
    assert.equal(place!.id, res.body.booking_id)
    assert.equal(place!.purchaseId, bought[0]!.id, 'the booking points at its Purchase')

    // Registering again is refused, and opens nothing.
    const again = await checkout(ana, w)
    assert.equal(again.status, 409, again.text)
    assert.equal(again.body.error, 'already_booked')
    assert.equal((await purchasesOf(ana)).length, 1)
    assert.equal((await bookingsOf(ana, w)).length, 1)

    // What the member sees is unchanged: the place, its QR, the one confirmation.
    const mine = await call('/api/v1/me/workshop-bookings', ana.headers)
    assert.equal(mine.status, 200, mine.text)
    const listed = (mine.body.workshop_bookings as { id: string; qr_token: string; code: string }[]).find(
      b => b.id === res.body.booking_id,
    )
    assert.ok(listed, 'the booking is on the member’s own list')
    assert.equal(listed.qr_token, place!.qrToken, 'with its QR code')
    assert.equal(listed.code, place!.code)
    const mailed = await harness.db
      .select()
      .from(schema.emailLog)
      .where(eq(schema.emailLog.recipientEmail, emailFor(`Ana Settled-${one.slug}`)))
    assert.deepEqual(mailed.map(m => m.templateSlug), ['workshop_purchase_confirmed'])

    // Finance shows the free ticket: S$0.00 paid, nothing
    // refunded, no way it was paid, and nothing added to the totals.
    const finance = await call(
      `/api/v1/portal/admin/finance?${new URLSearchParams({
        type: 'workshop',
        q: 'Ana Settled',
        from: new Date(Date.now() - DAY).toISOString(),
        to: new Date(Date.now() + DAY).toISOString(),
      })}`,
      adminAtOne.headers,
    )
    assert.equal(finance.status, 200, finance.text)
    const tickets = (finance.body.rows as { kind: string; id: string }[]).filter(r => r.kind === 'workshop_ticket')
    assert.equal(tickets.length, 1, finance.text)
    assert.deepEqual(
      (({ id, list_price_sgd, paid_sgd, discount_sgd, refunded, complimentary, methods, method_label }) =>
        ({ id, list_price_sgd, paid_sgd, discount_sgd, refunded, complimentary, methods, method_label }))(
        tickets[0] as any,
      ),
      {
        id: res.body.booking_id,
        list_price_sgd: 0,
        paid_sgd: 0,
        discount_sgd: 0,
        refunded: false,
        complimentary: false,
        methods: [],
        method_label: null,
      },
    )
    assert.equal(finance.body.totals.gross_sgd, 0)
    assert.equal(finance.body.totals.refunds_sgd, 0)
  })

  test('WSP-19 two registrations for one free place at once leave one place and one Purchase', async () => {
    const w = await workshop(one, adminAtOne, teacherAtOne, {
      name: 'Free double tap',
      days: [{ capacity: 10 }],
      tiers: [{ name: 'Free', price: '0.00', days: [0] }],
    })
    const ana = await member(one, 'Ana Double Tap')

    const both = await Promise.all([checkout(ana, w), checkout(ana, w)])
    assert.deepEqual(both.map(r => r.status).sort(), [201, 409], both.map(r => r.text).join(' / '))

    const places = await bookingsOf(ana, w)
    const bought = await purchasesOf(ana)
    assert.equal(places.length, 1, 'one place')
    assert.equal(bought.length, 1, 'one Purchase')
    assert.equal(places[0]!.purchaseId, bought[0]!.id)
  })

  test('WSP-10 the lowest of the active promotions sets the price shown and the price charged', async () => {
    const w = await workshop(one, adminAtOne, teacherAtOne, {
      name: 'Promoted retreat',
      days: [{ capacity: 10 }],
      tiers: [{ name: 'Full', price: '200.00', days: [0] }],
    })
    const live = { starts_at: new Date(Date.now() - DAY).toISOString(), ends_at: new Date(Date.now() + 10 * DAY).toISOString() }
    const promos = await call(`/api/v1/portal/admin/workshops/${w.id}/promotions`, adminAtOne.headers, {
      method: 'PUT',
      body: {
        promotions: [
          { label: 'Ten off', kind: 'percent', percent_off: 10, ...live },
          { label: 'Special', kind: 'special_price', special_price_sgd: '160.00', ...live },
          { label: 'Quarter off', kind: 'percent', percent_off: 25, ...live },
        ],
      },
    })
    assert.equal(promos.status, 200, promos.text)
    const quarterOff = (promos.body.promotions as { id: string; label: string }[]).find(p => p.label === 'Quarter off')!

    const ana = await member(one, 'Ana Promo')
    const detail = await call(`/api/v1/me/workshops/${w.id}`, ana.headers)
    assert.equal(detail.status, 200, detail.text)
    assert.equal(Number(detail.body.tiers[0].effective_price_sgd), 150)
    assert.equal(detail.body.tiers[0].applied_promotion_id, quarterOff.id)

    const before = stripe.callsTo('checkout.sessions.create').length
    const res = await checkout(ana, w)
    assert.equal(res.status, 200, res.text)
    const params = stripe.callsTo('checkout.sessions.create')[before]!.args[0] as {
      line_items: { price_data: { unit_amount: number } }[]
    }
    assert.equal(params.line_items[0]!.price_data.unit_amount, 15000)
  })

  test('WSP-09, WSP-10 the card shows what checkout charges: an early-bird price whose cutoff has passed is not shown, and one above the regular price is neither shown nor charged', async () => {
    const ana = await member(one, 'Ana Early Bird')
    const cardPrice = async (w: Workshop) => {
      const list = await call('/api/v1/me/workshops', ana.headers)
      assert.equal(list.status, 200, list.text)
      return (list.body.workshops as { id: string; min_price_sgd: string | null }[]).find(x => x.id === w.id)!.min_price_sgd
    }
    const charged = async (w: Workshop) => {
      const before = stripe.callsTo('checkout.sessions.create').length
      const res = await checkout(ana, w)
      assert.equal(res.status, 200, res.text)
      const params = stripe.callsTo('checkout.sessions.create')[before]!.args[0] as {
        line_items: { price_data: { unit_amount: number } }[]
      }
      return params.line_items[0]!.price_data.unit_amount
    }

    // The early bird has ended: the regular price is the only price.
    const ended = await workshop(one, adminAtOne, teacherAtOne, {
      name: 'Early bird ended',
      days: [{ capacity: 10 }],
      tiers: [{ name: 'Full', price: '120.00', days: [0], earlyBird: { price: '90.00', cutoff: new Date(Date.now() + 10 * DAY) } }],
    })
    await harness.db
      .update(schema.workshopTiers)
      .set({ earlyBirdCutoffAt: new Date(Date.now() - DAY) })
      .where(eq(schema.workshopTiers.id, ended.tierIds[0]!))
    assert.equal(await charged(ended), 12000)
    assert.equal(await cardPrice(ended), '120.00')

    // An "early bird" typed above the regular price lowers nothing, so it is not the price.
    const above = await workshop(one, adminAtOne, teacherAtOne, {
      name: 'Early bird above regular',
      days: [{ capacity: 10 }],
      tiers: [{ name: 'Full', price: '120.00', days: [0], earlyBird: { price: '150.00', cutoff: new Date(Date.now() + 10 * DAY) } }],
    })
    assert.equal(await charged(above), 12000)
    assert.equal(await cardPrice(above), '120.00')
  })

  test('WSP-11 a tier is full when the smallest day it covers is full', async () => {
    const w = await workshop(one, adminAtOne, teacherAtOne, {
      name: 'Two-day uneven',
      days: [{ capacity: 3 }, { capacity: 1 }],
      tiers: [
        { name: 'Both days', price: '180.00', days: [0, 1] },
        { name: 'Day 2 only', price: '0.00', days: [1] },
      ],
    })
    const first = await member(one, 'Ana First')
    const taken = await checkout(first, w, 1)
    assert.equal(taken.status, 201, taken.text)

    const late = await member(one, 'Ana Late')
    const before = stripe.callsTo('checkout.sessions.create').length
    const res = await checkout(late, w, 0)
    assert.equal(res.status, 409, res.text)
    assert.equal(res.body.error, 'workshop_full')
    assert.equal(stripe.callsTo('checkout.sessions.create').length, before, 'nobody was sent to pay for a full tier')
    assert.equal((await bookingsOf(late, w)).length, 0)
  })

  test('WSP-06 a tier covering several days has room only while every day it covers has room, and no count is sent', async () => {
    const w = await workshop(one, adminAtOne, teacherAtOne, {
      name: 'Weekend intensive',
      days: [{ capacity: 2 }, { capacity: 1 }],
      tiers: [
        { name: 'Both days', price: '180.00', days: [0, 1] },
        { name: 'Day 1 only', price: '0.00', days: [0] },
        { name: 'Day 2 only', price: '0.00', days: [1] },
      ],
    })
    const [bothDays, dayOne, dayTwo] = w.tierIds
    const ana = await member(one, 'Ana Room')
    const room = async () => {
      const detail = await call(`/api/v1/me/workshops/${w.id}`, ana.headers)
      assert.equal(detail.status, 200, detail.text)
      return Object.fromEntries((detail.body.tiers as { id: string; has_room: unknown }[]).map(t => [t.id, t.has_room]))
    }

    assert.deepEqual(await room(), { [bothDays!]: true, [dayOne!]: true, [dayTwo!]: true })

    // Day 1 still has a seat left after one place: every tier keeps its room.
    const first = await member(one, 'Ana Day One')
    assert.equal((await checkout(first, w, 1)).status, 201)
    assert.deepEqual(await room(), { [bothDays!]: true, [dayOne!]: true, [dayTwo!]: true })

    // Day 2's one seat goes: every tier covering day 2 is out of room, day 1 alone is not.
    const second = await member(one, 'Ana Day Two')
    assert.equal((await checkout(second, w, 2)).status, 201)
    assert.deepEqual(await room(), { [bothDays!]: false, [dayOne!]: true, [dayTwo!]: false })

    // What the catalogue says is what the purchase gate does.
    const late = await member(one, 'Ana No Room')
    const refused = await checkout(late, w, 0)
    assert.equal(refused.status, 409, refused.text)
    assert.equal(refused.body.error, 'workshop_full')
    assert.equal((await bookingsOf(late, w)).length, 0)

    // No figure of seats, room or bookings leaves the member catalogue: not per
    // tier, not per day, not on the card.
    const countLike = /(^|_)(capacity|spots?|seats?|room|booked|bookings|remaining|left|taken|count|enrolled|available)(_|$)/i
    const detail = await call(`/api/v1/me/workshops/${w.id}`, ana.headers)
    const list = await call('/api/v1/me/workshops', ana.headers)
    const card = (list.body.workshops as { id: string }[]).find(x => x.id === w.id)!
    // `days_count` / `tiers_count` are how many days and tiers the workshop has.
    const keysOf = (o: object) =>
      Object.keys(o).filter(k => countLike.test(k) && k !== 'days_count' && k !== 'tiers_count')
    for (const tier of detail.body.tiers as object[]) assert.deepEqual(keysOf(tier), ['has_room'])
    for (const day of detail.body.days as object[]) assert.deepEqual(keysOf(day), [])
    assert.deepEqual(keysOf(card), [])
    assert.deepEqual(keysOf(detail.body), [])

    // Reading the catalogue wrote nothing: the two places are still the only ones.
    const placed = await harness.db.select().from(schema.bookings).where(eq(schema.bookings.workshopId, w.id))
    assert.equal(placed.length, 2)

    // Another studio's member is told nothing about it; staff are not members.
    const bo = await member(two, 'Bo Room')
    const peek = await call(`/api/v1/me/workshops/${w.id}`, bo.headers)
    assert.equal(peek.status, 404, peek.text)
    assert.equal(peek.body.error, 'workshop_not_found')
    const staffPeek = await call(`/api/v1/me/workshops/${w.id}`, adminAtOne.headers)
    assert.equal(staffPeek.status, 401, staffPeek.text)
  })

  test('WSP-12 the free-register path refuses a paid tier and books nothing', async () => {
    const w = await workshop(one, adminAtOne, teacherAtOne, {
      name: 'Not free',
      days: [{ capacity: 10 }],
      tiers: [{ name: 'Full', price: '90.00', days: [0] }],
    })
    const ana = await member(one, 'Ana Freeloader')
    await assert.rejects(
      () => bookSvc.bookWorkshopFree(one.id, { clientId: ana.clientId, workshopId: w.id, workshopTierId: w.tierIds[0]!, lines: [] }),
      (err: { code?: string }) => err.code === 'workshop_is_not_free',
    )
    assert.equal((await bookingsOf(ana, w)).length, 0)
  })

  test('WSP-13 a member who already holds a place is refused a second one', async () => {
    const w = await workshop(one, adminAtOne, teacherAtOne, {
      name: 'Once only',
      days: [{ capacity: 10 }],
      tiers: [
        { name: 'Free', price: '0.00', days: [0] },
        { name: 'Paid', price: '50.00', days: [0] },
      ],
    })
    const ana = await member(one, 'Ana Twice')
    assert.equal((await checkout(ana, w, 0)).status, 201)

    const again = await checkout(ana, w, 0)
    assert.equal(again.status, 409, again.text)
    assert.equal(again.body.error, 'already_booked')

    const before = stripe.callsTo('checkout.sessions.create').length
    const paid = await checkout(ana, w, 1)
    assert.equal(paid.status, 409, paid.text)
    assert.equal(paid.body.error, 'already_booked')
    assert.equal(stripe.callsTo('checkout.sessions.create').length, before)

    assert.equal((await bookingsOf(ana, w)).length, 1)
  })

  test('WSP-52 an admin, and an instructor who teaches it, see who is coming to a workshop: name, ticket, when it was bought and whether it is paid; nobody else does, and no amount is sent', async () => {
    const w = await workshop(one, adminAtOne, teacherAtOne, {
      name: 'Who is coming',
      days: [{ capacity: 10 }],
      tiers: [
        { name: 'Full pass', price: '120.00', days: [0] },
        { name: 'Single', price: '80.00', days: [0] },
      ],
    })
    const helper = await staff(one, `Helper ${randomUUID().slice(0, 6)}`, 'instructor')
    const stranger = await staff(one, `Stranger ${randomUUID().slice(0, 6)}`, 'instructor')
    await harness.db
      .insert(schema.workshopInstructors)
      .values({ tenantId: one.id, workshopId: w.id, instructorId: helper.staffId, role: 'supporting' })

    const may = (day: number) => new Date(Date.UTC(2026, 4, day, 2))
    const sale = async (who: Member, status: 'open' | 'paid' | 'refunded', paid: string, tier = 0, createdAt = may(1)) => {
      const [p] = await harness.db
        .insert(schema.purchases)
        .values({
          tenantId: one.id,
          clientId: who.clientId,
          kind: 'workshop',
          totalSgd: '120.00',
          amountPaidSgd: paid,
          status,
          createdAt,
          metadata: { workshop_id: w.id, workshop_tier_id: w.tierIds[tier]! },
        })
        .returning({ id: schema.purchases.id })
      return p!.id
    }
    const place = async (who: Member, purchaseId: string | null, over: Partial<typeof schema.bookings.$inferInsert> = {}) =>
      harness.db.insert(schema.bookings).values({
        tenantId: one.id,
        clientId: who.clientId,
        kind: 'workshop',
        workshopId: w.id,
        workshopTierId: w.tierIds[0]!,
        purchaseId,
        listPriceSgd: '120.00',
        amountPaidSgd: '120.00',
        qrToken: randomUUID(),
        code: `RT-${randomUUID().slice(0, 8).toUpperCase()}`,
        ...over,
      })
    const [ana, ben, cat, dan, eve, fay] = await Promise.all(['Ana', 'Ben', 'Cat', 'Dan', 'Eve', 'Fay'].map(n => member(one, `${n} coming`)))
    // Ana's sale was opened on 1 May and paid off on the 9th, when it booked her place.
    await place(ana!, await sale(ana!, 'paid', '120.00'), { bookedAt: may(9) })
    await place(ben!, await sale(ben!, 'paid', '0.00', 1), { amountPaidSgd: '0.00', workshopTierId: w.tierIds[1]!, bookedAt: may(10) })
    // Cat bought and was refunded three times: she is listed once, by the latest.
    for (const day of [11, 12, 3]) {
      const gone = { state: 'cancelled', refundOutcome: 'stripe_refunded', cancelledAt: new Date(), bookedAt: may(day) } as const
      await place(cat!, await sale(cat!, 'refunded', '120.00'), gone)
    }
    // Dan has paid part. Eve says she has sent a PayNow, which nobody has confirmed. Fay opened a checkout and left.
    await sale(dan!, 'open', '50.00', 1, may(13))
    const waiting = await sale(eve!, 'open', '0.00', 0, may(14))
    await sale(fay!, 'open', '0.00')
    // Gus and Hal came from an import that found no sale: dated at the workshop's start, and at the download.
    // Ida's sale here happened to land on the very start, so that is when she bought.
    const [gus, hal, ida] = await Promise.all(['Gus', 'Hal', 'Ida'].map(n => member(one, `${n} coming`)))
    const [held] = await harness.db
      .select({ createdAt: schema.workshops.createdAt, startsAt: schema.workshopDays.startsAt })
      .from(schema.workshops)
      .innerJoin(schema.workshopDays, eq(schema.workshopDays.workshopId, schema.workshops.id))
      .where(eq(schema.workshops.id, w.id))
    const download = new Date(held!.createdAt.getTime())
    await harness.db.update(schema.workshops).set({ createdAt: download }).where(eq(schema.workshops.id, w.id))
    await place(gus!, null, { bookedAt: held!.startsAt })
    await place(hal!, null, { bookedAt: download })
    await place(ida!, await sale(ida!, 'paid', '120.00'), { bookedAt: held!.startsAt })
    await harness.db
      .insert(schema.paynowPayments)
      .values({ tenantId: one.id, purchaseId: waiting, amountSgd: '120.00', status: 'submitted', submittedAt: new Date() })

    try {
      const asAdmin = await call(`/api/v1/portal/admin/workshops/${w.id}/attendees`, adminAtOne.headers)
      assert.equal(asAdmin.status, 200, asAdmin.text)
      const lines = (body: any) => body.attendees.map((a: any) => [a.client.name, a.ticket, a.payment, a.has_place, a.purchased_at])
      const expected = [
        ['Ana coming', 'Full pass', 'paid', true, may(9).toISOString()],
        ['Ben coming', 'Single', 'free', true, may(10).toISOString()],
        ['Gus coming', 'Full pass', 'paid', true, null],
        ['Hal coming', 'Full pass', 'paid', true, null],
        ['Ida coming', 'Full pass', 'paid', true, held!.startsAt.toISOString()],
        ['Dan coming', 'Single', 'unpaid', false, may(13).toISOString()],
        ['Eve coming', 'Full pass', 'unpaid', false, may(14).toISOString()],
        ['Cat coming', 'Full pass', 'refunded', false, may(12).toISOString()],
      ]
      assert.deepEqual(lines(asAdmin.body), expected)
      assert.equal(asAdmin.body.attending, 5)

      for (const who of [teacherAtOne, helper]) {
        const mine = await call(`/api/v1/portal/instructor/sessions/workshop/${w.id}/roster`, who.headers)
        assert.equal(mine.status, 200, mine.text)
        assert.deepEqual(lines(mine.body), expected)
        assert.equal(mine.body.days.length, 1)
        assert.doesNotMatch(mine.text, /sgd|120\.00|50\.00|pay_/i, 'an instructor is sent no money')
      }

      const notMine = await call(`/api/v1/portal/instructor/sessions/workshop/${w.id}/roster`, stranger.headers)
      assert.equal(notMine.status, 403, notMine.text)
      assert.equal(notMine.body.error, 'not_your_session')
      assert.equal((await call(`/api/v1/portal/admin/workshops/${w.id}/attendees`, teacherAtOne.headers)).status, 403)
      const elsewhere = await call(`/api/v1/portal/admin/workshops/${w.id}/attendees`, adminAtTwo.headers)
      assert.equal(elsewhere.status, 404, elsewhere.text)
      assert.equal((await call(`/api/v1/portal/instructor/sessions/workshop/${w.id}/roster`, teacherAtTwo.headers)).status, 404)
    } finally {
      await harness.db.delete(schema.paynowPayments).where(eq(schema.paynowPayments.purchaseId, waiting))
    }
  })

  test('WSP-14 a cancelled workshop cannot be bought', async () => {
    const w = await workshop(one, adminAtOne, teacherAtOne, {
      name: 'Called off',
      days: [{ capacity: 10 }],
      tiers: [
        { name: 'Free', price: '0.00', days: [0] },
        { name: 'Paid', price: '50.00', days: [0] },
      ],
    })
    const cancelled = await call(`/api/v1/portal/admin/workshops/${w.id}/cancel`, adminAtOne.headers, { method: 'POST' })
    assert.equal(cancelled.status, 200, cancelled.text)

    const ana = await member(one, 'Ana Cancelled')
    for (const tier of [0, 1]) {
      const res = await checkout(ana, w, tier)
      assert.equal(res.status, 400, res.text)
      assert.equal(res.body.error, 'workshop_not_active')
    }
    assert.equal((await bookingsOf(ana, w)).length, 0)
  })

  /* ── the confirmation email's template ─────────────────────────────── */

  const CONFIRMATION = 'workshop_purchase_confirmed'

  const templateAt = async (tenantId: string) =>
    (
      await harness.db
        .select()
        .from(schema.emailTemplates)
        .where(and(eq(schema.emailTemplates.tenantId, tenantId), eq(schema.emailTemplates.slug, CONFIRMATION)))
    )[0]!

  /** A member registers for a free workshop at `at`; hands back the confirmation's log row. */
  async function registerAndReadConfirmation(at: Studio, admin: Staff, teacher: Staff, name: string) {
    const w = await workshop(at, admin, teacher, {
      name: `Mailed open day ${at.slug}`,
      days: [{ capacity: 10 }],
      tiers: [{ name: 'Free', price: '0.00', days: [0] }],
    })
    const who = await member(at, name)
    assert.equal((await checkout(who, w)).status, 201)
    const [row] = await harness.db
      .select()
      .from(schema.emailLog)
      .where(and(eq(schema.emailLog.recipientEmail, emailFor(`${name}-${at.slug}`)), eq(schema.emailLog.templateSlug, CONFIRMATION)))
    assert.ok(row, `no confirmation was logged at ${at.slug}`)
    return { row, workshopName: `Mailed open day ${at.slug} ${run}` }
  }

  test('NTF-19 a studio still holding a stored template row, whatever it says, is sent today\'s wording, and so is a studio holding none', async () => {
    const original = await templateAt(one.id)
    const marker = `stored-wording-${run}`
    await harness.db
      .update(schema.emailTemplates)
      .set({ subject: marker, bodyHtml: `<p>${marker}</p>` })
      .where(eq(schema.emailTemplates.id, original.id))
    const [dropped] = await harness.db
      .delete(schema.emailTemplates)
      .where(and(eq(schema.emailTemplates.tenantId, two.id), eq(schema.emailTemplates.slug, CONFIRMATION)))
      .returning()
    try {
      const stored = await registerAndReadConfirmation(one, adminAtOne, teacherAtOne, 'Ana Stored')
      const none = await registerAndReadConfirmation(two, adminAtTwo, teacherAtTwo, 'Bo None')
      for (const [at, sent] of [[one, stored], [two, none]] as const) {
        assert.equal(sent.row.subjectRendered, `Your place at ${sent.workshopName} is confirmed`)
        assert.ok(sent.row.bodyRendered.includes('Your workshop place is confirmed'))
        assert.ok(sent.row.bodyRendered.includes(`href="http://${at.slug}.localhost:3000/account/workshops"`), "the studio's own app")
        assert.ok(!sent.row.bodyRendered.includes(marker), 'nothing stored is mailed')
      }
    } finally {
      await harness.db
        .update(schema.emailTemplates)
        .set({ subject: original.subject, bodyHtml: original.bodyHtml })
        .where(eq(schema.emailTemplates.id, original.id))
      await harness.db.insert(schema.emailTemplates).values(dropped!)
    }
  })

  /* ── a workshop that moved ─────────────────────────────────────────── */

  const movedMail = (who: string, at: Studio) =>
    harness.db
      .select()
      .from(schema.emailLog)
      .where(and(eq(schema.emailLog.recipientEmail, emailFor(`${who}-${at.slug}`)), eq(schema.emailLog.templateSlug, 'workshop_changed')))

  const when = async (at: Studio, d: Date) => {
    const { emailWhen } = await import('../services/notifications/email-dates')
    const [tenant] = await harness.db.select().from(schema.tenants).where(eq(schema.tenants.id, at.id))
    return emailWhen(tenant!.timezone).format(d)
  }

  const twoDays = (name: string) =>
    workshop(one, adminAtOne, teacherAtOne, {
      name,
      days: [{ capacity: 10 }, { capacity: 10 }],
      tiers: [
        { name: 'Both', price: '0.00', days: [0, 1] },
        { name: 'Second', price: '0.00', days: [1] },
      ],
    })

  test('NTF-72 moving a workshop day emails each ticket holder it covers once, with the old and new time; a ticket for another day, and an edit that moves nothing, mail nobody', async () => {
    const w = await twoDays('Moved day')
    const ana = await member(one, 'Ana Moved')
    const bo = await member(one, 'Bo Other Day')
    assert.equal((await checkout(ana, w, 0)).status, 201)
    assert.equal((await checkout(bo, w, 1)).status, 201)
    const [day] = await harness.db.select().from(schema.workshopDays).where(eq(schema.workshopDays.id, w.dayIds[0]!))
    const path = `/api/v1/portal/admin/workshops/${w.id}/days/${w.dayIds[0]}`

    const resized = await call(path, adminAtOne.headers, { method: 'PATCH', body: { capacity_online: 12 } })
    assert.equal(resized.status, 200, resized.text)
    assert.deepEqual(await movedMail('Ana Moved', one), [])

    const startsAt = nextStart()
    const moved = await call(path, adminAtOne.headers, {
      method: 'PATCH',
      body: { starts_at: startsAt.toISOString(), ends_at: new Date(startsAt.getTime() + 2 * HOUR).toISOString() },
    })
    assert.equal(moved.status, 200, moved.text)

    const told = await movedMail('Ana Moved', one)
    assert.deepEqual(told.map(t => [t.tenantId, t.status]), [[one.id, 'sent']])
    assert.equal(told[0]!.subjectRendered, `Moved day ${run} has moved`)
    assert.ok(told[0]!.bodyRendered.includes(await when(one, startsAt)), 'the new time')
    assert.ok(told[0]!.bodyRendered.includes(await when(one, day!.startsAt)), 'the old time')
    assert.deepEqual(await movedMail('Bo Other Day', one), [], "the day Bo's ticket covers did not move")
  })

  test('NTF-72 one save that moves both days emails a ticket holder once, and a save that is refused emails nobody', async () => {
    const w = await twoDays('Moved twice')
    const cy = await member(one, 'Cy Both')
    assert.equal((await checkout(cy, w, 0)).status, 201)
    const days = await harness.db
      .select()
      .from(schema.workshopDays)
      .where(eq(schema.workshopDays.workshopId, w.id))
      .orderBy(schema.workshopDays.ord)
    const save = (starts: Date[], ends = (d: Date) => new Date(d.getTime() + 2 * HOUR)) =>
      call(`/api/v1/portal/admin/workshops/${w.id}/schedule`, adminAtOne.headers, {
        method: 'PUT',
        body: {
          days: days.map((d, i) => ({
            id: d.id,
            ref: `d${i}`,
            room_id: d.roomId,
            starts_at: starts[i]!.toISOString(),
            ends_at: ends(starts[i]!).toISOString(),
            capacity_online: d.capacityOnline,
            capacity_waitlist: d.capacityWaitlist,
            capacity_buffer: d.capacityBuffer,
          })),
          tiers: [
            { id: w.tierIds[0], name: 'Both', regular_price_sgd: '0.00', day_refs: ['d0', 'd1'] },
            { id: w.tierIds[1], name: 'Second', regular_price_sgd: '0.00', day_refs: ['d1'] },
          ],
        },
      })

    const refused = await save([nextStart(), nextStart()], d => d)
    assert.equal(refused.status, 400, refused.text)
    assert.deepEqual(await movedMail('Cy Both', one), [])

    const starts = [nextStart(), nextStart()]
    const saved = await save(starts)
    assert.equal(saved.status, 200, saved.text)
    const told = await movedMail('Cy Both', one)
    assert.equal(told.length, 1, 'one email for one save')
    for (const d of [...starts, ...days.map(x => x.startsAt)]) {
      assert.ok(told[0]!.bodyRendered.includes(await when(one, d)), `names ${await when(one, d)}`)
    }
  })

  test('NTF-72 moving a workshop to another Location emails its ticket holders the new place and the old', async () => {
    const w = await twoDays('Moved place')
    const di = await member(one, 'Di Place')
    assert.equal((await checkout(di, w, 1)).status, 201)
    const res = await call(`/api/v1/portal/admin/workshops/${w.id}`, adminAtOne.headers, {
      method: 'PATCH',
      body: { location_id: one.otherLocationId },
    })
    assert.equal(res.status, 200, res.text)
    const places = await harness.db.select().from(schema.locations).where(eq(schema.locations.tenantId, one.id))
    const nameOf = (id: string) => places.find(p => p.id === id)!.name
    const told = await movedMail('Di Place', one)
    assert.equal(told.length, 1)
    assert.ok(told[0]!.bodyRendered.includes(nameOf(one.otherLocationId)) && told[0]!.bodyRendered.includes(nameOf(one.locationId)))
  })

  test('WSP-14 a workshop whose days are all over cannot be bought', async () => {
    const w = await workshop(one, adminAtOne, teacherAtOne, {
      name: 'Already happened',
      days: [{ capacity: 10, startsAt: new Date(Date.now() - 3 * DAY - slot++ * 3 * HOUR) }],
      tiers: [
        { name: 'Free', price: '0.00', days: [0] },
        { name: 'Paid', price: '50.00', days: [0] },
      ],
    })
    const ana = await member(one, 'Ana Too Late')
    const before = stripe.callsTo('checkout.sessions.create').length
    for (const tier of [0, 1]) {
      const res = await checkout(ana, w, tier)
      assert.equal(res.status, 400, res.text)
      assert.equal(res.body.error, 'workshop_ended')
    }
    assert.equal(stripe.callsTo('checkout.sessions.create').length, before)
    assert.equal((await bookingsOf(ana, w)).length, 0)
  })

  test('an early-bird price is charged until its cutoff on the app clock, and the regular price from then', async () => {
    const cutoff = new Date(Math.floor((Date.now() + 10 * DAY) / 60_000) * 60_000)
    const w = await workshop(one, adminAtOne, teacherAtOne, {
      name: 'Early bird retreat',
      days: [{ capacity: 10 }],
      tiers: [{ name: 'Full', price: '150.00', days: [0], earlyBird: { price: '120.00', cutoff } }],
    })
    const charged = async (who: Member) => {
      const before = stripe.callsTo('checkout.sessions.create').length
      const res = await checkout(who, w)
      assert.equal(res.status, 200, res.text)
      const created = stripe.callsTo('checkout.sessions.create').slice(before)
      assert.equal(created.length, 1)
      return (created[0]!.args[0] as { line_items: { price_data: { unit_amount: number } }[] }).line_items[0]!.price_data
        .unit_amount
    }
    try {
      harness.clock.set(new Date(cutoff.getTime() - 1000))
      assert.equal(await charged(await member(one, 'Ana Early')), 12000)
      harness.clock.set(cutoff)
      assert.equal(await charged(await member(one, 'Ana On Time')), 15000)
    } finally {
      harness.clock.reset()
    }
  })

  test('a workshop stops being sold when its last day ends on the app clock', async () => {
    const startsAt = nextStart()
    const w = await workshop(one, adminAtOne, teacherAtOne, {
      name: 'Ends by the clock',
      days: [{ capacity: 10, startsAt }],
      tiers: [{ name: 'Free', price: '0.00', days: [0] }, { name: 'Paid', price: '50.00', days: [0] }],
    })
    const ana = await member(one, 'Ana By The Clock')
    const before = stripe.callsTo('checkout.sessions.create').length
    try {
      harness.clock.set(new Date(startsAt.getTime() + 2 * HOUR)) // the day's end
      for (const tier of [0, 1]) {
        const res = await checkout(ana, w, tier)
        assert.equal(res.status, 400, res.text)
        assert.equal(res.body.error, 'workshop_ended')
      }
    } finally {
      harness.clock.reset()
    }
    assert.equal(stripe.callsTo('checkout.sessions.create').length, before)
    assert.equal((await bookingsOf(ana, w)).length, 0)
  })

  test('WSP-49 a workshop whose last day has ended cannot be cancelled, by either route, and its instructors’ pay stands; between its days it still can', async () => {
    const [first, second] = [nextStart(), nextStart()]
    const w = await workshop(one, adminAtOne, teacherAtOne, {
      name: 'Held and settled',
      days: [
        { capacity: 10, startsAt: first },
        { capacity: 10, startsAt: second },
      ],
      tiers: [{ name: 'Free', price: '0.00', days: [0, 1] }],
    })
    const stored = async () =>
      (await harness.db.select().from(schema.workshops).where(eq(schema.workshops.id, w.id)))[0]!
    const cancel = (path: string) =>
      call(`/api/v1/portal/admin/${path}/${w.id}/cancel`, adminAtOne.headers, { method: 'POST' })
    try {
      harness.clock.set(new Date(second.getTime() + 2 * HOUR + 1000))
      for (const path of ['workshops', 'schedule/workshops']) {
        const refused = await cancel(path)
        assert.equal(refused.status, 409, refused.text)
        assert.equal(refused.body.error, 'workshop_ended')
        assert.ok(refused.body.message)
      }
      assert.equal((await stored()).lifecycle, 'active')

      harness.clock.set(new Date(first.getTime() + 2 * HOUR + 1000))
      const cancelled = await cancel('workshops')
      assert.equal(cancelled.status, 200, cancelled.text)
      assert.equal((await stored()).lifecycle, 'cancelled')
    } finally {
      harness.clock.reset()
    }
  })

  test('WSP-55 a workshop whose last day has ended takes no further day, alone or in a whole save, and stays ended; between its days it still does', async () => {
    const [first, second] = [nextStart(), nextStart()]
    const w = await workshop(one, adminAtOne, teacherAtOne, {
      name: 'Held, no more days',
      days: [
        { capacity: 10, startsAt: first },
        { capacity: 10, startsAt: second },
      ],
      tiers: [{ name: 'Free', price: '0.00', days: [0, 1] }],
    })
    const path = `/api/v1/portal/admin/workshops/${w.id}`
    const detail = async () => {
      const res = await call(path, adminAtOne.headers)
      assert.equal(res.status, 200, res.text)
      return res.body.days as { id: string; starts_at: string; ends_at: string }[]
    }
    const before = await detail()
    const later = () => {
      const startsAt = new Date(nextStart().getTime() + 30 * DAY)
      return {
        room_id: one.roomId,
        starts_at: startsAt.toISOString(),
        ends_at: new Date(startsAt.getTime() + HOUR).toISOString(),
        capacity_online: 10,
      }
    }
    const add = () => call(`${path}/days`, adminAtOne.headers, { method: 'POST', body: { ord: 3, ...later() } })
    /** The whole save: the days given, by reference, and the one tier over them all. */
    const save = (days: Record<string, unknown>[]) =>
      call(`${path}/schedule`, adminAtOne.headers, {
        method: 'PUT',
        body: { days, tiers: [{ id: w.tierIds[0], name: 'Free', regular_price_sgd: '0.00', day_refs: days.map(d => d.ref) }] },
      })
    const kept = before.map(d => ({ id: d.id, ref: d.id, room_id: one.roomId, starts_at: d.starts_at, ends_at: d.ends_at, capacity_online: 10 }))
    try {
      harness.clock.set(new Date(second.getTime() + 2 * HOUR + 1000))
      for (const refused of [
        await add(),
        await save([...kept, { ref: 'new', ...later() }]),
        // The held days swapped for one to come.
        await save([{ ref: 'new', ...later() }]),
      ]) {
        assert.equal(refused.status, 409, refused.text)
        assert.equal(refused.body.error, 'workshop_ended')
        assert.ok(refused.body.message)
      }
      assert.deepEqual(await detail(), before)
      assert.equal((await call(`${path}/cancel`, adminAtOne.headers, { method: 'POST' })).body.error, 'workshop_ended')
      // Its record can still be saved as it is.
      assert.equal((await save(kept)).status, 200)

      harness.clock.set(new Date(first.getTime() + 2 * HOUR + 1000))
      const added = await add()
      assert.equal(added.status, 201, added.text)
    } finally {
      harness.clock.reset()
    }
  })

  test('WSP-50 a workshop day that has started keeps its date and time, alone or in a whole save, while its room, the instructors and their pay can still be corrected and a day to come still moves, though never into the past', async () => {
    const [first, second] = [nextStart(), nextStart()]
    const w = await workshop(one, adminAtOne, teacherAtOne, {
      name: 'Half held',
      days: [
        { capacity: 10, startsAt: first },
        { capacity: 10, startsAt: second },
      ],
      tiers: [{ name: 'Full', price: '0.00', days: [0, 1] }],
    })
    const stand = await staff(one, `Stand In ${run}`, 'instructor')
    const [spare] = await harness.db
      .insert(schema.rooms)
      .values({ tenantId: one.id, locationId: one.locationId, name: `Spare ${run}`, capacity: 10 })
      .returning({ id: schema.rooms.id })
    const days = async () => {
      const rows = await harness.db.select().from(schema.workshopDays).where(eq(schema.workshopDays.workshopId, w.id))
      return w.dayIds.map(id => rows.find(r => r.id === id)!)
    }
    const times = (startsAt: Date) => ({
      starts_at: startsAt.toISOString(),
      ends_at: new Date(startsAt.getTime() + 2 * HOUR).toISOString(),
    })
    const patchDay = (n: number, body: unknown) =>
      call(`/api/v1/portal/admin/workshops/${w.id}/days/${w.dayIds[n]}`, adminAtOne.headers, { method: 'PATCH', body })
    const save = (body: unknown) =>
      call(`/api/v1/portal/admin/workshops/${w.id}`, adminAtOne.headers, { method: 'PATCH', body })
    const dayBody = (n: number, startsAt: Date, roomId = one.roomId) => ({
      id: w.dayIds[n],
      ref: `d${n}`,
      room_id: roomId,
      ...times(startsAt),
      capacity_online: 10,
    })
    const tiers = [{ id: w.tierIds[0], name: 'Full', regular_price_sgd: '0.00', day_refs: ['d0', 'd1'] }]
    const before = await days()
    try {
      for (const into of [HOUR, 3 * HOUR]) {
        harness.clock.set(new Date(first.getTime() + into - 30 * 60_000))
        for (const by of [-DAY, 20 * DAY]) {
          const moved = times(new Date(first.getTime() + by))
          const alone = await patchDay(0, moved)
          assert.equal(alone.status, 409, alone.text)
          assert.equal(alone.body.error, 'workshop_day_started')
          assert.ok(alone.body.message)
          const whole = await save({
            main_instructor_pay_sgd: 5,
            days: [{ ...dayBody(0, first), ...moved }, dayBody(1, second)],
            tiers,
          })
          assert.equal(whole.status, 409, whole.text)
          assert.equal(whole.body.error, 'workshop_day_started')
        }
      }
      assert.deepEqual(await days(), before)

      // Day two starts right after: by now only day one has begun.
      harness.clock.set(new Date(first.getTime() + HOUR))
      const past = await patchDay(1, times(new Date(first.getTime() - DAY)))
      assert.equal(past.status, 400, past.text)
      assert.equal(past.body.error, 'starts_at_in_past')

      const later = new Date(second.getTime() + 20 * DAY)
      const corrected = await save({
        main_instructor_id: stand.staffId,
        main_instructor_pay_sgd: 80,
        days: [dayBody(0, first, spare!.id), dayBody(1, later)],
        tiers,
      })
      assert.equal(corrected.status, 200, corrected.text)
      const [one1, two2] = await days()
      assert.deepEqual([one1!.startsAt.getTime(), one1!.roomId], [first.getTime(), spare!.id])
      assert.equal(two2!.startsAt.getTime(), later.getTime())
      const roster = await harness.db
        .select()
        .from(schema.workshopInstructors)
        .where(eq(schema.workshopInstructors.workshopId, w.id))
      assert.deepEqual(roster.map(r => [r.instructorId, r.role, r.paySgd]), [[stand.staffId, 'main', '80.00']])
    } finally {
      harness.clock.reset()
    }
  })
})
