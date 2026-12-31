import assert from 'node:assert'
import { after, before, describe, test } from 'node:test'
import { eq, sql } from 'drizzle-orm'
import { startTestApp, integrationTestsEnabled, inTenantContext, SKIP_REASON, type TestApp } from './harness'
import { ownAccountId, type StripeFake } from './stripe-fake'

/**
 * Cancelling a Workshop refunds nobody, and its paid bookings stay refundable
 * afterwards.
 *
 * Against a real database, because the whole of the behaviour lives in two
 * queries: the member page must list a cancelled Workshop's paid bookings, or
 * the Refund action vanishes the moment the Workshop is cancelled, and the
 * refund unwind must touch them, or a refund issued afterwards would leave the
 * booking saying nothing came back.
 */

const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR

describe('refunding a cancelled Workshop', { skip: integrationTestsEnabled ? false : SKIP_REASON }, () => {
  let harness!: TestApp
  let tenantId!: string
  let fake!: StripeFake

  let schema: typeof import('../db/schema')
  let workshopPublishSvc: typeof import('../services/workshops/publish')
  let workshopDaysSvc: typeof import('../services/workshops/days')
  let workshopTiersSvc: typeof import('../services/workshops/tiers')
  let workshopCancelSvc: typeof import('../services/workshops/cancel')
  let workshopBookSvc: typeof import('../services/workshops/book')
  let refundsSvc: typeof import('../services/billing/refunds')

  let staffId!: string
  let roomId!: string
  let locationId!: string
  let workshopId!: string
  let tierId!: string
  const workshopIds: string[] = []
  const clientIds: string[] = []
  const purchaseIds: string[] = []

  // Named per run, so a run that dies before its cleanup cannot collide with
  // the next one.
  const run = Date.now().toString(36)
  const NAME_PREFIX = `wscx-${run}`
  const DOMAIN = `wscx-${run}.test`

  /** A member who paid S$120 for the Workshop's tier, through a Purchase and one card payment. */
  async function paidMember(n: number): Promise<{ clientId: string; bookingId: string; intent: string }> {
    const [client] = await harness.db
      .insert(schema.clients)
      .values({
        tenantId,
        email: `member-${n}@${DOMAIN}`,
        name: `Workshop Member ${n}`,
        phone: '+6580000000',
        authUserId: `auth_${NAME_PREFIX}_member_${n}`,
      })
      .returning()
    clientIds.push(client!.id)

    const [purchase] = await harness.db
      .insert(schema.purchases)
      .values({
        tenantId,
        clientId: client!.id,
        kind: 'workshop',
        totalSgd: '120.00',
        amountPaidSgd: '120.00',
        status: 'paid',
      })
      .returning({ id: schema.purchases.id })
    purchaseIds.push(purchase!.id)

    const intent = `pi_${NAME_PREFIX}_${n}`
    await harness.db.insert(schema.stripePayments).values({
      tenantId,
      paymentIntentId: intent,
      purchaseId: purchase!.id,
      amountSgd: '120.00',
      kind: 'workshop',
      clientId: client!.id,
      status: 'pending',
      providerAccountId: ownAccountId(harness.tenants.one),
    })

    const booked = await workshopBookSvc.bookWorkshopPaid(tenantId, {
      clientId: client!.id,
      workshopId,
      workshopTierId: tierId,
      paymentIntentId: intent,
      purchaseId: purchase!.id,
      amountSgd: '120.00',
    })
    return { clientId: client!.id, bookingId: booked.bookingId, intent }
  }

  /** Publishes a Workshop of one day and one S$120 tier, and has `paidMember` book into it. Each on a day of its own. */
  async function openWorkshop(name: string): Promise<void> {
    const workshop = await workshopPublishSvc.createWorkshop(tenantId, {
      // Not "… Retreat": the isolation suite purges every workshop named so.
      name: `${NAME_PREFIX} ${name}`,
      locationId,
      mainInstructorId: staffId,
      mainInstructorPaySgd: 100,
      createdByStaffId: staffId,
    })
    workshopId = workshop.id
    const startsAt = new Date(Date.now() + (40 + workshopIds.length) * DAY)
    workshopIds.push(workshopId)
    const day = await workshopDaysSvc.createDay(tenantId, workshopId, {
      ord: 1,
      roomId,
      startsAt,
      endsAt: new Date(startsAt.getTime() + HOUR),
      basePriceSgd: '120.00',
      capacityOnline: 10,
    })
    tierId = (
      await workshopTiersSvc.createTier(tenantId, workshopId, {
        name: `${NAME_PREFIX} Full Pass`,
        regularPriceSgd: '120.00',
        ord: 1,
        dayIds: [day.id],
      })
    ).id
  }

  const bookingRow = async (id: string) => {
    const [r] = await harness.db.select().from(schema.bookings).where(eq(schema.bookings.id, id))
    return r!
  }

  before(async () => {
    harness = await startTestApp()
    tenantId = harness.tenants.one.id
    schema = await import('../db/schema')
    workshopPublishSvc = inTenantContext(await import('../services/workshops/publish'))
    workshopDaysSvc = inTenantContext(await import('../services/workshops/days'))
    workshopTiersSvc = inTenantContext(await import('../services/workshops/tiers'))
    workshopCancelSvc = inTenantContext(await import('../services/workshops/cancel'))
    workshopBookSvc = inTenantContext(await import('../services/workshops/book'))
    refundsSvc = inTenantContext(await import('../services/billing/refunds'))
    const { installStripeFake } = await import('./stripe-fake')
    fake = installStripeFake()
    // The studio's own account — where every payment here was taken, and the
    // only account a Refund can be issued on.
    fake.ownAccount(harness.tenants.one)
    fake.reply('refunds.create', {})

    const [location] = await harness.db
      .select()
      .from(schema.locations)
      .where(eq(schema.locations.tenantId, tenantId))
    assert.ok(location)
    locationId = location.id
    const [room] = await harness.db
      .insert(schema.rooms)
      .values({ tenantId, locationId: location.id, name: `${NAME_PREFIX} Room`, capacity: 20 })
      .returning()
    roomId = room!.id

    const [staff] = await harness.db
      .insert(schema.staffUsers)
      .values({
        tenantId,
        email: `instructor@${DOMAIN}`,
        name: 'Workshop Instructor',
        role: 'instructor',
        status: 'active',
        authUserId: `auth_${NAME_PREFIX}_instructor`,
      })
      .returning()
    // Leads the Workshop, and stands in for the staff member acting on it —
    // the acting role is passed to `cancelWorkshop` on its own.
    staffId = staff!.id

    await openWorkshop('Intensive')
  })

  after(async () => {
    fake?.restore()
    if (!harness) return
    // A fixture that failed half-way leaves some of these unset; the pool is
    // closed regardless, or the run hangs on it.
    try {
      if (clientIds.length > 0) {
        const clients = sql.join(clientIds.map(id => sql`${id}::uuid`), sql`, `)
        await harness.db.execute(sql`DELETE FROM stripe_payments WHERE client_id IN (${clients})`)
        await harness.db.execute(sql`DELETE FROM bookings WHERE client_id IN (${clients})`)
        await harness.db.execute(sql`DELETE FROM receipts WHERE client_id IN (${clients})`)
        await harness.db.execute(sql`DELETE FROM purchases WHERE client_id IN (${clients})`)
      }
      for (const id of workshopIds) {
        const workshop = sql`${id}::uuid`
        await harness.db.execute(
          sql`DELETE FROM workshop_tier_days WHERE workshop_tier_id IN (SELECT id FROM workshop_tiers WHERE workshop_id = ${workshop})`,
        )
        await harness.db.execute(sql`DELETE FROM workshop_tiers WHERE workshop_id = ${workshop}`)
        await harness.db.execute(sql`DELETE FROM workshop_days WHERE workshop_id = ${workshop}`)
        await harness.db.execute(sql`DELETE FROM workshop_images WHERE workshop_id = ${workshop}`)
        await harness.db.execute(sql`DELETE FROM workshop_instructors WHERE workshop_id = ${workshop}`)
        await harness.db.execute(sql`DELETE FROM workshops WHERE id = ${workshop}`)
      }
      if (clientIds.length > 0) {
        const clients = sql.join(clientIds.map(id => sql`${id}::uuid`), sql`, `)
        await harness.db.execute(sql`DELETE FROM clients WHERE id IN (${clients})`)
      }
      if (roomId) await harness.db.execute(sql`DELETE FROM rooms WHERE id = ${roomId}::uuid`)
      if (staffId) {
        await harness.db.execute(sql`DELETE FROM audit_log WHERE actor_staff_id = ${staffId}::uuid`)
        await harness.db.execute(sql`DELETE FROM instructors WHERE staff_user_id = ${staffId}::uuid`)
        await harness.db.execute(sql`DELETE FROM staff_users WHERE id = ${staffId}::uuid`)
      }
    } finally {
      await harness.close()
    }
  })

  test('WSP-15, WSP-16 a paid booking cancelled with its Workshop is not refunded, stays refundable, and a later Refund returns the money and records it refunded', async () => {
    const refunded = await paidMember(1)
    const waiting = await paidMember(2)

    await workshopCancelSvc.cancelWorkshop(tenantId, workshopId, staffId, 'admin')

    // Cancelling the Workshop took the places and gave nobody anything back.
    for (const m of [refunded, waiting]) {
      const b = await bookingRow(m.bookingId)
      assert.equal(b.state, 'cancelled')
      assert.equal(b.refundOutcome, 'n_a')
    }
    assert.deepEqual(fake.callsTo('refunds.create'), [], 'cancelling a Workshop refunds nobody automatically')

    // The member page still offers the Refund.
    const [listed] = await refundsSvc.listWorkshopPurchases(tenantId, refunded.clientId)
    assert.equal(listed?.bookingId, refunded.bookingId)
    assert.equal(listed?.cancelled, true)
    assert.equal(listed?.refundable, true)
    const cancelledAt = (await bookingRow(refunded.bookingId)).cancelledAt

    await refundsSvc.issueWorkshopRefund({
      tenantId,
      clientId: refunded.clientId,
      bookingId: refunded.bookingId,
      reason: 'the workshop was cancelled',
      actorStaffId: staffId,
    })
    assert.deepEqual(
      fake.callsTo('refunds.create').map(call => (call.args[0] as { payment_intent: string }).payment_intent),
      [refunded.intent],
    )

    // The provider's `charge.refunded` does the rest.
    await refundsSvc.unwindRefund(refunded.intent)

    const after = await bookingRow(refunded.bookingId)
    assert.equal(after.state, 'cancelled')
    assert.equal(after.refundOutcome, 'stripe_refunded', 'the booking records that its money came back')
    assert.equal(after.cancelledAt?.getTime(), cancelledAt?.getTime(), 'it was cancelled when its Workshop was')
    const [purchase] = await harness.db
      .select()
      .from(schema.purchases)
      .where(eq(schema.purchases.id, after.purchaseId!))
    assert.equal(purchase?.status, 'refunded')
    assert.deepEqual(
      await refundsSvc.listWorkshopPurchases(tenantId, refunded.clientId),
      [],
      'a refunded booking has nothing left to refund',
    )

    // The member nobody has refunded yet is untouched, and still refundable.
    assert.equal((await bookingRow(waiting.bookingId)).refundOutcome, 'n_a')
    const [stillListed] = await refundsSvc.listWorkshopPurchases(tenantId, waiting.clientId)
    assert.equal(stillListed?.bookingId, waiting.bookingId)
    assert.equal(stillListed?.refundable, true)
  })

  test('RFD-76 a workshop refund the member’s bank could not take puts the place back on their page, to be refunded once more and no more than once', async () => {
    // One still on: nobody can be booked into the one cancelled above.
    await openWorkshop('Second Intensive')
    const m = await paidMember(3)
    const refund = () =>
      refundsSvc.issueWorkshopRefund({ tenantId, clientId: m.clientId, bookingId: m.bookingId, reason: 'cannot come', actorStaffId: staffId })
    const listed = () => refundsSvc.listWorkshopPurchases(tenantId, m.clientId)
    const asks = () =>
      fake.callsTo('refunds.create').filter(call => (call.args[0] as { payment_intent: string }).payment_intent === m.intent)

    await refund()
    await refundsSvc.unwindRefund(m.intent, tenantId, new Date(Date.now() - 2 * HOUR))
    assert.deepEqual(await listed(), [])

    const { recordFailedRefund } = await import('../services/billing/failed-refunds')
    const failed = { id: `re_${NAME_PREFIX}`, status: 'failed', amount: 12_000, payment_intent: m.intent }
    await recordFailedRefund(failed as unknown as Parameters<typeof recordFailedRefund>[0], tenantId, new Date(Date.now() - HOUR))
    const [again] = await listed()
    assert.deepEqual(
      [again?.bookingId, again?.cancelled, again?.refundable, again?.refundAmountSgd, again?.progress],
      [m.bookingId, true, true, '120.00', 'none'],
    )
    assert.equal(again?.refunded, false, 'the studio holds the money again')

    await refund()
    await assert.rejects(refund(), { message: 'refund_processing' })
    const keys = asks().map(call => (call.args[1] as { idempotencyKey: string }).idempotencyKey)
    assert.equal(keys.length, 2, 'the third press reached nobody')
    assert.notEqual(keys[0], keys[1], 'a new refund, not the failed one replayed')

    await refundsSvc.unwindRefund(m.intent, tenantId, new Date())
    assert.deepEqual(await listed(), [])
    await assert.rejects(refund(), { message: 'already_refunded' })
    assert.equal(asks().length, 2)
  })

  test('RFD-89 a workshop refunded after the member attended, or was a no-show, keeps the place, and the customer page is told so before and that it is refunded after', async () => {
    await openWorkshop('Third Intensive')
    for (const [n, checkInState] of [[4, 'attended'], [5, 'no_show']] as const) {
      const m = await paidMember(n)
      const listed = async () => (await refundsSvc.listWorkshopPurchases(tenantId, m.clientId))[0]
      const before = await listed()
      assert.deepEqual([before?.placeKept, before?.refunded], [false, false], 'not checked in yet: a Refund cancels it')

      await harness.db.update(schema.bookings).set({ checkInState }).where(eq(schema.bookings.id, m.bookingId))
      const used = await listed()
      assert.deepEqual([used?.placeKept, used?.refunded, used?.refundable], [true, false, true], checkInState)

      await refundsSvc.issueWorkshopRefund({ tenantId, clientId: m.clientId, bookingId: m.bookingId, reason: 'goodwill', actorStaffId: staffId })
      assert.equal((await listed())?.refunded, false, 'asked for, not back yet')
      await refundsSvc.unwindRefund(m.intent, tenantId, new Date(Date.now() - 2 * HOUR))

      assert.equal((await bookingRow(m.bookingId)).state, 'confirmed', `${checkInState}: the place stands`)
      const after = await listed()
      assert.deepEqual(
        [after?.bookingId, after?.placeKept, after?.refunded, after?.refundable, after?.cancelled],
        [m.bookingId, true, true, false, false],
        checkInState,
      )

      const { recordFailedRefund } = await import('../services/billing/failed-refunds')
      const failed = { id: `re_${NAME_PREFIX}_${n}`, status: 'failed', amount: 12_000, payment_intent: m.intent }
      await recordFailedRefund(failed as unknown as Parameters<typeof recordFailedRefund>[0], tenantId, new Date(Date.now() - HOUR))
      const failedBack = await listed()
      assert.deepEqual(
        [failedBack?.placeKept, failedBack?.refunded, failedBack?.refundable],
        [true, false, true],
        `${checkInState}: the refund failed, so it is not marked refunded and can be refunded again`,
      )
    }
  })
})
