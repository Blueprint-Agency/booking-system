import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { after, before, describe, test } from 'node:test'
import { and, eq, sql } from 'drizzle-orm'
import postgres from 'postgres'
import { TEST_DATABASE_URL } from './environment'
import { integrationTestsEnabled, inTenantContext, SKIP_REASON, startTestApp, type TestApp } from './harness'
import { memberFixtures, type Staff, type Tenant } from './member-fixtures'

const COLUMNS_MIGRATION = path.resolve(process.cwd(), 'src/db/migrations/0163_finance_as_sold.sql')
const MIGRATION = path.resolve(process.cwd(), 'src/db/migrations/0164_finance_as_sold_backfill.sql')

/**
 * The rows as they stood before 0163, and what Finance reads of them once 0164
 * has run. Each plan is sold on day 0 at S$300; the days after are the days staff
 * and the member did what they did.
 */
describe('migration 0164: what was sold, read back from what is on record', { skip: integrationTestsEnabled ? false : SKIP_REASON }, () => {
  const run = Date.now().toString(36) + Math.floor(Math.random() * 1e4).toString(36)
  const DAY = 86_400_000
  /** The late 2010s, clear of the scenarios in finance-as-sold.test.ts. */
  const BASE = Date.UTC(2016, 0, 1) + Math.floor(Math.random() * 600) * DAY
  const on = (day: number) => new Date(BASE + day * DAY)
  const PERIOD = { from: on(-1), to: on(200) }

  let harness!: TestApp
  let schema!: typeof import('../db/schema')
  let fixtures!: ReturnType<typeof memberFixtures>
  let finance!: typeof import('../services/finance/list')
  let one!: Tenant
  let admin!: Staff
  let who!: { clientId: string }
  let here!: string
  let there!: string

  type Over = Record<string, unknown>
  const sale = async (kind: string, total: string, day: number, over: Over = {}) =>
    (
      await fixtures.insertRow('purchases', one.id, {
        client_id: who.clientId,
        kind,
        total_sgd: total,
        amount_paid_sgd: total,
        status: 'paid',
        settled_at: on(day).toISOString(),
        created_at: on(day).toISOString(),
        ...over,
      })
    ).id as string
  const payment = (purchaseId: string, amount: string, day: number, over: Over = {}) =>
    fixtures.insertRow('stripe_payments', one.id, {
      purchase_id: purchaseId,
      amount_sgd: amount,
      kind: 'class_package',
      client_id: who.clientId,
      status: 'succeeded',
      method: 'card',
      created_at: on(day).toISOString(),
      ...over,
    })
  /** A plan whose Add-On column says `now`, sold with one at `withPlan`. */
  const plan = async (now: string | null, { withPlan, bare = false, ...over }: { withPlan?: string; bare?: boolean } & Over = {}) => {
    const total = (300 + Number(withPlan ?? 0)).toFixed(2)
    const purchaseId = await sale('class_package', total, 0, {
      metadata: JSON.stringify(bare ? {} : { cross_location_sgd: withPlan ?? '' }),
    })
    await payment(purchaseId, total, 0)
    const { id } = await fixtures.insertRow('client_packages', one.id, {
      client_id: who.clientId,
      kind: 'unlimited',
      location_id: here,
      duration_months: 3,
      validity_days: null,
      cross_location_paid_sgd: now,
      purchase_id: purchaseId,
      purchased_at: on(0).toISOString(),
      amount_paid_sgd: '300.00',
      list_price_sgd: '300.00',
      ...over,
    })
    return id as string
  }
  const ownSale = async (planId: string, amount: string, day: number, refundedOn?: number) => {
    const id = await sale('cross_location_add_on', amount, day, refundedOn ? { status: 'refunded', amount_paid_sgd: '0.00' } : {})
    await payment(id, amount, day, {
      client_package_id: planId,
      ...(refundedOn ? { status: 'refunded', refunded_at: on(refundedOn).toISOString() } : {}),
    })
    return id
  }
  const adjusted = (planId: string, day: number, reason: string) =>
    fixtures.insertRow('manual_adjustments', one.id, {
      client_id: who.clientId,
      client_package_id: planId,
      delta: 0,
      reason,
      acted_by_staff_id: admin.row.id,
      created_at: on(day).toISOString(),
    })
  const attached = (planId: string, day: number, sgd: string) => adjusted(planId, day, `Cross-Location Add-On added at $${sgd}: Counter`)
  const removed = (planId: string, day: number) => adjusted(planId, day, 'Cross-Location Add-On removed: Counter')

  const migrate = async () => {
    for (const statement of readFileSync(MIGRATION, 'utf8').split('--> statement-breakpoint')) {
      await harness.db.execute(sql.raw(statement))
    }
  }
  const lines = async () => (await finance.getFinance(one.id, PERIOD)).rows
  /** A plan's Add-On rows: the day, the amount, how it was paid. */
  const addOns = async (planId: string) => {
    const paid = await harness.db.select().from(schema.stripePayments).where(eq(schema.stripePayments.clientPackageId, planId))
    const ids = new Set([planId, ...paid.map(p => p.purchaseId)])
    return (await lines())
      .filter(r => r.type === 'addon' && ids.has(r.id))
      .map(r => [Math.round((Date.parse(r.occurred_at) - BASE) / DAY), r.paid_sgd, r.method_label])
      .sort((a, b) => Number(a[0]) - Number(b[0]))
  }
  const planRow = async (id: string) =>
    (await harness.db.select().from(schema.clientPackages).where(eq(schema.clientPackages.id, id)))[0]!

  before(async () => {
    harness = await startTestApp()
    schema = await import('../db/schema')
    finance = inTenantContext(await import('../services/finance/list'))
    fixtures = memberFixtures(harness, schema, `as-sold-migration-${run}.test`)
    one = harness.tenants.one
    admin = await fixtures.staffAt(one, fixtures.at('admin'), 'admin')
    who = await fixtures.memberAt(one, admin.headers, fixtures.at('member'))
    here = (await fixtures.insertRow('locations', one.id, { name: `Here to ${run}` })).id as string
    there = (await fixtures.insertRow('locations', one.id, { name: `There ${run}` })).id as string
  })

  after(async () => {
    if (!harness) return
    // What the migration recorded for this file's plans, which no fixture made.
    await harness.db.execute(sql`DELETE FROM stripe_payments WHERE client_id = ${who.clientId} AND provider = 'manual'`)
    await harness.db.execute(sql`DELETE FROM purchases WHERE client_id = ${who.clientId} AND source_sale_id IS NOT NULL`)
    await fixtures.cleanup()
    await harness.close()
  })

  test('FIN-94 the migration puts back what later edits had taken from past months, leaves every other figure alone, and a second run changes nothing', async () => {
    // Untouched since it was sold, and one whose amount staff put right.
    const kept = await plan('60.00', { withPlan: '60.00' })
    const corrected = await plan('50.00', { withPlan: '60.00' })
    await attached(corrected, 10, '50.00')
    // Sold with the plan and taken off; one with nothing but its totals left to say so.
    const takenOff = await plan(null, { withPlan: '60.00' })
    await removed(takenOff, 40)
    const bare = await plan(null, { withPlan: '60.00', bare: true })
    // Attached by staff: later, on a gift, and one attached by mistake and removed.
    const later = await plan('45.00')
    await attached(later, 40, '40.00')
    await attached(later, 41, '45.00')
    const gift = await plan('60.00', { withPlan: '0.00', complimentary: true, amount_paid_sgd: '0.00' })
    await attached(gift, 40, '60.00')
    const mistake = await plan(null)
    await attached(mistake, 40, '40.00')
    await removed(mistake, 41)
    // With nothing to date it by.
    const undated = await plan('35.00')
    // The member's own, then staff's over it, and one staff corrected and took off.
    const twice = await plan('40.00')
    await ownSale(twice, '100.00', 20)
    await removed(twice, 39)
    await attached(twice, 40, '40.00')
    const ownCorrected = await plan(null)
    await ownSale(ownCorrected, '100.00', 20)
    await attached(ownCorrected, 21, '90.00')
    await removed(ownCorrected, 22)
    const refundedThenAttached = await plan('40.00')
    await ownSale(refundedThenAttached, '100.00', 20, 25)
    await attached(refundedThenAttached, 40, '40.00')
    // Moved twice, with an Add-On sold between the moves.
    const moved = await plan(null, { location_id: here })
    await adjusted(moved, 30, `Home Location changed from Here to ${run} to There ${run}: Wrong studio`)
    const betweenMoves = await ownSale(moved, '20.00', 35)
    await adjusted(moved, 50, `Home Location changed from There ${run} to Here to ${run}: Back`)
    // Corporate: named by its request, by its metadata, and by its line alone.
    const corporate = await fixtures.insertRow('corporate_packages', one.id, { name: `Offsite ${run}`, created_by_staff_id: admin.row.id })
    const byRequest = await sale('corporate_package', '0.00', 5)
    await fixtures.insertRow('corporate_requests', one.id, { client_id: who.clientId, corporate_package_id: corporate.id, purchase_id: byRequest })
    const byMetadata = await sale('corporate_package', '0.00', 5, { metadata: JSON.stringify({ package_id: corporate.id }) })
    const byLine = await sale('corporate_package', '0.00', 5, {
      client_id: null,
      metadata: '{}',
      lines: JSON.stringify([{ description: `Offsite ${run}` }]),
    })

    const check = async () => {
      assert.deepEqual(await addOns(kept), [[0, 60, 'Card']])
      assert.deepEqual(await addOns(corrected), [[0, 50, 'Card']])
      assert.deepEqual(await addOns(takenOff), [[0, 60, 'Card']])
      assert.deepEqual(await addOns(bare), [[0, 60, 'Card']])
      assert.deepEqual(await addOns(later), [[40, 45, null]], 'on the day it was recorded, and no method made up')
      assert.deepEqual(await addOns(gift), [[0, 0, 'Gift'], [40, 60, null]])
      assert.deepEqual(await addOns(mistake), [])
      assert.deepEqual(await addOns(undated), [[0, 35, 'Card']], 'where it was')
      assert.deepEqual(await addOns(twice), [[20, 100, 'Card'], [40, 40, null]])
      assert.deepEqual(await addOns(ownCorrected), [[20, 90, 'Card']])
      assert.deepEqual(await addOns(refundedThenAttached), [[20, 100, 'Card'], [40, 40, null]])
      assert.equal((await planRow(moved)).soldLocationId, here)
      assert.equal((await planRow(kept)).soldLocationId, null)
      const sold = await harness.db.select().from(schema.purchases).where(eq(schema.purchases.id, betweenMoves))
      assert.equal(sold[0]!.soldLocationId, there)
      for (const id of [byRequest, byMetadata, byLine]) {
        const [row] = await harness.db.select().from(schema.purchases).where(eq(schema.purchases.id, id))
        assert.equal(row!.corporatePackageId, corporate.id)
      }
    }
    await migrate()
    await check()
    const manual = () =>
      harness.db
        .select({ id: schema.stripePayments.id, clientId: schema.stripePayments.clientId })
        .from(schema.stripePayments)
        .where(and(eq(schema.stripePayments.clientId, who.clientId), eq(schema.stripePayments.provider, 'manual')))
    const recorded = await manual()
    assert.equal(recorded.length, 4)

    await migrate()
    await check()
    assert.deepEqual(await manual(), recorded, 'a second run records nothing more')  })

  test('FIN-110 an Add-On staff removed and put back at the same amount within the hour is one sale on its own day; another amount, a longer gap or a Refund between makes it two', async () => {
    const MINUTE = 1 / (24 * 60)
    const reAdded = async (planId: string, sgd: string, minutes: number) => {
      await removed(planId, 40)
      await attached(planId, 40 + minutes * MINUTE, sgd)
    }
    const withPlan = await plan('60.00', { withPlan: '60.00' })
    await reAdded(withPlan, '60.00', 30)
    const own = await plan('100.00')
    await ownSale(own, '100.00', 20)
    await reAdded(own, '100.00', 60)
    const ownCorrected = await plan('90.00')
    await ownSale(ownCorrected, '100.00', 20)
    await attached(ownCorrected, 21, '90.00')
    await reAdded(ownCorrected, '90.00', 5)
    const staffs = await plan('40.00')
    await attached(staffs, 30, '40.00')
    await reAdded(staffs, '40.00', 5)
    // Put back, and then taken off for good: still sold once.
    const offAgain = await plan(null, { withPlan: '60.00' })
    await reAdded(offAgain, '60.00', 5)
    await removed(offAgain, 50)

    const otherAmount = await plan('90.00')
    await ownSale(otherAmount, '100.00', 20)
    await reAdded(otherAmount, '90.00', 5)
    const later = await plan('60.00', { withPlan: '60.00' })
    await reAdded(later, '60.00', 61)
    const refundedBetween = await plan('100.00')
    const returned = await ownSale(refundedBetween, '100.00', 20)
    await removed(refundedBetween, 40)
    await harness.db.update(schema.purchases).set({ status: 'refunded', amountPaidSgd: '0.00' }).where(eq(schema.purchases.id, returned))
    await harness.db
      .update(schema.stripePayments)
      .set({ status: 'refunded', refundedAt: on(40 + 5 * MINUTE) })
      .where(eq(schema.stripePayments.purchaseId, returned))
    await attached(refundedBetween, 40 + 10 * MINUTE, '100.00')

    for (const pass of ['first', 'second']) {
      await migrate()
      assert.deepEqual(await addOns(withPlan), [[0, 60, 'Card']], `${pass} run`)
      assert.deepEqual(await addOns(own), [[20, 100, 'Card']], `${pass} run`)
      assert.deepEqual(await addOns(ownCorrected), [[20, 90, 'Card']], `${pass} run`)
      assert.deepEqual(await addOns(staffs), [[30, 40, null]], `${pass} run`)
      assert.deepEqual(await addOns(offAgain), [[0, 60, 'Card']], `${pass} run`)
      assert.deepEqual(await addOns(otherAmount), [[20, 100, 'Card'], [40, 90, null]], `${pass} run`)
      assert.deepEqual(await addOns(later), [[0, 60, 'Card'], [40, 60, null]], `${pass} run`)
      assert.deepEqual(await addOns(refundedBetween), [[20, 100, 'Card'], [40, 100, null]], `${pass} run`)
    }
  })

  test('FIN-111 the columns are added only if their tables come free within 5 seconds; else the migration gives up having changed nothing', async () => {
    const statements = readFileSync(COLUMNS_MIGRATION, 'utf8').split('--> statement-breakpoint')
    const connect = () => postgres(TEST_DATABASE_URL!, { max: 1 })
    const [busy, migrator] = [connect(), connect()]
    try {
      // A request that holds the table for as long as this takes.
      await busy.unsafe('BEGIN; LOCK TABLE client_packages IN ACCESS SHARE MODE')
      const started = Date.now()
      const gaveUp = await migrator
        .begin(async tx => {
          // Only a guard against waiting forever, for a migration that does not limit itself.
          await tx.unsafe("SET LOCAL statement_timeout = '15s'")
          for (const statement of statements) await tx.unsafe(statement)
        })
        .then(() => null, (err: { code?: string }) => err.code)
      assert.equal(gaveUp, '55P03', 'lock_not_available, and not a wait')
      assert.ok(Date.now() - started < 10_000)
    } finally {
      await Promise.all([busy.end({ timeout: 1 }), migrator.end({ timeout: 1 })])
    }
    // The order of README rule 0: the new indexes before what else locks.
    const kinds = statements.map(s => /^\s*(SET LOCAL lock_timeout|ALTER TABLE "\w+" ADD (?:COLUMN|CONSTRAINT)|CREATE INDEX)/m.exec(s)?.[1]?.replace(/"\w+" /, ''))
    assert.deepEqual([...new Set(kinds)], ['SET LOCAL lock_timeout', 'ALTER TABLE ADD COLUMN', 'CREATE INDEX', 'ALTER TABLE ADD CONSTRAINT'])
    assert.equal(kinds[0], 'SET LOCAL lock_timeout')
  })
})
