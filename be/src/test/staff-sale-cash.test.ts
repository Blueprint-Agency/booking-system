import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, describe, test } from 'node:test'
import { and, eq, sql } from 'drizzle-orm'
import { integrationTestsEnabled, SKIP_REASON, startTestApp, type TestApp } from './harness'
import { memberFixtures, type Staff, type Tenant } from './member-fixtures'
import type { StripeFake } from './stripe-fake'

/** The words a PDF shows, as a reader copying them out of it would get them. */
async function pdfText(bytes: Uint8Array): Promise<string> {
  const { extractText, getDocumentProxy } = await import('unpdf')
  const { text } = await extractText(await getDocumentProxy(new Uint8Array(bytes)), { mergePages: true })
  return text
}

/**
 * A sale staff add that was paid in cash, or by bank transfer, whatever they sell: a class package, a
 * private training package, a workshop place, Merch and a priced Cross-Location
 * Add-On. Over HTTP, from the form to the Refund. The rules every Staff Sale
 * shares are `staff-sale.test.ts`'s, `staff-sale-workshop.test.ts`'s and
 * `staff-sale-merch.test.ts`'s to prove; this is that the method is carried
 * through each of them as what it is.
 *
 * Stripe is the in-process fake, and nothing here may call it.
 */
const PAID = [
  { method: 'cash', label: 'Cash', how: 'in cash', tag: 'cash' },
  { method: 'bank_transfer', label: 'Bank transfer', how: 'by bank transfer', tag: 'giro' },
] as const
for (const pay of PAID) describe(`a sale staff add, paid ${pay.how}`, { skip: integrationTestsEnabled ? false : SKIP_REASON }, () => {
  const run = Date.now().toString(36)
  const NAME = `staff-${pay.tag}-${run}`
  const DAY = 86_400_000

  let harness!: TestApp
  let schema!: typeof import('../db/schema')
  let fixtures!: ReturnType<typeof memberFixtures>
  let fake!: StripeFake
  let one!: Tenant
  let admin!: Staff
  let bundleId!: string
  let ptId!: string
  let unlimitedId!: string
  let matId!: string
  let locationId!: string
  let workshopId!: string
  let tierId!: string

  type Member = Awaited<ReturnType<typeof fixtures.memberAt>>
  let members = 0
  const member = (): Promise<Member> => fixtures.memberAt(one, admin.headers, fixtures.at(`member-${++members}`))

  const request = (headers: Record<string, string>, method: string, path: string, body?: unknown) =>
    harness.app.request(`/api/v1${path}`, {
      method,
      headers: { ...headers, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
  const call = async (headers: Record<string, string>, method: string, path: string, body?: unknown) => {
    const res = await request(headers, method, path, body)
    const text = await res.text()
    return { status: res.status, text, body: (text ? JSON.parse(text) : {}) as Record<string, any> }
  }
  const ok = async (reply: ReturnType<typeof call>, status = 200) => {
    const res = await reply
    assert.equal(res.status, status, res.text)
    return res.body
  }

  /** Each thing staff can sell from the Add sale form: where it is sent, what is sent, and the id it answers with. */
  const forms = () =>
    [
      { what: 'a class package', path: 'packages', id: 'client_package_id', sends: { package_kind: 'class', package_id: bundleId }, price: '180.00', refund: 'packages', audit: 'package_added' },
      { what: 'a private training package', path: 'packages', id: 'client_package_id', sends: { package_kind: 'pt', package_id: ptId }, price: '500.00', refund: 'packages', audit: 'package_added' },
      { what: 'a workshop place', path: 'workshop-bookings', id: 'booking_id', sends: { workshop_id: workshopId, workshop_tier_id: tierId }, price: '90.00', refund: 'workshop-bookings', audit: 'workshop_place_added' },
      { what: 'Merch', path: 'merch-orders', id: 'order_id', sends: { merch_id: matId }, price: '45.00', refund: 'purchases', audit: 'merch_sold' },
    ] as const
  type Form = ReturnType<typeof forms>[number]
  const send = (who: Member, f: Form, over: Record<string, unknown> = {}) =>
    call(admin.headers, 'POST', `/portal/admin/clients/${who.clientId}/${f.path}`, {
      request_id: randomUUID(),
      ...f.sends,
      price_sgd: f.price,
      total_sgd: f.price,
      payment_method: pay.method,
      processed_by: 'customer',
      ...over,
    })

  /** Attached to a plan they hold already, which was sold elsewhere and has no payment of its own. */
  const attachAddOn = async (who: Member) => {
    const plan = await fixtures.insertRow('client_packages', one.id, {
      client_id: who.clientId, kind: 'unlimited', source_class_package_id: unlimitedId, location_id: locationId,
      duration_months: 1, validity_days: null, credits_or_sessions_remaining: null, amount_paid_sgd: '300.00', list_price_sgd: '300.00',
    })
    await ok(
      call(admin.headers, 'POST', `/portal/admin/clients/${who.clientId}/packages/${String(plan.id)}/cross-location`, {
        paid_sgd: 60, method: pay.method, processed_by: 'customer', reason: 'Paid at the counter',
      }),
    )
  }

  /** Every kind of cash sale, made: its amount, and the address its Refund is sent to. */
  const everySale = () => [
    ...forms().map(f => ({
      what: f.what as string,
      amount: f.price as string,
      audit: f.audit as string,
      sell: async (who: Member) => {
        const made = await ok(send(who, f), 201)
        return `${f.refund}/${made[f.id]}`
      },
    })),
    {
      what: 'a priced Cross-Location Add-On',
      amount: '60.00',
      audit: 'add_on_sold',
      sell: async (who: Member) => {
        await attachAddOn(who)
        return `purchases/${(await saleOf(who)).id}`
      },
    },
  ]

  /** The member's one Purchase. */
  const saleOf = async (who: Member) => {
    const [sale, ...others] = await harness.db.select().from(schema.purchases).where(eq(schema.purchases.clientId, who.clientId))
    assert.ok(sale)
    assert.deepEqual(others, [])
    return sale
  }
  const paymentsOf = (who: Member) =>
    harness.db.select().from(schema.stripePayments).where(eq(schema.stripePayments.clientId, who.clientId))
  /** What Finance lists of one sale: the sale and its Refund. */
  const financeOf = async (purchaseId: string, query: Record<string, string> = {}) => {
    const period = { from: new Date(Date.now() - DAY).toISOString(), to: new Date(Date.now() + DAY).toISOString() }
    const { rows } = await ok(
      call(admin.headers, 'GET', `/portal/admin/finance?${new URLSearchParams({ ...period, page_size: '100', ...query })}`),
    )
    return (rows as any[]).filter(r => r.processed_by?.sale.id === purchaseId)
  }

  before(async () => {
    harness = await startTestApp()
    schema = await import('../db/schema')
    fixtures = memberFixtures(harness, schema, `${NAME}.test`)
    fake = (await import('./stripe-fake')).installStripeFake()
    one = harness.tenants.one
    admin = await fixtures.staffAt(one, fixtures.at('admin'), 'admin')

    const insert = async (table: string, values: Record<string, unknown>) =>
      String((await fixtures.insertRow(table, one.id, values)).id)
    bundleId = await insert('class_packages', {
      name: `${NAME} bundle`, kind: 'credit_bundle', credits: 5, validity_days: 30, duration_months: null, price_sgd: '180.00', status: 'active',
    })
    unlimitedId = await insert('class_packages', {
      name: `${NAME} unlimited`, kind: 'unlimited', credits: null, validity_days: null, duration_months: 1, price_sgd: '300.00', status: 'active',
    })
    ptId = await insert('pt_packages', {
      name: `${NAME} pt`, session_type: '1on1', num_sessions: 2, validity_days: 60, price_sgd: '500.00', status: 'active',
    })
    matId = await insert('merch', { title: `${NAME} mat`, price_sgd: '45.00' })
    locationId = await insert('locations', { name: `${NAME} studio` })
    workshopId = await insert('workshops', { name: `${NAME} workshop`, location_id: locationId })
    tierId = await insert('workshop_tiers', { workshop_id: workshopId, name: 'Full', regular_price_sgd: '90.00', ord: 1 })
    const dayId = await insert('workshop_days', {
      workshop_id: workshopId,
      capacity_online: 50,
      starts_at: new Date(Date.now() + 60 * DAY).toISOString(),
      ends_at: new Date(Date.now() + 60 * DAY + 3_600_000).toISOString(),
    })
    await insert('workshop_tier_days', { workshop_tier_id: tierId, workshop_day_id: dayId })
  })

  after(async () => {
    if (!harness) return
    try {
      assert.deepEqual(fake.calls, [], 'a sale staff took the money for reached Stripe')
    } finally {
      fake.restore()
      await fixtures.cleanup()
      await harness.close()
    }
  })

  test('PKG-134, PKG-140 a sale of each kind is stored as how it was paid, its Receipt says so, and Finance files it as that, outside the app', async () => {
    for (const { what, amount, audit, sell } of everySale()) {
      const who = await member()
      await sell(who)

      const sale = await saleOf(who)
      assert.deepEqual([sale.status, sale.totalSgd, sale.amountPaidSgd], ['paid', amount, amount], what)
      assert.deepEqual(
        (await paymentsOf(who)).map(p => [p.provider, p.method, p.status, p.amountSgd, p.providerAccountId]),
        [['manual', pay.method, 'succeeded', amount, null]],
        what,
      )

      const { receipts } = await ok(call(who.headers, 'GET', '/me/receipts'))
      assert.equal(receipts.length, 1, what)
      const { html } = await ok(call(who.headers, 'GET', `/me/receipts/${receipts[0].id}`))
      assert.match(html, new RegExp(`>\\s*${pay.label}\\s*<`), `${what}: the member's Receipt`)
      const pdf = await request(who.headers, 'GET', `/me/receipts/${receipts[0].id}/pdf`)
      assert.match(await pdfText(new Uint8Array(await pdf.arrayBuffer())), new RegExp(`\\b${pay.label}\\b`), `${what}: its PDF`)
      const mail = await harness.db.select().from(schema.emailLog).where(eq(schema.emailLog.recipientUserId, who.clientId))
      assert.ok(mail.some(m => new RegExp(`\\b${pay.label}\\b`).test(m.bodyRendered)), `${what}: its email`)

      const amountSgd = Number(amount)
      for (const query of [{}, { method: pay.method }, { method: pay.method, through: 'not_stripe' }, { method: pay.method, through: 'outside' }]) {
        const [line, ...others] = await financeOf(sale.id, query as Record<string, string>)
        assert.deepEqual(others, [], what)
        assert.ok(line, `${what}: ${JSON.stringify(query)}`)
        assert.deepEqual([line.method_label, line.paid_sgd], [pay.label, amountSgd], what)
        assert.deepEqual(line.paid_through, [{ through: 'not_stripe', method: pay.method, in_app: false, amount_sgd: amountSgd }], what)
        assert.equal(line.paid_where, 'outside', what)
      }
      assert.deepEqual(await financeOf(sale.id, { method: 'card' }), [], what)
      assert.deepEqual(await financeOf(sale.id, { through: 'stripe' }), [], what)
      assert.deepEqual(await financeOf(sale.id, { through: 'in_app' }), [], what)

      const [entry] = await harness.db
        .select()
        .from(schema.auditLog)
        .where(and(eq(schema.auditLog.action, audit), sql`${schema.auditLog.payload}->>'purchaseId' = ${sale.id}`))
      assert.equal((entry!.payload as Record<string, unknown>).method, pay.method, `${what}: the audit log`)
    }
  })

  test('PKG-134, PKG-140 a package says how it was paid in its history, and a method there is none of is refused in a sentence naming each', async () => {
    const who = await member()
    const [bundle] = forms()
    const { client_package_id } = await ok(send(who, bundle), 201)
    const [entry] = await harness.db
      .select()
      .from(schema.manualAdjustments)
      .where(eq(schema.manualAdjustments.clientPackageId, client_package_id))
    assert.equal(entry!.reason, `Package added, paid ${pay.how}, S$180.00`)

    const refused = await send(who, bundle, { payment_method: 'cheque' })
    assert.deepEqual([refused.status, refused.body.error], [400, 'invalid_request'], refused.text)
    assert.equal(refused.body.message, 'Choose how it was paid: card, PayNow, cash, bank transfer or gift.')
  })

  test('PKG-135, PKG-140 a sale sent again is one sale, and sent again as another method is refused', async () => {
    for (const f of forms()) {
      const who = await member()
      const request_id = randomUUID()
      const replies = await Promise.all([send(who, f, { request_id }), send(who, f, { request_id })])
      for (const r of replies) assert.equal(r.status, 201, r.text)
      assert.equal(replies[0]!.body[f.id], replies[1]!.body[f.id], f.what)

      const changed = await send(who, f, { request_id, payment_method: 'card' })
      assert.deepEqual([changed.status, changed.body.error], [409, 'conflict'], f.what)
      await saleOf(who)
      assert.deepEqual((await paymentsOf(who)).map(p => p.method), [pay.method], f.what)
    }
  })

  test('RFD-100, PKG-140 a sale of each kind is refunded by hand: recorded at once, out of Finance the way it was paid, its Receipt stamped and the member told once', async () => {
    for (const { what, amount, sell } of everySale()) {
      const who = await member()
      const refundAt = await sell(who)
      const sale = await saleOf(who)
      const refund = () =>
        call(admin.headers, 'POST', `/portal/admin/clients/${who.clientId}/${refundAt}/refund`, { reason: 'Changed their mind' })

      const done = await ok(refund())
      assert.deepEqual([done.complete, done.by_hand], [true, true], what)
      const again = await refund()
      assert.deepEqual([again.status, again.body.error], [409, 'already_refunded'], what)

      assert.equal((await saleOf(who)).status, 'refunded', what)
      assert.deepEqual((await paymentsOf(who)).map(p => [p.method, p.status]), [[pay.method, 'refunded']], what)
      const [receipt] = await harness.db.select().from(schema.receipts).where(eq(schema.receipts.clientId, who.clientId))
      assert.ok(receipt!.refundedAt, what)

      const rows = await financeOf(sale.id, { method: pay.method, through: 'outside' })
      const amountSgd = Number(amount)
      assert.deepEqual(
        rows.map(r => [r.paid_sgd, r.paid_through]).sort((a, b) => b[0] - a[0]),
        [
          [amountSgd, [{ through: 'not_stripe', method: pay.method, in_app: false, amount_sgd: amountSgd }]],
          [-amountSgd, [{ through: 'not_stripe', method: pay.method, in_app: false, amount_sgd: -amountSgd }]],
        ],
        what,
      )

      const told = (
        await harness.db.select().from(schema.emailLog).where(eq(schema.emailLog.recipientUserId, who.clientId))
      ).filter(m => m.templateSlug === 'purchase_refunded')
      assert.equal(told.length, 1, what)
      const words = told[0]!.bodyRendered.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ')
      assert.match(words, /Your purchase has been refunded/, what)
      assert.ok(words.includes(`Refunded S$${amount}`), `${what}: ${words}`)
      assert.doesNotMatch(words, /\b(card|bank|Stripe)\b/i, what)
    }
  })
})
