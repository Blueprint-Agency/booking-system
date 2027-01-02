import assert from 'node:assert/strict'
import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { after, before, describe, test } from 'node:test'
import { and, eq, inArray, isNull, ne, sql } from 'drizzle-orm'
import { integrationTestsEnabled, inTenantContext, SKIP_REASON, startTestApp, type TestApp } from './harness'
import { ownAccountId, stripeWebhookPath, type StripeFake } from './stripe-fake'
import { billed } from './billing-details-fixture'
import { inFlightTogether } from './in-flight'

const run = Date.now().toString(36)
const DOMAIN = `${run}.package-purchase.test`
// Not ending in "Flow" / "Bundle": isolation.test.ts purges by those suffixes.
const NAME = `Purchase ${run}`
const CLASS_TYPE_NAME = `Purchase class type ${run}`
const SECOND_LOCATION_NAME = `Purchase second premises ${run}`
/** The only signature the fake provider accepts; anything else fails the check. */
const GOOD_SIGNATURE = 't=1,v1=package-purchase'
const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR

/**
 * Buying packages over real HTTP: checkout, the payment provider's
 * webhook, and every rule checkout applies before a member is charged.
 *
 * Written from the PKG and PAY rows of the Scenario Inventory
 * (`docs/md/test-scenarios.md`). Every test acts through a route and then reads
 * the rows it left — the package, the Purchase, the payment — not just the
 * response. The payment provider is the one fake (`stripe-fake.ts`): a checkout
 * records the session it asked for, and a test "pays" by delivering that
 * session back through the webhook, signed or not.
 */
