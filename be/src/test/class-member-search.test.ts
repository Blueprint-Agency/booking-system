import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, describe, mock, test } from 'node:test'
import { PostgresJsSession } from 'drizzle-orm/postgres-js'
import { eq, sql } from 'drizzle-orm'
import { integrationTestsEnabled, SKIP_REASON, startTestApp, type TestApp } from './harness'
import { memberFixtures, type Row, type Staff, type Tenant } from './member-fixtures'

const run = Date.now().toString(36)
const DOMAIN = `cms-${run}.test`
const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR

/**
 * Add member's search over HTTP, `GET …/schedule/classes/:id/members?q=`, on
 * both portals. What a row says would pay, or why nothing can, is held against
 * what booking that member then answers: the two must never disagree.
 */
describe('Add member’s search for a class', { skip: integrationTestsEnabled ? false : SKIP_REASON }, () => {
  let harness!: TestApp
  let fixtures!: ReturnType<typeof memberFixtures>
  let one!: Studio
  let two!: Studio

  interface Studio extends Tenant {
    admin: Staff
    /** Leads every class here. */
    coach: Staff
    otherCoach: Staff
    locationId: string
    roomId: string
    awayId: string
    entityId: string
    classTypeId: string
    packId: string
    planId: string
    unnamedPackId: string
    ptId: string
  }

  /* ── fixtures ───────────────────────────────────────────────────────── */

  const make = async (table: string, at: Tenant, values: Row) => (await fixtures.insertRow(table, at.id, values)).id as string

  async function studio(at: Tenant): Promise<Studio> {
    const schema = await import('../db/schema')
    const staff = (who: string, role: 'admin' | 'instructor') =>
      fixtures.staffAt(at, fixtures.at(`${who}-${at.slug}`), role)
    const [admin, coach, otherCoach] = [
      await staff('admin', 'admin'),
      await staff('coach', 'instructor'),
      await staff('other', 'instructor'),
    ]
    for (const i of [coach, otherCoach]) await fixtures.insertRow('instructors', at.id, { staff_user_id: i.row.id })
    const [entity] = await harness.db.select().from(schema.entities).where(eq(schema.entities.tenantId, at.id)).limit(1)
    const entityId = entity!.id
    const locationId = await make('locations', at, { name: `Search premises ${run}` })
    return {
      ...at,
      admin,
      coach,
      otherCoach,
      locationId,
      roomId: await make('rooms', at, { location_id: locationId, name: `Search room ${run}` }),
      awayId: await make('locations', at, { name: `Search annex ${run}` }),
      entityId,
      classTypeId: await make('class_types', at, { name: `Search type ${run}`, entity_id: entityId }),
      packId: await make('class_packages', at, { name: `Search pack ${run}`, entity_id: entityId }),
      unnamedPackId: await make('class_packages', at, { name: `Search other pack ${run}`, entity_id: entityId }),
      planId: await make('class_packages', at, {
        name: `Search plan ${run}`,
        entity_id: entityId,
        kind: 'unlimited',
        credits: null,
        validity_days: null,
        duration_months: 3,
      }),
      ptId: await make('pt_packages', at, {
        name: `Search PT ${run}`,
        entity_id: entityId,
        session_type: '1on1',
        num_sessions: 10,
        validity_days: 90,
      }),
    }
  }

  let members = 0
  const member = (at: Tenant, name: string, over: Row = {}) => {
    const n = members++
    return make('clients', at, {
      name,
      email: fixtures.at(`m${n}`),
      phone: `+65 8000 ${String(n).padStart(4, '0')}`,
      auth_user_id: `cms_${run}_${n}`,
      ...over,
    })
  }

  /** A package the member holds: ten credits, running forty more days, unless told otherwise. */
  const holds = (at: Studio, clientId: string, over: Row = {}) =>
    make('client_packages', at, {
      client_id: clientId,
      kind: 'credit_bundle',
      source_class_package_id: at.packId,
      validity_days: 90,
      credits_or_sessions_remaining: 10,
      expires_at: new Date(Date.now() + 40 * DAY).toISOString(),
      active: true,
      amount_paid_sgd: '100.00',
      list_price_sgd: '100.00',
      ...over,
    })

  const plan = (at: Studio, over: Row = {}): Row => ({
    kind: 'unlimited',
    source_class_package_id: at.planId,
    validity_days: null,
    duration_months: 3,
    credits_or_sessions_remaining: null,
    location_id: at.locationId,
    ...over,
  })

  /** A package paid for through the provider, its payment in the state given. */
  async function paidFor(at: Studio, clientId: string, payment: Row, status = 'paid', over: Row = {}): Promise<string> {
    const purchaseId = await make('purchases', at, {
      client_id: clientId,
      kind: 'class_package',
      total_sgd: '100.00',
      amount_paid_sgd: '100.00',
      status,
    })
    await fixtures.insertRow('stripe_payments', at.id, {
      payment_intent_id: `pi_${randomUUID()}`,
      purchase_id: purchaseId,
      amount_sgd: '100.00',
      kind: 'class_package',
      client_id: clientId,
      status: 'succeeded',
      ...payment,
    })
    return holds(at, clientId, { purchase_id: purchaseId, ...over })
  }

  /** What a pack bought two months ago that expired yesterday looks like, once swept. */
  const expired = (): Row => ({
    purchased_at: new Date(Date.now() - 60 * DAY).toISOString(),
    expires_at: new Date(Date.now() - DAY).toISOString(),
    active: false,
  })
  const pastClass = (at: Studio, over: Row = {}) =>
    addClass(at, {
      starts_at: new Date(Date.now() - 20 * DAY).toISOString(),
      ends_at: new Date(Date.now() - 20 * DAY + HOUR).toISOString(),
      ...over,
    })

  // Each class takes two hours of its own, from three days out.
  let slots = 0
  function addClass(at: Studio, over: Row = {}): Promise<string> {
    const startsAt = new Date(Date.now() + 3 * DAY + slots++ * 2 * HOUR)
    return make('classes', at, {
      class_type_id: at.classTypeId,
      main_instructor_id: at.coach.row.id,
      location_id: at.locationId,
      room_id: at.roomId,
      starts_at: startsAt.toISOString(),
      ends_at: new Date(startsAt.getTime() + HOUR).toISOString(),
      capacity_online: 20,
      credit_cost: 1,
      lifecycle: 'active',
      ...over,
    })
  }

  /* ── requests ───────────────────────────────────────────────────────── */

  type Surface = 'admin' | 'instructor'
  async function call(who: Staff, path: string, body?: unknown) {
    const res = await harness.app.request(`/api/v1/portal/${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { ...who.headers, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    return { status: res.status, body: (await res.json()) as Record<string, any> }
  }
  const searchAs = (who: Staff, surface: Surface, classId: string, q: string) =>
    call(who, `${surface}/schedule/classes/${classId}/members?q=${encodeURIComponent(q)}`)

  async function found(at: Studio, classId: string, q: string, surface: Surface = 'admin') {
    const res = await searchAs(surface === 'admin' ? at.admin : at.coach, surface, classId, q)
    assert.equal(res.status, 200, JSON.stringify(res.body))
    return res.body as { members: Record<string, any>[]; more: boolean }
  }
  const bookAs = (at: Studio, classId: string, clientId: string) =>
    call(at.admin, `admin/schedule/classes/${classId}/bookings`, { client_id: clientId })

  before(async () => {
    harness = await startTestApp()
    fixtures = memberFixtures(harness, await import('../db/schema'), DOMAIN)
    one = await studio(harness.tenants.one)
    two = await studio(harness.tenants.two)
  })

  after(async () => {
    if (!harness) return
    // Booked over HTTP, so no fixture of ours: gone before the members they name.
    await harness.db.execute(sql`
      DELETE FROM bookings WHERE client_id IN (SELECT id FROM clients WHERE email LIKE ${`%@${DOMAIN}`})`)
    await fixtures.cleanup()
    await harness.close()
  })

  /* ── what would pay ─────────────────────────────────────────────────── */

  const states: {
    name: string
    /** Gives the member what they hold, and returns the class they are searched for. */
    set: (clientId: string) => Promise<string>
    reason: string | null
    /** What booking answers; the reason itself unless said. */
    refusal?: string
  }[] = [
    { name: 'a running pack', reason: null, set: async id => (await holds(one, id), addClass(one)) },
    {
      name: 'a pack not started',
      reason: null,
      set: async id => (await holds(one, id, { expires_at: null }), addClass(one)),
    },
    { name: 'a plan that covers the class', reason: null, set: async id => (await holds(one, id, plan(one)), addClass(one)) },
    {
      name: 'a pack and a class that has started',
      reason: null,
      set: async id => {
        await holds(one, id)
        return addClass(one, {
          starts_at: new Date(Date.now() - 30 * DAY).toISOString(),
          ends_at: new Date(Date.now() - 30 * DAY + HOUR).toISOString(),
        })
      },
    },
    {
      name: 'a pack that has expired, and a class from while it ran',
      reason: null,
      set: async id => {
        await holds(one, id, expired())
        return pastClass(one)
      },
    },
    {
      name: 'a pack that had expired before a past class',
      reason: 'no_package',
      refusal: 'insufficient_credits',
      set: async id => {
        await holds(one, id, { ...expired(), expires_at: new Date(Date.now() - 21 * DAY).toISOString() })
        return pastClass(one)
      },
    },
    {
      name: 'a pack bought after a past class and expired already',
      reason: 'no_package',
      refusal: 'insufficient_credits',
      set: async id => {
        await holds(one, id, { ...expired(), purchased_at: new Date(Date.now() - 10 * DAY).toISOString() })
        return pastClass(one)
      },
    },
    {
      name: 'an expired pack and a class still to come',
      reason: 'no_package',
      refusal: 'insufficient_credits',
      set: async id => (await holds(one, id, expired()), addClass(one)),
    },
    {
      name: 'an expired pack with nothing left, and a past class',
      reason: 'no_package',
      refusal: 'insufficient_credits',
      set: async id => (await holds(one, id, { ...expired(), credits_or_sessions_remaining: 0 }), pastClass(one)),
    },
    {
      name: 'an expired pack with too few credits for a past class',
      reason: 'insufficient_credits',
      set: async id => (
        await holds(one, id, { ...expired(), credits_or_sessions_remaining: 1 }), pastClass(one, { credit_cost: 2 })
      ),
    },
    {
      name: 'an expired pack that was refunded, and a past class',
      reason: 'no_package',
      refusal: 'insufficient_credits',
      set: async id => (await paidFor(one, id, { status: 'refunded' }, 'refunded', expired()), pastClass(one)),
    },
    {
      name: 'an expired pack being refunded, and a past class',
      reason: 'package_refund_in_progress',
      set: async id => (
        await paidFor(one, id, { refund_requested_at: new Date().toISOString() }, 'paid', expired()), pastClass(one)
      ),
    },
    {
      name: 'an expired pack whose payment is disputed, and a past class',
      reason: 'package_payment_disputed',
      set: async id => (await paidFor(one, id, { dispute_status: 'needs_response' }, 'paid', expired()), pastClass(one)),
    },
    { name: 'nothing', reason: 'no_package', refusal: 'insufficient_credits', set: () => addClass(one) },
    {
      name: 'a private session package alone',
      reason: 'no_package_for_class',
      refusal: 'insufficient_credits',
      set: async id => {
        await holds(one, id, { kind: 'pt', source_class_package_id: null, source_pt_package_id: one.ptId })
        return addClass(one)
      },
    },
    {
      name: 'a pack the class does not accept',
      reason: 'not_accepted',
      set: async id => {
        await holds(one, id)
        const classId = await addClass(one, { package_rule_mode: 'only' })
        await fixtures.insertRow('class_rule_packages', one.id, { class_id: classId, class_package_id: one.unnamedPackId })
        return classId
      },
    },
    {
      name: 'a plan for another location',
      reason: 'location_not_covered',
      set: async id => (await holds(one, id, plan(one, { location_id: one.awayId })), addClass(one)),
    },
    {
      name: 'a pack ending before the class',
      reason: 'plan_expires_before_class',
      set: async id => (await holds(one, id, { expires_at: new Date(Date.now() + DAY).toISOString() }), addClass(one)),
    },
    {
      name: 'too few credits',
      reason: 'insufficient_credits',
      set: async id => (await holds(one, id, { credits_or_sessions_remaining: 1 }), addClass(one, { credit_cost: 2 })),
    },
    {
      name: 'a pack being refunded',
      reason: 'package_refund_in_progress',
      set: async id => (await paidFor(one, id, { refund_requested_at: new Date().toISOString() }), addClass(one)),
    },
    {
      name: 'a pack whose payment is disputed',
      reason: 'package_payment_disputed',
      set: async id => (await paidFor(one, id, { dispute_status: 'needs_response' }), addClass(one)),
    },
  ]

  for (const [i, s] of states.entries()) {
    test(`BKG-63 a member holding ${s.name} is found with ${s.reason ?? 'what would pay'}, and booking agrees`, async () => {
      const name = `State${i}${run}`
      const clientId = await member(one, name)
      const classId = await s.set(clientId)

      const { members: rows } = await found(one, classId, name)
      assert.deepEqual(rows.map(r => r.id), [clientId])
      const row = rows[0]!
      assert.equal(row.reason, s.reason)
      assert.equal(row.on_class, null)
      assert.equal(row.package === null, s.reason !== null)
      assert.equal(row.eligible_packages, s.reason === null ? 1 : 0)
      const asCoach = await found(one, classId, name, 'instructor')
      assert.deepEqual([asCoach.members[0]!.reason, asCoach.members[0]!.package?.id], [row.reason, row.package?.id])

      const booked = await bookAs(one, classId, clientId)
      if (s.reason === null) {
        assert.equal(booked.status, 201, JSON.stringify(booked.body))
        assert.equal(booked.body.paid_with.client_package_id, row.package.id, 'the package shown is the one that paid')
      } else {
        assert.equal(booked.status, 409, JSON.stringify(booked.body))
        assert.equal(booked.body.error, s.refusal ?? s.reason)
      }
    })
  }

  test('BKG-63 for a past class a package still in use is shown before one that expired since, which can be picked', async () => {
    const name = `Since${run}`
    const clientId = await member(one, name)
    const over = await holds(one, clientId, expired())
    const live = await holds(one, clientId)
    const classId = await pastClass(one)

    const [row] = (await found(one, classId, name)).members
    assert.deepEqual([row!.package.id, row!.eligible_packages], [live, 2])
    for (const [who, surface] of [[one.admin, 'admin'], [one.coach, 'instructor']] as const) {
      const { body } = await call(who, `${surface}/schedule/classes/${classId}/packages?client_id=${clientId}`)
      assert.equal(body.default_client_package_id, live)
      assert.deepEqual(body.packages.map((p: Row) => [p.id, p.eligible]), [[live, true], [over, true]])
    }
  })

  test('BKG-63 of several packages that can pay, the one shown is the one that pays, and the others are counted', async () => {
    const name = `Several${run}`
    const clientId = await member(one, name)
    await holds(one, clientId, plan(one))
    const sooner = await holds(one, clientId, { expires_at: new Date(Date.now() + 10 * DAY).toISOString() })
    await holds(one, clientId, { expires_at: null })
    // Can't pay, so not counted.
    await holds(one, clientId, { expires_at: new Date(Date.now() + DAY).toISOString() })
    const classId = await addClass(one)

    const [row] = (await found(one, classId, name)).members
    assert.deepEqual([row!.package.id, row!.package.name, row!.package.remaining], [sooner, `Search pack ${run}`, 10])
    assert.equal(row!.eligible_packages, 3)
    assert.equal((await bookAs(one, classId, clientId)).body.paid_with.client_package_id, sooner)
  })

  test('BKG-63 a member on the class is found as booked or a no-show, as booking them again is refused', async () => {
    const classId = await addClass(one)
    const other = await addClass(one)
    const seated = async (name: string, state: string, on: string) => {
      const clientId = await member(one, `Seated${run} ${name}`)
      await holds(one, clientId)
      await fixtures.insertRow('bookings', one.id, { client_id: clientId, class_id: on, kind: 'class', state })
      return clientId
    }
    const booked = await seated('Ana', 'confirmed', classId)
    const absent = await seated('Bo', 'no_show', classId)
    await seated('Cy', 'cancelled', classId)
    await seated('Di', 'confirmed', other)

    const { members: rows } = await found(one, classId, `Seated${run}`)
    assert.deepEqual(rows.map(r => r.on_class), ['booked', 'no_show', null, null])
    assert.equal((await bookAs(one, classId, booked)).body.error, 'already_booked')
    assert.equal((await bookAs(one, classId, absent)).body.error, 'already_no_show')
  })

  /* ── who is found, and in what order ────────────────────────────────── */

  test('CUS-51 a name that starts with the term comes first, past more than ten members only an email matched', async () => {
    const term = `zq${run}`
    for (let n = 0; n < 12; n++) await member(one, `Aa${String(n).padStart(2, '0')} Hex`, { email: fixtures.at(`${term}-${n}`) })
    const inside = await member(one, `Abzq${run} Ng`)
    const last = await member(one, `Yusuf Zq${run}son`)
    const hyphened = await member(one, `Mei-ZQ${run} Tan`)
    const first = await member(one, `Zq${run} Lim`)
    const classId = await addClass(one)

    const { members: rows, more } = await found(one, classId, ` ${term.toUpperCase()} `)
    assert.equal(rows.length, 10)
    assert.equal(more, true)
    assert.deepEqual(rows.slice(0, 4).map(r => r.id), [hyphened, last, first, inside])
    assert.deepEqual(rows.map(r => r.matched_by), [...Array(4).fill('name'), ...Array(6).fill('email')])
    assert.deepEqual(rows.slice(4).map(r => r.name), [0, 1, 2, 3, 4, 5].map(n => `Aa0${n} Hex`), 'by name within the group')

    const coach = await found(one, classId, term, 'instructor')
    assert.deepEqual(coach.members.map(r => r.id), rows.map(r => r.id), 'an Instructor is given the same order')
    assert.equal(coach.more, true)
    assert.equal((await found(one, classId, `zq${run}son`)).more, false)
  })

  test('CUS-51 a term is matched as it is typed: an underscore or a percent sign is not a wildcard', async () => {
    const byEmail = await member(one, 'Plain Underscore', { email: fixtures.at(`wi_ld${run}`) })
    await member(one, `Wixld${run} Tan`)
    const classId = await addClass(one)
    const { members: rows } = await found(one, classId, `wi_ld${run}`)
    assert.deepEqual(rows.map(r => [r.id, r.matched_by]), [[byEmail, 'email']])
    assert.deepEqual((await found(one, classId, `wi%${run}`)).members, [])
  })

  test('CUS-52 no response carries an email, and an Instructor’s no phone, though both still find the member', async () => {
    const email = fixtures.at(`hidden-${run}`)
    const clientId = await member(one, `Plain Name`, { email, phone: '+65 8765 4321' })
    const classId = await addClass(one)

    const byEmail = await found(one, classId, `hidden-${run}`)
    assert.deepEqual(byEmail.members.map(r => [r.id, r.phone, r.matched_by]), [[clientId, '+65 8765 4321', 'email']])
    const byPhone = (await found(one, classId, '87654321', 'instructor')).members.find(r => r.id === clientId)
    assert.equal(byPhone?.matched_by, 'phone')

    for (const surface of ['admin', 'instructor'] as const) {
      for (const q of [`hidden-${run}`, '8765 4321']) {
        const text = JSON.stringify(await found(one, classId, q, surface))
        assert.ok(!text.includes(DOMAIN), `${surface} ${q}: no email`)
        assert.equal(text.includes('8765 4321'), surface === 'admin', `${surface} ${q}: phone`)
        assert.equal(/"phone":/.test(text), surface === 'admin')
      }
    }
  })

  test('CUS-53 another studio’s members, packages and classes are never read, nor a blocked member', async () => {
    const name = `Shared${run}`
    const mine = await member(one, name)
    const theirs = await member(two, name)
    await holds(two, theirs)
    await member(one, name, { deleted_at: new Date().toISOString() })
    const classId = await addClass(one)

    const { members: rows } = await found(one, classId, name)
    assert.deepEqual(rows.map(r => [r.id, r.reason]), [[mine, 'no_package']])
    assert.deepEqual((await found(two, await addClass(two), name)).members.map(r => r.id), [theirs])
    const across = await searchAs(one.admin, 'admin', await addClass(two), name)
    assert.deepEqual([across.status, across.body.error], [404, 'class_not_found'])
  })

  test('CUS-53 an Instructor searches only for a class they lead, and only with Manage rosters; nobody for a cancelled one', async () => {
    const classId = await addClass(one)
    const other = await searchAs(one.otherCoach, 'instructor', classId, 'an')
    assert.deepEqual([other.status, other.body.error], [403, 'not_your_session'])

    const permit = (list: string) =>
      harness.db.execute(sql`UPDATE instructors SET permissions = ${list}::instructor_permission[] WHERE staff_user_id = ${one.coach.row.id}`)
    await permit('{schedule_classes}')
    try {
      const barred = await searchAs(one.coach, 'instructor', classId, 'an')
      assert.deepEqual([barred.status, barred.body.error], [403, 'forbidden_permission'])
    } finally {
      await permit('{schedule_classes,take_pt_bookings,manage_rosters}')
    }

    const cancelled = await searchAs(one.admin, 'admin', await addClass(one, { lifecycle: 'cancelled' }), 'an')
    assert.deepEqual([cancelled.status, cancelled.body.error], [404, 'class_not_found'])
    assert.equal((await searchAs(one.admin, 'admin', classId, ' ')).status, 400)
  })

  test('CUS-54 ten members take as many queries as one', async () => {
    const classId = await addClass(one)
    for (let n = 0; n < 10; n++) {
      const clientId = await member(one, n === 0 ? `Many${run} Solo${run}` : `Many${run} ${n}`)
      await holds(one, clientId)
      await holds(one, clientId, plan(one))
    }
    const queries = mock.method(PostgresJsSession.prototype, 'prepareQuery')
    const countFor = async (q: string, rows: number) => {
      queries.mock.resetCalls()
      assert.equal((await found(one, classId, q)).members.length, rows)
      return queries.mock.callCount()
    }
    try {
      // Once first, so anything the app reads and keeps is not counted against either.
      await countFor(`Solo${run}`, 1)
      const forOne = await countFor(`Solo${run}`, 1)
      assert.ok(forOne > 0, 'the queries are being counted')
      assert.equal(await countFor(`Many${run}`, 10), forOne)
    } finally {
      queries.mock.restore()
    }
  })
})
