import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, describe, test } from 'node:test'
import { eq, sql } from 'drizzle-orm'
import { integrationTestsEnabled, inTenantContext, SKIP_REASON, startTestApp, type TestApp } from './harness'
import { abortOnce } from './abort-once'
import { inFlightTogether } from './in-flight'
import { ownAccountId, stripeWebhookPath, type StripeFake } from './stripe-fake'

const run = Date.now().toString(36)
const DOMAIN = `${run}.refunds.test`
// Not ending in "Flow" / "Bundle": isolation.test.ts purges by those suffixes.
const CLASS_TYPE_NAME = `Refund class type ${run}`
const BUNDLE_NAME = `Refund pass ${run}`
const PLAN_NAME = `Refund plan ${run}`
const PT_PACKAGE_NAME = `Refund PT ${run}`
const WORKSHOP_NAME = `Refund workshop ${run}`
const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR

/**
 * Refunds over real HTTP, with the payment provider replaced by the
 * in-process fake at its one seam (`stripe-fake.ts`).
 *
 * A Refund is two halves, and every journey here drives both the way they run
 * in production: an admin presses the button (`issueRefund`, which only calls
 * the provider), and then the provider's `charge.refunded` delivery arrives at
 * the webhook route and does the unwind. The dashboard path is the second half
 * alone. Each test then reads the rows back: the Purchase, its payments, the
 * package, its bookings and their cancellation records, the Promo Code
 * redemption — and which provider account the fake was called on.
 */