describe('buying packages over HTTP', { skip: integrationTestsEnabled ? false : SKIP_REASON }, () => {
  let harness!: TestApp
  let schema!: typeof import('../db/schema')
  let jobs!: typeof import('../jobs')
  let classTypesSvc!: typeof import('../services/catalog/class-types')
  let fake!: StripeFake

  type Staff = { id: string; headers: Record<string, string> }
  type Studio = {
    id: string
    slug: string
    timezone: string
    locationId: string
    roomId: string
    secondLocationId: string
    secondRoomId: string
    classTypeId: string
    admin: Staff
    instructor: Staff
    bundleId: string
    unlimitedId: string
    trialId: string
    freeTrialId: string
    ptId: string
    rateSgd: string
    /** Two Entities of its own, and what is sold in each (the trial rules are per Entity). */
    yoga: EntityKit
    pilates: EntityKit
  }
  type EntityKit = {
    id: string
    /** Priced 20.00 and free. */
    trialId: string
    freeTrialId: string
    bundleId: string
    ptId: string
    /** A 1on1 PT trial (priced 90.00, free) and a 2on1 PT package that is no trial. */
    ptTrialId: string
    freePtTrialId: string
    pt2on1Id: string
  }
  type Member = { clientId: string; email: string; headers: Record<string, string> }

  let one!: Studio
  let two!: Studio

  const json = { 'Content-Type': 'application/json' }
  const emailFor = (name: string) => `${name}@${DOMAIN}`

  async function expectStatus(res: Response, status: number, error?: string): Promise<Record<string, any>> {
    const text = await res.text()
    assert.equal(res.status, status, text)
    const body = text ? (JSON.parse(text) as Record<string, any>) : {}
    if (error !== undefined) assert.equal(body.error, error, text)
    return body
  }

  /* ── fixtures ───────────────────────────────────────────────────────── */

  async function staffAt(tenant: { id: string; slug: string }, name: string, role: 'admin' | 'instructor'): Promise<Staff> {
    const email = emailFor(`${name}-${tenant.slug}`)
    const headers = await harness.signInAs('staff', email, tenant)
    const [user] = await harness.db.select({ id: schema.staffAuthUsers.id }).from(schema.staffAuthUsers).where(eq(schema.staffAuthUsers.email, email))
    const [row] = await harness.db
      .insert(schema.staffUsers)
      .values({ tenantId: tenant.id, email, name, role, status: 'active', authUserId: user!.id })
      .returning({ id: schema.staffUsers.id })
    return { id: row!.id, headers }
  }

  async function catalogue(tenantId: string, values: Partial<typeof schema.classPackages.$inferInsert> & { kind: 'credit_bundle' | 'unlimited' }): Promise<string> {
    const [row] = await harness.db
      .insert(schema.classPackages)
      .values({ tenantId, name: `${NAME} ${values.kind}`, priceSgd: '150.00', status: 'active', ...values })
      .returning({ id: schema.classPackages.id })
    return row!.id
  }

  async function studio(tenant: { id: string; slug: string }): Promise<Studio> {
    const [location] = await harness.db.select().from(schema.locations).where(eq(schema.locations.tenantId, tenant.id)).limit(1)
    assert.ok(location, `expected a seeded location for ${tenant.slug}`)
    const [room] = await harness.db.select().from(schema.rooms).where(eq(schema.rooms.locationId, location.id)).limit(1)
    assert.ok(room, `expected a seeded room for ${tenant.slug}`)
    const [second] = await harness.db
      .insert(schema.locations)
      .values({ tenantId: tenant.id, name: SECOND_LOCATION_NAME })
      .returning({ id: schema.locations.id })
    const [secondRoom] = await harness.db
      .insert(schema.rooms)
      .values({ tenantId: tenant.id, locationId: second!.id, name: `Room ${run}`, capacity: 20 })
      .returning({ id: schema.rooms.id })
    const [row] = await harness.db.select({ timezone: schema.tenants.timezone }).from(schema.tenants).where(eq(schema.tenants.id, tenant.id))
    const [policy] = await harness.db.select().from(schema.globalPolicy).where(eq(schema.globalPolicy.tenantId, tenant.id))
    assert.ok(policy, `expected a seeded policy for ${tenant.slug}`)

    const classType = await classTypesSvc.createClassType(tenant.id, { name: CLASS_TYPE_NAME })
    const admin = await staffAt(tenant, 'admin', 'admin')
    const instructor = await staffAt(tenant, 'instructor', 'instructor')
    await harness.db.insert(schema.instructors).values({ tenantId: tenant.id, staffUserId: instructor.id })

    const [pt] = await harness.db
      .insert(schema.ptPackages)
      .values({ tenantId: tenant.id, name: `${NAME} pt`, sessionType: '1on1', numSessions: 5, validityDays: 90, priceSgd: '400.00' })
      .returning({ id: schema.ptPackages.id })

    // Positions well after the studio's own Entity, so a package made with none
    // named still goes in that one.
    const entityKit = async (name: string, position: number): Promise<EntityKit> => {
      const [entity] = await harness.db
        .insert(schema.entities)
        .values({ tenantId: tenant.id, name: `${NAME} ${name}`, slug: `${name.toLowerCase()}-${run}`, position })
        .returning({ id: schema.entities.id })
      const entityId = entity!.id
      const ptAt = async (values: Partial<typeof schema.ptPackages.$inferInsert> & { name: string }) => {
        const [ptRow] = await harness.db
          .insert(schema.ptPackages)
          .values({ tenantId: tenant.id, entityId, sessionType: '1on1', numSessions: 5, validityDays: 90, priceSgd: '400.00', ...values, name: `${NAME} ${name} ${values.name}` })
          .returning({ id: schema.ptPackages.id })
        return ptRow!.id
      }
      return {
        id: entityId,
        trialId: await catalogue(tenant.id, { kind: 'credit_bundle', isTrial: true, entityId, credits: 1, validityDays: 14, priceSgd: '20.00', name: `${NAME} ${name} trial` }),
        freeTrialId: await catalogue(tenant.id, { kind: 'credit_bundle', isTrial: true, entityId, credits: 1, validityDays: 14, priceSgd: '0.00', name: `${NAME} ${name} free trial` }),
        bundleId: await catalogue(tenant.id, { kind: 'credit_bundle', entityId, credits: 10, validityDays: 90, name: `${NAME} ${name} bundle` }),
        ptId: await ptAt({ name: 'pt' }),
        ptTrialId: await ptAt({ name: 'pt trial', isTrial: true, numSessions: 1, validityDays: 30, priceSgd: '90.00' }),
        freePtTrialId: await ptAt({ name: 'free pt trial', isTrial: true, numSessions: 1, validityDays: 30, priceSgd: '0.00' }),
        pt2on1Id: await ptAt({ name: 'pt 2on1', sessionType: '2on1' }),
      }
    }

    return {
      ...tenant,
      yoga: await entityKit('Yoga', 100),
      pilates: await entityKit('Pilates', 101),
      timezone: row!.timezone,
      locationId: location.id,
      roomId: room.id,
      secondLocationId: second!.id,
      secondRoomId: secondRoom!.id,
      classTypeId: classType.id,
      admin,
      instructor,
      bundleId: await catalogue(tenant.id, { kind: 'credit_bundle', credits: 10, validityDays: 90 }),
      unlimitedId: await catalogue(tenant.id, { kind: 'unlimited', durationMonths: 3, priceSgd: '300.00' }),
      trialId: await catalogue(tenant.id, { kind: 'credit_bundle', isTrial: true, credits: 1, validityDays: 14, priceSgd: '20.00' }),
      freeTrialId: await catalogue(tenant.id, { kind: 'credit_bundle', isTrial: true, credits: 1, validityDays: 14, priceSgd: '0.00', name: `${NAME} free trial` }),
      ptId: pt!.id,
      rateSgd: policy.crossLocationRateSgd,
    }
  }

  let members = 0
  async function member(at: Studio): Promise<Member> {
    const email = emailFor(`member-${members++}-${at.slug}`)
    const headers = await harness.signInAs('client', email, at)
    const [user] = await harness.db.select({ id: schema.clientAuthUsers.id }).from(schema.clientAuthUsers).where(eq(schema.clientAuthUsers.email, email))
    const [client] = await harness.db
      .insert(schema.clients)
      .values({ tenantId: at.id, email, name: 'Mia', phone: '+6580000000', authUserId: user!.id })
      .returning({ id: schema.clients.id })
    return { clientId: client!.id, email, headers }
  }

  type HeldKind = 'credit_bundle' | 'unlimited' | 'pt'
  /** A package the member already holds, as an earlier purchase would have left it. */
  async function holds(
    at: Studio,
    who: Member,
    kind: HeldKind,
    options: {
      expiresAt?: Date | null
      active?: boolean
      locationId?: string
      durationMonths?: number
      crossLocation?: string | null
      /** A Credit Bundle ticked as a trial; its default source is the studio's trial catalogue package. */
      trial?: boolean
      /** The catalogue package behind it, when not the studio's own; `null` for one imported with none. */
      source?: { class: string } | { pt: string } | null
    } = {},
  ): Promise<string> {
    const unlimited = kind === 'unlimited'
    const own = kind === 'pt' ? { pt: at.ptId } : { class: options.trial ? at.trialId : { credit_bundle: at.bundleId, unlimited: at.unlimitedId }[kind] }
    const source = options.source === undefined ? own : options.source
    const [row] = await harness.db
      .insert(schema.clientPackages)
      .values({
        tenantId: at.id,
        clientId: who.clientId,
        kind,
        isTrial: options.trial ?? false,
        sourceClassPackageId: source && 'class' in source ? source.class : null,
        sourcePtPackageId: source && 'pt' in source ? source.pt : null,
        locationId: unlimited ? (options.locationId ?? at.locationId) : null,
        durationMonths: unlimited ? (options.durationMonths ?? 3) : null,
        validityDays: unlimited ? null : 90,
        crossLocationPaidSgd: options.crossLocation ?? null,
        creditsOrSessionsRemaining: unlimited ? null : 5,
        expiresAt: options.expiresAt ?? null,
        active: options.active ?? true,
        amountPaidSgd: '100.00',
        listPriceSgd: '100.00',
      })
      .returning({ id: schema.clientPackages.id })
    return row!.id
  }

  async function addClass(at: Studio, options: { startsIn?: number; atSecond?: boolean } = {}): Promise<string> {
    const startsAt = new Date(harness.clock.now().getTime() + (options.startsIn ?? 3 * DAY))
    const [row] = await harness.db
      .insert(schema.classes)
      .values({
        tenantId: at.id,
        classTypeId: at.classTypeId,
        mainInstructorId: at.instructor.id,
        locationId: options.atSecond ? at.secondLocationId : at.locationId,
        roomId: options.atSecond ? at.secondRoomId : at.roomId,
        startsAt,
        endsAt: new Date(startsAt.getTime() + HOUR),
        capacityOnline: 10,
        creditCost: 1,
        createdByStaffId: at.instructor.id,
      })
      .returning({ id: schema.classes.id })
    return row!.id
  }

  /* ── requests ───────────────────────────────────────────────────────── */

  const checkout = async (who: Member, body: Record<string, unknown>) =>
    harness.app.request('/api/v1/me/checkout/package', {
      method: 'POST',
      headers: { ...who.headers, ...json },
      body: JSON.stringify(await billed(harness.app, who.headers, body)),
    })

  const buyClass = (who: Member, packageId: string, extra: Record<string, unknown> = {}) =>
    checkout(who, { package_kind: 'class', package_id: packageId, ...extra })

  const post = (who: Member, path: string, body: unknown) =>
    harness.app.request(path, { method: 'POST', headers: { ...who.headers, ...json }, body: JSON.stringify(body) })

  const book = (who: Member, classId: string) => post(who, '/api/v1/me/bookings/class', { class_id: classId })

  const get = async (who: Member, path: string) => expectStatus(await harness.app.request(path, { headers: who.headers }), 200)

  /** The session the last checkout asked the provider for. */
  function lastSession(): { account: string | null; params: { metadata: Record<string, string>; line_items: any[] } } {
    const call = fake.callsTo('checkout.sessions.create').at(-1)
    assert.ok(call, 'no checkout session was created')
    return { account: call.account, params: call.args[0] as any }
  }

  const sessionTotal = (params: { line_items: any[] }) =>
    params.line_items.reduce((n: number, l: any) => n + l.price_data.unit_amount * (l.quantity ?? 1), 0)

  type Delivery = {
    intent?: string
    signature?: string
    endpoint?: string
    metadata?: Record<string, string>
    /** Which of the checkout events, and what it says of the money; paid on completion by default. */
    type?: 'checkout.session.completed' | 'checkout.session.async_payment_succeeded'
    paymentStatus?: 'paid' | 'unpaid'
    /** What the session captured, in cents, when the card paid less than the session asked (a Part Payment). */
    amountTotal?: number
  }

  /** The provider's checkout-completed delivery for the last session, paid in full. */
  async function deliver(options: Delivery = {}): Promise<Response> {
    const { params } = lastSession()
    const event = {
      id: `evt_${randomUUID()}`,
      type: options.type ?? 'checkout.session.completed',
      data: {
        object: {
          id: `cs_${randomUUID()}`,
          payment_intent: options.intent ?? `pi_${randomUUID()}`,
          payment_status: options.paymentStatus ?? 'paid',
          amount_total: options.amountTotal ?? sessionTotal(params),
          metadata: options.metadata ?? params.metadata,
        },
      },
    }
    // The studio's own endpoint: the one whose member the session was for.
    const endpoint = options.endpoint ?? stripeWebhookPath(params.metadata.tenant_id === two.id ? two.slug : one.slug)
    return harness.app.request(endpoint, {
      method: 'POST',
      headers: { ...json, 'stripe-signature': options.signature ?? GOOD_SIGNATURE },
      body: JSON.stringify(event),
    })
  }

  /** Check out and pay: the checkout, then the webhook. Returns the package granted. */
  async function purchase(who: Member, body: Record<string, unknown>) {
    await expectStatus(await checkout(who, body), 200)
    await expectStatus(await deliver(), 200)
    const [granted] = await packagesOf(who).then(rows => rows.filter(r => r.sourceClassPackageId === body.package_id || r.sourcePtPackageId === body.package_id).slice(-1))
    assert.ok(granted, 'the webhook granted nothing')
    return granted
  }

  /* ── state ──────────────────────────────────────────────────────────── */

  const packagesOf = (who: Member) =>
    harness.db.select().from(schema.clientPackages).where(eq(schema.clientPackages.clientId, who.clientId)).orderBy(schema.clientPackages.purchasedAt)
  const purchasesOf = (who: Member) => harness.db.select().from(schema.purchases).where(eq(schema.purchases.clientId, who.clientId))
  const paymentsOf = (who: Member) => harness.db.select().from(schema.stripePayments).where(eq(schema.stripePayments.clientId, who.clientId))
  const pkg = async (id: string) => {
    const [row] = await harness.db.select().from(schema.clientPackages).where(eq(schema.clientPackages.id, id))
    assert.ok(row, `no package ${id}`)
    return row
  }
  const sessionsAsked = () => fake.callsTo('checkout.sessions.create').length

  /** Nothing was charged or recorded: no provider session, no Purchase, no package. */
  async function assertNothingSold(who: Member, sessionsBefore: number, packagesBefore = 0): Promise<void> {
    assert.equal(sessionsAsked(), sessionsBefore, 'the provider was asked for a session')
    assert.equal((await purchasesOf(who)).length, 0, 'a Purchase was opened')
    assert.equal((await packagesOf(who)).length, packagesBefore, 'a package was granted')
  }

  /**
   * The fake provider, with both studios selling on accounts of their own —
   * the only way a studio sells at all.
   */
  async function installFake(): Promise<StripeFake> {
    const installed = (await import('./stripe-fake')).installStripeFake()
    installed.ownAccount(harness.tenants.one)
    installed.ownAccount(harness.tenants.two)
    installed.reply('customers.create', () => ({ id: `cus_${randomUUID().slice(0, 8)}` }))
    installed.reply('checkout.sessions.create', () => {
      const id = `cs_${randomUUID()}`
      return { id, url: `https://pay.example.test/${id}` }
    })
    installed.reply('webhooks.constructEvent', (body: unknown, signature: unknown) => {
      if (signature !== GOOD_SIGNATURE) throw new Error('No signatures found matching the expected signature for payload')
      return JSON.parse(String(body))
    })
    installed.reply('paymentIntents.retrieve', intentAtProvider)
    return installed
  }

  /** Intents the provider has given back in full, with what each captured in cents. */
  const refundedAtProvider = new Map<string, number>()

  /** A payment intent as the provider reads it back, with its latest charge. */
  function intentAtProvider(id: unknown) {
    const captured = refundedAtProvider.get(String(id))
    return {
      id,
      latest_charge: {
        id: `ch_${String(id)}`,
        receipt_url: null,
        // What the provider says of a charge given back from its dashboard.
        ...(captured === undefined
          ? {}
          : { amount: captured, amount_captured: captured, amount_refunded: captured, refunded: true }),
      },
    }
  }

  /**
   * The provider's `charge.refunded` delivery for a whole refund, as its
   * dashboard sends it, to studio one's own endpoint.
   */
  async function deliverRefund(intent: string, capturedCents: number, metadata: Record<string, string> = {}): Promise<Response> {
    refundedAtProvider.set(intent, capturedCents)
    const event = {
      id: `evt_${randomUUID()}`,
      type: 'charge.refunded',
      data: {
        object: {
          id: `ch_${intent}`,
          payment_intent: intent,
          amount: capturedCents,
          amount_captured: capturedCents,
          amount_refunded: capturedCents,
          refunded: true,
          metadata,
        },
      },
    }
    return harness.app.request(stripeWebhookPath(one.slug), {
      method: 'POST',
      headers: { ...json, 'stripe-signature': GOOD_SIGNATURE },
      body: JSON.stringify(event),
    })
  }

  /** A studio Admin acting in the portal. */
  const asAdmin = (method: 'GET' | 'POST' | 'PATCH', path: string, body?: unknown) =>
    harness.app.request(`/api/v1/portal/admin${path}`, {
      method,
      headers: { ...one.admin.headers, ...json },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })

  before(async () => {
    harness = await startTestApp()
    schema = await import('../db/schema')
    jobs = await import('../jobs')
    classTypesSvc = inTenantContext(await import('../services/catalog/class-types'))

    fake = await installFake()

    one = await studio(harness.tenants.one)
    two = await studio(harness.tenants.two)
  })

  after(async () => {
    if (!harness) return
    fake?.restore()
    const ours = `%@${DOMAIN}`
    const clients = sql`SELECT id FROM clients WHERE email LIKE ${ours}`
    const staff = sql`SELECT id FROM staff_users WHERE email LIKE ${ours}`
    await harness.db.execute(sql`DELETE FROM audit_log WHERE actor_staff_id IN (${staff})`)
    await harness.db.execute(sql`DELETE FROM cancellations WHERE client_id IN (${clients})`)
    await harness.db.execute(sql`DELETE FROM manual_adjustments WHERE client_id IN (${clients})`)
    await harness.db.execute(sql`DELETE FROM bookings WHERE client_id IN (${clients})`)
    await harness.db.execute(sql`DELETE FROM stripe_payments WHERE client_id IN (${clients})`)
    await harness.db.execute(sql`DELETE FROM promo_code_redemptions WHERE client_id IN (${clients})`)
    await harness.db.execute(sql`DELETE FROM client_packages WHERE client_id IN (${clients})`)
    await harness.db.execute(sql`DELETE FROM receipts WHERE client_id IN (${clients})`)
    await harness.db.execute(sql`DELETE FROM purchases WHERE client_id IN (${clients})`)
    await harness.db.execute(sql`DELETE FROM payment_customers WHERE client_id IN (${clients})`)
    await harness.db.execute(sql`DELETE FROM email_log WHERE recipient_email LIKE ${ours}`)
    await harness.db.execute(sql`DELETE FROM client_billing_details WHERE client_id IN (SELECT id FROM clients WHERE email LIKE ${ours})`)
    await harness.db.execute(sql`DELETE FROM clients WHERE email LIKE ${ours}`)
    await harness.db.execute(sql`DELETE FROM promo_code_products WHERE promo_code_id IN (SELECT id FROM promo_codes WHERE created_by_staff_id IN (${staff}))`)
    await harness.db.execute(sql`DELETE FROM promo_codes WHERE created_by_staff_id IN (${staff})`)
    await harness.db.execute(sql`DELETE FROM promotions WHERE created_by_staff_id IN (${staff})`)
    await harness.db.execute(sql`DELETE FROM class_packages WHERE name LIKE ${`${NAME}%`}`)
    await harness.db.execute(sql`DELETE FROM pt_packages WHERE name LIKE ${`${NAME}%`}`)
    await harness.db.execute(sql`DELETE FROM entities WHERE name LIKE ${`${NAME}%`}`)
    await harness.db.execute(sql`DELETE FROM classes WHERE created_by_staff_id IN (${staff})`)
    await harness.db.execute(sql`DELETE FROM rooms WHERE location_id IN (SELECT id FROM locations WHERE name = ${SECOND_LOCATION_NAME})`)
    await harness.db.execute(sql`DELETE FROM locations WHERE name = ${SECOND_LOCATION_NAME}`)
    await harness.db.execute(sql`DELETE FROM class_types WHERE name = ${CLASS_TYPE_NAME}`)
    await harness.db.execute(sql`DELETE FROM instructors WHERE staff_user_id IN (${staff})`)
    await harness.db.execute(sql`DELETE FROM staff_users WHERE email LIKE ${ours}`)
    await harness.db.execute(sql`DELETE FROM client_auth_users WHERE email LIKE ${ours}`)
    await harness.db.execute(sql`DELETE FROM staff_auth_users WHERE email LIKE ${ours}`)
    await harness.close()
  })

  /* ── buying through checkout and the webhook ────────────────────────── */

  test('PAY-17, PKG-05 a Credit Bundle is granted only when the webhook confirms payment: one Purchase for the amount paid, the package Dormant and listed on the account', async () => {
    const mia = await member(one)
    const started = await expectStatus(await buyClass(mia, one.bundleId), 200)
    assert.match(started.url, /^https:\/\/pay\.example\.test\//)
    const { params } = lastSession()
    assert.equal(sessionTotal(params), 15000, 'the session charges the List Price')
    assert.equal(params.metadata.client_id, mia.clientId)

    // Paying has not happened yet: the sale is open and nothing is granted.
    const [open] = await purchasesOf(mia)
    assert.ok(open)
    assert.equal(open.status, 'open')
    assert.equal(open.totalSgd, '150.00')
    assert.equal(open.amountPaidSgd, '0.00')
    assert.equal((await packagesOf(mia)).length, 0, 'granted before the money arrived')
    const before = await get(mia, '/api/v1/me/packages')
    assert.equal(before.client_packages.length, 0)

    const intent = `pi_${randomUUID()}`
    await expectStatus(await deliver({ intent }), 200)

    const purchases = await purchasesOf(mia)
    assert.equal(purchases.length, 1, 'one Purchase')
    const [sale] = purchases
    assert.equal(sale!.totalSgd, '150.00')
    assert.equal(sale!.amountPaidSgd, '150.00')
    assert.notEqual(sale!.status, 'open', 'the Purchase is settled')

    const [payment, ...morePayments] = await paymentsOf(mia)
    assert.equal(morePayments.length, 0)
    assert.equal(payment!.paymentIntentId, intent)
    assert.equal(payment!.amountSgd, '150.00')
    assert.equal(payment!.status, 'succeeded')
    assert.equal(payment!.purchaseId, sale!.id)
    assert.equal(payment!.providerAccountId, ownAccountId(one), "on the studio's own account, the one that signed the delivery")

    const [granted, ...more] = await packagesOf(mia)
    assert.equal(more.length, 0)
    assert.equal(payment!.clientPackageId, granted!.id)
    assert.equal(granted!.kind, 'credit_bundle')
    assert.equal(granted!.sourceClassPackageId, one.bundleId)
    assert.equal(granted!.purchaseId, sale!.id)
    assert.equal(granted!.creditsOrSessionsRemaining, 10)
    assert.equal(granted!.validityDays, 90, 'the catalogue validity is frozen on the sale')
    assert.equal(granted!.expiresAt, null, 'Dormant until its first booking')
    assert.equal(granted!.active, true)
    assert.equal(granted!.amountPaidSgd, '150.00')
    assert.equal(granted!.listPriceSgd, '150.00')

    const listed = await get(mia, '/api/v1/me/packages')
    assert.deepEqual(
      listed.client_packages.map((p: any) => [p.id, p.kind, p.credits_or_sessions_remaining, p.dormant]),
      [[granted!.id, 'credit_bundle', 10, true]],
    )
  })

  test('PAY-17 an Unlimited Plan and a priced Trial Pass are bought the same way, each landing Dormant', async () => {
    const leo = await member(one)
    const plan = await purchase(leo, { package_kind: 'class', package_id: one.unlimitedId, location_id: one.locationId })
    assert.equal(plan.kind, 'unlimited')
    assert.equal(plan.locationId, one.locationId, 'the Home Location picked at checkout')
    assert.equal(plan.durationMonths, 3)
    assert.equal(plan.creditsOrSessionsRemaining, null)
    assert.equal(plan.expiresAt, null)
    assert.equal(plan.amountPaidSgd, '300.00')

    const ivy = await member(one)
    const trial = await purchase(ivy, { package_kind: 'class', package_id: one.trialId })
    assert.equal(trial.kind, 'credit_bundle')
    assert.equal(trial.isTrial, true)
    assert.equal(trial.creditsOrSessionsRemaining, 1)
    assert.equal(trial.validityDays, 14)
    assert.equal(trial.expiresAt, null)
    assert.equal(trial.amountPaidSgd, '20.00')

    for (const who of [leo, ivy]) {
      const [sale] = await purchasesOf(who)
      assert.equal(sale!.amountPaidSgd, sale!.totalSgd)
      const [payment] = await paymentsOf(who)
      assert.equal(payment!.status, 'succeeded')
    }
  })

  test('PAY-14 the same success webhook delivered twice grants one package and records one Purchase and one payment', async () => {
    const ana = await member(one)
    await expectStatus(await buyClass(ana, one.bundleId), 200)
    const intent = `pi_${randomUUID()}`
    await expectStatus(await deliver({ intent }), 200)
    await expectStatus(await deliver({ intent }), 200)

    assert.equal((await packagesOf(ana)).length, 1, 'one package')
    const purchases = await purchasesOf(ana)
    assert.equal(purchases.length, 1, 'one Purchase')
    assert.equal(purchases[0]!.amountPaidSgd, '150.00', 'the redelivery did not pay twice')
    assert.equal((await paymentsOf(ana)).length, 1, 'one payment')
    assert.equal((await packagesOf(ana))[0]!.creditsOrSessionsRemaining, 10)
  })

  test('PAY-46 a checkout completed but not yet paid grants nothing; the async-payment-succeeded webhook then grants once', async () => {
    const kai = await member(one)
    await expectStatus(await buyClass(kai, one.bundleId), 200)
    const intent = `pi_${randomUUID()}`

    // The member left the provider's page; an asynchronous method is still settling.
    await expectStatus(await deliver({ intent, paymentStatus: 'unpaid' }), 200)
    assert.equal((await packagesOf(kai)).length, 0, 'granted before the money arrived')
    assert.equal((await paymentsOf(kai)).length, 0, 'a payment recorded before the money arrived')
    const [open] = await purchasesOf(kai)
    assert.equal(open!.status, 'open')
    assert.equal(open!.amountPaidSgd, '0.00')

    await expectStatus(await deliver({ intent, type: 'checkout.session.async_payment_succeeded' }), 200)
    const [granted, ...more] = await packagesOf(kai)
    assert.equal(more.length, 0)
    assert.equal(granted!.creditsOrSessionsRemaining, 10)
    const [payment] = await paymentsOf(kai)
    assert.equal(payment!.paymentIntentId, intent)
    assert.equal(payment!.status, 'succeeded')
    assert.equal(payment!.clientPackageId, granted!.id)
    const [sale] = await purchasesOf(kai)
    assert.equal(sale!.amountPaidSgd, '150.00')

    // Redelivered, or arriving after a completion that was already paid: nothing more.
    await expectStatus(await deliver({ intent, type: 'checkout.session.async_payment_succeeded' }), 200)
    await expectStatus(await deliver({ intent }), 200)
    assert.equal((await packagesOf(kai)).length, 1, 'one package')
    assert.equal((await paymentsOf(kai)).length, 1, 'one payment')
    assert.equal((await purchasesOf(kai))[0]!.amountPaidSgd, '150.00')
  })

  /* ── what changed between checkout and payment ──────────────────────── */

  /** The member's package as the Admin's client page lists it, with its Refund state. */
  async function adminSees(who: Member, clientPackageId: string): Promise<Record<string, any>> {
    const detail = await expectStatus(await asAdmin('GET', `/clients/${who.clientId}`), 200)
    const listed = [...detail.packages, ...detail.past_packages].find((p: any) => p.id === clientPackageId)
    assert.ok(listed, "the package is not on the Admin's client page")
    return listed
  }

  test('PAY-59 a package archived between checkout and payment is granted when the payment lands, and the Admin sees it and can refund it', async () => {
    const retiring = await catalogue(one.id, { kind: 'credit_bundle', credits: 10, validityDays: 90, name: `${NAME} retiring bundle` })
    const ada = await member(one)
    await expectStatus(await buyClass(ada, retiring), 200)
    await expectStatus(await asAdmin('POST', `/class-packages/${retiring}/archive`), 200)

    const intent = `pi_${randomUUID()}`
    await expectStatus(await deliver({ intent }), 200)

    const [payment, ...morePayments] = await paymentsOf(ada)
    assert.equal(morePayments.length, 0)
    assert.equal(payment!.paymentIntentId, intent, 'the money is recorded')
    assert.equal(payment!.status, 'succeeded')
    assert.equal(payment!.amountSgd, '150.00')
    const [sale] = await purchasesOf(ada)
    assert.equal(sale!.status, 'paid')
    assert.equal(sale!.amountPaidSgd, '150.00')
    const [granted, ...more] = await packagesOf(ada)
    assert.equal(more.length, 0)
    assert.equal(granted!.sourceClassPackageId, retiring, 'the member gets what they paid for')
    assert.equal(granted!.purchaseId, sale!.id)
    assert.equal(granted!.creditsOrSessionsRemaining, 10)
    assert.equal(granted!.active, true)
    assert.equal(payment!.clientPackageId, granted!.id)

    const listed = await adminSees(ada, granted!.id)
    assert.equal(listed.refundable, true)
    assert.equal(listed.refund_amount_sgd, '150.00')
    const asked = fake.callsTo('refunds.create').length
    await expectStatus(await asAdmin('POST', `/clients/${ada.clientId}/packages/${granted!.id}/refund`, { reason: 'Plan retired' }), 200)
    const [call, ...moreCalls] = fake.callsTo('refunds.create').slice(asked)
    assert.equal(moreCalls.length, 0)
    assert.equal((call!.args[0] as { payment_intent: string }).payment_intent, intent, 'the Refund returns this payment')
  })

  test('PAY-59 a Part Payment whose package was archived before the Balance was cleared is granted on the payment that settles it', async () => {
    const retiring = await catalogue(one.id, { kind: 'credit_bundle', credits: 10, validityDays: 90, name: `${NAME} retiring part-paid bundle` })
    const bo = await member(one)
    await expectStatus(await buyClass(bo, retiring), 200)
    // The first card covers S$50 of the S$150.
    await expectStatus(await deliver({ intent: `pi_${randomUUID()}`, amountTotal: 5000 }), 200)
    const [open] = await purchasesOf(bo)
    assert.equal(open!.status, 'open')
    assert.equal(open!.amountPaidSgd, '50.00')

    await expectStatus(await asAdmin('POST', `/class-packages/${retiring}/archive`), 200)

    // Weeks later the member clears the rest.
    await expectStatus(await post(bo, `/api/v1/me/purchases/${open!.id}/resume`, {}), 200)
    await expectStatus(await deliver(), 200)

    const [sale] = await purchasesOf(bo)
    assert.equal(sale!.status, 'paid')
    assert.equal(sale!.amountPaidSgd, '150.00')
    const payments = await paymentsOf(bo)
    assert.deepEqual(payments.map(p => [p.amountSgd, p.status]).sort(), [['100.00', 'succeeded'], ['50.00', 'succeeded']])
    const [granted, ...more] = await packagesOf(bo)
    assert.equal(more.length, 0)
    assert.equal(granted!.sourceClassPackageId, retiring)
    assert.equal(granted!.purchaseId, sale!.id)
    assert.equal((await adminSees(bo, granted!.id)).refundable, true)
  })

  test('PAY-132 the payment page for a new sale and the one for its Balance both hide Link, asked for in the API version that documents it', async () => {
    const bundle = await catalogue(one.id, { kind: 'credit_bundle', credits: 10, validityDays: 90, name: `${NAME} no-link bundle` })
    const cy = await member(one)
    const before = sessionsAsked()
    await expectStatus(await buyClass(cy, bundle), 200)
    await expectStatus(await deliver({ intent: `pi_${randomUUID()}`, amountTotal: 5000 }), 200)
    const [open] = await purchasesOf(cy)
    await expectStatus(await post(cy, `/api/v1/me/purchases/${open!.id}/resume`, {}), 200)

    const asked = fake.callsTo('checkout.sessions.create').slice(before)
    assert.equal(asked.length, 2, 'the sale, then its Balance')
    for (const { args } of asked) {
      assert.deepEqual((args[0] as { wallet_options?: unknown }).wallet_options, { link: { display: 'never' } })
      assert.deepEqual(args[1], { apiVersion: '2025-04-30.basil' })
    }
  })

  test('PAY-59 a PT package whose Bound Instructor was archived between checkout and payment is granted, bound to them, and the Admin sees it and can refund it', async () => {
    const [bound] = await harness.db
      .insert(schema.ptPackages)
      .values({ tenantId: one.id, name: `${NAME} bound pt`, sessionType: '1on1', numSessions: 5, validityDays: 90, priceSgd: '400.00', instructorBound: true })
      .returning({ id: schema.ptPackages.id })
    const leaver = await staffAt(one, 'leaver', 'instructor')
    await harness.db.insert(schema.instructors).values({ tenantId: one.id, staffUserId: leaver.id, permissions: ['take_pt_bookings'] })

    const cy = await member(one)
    await expectStatus(await checkout(cy, { package_kind: 'pt', package_id: bound!.id, instructor_id: leaver.id }), 200)
    await expectStatus(await asAdmin('POST', `/staff/${leaver.id}/archive`), 200)

    const intent = `pi_${randomUUID()}`
    await expectStatus(await deliver({ intent }), 200)

    const [payment] = await paymentsOf(cy)
    assert.equal(payment!.paymentIntentId, intent, 'the money is recorded')
    assert.equal(payment!.status, 'succeeded')
    const [sale] = await purchasesOf(cy)
    assert.equal(sale!.status, 'paid')
    const [granted, ...more] = await packagesOf(cy)
    assert.equal(more.length, 0)
    assert.equal(granted!.sourcePtPackageId, bound!.id)
    assert.equal(granted!.boundInstructorId, leaver.id, 'bound to the instructor the member picked, archived and visibly so')
    assert.equal(payment!.clientPackageId, granted!.id)
    assert.equal((await adminSees(cy, granted!.id)).refundable, true)
  })

  test('PAY-136 an instructor members are not offered is refused at checkout, paid or free, before the provider is asked; one switched off while a payment is in progress still gets the member their package, bound to them', async () => {
    const pt = { tenantId: one.id, sessionType: '1on1' as const, numSessions: 5, validityDays: 90, instructorBound: true }
    const [paid, free] = await harness.db
      .insert(schema.ptPackages)
      .values([
        { ...pt, name: `${NAME} offered pt`, priceSgd: '400.00' },
        { ...pt, name: `${NAME} offered free pt`, priceSgd: '0.00' },
      ])
      .returning({ id: schema.ptPackages.id })
    const coach = await staffAt(one, 'offered-coach', 'instructor')
    await harness.db.insert(schema.instructors).values({ tenantId: one.id, staffUserId: coach.id, permissions: ['take_pt_bookings'] })
    const permit = async (permissions: string[]) =>
      expectStatus(await asAdmin('PATCH', `/staff/${coach.id}`, { permissions }), 200)
    const choose = (who: Member, packageId: string) =>
      checkout(who, { package_kind: 'pt', package_id: packageId, instructor_id: coach.id })

    const ivy = await member(one)
    await expectStatus(await choose(ivy, paid!.id), 200)
    await permit(['schedule_classes'])

    const late = await member(one)
    const asked = fake.callsTo('checkout.sessions.create').length
    await expectStatus(await choose(late, paid!.id), 400, 'instructor_not_active')
    await expectStatus(await choose(late, free!.id), 400, 'instructor_not_active')
    assert.equal(fake.callsTo('checkout.sessions.create').length, asked, 'the provider was not asked')
    assert.deepEqual(await packagesOf(late), [])
    assert.deepEqual(await purchasesOf(late), [])

    await expectStatus(await deliver(), 200)
    const [granted, ...more] = await packagesOf(ivy)
    assert.equal(more.length, 0)
    assert.equal(granted!.boundInstructorId, coach.id)

    await permit(['take_pt_bookings'])
    await expectStatus(await choose(late, free!.id), 201)
    assert.equal((await packagesOf(late))[0]!.boundInstructorId, coach.id)
  })

  test('PAY-71 a Credit Bundle whose credits, validity and price an Admin edits between checkout and payment is granted on the terms shown at checkout', async () => {
    const edited = await catalogue(one.id, { kind: 'credit_bundle', credits: 10, validityDays: 90, name: `${NAME} edited bundle` })
    const eve = await member(one)
    await expectStatus(await buyClass(eve, edited), 200)
    await expectStatus(await asAdmin('PATCH', `/class-packages/${edited}`, { credits: 5, validity_days: 30, price_sgd: '200.00' }), 200)

    await expectStatus(await deliver(), 200)

    const [granted, ...more] = await packagesOf(eve)
    assert.equal(more.length, 0)
    assert.equal(granted!.creditsOrSessionsRemaining, 10, 'the credits the member paid for')
    assert.equal(granted!.validityDays, 90, 'the validity the member was shown')
    assert.equal(granted!.listPriceSgd, '150.00', 'the List Price at checkout')
    assert.equal(granted!.amountPaidSgd, '150.00')
  })

  test("PAY-71 an Unlimited Plan whose Duration, and a PT package whose sessions and validity, an Admin edits between checkout and payment are granted on the terms shown at checkout", async () => {
    const plan = await catalogue(one.id, { kind: 'unlimited', durationMonths: 3, priceSgd: '300.00', name: `${NAME} edited plan` })
    const [pt] = await harness.db
      .insert(schema.ptPackages)
      .values({ tenantId: one.id, name: `${NAME} edited pt`, sessionType: '1on1', numSessions: 5, validityDays: 90, priceSgd: '400.00' })
      .returning({ id: schema.ptPackages.id })

    const fay = await member(one)
    await expectStatus(await buyClass(fay, plan, { location_id: one.locationId }), 200)
    await expectStatus(await asAdmin('PATCH', `/class-packages/${plan}`, { duration_months: 12, price_sgd: '900.00' }), 200)
    await expectStatus(await deliver(), 200)
    const [granted] = await packagesOf(fay)
    assert.equal(granted!.durationMonths, 3, 'the Duration the member was shown')
    assert.equal(granted!.listPriceSgd, '300.00')

    const gus = await member(one)
    await expectStatus(await checkout(gus, { package_kind: 'pt', package_id: pt!.id }), 200)
    await expectStatus(await asAdmin('PATCH', `/pt-packages/${pt!.id}`, { num_sessions: 2, validity_days: 30, price_sgd: '500.00' }), 200)
    await expectStatus(await deliver(), 200)
    const [sessions] = await packagesOf(gus)
    assert.equal(sessions!.creditsOrSessionsRemaining, 5, 'the sessions the member paid for')
    assert.equal(sessions!.validityDays, 90)
    assert.equal(sessions!.listPriceSgd, '400.00')
  })

  test('PAY-72 a Part Payment whose package an Admin edits before the Balance is cleared is granted, on the payment that settles it, on the terms shown at checkout', async () => {
    const edited = await catalogue(one.id, { kind: 'credit_bundle', credits: 10, validityDays: 90, name: `${NAME} edited part-paid bundle` })
    const hal = await member(one)
    await expectStatus(await buyClass(hal, edited), 200)
    await expectStatus(await deliver({ intent: `pi_${randomUUID()}`, amountTotal: 5000 }), 200)
    const [open] = await purchasesOf(hal)
    assert.equal(open!.status, 'open')
    assert.equal((await packagesOf(hal)).length, 0, 'nothing granted while a Balance is owed')

    await expectStatus(await asAdmin('PATCH', `/class-packages/${edited}`, { credits: 5, validity_days: 30, price_sgd: '120.00' }), 200)

    await expectStatus(await post(hal, `/api/v1/me/purchases/${open!.id}/resume`, {}), 200)
    await expectStatus(await deliver(), 200)

    const [sale] = await purchasesOf(hal)
    assert.equal(sale!.status, 'paid')
    assert.equal(sale!.amountPaidSgd, '150.00')
    const [granted, ...more] = await packagesOf(hal)
    assert.equal(more.length, 0)
    assert.equal(granted!.purchaseId, sale!.id)
    assert.equal(granted!.creditsOrSessionsRemaining, 10, 'the credits the member paid for')
    assert.equal(granted!.validityDays, 90, 'the validity the member was shown')
    assert.equal(granted!.listPriceSgd, '150.00', 'the List Price at checkout')
  })

  const keysAddedWhenTermsFroze = ['credits_or_sessions', 'validity_days', 'duration_months']

  /** The last checkout as one made before it froze its terms: neither its session nor its Purchase carries them. */
  async function checkedOutBeforeTermsFroze(purchaseId: string): Promise<Record<string, string>> {
    for (const key of keysAddedWhenTermsFroze) {
      await harness.db.execute(sql`UPDATE purchases SET metadata = metadata - ${key}::text WHERE id = ${purchaseId}::uuid`)
    }
    return Object.fromEntries(
      Object.entries(lastSession().params.metadata).filter(([key]) => !keysAddedWhenTermsFroze.includes(key)),
    )
  }

  test('PAY-73 a checkout from before its terms were frozen is granted from the catalogue row as it stands when the payment lands', async () => {
    const edited = await catalogue(one.id, { kind: 'credit_bundle', credits: 10, validityDays: 90, name: `${NAME} edited legacy bundle` })
    const ian = await member(one)
    await expectStatus(await buyClass(ian, edited), 200)
    const [open] = await purchasesOf(ian)
    const metadata = await checkedOutBeforeTermsFroze(open!.id)
    await expectStatus(await asAdmin('PATCH', `/class-packages/${edited}`, { credits: 5, validity_days: 30, price_sgd: '200.00' }), 200)

    await expectStatus(await deliver({ metadata }), 200)

    const [granted, ...more] = await packagesOf(ian)
    assert.equal(more.length, 0)
    assert.equal(granted!.creditsOrSessionsRemaining, 5)
    assert.equal(granted!.validityDays, 30)
    assert.equal(granted!.listPriceSgd, '200.00')
    assert.equal(granted!.amountPaidSgd, '150.00')
  })

  test('PAY-73 a Part Payment checked out before its terms were frozen, whose Balance is cleared after an Admin edit, is granted from the catalogue row as it stands', async () => {
    const edited = await catalogue(one.id, { kind: 'credit_bundle', credits: 10, validityDays: 90, name: `${NAME} edited legacy part-paid bundle` })
    const jo = await member(one)
    await expectStatus(await buyClass(jo, edited), 200)
    const [open] = await purchasesOf(jo)
    const metadata = await checkedOutBeforeTermsFroze(open!.id)
    await expectStatus(await deliver({ intent: `pi_${randomUUID()}`, amountTotal: 5000, metadata }), 200)
    await expectStatus(await asAdmin('PATCH', `/class-packages/${edited}`, { credits: 5, validity_days: 30 }), 200)

    await expectStatus(await post(jo, `/api/v1/me/purchases/${open!.id}/resume`, {}), 200)
    await expectStatus(await deliver(), 200)

    const [sale] = await purchasesOf(jo)
    assert.equal(sale!.status, 'paid')
    const [granted, ...more] = await packagesOf(jo)
    assert.equal(more.length, 0)
    assert.equal(granted!.creditsOrSessionsRemaining, 5)
    assert.equal(granted!.validityDays, 30)
  })

  /** A stored copy of the terms checkout froze, damaged in the way `overwrite` says; null drops the key. */
  const damageStoredTerms = (purchaseId: string, overwrite: Record<string, string | null>) =>
    Promise.all(
      Object.entries(overwrite).map(([key, value]) =>
        value === null
          ? harness.db.execute(sql`UPDATE purchases SET metadata = metadata - ${key}::text WHERE id = ${purchaseId}::uuid`)
          : harness.db.execute(
              sql`UPDATE purchases SET metadata = jsonb_set(metadata, ARRAY[${key}::text], to_jsonb(${value}::text)) WHERE id = ${purchaseId}::uuid`,
            ),
      ),
    )

  const corruptTerms: Array<[string, Record<string, string | null>]> = [
    ['a validity but no credits', { credits_or_sessions: null }],
    ['credits but no validity', { validity_days: null }],
    ['a validity that is not a number', { validity_days: 'abc' }],
    ['a credit count of zero', { credits_or_sessions: '0' }],
    ['a fractional credit count', { credits_or_sessions: '2.5' }],
    ['a Duration on a Credit Bundle', { duration_months: '3' }],
    ['a List Price that is not money', { list_price_sgd: 'free' }],
    ['no List Price', { list_price_sgd: null }],
  ]

  for (const [what, damage] of corruptTerms) {
    test(`PAY-74 a Credit Bundle sale whose stored terms carry ${what} fails its delivery and grants nothing, leaving the Purchase and its payments as they were`, async () => {
      const bundle = await catalogue(one.id, { kind: 'credit_bundle', credits: 10, validityDays: 90, name: `${NAME} corrupt ${what}` })
      const kit = await member(one)
      await expectStatus(await buyClass(kit, bundle), 200)
      const [open] = await purchasesOf(kit)
      await damageStoredTerms(open!.id, damage)
      const intent = `pi_${randomUUID()}`

      const res = await deliver({ intent })

      await expectStatus(res, 500)
      assert.equal((await packagesOf(kit)).length, 0, 'a package was granted on corrupt terms')
      assert.equal((await paymentsOf(kit)).length, 0, 'a payment was recorded')
      const [after] = await purchasesOf(kit)
      assert.equal(after!.status, 'open')
      assert.equal(after!.amountPaidSgd, open!.amountPaidSgd)
    })
  }

  test('PAY-74 an Unlimited Plan sale whose stored terms carry credits, or no Duration, fails its delivery and grants nothing; and a delivery after the record is repaired grants once', async () => {
    const plan = await catalogue(one.id, { kind: 'unlimited', durationMonths: 3, name: `${NAME} corrupt plan` })
    const lou = await member(one)
    await expectStatus(await buyClass(lou, plan, { location_id: one.locationId }), 200)
    const [open] = await purchasesOf(lou)

    await damageStoredTerms(open!.id, { credits_or_sessions: '5' })
    await expectStatus(await deliver(), 500)
    await damageStoredTerms(open!.id, { credits_or_sessions: null, duration_months: null, validity_days: '30' })
    await expectStatus(await deliver(), 500)
    assert.equal((await packagesOf(lou)).length, 0)
    assert.equal((await paymentsOf(lou)).length, 0)

    await damageStoredTerms(open!.id, { validity_days: null, duration_months: '3' })
    await expectStatus(await deliver(), 200)
    const [granted, ...more] = await packagesOf(lou)
    assert.equal(more.length, 0)
    assert.equal(granted!.durationMonths, 3)
  })

  test('PAY-60 a payment the studio refunded from the provider dashboard before this system recorded it grants nothing when its checkout-completed delivery lands', async () => {
    const ola = await member(one)
    await expectStatus(await buyClass(ola, one.bundleId), 200)
    const intent = `pi_${randomUUID()}`

    // The refund arrives first: there is no payment row for it to unwind yet.
    await expectStatus(await deliverRefund(intent, 15000), 200)
    assert.equal((await paymentsOf(ola)).length, 0)

    await expectStatus(await deliver({ intent }), 200)

    assert.equal((await packagesOf(ola)).length, 0, 'a package was granted on money already given back')
    const [payment, ...morePayments] = await paymentsOf(ola)
    assert.equal(morePayments.length, 0)
    assert.equal(payment!.paymentIntentId, intent, 'the payment is recorded')
    assert.equal(payment!.status, 'refunded', 'as given back')
    const [sale] = await purchasesOf(ola)
    assert.equal(sale!.status, 'abandoned', 'the sale is closed: nothing was granted and the money is back')
    assert.equal(sale!.amountPaidSgd, '0.00')

    // The provider retries, and the confirmation page replays it.
    await expectStatus(await deliver({ intent }), 200)
    assert.equal((await packagesOf(ola)).length, 0)
    assert.equal((await paymentsOf(ola))[0]!.status, 'refunded')
    assert.equal((await purchasesOf(ola))[0]!.status, 'abandoned')
  })

  /* ── a Refund while the member is paying ────────────────────────────── */

  const resume = (who: Member, purchaseId: string) => post(who, `/api/v1/me/purchases/${purchaseId}/resume`, {})
  const refundOpen = (purchaseId: string) => asAdmin('POST', `/purchases/${purchaseId}/refund`, { reason: 'Member asked' })

  /** A member S$50 into a S$150 Credit Bundle, with a Resume page open for the other S$100. */
  async function midResume(): Promise<{ who: Member; purchaseId: string; firstIntent: string; resumeSessionId: string }> {
    const who = await member(one)
    await expectStatus(await buyClass(who, one.bundleId), 200)
    const firstIntent = `pi_${randomUUID()}`
    await expectStatus(await deliver({ intent: firstIntent, amountTotal: 5000 }), 200)
    const [open] = await purchasesOf(who)
    assert.equal(open!.status, 'open')
    assert.equal(open!.amountPaidSgd, '50.00')
    await expectStatus(await resume(who, open!.id), 200)
    const [resumed] = await purchasesOf(who)
    assert.ok(resumed!.checkoutSessionId, 'the Resume page is the Purchase’s live session')
    return { who, purchaseId: open!.id, firstIntent, resumeSessionId: resumed!.checkoutSessionId! }
  }

  test("RFD-20 refunding a part-paid Purchase ends the member's open Resume page before any money goes back, and the member cannot pay towards it again", async () => {
    const { who, purchaseId, firstIntent, resumeSessionId } = await midResume()
    const from = fake.calls.length

    await expectStatus(await refundOpen(purchaseId), 200)

    const made = fake.calls.slice(from)
    assert.deepEqual(
      made.filter(c => c.method === 'checkout.sessions.expire').map(c => c.args[0]),
      [resumeSessionId],
      'the Resume page was ended at the provider',
    )
    const methods = made.map(c => c.method)
    assert.ok(
      methods.indexOf('checkout.sessions.expire') < methods.indexOf('refunds.create'),
      'the page was ended before any money went back',
    )

    // Asked for, not yet confirmed: the Purchase is still open, and still no
    // place to put more money.
    const sessions = sessionsAsked()
    await expectStatus(await resume(who, purchaseId), 400, 'purchase_not_open')
    assert.equal(sessionsAsked(), sessions, 'a new payment page was made for a Purchase being refunded')

    await expectStatus(await deliverRefund(firstIntent, 5000), 200)
    assert.equal((await purchasesOf(who))[0]!.status, 'abandoned')
    await expectStatus(await resume(who, purchaseId), 400, 'purchase_not_open')
    assert.equal(sessionsAsked(), sessions)
    assert.equal((await packagesOf(who)).length, 0)
  })

  test('RFD-21 a payment that lands on a Purchase already refunded and Abandoned is recorded and given back to the member, and grants nothing', async () => {
    const { who, purchaseId, firstIntent } = await midResume()
    // The studio returns the first card from the provider's dashboard while the
    // member's Resume page is still open, and the member then pays on it.
    await expectStatus(await deliverRefund(firstIntent, 5000), 200)
    assert.equal((await purchasesOf(who))[0]!.status, 'abandoned')

    const lateIntent = `pi_${randomUUID()}`
    const asked = fake.callsTo('refunds.create').length
    await expectStatus(await deliver({ intent: lateIntent }), 200)

    const late = (await paymentsOf(who)).find(p => p.paymentIntentId === lateIntent)
    assert.ok(late, 'the payment is recorded')
    assert.equal(late.purchaseId, purchaseId)
    assert.equal(late.amountSgd, '100.00')
    assert.ok(late.refundRequestedAt, 'its return is on its way')
    const returned = fake.callsTo('refunds.create').slice(asked)
    assert.deepEqual(
      returned.map(c => (c.args[0] as { payment_intent: string }).payment_intent),
      [lateIntent],
      'the late payment, and only it, is given back',
    )
    assert.equal(returned[0]!.account, ownAccountId(one), 'on the account it was paid on')
    assert.equal((await packagesOf(who)).length, 0, 'a package was granted on a refunded Purchase')
    assert.equal((await purchasesOf(who))[0]!.status, 'abandoned')

    // A redelivery does not ask for it twice; the provider's confirmation lands it.
    await expectStatus(await deliver({ intent: lateIntent }), 200)
    assert.equal(fake.callsTo('refunds.create').length, asked + 1)
    await expectStatus(await deliverRefund(lateIntent, 10000), 200)
    assert.equal((await paymentsOf(who)).find(p => p.paymentIntentId === lateIntent)!.status, 'refunded')
    const [sale] = await purchasesOf(who)
    assert.equal(sale!.status, 'abandoned')
    assert.equal(sale!.amountPaidSgd, '0.00')
  })

  test('RFD-22 a Resume page the member has already paid on, whose payment has not reached the studio, holds the Refund back until it does, and the payment is then counted', async () => {
    const { who, purchaseId, resumeSessionId } = await midResume()
    const lateIntent = `pi_${randomUUID()}`
    // The provider says the page can no longer be ended: it was paid on.
    fake.reply('checkout.sessions.expire', () => {
      throw Object.assign(new Error('Only Checkout Sessions with a status in ["open"] can be expired.'), {
        type: 'StripeInvalidRequestError',
      })
    })
    fake.reply('checkout.sessions.retrieve', (id: unknown) => ({
      id,
      status: id === resumeSessionId ? 'complete' : 'expired',
      payment_status: id === resumeSessionId ? 'paid' : 'unpaid',
      payment_intent: id === resumeSessionId ? lateIntent : null,
    }))
    try {
      const asked = fake.callsTo('refunds.create').length
      await expectStatus(await refundOpen(purchaseId), 409, 'checkout_session_busy')
      assert.equal(fake.callsTo('refunds.create').length, asked, 'money went back while a payment was still landing')
      assert.equal((await paymentsOf(who)).filter(p => p.refundRequestedAt).length, 0)

      // The payment lands, settling the Balance: the package is granted, and
      // its own Refund returns both cards.
      await expectStatus(await deliver({ intent: lateIntent }), 200)
      const [sale] = await purchasesOf(who)
      assert.equal(sale!.status, 'paid')
      const [granted] = await packagesOf(who)
      assert.ok(granted, 'the settled Purchase granted its package')
      await expectStatus(await asAdmin('POST', `/clients/${who.clientId}/packages/${granted.id}/refund`, { reason: 'Member asked' }), 200)
      assert.deepEqual(
        fake.callsTo('refunds.create').slice(asked).map(c => (c.args[0] as { payment_intent: string }).payment_intent).sort(),
        (await paymentsOf(who)).map(p => p.paymentIntentId).sort(),
        'every payment the studio received is returned',
      )
    } finally {
      fake.reply('checkout.sessions.expire', (id: unknown) => ({ id, status: 'expired' }))
      fake.reply('checkout.sessions.retrieve', (id: unknown) => ({ id, status: 'expired', payment_status: 'unpaid', payment_intent: null }))
    }
  })

  test('PAY-99 a Resume page the member has already paid on, whose payment has not reached the studio, is not replaced by a second page for the same Balance', async () => {
    const { who, purchaseId, resumeSessionId } = await midResume()
    const lateIntent = `pi_${randomUUID()}`
    // The provider says the page can no longer be ended: it was paid on.
    fake.reply('checkout.sessions.expire', () => {
      throw Object.assign(new Error('Only Checkout Sessions with a status in ["open"] can be expired.'), {
        type: 'StripeInvalidRequestError',
      })
    })
    fake.reply('checkout.sessions.retrieve', (id: unknown) => ({
      id,
      status: id === resumeSessionId ? 'complete' : 'expired',
      payment_status: id === resumeSessionId ? 'paid' : 'unpaid',
      payment_intent: id === resumeSessionId ? lateIntent : null,
    }))
    try {
      const sessions = sessionsAsked()
      await expectStatus(await resume(who, purchaseId), 409, 'checkout_session_busy')
      assert.equal(sessionsAsked(), sessions, 'a second page was made for money already paid on the first')

      // The payment lands and settles the Balance: nothing is left to pay.
      await expectStatus(await deliver({ intent: lateIntent }), 200)
      const [sale] = await purchasesOf(who)
      assert.equal(sale!.status, 'paid')
      assert.equal(sale!.amountPaidSgd, '150.00', 'paid once, not twice')
      await expectStatus(await resume(who, purchaseId), 400, 'purchase_not_open')
      assert.equal(sessionsAsked(), sessions)
    } finally {
      fake.reply('checkout.sessions.expire', (id: unknown) => ({ id, status: 'expired' }))
      fake.reply('checkout.sessions.retrieve', (id: unknown) => ({ id, status: 'expired', payment_status: 'unpaid', payment_intent: null }))
    }
  })

  test('PAY-99 a Resume page that ended unpaid is replaced by a fresh one for what is still owed', async () => {
    const { who, purchaseId, resumeSessionId } = await midResume()
    // The provider says the page can no longer be ended: it expired unpaid.
    fake.reply('checkout.sessions.expire', () => {
      throw Object.assign(new Error('Only Checkout Sessions with a status in ["open"] can be expired.'), {
        type: 'StripeInvalidRequestError',
      })
    })
    fake.reply('checkout.sessions.retrieve', (id: unknown) => ({ id, status: 'expired', payment_status: 'unpaid', payment_intent: null }))
    try {
      const sessions = sessionsAsked()
      const resumed = await expectStatus(await resume(who, purchaseId), 200)
      assert.equal(sessionsAsked(), sessions + 1)
      assert.equal(resumed.charged_sgd, '100.00')
      const [sale] = await purchasesOf(who)
      assert.notEqual(sale!.checkoutSessionId, resumeSessionId, 'the fresh page is the live one')
    } finally {
      fake.reply('checkout.sessions.expire', (id: unknown) => ({ id, status: 'expired' }))
      fake.reply('checkout.sessions.retrieve', (id: unknown) => ({ id, status: 'expired', payment_status: 'unpaid', payment_intent: null }))
    }
  })

  /**
   * Hold a delivery part-way: its `nth` read of `intent` at the provider waits
   * until released. `reached` settles when the read is made.
   */
  function holdIntentRead(intent: string, nth: number) {
    let reach!: () => void
    let release!: () => void
    const reached = new Promise<void>(resolve => (reach = resolve))
    const released = new Promise<void>(resolve => (release = resolve))
    let reads = 0
    fake.reply('paymentIntents.retrieve', async (id: unknown) => {
      if (id === intent && ++reads === nth) {
        reach()
        await released
      }
      return intentAtProvider(id)
    })
    return { reached, release }
  }

  /**
   * Settles once some transaction in this database is waiting on another's
   * row, or once `stop` says nobody needs to know any more.
   */
  async function someoneWaitsOnARow(stop: () => boolean): Promise<void> {
    while (!stop()) {
      const rows = await harness.db.execute(sql`
        SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock' AND wait_event IN ('transactionid', 'tuple')`)
      if (Number((rows as unknown as { n: number }[])[0]?.n ?? 0) > 0) return
      await new Promise(resolve => setTimeout(resolve, 20))
    }
  }

  /**
   * The studio returns the first card from the provider's dashboard and the
   * member pays the rest on their Resume page a moment later, and the two
   * deliveries overlap: the payment's is held at its `nth` read of its own
   * intent, and the refund's runs beside it until it finishes or waits.
   *
   * `cardBackFirst: false` turns the money round: the member's payment was
   * taken first and the card goes back while its delivery is part-way.
   */
  async function overlapRefundWithLatePayment(nth: number, { cardBackFirst = true } = {}) {
    const { who, purchaseId, firstIntent } = await midResume()
    if (cardBackFirst) refundedAtProvider.set(firstIntent, 5000)
    const lateIntent = `pi_${randomUUID()}`
    const asked = fake.callsTo('refunds.create').length
    const hold = holdIntentRead(lateIntent, nth)
    try {
      const paying = deliver({ intent: lateIntent })
      // A delivery that never needs the read it is held at simply finishes.
      await Promise.race([hold.reached, paying])
      let refunded = false
      const refunding = deliverRefund(firstIntent, 5000).finally(() => (refunded = true))
      await Promise.race([refunding, someoneWaitsOnARow(() => refunded)])
      hold.release()
      await expectStatus(await paying, 200)
      await expectStatus(await refunding, 200)
    } finally {
      hold.release()
      fake.reply('paymentIntents.retrieve', intentAtProvider)
    }
    return { who, purchaseId, firstIntent, lateIntent, asked }
  }

  /** Abandoned, nothing granted, and the late payment recorded and on its way back. */
  async function assertLatePaymentGivenBack(o: Awaited<ReturnType<typeof overlapRefundWithLatePayment>>) {
    assert.equal((await packagesOf(o.who)).length, 0, 'a package was granted on money the studio no longer holds')
    const [sale] = await purchasesOf(o.who)
    assert.equal(sale!.status, 'abandoned', 'the Purchase was reopened, or settled, after its Refund')
    assert.equal(sale!.amountPaidSgd, '0.00')
    const payments = await paymentsOf(o.who)
    assert.equal(payments.find(p => p.paymentIntentId === o.firstIntent)!.status, 'refunded')
    const late = payments.find(p => p.paymentIntentId === o.lateIntent)
    assert.ok(late, 'the late payment is recorded')
    assert.equal(late.purchaseId, o.purchaseId)
    assert.ok(late.refundRequestedAt, 'the late payment is on its way back')
    const returned = fake.callsTo('refunds.create').slice(o.asked)
    assert.deepEqual(
      returned.map(c => (c.args[0] as { payment_intent: string }).payment_intent),
      [o.lateIntent],
      'the late payment, and only it, is given back',
    )
    assert.equal(returned[0]!.account, ownAccountId(one))

    await expectStatus(await deliverRefund(o.lateIntent, 10000), 200)
    assert.equal((await paymentsOf(o.who)).find(p => p.paymentIntentId === o.lateIntent)!.status, 'refunded')
    assert.equal((await purchasesOf(o.who))[0]!.status, 'abandoned')
  }

  test('RFD-23 a refund delivery that finishes while a late payment’s delivery is part-way leaves the Purchase Abandoned and gives the late payment back', async () => {
    // Held at its first read of its own intent: it has read the Purchase and
    // recorded its payment, and has not yet written the Balance.
    await assertLatePaymentGivenBack(await overlapRefundWithLatePayment(1))
  })

  test('RFD-23 a late payment whose delivery writes the Balance before an overlapping refund delivery is given back, and grants nothing', async () => {
    // Held at its second read: the Balance is written and the package granted,
    // and the refund delivery runs against that before it commits.
    await assertLatePaymentGivenBack(await overlapRefundWithLatePayment(2))
  })

  test('RFD-23 a card returned while the payment that settled its Purchase is still landing waits for that payment, and never reopens the Purchase', async () => {
    // When the payment's delivery read the first card back from the provider it
    // was still held, so the two together settled the Balance.
    const o = await overlapRefundWithLatePayment(1, { cardBackFirst: false })

    const [sale] = await purchasesOf(o.who)
    assert.equal(sale!.status, 'paid', 'the Purchase was left open, or Abandoned, under a payment that settled it')
    const [granted, ...more] = await packagesOf(o.who)
    assert.equal(more.length, 0)
    assert.equal(granted!.purchaseId, o.purchaseId)
    const payments = await paymentsOf(o.who)
    assert.equal(payments.find(p => p.paymentIntentId === o.firstIntent)!.status, 'refunded')
    assert.equal(payments.find(p => p.paymentIntentId === o.lateIntent)!.status, 'succeeded')
    // One card of a settled Purchase back is not a Refund of it: nothing more
    // goes back on its own, and the plan is the Admin's to refund.
    assert.equal(fake.callsTo('refunds.create').length, o.asked)
    assert.equal((await adminSees(o.who, granted!.id)).refundable, true)
  })

  test('RFD-26 the refund of a late payment that reaches the studio before that payment is recorded is answered for redelivery without an error line, and its redelivery returns the payment', async () => {
    const { who, purchaseId, firstIntent } = await midResume()
    await expectStatus(await deliverRefund(firstIntent, 5000), 200)
    const lateIntent = `pi_${randomUUID()}`
    const chargeMetadata = { tenant_id: one.id, client_id: who.clientId }
    // The provider's own delivery is a request of its own, outside the one
    // whose payment is still landing.
    const fromOutside = AsyncLocalStorage.snapshot()
    let early: Response | undefined
    fake.reply('refunds.create', async (params: unknown) => {
      const intent = (params as { payment_intent: string }).payment_intent
      early = await fromOutside(() => deliverRefund(intent, 10000, chargeMetadata))
      return { id: `re_${intent}` }
    })
    harness.logs.clear()
    try {
      await expectStatus(await deliver({ intent: lateIntent }), 200)
    } finally {
      fake.reply('refunds.create', undefined)
    }

    assert.ok(early, 'the late payment was not given back')
    assert.equal(early.status, 503, 'the refund was taken as handled before its payment existed')
    assert.deepEqual(
      harness.logs.lines().filter(l => l.level === 'error').map(l => l.msg),
      [],
      'a refund asked to come again raised an error line',
    )
    const landed = (await paymentsOf(who)).find(p => p.paymentIntentId === lateIntent)
    assert.ok(landed, 'the late payment is recorded')
    assert.ok(landed.refundRequestedAt)

    await expectStatus(await deliverRefund(lateIntent, 10000, chargeMetadata), 200)
    assert.equal((await paymentsOf(who)).find(p => p.paymentIntentId === lateIntent)!.status, 'refunded')
    const [sale] = await purchasesOf(who)
    assert.equal(sale!.id, purchaseId)
    assert.equal(sale!.status, 'abandoned')
    assert.equal(sale!.amountPaidSgd, '0.00')
  })

  test("PRM-21 a late payment on a Purchase already Abandoned leaves the Promo Code Hold of the member's newer Purchase Held, and the newer Purchase consumes it when paid", async () => {
    const code = `LATE-${run.slice(-6).toUpperCase()}`
    const [promo] = await harness.db
      .insert(schema.promoCodes)
      .values({ tenantId: one.id, code, label: 'Ten off', kind: 'amount', amountOffSgd: '10.00', appliesToAll: true, createdByStaffId: one.admin.id })
      .returning({ id: schema.promoCodes.id })
    const who = await member(one)
    const redemptions = () =>
      harness.db
        .select()
        .from(schema.promoCodeRedemptions)
        .where(and(eq(schema.promoCodeRedemptions.promoCodeId, promo!.id), eq(schema.promoCodeRedemptions.clientId, who.clientId)))
        .orderBy(schema.promoCodeRedemptions.createdAt)

    await expectStatus(await buyClass(who, one.bundleId, { promo_code: code }), 200)
    const firstIntent = `pi_${randomUUID()}`
    await expectStatus(await deliver({ intent: firstIntent, amountTotal: 5000 }), 200)
    const [older] = await purchasesOf(who)
    await expectStatus(await resume(who, older!.id), 200)
    const resumePage = lastSession().params.metadata
    await expectStatus(await deliverRefund(firstIntent, 5000), 200)
    assert.equal((await purchasesOf(who))[0]!.status, 'abandoned')

    await expectStatus(await buyClass(who, one.bundleId, { promo_code: code }), 200)
    const newer = lastSession().params
    const [, held] = await redemptions()
    assert.equal(held!.status, 'held', "the newer Purchase's checkout holds the code")

    const lateIntent = `pi_${randomUUID()}`
    await expectStatus(await deliver({ intent: lateIntent, metadata: resumePage, amountTotal: 9000 }), 200)
    await expectStatus(await deliverRefund(lateIntent, 9000), 200)

    const [, stillHeld] = await redemptions()
    assert.equal(stillHeld!.id, held!.id)
    assert.equal(stillHeld!.status, 'held', "the late payment consumed the newer Purchase's Hold")
    assert.equal(stillHeld!.stripePaymentIntentId, null)

    const newerIntent = `pi_${randomUUID()}`
    await expectStatus(await deliver({ intent: newerIntent, metadata: newer.metadata, amountTotal: sessionTotal(newer) }), 200)
    const [, consumed] = await redemptions()
    assert.equal(consumed!.status, 'consumed')
    assert.equal(consumed!.stripePaymentIntentId, newerIntent)
    const [granted, ...more] = await packagesOf(who)
    assert.equal(more.length, 0)
    assert.equal(granted!.appliedPromoCodeId, promo!.id)
    assert.equal(granted!.purchaseId, newer.metadata.purchase_id)
  })

  test('PRM-37 a promo code on a purchase paid across two cards is spent by the first card, and comes back only when both are refunded', async () => {
    const code = `SPLIT-${run.slice(-6).toUpperCase()}`
    const [promo] = await harness.db
      .insert(schema.promoCodes)
      .values({ tenantId: one.id, code, label: 'Ten off', kind: 'amount', amountOffSgd: '10.00', maxRedemptions: 1, appliesToAll: true, createdByStaffId: one.admin.id })
      .returning({ id: schema.promoCodes.id })
    const used = async () =>
      (await harness.db.select().from(schema.promoCodeRedemptions).where(eq(schema.promoCodeRedemptions.promoCodeId, promo!.id))).map(r => r.status)
    const who = await member(one)
    const other = await member(one)

    await expectStatus(await buyClass(who, one.bundleId, { promo_code: code }), 200)
    assert.equal(sessionTotal(lastSession().params), 14000)
    const firstIntent = `pi_${randomUUID()}`
    await expectStatus(await deliver({ intent: firstIntent, amountTotal: 5000 }), 200)
    assert.deepEqual(await used(), ['consumed'], 'held no longer, so it cannot lapse before the second card')
    assert.equal((await packagesOf(who)).length, 0)
    await expectStatus(await buyClass(other, one.bundleId, { promo_code: code }), 400, 'promo_code_invalid')
    await expectStatus(await buyClass(who, one.bundleId, { promo_code: code }), 400, 'promo_code_invalid')

    const [open] = await purchasesOf(who)
    await expectStatus(await resume(who, open!.id), 200)
    assert.equal(sessionTotal(lastSession().params), 9000, 'the rest of the discounted price')
    const secondIntent = `pi_${randomUUID()}`
    await expectStatus(await deliver({ intent: secondIntent, amountTotal: 9000 }), 200)
    const [granted] = await packagesOf(who)
    assert.deepEqual([granted!.amountPaidSgd, granted!.appliedPromoCodeId], ['140.00', promo!.id])
    assert.deepEqual(await used(), ['consumed'])

    await expectStatus(await deliverRefund(firstIntent, 5000), 200)
    assert.deepEqual(await used(), ['consumed'], 'the other card still pays for the package')
    await expectStatus(await deliverRefund(secondIntent, 9000), 200)
    assert.deepEqual(await used(), ['refunded'])
  })

  test('PAY-62 a part-paid Purchase one of whose payments the studio returned from the provider dashboard can still be resumed for what is owed', async () => {
    const who = await member(one)
    await expectStatus(await buyClass(who, one.bundleId), 200)
    const firstIntent = `pi_${randomUUID()}`
    await expectStatus(await deliver({ intent: firstIntent, amountTotal: 5000 }), 200)
    const [open] = await purchasesOf(who)
    await expectStatus(await resume(who, open!.id), 200)
    await expectStatus(await deliver({ intent: `pi_${randomUUID()}`, amountTotal: 5000 }), 200)
    assert.equal((await purchasesOf(who))[0]!.status, 'open')

    // One card goes back from the dashboard; the other S$50 is still held.
    await expectStatus(await deliverRefund(firstIntent, 5000), 200)
    assert.equal((await purchasesOf(who))[0]!.status, 'open')

    const sessions = sessionsAsked()
    const resumed = await expectStatus(await resume(who, open!.id), 200)
    assert.equal(sessionsAsked(), sessions + 1, 'no payment page was made')
    assert.equal(resumed.charged_sgd, '100.00', 'the page asks for what is still owed')
    assert.equal(sessionTotal(lastSession().params), 10000)
    assert.equal((await packagesOf(who)).length, 0)
  })

  test('PAY-61 a Purchase nothing was ever paid towards cannot be resumed, so its frozen price is never charged without a fresh checkout', async () => {
    const zoe = await member(one)
    await expectStatus(await buyClass(zoe, one.bundleId), 200)
    const [open] = await purchasesOf(zoe)
    assert.equal(open!.status, 'open')
    assert.equal(open!.amountPaidSgd, '0.00')
    const sessions = sessionsAsked()

    await expectStatus(await resume(zoe, open!.id), 400, 'purchase_not_open')

    assert.equal(sessionsAsked(), sessions, 'a payment page was made for a Purchase never paid towards')
  })

  function paidSession(intent: string, amountTotal?: number) {
    const { params } = lastSession()
    return {
      id: `cs_${randomUUID()}`,
      payment_intent: intent,
      payment_status: 'paid',
      amount_total: amountTotal ?? sessionTotal(params),
      metadata: params.metadata,
    }
  }

  async function sync(who: Member, session: ReturnType<typeof paidSession>): Promise<Record<string, any>> {
    fake.reply('checkout.sessions.retrieve', (id: unknown) =>
      id === session.id ? session : { id, status: 'expired', payment_status: 'unpaid', payment_intent: null },
    )
    return expectStatus(await post(who, '/api/v1/me/checkout/sync-session', { session_id: session.id }), 200)
  }

  test('PAY-63 a payment that settles its Purchase is confirmed to the member as granted, with its Receipt', async () => {
    const ivy = await member(one)
    await expectStatus(await buyClass(ivy, one.bundleId), 200)

    const synced = await sync(ivy, paidSession(`pi_${randomUUID()}`))

    assert.equal(synced.status, 'granted')
    assert.equal(synced.purchase, null, 'nothing is owed')
    assert.match(synced.receipt?.number ?? '', /^R-\d{6}$/)
    assert.equal((await packagesOf(ivy)).length, 1)
  })

  test('PAY-112 more members confirm their payments at once than the API has database connections, and every one is granted', { timeout: 60_000 }, async () => {
    const sessions = new Map<string, ReturnType<typeof paidSession>>()
    const buyers: { who: Member; sessionId: string }[] = []
    for (let i = 0; i < 30; i++) {
      const who = await member(one)
      await expectStatus(await buyClass(who, one.bundleId), 200)
      const session = paidSession(`pi_${randomUUID()}`)
      sessions.set(session.id, session)
      buyers.push({ who, sessionId: session.id })
    }
    fake.reply('checkout.sessions.retrieve', async (id: unknown) => {
      // The provider's own round trip: long enough for every connection to be held at once.
      await new Promise(resolve => setTimeout(resolve, 200))
      return sessions.get(String(id))
    })

    const synced = await Promise.all(
      buyers.map(async b =>
        expectStatus(await post(b.who, '/api/v1/me/checkout/sync-session', { session_id: b.sessionId }), 200),
      ),
    )

    assert.deepEqual(synced.map(s => s.status), buyers.map(() => 'granted'))
    for (const { who } of buyers) assert.equal((await packagesOf(who)).length, 1)
  })

  test('PAY-64 a confirmation page reloaded after the studio refunded the package is told the Purchase was refunded, not granted', async () => {
    const eve = await member(one)
    await expectStatus(await buyClass(eve, one.bundleId), 200)
    const intent = `pi_${randomUUID()}`
    const session = paidSession(intent)
    assert.equal((await sync(eve, session)).status, 'granted')
    const [granted] = await packagesOf(eve)
    await expectStatus(await asAdmin('POST', `/clients/${eve.clientId}/packages/${granted!.id}/refund`, { reason: 'Member asked' }), 200)
    await expectStatus(await deliverRefund(intent, 15000), 200)
    assert.equal((await purchasesOf(eve))[0]!.status, 'refunded')

    assert.deepEqual(await sync(eve, session), { status: 'refunded', purchase: null, receipt: null })
  })

  test('PKG-110 a refunded package is sent to the member as refunded, and one they still hold is not', async () => {
    const who = await member(one)
    const kept = await holds(one, who, 'credit_bundle')
    await expectStatus(await buyClass(who, one.bundleId), 200)
    const intent = `pi_${randomUUID()}`
    assert.equal((await sync(who, paidSession(intent))).status, 'granted')
    const bought = (await packagesOf(who)).find(p => p.id !== kept)!
    const refundedFlags = async () =>
      Object.fromEntries((await get(who, '/api/v1/me/packages')).client_packages.map((p: any) => [p.id, p.voided]))
    assert.deepEqual(await refundedFlags(), { [kept]: false, [bought.id]: false })

    await expectStatus(await asAdmin('POST', `/clients/${who.clientId}/packages/${bought.id}/refund`, { reason: 'Member asked' }), 200)
    await expectStatus(await deliverRefund(intent, 15000), 200)
    assert.deepEqual(await refundedFlags(), { [kept]: false, [bought.id]: true })
  })

  test('PAY-65 a payment that lands on a Purchase already refunded and Abandoned is told to the member as abandoned, not granted', async () => {
    const { who, firstIntent } = await midResume()
    await expectStatus(await deliverRefund(firstIntent, 5000), 200)

    const late = await sync(who, paidSession(`pi_${randomUUID()}`))

    assert.deepEqual(late, { status: 'abandoned', purchase: null, receipt: null })
    assert.equal((await packagesOf(who)).length, 0)
  })

  test('PAY-66 a payment the studio refunded in full from the provider dashboard before it was recorded is told to the member as abandoned, not granted', async () => {
    const ola = await member(one)
    await expectStatus(await buyClass(ola, one.bundleId), 200)
    const intent = `pi_${randomUUID()}`
    await expectStatus(await deliverRefund(intent, 15000), 200)

    const synced = await sync(ola, paidSession(intent))

    assert.deepEqual(synced, { status: 'abandoned', purchase: null, receipt: null })
    assert.equal((await packagesOf(ola)).length, 0)
  })

  test('PAY-67 a part payment that leaves a Balance is told to the member as owing, with what is still owed, and grants nothing yet', async () => {
    const ben = await member(one)
    await expectStatus(await buyClass(ben, one.bundleId), 200)

    const synced = await sync(ben, paidSession(`pi_${randomUUID()}`, 5000))

    assert.equal(synced.status, 'owing')
    assert.equal(synced.purchase?.outstanding_sgd, '100.00')
    assert.equal(synced.receipt, null)
    assert.equal((await packagesOf(ben)).length, 0)
  })

  test('PAY-70 a session from before Purchases, naming none, is answered from the Purchase its payment was recorded against', async () => {
    const kai = await member(one)
    await expectStatus(await buyClass(kai, one.bundleId), 200)
    const intent = `pi_${randomUUID()}`
    const { purchase_id: _named, ...metadata } = lastSession().params.metadata
    const session = { ...paidSession(intent), metadata }

    assert.equal((await sync(kai, session)).status, 'granted')
    const [granted] = await packagesOf(kai)
    await expectStatus(await asAdmin('POST', `/clients/${kai.clientId}/packages/${granted!.id}/refund`, { reason: 'Member asked' }), 200)
    await expectStatus(await deliverRefund(intent, 15000), 200)

    assert.equal((await sync(kai, session)).status, 'refunded')
  })

  test('PAY-17 a webhook whose signature does not verify grants nothing and records no payment', async () => {
    const eli = await member(one)
    await expectStatus(await buyClass(eli, one.bundleId), 200)
    await expectStatus(await deliver({ signature: 't=1,v1=forged' }), 400, 'invalid_webhook_signature')

    assert.equal((await packagesOf(eli)).length, 0)
    assert.equal((await paymentsOf(eli)).length, 0)
    const [sale] = await purchasesOf(eli)
    assert.equal(sale!.status, 'open')
    assert.equal(sale!.amountPaidSgd, '0.00')
  })

  test("PAY-17 a studio selling on its own payment account is charged there, and a delivery naming another studio's member on its endpoint is refused", async () => {
    const account = `acct_${run}_two`
    fake.credentials(two.id, { accountId: account })
    try {
      const ned = await member(two)
      await expectStatus(await buyClass(ned, two.bundleId), 200)
      assert.equal(lastSession().account, account, "the session was opened on the studio's own account")

      // Studio two's endpoint, signed with studio two's secret, for studio one's member.
      const mia = await member(one)
      await expectStatus(await buyClass(mia, one.bundleId), 200)
      assert.equal(lastSession().account, ownAccountId(one), 'studio one sells on its own account, not studio two’s')
      const refused = await deliver({ endpoint: stripeWebhookPath(two.slug) })
      assert.notEqual(refused.status, 200, 'another studio’s delivery was accepted')
      assert.equal((await packagesOf(mia)).length, 0, "studio two's delivery granted studio one's package")
      assert.equal((await paymentsOf(mia)).length, 0)

      // Studio two's own member, delivered to its own endpoint: granted, and the
      // payment is recorded on the account the money is on.
      await expectStatus(await buyClass(ned, two.bundleId), 200)
      await expectStatus(await deliver({ endpoint: stripeWebhookPath(two.slug) }), 200)
      const [granted] = await packagesOf(ned)
      assert.ok(granted, 'the studio’s own delivery granted nothing')
      assert.equal(granted.tenantId, two.id)
      const [payment] = await paymentsOf(ned)
      assert.equal(payment!.providerAccountId, account)
      assert.equal(payment!.tenantId, two.id)
    } finally {
      fake.restore()
      fake = await installFake()
    }
  })

  /* ── refusals before any charge ─────────────────────────────────────── */

  test('PAY-02 an Unlimited Plan checked out without a Home Location is refused before the provider is asked', async () => {
    const zoe = await member(one)
    const asked = sessionsAsked()
    await expectStatus(await buyClass(zoe, one.unlimitedId), 400, 'unlimited_requires_location')
    await assertNothingSold(zoe, asked)
  })

  test('PAY-03 a Home Location sent with anything other than an Unlimited Plan is refused', async () => {
    const zed = await member(one)
    const asked = sessionsAsked()
    for (const body of [
      { package_kind: 'class', package_id: one.bundleId },
      { package_kind: 'class', package_id: one.trialId },
      { package_kind: 'pt', package_id: one.ptId },
    ]) {
      await expectStatus(await checkout(zed, { ...body, location_id: one.locationId }), 400, 'location_only_applies_to_unlimited')
    }
    await assertNothingSold(zed, asked)
  })

  test("PAY-04 with a live Unlimited Plan, the member's entitlements name the plan's Home Location", async () => {
    const kim = await member(one)
    await holds(one, kim, 'unlimited', { locationId: one.secondLocationId, expiresAt: new Date(Date.now() + 30 * DAY) })

    const catalogue = await get(kim, '/api/v1/me/class-packages')
    assert.equal(catalogue.entitlements.has_active_unlimited, true)
    assert.equal(catalogue.entitlements.unlimited_location?.id, one.secondLocationId)
    const account = await get(kim, '/api/v1/me/packages')
    assert.equal(account.entitlements.unlimited_location?.id, one.secondLocationId)

    // A member with no plan has nothing to be locked to.
    const fay = await member(one)
    assert.equal((await get(fay, '/api/v1/me/class-packages')).entitlements.unlimited_location, null)
  })

  /** Buy a plan and return the one new row it granted — ids, not the catalogue, tell several plans apart. */
  async function buyPlan(who: Member, locationId: string) {
    const held = new Set((await packagesOf(who)).map(r => r.id))
    await expectStatus(await buyClass(who, one.unlimitedId, { location_id: locationId }), 200)
    await expectStatus(await deliver(), 200)
    const added = (await packagesOf(who)).filter(r => !held.has(r.id))
    assert.equal(added.length, 1, 'the webhook granted exactly one plan')
    return added[0]!
  }

  test('PAY-05 a renewal is sold at the live plan’s own Location or at another one, and waits Dormant', async () => {
    const ray = await member(one)
    const current = await holds(one, ray, 'unlimited', { locationId: one.locationId, expiresAt: new Date(Date.now() + 20 * DAY) })

    const elsewhere = await buyPlan(ray, one.secondLocationId)
    assert.equal(elsewhere.locationId, one.secondLocationId, 'homed where the member asked (be/docs/adr/0010)')
    assert.equal(elsewhere.expiresAt, null, 'it waits Dormant')

    const renewal = await buyPlan(ray, one.locationId)
    assert.notEqual(renewal.id, current)
    assert.equal(renewal.locationId, one.locationId)
    assert.equal(renewal.expiresAt, null, 'the renewal waits Dormant')
    assert.ok((await pkg(current)).expiresAt, 'the current plan is untouched')
  })

  test('PAY-15 holding an Activated plan and a Dormant renewal, a third plan is sold and waits Dormant beside them', async () => {
    const amy = await member(one)
    const running = await holds(one, amy, 'unlimited', { expiresAt: new Date(Date.now() + 20 * DAY) })
    const waiting = await holds(one, amy, 'unlimited')
    const third = await buyPlan(amy, one.locationId)
    assert.equal(third.expiresAt, null)
    assert.equal(third.active, true)
    assert.equal((await packagesOf(amy)).length, 3, 'no cap on live plans any more')
    assert.ok((await pkg(running)).expiresAt, 'the running plan is untouched')
    assert.equal((await pkg(waiting)).expiresAt, null)
  })

  test('PKG-06 a member holding a Trial Pass or a PT package may buy a Credit Bundle, an Unlimited Plan or a PT package alongside it', async () => {
    for (const [held, trial] of [['credit_bundle', true], ['pt', false]] as const) {
      const bea = await member(one)
      await holds(one, bea, held, { trial })
      const bundle = await purchase(bea, { package_kind: 'class', package_id: one.bundleId })
      assert.equal(bundle.kind, 'credit_bundle')
      const plan = await purchase(bea, { package_kind: 'class', package_id: one.unlimitedId, location_id: one.locationId })
      assert.equal(plan.kind, 'unlimited')
      const pt = await purchase(bea, { package_kind: 'pt', package_id: one.ptId })
      assert.equal(pt.kind, 'pt')
      assert.deepEqual((await packagesOf(bea)).map(p => p.kind).sort(), [held, 'credit_bundle', 'pt', 'unlimited'].sort())
      assert.equal((await purchasesOf(bea)).length, 3)
    }
  })

  test('PKG-07 a member who has ever held a Trial Pass is refused another 409 trial_already_used before any charge, and the catalogue shows it used', async () => {
    const running = await member(one)
    await holds(one, running, 'credit_bundle', { trial: true })
    const lapsed = await member(one)
    await holds(one, lapsed, 'credit_bundle', { trial: true, expiresAt: new Date(Date.now() - DAY), active: false })

    for (const who of [running, lapsed]) {
      const asked = sessionsAsked()
      await expectStatus(await buyClass(who, one.trialId), 409, 'trial_already_used')
      await expectStatus(await buyClass(who, one.freeTrialId), 409, 'trial_already_used')
      await assertNothingSold(who, asked, 1)
      const catalogue = await get(who, '/api/v1/me/class-packages')
      assert.equal(catalogue.entitlements.trial_used, true)
      assert.equal(catalogue.entitlements.trial_eligible, false)
    }
  })

  test('PKG-28 a member who never held a group trial but holds or held another group package is refused it 409 trial_not_eligible before any charge', async () => {
    for (const [kind, options] of [
      ['credit_bundle', {}],
      ['unlimited', {}],
      ['credit_bundle', { expiresAt: new Date(Date.now() - DAY), active: false }],
    ] as const) {
      const sam = await member(one)
      await holds(one, sam, kind, options)
      const asked = sessionsAsked()
      await expectStatus(await buyClass(sam, one.trialId), 409, 'trial_not_eligible')
      await expectStatus(await buyClass(sam, one.freeTrialId), 409, 'trial_not_eligible')
      await assertNothingSold(sam, asked, 1)
    }
  })

  test('PKG-08 two Trial Pass purchases by one member racing grant only one trial', async () => {
    const tia = await member(one)
    const answers = await Promise.all([buyClass(tia, one.freeTrialId), buyClass(tia, one.freeTrialId)])
    const statuses = answers.map(r => r.status).sort()
    assert.deepEqual(statuses, [201, 409], `expected one grant and one refusal, got ${statuses}`)
    const trials = (await packagesOf(tia)).filter(p => p.isTrial)
    assert.equal(trials.length, 1, 'one trial')
  })

  test('PKG-43 a member who pays two Trial Pass checkouts opened side by side keeps the first trial, and the second payment is recorded, given back once and its Purchase closed Abandoned', async () => {
    const kai = await member(one)
    await expectStatus(await buyClass(kai, one.trialId), 200)
    const first = lastSession().params.metadata
    await expectStatus(await buyClass(kai, one.trialId), 200)
    const second = lastSession().params.metadata
    assert.notEqual(first.purchase_id, second.purchase_id)

    const firstIntent = `pi_${randomUUID()}`
    const secondIntent = `pi_${randomUUID()}`
    await expectStatus(await deliver({ intent: firstIntent, metadata: first }), 200)
    const asked = fake.callsTo('refunds.create').length
    await expectStatus(await deliver({ intent: secondIntent, metadata: second }), 200)

    const assertFirstTrialStands = async () => {
      const [trial, ...more] = await packagesOf(kai)
      assert.equal(more.length, 0, 'a second package was granted')
      assert.equal(trial!.kind, 'credit_bundle')
      assert.equal(trial!.isTrial, true)
      assert.equal(trial!.purchaseId, first.purchase_id)
      assert.equal(trial!.active, true)
      const sales = await purchasesOf(kai)
      assert.equal(sales.find(s => s.id === first.purchase_id)!.status, 'paid')
      const duplicate = sales.find(s => s.id === second.purchase_id)!
      assert.equal(duplicate.status, 'abandoned', 'the second sale is not closed: nothing was granted on it')
      assert.equal(duplicate.amountPaidSgd, '0.00')
    }
    await assertFirstTrialStands()
    const duplicate = (await paymentsOf(kai)).find(p => p.paymentIntentId === secondIntent)
    assert.ok(duplicate, 'the second payment is recorded nowhere')
    assert.equal(duplicate.purchaseId, second.purchase_id)
    assert.equal(duplicate.amountSgd, '20.00')
    assert.ok(duplicate.refundRequestedAt, 'its return is on its way')
    const returned = fake.callsTo('refunds.create').slice(asked)
    assert.deepEqual(
      returned.map(c => (c.args[0] as { payment_intent: string }).payment_intent),
      [secondIntent],
      'the second payment, and only it, is given back',
    )
    assert.equal(returned[0]!.account, ownAccountId(one), 'on the account it was paid on')

    await expectStatus(await deliver({ intent: secondIntent, metadata: second }), 200)
    assert.equal(fake.callsTo('refunds.create').length, asked + 1, 'a redelivery asked for it twice')
    await expectStatus(await deliverRefund(secondIntent, 2000), 200)
    assert.equal((await paymentsOf(kai)).find(p => p.paymentIntentId === secondIntent)!.status, 'refunded')
    assert.equal((await paymentsOf(kai)).find(p => p.paymentIntentId === firstIntent)!.status, 'succeeded')
    await assertFirstTrialStands()
  })

  /* ── trials, one per member per Entity ──────────────────────────────── */

  const trialsOf = async (who: Member) => (await packagesOf(who)).filter(p => p.isTrial)
  const trialStandingsOf = async (who: Member) => (await get(who, '/api/v1/me/class-packages')).entitlements

  test('PKG-69 a member who has ever held a trial in an Entity is refused another there 409 trial_already_used before any charge, and the catalogue reads it used for that Entity alone', async () => {
    const running = await member(one)
    await holds(one, running, 'credit_bundle', { trial: true, source: { class: one.pilates.trialId } })
    const lapsed = await member(one)
    await holds(one, lapsed, 'credit_bundle', { trial: true, source: { class: one.pilates.trialId }, expiresAt: new Date(Date.now() - DAY), active: false })

    for (const who of [running, lapsed]) {
      const asked = sessionsAsked()
      await expectStatus(await buyClass(who, one.pilates.trialId), 409, 'trial_already_used')
      await expectStatus(await buyClass(who, one.pilates.freeTrialId), 409, 'trial_already_used')
      await assertNothingSold(who, asked, 1)
      const { trial_by_entity: byEntity } = await trialStandingsOf(who)
      assert.deepEqual(byEntity[one.pilates.id], { trial_used: true, trial_eligible: false })
      assert.deepEqual(byEntity[one.yoga.id], { trial_used: false, trial_eligible: true })
    }
  })

  test('PKG-70 a member who used a trial in one Entity may buy one in another, once, priced or free', async () => {
    const free = await member(one)
    await holds(one, free, 'credit_bundle', { trial: true, source: { class: one.yoga.trialId } })
    await expectStatus(await buyClass(free, one.pilates.freeTrialId), 201)
    assert.deepEqual((await trialsOf(free)).map(t => t.sourceClassPackageId).sort(), [one.yoga.trialId, one.pilates.freeTrialId].sort())

    const priced = await member(one)
    await holds(one, priced, 'credit_bundle', { trial: true, source: { class: one.yoga.trialId } })
    const granted = await purchase(priced, { package_kind: 'class', package_id: one.pilates.trialId })
    assert.equal(granted.kind, 'credit_bundle')
    assert.equal(granted.isTrial, true)
    assert.equal((await trialsOf(priced)).length, 2)

    // A second one in the Entity they have now used is refused, whichever they bought.
    for (const who of [free, priced]) {
      const asked = sessionsAsked()
      await expectStatus(await buyClass(who, one.pilates.trialId), 409, 'trial_already_used')
      await expectStatus(await buyClass(who, one.pilates.freeTrialId), 409, 'trial_already_used')
      assert.equal(sessionsAsked(), asked, 'the provider was asked for a session')
      assert.equal((await trialsOf(who)).length, 2, 'a trial was granted')
    }
  })

  test('PKG-71 a group trial is for a member new to group classes in its Entity: any group package they hold or held there refuses it 409 trial_not_eligible, and any held in another Entity does not', async () => {
    for (const [kind, held] of [
      ['credit_bundle', { source: { class: one.pilates.bundleId } }],
      ['credit_bundle', { source: { class: one.pilates.bundleId }, expiresAt: new Date(Date.now() - DAY), active: false }],
    ] as const) {
      const sam = await member(one)
      await holds(one, sam, kind, held)
      const asked = sessionsAsked()
      await expectStatus(await buyClass(sam, one.pilates.trialId), 409, 'trial_not_eligible')
      await expectStatus(await buyClass(sam, one.pilates.freeTrialId), 409, 'trial_not_eligible')
      await assertNothingSold(sam, asked, 1)
      const { trial_by_entity: byEntity } = await trialStandingsOf(sam)
      assert.deepEqual(byEntity[one.pilates.id], { trial_used: false, trial_eligible: false })
      assert.deepEqual(byEntity[one.yoga.id], { trial_used: false, trial_eligible: true })

      // Their regular studio is another Entity's: the trial there is theirs to take.
      await expectStatus(await buyClass(sam, one.yoga.freeTrialId), 201)
      assert.equal((await trialsOf(sam)).length, 1)
    }
  })

  test('PKG-72 two free trial checkouts racing in one Entity grant one, and in two Entities grant both', async () => {
    const same = await member(one)
    const answers = await Promise.all([buyClass(same, one.pilates.freeTrialId), buyClass(same, one.pilates.freeTrialId)])
    assert.deepEqual(answers.map(r => r.status).sort(), [201, 409], 'one grant and one refusal')
    assert.equal((await trialsOf(same)).length, 1, 'one trial')
    for (const r of answers.filter(a => a.status === 409)) assert.equal(((await r.json()) as { error?: string }).error, 'trial_already_used')

    const apart = await member(one)
    const both = await Promise.all([buyClass(apart, one.pilates.freeTrialId), buyClass(apart, one.yoga.freeTrialId)])
    assert.deepEqual(both.map(r => r.status), [201, 201])
    assert.equal((await trialsOf(apart)).length, 2, 'one in each Entity')

    // The two requests above may not overlap at all, so this is the race held
    // open: a second grant begins while the first one's transaction is still
    // uncommitted. With no index to decide it, only the member's row lock makes
    // it wait, then read the first's trial.
    const { withTenant } = await import('../db')
    const { grantPackage } = await import('../services/packages/purchase')
    const rival = await member(one)
    const grant = () =>
      grantPackage(one.id, { clientId: rival.clientId, purchaseId: null, amountSgd: '0.00', packageKind: 'class', packageId: one.pilates.freeTrialId })
    let release!: () => void
    const open = new Promise<void>(resolve => (release = resolve))
    let firstGranted!: () => void
    const granted = new Promise<void>(resolve => (firstGranted = resolve))
    const first = withTenant(one.id, async () => {
      await grant()
      firstGranted()
      await open
    })
    await granted
    const second = withTenant(one.id, grant).then(
      () => 'granted',
      (err: { code?: string }) => err.code ?? String(err),
    )
    await new Promise(resolve => setTimeout(resolve, 300))
    release()
    await first
    assert.equal(await second, 'trial_already_used')
    assert.equal((await trialsOf(rival)).length, 1)
  })

  test('PKG-73 a member who pays for trials in two Entities opened side by side keeps both, and nothing is given back', async () => {
    const lee = await member(one)
    await expectStatus(await buyClass(lee, one.yoga.trialId), 200)
    const yoga = lastSession().params.metadata
    await expectStatus(await buyClass(lee, one.pilates.trialId), 200)
    const pilates = lastSession().params.metadata

    const asked = fake.callsTo('refunds.create').length
    await expectStatus(await deliver({ metadata: yoga }), 200)
    await expectStatus(await deliver({ metadata: pilates }), 200)

    assert.deepEqual((await trialsOf(lee)).map(t => t.sourceClassPackageId).sort(), [one.yoga.trialId, one.pilates.trialId].sort())
    assert.equal(fake.callsTo('refunds.create').length, asked, 'a payment was given back')
    assert.deepEqual((await purchasesOf(lee)).map(p => p.status), ['paid', 'paid'])
  })

  test('PAY-85 a member who pays two trial checkouts for one Entity opened side by side keeps the first, and the second payment is given back and its Purchase closed Abandoned', async () => {
    const ned = await member(one)
    await expectStatus(await buyClass(ned, one.pilates.trialId), 200)
    const first = lastSession().params.metadata
    await expectStatus(await buyClass(ned, one.pilates.trialId), 200)
    const second = lastSession().params.metadata

    const secondIntent = `pi_${randomUUID()}`
    await expectStatus(await deliver({ metadata: first }), 200)
    const asked = fake.callsTo('refunds.create').length
    await expectStatus(await deliver({ intent: secondIntent, metadata: second }), 200)

    const [trial, ...more] = await packagesOf(ned)
    assert.equal(more.length, 0, 'a second package was granted')
    assert.equal(trial!.purchaseId, first.purchase_id)
    const sales = await purchasesOf(ned)
    assert.equal(sales.find(s => s.id === second.purchase_id)!.status, 'abandoned')
    assert.deepEqual(
      fake.callsTo('refunds.create').slice(asked).map(c => (c.args[0] as { payment_intent: string }).payment_intent),
      [secondIntent],
      'the second payment, and only it, is given back',
    )
  })

  test('PKG-74 a trial staff give follows the same rule: refused where the member already holds one, granted in another Entity, and a sale then follows the gift', async () => {
    const comp = (who: Member, packageId: string) =>
      asAdmin('POST', `/clients/${who.clientId}/packages`, {
        request_id: randomUUID(),
        package_kind: 'class',
        package_id: packageId,
        price_sgd: '0',
        total_sgd: '0',
        payment_method: 'gift',
        processed_by: 'customer',
        note: 'welcome gift',
      })

    const dee = await member(one)
    await holds(one, dee, 'credit_bundle', { trial: true, source: { class: one.yoga.trialId } })
    await expectStatus(await comp(dee, one.yoga.trialId), 409, 'trial_already_used')
    assert.equal((await trialsOf(dee)).length, 1, 'a second Yoga trial was given')
    const given = await expectStatus(await comp(dee, one.pilates.trialId), 201)
    assert.ok(given.client_package_id)
    assert.equal((await trialsOf(dee)).length, 2)

    await expectStatus(await comp(dee, one.pilates.freeTrialId), 409, 'trial_already_used')
    const asked = sessionsAsked()
    await expectStatus(await buyClass(dee, one.pilates.freeTrialId), 409, 'trial_already_used')
    assert.equal(sessionsAsked(), asked)

    // Being new to the Entity is a condition of buying: an Admin may still give a trial to a member who holds a package there.
    const guest = await member(one)
    await holds(one, guest, 'credit_bundle', { source: { class: one.pilates.bundleId } })
    await expectStatus(await comp(guest, one.pilates.trialId), 201)
    assert.equal((await trialsOf(guest)).length, 1)
  })

  test('PKG-75 a package held with no catalogue package behind it counts against every Entity: a legacy trial refuses any trial, a legacy bundle makes the member not new', async () => {
    const imported = await member(one)
    await holds(one, imported, 'credit_bundle', { trial: true, source: null })
    for (const id of [one.yoga.trialId, one.pilates.trialId, one.pilates.freeTrialId, one.yoga.freeTrialId]) {
      const asked = sessionsAsked()
      await expectStatus(await buyClass(imported, id), 409, 'trial_already_used')
      assert.equal(sessionsAsked(), asked)
    }
    assert.equal((await trialsOf(imported)).length, 1)
    const { trial_by_entity: usedEverywhere } = await trialStandingsOf(imported)
    for (const entity of [one.yoga.id, one.pilates.id]) assert.deepEqual(usedEverywhere[entity], { trial_used: true, trial_eligible: false })

    const legacy = await member(one)
    await holds(one, legacy, 'credit_bundle', { source: null })
    for (const id of [one.yoga.trialId, one.pilates.freeTrialId]) {
      await expectStatus(await buyClass(legacy, id), 409, 'trial_not_eligible')
    }
    assert.equal((await trialsOf(legacy)).length, 0)
    const { trial_by_entity: heldEverywhere } = await trialStandingsOf(legacy)
    for (const entity of [one.yoga.id, one.pilates.id]) assert.deepEqual(heldEverywhere[entity], { trial_used: false, trial_eligible: false })
  })

  test('PKG-76 the catalogue reads trial_used and trial_eligible for each live Entity, none for an archived one, beside the studio-wide pair', async () => {
    const [archived] = await harness.db
      .insert(schema.entities)
      .values({ tenantId: one.id, name: `${NAME} Barre`, slug: `barre-${run}`, position: 102, archivedAt: new Date() })
      .returning({ id: schema.entities.id })

    const fresh = await member(one)
    const before = await trialStandingsOf(fresh)
    assert.equal(before.trial_used, false)
    assert.equal(before.trial_eligible, true)
    for (const entity of [one.yoga.id, one.pilates.id]) assert.deepEqual(before.trial_by_entity[entity], { trial_used: false, trial_eligible: true })
    assert.equal(before.trial_by_entity[archived!.id], undefined, 'an archived Entity has no page to read it on')

    await expectStatus(await buyClass(fresh, one.pilates.freeTrialId), 201)
    const after = await trialStandingsOf(fresh)
    assert.equal(after.trial_used, true, 'studio-wide: a trial held anywhere')
    assert.equal(after.trial_eligible, false, 'studio-wide: a package held anywhere')
    assert.deepEqual(after.trial_by_entity[one.pilates.id], { trial_used: true, trial_eligible: false })
    assert.deepEqual(after.trial_by_entity[one.yoga.id], { trial_used: false, trial_eligible: true })
  })

  /* ── trials, one per member per Trial Type per Entity ───────────────── */

  const buyPt = (who: Member, packageId: string) => checkout(who, { package_kind: 'pt', package_id: packageId })
  const byType = async (who: Member, entityId: string) => (await trialStandingsOf(who)).trial_by_entity_type[entityId]

  test('PKG-81 a trial is judged by its type: a private package does not stand in the way of the group trial, nor a group package or a 2on1 one of the 1on1 trial, and a 1on1 package does', async () => {
    const ptRegular = await member(one)
    await holds(one, ptRegular, 'pt', { source: { pt: one.pilates.ptId } })
    assert.deepEqual(await byType(ptRegular, one.pilates.id), {
      group: { trial_used: false, trial_eligible: true },
      '1on1': { trial_used: false, trial_eligible: false },
      '2on1': { trial_used: false, trial_eligible: true },
    })
    await expectStatus(await buyClass(ptRegular, one.pilates.freeTrialId), 201)
    const asked = sessionsAsked()
    await expectStatus(await buyPt(ptRegular, one.pilates.ptTrialId), 409, 'trial_not_eligible')
    await expectStatus(await buyPt(ptRegular, one.pilates.freePtTrialId), 409, 'trial_not_eligible')
    assert.equal(sessionsAsked(), asked, 'the provider was asked for a session')

    for (const [kind, source] of [
      ['credit_bundle', { class: one.pilates.bundleId }],
      ['pt', { pt: one.pilates.pt2on1Id }],
    ] as const) {
      const regular = await member(one)
      await holds(one, regular, kind, { source })
      await expectStatus(await buyPt(regular, one.pilates.freePtTrialId), 201)
      const [trial] = (await packagesOf(regular)).filter(p => p.isTrial)
      assert.equal(trial!.kind, 'pt')
      assert.equal(trial!.sourcePtPackageId, one.pilates.freePtTrialId)
    }
  })

  test('PKG-82 a PT trial is once per member per Entity: priced, it is bought through the provider and lands a trial; a second there is refused 409 trial_already_used, priced or free, and one in another Entity is not', async () => {
    const tom = await member(one)
    const granted = await purchase(tom, { package_kind: 'pt', package_id: one.pilates.ptTrialId })
    assert.equal(granted.kind, 'pt')
    assert.equal(granted.isTrial, true)
    assert.equal(granted.amountPaidSgd, '90.00')

    const asked = sessionsAsked()
    await expectStatus(await buyPt(tom, one.pilates.ptTrialId), 409, 'trial_already_used')
    await expectStatus(await buyPt(tom, one.pilates.freePtTrialId), 409, 'trial_already_used')
    assert.equal(sessionsAsked(), asked, 'the provider was asked for a session')
    assert.deepEqual((await byType(tom, one.pilates.id))['1on1'], { trial_used: true, trial_eligible: false })

    // Another Entity's, and another type's in this one, are still theirs.
    await expectStatus(await buyPt(tom, one.yoga.freePtTrialId), 201)
    await expectStatus(await buyClass(tom, one.pilates.freeTrialId), 201)
    assert.equal((await packagesOf(tom)).filter(p => p.isTrial).length, 3)
  })

  test('PKG-84 a free Unlimited trial bought with the Cross-Location Add-On charges the Add-On through the provider, and the trial lands carrying it', async () => {
    const trial = await catalogue(one.id, { kind: 'unlimited', isTrial: true, entityId: one.pilates.id, durationMonths: 1, priceSgd: '0.00', name: `${NAME} free unlimited trial ${run}` })
    const ivy = await member(one)
    await expectStatus(await buyClass(ivy, trial, { location_id: one.locationId, cross_location_add_on: true }), 200)
    const { params } = lastSession()
    assert.equal(sessionTotal(params), Math.round(Number(one.rateSgd) * 100), 'the provider charges the Add-On, one month of it')

    await expectStatus(await deliver(), 200)
    const [held] = (await packagesOf(ivy)).filter(p => p.sourceClassPackageId === trial)
    assert.ok(held, 'the webhook granted nothing')
    assert.equal(held.kind, 'unlimited')
    assert.equal(held.isTrial, true)
    assert.equal(held.amountPaidSgd, '0.00')
    assert.equal(held.crossLocationPaidSgd, Number(one.rateSgd).toFixed(2))
  })

  /* ── prices: Promotions and Promo Codes ─────────────────────────────── */

  async function promotion(at: Studio, parentId: string, values: { label: string; percentOff?: number; specialPriceSgd?: string; startsAt: Date; endsAt: Date }): Promise<string> {
    const [row] = await harness.db
      .insert(schema.promotions)
      .values({
        tenantId: at.id,
        parentType: 'class_package',
        parentId,
        kind: values.percentOff !== undefined ? 'percent' : 'special_price',
        percentOff: values.percentOff ?? null,
        specialPriceSgd: values.specialPriceSgd ?? null,
        label: values.label,
        startsAt: values.startsAt,
        endsAt: values.endsAt,
        createdByStaffId: at.admin.id,
      })
      .returning({ id: schema.promotions.id })
    return row!.id
  }

  test('PKG-02, PKG-03, PKG-04 at purchase the one live Promotion giving the lowest price applies, a tie goes to the lowest id, and one outside its window is ignored', async () => {
    const bundle = await catalogue(one.id, { kind: 'credit_bundle', credits: 10, validityDays: 90, priceSgd: '150.00', name: `${NAME} promoted` })
    const now = Date.now()
    const live = { startsAt: new Date(now - DAY), endsAt: new Date(now + DAY) }
    await promotion(one, bundle, { label: 'Ten off', percentOff: 10, ...live }) // 135.00
    const winner = await promotion(one, bundle, { label: 'Hundred', specialPriceSgd: '100.00', ...live })
    await promotion(one, bundle, { label: 'Also hundred', specialPriceSgd: '100.00', ...live }) // same price, later id
    await promotion(one, bundle, { label: 'Ended', specialPriceSgd: '50.00', startsAt: new Date(now - 3 * DAY), endsAt: new Date(now - DAY) })
    await promotion(one, bundle, { label: 'Not yet', specialPriceSgd: '40.00', startsAt: new Date(now + DAY), endsAt: new Date(now + 3 * DAY) })

    const lia = await member(one)
    await expectStatus(await buyClass(lia, bundle), 200)
    const { params } = lastSession()
    assert.equal(sessionTotal(params), 10000, 'charged the lowest live price, and only one Promotion applied')
    assert.equal(params.metadata.applied_promotion_id, winner)

    await expectStatus(await deliver(), 200)
    const [granted] = await packagesOf(lia)
    assert.equal(granted!.appliedPromotionId, winner, 'the tie went to the lowest id')
    assert.equal(granted!.amountPaidSgd, '100.00')
    assert.equal(granted!.listPriceSgd, '150.00')
    const [sale] = await purchasesOf(lia)
    assert.equal(sale!.totalSgd, '100.00')
    assert.equal(sale!.amountPaidSgd, '100.00')
  })

  test('PAY-06 a Promotion or a Promo Code taking the total to 0 skips payment and grants the package at once', async () => {
    // A Promotion that makes the bundle free.
    const freeBundle = await catalogue(one.id, { kind: 'credit_bundle', credits: 5, validityDays: 30, priceSgd: '80.00', name: `${NAME} gratis` })
    await promotion(one, freeBundle, { label: 'On the house', specialPriceSgd: '0.00', startsAt: new Date(Date.now() - DAY), endsAt: new Date(Date.now() + DAY) })
    const uma = await member(one)
    let asked = sessionsAsked()
    const granted = await expectStatus(await buyClass(uma, freeBundle), 201)
    assert.equal(granted.outcome, 'granted')
    assert.equal(sessionsAsked(), asked, 'the provider was asked for a session')
    const [held] = await packagesOf(uma)
    assert.equal(held!.id, granted.client_package_id)
    assert.equal(held!.amountPaidSgd, '0.00')
    assert.equal(held!.listPriceSgd, '80.00')
    assert.equal(held!.creditsOrSessionsRemaining, 5)
    const [sale] = await purchasesOf(uma)
    assert.ok(sale, 'the sale is recorded')
    assert.equal(sale.totalSgd, '0.00')
    assert.notEqual(sale.status, 'open')
    assert.equal((await paymentsOf(uma)).length, 0, 'no money moved')

    // A Promo Code worth more than the price.
    const code = `FREE-${run.slice(-6).toUpperCase()}`
    const [promo] = await harness.db
      .insert(schema.promoCodes)
      .values({ tenantId: one.id, code, label: 'Free bundle', kind: 'amount', amountOffSgd: '500.00', appliesToAll: true, createdByStaffId: one.admin.id })
      .returning({ id: schema.promoCodes.id })
    const val = await member(one)
    asked = sessionsAsked()
    const viaCode = await expectStatus(await buyClass(val, one.bundleId, { promo_code: code }), 201)
    assert.equal(viaCode.outcome, 'granted')
    assert.equal(sessionsAsked(), asked)
    const [bundle] = await packagesOf(val)
    assert.equal(bundle!.id, viaCode.client_package_id)
    assert.equal(bundle!.appliedPromoCodeId, promo!.id)
    assert.equal(bundle!.amountPaidSgd, '0.00')
    assert.equal(bundle!.creditsOrSessionsRemaining, 10)
    assert.equal((await purchasesOf(val)).length, 1)
  })

  /* ── the Cross-Location Add-On ──────────────────────────────────────── */

  const quote = (who: Member, clientPackageId: string) =>
    post(who, '/api/v1/me/checkout/cross-location/quote', { client_package_id: clientPackageId })
  const buyAddOn = async (who: Member, clientPackageId: string) =>
    post(who, '/api/v1/me/checkout/cross-location', await billed(harness.app, who.headers, { client_package_id: clientPackageId }))

  const addMonths = (d: Date, months: number) => {
    const next = new Date(d)
    next.setUTCMonth(next.getUTCMonth() + months)
    return next
  }

  test('PAY-07 on an Activated plan with 3 months and 10 days left, the Add-On is quoted as 4 whole months times the rate', async () => {
    const at = new Date('2031-03-01T04:00:00Z')
    harness.clock.set(at)
    try {
      const pia = await member(one)
      const plan = await holds(one, pia, 'unlimited', { expiresAt: new Date(addMonths(at, 3).getTime() + 10 * DAY) })
      const q = await expectStatus(await quote(pia, plan), 200)
      assert.equal(q.months, 4)
      assert.equal(q.rate_sgd, one.rateSgd)
      assert.equal(q.price_sgd, (Number(one.rateSgd) * 4).toFixed(2))
    } finally {
      harness.clock.reset()
    }
  })

  test("PAY-08 on a Dormant plan, the Add-On is priced at the plan's full Duration", async () => {
    const quinn = await member(one)
    const plan = await holds(one, quinn, 'unlimited', { durationMonths: 6 })
    const q = await expectStatus(await quote(quinn, plan), 200)
    assert.equal(q.months, 6)
    assert.equal(q.price_sgd, (Number(one.rateSgd) * 6).toFixed(2))
  })

  test('PAY-09 a standalone Add-On bought on a live plan makes the plan cover every Location of the studio', async () => {
    const rex = await member(one)
    const plan = await holds(one, rex, 'unlimited', { durationMonths: 2 })
    const elsewhere = await addClass(one, { atSecond: true })
    await expectStatus(await book(rex, elsewhere), 409, 'location_not_covered')

    await expectStatus(await buyAddOn(rex, plan), 200)
    const { params } = lastSession()
    assert.equal(params.metadata.kind, 'cross_location_add_on')
    const price = (Number(one.rateSgd) * 2).toFixed(2)
    assert.equal(sessionTotal(params), Math.round(Number(price) * 100))
    assert.equal((await pkg(plan)).crossLocationPaidSgd, null, 'covered before the money arrived')

    await expectStatus(await deliver(), 200)
    assert.equal((await pkg(plan)).crossLocationPaidSgd, price)
    const [sale] = await purchasesOf(rex)
    assert.equal(sale!.totalSgd, price)
    assert.equal(sale!.amountPaidSgd, price)
    const [payment] = await paymentsOf(rex)
    assert.equal(payment!.clientPackageId, plan)
    assert.equal(payment!.amountSgd, price)

    const entitlements = (await get(rex, '/api/v1/me/packages')).entitlements
    assert.equal(entitlements.unlimited_covers_both, true)
    await expectStatus(await book(rex, elsewhere), 201)
  })

  /** The payments Stripe is asked to give back while `run` runs. */
  async function returnedDuring(run: () => Promise<void>): Promise<string[]> {
    const asked = fake.callsTo('refunds.create').length
    await run()
    return fake
      .callsTo('refunds.create')
      .slice(asked)
      .map(c => (c.args[0] as { payment_intent: string }).payment_intent)
  }

  test('PAY-101 the webhook and the confirmation page delivering one standalone Add-On payment at once record it once, and give nothing back', async () => {
    const uma = await member(one)
    const plan = await holds(one, uma, 'unlimited', { durationMonths: 2 })
    await expectStatus(await buyAddOn(uma, plan), 200)
    const [sale] = await purchasesOf(uma)
    const intent = `pi_${randomUUID()}`

    const returned = await returnedDuring(async () => {
      // Both have found no payment recorded before either can record one.
      await inFlightTogether<unknown>(harness.db, sql`SELECT id FROM purchases WHERE id = ${sale!.id}`, [
        () => deliver({ intent }).then(res => expectStatus(res, 200)),
        () => sync(uma, paidSession(intent)),
      ])
    })

    assert.deepEqual(returned, [])
    assert.equal((await paymentsOf(uma)).length, 1)
    assert.equal((await pkg(plan)).crossLocationPaidSgd, (Number(one.rateSgd) * 2).toFixed(2))
  })

  test('PAY-102 a genuine second payment for an Add-On the plan already carries is given back by itself, once, and leaves the first standing', async () => {
    const val = await member(one)
    const plan = await holds(one, val, 'unlimited', { durationMonths: 2 })
    await expectStatus(await buyAddOn(val, plan), 200)
    const first = lastSession().params.metadata
    await expectStatus(await buyAddOn(val, plan), 200)
    const secondIntent = `pi_${randomUUID()}`

    const returned = await returnedDuring(async () => {
      await expectStatus(await deliver({ metadata: first }), 200)
      await expectStatus(await deliver({ intent: secondIntent }), 200)
      await expectStatus(await deliver({ intent: secondIntent }), 200)
    })
    assert.deepEqual(returned, [secondIntent], 'the second payment bought nothing')

    const price = (Number(one.rateSgd) * 2).toFixed(2)
    const saleOf = async (intent: string) => {
      const payment = (await paymentsOf(val)).find(p => p.paymentIntentId === intent)!
      const purchase = (await purchasesOf(val)).find(p => p.id === payment.purchaseId)!
      return [payment.status, purchase.status]
    }
    assert.deepEqual(await saleOf(secondIntent), ['succeeded', 'abandoned'], 'on record until Stripe confirms')
    assert.equal((await pkg(plan)).crossLocationPaidSgd, price)

    await expectStatus(await deliverRefund(secondIntent, Math.round(Number(price) * 100)), 200)
    assert.deepEqual(await saleOf(secondIntent), ['refunded', 'abandoned'])
    assert.equal((await pkg(plan)).crossLocationPaidSgd, price, 'the Add-On they did buy stays')
    assert.deepEqual((await purchasesOf(val)).map(p => p.status).sort(), ['abandoned', 'paid'])
  })

  test('PAY-116 an Add-On paid for after its plan was refunded is given back by itself, once, with one email, and is never put on the plan', async () => {
    const wes = await member(one)
    const planIntent = `pi_${randomUUID()}`
    await expectStatus(await buyClass(wes, one.unlimitedId, { location_id: one.locationId }), 200)
    await expectStatus(await deliver({ intent: planIntent }), 200)
    const [plan] = await packagesOf(wes)
    await expectStatus(await buyAddOn(wes, plan!.id), 200)
    await expectStatus(await deliverRefund(planIntent, 30000), 200)
    assert.equal((await pkg(plan!.id)).active, false, 'the plan was Voided')

    const intent = `pi_${randomUUID()}`
    const mailed = async () =>
      (
        await harness.db
          .select()
          .from(schema.emailLog)
          .where(and(eq(schema.emailLog.recipientEmail, wes.email), eq(schema.emailLog.templateSlug, 'purchase_refunded')))
      ).length
    const before = await mailed()
    const returned = await returnedDuring(async () => {
      await expectStatus(await deliver({ intent }), 200)
      await expectStatus(await deliver({ intent }), 200)
    })
    assert.deepEqual(returned, [intent], 'the Add-On covers nothing, so its money goes back')
    assert.equal((await pkg(plan!.id)).crossLocationPaidSgd, null)
    const payment = (await paymentsOf(wes)).find(p => p.paymentIntentId === intent)!
    assert.equal((await purchasesOf(wes)).find(p => p.id === payment.purchaseId)!.status, 'abandoned')
    assert.equal((await mailed()) - before, 1)
  })

  test('PAY-129 an Add-On paid for after its complimentary plan was removed is recorded and given back once', async () => {
    const zed = await member(one)
    const plan = await holds(one, zed, 'unlimited')
    await harness.db.update(schema.clientPackages).set({ complimentary: true, amountPaidSgd: '0.00' }).where(eq(schema.clientPackages.id, plan))
    await expectStatus(await buyAddOn(zed, plan), 200)
    await expectStatus(await asAdmin('POST', `/clients/${zed.clientId}/packages/${plan}/remove`, { reason: 'Given by mistake' }), 200)
    assert.deepEqual(await packagesOf(zed), [])

    const intent = `pi_${randomUUID()}`
    const returned = await returnedDuring(async () => {
      await expectStatus(await deliver({ intent }), 200)
      await expectStatus(await deliver({ intent }), 200)
    })
    assert.deepEqual(returned, [intent], 'there is no plan to put it on, so its money goes back')
    const [payment] = await paymentsOf(zed)
    assert.deepEqual([payment!.paymentIntentId, payment!.clientPackageId], [intent, null])
    assert.equal((await purchasesOf(zed)).find(p => p.id === payment!.purchaseId)!.status, 'abandoned')
  })

  test('PAY-130 an Add-On paid for while its plan is being refunded is given back, not put on a plan about to end', async () => {
    const yas = await member(one)
    await expectStatus(await buyClass(yas, one.unlimitedId, { location_id: one.locationId }), 200)
    await expectStatus(await deliver({ intent: `pi_${randomUUID()}` }), 200)
    const [plan] = await packagesOf(yas)
    await expectStatus(await buyAddOn(yas, plan!.id), 200)
    await expectStatus(await asAdmin('POST', `/clients/${yas.clientId}/packages/${plan!.id}/refund`, { reason: 'Moving away' }), 200)
    assert.equal((await pkg(plan!.id)).active, true, 'Stripe has not confirmed it yet')

    const intent = `pi_${randomUUID()}`
    const returned = await returnedDuring(async () => {
      await expectStatus(await deliver({ intent }), 200)
    })
    assert.deepEqual(returned, [intent])
    assert.equal((await pkg(plan!.id)).crossLocationPaidSgd, null)
  })

  test('PAY-10 a plan that already carries an Add-On is refused another', async () => {
    const sue = await member(one)
    const plan = await holds(one, sue, 'unlimited', { crossLocation: '40.00' })
    const asked = sessionsAsked()
    await expectStatus(await quote(sue, plan), 409, 'cross_location_already_added')
    await expectStatus(await buyAddOn(sue, plan), 409, 'cross_location_already_added')
    assert.equal(sessionsAsked(), asked)
    assert.equal((await purchasesOf(sue)).length, 0)
    assert.equal((await pkg(plan)).crossLocationPaidSgd, '40.00')
  })

  test('PAY-11 a member holding no live Unlimited Plan is refused a standalone Add-On', async () => {
    const tom = await member(one)
    const bundle = await holds(one, tom, 'credit_bundle')
    const lapsed = await holds(one, tom, 'unlimited', { expiresAt: new Date(Date.now() - DAY), active: false })
    const asked = sessionsAsked()
    await expectStatus(await buyAddOn(tom, bundle), 400, 'cross_location_requires_unlimited')
    await expectStatus(await buyAddOn(tom, lapsed), 400, 'cross_location_plan_not_live')
    assert.equal(sessionsAsked(), asked)
    assert.equal((await purchasesOf(tom)).length, 0)
  })

  test('PAY-125 a studio with no other open Location refuses the Add-On, with a new plan and on a held one, before the provider is asked', async () => {
    const may = await member(one)
    const plan = await holds(one, may, 'unlimited')
    const elsewhere = await holds(one, may, 'unlimited', { locationId: one.secondLocationId })
    const closed = await harness.db
      .update(schema.locations)
      .set({ archivedAt: new Date() })
      .where(
        and(
          eq(schema.locations.tenantId, one.id),
          ne(schema.locations.id, one.locationId),
          isNull(schema.locations.archivedAt),
        ),
      )
      .returning({ id: schema.locations.id })
    assert.ok(closed.length > 0)
    try {
      const asked = sessionsAsked()
      const withPlan = { location_id: one.locationId, cross_location_add_on: true }
      const refused = await expectStatus(await buyClass(may, one.unlimitedId, withPlan), 400, 'cross_location_nothing_to_charge')
      assert.match(refused.message, /no other location/)
      await expectStatus(await quote(may, plan), 400, 'cross_location_nothing_to_charge')
      await expectStatus(await buyAddOn(may, plan), 400, 'cross_location_nothing_to_charge')
      assert.equal(sessionsAsked(), asked)
      assert.equal((await purchasesOf(may)).length, 0)

      // A plan homed at a Location since archived still has the open one to add.
      await expectStatus(await quote(may, elsewhere), 200)
      // The plan alone is sold as ever.
      await expectStatus(await buyClass(may, one.unlimitedId, { location_id: one.locationId }), 200)
    } finally {
      await harness.db
        .update(schema.locations)
        .set({ archivedAt: null })
        .where(inArray(schema.locations.id, closed.map(l => l.id)))
    }
    await expectStatus(await quote(may, plan), 200)
  })

  test('PAY-12 an Add-On ends with its plan when the plan expires', async () => {
    const tick = await expiryTick(one)
    const una = await member(one)
    const plan = await holds(one, una, 'unlimited', { crossLocation: '40.00', expiresAt: new Date(tick.getTime() - HOUR) })

    harness.clock.set(tick)
    try {
      await jobs.scheduledJobs.expirePackages()
      const ended = await pkg(plan)
      assert.equal(ended.active, false, 'the plan expired')
      const entitlements = (await get(una, '/api/v1/me/packages')).entitlements
      assert.equal(entitlements.has_active_unlimited, false)
      assert.equal(entitlements.unlimited_covers_both, false, 'the Add-On outlived its plan')
      await expectStatus(await book(una, await addClass(one, { atSecond: true })), 409)
      await expectStatus(await book(una, await addClass(one)), 409)
    } finally {
      harness.clock.reset()
    }
  })

  /** The next instant the daily expiry job runs for `at`: 01:05 in its own zone, a week out. */
  async function expiryTick(at: Studio): Promise<Date> {
    const { isDailySlot, SLOT_MINUTES } = await import('../jobs/local-time')
    const slot = SLOT_MINUTES * 60 * 1000
    // On the grid, as the scheduler's ticks are: five minutes past an
    // unaligned start can fall outside the slot it was found in.
    const from = Math.floor((Date.now() + 7 * DAY) / slot) * slot
    for (let t = from; t < from + 2 * DAY; t += slot) {
      if (isDailySlot(at.timezone, 1, new Date(t))) return new Date(t + 5 * 60 * 1000)
    }
    throw new Error(`no 01:00 slot for ${at.timezone}`)
  }

  /* ── whose packages ─────────────────────────────────────────────────── */

  test("PAY-17 another studio's package cannot be bought, and a member sees and uses only their own packages", async () => {
    const mia = await member(one)
    const ned = await member(two)
    const asked = sessionsAsked()
    await expectStatus(await buyClass(mia, two.bundleId), 404, 'class_package_not_found')
    await expectStatus(await checkout(mia, { package_kind: 'pt', package_id: two.ptId }), 404, 'pt_package_not_found')
    await assertNothingSold(mia, asked)

    const miasBundle = await holds(one, mia, 'credit_bundle')
    const miasPlan = await holds(one, mia, 'unlimited')
    const nedsPlan = await holds(two, ned, 'unlimited')

    // Another member of the same studio.
    const kit = await member(one)
    assert.deepEqual((await get(kit, '/api/v1/me/packages')).client_packages, [])
    await expectStatus(await quote(kit, miasPlan), 404, 'client_package_not_found')
    await expectStatus(await buyAddOn(kit, miasPlan), 404, 'client_package_not_found')

    // A member of another studio.
    assert.deepEqual(
      (await get(ned, '/api/v1/me/packages')).client_packages.map((p: any) => p.id),
      [nedsPlan],
      "another studio's packages are visible",
    )
    await expectStatus(await quote(ned, miasPlan), 404, 'client_package_not_found')
    await expectStatus(await buyAddOn(ned, miasPlan), 404, 'client_package_not_found')
    await expectStatus(await quote(mia, nedsPlan), 404, 'client_package_not_found')

    // Mia's own list is hers, unchanged by any of that.
    const listed = (await get(mia, '/api/v1/me/packages')).client_packages.map((p: any) => p.id).sort()
    assert.deepEqual(listed, [miasBundle, miasPlan].sort())
    assert.equal((await pkg(miasPlan)).crossLocationPaidSgd, null)
  })

  test('PAY-17 checkout is refused to a session signed in on another studio and to a staff session', async () => {
    const mia = await member(one)
    const asked = sessionsAsked()
    // Mia's session, presented on studio two's hostname.
    const elsewhere = { ...mia, headers: { ...mia.headers, 'X-Tenant-Slug': two.slug, Origin: `http://${two.slug}.localhost:3000` } }
    // Neither session is a member's here, so neither has Billing details to name:
    // the request is refused before its body is read.
    await expectStatus(await post(elsewhere, '/api/v1/me/checkout/package', { package_kind: 'class', package_id: two.bundleId }), 401)
    // A staff member's session is not a member's.
    const staff = { ...mia, headers: one.admin.headers }
    await expectStatus(await post(staff, '/api/v1/me/checkout/package', { package_kind: 'class', package_id: one.bundleId }), 401)
    assert.equal(sessionsAsked(), asked)
    assert.equal((await purchasesOf(mia)).length, 0)
  })

  test('PAY-17 a checkout-completed delivery naming a package of another studio grants nothing', async () => {
    const mia = await member(one)
    await expectStatus(await buyClass(mia, one.bundleId), 200)
    const { params } = lastSession()
    // The body is edited to name studio two's catalogue: the grant runs in the
    // buyer's studio, where that id names nothing.
    const res = await deliver({ metadata: { ...params.metadata, package_id: two.bundleId } })
    assert.notEqual(res.status, 200)
    assert.equal((await packagesOf(mia)).filter(p => p.sourceClassPackageId === two.bundleId).length, 0)
    const [twoOwn] = await harness.db
      .select({ n: sql<number>`count(*)::int` })
      .from(schema.clientPackages)
      .where(and(eq(schema.clientPackages.tenantId, two.id), eq(schema.clientPackages.clientId, mia.clientId)))
    assert.equal(twoOwn!.n, 0)
  })
})
