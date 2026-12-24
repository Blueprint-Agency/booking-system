import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, describe, test } from 'node:test'
import { eq, inArray } from 'drizzle-orm'
import { integrationTestsEnabled, SKIP_REASON, startTestApp, type TestApp } from './harness'
import { memberFixtures, type Staff, type Tenant } from './member-fixtures'

/**
 * Every price a studio types is one that can be charged, over HTTP: whole cents,
 * and either free or at least the S$0.50 a card can be charged. One table, so a
 * price that stops following the rule is one failing name.
 */
describe('the prices a studio sells at', { skip: integrationTestsEnabled ? false : SKIP_REASON }, () => {
  const run = Date.now().toString(36)
  const NAME = `Sellable ${run}`

  let harness!: TestApp
  let schema!: typeof import('../db/schema')
  let fixtures!: ReturnType<typeof memberFixtures>
  let one!: Tenant
  let admin!: Staff
  let entityId!: string
  let workshopId!: string
  let roomId!: string
  let dayId!: string
  let rateWas!: string
  let capWas!: number

  type Reply = { status: number; text: string; body: Record<string, any> }
  const send = async (method: string, path: string, body: unknown): Promise<Reply> => {
    const res = await harness.app.request(`/api/v1/portal/admin${path}`, {
      method,
      headers: { ...admin.headers, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    const text = await res.text()
    return { status: res.status, text, body: text ? JSON.parse(text) : {} }
  }

  const week = { starts_at: new Date(Date.now() - 86_400_000).toISOString(), ends_at: new Date(Date.now() + 6 * 86_400_000).toISOString() }
  const special = (price: string, id?: string) => ({ ...(id ? { id } : {}), label: 'Opening', kind: 'special_price', special_price_sgd: price, ...week })
  const classBody = () => ({ name: `${NAME} class`, entity_id: entityId, kind: 'credit_bundle', credits: 5, validity_days: 60 })
  const tierBody = () => ({ name: `${NAME} tier`, ord: 1, day_ids: [dayId] })

  /** Each sellable price: how it is first set (none for the Add-On rate, which every studio has), and how it is edited. */
  const prices: {
    name: string
    create?: (price: string) => [path: string, body: unknown]
    /** A row stored at `price` before the rule; returns how to save it again at a price, and a field to change beside it. */
    stored: (price: string) => Promise<{ edit: (price: string) => [method: string, path: string, body: unknown] }>
  }[] = [
    {
      name: 'class package',
      create: price => ['/class-packages', { ...classBody(), price_sgd: price }],
      stored: async price => {
        const row = await fixtures.insertRow('class_packages', one.id, { name: `${NAME} class`, price_sgd: price, entity_id: entityId })
        return { edit: p => ['PATCH', `/class-packages/${row.id}`, { name: `${NAME} renamed`, price_sgd: p }] }
      },
    },
    {
      name: 'package promotion',
      create: price => ['/class-packages', { ...classBody(), price_sgd: '80.00', promotions: [special(price)] }],
      stored: async price => {
        const row = await fixtures.insertRow('class_packages', one.id, { name: `${NAME} class`, price_sgd: '80.00', entity_id: entityId })
        const promo = await fixtures.insertRow('promotions', one.id, {
          parent_type: 'class_package', parent_id: row.id, kind: 'special_price', special_price_sgd: price, label: 'Old', created_by_staff_id: admin.row.id, ...week,
        })
        return { edit: p => ['PATCH', `/class-packages/${row.id}`, { name: `${NAME} renamed`, promotions: [special(p, String(promo.id))] }] }
      },
    },
    {
      name: 'private-session package',
      create: price => ['/pt-packages', { name: `${NAME} pt`, entity_id: entityId, session_type: '1on1', num_sessions: 5, validity_days: 90, price_sgd: price }],
      stored: async price => {
        const row = await fixtures.insertRow('pt_packages', one.id, { name: `${NAME} pt`, price_sgd: price, entity_id: entityId, session_type: '1on1', num_sessions: 5, validity_days: 90 })
        return { edit: p => ['PATCH', `/pt-packages/${row.id}`, { name: `${NAME} renamed`, price_sgd: p }] }
      },
    },
    {
      name: 'corporate package',
      create: price => ['/corporate-packages', { name: `${NAME} corporate`, entity_id: entityId, price_sgd: price }],
      stored: async price => {
        const row = await fixtures.insertRow('corporate_packages', one.id, { name: `${NAME} corporate`, price_sgd: price, entity_id: entityId })
        return { edit: p => ['PATCH', `/corporate-packages/${row.id}`, { name: `${NAME} renamed`, price_sgd: p }] }
      },
    },
    {
      name: 'merch',
      create: price => ['/merch', { title: `${NAME} mat`, price_sgd: price }],
      stored: async price => {
        const row = await fixtures.insertRow('merch', one.id, { title: `${NAME} mat`, price_sgd: price })
        return { edit: p => ['PATCH', `/merch/${row.id}`, { title: `${NAME} renamed`, price_sgd: p }] }
      },
    },
    {
      name: 'workshop tier',
      create: price => [`/workshops/${workshopId}/tiers`, { ...tierBody(), regular_price_sgd: price }],
      stored: async price => {
        const row = await fixtures.insertRow('workshop_tiers', one.id, { workshop_id: workshopId, name: `${NAME} tier`, regular_price_sgd: price })
        return { edit: p => ['PATCH', `/workshops/${workshopId}/tiers/${row.id}`, { name: `${NAME} renamed`, regular_price_sgd: p }] }
      },
    },
    {
      name: 'workshop early bird',
      create: price => [`/workshops/${workshopId}/tiers`, { ...tierBody(), regular_price_sgd: '80.00', early_bird_price_sgd: price }],
      stored: async price => {
        const row = await fixtures.insertRow('workshop_tiers', one.id, { workshop_id: workshopId, name: `${NAME} tier`, regular_price_sgd: '80.00', early_bird_price_sgd: price })
        return { edit: p => ['PATCH', `/workshops/${workshopId}/tiers/${row.id}`, { name: `${NAME} renamed`, early_bird_price_sgd: p }] }
      },
    },
    {
      name: 'Cross-Location Add-On rate',
      stored: async price => {
        await harness.db.update(schema.globalPolicy).set({ crossLocationRateSgd: price }).where(eq(schema.globalPolicy.tenantId, one.id))
        return { edit: p => ['PATCH', '/policy/global', { cancel_cap_count: 3, cross_location_rate_sgd: Number(p) }] }
      },
    },
  ]

  const refusedFor = (res: Reply, says: RegExp, what: string) => {
    assert.equal(res.status, 400, `${what}: ${res.text}`)
    assert.match(String(res.body.message), says, `${what}: ${res.text}`)
  }

  before(async () => {
    harness = await startTestApp()
    schema = await import('../db/schema')
    fixtures = memberFixtures(harness, schema, `sellable-${run}.test`)
    one = harness.tenants.one
    admin = await fixtures.staffAt(one, fixtures.at('admin'), 'admin')
    const [entity] = await harness.db.select().from(schema.entities).where(eq(schema.entities.tenantId, one.id)).limit(1)
    entityId = entity!.id
    const workshop = await fixtures.insertRow('workshops', one.id, { name: `${NAME} workshop`, lifecycle: 'active' })
    workshopId = String(workshop.id)
    roomId = String((await fixtures.insertRow('rooms', one.id, { location_id: workshop.location_id })).id)
    const day = await fixtures.insertRow('workshop_days', one.id, {
      workshop_id: workshopId,
      room_id: roomId,
      starts_at: new Date(Date.now() + 7 * 86_400_000).toISOString(),
      ends_at: new Date(Date.now() + 7 * 86_400_000 + 3_600_000).toISOString(),
      capacity_online: 5,
    })
    dayId = String(day.id)
    const [policy] = await harness.db.select().from(schema.globalPolicy).where(eq(schema.globalPolicy.tenantId, one.id))
    rateWas = policy!.crossLocationRateSgd
    capWas = policy!.cancelCapCount
  })

  after(async () => {
    if (!harness) return
    await harness.db
      .update(schema.globalPolicy)
      .set({ crossLocationRateSgd: rateWas, cancelCapCount: capWas, updatedByStaffId: null })
      .where(eq(schema.globalPolicy.tenantId, one.id))
    const names = [`${NAME} class`, `${NAME} pt`, `${NAME} corporate`, `${NAME} renamed`]
    const made = await harness.db.select({ id: schema.classPackages.id }).from(schema.classPackages).where(inArray(schema.classPackages.name, names))
    if (made.length) await harness.db.delete(schema.promotions).where(inArray(schema.promotions.parentId, made.map(m => m.id)))
    await harness.db.delete(schema.classPackages).where(inArray(schema.classPackages.name, names))
    await harness.db.delete(schema.ptPackages).where(inArray(schema.ptPackages.name, names))
    await harness.db.delete(schema.corporatePackages).where(inArray(schema.corporatePackages.name, names))
    await harness.db.delete(schema.merch).where(inArray(schema.merch.title, [`${NAME} mat`, `${NAME} renamed`]))
    await fixtures.cleanup()
    await harness.close()
  })

  for (const { name, create, stored } of prices) {
    test(`PKG-86 a ${name} price with a third decimal, or from S$0.01 to S$0.49, is refused with a sentence; S$0 and S$0.50 are saved`, async () => {
      const { edit } = await stored('80.00')
      const ways: ((price: string) => Promise<Reply>)[] = [p => send(...edit(p))]
      if (create) ways.push(p => send('POST', ...create(p)))
      for (const way of ways) {
        for (const price of ['12.345', '0.005']) refusedFor(await way(price), /cents/i, `${name} at ${price}`)
        for (const price of ['0.01', '0.49']) refusedFor(await way(price), /S\$0\.50/, `${name} at ${price}`)
        for (const price of ['0', '0.50', '12.3']) {
          const res = await way(price)
          assert.ok(res.status === 200 || res.status === 201, `${name} at ${price}: ${res.text}`)
        }
      }
    })

    test(`PKG-87 a ${name} stored at S$0.30 before the rule saves its other fields at the price it has, and moves to no other price under S$0.50`, async () => {
      const { edit } = await stored('0.30')
      refusedFor(await send(...edit('0.31')), /S\$0\.50/, name)
      const same = await send(...edit('0.30'))
      assert.equal(same.status, 200, same.text)
      const raised = await send(...edit('5.00'))
      assert.equal(raised.status, 200, raised.text)
      refusedFor(await send(...edit('0.30')), /S\$0\.50/, `${name}, once raised`)
    })
  }

  test('PKG-86 the workshop editor’s one save follows the same rule for a new tier and a stored one', async () => {
    const start = new Date(Date.now() + 7 * 86_400_000)
    const save = (tiers: unknown[]) =>
      send('PUT', `/workshops/${workshopId}/schedule`, {
        days: [{ id: dayId, ref: 'd', room_id: roomId, starts_at: start.toISOString(), ends_at: new Date(start.getTime() + 3_600_000).toISOString(), capacity_online: 5 }],
        tiers,
      })
    const tier = { name: `${NAME} tier`, day_refs: ['d'] }
    refusedFor(await save([{ ...tier, regular_price_sgd: '0.20' }]), /S\$0\.50/, 'a new tier')
    refusedFor(await save([{ ...tier, regular_price_sgd: '20.001' }]), /cents/i, 'a third decimal')

    const old = await fixtures.insertRow('workshop_tiers', one.id, { workshop_id: workshopId, name: `${NAME} tier`, regular_price_sgd: '0.30' })
    const kept = await save([{ ...tier, id: old.id, regular_price_sgd: '0.3' }])
    assert.equal(kept.status, 200, kept.text)
  })

  test('PKG-86 a price left blank is refused, not saved as free', async () => {
    const res = await send('POST', '/merch', { title: `${NAME} mat ${randomUUID()}`, price_sgd: '' })
    assert.equal(res.status, 400, res.text)
    assert.equal(res.body.error, 'invalid_price')
  })
})
