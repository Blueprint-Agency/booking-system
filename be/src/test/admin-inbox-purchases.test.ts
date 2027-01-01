import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, describe, test } from 'node:test'
import { and, eq, sql } from 'drizzle-orm'
import { integrationTestsEnabled, inTenantContext, SKIP_REASON, startTestApp, type TestApp } from './harness'
import { ownAccountId, stripeWebhookPath, type StripeFake } from './stripe-fake'

const run = Date.now().toString(36)
const DOMAIN = `${run}.inbox.test`
// Not ending in "Flow" / "Bundle": isolation.test.ts purges by those suffixes.
const CLASS_TYPE_NAME = `Inbox class type ${run}`
const BUNDLE_NAME = `Inbox pass ${run}`
const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR

/**
 * The admin Inbox and the admin Purchases surface over real HTTP.
 *
 * **Inbox.** The admin Inbox is not being built and its routes are gone;
 * what is tested is INB-08's refusals, through the routes a person uses.
 *
 * **Purchases.** Part-paid Purchases that were never granted and have gone
 * silent: the list an admin reads, and the refund button — with the
 * payment provider replaced by the in-process fake, and its `charge.refunded`
 * delivery driven through the webhook route, exactly as `refunds.test.ts` does.
 */
describe('admin inbox and purchases over HTTP', { skip: integrationTestsEnabled ? false : SKIP_REASON }, () => {
  let harness!: TestApp
  let schema!: typeof import('../db/schema')
  let fake!: StripeFake
  let classTypesSvc!: typeof import('../services/catalog/class-types')
  let classPackagesSvc!: typeof import('../services/packages/class-packages')
  let purchaseSvc!: typeof import('../services/packages/purchase')

  type Studio = {
    id: string
    slug: string
    locationId: string
    roomId: string
    classTypeId: string
    bundleId: string
  }
  type Staff = { staffId: string; headers: Record<string, string> }
  type Member = { clientId: string; headers: Record<string, string> }
  type Reply = { status: number; body: any }

  let one!: Studio
  let two!: Studio
  let adminAtOne!: Staff
  let teacherAtOne!: Staff
  let otherTeacherAtOne!: Staff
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
    return {
      ...tenant,
      locationId: location.id,
      roomId: room.id,
      classTypeId: classType.id,
      bundleId: bundle.id,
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
      await harness.db.insert(schema.instructors).values({ tenantId: at.id, staffUserId: row!.id })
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

  async function reply(res: Response): Promise<Reply> {
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : null }
  }

  const get = async (path: string, headers: Record<string, string>) =>
    reply(await harness.app.request(`/api/v1${path}`, { headers }))

  const send = async (path: string, headers: Record<string, string>, method = 'POST', body?: unknown) =>
    reply(
      await harness.app.request(`/api/v1${path}`, {
        method,
        headers: { ...headers, 'Content-Type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    )

  const ok = async (p: Promise<Reply>, status = 200) => {
    const res = await p
    assert.equal(res.status, status, JSON.stringify(res.body))
    return res.body
  }

  /** A class taught by `teacherAtOne`, starting `startsIn` ms from now. */
  async function addClass(at: Studio, startsIn: number): Promise<string> {
    const instructor = teacherAtOne
    const startsAt = new Date(Date.now() + startsIn)
    const [row] = await harness.db
      .insert(schema.classes)
      .values({
        tenantId: at.id,
        classTypeId: at.classTypeId,
        mainInstructorId: instructor.staffId,
        locationId: at.locationId,
        roomId: at.roomId,
        startsAt,
        endsAt: new Date(startsAt.getTime() + HOUR),
        capacityOnline: 10,
        creditCost: 1,
        createdByStaffId: instructor.staffId,
      })
      .returning({ id: schema.classes.id })
    return row!.id
  }

  /** A member holding a bundle, booked onto `classId` through the member app. */
  async function bookedMember(at: Studio, name: string, classId: string): Promise<Member & { bookingId: string }> {
    const who = await member(at, name)
    await purchaseSvc.grantPackage(at.id, {
      clientId: who.clientId,
      purchaseId: null,
      amountSgd: '200.00',
      packageKind: 'class',
      packageId: at.bundleId,
    })
    const body = await ok(send('/me/bookings/class', who.headers, 'POST', { class_id: classId }), 201)
    return { ...who, bookingId: body.booking_id as string }
  }

  // ── Part-paid Purchases ──────────────────────────────────────────────────

  /**
   * A 200.00 Purchase, part-paid by one succeeded payment per entry in
   * `payments`, each landed `daysAgo` days ago. `open` is ungranted.
   */
  async function partPaid(
    at: Studio,
    who: Member,
    opts: { payments: string[]; daysAgo: number; status?: 'open' | 'paid' },
  ): Promise<{ purchaseId: string; intents: string[] }> {
    const landed = new Date(Date.now() - opts.daysAgo * DAY)
    const paid = opts.payments.reduce((sum, p) => sum + Number(p), 0).toFixed(2)
    const [purchase] = await harness.db
      .insert(schema.purchases)
      .values({
        tenantId: at.id,
        clientId: who.clientId,
        kind: 'class_package',
        totalSgd: '200.00',
        amountPaidSgd: paid,
        status: opts.status ?? 'open',
        metadata: { item_name: BUNDLE_NAME },
        partPaidAt: landed,
        createdAt: landed,
      })
      .returning({ id: schema.purchases.id })
    const intents: string[] = []
    for (const amount of opts.payments) {
      const intent = `pi_inbox_${randomUUID().slice(0, 12)}`
      intents.push(intent)
      await harness.db.insert(schema.stripePayments).values({
        tenantId: at.id,
        paymentIntentId: intent,
        purchaseId: purchase!.id,
        amountSgd: amount,
        kind: 'class_package',
        clientId: who.clientId,
        status: 'succeeded',
        providerAccountId: ownAccountId(at),
        createdAt: landed,
      })
    }
    return { purchaseId: purchase!.id, intents }
  }

  const silentList = async (by: Staff) => (await ok(get('/portal/admin/purchases/silent', by.headers))).purchases as any[]

  const refundPurchase = (by: { headers: Record<string, string> }, purchaseId: string, body: unknown = { reason: 'Member never came back' }) =>
    send(`/portal/admin/purchases/${purchaseId}/refund`, by.headers, 'POST', body)

  /** The provider's `charge.refunded` delivery for one intent, on studio one's own endpoint: in part where `charged` is more. */
  async function deliverRefund(intent: string, cents: number, charged = cents): Promise<Reply> {
    const event = {
      id: `evt_${randomUUID()}`,
      type: 'charge.refunded',
      data: {
        object: {
          id: `ch_${randomUUID().slice(0, 12)}`,
          payment_intent: intent,
          amount: charged,
          amount_captured: charged,
          amount_refunded: cents,
          metadata: {},
        },
      },
    }
    return reply(
      await harness.app.request(stripeWebhookPath(one.slug), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'stripe-signature': 't=1,v1=fake' },
        body: JSON.stringify(event),
      }),
    )
  }

  async function purchaseRow(id: string) {
    const [row] = await harness.db.select().from(schema.purchases).where(eq(schema.purchases.id, id))
    assert.ok(row)
    return row
  }

  before(async () => {
    harness = await startTestApp()
    schema = await import('../db/schema')
    classTypesSvc = inTenantContext(await import('../services/catalog/class-types'))
    classPackagesSvc = inTenantContext(await import('../services/packages/class-packages'))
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
    // at all — and its deliveries arrive on its own endpoint.
    fake.ownAccount(one)
    fake.ownAccount(two)
    adminAtOne = await staff(one, 'owner', 'admin')
    teacherAtOne = await staff(one, 'teacher', 'instructor')
    otherTeacherAtOne = await staff(one, 'cover', 'instructor')
    adminAtTwo = await staff(two, 'owner', 'admin')
  })

  after(async () => {
    if (!harness) return
    fake?.restore()
    const ours = `%@${DOMAIN}`
    const clients = sql`SELECT id FROM clients WHERE email LIKE ${ours}`
    const staffIds = sql`SELECT id FROM staff_users WHERE email LIKE ${ours}`
    const ourClasses = sql`SELECT id FROM classes WHERE created_by_staff_id IN (${staffIds})`
    const q = (query: ReturnType<typeof sql>) => harness.db.execute(query)
    await q(sql`DELETE FROM audit_log WHERE actor_staff_id IN (${staffIds})`)
    await q(sql`DELETE FROM cancellations WHERE client_id IN (${clients})`)
    await q(sql`DELETE FROM manual_adjustments WHERE client_id IN (${clients})`)
    await q(sql`DELETE FROM stripe_payments WHERE client_id IN (${clients})`)
    await q(sql`DELETE FROM bookings WHERE client_id IN (${clients})`)
    await q(sql`DELETE FROM client_packages WHERE client_id IN (${clients})`)
    await q(sql`DELETE FROM receipts WHERE client_id IN (${clients})`)
    await q(sql`DELETE FROM purchases WHERE client_id IN (${clients})`)
    await q(sql`DELETE FROM clients WHERE email LIKE ${ours}`)
    await q(sql`DELETE FROM class_packages WHERE name = ${BUNDLE_NAME}`)
    await q(sql`DELETE FROM classes WHERE created_by_staff_id IN (${staffIds})`)
    await q(sql`DELETE FROM class_types WHERE name = ${CLASS_TYPE_NAME}`)
    await q(sql`DELETE FROM instructors WHERE staff_user_id IN (${staffIds})`)
    await q(sql`DELETE FROM staff_users WHERE email LIKE ${ours}`)
    await q(sql`DELETE FROM email_log WHERE recipient_email LIKE ${ours}`)
    await q(sql`DELETE FROM client_auth_users WHERE email LIKE ${ours}`)
    await q(sql`DELETE FROM staff_auth_users WHERE email LIKE ${ours}`)
    await harness.close()
  })

  test('INB-08 a refused cancel leaves the class active and its booking confirmed, with no cancellation recorded: wrong role, another instructor’s class, or another studio', async () => {
    const classId = await addClass(one, 3 * DAY)
    const mo = await bookedMember(one, 'Mo Refused', classId)

    // A member, and an instructor, on the admin cancel.
    assert.equal((await send(`/portal/admin/schedule/classes/${classId}/cancel`, mo.headers)).status, 401)
    assert.equal((await send(`/portal/admin/schedule/classes/${classId}/cancel`, teacherAtOne.headers)).status, 403)
    assert.equal(
      (await send(`/portal/admin/bookings/${mo.bookingId}/cancel`, teacherAtOne.headers, 'POST', { credit: 'return' })).status,
      403,
    )
    // An instructor who does not teach it.
    const notTheirs = await send(`/portal/instructor/schedule/classes/${classId}/cancel`, otherTeacherAtOne.headers, 'POST', {
      reason: 'Not mine',
    })
    assert.equal(notTheirs.status, 403, JSON.stringify(notTheirs.body))
    // Another studio's admin, naming this studio's class and booking.
    assert.equal((await send(`/portal/admin/schedule/classes/${classId}/cancel`, adminAtTwo.headers)).status, 404)
    assert.equal(
      (await send(`/portal/admin/bookings/${mo.bookingId}/cancel`, adminAtTwo.headers, 'POST', { credit: 'return' })).status,
      404,
    )
    // …or carrying their session to this studio.
    const crossed = { ...adminAtTwo.headers, 'X-Tenant-Slug': one.slug }
    assert.ok([401, 403].includes((await send(`/portal/admin/schedule/classes/${classId}/cancel`, crossed)).status))

    const [cls] = await harness.db.select().from(schema.classes).where(eq(schema.classes.id, classId))
    assert.equal(cls!.lifecycle, 'active')
    assert.deepEqual(await harness.db.select().from(schema.cancellations).where(eq(schema.cancellations.bookingId, mo.bookingId)), [])
    const [booking] = await harness.db.select().from(schema.bookings).where(eq(schema.bookings.id, mo.bookingId))
    assert.equal(booking!.state, 'confirmed')
  })

  // ── Purchases: part-paid and silent ──────────────────────────────────────

  test('RFD-06 the silent list shows only part-paid, ungranted Purchases untouched for 14 days, naming the member and what is held', async () => {
    const nia = await member(one, 'Nia Silent')
    const oli = await member(one, 'Oli Recent')
    const silent = await partPaid(one, nia, { payments: ['40.00', '30.00'], daysAgo: 20 })
    const recent = await partPaid(one, oli, { payments: ['50.00'], daysAgo: 3 })
    const settled = await partPaid(one, oli, { payments: ['200.00'], daysAgo: 30, status: 'paid' })
    // First paid long ago, but a second card went down yesterday: silence runs from the last payment.
    const resumed = await partPaid(one, oli, { payments: ['20.00'], daysAgo: 40 })
    await harness.db.insert(schema.stripePayments).values({
      tenantId: one.id,
      paymentIntentId: `pi_inbox_${randomUUID().slice(0, 12)}`,
      purchaseId: resumed.purchaseId,
      amountSgd: '30.00',
      kind: 'class_package',
      clientId: oli.clientId,
      status: 'succeeded',
      providerAccountId: ownAccountId(one),
      createdAt: new Date(Date.now() - DAY),
    })

    const res = await ok(get('/portal/admin/purchases/silent', adminAtOne.headers))
    assert.equal(res.silent_after_days, 14)
    const ids = (res.purchases as any[]).map(p => p.id)
    assert.ok(ids.includes(silent.purchaseId), 'the silent one is listed')
    assert.ok(!ids.includes(recent.purchaseId), 'paid towards this week: mid-purchase, not silent')
    assert.ok(!ids.includes(settled.purchaseId), 'a Purchase that granted its package is not on this list')
    assert.ok(!ids.includes(resumed.purchaseId), 'a recent second payment makes it live again')

    const row = (res.purchases as any[]).find(p => p.id === silent.purchaseId)
    assert.equal(row.client_id, nia.clientId)
    assert.equal(row.client_name, 'Nia Silent')
    assert.equal(row.total_sgd, '200.00')
    assert.equal(row.paid_sgd, '70.00')
    assert.equal(row.outstanding_sgd, '130.00')
    assert.equal(row.payment_count, 2)
    assert.equal(row.days_silent, 20)
    assert.ok(row.silence_notice)
    assert.equal(row.grants_nothing, true)

    // Another studio's admin sees none of it.
    assert.ok(!(await silentList(adminAtTwo)).some(p => p.id === silent.purchaseId))
  })

  test('RFD-07 refunding a silent Purchase returns every payment whole; once the provider confirms it is abandoned and leaves both lists', async () => {
    const pia = await member(one, 'Pia Refund')
    const held = await partPaid(one, pia, { payments: ['60.00', '40.00'], daysAgo: 21 })
    const from = fake.callsTo('refunds.create').length

    const res = await ok(refundPurchase(adminAtOne, held.purchaseId))
    assert.equal(res.refunded, true)
    assert.equal(res.payment_count, 2)
    assert.equal(res.returned_sgd, '100.00')
    assert.ok(res.returned_line)

    const calls = fake.callsTo('refunds.create').slice(from)
    assert.ok(calls.every(c => c.account === ownAccountId(one)), "returned on the studio's own account")
    assert.deepEqual(
      calls.map(c => (c.args[0] as { payment_intent: string; amount?: number })).sort((a, b) => a.payment_intent.localeCompare(b.payment_intent)),
      held.intents.map(payment_intent => ({ payment_intent })).sort((a, b) => a.payment_intent.localeCompare(b.payment_intent)),
      'each payment back in full: no amount is ever sent',
    )
    // Pressing the button moved money and nothing else; the provider's delivery closes it.
    assert.equal((await purchaseRow(held.purchaseId)).status, 'open')

    for (const [i, intent] of held.intents.entries()) {
      const delivered = await deliverRefund(intent, i === 0 ? 6000 : 4000)
      assert.equal(delivered.status, 200, JSON.stringify(delivered.body))
    }
    assert.equal((await purchaseRow(held.purchaseId)).status, 'abandoned')
    assert.ok(!(await silentList(adminAtOne)).some(p => p.id === held.purchaseId))
    const open = (await ok(get('/me/purchases/open', pia.headers))).purchases as any[]
    assert.ok(!open.some(p => p.id === held.purchaseId), 'the member no longer owes on it')

    // A second press is refused, and moves no money.
    const again = await refundPurchase(adminAtOne, held.purchaseId)
    assert.equal(again.status, 409, JSON.stringify(again.body))
    assert.equal(fake.callsTo('refunds.create').length, from + 2)
  })

  test('RFD-07 the member of an abandoned Purchase paid by two cards is told everything they paid came back, not the last card alone', async () => {
    const rue = await member(one, 'Rue Both Cards')
    const held = await partPaid(one, rue, { payments: ['60.00', '40.00'], daysAgo: 21 })
    await ok(refundPurchase(adminAtOne, held.purchaseId))
    for (const [i, intent] of held.intents.entries()) {
      const delivered = await deliverRefund(intent, i === 0 ? 6000 : 4000)
      assert.equal(delivered.status, 200, JSON.stringify(delivered.body))
    }
    assert.equal((await purchaseRow(held.purchaseId)).status, 'abandoned')

    const told = await harness.db
      .select()
      .from(schema.emailLog)
      .where(
        and(
          eq(schema.emailLog.recipientEmail, emailFor(`Rue Both Cards-${one.slug}`)),
          eq(schema.emailLog.templateSlug, 'purchase_refunded'),
        ),
      )
    assert.equal(told.length, 1, 'one email, once both cards are back')
    assert.match(told[0]!.bodyRendered, />S\$100\.00</, 'the whole amount, both cards together')
    assert.match(told[0]!.bodyRendered, /What you had paid towards this purchase has been returned in full/)
  })

  test('RFD-25 one payment of a silent Purchase returned from the provider’s dashboard: the list and the money held count only the other, and it stays open', async () => {
    const quil = await member(one, 'Quil Partly')
    const held = await partPaid(one, quil, { payments: ['60.00', '40.00'], daysAgo: 21 })
    const heldNow = async () => (await ok(get('/portal/admin/finance/overview', adminAtOne.headers))).held_on_open_purchases_sgd as number
    const before = await heldNow()

    const delivered = await deliverRefund(held.intents[0]!, 6000)

    assert.equal(delivered.status, 200, JSON.stringify(delivered.body))
    const row = (await silentList(adminAtOne)).find(p => p.id === held.purchaseId)
    assert.ok(row, 'still part-paid and silent')
    assert.equal(row.paid_sgd, '40.00')
    assert.equal(row.outstanding_sgd, '160.00')
    assert.equal(row.payment_count, 1)
    assert.equal(Math.round((before - (await heldNow())) * 100), 6000, 'the studio holds 60.00 less')
    const purchase = await purchaseRow(held.purchaseId)
    assert.equal(purchase.status, 'open')
    assert.equal(purchase.amountPaidSgd, '40.00')
  })

  test('RFD-84 part of a payment given back in Stripe: the silent list and the member page offer to refund only the rest, which is what the Refund returns', async () => {
    const sia = await member(one, 'Sia Part Back')
    const held = await partPaid(one, sia, { payments: ['60.00', '40.00'], daysAgo: 21 })
    const seen = async () => {
      const silent = (await silentList(adminAtOne)).find(p => p.id === held.purchaseId)
      const profile = await ok(get(`/portal/admin/clients/${sia.clientId}`, adminAtOne.headers))
      const open = (profile.open_purchases as any[]).find(p => p.id === held.purchaseId)
      assert.ok(silent && open, 'on both screens')
      return [silent, open].map(p => [p.paid_sgd, p.outstanding_sgd, p.refund_amount_sgd])
    }
    assert.deepEqual(await seen(), [
      ['100.00', '100.00', '100.00'],
      ['100.00', '100.00', '100.00'],
    ])

    const delivered = await deliverRefund(held.intents[0]!, 2500, 6000)
    assert.equal(delivered.status, 200, JSON.stringify(delivered.body))

    assert.deepEqual(
      await seen(),
      [
        ['100.00', '100.00', '75.00'],
        ['100.00', '100.00', '75.00'],
      ],
      'the member still owes the same, and less is left to give back',
    )
    const refunded = await ok(refundPurchase(adminAtOne, held.purchaseId))
    assert.equal(refunded.returned_sgd, '75.00')
  })

  test('RFD-96 Partial payments lists every open Purchase with money on it, quietest first, and marks the silent ones', async () => {
    const ana = await member(one, 'Ana Quietest')
    const ben = await member(one, 'Ben Recent')
    const quiet = await partPaid(one, ana, { payments: ['40.00', '30.00'], daysAgo: 41 })
    const fortnight = await partPaid(one, ben, { payments: ['20.00'], daysAgo: 14 })
    const recent = await partPaid(one, ben, { payments: ['50.00'], daysAgo: 3 })
    const settled = await partPaid(one, ben, { payments: ['200.00'], daysAgo: 30, status: 'paid' })
    const untouched = await partPaid(one, ben, { payments: [], daysAgo: 30 })

    const res = await ok(get('/portal/admin/purchases', adminAtOne.headers))
    assert.equal(res.silent_after_days, 14)
    const rows = res.purchases as any[]
    const ours = [quiet, fortnight, recent, settled, untouched].map(p => p.purchaseId)
    assert.deepEqual(
      rows.filter(p => ours.includes(p.id)).map(p => [p.id, p.silent, p.days_silent]),
      [
        [quiet.purchaseId, true, 41],
        [fortnight.purchaseId, true, 14],
        [recent.purchaseId, false, 3],
      ],
    )
    const paidAt = rows.map(p => Date.parse(p.last_payment_at))
    assert.deepEqual(paidAt, [...paidAt].sort((a, b) => a - b), 'quietest first, the whole list')
    assert.deepEqual(
      rows.filter(p => p.silent).map(p => p.id).sort(),
      (await silentList(adminAtOne)).map(p => p.id).sort(),
      'marked exactly where the silent list has it',
    )

    const row = rows.find(p => p.id === quiet.purchaseId)
    assert.equal(row.client_id, ana.clientId)
    assert.equal(row.client_name, 'Ana Quietest')
    assert.equal(row.client_phone, '+6580000000')
    const [sale] = await harness.db.select({ at: schema.purchases.createdAt }).from(schema.purchases).where(eq(schema.purchases.id, quiet.purchaseId))
    assert.equal(row.created_at, sale!.at.toISOString(), 'when they began paying')
    assert.equal(row.item_name, BUNDLE_NAME)
    assert.equal(row.paid_sgd, '70.00')
    assert.equal(row.outstanding_sgd, '130.00')
    assert.equal(row.payment_count, 2)
    assert.equal(row.refund_progress, 'none')
  })

  test('RFD-97 what Partial payments holds and lists is Finance’s part payments figure, through a part refund, a card returned and a deleted member', async () => {
    const both = async () => {
      const page = await ok(get('/portal/admin/purchases', adminAtOne.headers))
      const { part_payments: finance } = await ok(get('/portal/admin/finance/attention', adminAtOne.headers))
      assert.equal(page.purchases.length, finance.count, 'as many as Finance counts')
      assert.equal(Number(page.held_sgd), finance.held_sgd, 'holding what Finance says')
      const cents = (key: string) => (page.purchases as any[]).reduce((sum, p) => sum + Math.round(Number(p[key]) * 100), 0)
      assert.equal(Math.round(Number(page.held_sgd) * 100), cents('refund_amount_sgd'), 'the rows add up to it')
      assert.equal(Math.round(Number(page.outstanding_sgd) * 100), cents('outstanding_sgd'))
      return page
    }
    const held = async () => Math.round(Number((await both()).held_sgd) * 100)
    const start = await held()

    const cara = await member(one, 'Cara Counted')
    const first = await partPaid(one, cara, { payments: ['60.10', '40.20'], daysAgo: 21 })
    await partPaid(one, cara, { payments: ['0.30'], daysAgo: 2 })
    assert.equal((await held()) - start, 10060)

    const partBack = await deliverRefund(first.intents[0]!, 2505, 6010)
    assert.equal(partBack.status, 200, JSON.stringify(partBack.body))
    assert.equal((await held()) - start, 7555, 'less what went back in part')

    const cardBack = await deliverRefund(first.intents[1]!, 4020)
    assert.equal(cardBack.status, 200, JSON.stringify(cardBack.body))
    assert.equal((await held()) - start, 3535, 'less the card returned')

    // Permanently deleted: the sale and its money stay, emptied of the member.
    const dee = await member(one, 'Dee Deleted')
    const left = await partPaid(one, dee, { payments: ['15.00'], daysAgo: 30 })
    await harness.db.update(schema.purchases).set({ clientId: null }).where(eq(schema.purchases.id, left.purchaseId))
    try {
      const page = await both()
      const row = (page.purchases as any[]).find(p => p.id === left.purchaseId)
      assert.ok(row, 'the money is still held, so it is still listed')
      assert.deepEqual([row.client_id, row.client_name, row.client_phone, row.silent], [null, null, null, false])
    } finally {
      await harness.db.update(schema.purchases).set({ clientId: dee.clientId }).where(eq(schema.purchases.id, left.purchaseId))
    }
  })

  test('RFD-98 Partial payments is this studio’s admins’ alone: members and instructors are refused, and another studio sees none of it', async () => {
    const eli = await member(one, 'Eli Guarded')
    const held = await partPaid(one, eli, { payments: ['25.00'], daysAgo: 5 })
    const list = '/portal/admin/purchases'

    assert.equal((await get(list, eli.headers)).status, 401)
    assert.equal((await get(list, teacherAtOne.headers)).status, 403)
    assert.ok([401, 403].includes((await get(list, { ...adminAtTwo.headers, 'X-Tenant-Slug': one.slug })).status))

    const before = await ok(get(list, adminAtTwo.headers))
    assert.ok(!(before.purchases as any[]).some(p => p.id === held.purchaseId))
    await partPaid(one, eli, { payments: ['35.00'], daysAgo: 5 })
    const after = await ok(get(list, adminAtTwo.headers))
    assert.deepEqual([after.held_sgd, after.outstanding_sgd], [before.held_sgd, before.outstanding_sgd], 'nor is it in their totals')
  })

  test('RFD-08 the purchase refund refuses a granted Purchase, a missing reason, and nothing-paid; no money moves', async () => {
    const quinn = await member(one, 'Quinn Paid')
    const granted = await partPaid(one, quinn, { payments: ['200.00'], daysAgo: 30, status: 'paid' })
    const held = await partPaid(one, quinn, { payments: ['20.00'], daysAgo: 30 })
    const [unpaid] = await harness.db
      .insert(schema.purchases)
      .values({ tenantId: one.id, clientId: quinn.clientId, kind: 'class_package', totalSgd: '200.00' })
      .returning({ id: schema.purchases.id })
    const from = fake.callsTo('refunds.create').length

    const paidRefusal = await refundPurchase(adminAtOne, granted.purchaseId)
    assert.equal(paidRefusal.status, 400, JSON.stringify(paidRefusal.body))
    assert.equal(paidRefusal.body.error, 'purchase_not_open')
    assert.equal((await refundPurchase(adminAtOne, held.purchaseId, {})).status, 400, 'a reason is required')
    assert.equal((await refundPurchase(adminAtOne, held.purchaseId, { reason: '' })).status, 400)
    const nothing = await refundPurchase(adminAtOne, unpaid!.id)
    assert.equal(nothing.status, 400, JSON.stringify(nothing.body))
    assert.equal(nothing.body.error, 'purchase_not_refundable')

    assert.equal(fake.callsTo('refunds.create').length, from)
    assert.equal((await purchaseRow(granted.purchaseId)).status, 'paid')
    assert.equal((await purchaseRow(held.purchaseId)).status, 'open')
  })

  test('RFD-09 only this studio’s admins reach the purchases surface: members, instructors and another studio are refused', async () => {
    const ray = await member(one, 'Ray Guarded')
    const held = await partPaid(one, ray, { payments: ['25.00'], daysAgo: 30 })
    const from = fake.callsTo('refunds.create').length

    assert.equal((await get('/portal/admin/purchases/silent', ray.headers)).status, 401)
    assert.equal((await get('/portal/admin/purchases/silent', teacherAtOne.headers)).status, 403)
    assert.equal((await refundPurchase(ray, held.purchaseId)).status, 401)
    assert.equal((await refundPurchase(teacherAtOne, held.purchaseId)).status, 403)

    const elsewhere = await refundPurchase(adminAtTwo, held.purchaseId)
    assert.equal(elsewhere.status, 404, JSON.stringify(elsewhere.body))
    const crossed = { headers: { ...adminAtTwo.headers, 'X-Tenant-Slug': one.slug } }
    assert.ok([401, 403].includes((await refundPurchase(crossed, held.purchaseId)).status))
    assert.ok([401, 403].includes((await get('/portal/admin/purchases/silent', crossed.headers)).status))

    assert.equal(fake.callsTo('refunds.create').length, from)
    assert.equal((await purchaseRow(held.purchaseId)).status, 'open')
    const audit = await harness.db
      .select()
      .from(schema.auditLog)
      .where(and(eq(schema.auditLog.targetId, held.purchaseId), eq(schema.auditLog.action, 'purchase_abandoned')))
    assert.deepEqual(audit, [])
  })
})