describe('refunds over HTTP', { skip: integrationTestsEnabled ? false : SKIP_REASON }, () => {
  let harness!: TestApp
  let schema!: typeof import('../db/schema')
  let fake!: StripeFake
  let classTypesSvc!: typeof import('../services/catalog/class-types')
  let classPackagesSvc!: typeof import('../services/packages/class-packages')
  let ptPackagesSvc!: typeof import('../services/packages/pt-packages')
  let purchaseSvc!: typeof import('../services/packages/purchase')

  type Studio = {
    id: string
    slug: string
    locationId: string
    roomId: string
    classTypeId: string
    bundleId: string
    planId: string
    ptPackageId: string
  }
  type Staff = { staffId: string; headers: Record<string, string> }
  type Member = { clientId: string; headers: Record<string, string> }
  type Paid = { purchaseId: string; clientPackageId: string; intents: string[] }
  type Reply = { status: number; body: any }

  let one!: Studio
  let two!: Studio
  let adminAtOne!: Staff
  let teacherAtOne!: Staff
  let adminAtTwo!: Staff

  const emailFor = (name: string) => `${name.toLowerCase().replace(/\s+/g, '-')}@${DOMAIN}`

  async function studio(tenant: { id: string; slug: string }): Promise<Studio> {
    const [location] = await harness.db
      .select()
      .from(schema.locations)
      .where(eq(schema.locations.tenantId, tenant.id))
      .limit(1)
    assert.ok(location, `expected a seeded location for ${tenant.slug}`)
    const [room] = await harness.db.select().from(schema.rooms).where(eq(schema.rooms.locationId, location.id)).limit(1)
    assert.ok(room, `expected a seeded room for ${tenant.slug}`)
    const classType = await classTypesSvc.createClassType(tenant.id, { name: CLASS_TYPE_NAME })
    const bundle = await classPackagesSvc.createClassPackage(tenant.id, {
      name: BUNDLE_NAME,
      kind: 'credit_bundle',
      credits: 10,
      validityDays: 90,
      priceSgd: '200.00',
    })
    const plan = await classPackagesSvc.createClassPackage(tenant.id, {
      name: PLAN_NAME,
      kind: 'unlimited',
      durationMonths: 1,
      priceSgd: '300.00',
    })
    const pt = await ptPackagesSvc.createPtPackage(tenant.id, {
      name: PT_PACKAGE_NAME,
      sessionType: '1on1',
      numSessions: 5,
      validityDays: 60,
      priceSgd: '500.00',
    })
    return {
      ...tenant,
      locationId: location.id,
      roomId: room.id,
      classTypeId: classType.id,
      bundleId: bundle.id,
      planId: plan.id,
      ptPackageId: pt.id,
    }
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
    if (role === 'instructor') {
      await harness.db.insert(schema.instructors).values({ tenantId: at.id, staffUserId: row!.id, permissions: ['schedule_classes', 'take_pt_bookings', 'manage_rosters'] })
    }
    return { staffId: row!.id, headers }
  }

  async function member(at: Studio, name: string): Promise<Member> {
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

  /**
   * A paid Purchase of one of the studio's packages, settled by one payment per
   * entry in `payments` (the provider account each was taken on — the studio's
   * own unless a test says otherwise), and the package it granted — the rows the
   * checkout webhook leaves behind.
   */
  async function buy(
    at: Studio,
    who: Member,
    item: 'bundle' | 'plan' | 'pt',
    payments: (string | null)[] = [ownAccountId(at)],
  ): Promise<Paid> {
    const price = { bundle: 200, plan: 300, pt: 500 }[item]
    const [purchase] = await harness.db
      .insert(schema.purchases)
      .values({
        tenantId: at.id,
        clientId: who.clientId,
        kind: item === 'pt' ? 'pt_package' : 'class_package',
        totalSgd: price.toFixed(2),
        amountPaidSgd: price.toFixed(2),
        status: 'paid',
      })
      .returning({ id: schema.purchases.id })
    const { clientPackageId } = await purchaseSvc.grantPackage(at.id, {
      clientId: who.clientId,
      purchaseId: purchase!.id,
      amountSgd: price.toFixed(2),
      packageKind: item === 'pt' ? 'pt' : 'class',
      packageId: { bundle: at.bundleId, plan: at.planId, pt: at.ptPackageId }[item],
      ...(item === 'plan' ? { locationId: at.locationId } : {}),
    })
    const share = (price / payments.length).toFixed(2)
    const intents: string[] = []
    for (const account of payments) {
      const intent = `pi_refunds_${randomUUID().slice(0, 12)}`
      intents.push(intent)
      await harness.db.insert(schema.stripePayments).values({
        tenantId: at.id,
        paymentIntentId: intent,
        purchaseId: purchase!.id,
        amountSgd: share,
        kind: item === 'pt' ? 'pt_package' : 'class_package',
        clientId: who.clientId,
        clientPackageId,
        status: 'succeeded',
        providerAccountId: account,
      })
    }
    return { purchaseId: purchase!.id, clientPackageId, intents }
  }

  /** A paid workshop place: the booking IS the purchase, and holds no package. */
  async function buyWorkshop(at: Studio, who: Member, account: string | null = ownAccountId(at)) {
    const [workshop] = await harness.db
      .insert(schema.workshops)
      .values({ tenantId: at.id, name: WORKSHOP_NAME, locationId: at.locationId, createdByStaffId: adminAtOne.staffId })
      .returning({ id: schema.workshops.id })
    const [tier] = await harness.db
      .insert(schema.workshopTiers)
      .values({ tenantId: at.id, workshopId: workshop!.id, name: 'Full', regularPriceSgd: '120.00', ord: 1 })
      .returning({ id: schema.workshopTiers.id })
    const [purchase] = await harness.db
      .insert(schema.purchases)
      .values({ tenantId: at.id, clientId: who.clientId, kind: 'workshop', totalSgd: '120.00', amountPaidSgd: '120.00', status: 'paid' })
      .returning({ id: schema.purchases.id })
    const [booking] = await harness.db
      .insert(schema.bookings)
      .values({
        tenantId: at.id,
        clientId: who.clientId,
        kind: 'workshop',
        workshopId: workshop!.id,
        workshopTierId: tier!.id,
        creditsOrSessionsUsed: 0,
        listPriceSgd: '120.00',
        amountPaidSgd: '120.00',
        purchaseId: purchase!.id,
        qrToken: `refund-workshop-${randomUUID()}`,
        code: `RT-${randomUUID().slice(0, 6).toUpperCase()}`,
      })
      .returning({ id: schema.bookings.id })
    const intent = `pi_refunds_${randomUUID().slice(0, 12)}`
    await harness.db.insert(schema.stripePayments).values({
      tenantId: at.id,
      paymentIntentId: intent,
      purchaseId: purchase!.id,
      amountSgd: '120.00',
      kind: 'workshop',
      clientId: who.clientId,
      bookingId: booking!.id,
      status: 'succeeded',
      providerAccountId: account,
    })
    return { purchaseId: purchase!.id, bookingId: booking!.id, intent }
  }

  async function addClass(at: Studio, startsIn: number): Promise<string> {
    const startsAt = new Date(Date.now() + startsIn)
    const [row] = await harness.db
      .insert(schema.classes)
      .values({
        tenantId: at.id,
        classTypeId: at.classTypeId,
        mainInstructorId: teacherAtOne.staffId,
        locationId: at.locationId,
        roomId: at.roomId,
        startsAt,
        endsAt: new Date(startsAt.getTime() + HOUR),
        capacityOnline: 10,
        creditCost: 1,
        createdByStaffId: teacherAtOne.staffId,
      })
      .returning({ id: schema.classes.id })
    return row!.id
  }

  async function reply(res: Response): Promise<Reply> {
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : null }
  }

  const post = async (path: string, headers: Record<string, string>, body: unknown) =>
    reply(
      await harness.app.request(path, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }),
    )

  const book = (who: Member, classId: string) =>
    post('/api/v1/me/bookings/class', who.headers, { class_id: classId })

  /** Attempts `retryingTransaction` ran again since the logs were cleared, each after Postgres aborted one. */
  const retriedAttempts = () => harness.logs.lines().filter(l => l.msg === 'transaction aborted by Postgres; retrying')

  /** The Refund button on the member's package. */
  const refundPackage = (by: { headers: Record<string, string> }, who: Member, paid: Paid, extra: object = {}) =>
    post(`/api/v1/portal/admin/clients/${who.clientId}/packages/${paid.clientPackageId}/refund`, by.headers, {
      reason: 'Member moved away',
      ...extra,
    })

  const refundWorkshop = (by: { headers: Record<string, string> }, who: Member, bookingId: string) =>
    post(`/api/v1/portal/admin/clients/${who.clientId}/workshop-bookings/${bookingId}/refund`, by.headers, {
      reason: 'Member cannot attend',
    })

  /**
   * The provider's `charge.refunded` delivery, as its dashboard or our own
   * refund call triggers it. `refunded` below `captured` is a part-refund.
   * Delivered to studio one's own endpoint unless a test names another.
   */
  async function deliverRefund(
    intent: string,
    opts: { captured?: number; refunded?: number; endpoint?: string } = {},
  ): Promise<Reply> {
    const { captured = 20000, endpoint = stripeWebhookPath(one.slug) } = opts
    const refunded = opts.refunded ?? captured
    const event = {
      id: `evt_${randomUUID()}`,
      type: 'charge.refunded',
      data: {
        object: {
          id: `ch_${randomUUID().slice(0, 12)}`,
          payment_intent: intent,
          amount: captured,
          amount_captured: captured,
          amount_refunded: refunded,
          metadata: {},
        },
      },
    }
    return reply(
      await harness.app.request(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'stripe-signature': 't=1,v1=fake' },
        body: JSON.stringify(event),
      }),
    )
  }

  /**
   * Each refund the fake was asked for since `from`, delivered back as the
   * provider would — after checking it was asked on `account` (studio one's
   * own, where every refund here is made unless a test says otherwise).
   */
  async function settle(from: number, account: string | null = ownAccountId(one)): Promise<void> {
    const calls = fake.callsTo('refunds.create').slice(from)
    assert.ok(calls.length > 0, 'the button called the provider')
    for (const call of calls) {
      assert.equal(call.account, account, 'refunded on the account the money came in on')
      const intent = (call.args[0] as { payment_intent: string }).payment_intent
      const res = await deliverRefund(intent)
      assert.equal(res.status, 200, JSON.stringify(res.body))
    }
  }

  const refundCalls = () => fake.callsTo('refunds.create')

  /** Put a studio back on the account every test here gives it. */
  const backOnOwnAccount = (at: Studio) => fake.ownAccount(at)

  async function purchaseRow(id: string) {
    const [row] = await harness.db.select().from(schema.purchases).where(eq(schema.purchases.id, id))
    assert.ok(row)
    return row
  }

  const paymentsOf = (purchaseId: string) =>
    harness.db
      .select({ intent: schema.stripePayments.paymentIntentId, status: schema.stripePayments.status })
      .from(schema.stripePayments)
      .where(eq(schema.stripePayments.purchaseId, purchaseId))

  async function packageRow(id: string) {
    const [row] = await harness.db.select().from(schema.clientPackages).where(eq(schema.clientPackages.id, id))
    assert.ok(row)
    return row
  }

  async function bookingRow(id: string) {
    const [row] = await harness.db.select().from(schema.bookings).where(eq(schema.bookings.id, id))
    assert.ok(row)
    return row
  }

  const ledgerOf = (clientPackageId: string) =>
    harness.db
      .select({ delta: schema.manualAdjustments.delta })
      .from(schema.manualAdjustments)
      .where(eq(schema.manualAdjustments.clientPackageId, clientPackageId))

  const cancellationsOf = (bookingId: string) =>
    harness.db.select().from(schema.cancellations).where(eq(schema.cancellations.bookingId, bookingId))

  /** Everything a refund can move, for "nothing moved" assertions. */
  async function state(paid: Paid) {
    return {
      purchase: await purchaseRow(paid.purchaseId),
      payments: await paymentsOf(paid.purchaseId),
      package: await packageRow(paid.clientPackageId),
      ledger: await ledgerOf(paid.clientPackageId),
    }
  }

  /** The Purchase is closed as refunded, its Balance zeroed, every payment back. */
  async function assertRefunded(purchaseId: string) {
    const purchase = await purchaseRow(purchaseId)
    assert.equal(purchase.status, 'refunded')
    assert.equal(purchase.amountPaidSgd, '0.00')
    for (const p of await paymentsOf(purchaseId)) assert.equal(p.status, 'refunded', p.intent)
  }

  before(async () => {
    harness = await startTestApp()
    schema = await import('../db/schema')
    classTypesSvc = inTenantContext(await import('../services/catalog/class-types'))
    classPackagesSvc = inTenantContext(await import('../services/packages/class-packages'))
    ptPackagesSvc = inTenantContext(await import('../services/packages/pt-packages'))
    purchaseSvc = inTenantContext(await import('../services/packages/purchase'))

    const { installStripeFake } = await import('./stripe-fake')
    fake = installStripeFake()
    fake.reply('refunds.create', { id: 're_fake', status: 'succeeded' })
    // The signature is the provider's to check; the fake hands the body back as
    // the event, which is what a valid signature would have produced.
    fake.reply('webhooks.constructEvent', (body: unknown) => JSON.parse(String(body)))

    one = await studio(harness.tenants.one)
    two = await studio(harness.tenants.two)
    // Each studio sells on an account of its own — the only way a studio sells
    // at all — and a refund goes back on it.
    backOnOwnAccount(one)
    backOnOwnAccount(two)
    adminAtOne = await staff(one, 'owner', 'admin')
    teacherAtOne = await staff(one, 'teacher', 'instructor')
    adminAtTwo = await staff(two, 'owner', 'admin')
  })

  after(async () => {
    if (!harness) return
    fake?.restore()
    const ours = `%@${DOMAIN}`
    const clients = sql`SELECT id FROM clients WHERE email LIKE ${ours}`
    const staffIds = sql`SELECT id FROM staff_users WHERE email LIKE ${ours}`
    await harness.db.execute(sql`DELETE FROM audit_log WHERE actor_staff_id IN (${staffIds})`)
    await harness.db.execute(sql`DELETE FROM check_ins WHERE booking_id IN (SELECT id FROM bookings WHERE client_id IN (${clients}))`)
    await harness.db.execute(sql`DELETE FROM cancellations WHERE client_id IN (${clients})`)
    await harness.db.execute(sql`DELETE FROM manual_adjustments WHERE client_id IN (${clients})`)
    await harness.db.execute(sql`DELETE FROM promo_code_redemptions WHERE client_id IN (${clients})`)
    await harness.db.execute(sql`DELETE FROM promo_codes WHERE created_by_staff_id IN (${staffIds})`)
    await harness.db.execute(sql`DELETE FROM stripe_payments WHERE client_id IN (${clients})`)
    await harness.db.execute(sql`DELETE FROM bookings WHERE client_id IN (${clients})`)
    const sessions = sql`SELECT id FROM pt_sessions WHERE pt_request_id IN (SELECT id FROM pt_requests WHERE client_id IN (${clients}))`
    await harness.db.execute(sql`DELETE FROM pt_session_clients WHERE pt_session_id IN (${sessions})`)
    await harness.db.execute(sql`UPDATE pt_requests SET scheduled_pt_session_id = NULL WHERE client_id IN (${clients})`)
    await harness.db.execute(sql`DELETE FROM pt_sessions WHERE id IN (${sessions})`)
    await harness.db.execute(sql`DELETE FROM pt_request_slots WHERE pt_request_id IN (SELECT id FROM pt_requests WHERE client_id IN (${clients}))`)
    await harness.db.execute(sql`DELETE FROM pt_requests WHERE client_id IN (${clients})`)
    await harness.db.execute(sql`DELETE FROM client_packages WHERE client_id IN (${clients})`)
    await harness.db.execute(sql`DELETE FROM receipts WHERE client_id IN (${clients})`)
    await harness.db.execute(sql`DELETE FROM purchases WHERE client_id IN (${clients})`)
    await harness.db.execute(sql`DELETE FROM clients WHERE email LIKE ${ours}`)
    await harness.db.execute(sql`DELETE FROM class_packages WHERE name IN (${BUNDLE_NAME}, ${PLAN_NAME})`)
    await harness.db.execute(sql`DELETE FROM pt_packages WHERE name = ${PT_PACKAGE_NAME}`)
    await harness.db.execute(sql`DELETE FROM classes WHERE created_by_staff_id IN (${staffIds})`)
    await harness.db.execute(sql`DELETE FROM class_series WHERE created_by_staff_id IN (${staffIds})`)
    await harness.db.execute(sql`DELETE FROM workshop_tiers WHERE workshop_id IN (SELECT id FROM workshops WHERE name = ${WORKSHOP_NAME})`)
    await harness.db.execute(sql`DELETE FROM workshops WHERE name = ${WORKSHOP_NAME}`)
    await harness.db.execute(sql`DELETE FROM class_types WHERE name = ${CLASS_TYPE_NAME}`)
    await harness.db.execute(sql`DELETE FROM instructors WHERE staff_user_id IN (${staffIds})`)
    await harness.db.execute(sql`DELETE FROM staff_users WHERE email LIKE ${ours}`)
    await harness.db.execute(sql`DELETE FROM email_log WHERE recipient_email LIKE ${ours}`)
    await harness.db.execute(sql`DELETE FROM client_auth_users WHERE email LIKE ${ours}`)
    await harness.db.execute(sql`DELETE FROM staff_auth_users WHERE email LIKE ${ours}`)
    await harness.close()
  })

  test("RFD-01 a package refund returns the whole amount on the studio's own account: no amount is ever sent", async () => {
    const ana = await member(one, 'Ana Whole')
    const paid = await buy(one, ana, 'bundle')
    const from = refundCalls().length

    // An amount in the request is not a partial refund; it is ignored.
    const res = await refundPackage(adminAtOne, ana, paid, { amount_sgd: '50.00' })

    assert.equal(res.status, 200, JSON.stringify(res.body))
    const calls = refundCalls().slice(from)
    assert.equal(calls.length, 1)
    assert.equal(calls[0]!.account, ownAccountId(one), "the studio sells on its own account")
    assert.deepEqual(calls[0]!.args[0], { payment_intent: paid.intents[0] }, 'the whole intent, no amount')
    assert.deepEqual(calls[0]!.args[1], { idempotencyKey: `refund:${paid.intents[0]}` })

    // Pressing the button moved money and nothing else; the provider's delivery unwinds.
    assert.equal((await purchaseRow(paid.purchaseId)).status, 'paid')
    await settle(from)

    await assertRefunded(paid.purchaseId)
    const pkg = await packageRow(paid.clientPackageId)
    assert.equal(pkg.active, false, 'the package is voided')
    assert.equal(pkg.creditsOrSessionsRemaining, 10, 'its balance is not paid out as credit')
    assert.deepEqual(await ledgerOf(paid.clientPackageId), [])
  })

  test('RFD-01 a workshop refund returns the whole amount and ends the place', async () => {
    const ben = await member(one, 'Ben Workshop')
    const bought = await buyWorkshop(one, ben)
    const from = refundCalls().length

    const res = await refundWorkshop(adminAtOne, ben, bought.bookingId)

    assert.equal(res.status, 200, JSON.stringify(res.body))
    const calls = refundCalls().slice(from)
    assert.equal(calls.length, 1)
    assert.equal(calls[0]!.account, ownAccountId(one))
    assert.deepEqual(calls[0]!.args[0], { payment_intent: bought.intent })
    await settle(from)

    await assertRefunded(bought.purchaseId)
    const booking = await bookingRow(bought.bookingId)
    assert.equal(booking.state, 'cancelled')
    assert.equal(booking.refundOutcome, 'stripe_refunded')
  })

  test("RFD-01 a part-refund from the provider's dashboard unwinds nothing", async () => {
    const cy = await member(one, 'Cy Partial')
    const paid = await buy(one, cy, 'bundle')
    const untouched = await state(paid)

    const res = await deliverRefund(paid.intents[0]!, { captured: 20000, refunded: 5000 })

    assert.equal(res.status, 200, JSON.stringify(res.body))
    assert.deepEqual(await state(paid), untouched)
    assert.equal(untouched.package.active, true)
    assert.equal(untouched.purchase.status, 'paid')
  })

  test("RFD-01 a Purchase paid in two payments is returned on each, and voided only once both are back", async () => {
    // Two cards on one Purchase (a Part Payment and its balance, say). A payment
    // on the platform account refuses the whole Refund instead — see
    // own-account-only.test.ts, PAY-27.
    const own = ownAccountId(one)
    try {
      const di = await member(one, 'Di Split')
      const paid = await buy(one, di, 'bundle', [own, own])
      const from = refundCalls().length

      const res = await refundPackage(adminAtOne, di, paid)

      assert.equal(res.status, 200, JSON.stringify(res.body))
      const calls = refundCalls().slice(from)
      assert.deepEqual(
        calls.map(c => [c.account, (c.args[0] as { payment_intent: string }).payment_intent]),
        [
          [own, paid.intents[0]],
          [own, paid.intents[1]],
        ],
        'each payment goes back on the account it came in on',
      )

      // The first delivery alone is a half-done Refund: the plan stands.
      assert.equal((await deliverRefund(paid.intents[0]!)).status, 200)
      assert.equal((await packageRow(paid.clientPackageId)).active, true)
      assert.equal((await purchaseRow(paid.purchaseId)).status, 'paid')

      assert.equal((await deliverRefund(paid.intents[1]!)).status, 200)
      await assertRefunded(paid.purchaseId)
      assert.equal((await packageRow(paid.clientPackageId)).active, false)
    } finally {
      backOnOwnAccount(one)
    }
  })

  test('RFD-01, RFD-17 a Purchase cannot be refunded twice: the second press is refused and calls nobody, and a redelivered refund changes nothing', async () => {
    const ed = await member(one, 'Ed Twice')
    const paid = await buy(one, ed, 'bundle')
    const from = refundCalls().length
    assert.equal((await refundPackage(adminAtOne, ed, paid)).status, 200)
    await settle(from)
    const settled = await state(paid)

    const again = await refundPackage(adminAtOne, ed, paid)
    assert.equal(again.status, 409, JSON.stringify(again.body))
    assert.equal(again.body.error, 'already_refunded')
    assert.equal(refundCalls().length, from + 1, 'the provider was asked once')

    // The provider redelivering its event changes nothing either.
    assert.equal((await deliverRefund(paid.intents[0]!)).status, 200)
    assert.deepEqual(await state(paid), settled)
  })

  test('RFD-02 a refund cancels every future booking it paid for and leaves attended classes as history', async () => {
    const fi = await member(one, 'Fi History')
    const paid = await buy(one, fi, 'bundle')
    const pastClass = await addClass(one, 3 * DAY)
    const futureClass = await addClass(one, 4 * DAY)
    const past = await book(fi, pastClass)
    const future = await book(fi, futureClass)
    assert.equal(past.status, 201, JSON.stringify(past.body))
    assert.equal(future.status, 201, JSON.stringify(future.body))
    // The first class has since happened, and she came.
    await harness.db
      .update(schema.classes)
      .set({ startsAt: new Date(Date.now() - 2 * HOUR), endsAt: new Date(Date.now() - HOUR) })
      .where(eq(schema.classes.id, pastClass))
    const ticked = await post('/api/v1/portal/admin/check-in/manual', adminAtOne.headers, {
      booking_id: past.body.booking_id,
      attended: true,
    })
    assert.equal(ticked.status, 200, JSON.stringify(ticked.body))
    assert.equal((await packageRow(paid.clientPackageId)).creditsOrSessionsRemaining, 8)

    const from = refundCalls().length
    assert.equal((await refundPackage(adminAtOne, fi, paid)).status, 200)
    await settle(from)

    await assertRefunded(paid.purchaseId)
    const cancelled = await bookingRow(future.body.booking_id)
    assert.equal(cancelled.state, 'cancelled')
    assert.equal(cancelled.refundOutcome, 'n_a', 'no credit goes back to a voided package')
    const [record] = await cancellationsOf(future.body.booking_id)
    // The Void cancelled it, not a person.
    assert.equal(record?.source, 'system')
    assert.equal(record?.cancelledByStaffId, null)
    assert.equal(record?.refundFired, false)

    const kept = await bookingRow(past.body.booking_id)
    assert.equal(kept.state, 'confirmed')
    assert.equal(kept.checkInState, 'attended')
    assert.equal((await cancellationsOf(past.body.booking_id)).length, 0)

    const pkg = await packageRow(paid.clientPackageId)
    assert.equal(pkg.active, false)
    assert.equal(pkg.creditsOrSessionsRemaining, 8, 'the cancelled booking returns no credit')
    assert.deepEqual(await ledgerOf(paid.clientPackageId), [])
  })

  test('RFD-101 a class still to come is cancelled by the refund though staff marked it a No-show or Attended early, and is counted before it; one whose doors are open keeps who came', async () => {
    const gil = await member(one, 'Gil Early')
    const paid = await buy(one, gil, 'bundle')
    const mark = async (startsIn: number, to: 'no_show' | 'attended') => {
      const id = (await book(gil, await addClass(one, startsIn))).body.booking_id as string
      const res = await post(`/api/v1/portal/admin/bookings/${id}/status`, adminAtOne.headers, { from: 'booked', to })
      assert.equal(res.status, 200, JSON.stringify(res.body))
      return id
    }
    const missed = await mark(60 * DAY, 'no_show')
    const came = await mark(61 * DAY, 'attended')
    const atTheDoor = await mark(62 * DAY, 'attended')
    await harness.db
      .update(schema.classes)
      .set({ startsAt: new Date(Date.now() + 10 * 60_000), endsAt: new Date(Date.now() + HOUR) })
      .where(eq(schema.classes.id, (await bookingRow(atTheDoor)).classId!))

    const { refundStatesFor } = inTenantContext(await import('../services/billing/refunds'))
    const state = (await refundStatesFor(one.id, gil.clientId))[paid.clientPackageId]!
    assert.deepEqual([state.upcomingBookingCount, state.attendedCount], [2, 1], 'an early mark is no class taken yet')

    const from = refundCalls().length
    assert.equal((await refundPackage(adminAtOne, gil, paid)).status, 200)
    await settle(from)
    for (const id of [missed, came]) {
      const row = await bookingRow(id)
      assert.deepEqual([row.state, row.checkInState, row.refundOutcome], ['cancelled', 'n_a', 'n_a'])
      assert.equal((await cancellationsOf(id))[0]?.source, 'system')
    }
    assert.equal((await bookingRow(atTheDoor)).state, 'confirmed')
  })

  test('RFD-24 a member cancelling a booking while the Refund that voids its package unwinds: both go through, one after the other', async () => {
    const eli = await member(one, 'Eli Racing')
    const paid = await buy(one, eli, 'bundle')
    const booked = await book(eli, await addClass(one, 3 * DAY))
    assert.equal(booked.status, 201, JSON.stringify(booked.body))
    const bookingId = booked.body.booking_id as string
    harness.logs.clear()

    const [cancelled, unwound] = await inFlightTogether(harness.db, sql`SELECT id FROM clients WHERE id = ${eli.clientId}`, [
      async () => reply(await harness.app.request(`/api/v1/me/bookings/${bookingId}`, { method: 'DELETE', headers: eli.headers })),
      () => deliverRefund(paid.intents[0]!),
    ])

    assert.equal(cancelled!.status, 200, JSON.stringify(cancelled!.body))
    assert.equal(unwound!.status, 200, JSON.stringify(unwound!.body))
    const errors = harness.logs.lines().filter(l => l.level === 'error')
    assert.deepEqual(errors, [], 'Postgres aborted neither the cancel nor any step of the unwind')
    assert.deepEqual(retriedAttempts(), [], 'they took turns, so neither had to run again')
    assert.equal(cancelled!.body.refund_outcome, 'credit_returned', 'the member cancelled first, on a package still live')
    assert.equal((await bookingRow(bookingId)).state, 'cancelled')
    assert.equal((await cancellationsOf(bookingId)).length, 1, 'cancelled once')
    await assertRefunded(paid.purchaseId)
    const pkg = await packageRow(paid.clientPackageId)
    assert.equal(pkg.active, false)
    assert.equal(pkg.creditsOrSessionsRemaining, 10, 'the credit came back once, before the Void')
  })

  test('RFD-41 a package whose Refund is asked for but has not landed pays for nothing new; once it lands, a booking still standing and a credit returned in between are undone with it, and nothing pays from it again', async () => {
    const kit = await member(one, 'Kit Pending')
    const paid = await buy(one, kit, 'bundle')
    const first = await book(kit, await addClass(one, 3 * DAY + 3 * HOUR))
    assert.equal(first.status, 201, JSON.stringify(first.body))
    const standing = await book(kit, await addClass(one, 4 * DAY + 3 * HOUR))
    assert.equal(standing.status, 201, JSON.stringify(standing.body))
    assert.equal((await packageRow(paid.clientPackageId)).creditsOrSessionsRemaining, 8)

    const from = refundCalls().length
    assert.equal((await refundPackage(adminAtOne, kit, paid)).status, 200)
    // Asked for, not landed: the provider has the request and nothing here has moved.
    const asked = await packageRow(paid.clientPackageId)
    assert.equal(asked.active, true)
    assert.equal(asked.creditsOrSessionsRemaining, 8)
    assert.equal((await purchaseRow(paid.purchaseId)).status, 'paid')

    // In that window the package pays for nothing new, and a cancel still returns its credit.
    const during = await book(kit, await addClass(one, 4 * DAY + 5 * HOUR))
    assert.equal(during.status, 409, JSON.stringify(during.body))
    assert.equal(during.body.error, 'package_refund_in_progress')
    assert.equal((await packageRow(paid.clientPackageId)).creditsOrSessionsRemaining, 8)
    assert.equal((await bookingRow(standing.body.booking_id)).state, 'confirmed')
    const cancelled = await reply(
      await harness.app.request(`/api/v1/me/bookings/${first.body.booking_id}`, { method: 'DELETE', headers: kit.headers }),
    )
    assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body))
    assert.equal(cancelled.body.refund_outcome, 'credit_returned')
    assert.equal((await packageRow(paid.clientPackageId)).creditsOrSessionsRemaining, 9)

    // The Refund lands. The whole package is Voided, the credit that came back
    // while it was pending with it, and the booking still standing is cancelled
    // returning nothing: the member has their money and no class on it.
    await settle(from)
    await assertRefunded(paid.purchaseId)
    assert.equal((await packageRow(paid.clientPackageId)).active, false)
    const dropped = await bookingRow(standing.body.booking_id)
    assert.equal(dropped.state, 'cancelled')
    assert.equal(dropped.refundOutcome, 'n_a')
    assert.equal((await cancellationsOf(standing.body.booking_id))[0]?.source, 'system')

    const later = await book(kit, await addClass(one, 5 * DAY + 3 * HOUR))
    assert.notEqual(later.status, 201, 'a Voided package pays for nothing, whatever balance it was left holding')
    assert.equal((await packageRow(paid.clientPackageId)).creditsOrSessionsRemaining, 9)
  })

  test('RFD-42 a Refund that lands, and is delivered again, is one negative row in Finance and one refunded payment on the member’s page', async () => {
    const name = `Ned Once ${run}`
    const ned = await member(one, name)
    const paid = await buy(one, ned, 'bundle')
    const [payment] = await harness.db
      .select({ id: schema.stripePayments.id })
      .from(schema.stripePayments)
      .where(eq(schema.stripePayments.paymentIntentId, paid.intents[0]!))
    const from = refundCalls().length
    assert.equal((await refundPackage(adminAtOne, ned, paid)).status, 200)
    await settle(from)
    // The provider delivers the same news twice more: as a retry, and under a fresh event id.
    assert.equal((await deliverRefund(paid.intents[0]!)).status, 200)
    assert.equal((await deliverRefund(paid.intents[0]!)).status, 200)
    await assertRefunded(paid.purchaseId)

    const window = new URLSearchParams({
      from: new Date(Date.now() - DAY).toISOString(),
      to: new Date(Date.now() + DAY).toISOString(),
      q: name,
    })
    const finance = await reply(await harness.app.request(`/api/v1/portal/admin/finance?${window}`, { headers: adminAtOne.headers }))
    assert.equal(finance.status, 200, JSON.stringify(finance.body))
    const rows = (finance.body.rows as { kind: string; id: string; paid_sgd: number; refunded?: boolean }[]).filter(
      r => r.id === payment!.id || r.id === paid.clientPackageId,
    )
    const refunds = rows.filter(r => r.kind === 'refund')
    assert.equal(refunds.length, 1, `one Refund row: ${JSON.stringify(rows)}`)
    assert.equal(refunds[0]!.paid_sgd, -200)
    const sale = rows.filter(r => r.kind === 'purchase')
    assert.equal(sale.length, 1, 'the sale is still listed, once')
    assert.equal(sale[0]!.refunded, true)

    const page = await reply(await harness.app.request(`/api/v1/portal/admin/clients/${ned.clientId}`, { headers: adminAtOne.headers }))
    assert.equal(page.status, 200, JSON.stringify(page.body))
    const payments = page.body.payments as { id: string; status: string; amount_sgd: string; refund_processing: boolean }[]
    assert.deepEqual(
      payments.map(p => [p.id, p.status, p.amount_sgd, p.refund_processing]),
      [[payment!.id, 'refunded', '200.00', false]],
    )
  })

  test('FIN-79 a Purchase paid by two cards and refunded is one sale and one negative row per card in Finance, returning exactly what was paid, once', async () => {
    const name = `Olu Twocards ${run}`
    const olu = await member(one, name)
    const own = ownAccountId(one)
    const paid = await buy(one, olu, 'bundle', [own, own])
    const cards = [
      { intent: paid.intents[0]!, amountSgd: '120.35' },
      { intent: paid.intents[1]!, amountSgd: '79.65' },
    ]
    for (const { intent, amountSgd } of cards) {
      await harness.db.update(schema.stripePayments).set({ amountSgd }).where(eq(schema.stripePayments.paymentIntentId, intent))
    }

    const financeRows = async () => {
      const window = new URLSearchParams({
        from: new Date(Date.now() - DAY).toISOString(),
        to: new Date(Date.now() + DAY).toISOString(),
        q: name,
      })
      const res = await reply(await harness.app.request(`/api/v1/portal/admin/finance?${window}`, { headers: adminAtOne.headers }))
      assert.equal(res.status, 200, JSON.stringify(res.body))
      return res.body.rows as { kind: string; paid_sgd: number; refunded?: boolean }[]
    }
    assert.deepEqual((await financeRows()).map(r => [r.kind, r.paid_sgd]), [['purchase', 200]], 'two cards are one sale')

    assert.equal((await refundPackage(adminAtOne, olu, paid)).status, 200)
    // Each card's return lands, and the provider then says both again.
    for (const { intent, amountSgd } of [...cards, ...cards]) {
      assert.equal((await deliverRefund(intent, { captured: Math.round(Number(amountSgd) * 100) })).status, 200)
    }
    await assertRefunded(paid.purchaseId)

    const rows = await financeRows()
    const sales = rows.filter(r => r.kind === 'purchase')
    assert.deepEqual(sales.map(r => [r.paid_sgd, r.refunded]), [[200, true]])
    const refunds = rows.filter(r => r.kind === 'refund').map(r => r.paid_sgd)
    assert.deepEqual([...refunds].sort((a, b) => a - b), [-120.35, -79.65], JSON.stringify(rows))
    assert.equal(refunds.reduce((cents, sgd) => cents + Math.round(sgd * 100), 0), -20000, 'exactly what was paid')
  })

  test('RFD-41 a Refund the provider accepted and never confirmed leaves the member exactly what they had', async () => {
    const lou = await member(one, 'Lou Unconfirmed')
    const paid = await buy(one, lou, 'bundle')
    const booked = await book(lou, await addClass(one, 3 * DAY + 4 * HOUR))
    assert.equal(booked.status, 201, JSON.stringify(booked.body))
    const packageBefore = await packageRow(paid.clientPackageId)
    const bookingBefore = await bookingRow(booked.body.booking_id)

    assert.equal((await refundPackage(adminAtOne, lou, paid)).status, 200)
    // No `charge.refunded` ever comes: the provider failed the Refund after accepting it.

    assert.deepEqual(await packageRow(paid.clientPackageId), packageBefore)
    assert.deepEqual(await bookingRow(booked.body.booking_id), bookingBefore)
    const purchase = await purchaseRow(paid.purchaseId)
    assert.equal(purchase.status, 'paid')
    assert.equal(purchase.amountPaidSgd, '200.00')
    assert.deepEqual((await paymentsOf(paid.purchaseId)).map(p => p.status), ['succeeded'])
  })

  test('SCH-42 an Admin ending a Class Series while the Refund of a package booked on two of its classes unwinds: both go through, one after the other', async () => {
    const una = await member(one, 'Una Series')
    const paid = await buy(one, una, 'bundle')
    const today = new Date().toISOString().slice(0, 10)
    const [series] = await harness.db
      .insert(schema.classSeries)
      .values({
        tenantId: one.id,
        classTypeId: one.classTypeId,
        mainInstructorId: teacherAtOne.staffId,
        locationId: one.locationId,
        roomId: one.roomId,
        weekday: 1,
        startTime: '07:00',
        endTime: '08:00',
        capacityOnline: 10,
        creditCost: 1,
        firstDate: today,
        lastDate: today,
        createdByStaffId: teacherAtOne.staffId,
      })
      .returning({ id: schema.classSeries.id })
    // The earlier class has the larger id, so taking the classes by date and
    // taking them by id are two different orders.
    const [lowerId, higherId] = [randomUUID(), randomUUID()].sort()
    const seriesClass = async (id: string, startsIn: number) => {
      const startsAt = new Date(Date.now() + startsIn)
      await harness.db.insert(schema.classes).values({
        id,
        tenantId: one.id,
        seriesId: series!.id,
        classTypeId: one.classTypeId,
        mainInstructorId: teacherAtOne.staffId,
        locationId: one.locationId,
        roomId: one.roomId,
        startsAt,
        endsAt: new Date(startsAt.getTime() + HOUR),
        capacityOnline: 10,
        creditCost: 1,
        createdByStaffId: teacherAtOne.staffId,
      })
      return id
    }
    const earlier = await seriesClass(higherId!, 3 * DAY)
    const later = await seriesClass(lowerId!, 4 * DAY)
    const bookingIds: string[] = []
    for (const classId of [earlier, later]) {
      const booked = await book(una, classId)
      assert.equal(booked.status, 201, JSON.stringify(booked.body))
      bookingIds.push(booked.body.booking_id as string)
    }
    harness.logs.clear()

    const [ended, unwound] = await inFlightTogether(harness.db, sql`SELECT id FROM classes WHERE id = ${earlier}`, [
      () => post(`/api/v1/portal/admin/schedule/series/${series!.id}/end`, adminAtOne.headers, { from_date: today }),
      () => deliverRefund(paid.intents[0]!),
    ])

    assert.equal(ended!.status, 200, JSON.stringify(ended!.body))
    assert.equal(unwound!.status, 200, JSON.stringify(unwound!.body))
    const errors = harness.logs.lines().filter(l => l.level === 'error')
    assert.deepEqual(errors, [], 'Postgres aborted neither the series end nor any step of the unwind')
    await assertRefunded(paid.purchaseId)
    assert.equal((await packageRow(paid.clientPackageId)).active, false)
    for (const id of bookingIds) assert.equal((await bookingRow(id)).state, 'cancelled')
  })

  test('RFD-35 a Refund of a private-session package while the member cancels the session that started it: Postgres aborts the unwind while it holds the Purchase, and it runs again, so both go through', async () => {
    const pia = await member(one, 'Pia Private Race')
    const paid = await buy(one, pia, 'pt')
    const proposed = new Date(Date.now() + 5 * DAY).toISOString().slice(0, 10)
    const requested = await post('/api/v1/me/pt-sessions/request', pia.headers, {
      classTypeId: one.classTypeId,
      locationId: one.locationId,
      sessionType: '1on1',
      clientPackageId: paid.clientPackageId,
      slots: [{ proposedDate: proposed, startTime: '09:00', endTime: '10:00' }],
    })
    assert.equal(requested.status, 201, JSON.stringify(requested.body))
    const requestId = requested.body.pt_request_id as string
    const startsAt = new Date(Date.now() + 6 * DAY)
    const scheduled = await post(`/api/v1/portal/admin/pt-sessions/${requestId}/schedule`, adminAtOne.headers, {
      instructor_id: teacherAtOne.staffId,
      location_id: one.locationId,
      room_id: one.roomId,
      starts_at: startsAt.toISOString(),
      ends_at: new Date(startsAt.getTime() + HOUR).toISOString(),
    })
    assert.equal(scheduled.status, 201, JSON.stringify(scheduled.body))
    assert.equal((await packageRow(paid.clientPackageId)).activatedByPtSessionId, scheduled.body.pt_request.session.id, 'the session started the package')
    harness.logs.clear()

    // The member's cancel holds the request and waits on their own row; the
    // unwind takes the Purchase and waits on the request. Let go, the member's
    // cancel reaches the package, which waits on the Purchase.
    const [cancelled, unwound] = await inFlightTogether(harness.db, sql`SELECT id FROM clients WHERE id = ${pia.clientId}`, [
      () => post(`/api/v1/me/pt-sessions/${requestId}/cancel`, pia.headers, {}),
      () => deliverRefund(paid.intents[0]!),
    ])

    assert.equal(cancelled!.status, 200, JSON.stringify(cancelled!.body))
    assert.equal(unwound!.status, 200, JSON.stringify(unwound!.body))
    const errors = harness.logs.lines().filter(l => l.level === 'error')
    assert.deepEqual(errors, [], 'the unwind ran again rather than failing its delivery')
    assert.equal(retriedAttempts().length, 1, 'Postgres aborted the unwind once')
    await assertRefunded(paid.purchaseId)
    assert.equal((await packageRow(paid.clientPackageId)).active, false)
    const [request] = await harness.db.select().from(schema.ptRequests).where(eq(schema.ptRequests.id, requestId))
    assert.equal(request?.status, 'cancelled_after_scheduled')
  })

  test("RFD-38 a member cancelling the session that started a private-session package while its Refund unwinds, when Postgres aborts the member's cancel to break the deadlock: the cancel runs again and both go through", async () => {
    const quin = await member(one, 'Quin Private Victim')
    const paid = await buy(one, quin, 'pt')
    const proposed = new Date(Date.now() + 5 * DAY).toISOString().slice(0, 10)
    const requested = await post('/api/v1/me/pt-sessions/request', quin.headers, {
      classTypeId: one.classTypeId,
      locationId: one.locationId,
      sessionType: '1on1',
      clientPackageId: paid.clientPackageId,
      slots: [{ proposedDate: proposed, startTime: '11:00', endTime: '12:00' }],
    })
    assert.equal(requested.status, 201, JSON.stringify(requested.body))
    const requestId = requested.body.pt_request_id as string
    const startsAt = new Date(Date.now() + 7 * DAY)
    const scheduled = await post(`/api/v1/portal/admin/pt-sessions/${requestId}/schedule`, adminAtOne.headers, {
      instructor_id: teacherAtOne.staffId,
      location_id: one.locationId,
      room_id: one.roomId,
      starts_at: startsAt.toISOString(),
      ends_at: new Date(startsAt.getTime() + HOUR).toISOString(),
    })
    assert.equal(scheduled.status, 201, JSON.stringify(scheduled.body))
    assert.equal((await packageRow(paid.clientPackageId)).activatedByPtSessionId, scheduled.body.pt_request.session.id, 'the session started the package')
    const before = (await packageRow(paid.clientPackageId)).creditsOrSessionsRemaining
    harness.logs.clear()

    // As RFD-35, but the row is held past the server's deadlock_timeout once both
    // have queued: the unwind's one deadlock check passes with nothing cyclic to
    // find, so the member's cancel, whose wait on the Purchase closes the cycle
    // after the row is let go, is the one Postgres finds and aborts.
    const [cancelled, unwound] = await inFlightTogether(
      harness.db,
      sql`SELECT id FROM clients WHERE id = ${quin.clientId}`,
      [
        () => post(`/api/v1/me/pt-sessions/${requestId}/cancel`, quin.headers, {}),
        () => deliverRefund(paid.intents[0]!),
      ],
      { holdPastDeadlockTimeout: true },
    )

    assert.equal(cancelled!.status, 200, JSON.stringify(cancelled!.body))
    assert.equal(unwound!.status, 200, JSON.stringify(unwound!.body))
    assert.equal(retriedAttempts().length, 1, 'one attempt ran again')
    assert.equal(retriedAttempts()[0]!.operation, 'PT request cancel', "the member's cancel is what ran again")
    assert.deepEqual(harness.logs.lines().filter(l => l.level === 'error'), [], 'nothing was reported')
    const [request] = await harness.db.select().from(schema.ptRequests).where(eq(schema.ptRequests.id, requestId))
    assert.equal(request?.status, 'cancelled_after_scheduled')
    await assertRefunded(paid.purchaseId)
    const voided = await packageRow(paid.clientPackageId)
    assert.equal(voided.active, false)
    assert.equal(voided.creditsOrSessionsRemaining, before, 'no session was returned to the voided package')
  })

  test('RFD-39 a step that waits for the package a Refund is voiding finds it Voided: a member cancelling a pending request (the package used up by it or not) and an Admin returning a booking the Refund left standing put nothing back on it, and scheduling a pending request is refused', async () => {
    const proposed = new Date(Date.now() + 5 * DAY).toISOString().slice(0, 10)
    const request = async (who: Member, paid: Paid) => {
      const requested = await post('/api/v1/me/pt-sessions/request', who.headers, {
        classTypeId: one.classTypeId,
        locationId: one.locationId,
        sessionType: '1on1',
        clientPackageId: paid.clientPackageId,
        slots: [{ proposedDate: proposed, startTime: '09:00', endTime: '10:00' }],
      })
      assert.equal(requested.status, 201, JSON.stringify(requested.body))
      return requested.body.pt_request_id as string
    }
    const movementsOn = (clientPackageId: string) =>
      harness.db.select().from(schema.creditMovements).where(eq(schema.creditMovements.clientPackageId, clientPackageId))
    /** The step runs once the unwind is waiting for the package; the test holds the package until both are. */
    const raced = async (paid: Paid, step: () => Promise<Reply>) => {
      const [unwound, answered] = await inFlightTogether(
        harness.db,
        sql`SELECT id FROM client_packages WHERE id = ${paid.clientPackageId}`,
        [() => deliverRefund(paid.intents[0]!), step],
      )
      assert.equal(unwound!.status, 200, JSON.stringify(unwound!.body))
      await assertRefunded(paid.purchaseId)
      return answered!
    }

    for (const lastSession of [false, true]) {
      const label = lastSession ? 'the request took its last session' : 'sessions left'
      const who = await member(one, `Rae Pending ${lastSession ? 'Last' : 'Some'}`)
      const paid = await buy(one, who, 'pt')
      if (lastSession) {
        await harness.db
          .update(schema.clientPackages)
          .set({ creditsOrSessionsRemaining: 1 })
          .where(eq(schema.clientPackages.id, paid.clientPackageId))
      }
      const requestId = await request(who, paid)
      const before = await packageRow(paid.clientPackageId)
      assert.equal(before.active, !lastSession, label)
      const movements = (await movementsOn(paid.clientPackageId)).length

      const cancelled = await raced(paid, () => post(`/api/v1/me/pt-sessions/${requestId}/cancel`, who.headers, {}))

      assert.equal(cancelled.status, 200, `${label}: ${JSON.stringify(cancelled.body)}`)
      assert.equal(cancelled.body.status, 'cancelled_before_scheduled', label)
      assert.equal(cancelled.body.refundOutcome, 'n_a', label)
      assert.equal(cancelled.body.refundedSessions, 0, label)
      const after = await packageRow(paid.clientPackageId)
      assert.equal(after.creditsOrSessionsRemaining, before.creditsOrSessionsRemaining, label)
      assert.equal(after.active, false, label)
      assert.equal((await movementsOn(paid.clientPackageId)).length, movements, label)
    }

    // A class already under way when the Refund lands is left standing by the Void.
    const ola = await member(one, 'Rae Running')
    const bundle = await buy(one, ola, 'bundle')
    const classId = await addClass(one, 3 * DAY)
    const booked = await book(ola, classId)
    assert.equal(booked.status, 201, JSON.stringify(booked.body))
    await harness.db
      .update(schema.classes)
      .set({ startsAt: new Date(Date.now() - 10 * 60 * 1000), endsAt: new Date(Date.now() + 50 * 60 * 1000) })
      .where(eq(schema.classes.id, classId))
    const bundleMovements = (await movementsOn(bundle.clientPackageId)).length

    const returned = await raced(bundle, () =>
      post(`/api/v1/portal/admin/bookings/${booked.body.booking_id}/cancel`, adminAtOne.headers, { credit: 'return' }),
    )

    assert.equal(returned.status, 200, JSON.stringify(returned.body))
    assert.equal(returned.body.refund_outcome, 'n_a')
    assert.equal(returned.body.refund_fired, false)
    const standing = await bookingRow(booked.body.booking_id)
    assert.equal(standing.state, 'cancelled')
    assert.equal(standing.refundOutcome, 'n_a')
    const bundleAfter = await packageRow(bundle.clientPackageId)
    assert.equal(bundleAfter.creditsOrSessionsRemaining, 9)
    assert.equal(bundleAfter.active, false)
    assert.equal((await movementsOn(bundle.clientPackageId)).length, bundleMovements)

    // Scheduling a pending request the Refund's package paid for.
    const sal = await member(one, 'Rae Scheduled')
    const sessions = await buy(one, sal, 'pt')
    const pendingId = await request(sal, sessions)
    const startsAt = new Date(Date.now() + 6 * DAY)
    const sessionMovements = (await movementsOn(sessions.clientPackageId)).length

    const scheduled = await raced(sessions, () =>
      post(`/api/v1/portal/admin/pt-sessions/${pendingId}/schedule`, adminAtOne.headers, {
        instructor_id: teacherAtOne.staffId,
        location_id: one.locationId,
        room_id: one.roomId,
        starts_at: startsAt.toISOString(),
        ends_at: new Date(startsAt.getTime() + HOUR).toISOString(),
      }),
    )

    assert.equal(scheduled.status, 409, JSON.stringify(scheduled.body))
    assert.equal(scheduled.body.error, 'package_voided')
    const [stillPending] = await harness.db.select().from(schema.ptRequests).where(eq(schema.ptRequests.id, pendingId))
    assert.equal(stillPending?.status, 'pending')
    assert.deepEqual(await harness.db.select().from(schema.ptSessions).where(eq(schema.ptSessions.ptRequestId, pendingId)), [])
    assert.deepEqual(await harness.db.select().from(schema.bookings).where(eq(schema.bookings.clientId, sal.clientId)), [])
    const unscheduled = await packageRow(sessions.clientPackageId)
    assert.equal(unscheduled.creditsOrSessionsRemaining, 4)
    assert.equal(unscheduled.active, false)
    assert.equal(unscheduled.expiresAt, null, 'the refunded package was not Activated')
    assert.equal((await movementsOn(sessions.clientPackageId)).length, sessionMovements)
  })

  test('RFD-40 an Admin\'s Keep credit cancel that waits for the package a Refund is voiding finds it Voided: the booking settles n_a and no kept movement lands on the Voided package', async () => {
    const ola = await member(one, 'Rae Kept')
    const bundle = await buy(one, ola, 'bundle')
    const classId = await addClass(one, 3 * DAY)
    const booked = await book(ola, classId)
    assert.equal(booked.status, 201, JSON.stringify(booked.body))
    // A class already under way when the Refund lands is left standing by the Void.
    await harness.db
      .update(schema.classes)
      .set({ startsAt: new Date(Date.now() - 10 * 60 * 1000), endsAt: new Date(Date.now() + 50 * 60 * 1000) })
      .where(eq(schema.classes.id, classId))
    const movementsOn = () =>
      harness.db.select().from(schema.creditMovements).where(eq(schema.creditMovements.clientPackageId, bundle.clientPackageId))
    const movements = (await movementsOn()).length

    const [unwound, kept] = await inFlightTogether(
      harness.db,
      sql`SELECT id FROM client_packages WHERE id = ${bundle.clientPackageId}`,
      [
        () => deliverRefund(bundle.intents[0]!),
        () => post(`/api/v1/portal/admin/bookings/${booked.body.booking_id}/cancel`, adminAtOne.headers, { credit: 'keep' }),
      ],
    )

    assert.equal(unwound!.status, 200, JSON.stringify(unwound!.body))
    await assertRefunded(bundle.purchaseId)
    assert.equal(kept!.status, 200, JSON.stringify(kept!.body))
    assert.equal(kept!.body.refund_outcome, 'n_a')
    assert.equal(kept!.body.refund_fired, false)
    const standing = await bookingRow(booked.body.booking_id)
    assert.equal(standing.state, 'cancelled')
    assert.equal(standing.refundOutcome, 'n_a')
    const after = await packageRow(bundle.clientPackageId)
    assert.equal(after.creditsOrSessionsRemaining, 9)
    assert.equal(after.active, false)
    const history = await movementsOn()
    assert.equal(history.length, movements, 'nothing was recorded on the Voided package')
    assert.ok(!history.some(m => m.cause === 'kept'), 'no credit was kept on a package that was Voided')
  })

  test('RFD-36 a Refund whose cancel of one of its bookings Postgres aborts as a deadlock runs again from the start: the booking is cancelled, not left confirmed on the voided package', async () => {
    const ola = await member(one, 'Ola Aborted')
    const paid = await buy(one, ola, 'bundle')
    const booked = await book(ola, await addClass(one, 3 * DAY))
    assert.equal(booked.status, 201, JSON.stringify(booked.body))
    const bookingId = booked.body.booking_id as string
    // The first cancel of this booking is aborted with Postgres's deadlock
    // code, as if it lost a deadlock.
    harness.logs.clear()
    const { result: unwound, reached } = await abortOnce(
      harness.db,
      { table: 'bookings', event: 'UPDATE', rowWhen: `OLD.id = '${bookingId}'`, raiseIf: `NEW.state = 'cancelled'` },
      () => deliverRefund(paid.intents[0]!),
    )

    assert.equal(unwound.status, 200, JSON.stringify(unwound.body))
    assert.equal(reached, 2, 'the first cancel was aborted, and the second went through')
    const errors = harness.logs.lines().filter(l => l.level === 'error')
    assert.deepEqual(errors, [], 'nothing was reported as left standing')
    assert.equal((await bookingRow(bookingId)).state, 'cancelled')
    assert.equal((await cancellationsOf(bookingId)).length, 1, 'cancelled once')
    await assertRefunded(paid.purchaseId)
    assert.equal((await packageRow(paid.clientPackageId)).active, false)
  })

  test("RFD-37 a Refund whose own step Postgres aborts as a deadlock (the payment's stamp, the Void or the Purchase's flip) runs again within the same delivery: it answers 200, not a 500 the provider's redelivery has to finish", async () => {
    const steps = (paid: Paid) => [
      {
        step: "the payment's stamp",
        at: { table: 'stripe_payments', event: 'UPDATE', rowWhen: `OLD.purchase_id = '${paid.purchaseId}'`, raiseIf: `NEW.status = 'refunded'` },
      },
      {
        step: 'the Void',
        at: { table: 'client_packages', event: 'UPDATE', rowWhen: `OLD.id = '${paid.clientPackageId}'`, raiseIf: 'OLD.active AND NOT NEW.active' },
      },
      {
        step: "the Purchase's flip",
        at: { table: 'purchases', event: 'UPDATE', rowWhen: `OLD.id = '${paid.purchaseId}'`, raiseIf: `NEW.status = 'refunded'` },
      },
    ] as const
    for (const [i, name] of ['Rex', 'Sal', 'Ted'].entries()) {
      const who = await member(one, `${name} Stamped`)
      const paid = await buy(one, who, 'bundle')
      const booked = await book(who, await addClass(one, (14 + i) * DAY))
      assert.equal(booked.status, 201, JSON.stringify(booked.body))
      const bookingId = booked.body.booking_id as string
      const { step, at } = steps(paid)[i]!
      harness.logs.clear()

      const { result: unwound, reached } = await abortOnce(harness.db, { ...at }, () => deliverRefund(paid.intents[0]!))

      assert.equal(unwound.status, 200, `${step}: ${JSON.stringify(unwound.body)}`)
      assert.equal(reached, 2, `${step} was aborted once, and the unwind's second attempt wrote it`)
      assert.equal(retriedAttempts().length, 1, `${step}: the unwind ran exactly one extra attempt`)
      assert.equal(retriedAttempts()[0]!.operation, 'Refund unwind', 'the retry line names what ran again')
      assert.deepEqual(harness.logs.lines().filter(l => l.level === 'error'), [], `${step}: nothing was reported`)
      await assertRefunded(paid.purchaseId)
      assert.equal((await packageRow(paid.clientPackageId)).active, false, step)
      assert.equal((await bookingRow(bookingId)).state, 'cancelled', step)
      assert.equal((await cancellationsOf(bookingId)).length, 1, `${step}: cancelled once`)
      const told = await harness.db
        .select()
        .from(schema.emailLog)
        .where(sql`${schema.emailLog.recipientEmail} = ${emailFor(`${name} Stamped-${one.slug}`)} AND ${schema.emailLog.templateSlug} = 'purchase_refunded'`)
      assert.equal(told.length, 1, `${step}: one refund email`)
    }
  })

  test('RFD-03 a refunded Purchase hands its Promo Code back to the member and to the pool', async () => {
    const gil = await member(one, 'Gil Promo')
    const hal = await member(one, 'Hal Promo')
    const paid = await buy(one, gil, 'bundle')
    const code = `BACK${run.slice(-6).toUpperCase()}`
    const [promo] = await harness.db
      .insert(schema.promoCodes)
      .values({
        tenantId: one.id,
        code,
        label: 'Ten off',
        kind: 'percent',
        percentOff: 10,
        maxRedemptions: 1,
        appliesToAll: true,
        createdByStaffId: adminAtOne.staffId,
      })
      .returning({ id: schema.promoCodes.id })
    await harness.db.insert(schema.promoCodeRedemptions).values({
      tenantId: one.id,
      promoCodeId: promo!.id,
      clientId: gil.clientId,
      status: 'consumed',
      heldUntil: new Date(),
      consumedAt: new Date(),
      stripePaymentIntentId: paid.intents[0]!,
      discountSgd: '20.00',
    })
    const check = (who: Member) =>
      post('/api/v1/me/checkout/validate-promo', who.headers, { code, package_kind: 'class', package_id: one.bundleId })

    const gilBefore = await check(gil)
    const halBefore = await check(hal)
    assert.equal(gilBefore.body.valid, false, JSON.stringify(gilBefore.body))
    assert.equal(gilBefore.body.reason, 'already_redeemed')
    assert.equal(halBefore.body.valid, false, JSON.stringify(halBefore.body))
    assert.equal(halBefore.body.reason, 'fully_claimed')

    const from = refundCalls().length
    assert.equal((await refundPackage(adminAtOne, gil, paid)).status, 200)
    await settle(from)

    await assertRefunded(paid.purchaseId)
    const pkg = await packageRow(paid.clientPackageId)
    assert.equal(pkg.active, false)
    assert.equal(pkg.creditsOrSessionsRemaining, 10)
    assert.deepEqual(await ledgerOf(paid.clientPackageId), [])
    const [redemption] = await harness.db
      .select({ status: schema.promoCodeRedemptions.status })
      .from(schema.promoCodeRedemptions)
      .where(eq(schema.promoCodeRedemptions.promoCodeId, promo!.id))
    assert.equal(redemption?.status, 'refunded')
    const gilAfter = await check(gil)
    const halAfter = await check(hal)
    assert.equal(gilAfter.status, 200)
    assert.equal(gilAfter.body.valid, true, `the member may use it again: ${JSON.stringify(gilAfter.body)}`)
    assert.equal(halAfter.body.valid, true, `the place is back in the pool: ${JSON.stringify(halAfter.body)}`)
  })

  test("RFD-04 a refund issued from the provider's dashboard runs the same unwind as the button", async () => {
    const ivy = await member(one, 'Ivy Dashboard')
    const paid = await buy(one, ivy, 'bundle')
    const futureClass = await addClass(one, 5 * DAY)
    const future = await book(ivy, futureClass)
    assert.equal(future.status, 201, JSON.stringify(future.body))
    const from = refundCalls().length

    // Nobody pressed anything here: the money went back at the provider.
    const res = await deliverRefund(paid.intents[0]!)

    assert.equal(res.status, 200, JSON.stringify(res.body))
    assert.equal(refundCalls().length, from, 'the app does not refund what the provider already has')
    await assertRefunded(paid.purchaseId)
    const pkg = await packageRow(paid.clientPackageId)
    assert.equal(pkg.active, false)
    assert.equal(pkg.creditsOrSessionsRemaining, 9, 'the cancelled booking hands no credit back to a voided package')
    assert.deepEqual(await ledgerOf(paid.clientPackageId), [])
    const cancelled = await bookingRow(future.body.booking_id)
    assert.equal(cancelled.state, 'cancelled')
    assert.equal(cancelled.refundOutcome, 'n_a')
    assert.equal((await cancellationsOf(future.body.booking_id))[0]?.source, 'system')

    // And the button afterwards is the double refund it would be.
    const again = await refundPackage(adminAtOne, ivy, paid)
    assert.equal(again.status, 409)
    assert.equal(refundCalls().length, from)
  })

  test('RFD-16 a refunded member is emailed once, from the button or the dashboard, naming the package, the amount and every upcoming booking it cancelled', async () => {
    const refundMail = (who: string) =>
      harness.db
        .select()
        .from(schema.emailLog)
        .where(sql`${schema.emailLog.recipientEmail} = ${who} AND ${schema.emailLog.templateSlug} = 'purchase_refunded'`)

    // From the portal's Refund button, with a class booked on the package.
    const una = await member(one, 'Una Told')
    const paid = await buy(one, una, 'bundle')
    // An hour no other test here uses: the class stays on the timetable after the refund.
    const booked = await book(una, await addClass(one, 11 * DAY + 5 * HOUR))
    assert.equal(booked.status, 201, JSON.stringify(booked.body))
    const from = refundCalls().length
    assert.equal((await refundPackage(adminAtOne, una, paid)).status, 200)
    await settle(from)
    // The provider redelivering the event sends nothing more.
    assert.equal((await deliverRefund(paid.intents[0]!)).status, 200)

    const told = await refundMail(emailFor(`Una Told-${one.slug}`))
    assert.equal(told.length, 1, 'one email, however many deliveries')
    assert.equal(told[0]!.tenantId, one.id)
    assert.match(told[0]!.bodyRendered, />S\$200\.00</)
    assert.match(told[0]!.bodyRendered, new RegExp(`${BUNDLE_NAME} no longer covers any bookings`))
    assert.match(told[0]!.bodyRendered, new RegExp(`cancelled 1 upcoming booking: ${CLASS_TYPE_NAME} on`))

    // From the provider's dashboard, with nothing booked.
    const vic = await member(one, 'Vic Told')
    const quiet = await buy(one, vic, 'bundle')
    assert.equal((await deliverRefund(quiet.intents[0]!)).status, 200)

    const alsoTold = await refundMail(emailFor(`Vic Told-${one.slug}`))
    assert.equal(alsoTold.length, 1)
    assert.match(alsoTold[0]!.bodyRendered, /You had no upcoming bookings on it, so nothing was cancelled\./)
  })

  test('NTF-89 a Refund that ends a 2-on-1 private session tells the partner, once, that their place was cancelled, however many deliveries', async () => {
    const jo = await member(one, 'Jo Pair Refund')
    const ki = await member(one, 'Ki Pair Partner')
    const paid = await buy(one, jo, 'pt')
    const requested = await post('/api/v1/me/pt-sessions/request', jo.headers, {
      locationId: one.locationId,
      sessionType: '1on1',
      clientPackageId: paid.clientPackageId,
      slots: [{ proposedDate: new Date(Date.now() + 5 * DAY).toISOString().slice(0, 10), startTime: '09:00' }],
    })
    assert.equal(requested.status, 201, JSON.stringify(requested.body))
    // An hour no other test here uses.
    const startsAt = new Date(Date.now() + 23 * DAY + 5 * HOUR)
    const scheduled = await post(`/api/v1/portal/admin/pt-sessions/${requested.body.pt_request_id}/schedule`, adminAtOne.headers, {
      instructor_id: teacherAtOne.staffId,
      location_id: one.locationId,
      room_id: one.roomId,
      starts_at: startsAt.toISOString(),
      ends_at: new Date(startsAt.getTime() + HOUR).toISOString(),
    })
    assert.equal(scheduled.status, 201, JSON.stringify(scheduled.body))
    const sessionId = scheduled.body.pt_request.session.id as string
    const paired = await reply(
      await harness.app.request(`/api/v1/portal/admin/pt-sessions/sessions/${sessionId}`, {
        method: 'PATCH',
        headers: { ...adminAtOne.headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ session_type: '2on1', co_client_id: ki.clientId }),
      }),
    )
    assert.equal(paired.status, 200, JSON.stringify(paired.body))

    const from = refundCalls().length
    assert.equal((await refundPackage(adminAtOne, jo, paid)).status, 200)
    await settle(from)
    assert.equal((await deliverRefund(paid.intents[0]!)).status, 200)

    const seats = await harness.db.select().from(schema.bookings).where(eq(schema.bookings.ptSessionId, sessionId))
    assert.deepEqual(seats.map(s => s.state), ['cancelled', 'cancelled'])
    const cancelMail = (name: string) =>
      harness.db
        .select()
        .from(schema.emailLog)
        .where(sql`${schema.emailLog.recipientEmail} = ${emailFor(`${name}-${one.slug}`)} AND ${schema.emailLog.templateSlug} = 'booking_cancelled_by_studio'`)
    const told = await cancelMail('Ki Pair Partner')
    assert.equal(told.length, 1, 'the partner is told once')
    assert.match(told[0]!.bodyRendered, /cancelled your place on this private session/)
    assert.equal((await cancelMail('Jo Pair Refund')).length, 0, 'the member refunded has the refund email instead')
  })

  test('NTF-69 a refunded workshop place emails the member once, however many deliveries, naming the amount returned and that the place has ended', async () => {
    const wes = await member(one, 'Wes Workshop Told')
    const bought = await buyWorkshop(one, wes)
    const from = refundCalls().length
    assert.equal((await refundWorkshop(adminAtOne, wes, bought.bookingId)).status, 200)
    await settle(from)
    assert.equal((await deliverRefund(bought.intent)).status, 200)

    const told = await harness.db
      .select()
      .from(schema.emailLog)
      .where(
        sql`${schema.emailLog.recipientEmail} = ${emailFor(`Wes Workshop Told-${one.slug}`)} AND ${schema.emailLog.templateSlug} = 'purchase_refunded'`,
      )
    assert.deepEqual(told.map(t => [t.tenantId, t.status]), [[one.id, 'sent']])
    const [purchase] = await harness.db.select().from(schema.purchases).where(eq(schema.purchases.id, bought.purchaseId))
    assert.ok(told[0]!.bodyRendered.includes(`>S$${purchase!.totalSgd}<`), told[0]!.bodyRendered)
    assert.match(told[0]!.bodyRendered, /Your payment has been refunded in full\./)
    assert.match(told[0]!.bodyRendered, /You no longer have a place on this workshop\./)
  })

  test('RFD-16 a member whose Purchase was paid in two payments is told the whole amount came back, not the last payment alone', async () => {
    const own = ownAccountId(one)
    try {
      const wyn = await member(one, 'Wyn Split Told')
      // S$200.00 in two payments of S$100.00: a Part Payment and its balance.
      const paid = await buy(one, wyn, 'bundle', [own, own])
      const from = refundCalls().length
      assert.equal((await refundPackage(adminAtOne, wyn, paid)).status, 200)
      await settle(from)
      await assertRefunded(paid.purchaseId)

      const told = await harness.db
        .select()
        .from(schema.emailLog)
        .where(
          sql`${schema.emailLog.recipientEmail} = ${emailFor(`Wyn Split Told-${one.slug}`)} AND ${schema.emailLog.templateSlug} = 'purchase_refunded'`,
        )
      assert.equal(told.length, 1, 'one email, once both payments are back')
      assert.match(told[0]!.bodyRendered, />S\$200\.00</)
    } finally {
      backOnOwnAccount(one)
    }
  })

  test('RFD-15 a refund whose Void cancels a scheduled private session settles its request and session, which the member no longer sees scheduled and is never completed as attended', async () => {
    const mo = await member(one, 'Mo Private Void')
    const paid = await buy(one, mo, 'pt')
    const proposed = new Date(Date.now() + 5 * DAY).toISOString().slice(0, 10)
    const requested = await post('/api/v1/me/pt-sessions/request', mo.headers, {
      classTypeId: one.classTypeId,
      locationId: one.locationId,
      sessionType: '1on1',
      clientPackageId: paid.clientPackageId,
      slots: [{ proposedDate: proposed, startTime: '09:00', endTime: '10:00' }],
    })
    assert.equal(requested.status, 201, JSON.stringify(requested.body))
    const requestId = requested.body.pt_request_id as string
    const startsAt = new Date(Date.now() + 6 * DAY)
    const scheduled = await post(`/api/v1/portal/admin/pt-sessions/${requestId}/schedule`, adminAtOne.headers, {
      instructor_id: teacherAtOne.staffId,
      location_id: one.locationId,
      room_id: one.roomId,
      starts_at: startsAt.toISOString(),
      ends_at: new Date(startsAt.getTime() + HOUR).toISOString(),
    })
    assert.equal(scheduled.status, 201, JSON.stringify(scheduled.body))
    const sessionId = scheduled.body.pt_request.session.id as string
    const [booking] = await harness.db.select().from(schema.bookings).where(eq(schema.bookings.ptSessionId, sessionId))
    assert.ok(booking)

    const from = refundCalls().length
    assert.equal((await refundPackage(adminAtOne, mo, paid)).status, 200)
    await settle(from)
    await assertRefunded(paid.purchaseId)

    const cancelled = await bookingRow(booking.id)
    assert.deepEqual([cancelled.state, cancelled.refundOutcome], ['cancelled', 'n_a'])
    const [record, ...more] = await cancellationsOf(booking.id)
    assert.equal(more.length, 0)
    assert.deepEqual([record?.source, record?.cancelledByStaffId], ['system', null])
    const [session] = await harness.db.select().from(schema.ptSessions).where(eq(schema.ptSessions.id, sessionId))
    assert.equal(session?.lifecycle, 'cancelled')

    const mine = async () => {
      const res = await reply(await harness.app.request('/api/v1/me/pt-sessions', { headers: mo.headers }))
      assert.equal(res.status, 200, JSON.stringify(res.body))
      return res.body.pt_requests.find((r: any) => r.id === requestId)
    }
    assert.equal((await mine())?.status, 'cancelled_after_scheduled')

    // Its time passes, and the end-of-session job runs: it stays cancelled.
    await harness.db
      .update(schema.ptSessions)
      .set({ startsAt: new Date(Date.now() - 2 * HOUR), endsAt: new Date(Date.now() - HOUR) })
      .where(eq(schema.ptSessions.id, sessionId))
    const { scheduledJobs } = await import('../jobs')
    await scheduledJobs.completeEndedPtSessions()
    assert.equal((await mine())?.status, 'cancelled_after_scheduled')
  })

  test('RFD-05 a refunded Credit Bundle with credits left pays for no later class', async () => {
    const jo = await member(one, 'Jo Bundle')
    const paid = await buy(one, jo, 'bundle')
    const from = refundCalls().length
    assert.equal((await refundPackage(adminAtOne, jo, paid)).status, 200)
    await settle(from)
    const refunded = await state(paid)
    assert.equal(refunded.package.creditsOrSessionsRemaining, 10)
    assert.equal(refunded.package.active, false)

    const attempt = await book(jo, await addClass(one, 3 * DAY))

    // A voided package is no candidate at all, so the member has nothing to pay with.
    assert.equal(attempt.status, 409, JSON.stringify(attempt.body))
    assert.equal(attempt.body.error, 'insufficient_credits')
    assert.deepEqual(await state(paid), refunded)
    const bookings = await harness.db.select().from(schema.bookings).where(eq(schema.bookings.clientId, jo.clientId))
    assert.equal(bookings.length, 0)
  })

  test('RFD-05 a refunded Unlimited Plan with time left pays for no later class', async () => {
    const kai = await member(one, 'Kai Plan')
    const paid = await buy(one, kai, 'plan')
    // Activated by a first booking, so it has time left when refunded.
    const first = await book(kai, await addClass(one, 3 * DAY))
    assert.equal(first.status, 201, JSON.stringify(first.body))
    const running = await packageRow(paid.clientPackageId)
    assert.ok(running.expiresAt && running.expiresAt.getTime() > Date.now() + 7 * DAY)

    const from = refundCalls().length
    assert.equal((await refundPackage(adminAtOne, kai, paid)).status, 200)
    await settle(from)
    await assertRefunded(paid.purchaseId)
    const refunded = await state(paid)
    assert.equal(refunded.package.active, false)
    assert.equal((await bookingRow(first.body.booking_id)).state, 'cancelled')

    const attempt = await book(kai, await addClass(one, 4 * DAY))

    assert.equal(attempt.status, 409, JSON.stringify(attempt.body))
    assert.equal(attempt.body.error, 'insufficient_credits')
    assert.deepEqual(await state(paid), refunded)
  })

  test('RFD-05 a refunded PT package with sessions left pays for no PT request', async () => {
    const lu = await member(one, 'Lu Private')
    const paid = await buy(one, lu, 'pt')
    const from = refundCalls().length
    assert.equal((await refundPackage(adminAtOne, lu, paid)).status, 200)
    await settle(from)
    await assertRefunded(paid.purchaseId)
    const refunded = await state(paid)
    assert.equal(refunded.package.creditsOrSessionsRemaining, 5)

    // Inside the studio's Book in advance window, so the refusal is the package's.
    const soon = new Date(Date.now() + 5 * DAY).toISOString().slice(0, 10)
    const attempt = await post('/api/v1/me/pt-sessions/request', lu.headers, {
      classTypeId: one.classTypeId,
      locationId: one.locationId,
      sessionType: '1on1',
      clientPackageId: paid.clientPackageId,
      slots: [{ proposedDate: soon, startTime: '09:00', endTime: '10:00' }],
    })

    assert.equal(attempt.status, 409, JSON.stringify(attempt.body))
    assert.equal(attempt.body.error, 'package_not_consumable')
    assert.deepEqual(await state(paid), refunded)
    const requests = await harness.db.select().from(schema.ptRequests).where(eq(schema.ptRequests.clientId, lu.clientId))
    assert.equal(requests.length, 0)
  })

  /**
   * A Credit Bundle refunded while a class it paid for was already running: the
   * Void cancels only bookings still ahead, so that one is left standing on the
   * voided package — the booking a later cancel can return a credit for.
   */
  async function refundedWithRunningBooking(name: string) {
    const who = await member(one, name)
    const paid = await buy(one, who, 'bundle')
    const classId = await addClass(one, 3 * DAY)
    const booked = await book(who, classId)
    assert.equal(booked.status, 201, JSON.stringify(booked.body))
    // The class has since started, and is still running when the Refund lands.
    await harness.db
      .update(schema.classes)
      .set({ startsAt: new Date(Date.now() - 10 * 60 * 1000), endsAt: new Date(Date.now() + 50 * 60 * 1000) })
      .where(eq(schema.classes.id, classId))
    const from = refundCalls().length
    assert.equal((await refundPackage(adminAtOne, who, paid)).status, 200)
    await settle(from)
    await assertRefunded(paid.purchaseId)
    const left = await bookingRow(booked.body.booking_id)
    assert.equal(left.state, 'confirmed', 'the Void leaves a class already running alone')
    const voided = await packageRow(paid.clientPackageId)
    assert.equal(voided.active, false)
    assert.equal(voided.creditsOrSessionsRemaining, 9)
    return { who, paid, classId, bookingId: booked.body.booking_id as string }
  }

  const returnedMovements = (clientPackageId: string) =>
    harness.db
      .select({ delta: schema.creditMovements.delta })
      .from(schema.creditMovements)
      .where(sql`${schema.creditMovements.clientPackageId} = ${clientPackageId} AND ${schema.creditMovements.cause} = 'returned'`)

  /** The voided package is still off, still holds what the Void left it, and pays for no class. */
  async function assertStillVoided(who: Member, paid: Paid, remaining: number) {
    const pkg = await packageRow(paid.clientPackageId)
    assert.equal(pkg.active, false, 'a voided package stays voided')
    assert.equal(pkg.creditsOrSessionsRemaining, remaining)
    const attempt = await book(who, await addClass(one, 5 * DAY))
    assert.equal(attempt.status, 409, JSON.stringify(attempt.body))
    assert.equal(attempt.body.error, 'insufficient_credits')
  }

  test('RFD-18 the studio cancelling a class a refunded package still held returns no credit to it, and it pays for no later class', async () => {
    const { who, paid, classId, bookingId } = await refundedWithRunningBooking('Ola Running')

    const res = await post(`/api/v1/portal/admin/schedule/classes/${classId}/cancel`, adminAtOne.headers, {})

    assert.equal(res.status, 200, JSON.stringify(res.body))
    await assertStillVoided(who, paid, 9)
    const cancelled = await bookingRow(bookingId)
    assert.equal(cancelled.state, 'cancelled')
    assert.equal(cancelled.refundOutcome, 'n_a', 'no credit goes back to a voided package')
    assert.deepEqual(await returnedMovements(paid.clientPackageId), [])
  })

  test('RFD-18 staff cancelling a refunded package\'s booking with Return credit returns no credit to it, and it pays for no later class', async () => {
    const { who, paid, bookingId } = await refundedWithRunningBooking('Pia Returned')

    const res = await post(`/api/v1/portal/admin/bookings/${bookingId}/cancel`, adminAtOne.headers, { credit: 'return' })

    assert.equal(res.status, 200, JSON.stringify(res.body))
    await assertStillVoided(who, paid, 9)
    assert.equal(res.body.refund_outcome, 'n_a', JSON.stringify(res.body))
    assert.equal(res.body.refund_fired, false)
    const cancelled = await bookingRow(bookingId)
    assert.equal(cancelled.state, 'cancelled')
    assert.equal(cancelled.refundOutcome, 'n_a')
    assert.deepEqual(await returnedMovements(paid.clientPackageId), [])
  })

  async function refunded(name: string, item: 'bundle' | 'plan' | 'pt') {
    const who = await member(one, name)
    const paid = await buy(one, who, item)
    const from = refundCalls().length
    assert.equal((await refundPackage(adminAtOne, who, paid)).status, 200)
    await settle(from)
    await assertRefunded(paid.purchaseId)
    return { who, paid }
  }

  async function assertEditsRefused(who: Member, paid: Paid, edits: Record<string, unknown>) {
    const before = await state(paid)
    for (const [path, body] of Object.entries(edits)) {
      const res = await post(
        `/api/v1/portal/admin/clients/${who.clientId}/packages/${paid.clientPackageId}/${path}`,
        adminAtOne.headers,
        body,
      )
      assert.equal(res.status, 409, `${path}: ${JSON.stringify(res.body)}`)
      assert.equal(res.body.error, 'package_voided', path)
    }
    assert.deepEqual(await state(paid), before, 'nothing written')
  }

  test('RFD-19 an admin cannot set, adjust or re-date a refunded Credit Bundle: each edit is refused and nothing is written', async () => {
    const { who: quin, paid } = await refunded('Quin Edited', 'bundle')

    await assertEditsRefused(quin, paid, {
      balance: { balance: 12, reason: 'Goodwill' },
      adjust: { delta: 2, reason: 'Goodwill' },
      expiry: { expires_at: new Date(Date.now() + 30 * DAY).toISOString(), reason: 'Extended' },
    })
    await assertStillVoided(quin, paid, 10)

    const live = await buy(one, quin, 'bundle')
    const profile = await reply(
      await harness.app.request(`/api/v1/portal/admin/clients/${quin.clientId}`, { headers: adminAtOne.headers }),
    )
    assert.equal(profile.status, 200, JSON.stringify(profile.body))
    const shown = [...profile.body.packages, ...profile.body.past_packages]
    assert.equal(shown.find((p: { id: string }) => p.id === paid.clientPackageId)?.voided, true)
    assert.equal(shown.find((p: { id: string }) => p.id === live.clientPackageId)?.voided, false)
  })

  test("RFD-31 an admin cannot change a refunded Unlimited Plan's Add-On or Home Location, or a refunded PT package's sessions or Bound Instructor: each is refused and nothing is written", async () => {
    const plan = await refunded('Rae Plan Edited', 'plan')
    await assertEditsRefused(plan.who, plan.paid, {
      'cross-location': { paid_sgd: 50, reason: 'Paid at the desk' },
      location: { location_id: one.locationId, reason: 'Picked the wrong studio' },
      expiry: { expires_at: null, reason: 'Back to Dormant' },
    })

    const pt = await refunded('Sol PT Edited', 'pt')
    await assertEditsRefused(pt.who, pt.paid, {
      adjust: { delta: 1, reason: 'Goodwill' },
      'bound-instructor': { instructor_id: teacherAtOne.staffId, reason: 'Moved coach' },
    })
  })

  test("another studio's admin cannot refund a studio's package or workshop place, and no money moves", async () => {
    const mo = await member(one, 'Mo Guarded')
    const paid = await buy(one, mo, 'bundle')
    const place = await buyWorkshop(one, mo)
    const untouched = await state(paid)
    const from = refundCalls().length

    const pkg = await refundPackage(adminAtTwo, mo, paid)
    assert.equal(pkg.status, 404, JSON.stringify(pkg.body))
    const ws = await refundWorkshop(adminAtTwo, mo, place.bookingId)
    assert.equal(ws.status, 404, JSON.stringify(ws.body))
    const open = await post(`/api/v1/portal/admin/purchases/${paid.purchaseId}/refund`, adminAtTwo.headers, { reason: 'probe' })
    assert.equal(open.status, 404, JSON.stringify(open.body))

    // Studio two's session carried to studio one's hostname is refused outright.
    const crossed = { headers: { ...adminAtTwo.headers, 'X-Tenant-Slug': one.slug } }
    assert.ok([401, 403].includes((await refundPackage(crossed, mo, paid)).status))

    assert.equal(refundCalls().length, from)
    assert.deepEqual(await state(paid), untouched)
    assert.equal((await bookingRow(place.bookingId)).state, 'confirmed')
  })

  test("a refund delivery on another studio's own endpoint is refused and unwinds nothing", async () => {
    fake.credentials(two.id, { accountId: `acct_other_${run}` })
    try {
      const ned = await member(one, 'Ned Delivery')
      const paid = await buy(one, ned, 'bundle')
      const untouched = await state(paid)

      const res = await deliverRefund(paid.intents[0]!, { endpoint: stripeWebhookPath(two.slug) })

      assert.ok(res.status >= 400, JSON.stringify(res.body))
      assert.deepEqual(await state(paid), untouched)
    } finally {
      backOnOwnAccount(two)
    }
  })

  test('an instructor or a member cannot refund, and no money moves', async () => {
    const oz = await member(one, 'Oz Refund')
    const paid = await buy(one, oz, 'bundle')
    const place = await buyWorkshop(one, oz)
    const untouched = await state(paid)
    const from = refundCalls().length

    assert.equal((await refundPackage(teacherAtOne, oz, paid)).status, 403)
    assert.equal((await refundWorkshop(teacherAtOne, oz, place.bookingId)).status, 403)
    assert.equal((await refundPackage(oz, oz, paid)).status, 401)
    assert.equal((await refundWorkshop(oz, oz, place.bookingId)).status, 401)

    // Nor may an admin refund one member's package through another member's page.
    const pat = await member(one, 'Pat Other')
    const mismatched = await post(
      `/api/v1/portal/admin/clients/${pat.clientId}/packages/${paid.clientPackageId}/refund`,
      adminAtOne.headers,
      { reason: 'wrong member' },
    )
    assert.equal(mismatched.status, 404, JSON.stringify(mismatched.body))

    assert.equal(refundCalls().length, from)
    assert.deepEqual(await state(paid), untouched)
    assert.equal((await bookingRow(place.bookingId)).state, 'confirmed')
  })
})
