import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, afterEach, before, describe, test } from 'node:test'
import { and, eq, sql } from 'drizzle-orm'
import { integrationTestsEnabled, inTenantContext, SKIP_REASON, startTestApp, type TestApp } from './harness'
import { billed } from './billing-details-fixture'
import { inFlightTogether } from './in-flight'
import { memberFixtures, type Staff } from './member-fixtures'
import { ownAccountId, type StripeFake } from './stripe-fake'

/**
 * From the moment staff press Refund, the package pays for nothing new.
 *
 * The provider's `charge.refunded` is what Voids a package, and it lands after
 * the press: seconds later, or much longer. In between the package is still
 * live, so every path that picks or debits a payer is asked here, over real
 * HTTP, with the Refund pressed through the portal's own route.
 */

const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR
const FLAG = 'waitlist_enabled'
const REFUSAL = 'package_refund_in_progress'

describe('a package being refunded pays for nothing new', { skip: integrationTestsEnabled ? false : SKIP_REASON }, () => {
  let harness!: TestApp
  let schema!: typeof import('../db/schema')
  let refundsSvc!: typeof import('../services/billing/refunds')
  let stripe!: StripeFake
  let fixtures!: ReturnType<typeof memberFixtures>
  let tenant!: TestApp['tenants']['one']
  let admin!: Staff
  let coach!: Staff
  let place!: { locationId: string; roomId: string }
  let entityId!: string
  let classTypeId!: string
  let bundleSource!: string
  let ptSource!: Record<'1on1' | '2on1', string>

  type Member = Awaited<ReturnType<typeof fixtures.memberAt>>
  type Kind = 'credit_bundle' | 'unlimited' | '1on1' | '2on1'

  const run = Date.now().toString(36)
  const DOMAIN = `rbs-${run}.test`

  /* ── fixtures ───────────────────────────────────────────────────────── */

  let members = 0
  const member = (): Promise<Member> => fixtures.memberAt(tenant, admin.headers, fixtures.at(`member-${members++}`))

  /** A running package bought through a Purchase paid by one payment per amount. The sooner it ends, the sooner it pays. */
  async function bought(
    who: Member,
    kind: Kind = 'credit_bundle',
    opts: { payments?: string[]; endsInDays?: number } = {},
  ): Promise<{ id: string; purchaseId: string; intents: string[] }> {
    const amounts = opts.payments ?? ['100.00']
    const total = amounts.reduce((sum, a) => sum + Number(a), 0).toFixed(2)
    const pt = kind === '1on1' || kind === '2on1'
    const saleKind = pt ? 'pt_package' : 'class_package'
    const purchase = await fixtures.insertRow('purchases', tenant.id, {
      client_id: who.clientId,
      kind: saleKind,
      total_sgd: total,
      amount_paid_sgd: total,
      status: 'paid',
    })
    const intents = amounts.map(() => `pi_${randomUUID()}`)
    for (const [i, amount] of amounts.entries()) {
      await payment(who, purchase.id as string, intents[i]!, amount, saleKind)
    }
    const row = await fixtures.insertRow('client_packages', tenant.id, {
      client_id: who.clientId,
      kind: pt ? 'pt' : kind,
      source_class_package_id: kind === 'credit_bundle' ? bundleSource : null,
      source_pt_package_id: pt ? ptSource[kind] : null,
      location_id: kind === 'unlimited' ? place.locationId : null,
      duration_months: kind === 'unlimited' ? 3 : null,
      validity_days: kind === 'unlimited' ? null : 90,
      credits_or_sessions_remaining: kind === 'unlimited' ? null : 10,
      expires_at: new Date(Date.now() + (opts.endsInDays ?? 40) * DAY).toISOString(),
      active: true,
      amount_paid_sgd: total,
      list_price_sgd: total,
      purchase_id: purchase.id,
    })
    return { id: row.id as string, purchaseId: purchase.id as string, intents }
  }

  const payment = (who: Member, purchaseId: string, intent: string, amount: string, kind = 'class_package') =>
    fixtures.insertRow('stripe_payments', tenant.id, {
      payment_intent_id: intent,
      purchase_id: purchaseId,
      amount_sgd: amount,
      kind,
      client_id: who.clientId,
      status: 'succeeded',
      provider: 'stripe',
      provider_account_id: ownAccountId(tenant),
    })

  // Each class and session takes two hours of its own, from three days out.
  let slots = 0
  const nextSlot = () => new Date(Date.now() + 3 * DAY + slots++ * 2 * HOUR)

  async function addClass(capacity: { online?: number; waitlist?: number } = {}): Promise<string> {
    const startsAt = nextSlot()
    const row = await fixtures.insertRow('classes', tenant.id, {
      class_type_id: classTypeId,
      main_instructor_id: coach.row.id,
      location_id: place.locationId,
      room_id: place.roomId,
      starts_at: startsAt.toISOString(),
      ends_at: new Date(startsAt.getTime() + HOUR).toISOString(),
      capacity_online: capacity.online ?? 10,
      capacity_waitlist: capacity.waitlist ?? 0,
      credit_cost: 1,
      lifecycle: 'active',
    })
    return row.id as string
  }

  /* ── requests ───────────────────────────────────────────────────────── */

  async function call(method: string, headers: Record<string, string>, path: string, body?: unknown) {
    const res = await harness.app.request(`/api/v1${path}`, {
      method,
      headers: { ...headers, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    const text = await res.text()
    return { status: res.status, body: (text ? JSON.parse(text) : {}) as Record<string, any> }
  }
  type Reply = Awaited<ReturnType<typeof call>>

  function expect(res: Reply, status: number, error?: string): Record<string, any> {
    assert.equal(res.status, status, JSON.stringify(res.body))
    if (error) assert.equal(res.body.error, error)
    return res.body
  }

  const book = (who: Member, classId: string, packageId?: string) =>
    call('POST', who.headers, '/me/bookings/class', { class_id: classId, ...(packageId ? { client_package_id: packageId } : {}) })
  const staffBook = (who: Member, classId: string, packageId?: string) =>
    call('POST', admin.headers, `/portal/admin/schedule/classes/${classId}/bookings`, {
      client_id: who.clientId,
      ...(packageId ? { client_package_id: packageId } : {}),
    })
  const cancel = (who: Member, bookingId: string) => call('DELETE', who.headers, `/me/bookings/${bookingId}`)
  const joinLine = (who: Member, classId: string) => call('POST', who.headers, `/me/waitlist/classes/${classId}`)
  const pressRefund = (who: Member, packageId: string) =>
    call('POST', admin.headers, `/portal/admin/clients/${who.clientId}/packages/${packageId}/refund`, { reason: 'asked' })

  const requestPt = (who: Member, packageId: string, sessionType: '1on1' | '2on1' = '1on1') =>
    call('POST', who.headers, '/me/pt-sessions/request', {
      classTypeId,
      locationId: place.locationId,
      sessionType,
      clientPackageId: packageId,
      slots: [{ proposedDate: new Date(Date.now() + 5 * DAY).toISOString().slice(0, 10), startTime: '09:00' }],
    })
  function session() {
    const startsAt = nextSlot()
    return {
      location_id: place.locationId,
      room_id: place.roomId,
      instructor_id: coach.row.id,
      starts_at: startsAt.toISOString(),
      ends_at: new Date(startsAt.getTime() + HOUR).toISOString(),
      instructor_pay_sgd: 60,
    }
  }
  const schedulePt = (requestId: string) =>
    call('POST', admin.headers, `/portal/admin/pt-sessions/${requestId}/schedule`, session())
  const manualPt = (who: Member, packageId?: string) =>
    call('POST', admin.headers, '/portal/admin/pt-sessions/manual', {
      ...session(),
      session_type: '1on1',
      members: [{ client_id: who.clientId, ...(packageId ? { client_package_id: packageId } : {}) }],
    })

  /* ── state ──────────────────────────────────────────────────────────── */

  const pkg = async (id: string) => {
    const [row] = await harness.db.select().from(schema.clientPackages).where(eq(schema.clientPackages.id, id))
    assert.ok(row)
    return row
  }
  const left = async (id: string) => (await pkg(id)).creditsOrSessionsRemaining
  const seatsOf = (who: Member, classId: string) =>
    harness.db
      .select()
      .from(schema.bookings)
      .where(
        and(
          eq(schema.bookings.clientId, who.clientId),
          eq(schema.bookings.classId, classId),
          eq(schema.bookings.state, 'confirmed'),
        ),
      )
  const paidBy = async (res: Reply) => expect(res, 201).paid_with.client_package_id as string

  before(async () => {
    harness = await startTestApp()
    schema = await import('../db/schema')
    refundsSvc = inTenantContext(await import('../services/billing/refunds'))
    tenant = harness.tenants.one
    fixtures = memberFixtures(harness, schema, DOMAIN)
    const { installStripeFake } = await import('./stripe-fake')
    stripe = installStripeFake()
    stripe.ownAccount(tenant)
    stripe.reply('refunds.create', {})

    admin = await fixtures.staffAt(tenant, fixtures.at('admin'), 'admin')
    coach = await fixtures.staffAt(tenant, fixtures.at('coach'), 'instructor')
    await fixtures.insertRow('instructors', tenant.id, { staff_user_id: coach.row.id, permissions: '{schedule_classes,take_pt_bookings,manage_rosters}' })
    const location = await fixtures.insertRow('locations', tenant.id, { name: `Refund premises ${run}` })
    const room = await fixtures.insertRow('rooms', tenant.id, { location_id: location.id, name: `Refund room ${run}` })
    place = { locationId: location.id as string, roomId: room.id as string }
    const [entity] = await harness.db.select().from(schema.entities).where(eq(schema.entities.tenantId, tenant.id)).limit(1)
    entityId = entity!.id
    classTypeId = (await fixtures.insertRow('class_types', tenant.id, { name: `Refund type ${run}`, entity_id: entityId })).id as string
    bundleSource = (await fixtures.insertRow('class_packages', tenant.id, { name: `Refund bundle ${run}`, entity_id: entityId })).id as string
    const ptSourceOf = async (type: '1on1' | '2on1') =>
      (
        await fixtures.insertRow('pt_packages', tenant.id, {
          name: `Refund PT ${type} ${run}`,
          entity_id: entityId,
          session_type: type,
          num_sessions: 10,
          validity_days: 90,
        })
      ).id as string
    ptSource = { '1on1': await ptSourceOf('1on1'), '2on1': await ptSourceOf('2on1') }
    expect(await call('PATCH', admin.headers, `/portal/admin/feature-flags/${FLAG}`, { enabled: true }), 200)
  })

  afterEach(() => {
    harness.clock.reset()
    stripe.reply('refunds.create', {})
  })

  after(async () => {
    stripe?.restore()
    if (!harness) return
    if (admin) {
      await call('PATCH', admin.headers, `/portal/admin/feature-flags/${FLAG}`, { enabled: false })
      await harness.db.execute(sql`DELETE FROM feature_flags WHERE key = ${FLAG} AND updated_by_staff_id = ${admin.row.id}`)
    }
    // A request and its session point at each other; the cleanup below cannot untie that.
    await harness.db.execute(sql`
      UPDATE pt_requests SET scheduled_pt_session_id = NULL
      WHERE client_id IN (SELECT id FROM clients WHERE email LIKE ${`%@${DOMAIN}`})`)
    await fixtures.cleanup()
    await harness.close()
  })

  /* ── classes ────────────────────────────────────────────────────────── */

  test('RFD-43 once staff press Refund the member cannot book on the package, credits or Unlimited, and is told why; a booking already made still cancels with its credit back', async () => {
    const who = await member()
    const bundle = await bought(who)
    const standing = expect(await book(who, await addClass()), 201)
    assert.equal(await left(bundle.id), 9)

    expect(await pressRefund(who, bundle.id), 200)

    const classId = await addClass()
    expect(await book(who, classId), 409, REFUSAL)
    expect(await book(who, classId, bundle.id), 409, REFUSAL)
    assert.equal((await seatsOf(who, classId)).length, 0)
    assert.equal(await left(bundle.id), 9, 'nothing is debited')

    const sheet = expect(await call('GET', who.headers, `/me/classes/${classId}`), 200)
    assert.equal(sheet.default_client_package_id, null)
    assert.deepEqual(sheet.my_packages.map((p: any) => [p.id, p.eligible, p.reason]), [[bundle.id, false, REFUSAL]])
    const wallet = expect(await call('GET', who.headers, '/me/packages'), 200)
    assert.deepEqual(wallet.client_packages.map((p: any) => [p.id, p.active, p.refund_in_progress]), [[bundle.id, true, true]])

    const cancelled = expect(await cancel(who, standing.booking_id), 200)
    assert.equal(cancelled.refund_outcome, 'credit_returned')
    assert.equal(await left(bundle.id), 10)

    // An Unlimited Plan has no debit to refuse, so the choice itself must.
    const planned = await member()
    const plan = await bought(planned, 'unlimited')
    expect(await pressRefund(planned, plan.id), 200)
    expect(await book(planned, classId), 409, REFUSAL)
  })

  test('RFD-44 with one package being refunded, another of the member’s pays by default', async () => {
    const who = await member()
    const going = await bought(who, 'credit_bundle', { endsInDays: 20 })
    const other = await bought(who, 'credit_bundle', { endsInDays: 40 })
    assert.equal(await paidBy(await book(who, await addClass())), going.id, 'the soonest-ending one pays until Refund is pressed')

    expect(await pressRefund(who, going.id), 200)

    assert.equal(await paidBy(await book(who, await addClass())), other.id)
    assert.equal(await paidBy(await staffBook(who, await addClass())), other.id)
    assert.equal(await left(going.id), 9)
    assert.equal(await left(other.id), 8)
  })

  test('RFD-45 staff cannot book a member on a package being refunded, named or not, and their package list says why', async () => {
    const who = await member()
    const bundle = await bought(who)
    expect(await pressRefund(who, bundle.id), 200)
    const classId = await addClass()

    expect(await staffBook(who, classId), 409, REFUSAL)
    expect(await staffBook(who, classId, bundle.id), 409, REFUSAL)
    assert.equal((await seatsOf(who, classId)).length, 0)
    assert.equal(await left(bundle.id), 10)

    const list = expect(
      await call('GET', admin.headers, `/portal/admin/schedule/classes/${classId}/packages?client_id=${who.clientId}`),
      200,
    )
    assert.deepEqual(list.packages.map((p: any) => [p.id, p.eligible, p.reason]), [[bundle.id, false, REFUSAL]])
  })

  test('RFD-46 a promotion passes over a waiting member whose package is being refunded, who keeps their place, and a new join on such a package is refused', async () => {
    const classId = await addClass({ online: 1, waitlist: 3 })
    const seated = await member()
    await bought(seated)
    const seat = expect(await book(seated, classId), 201)
    const first = await member()
    const firstPackage = await bought(first)
    const second = await member()
    const secondPackage = await bought(second)
    const entry = expect(await joinLine(first, classId), 201)
    expect(await joinLine(second, classId), 201)

    expect(await pressRefund(first, firstPackage.id), 200)
    expect(await cancel(seated, seat.booking_id), 200)

    assert.equal((await seatsOf(first, classId)).length, 0)
    assert.equal(await left(firstPackage.id), 10)
    assert.equal((await seatsOf(second, classId)).length, 1)
    assert.equal(await left(secondPackage.id), 9)
    const [row] = await harness.db.select().from(schema.waitlistEntries).where(eq(schema.waitlistEntries.id, entry.entry_id))
    assert.equal(row!.status, 'waiting')

    const late = await member()
    const latePackage = await bought(late)
    expect(await pressRefund(late, latePackage.id), 200)
    expect(await joinLine(late, classId), 409, REFUSAL)
  })

  /* ── private sessions ───────────────────────────────────────────────── */

  test('RFD-47 a PT package being refunded pays for no request, no scheduling, no manual seat and no change to two people; cancelling what it already paid for returns the sessions', async () => {
    const who = await member()
    const pt = await bought(who, '1on1')
    const waiting = expect(await requestPt(who, pt.id), 201).pt_request_id as string
    const scheduledRequest = expect(await requestPt(who, pt.id), 201).pt_request_id as string
    const sessionId = expect(await schedulePt(scheduledRequest), 201).pt_request.session.id as string
    assert.equal(await left(pt.id), 8)

    expect(await pressRefund(who, pt.id), 200)

    expect(await requestPt(who, pt.id), 409, REFUSAL)
    const refused = expect(await schedulePt(waiting), 409, REFUSAL)
    assert.match(refused.message, /being refunded/)
    expect(await manualPt(who), 409, REFUSAL)
    expect(await manualPt(who, pt.id), 409, REFUSAL)
    const partner = await member()
    expect(
      await call('PATCH', admin.headers, `/portal/admin/pt-sessions/sessions/${sessionId}`, {
        session_type: '2on1',
        co_client_id: partner.clientId,
      }),
      409,
      REFUSAL,
    )
    assert.equal(await left(pt.id), 8, 'nothing more is debited')
    const requests = await harness.db.select().from(schema.ptRequests).where(eq(schema.ptRequests.clientId, who.clientId))
    assert.deepEqual(requests.map(r => r.status).sort(), ['pending', 'scheduled'], 'and nothing new is left behind')

    const candidates = expect(
      await call(
        'GET',
        admin.headers,
        `/portal/admin/pt-sessions/seat-candidates?client_id=${who.clientId}&session_type=1on1&instructor_id=${coach.row.id}`,
      ),
      200,
    )
    assert.equal(candidates.default_client_package_id, null)
    assert.deepEqual(candidates.packages.map((p: any) => [p.id, p.eligible, p.reason]), [[pt.id, false, REFUSAL]])

    for (const id of [waiting, scheduledRequest]) {
      expect(await call('POST', admin.headers, `/portal/admin/pt-sessions/${id}/cancel`), 200)
    }
    assert.equal(await left(pt.id), 10)

    // Another package of theirs pays for the seat instead.
    const other = await bought(who, '1on1', { endsInDays: 60 })
    expect(await manualPt(who), 201)
    assert.equal(await left(other.id), 9)
    assert.equal(await left(pt.id), 10)
  })

  /* ── when it stops, and when it never starts ────────────────────────── */

  test('RFD-48 a Refund the provider never confirmed stops blocking the package a day after it was asked for', async () => {
    const who = await member()
    const bundle = await bought(who)
    expect(await pressRefund(who, bundle.id), 200)
    const asked = Date.now()

    harness.clock.set(new Date(asked + DAY - 2 * 60 * 1000))
    expect(await book(who, await addClass()), 409, REFUSAL)
    harness.clock.set(new Date(asked + DAY + 2 * 60 * 1000))
    assert.equal(await paidBy(await book(who, await addClass())), bundle.id)
  })

  test('RFD-49 a Refund that stopped part-way keeps the package blocked, a day later too, until staff finish it and it is Voided', async () => {
    const who = await member()
    const bundle = await bought(who, 'credit_bundle', { payments: ['100.00', '50.00'] })
    let asks = 0
    stripe.reply('refunds.create', () => {
      asks += 1
      if (asks === 2) throw new Error('card_declined')
      return {}
    })
    expect(await pressRefund(who, bundle.id), 200)
    expect(await book(who, await addClass()), 409, REFUSAL)

    await refundsSvc.unwindRefund(bundle.intents[0]!, tenant.id)
    expect(await book(who, await addClass()), 409, REFUSAL)
    harness.clock.set(new Date(Date.now() + DAY + HOUR))
    expect(await book(who, await addClass()), 409, REFUSAL)
    harness.clock.reset()

    stripe.reply('refunds.create', {})
    expect(await pressRefund(who, bundle.id), 200)
    await refundsSvc.unwindRefund(bundle.intents[1]!, tenant.id)
    assert.equal((await pkg(bundle.id)).active, false)
    // Voided, it is not one of their packages any more.
    expect(await book(who, await addClass()), 409, 'insufficient_credits')
  })

  test('RFD-50 a payment returned from the provider’s dashboard with no Refund asked here, and a Refund of the plan’s own later Add-On, leave the package paying', async () => {
    const who = await member()
    const bundle = await bought(who, 'credit_bundle', { payments: ['100.00', '50.00'] })
    await refundsSvc.unwindRefund(bundle.intents[0]!, tenant.id)
    assert.equal(await paidBy(await book(who, await addClass())), bundle.id)

    const planned = await member()
    const plan = await bought(planned, 'unlimited')
    const addOn = await fixtures.insertRow('purchases', tenant.id, {
      client_id: planned.clientId,
      kind: 'cross_location_add_on',
      total_sgd: '60.00',
      amount_paid_sgd: '60.00',
      status: 'paid',
    })
    const intent = `pi_${randomUUID()}`
    const row = await payment(planned, addOn.id as string, intent, '60.00')
    await harness.db
      .update(schema.stripePayments)
      .set({ clientPackageId: plan.id, refundRequestedAt: new Date() })
      .where(eq(schema.stripePayments.id, row.id as string))
    assert.equal(await paidBy(await book(planned, await addClass())), plan.id)
  })

  test('RFD-53 an Add-On is neither priced nor sold for a plan being refunded', async () => {
    const who = await member()
    const plan = await bought(who, 'unlimited')
    const quote = () => call('POST', who.headers, '/me/checkout/cross-location/quote', { client_package_id: plan.id })
    expect(await quote(), 200)

    expect(await pressRefund(who, plan.id), 200)
    expect(await quote(), 409, REFUSAL)
    expect(
      await call('POST', who.headers, '/me/checkout/cross-location', await billed(harness.app, who.headers, { client_package_id: plan.id })),
      409,
      REFUSAL,
    )
  })

  test('RFD-51 a booking already waiting on the package when the Refund is recorded sees it, and is refused', async () => {
    const who = await member()
    const bundle = await bought(who)
    const classId = await addClass()

    const [res] = await inFlightTogether(harness.db, sql`SELECT id FROM client_packages WHERE id = ${bundle.id}`, [
      async holder => {
        await holder
          .update(schema.stripePayments)
          .set({ refundRequestedAt: new Date() })
          .where(eq(schema.stripePayments.paymentIntentId, bundle.intents[0]!))
        return book(who, classId)
      },
    ])
    expect(res!, 409, REFUSAL)
    assert.equal((await seatsOf(who, classId)).length, 0)
    assert.equal(await left(bundle.id), 10)
  })
})
