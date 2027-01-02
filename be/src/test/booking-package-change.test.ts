import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, beforeEach, describe, test } from 'node:test'
import { and, asc, eq, sql } from 'drizzle-orm'
import { integrationTestsEnabled, inTenantContext, SKIP_REASON, startTestApp, type TestApp } from './harness'
import { inFlightTogether } from './in-flight'
import { memberFixtures, type Staff } from './member-fixtures'

/**
 * A Package change (be/CONTEXT.md § Package change), over real HTTP: an Admin
 * changes which of a member's packages pays for one class booking. Each booking
 * is made through the staff booking route, so its charge, its Credit movement
 * and its package's Activation are the ones a real booking leaves.
 */

const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR
const REASON = 'Client wants this class on the new package'

describe('an Admin changes which package pays for a class booking', { skip: integrationTestsEnabled ? false : SKIP_REASON }, () => {
  let harness!: TestApp
  let schema!: typeof import('../db/schema')
  let fixtures!: ReturnType<typeof memberFixtures>
  let trials!: typeof import('../services/packages/trial-standing')
  let one!: Studio
  let two!: Studio

  type Member = Awaited<ReturnType<typeof fixtures.memberAt>>
  type Studio = {
    id: string
    slug: string
    admin: Staff
    coach: Staff
    locationId: string
    roomId: string
    otherLocationId: string
    otherRoomId: string
    entityId: string
    otherEntityId: string
    classTypeId: string
    /** Catalogue packages: a 10-credit bundle, a plan, and a bundle of another Entity. */
    bundle: string
    plan: string
    otherEntityBundle: string
    pt: string
  }
  type Kind = 'credit_bundle' | 'unlimited' | 'pt'

  const run = Date.now().toString(36)
  const DOMAIN = `pkgchange-${run}.test`
  /** Where the app's clock stands. Close to the real time, which a Refund's Void still reads. */
  const T = new Date(Math.floor(Date.now() / 1000) * 1000)
  const fromNow = (ms: number) => new Date(T.getTime() + ms)

  /* ── fixtures ───────────────────────────────────────────────────────── */

  let members = 0
  const member = (at: Studio = one): Promise<Member> =>
    fixtures.memberAt(at, at.admin.headers, fixtures.at(`member-${members++}`))

  /** A package the member holds: running for 60 days unless `endsIn` says otherwise, Not started on null. */
  async function holds(
    who: Member,
    kind: Kind = 'credit_bundle',
    opts: {
      credits?: number
      endsIn?: number | null
      validityDays?: number
      locationId?: string
      addOn?: boolean
      source?: string | null
      sale?: Record<string, unknown>
      isTrial?: boolean
      boughtIn?: number
      at?: Studio
    } = {},
  ): Promise<string> {
    const at = opts.at ?? one
    const unlimited = kind === 'unlimited'
    const purchase =
      opts.sale &&
      (await fixtures.insertRow('purchases', at.id, {
        client_id: who.clientId,
        kind: kind === 'pt' ? 'pt_package' : 'class_package',
        total_sgd: '400.00',
        amount_paid_sgd: '0.00',
        status: 'paid',
        ...opts.sale,
      }))
    const row = await fixtures.insertRow('client_packages', at.id, {
      client_id: who.clientId,
      kind,
      source_class_package_id: kind === 'pt' ? null : opts.source === undefined ? (unlimited ? at.plan : at.bundle) : opts.source,
      source_pt_package_id: kind === 'pt' ? at.pt : null,
      location_id: unlimited ? (opts.locationId ?? at.locationId) : null,
      duration_months: unlimited ? 1 : null,
      validity_days: unlimited ? null : (opts.validityDays ?? 90),
      cross_location_paid_sgd: opts.addOn ? '50.00' : null,
      credits_or_sessions_remaining: unlimited ? null : (opts.credits ?? 5),
      expires_at: opts.endsIn === null ? null : fromNow(opts.endsIn ?? 60 * DAY).toISOString(),
      active: true,
      is_trial: opts.isTrial ?? false,
      amount_paid_sgd: '400.00',
      list_price_sgd: '400.00',
      purchased_at: fromNow(opts.boughtIn ?? -90 * DAY).toISOString(),
      purchase_id: purchase ? purchase.id : null,
    })
    return row.id as string
  }

  // Each class takes an hour of its own, so a member is never in two at once.
  let slots = 0
  async function addClass(
    opts: { startsIn?: number; creditCost?: number; atOther?: boolean; at?: Studio } = {},
  ): Promise<string> {
    const at = opts.at ?? one
    const startsAt = fromNow(opts.startsIn ?? -2 * DAY - slots++ * HOUR)
    const row = await fixtures.insertRow('classes', at.id, {
      class_type_id: at.classTypeId,
      main_instructor_id: at.coach.row.id,
      location_id: opts.atOther ? at.otherLocationId : at.locationId,
      room_id: opts.atOther ? at.otherRoomId : at.roomId,
      starts_at: startsAt.toISOString(),
      ends_at: new Date(startsAt.getTime() + HOUR).toISOString(),
      capacity_online: 10,
      credit_cost: opts.creditCost ?? 1,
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

  function expect(res: Reply, status: number, error?: string, reason?: string): Record<string, any> {
    assert.equal(res.status, status, JSON.stringify(res.body))
    if (error) assert.equal(res.body.error, error)
    if (reason) assert.equal(res.body.reason, reason, JSON.stringify(res.body))
    return res.body
  }

  const book = async (who: Member, classId: string, packageId: string, at: Studio = one): Promise<string> => {
    const res = await call('POST', at.admin.headers, `/portal/admin/schedule/classes/${classId}/bookings`, {
      client_id: who.clientId,
      client_package_id: packageId,
      allow_clash: true,
    })
    return expect(res, 201).booking_id as string
  }
  const options = (bookingId: string, as: Staff = one.admin) =>
    call('GET', as.headers, `/portal/admin/bookings/${bookingId}/package-options`)
  const preview = (bookingId: string, from: string, to: string, as: Staff = one.admin) =>
    call(
      'GET',
      as.headers,
      `/portal/admin/bookings/${bookingId}/package-change?current_client_package_id=${from}&client_package_id=${to}`,
    )
  const change = (bookingId: string, from: string, to: string, as: Staff = one.admin, reason: string | undefined = REASON) =>
    call('POST', as.headers, `/portal/admin/bookings/${bookingId}/package-change`, {
      current_client_package_id: from,
      client_package_id: to,
      ...(reason === undefined ? {} : { reason }),
    })
  const mark = (bookingId: string, attended: boolean) =>
    call('POST', one.admin.headers, '/portal/admin/check-in/manual', { booking_id: bookingId, attended })
  const noShow = (bookingId: string) => call('POST', one.admin.headers, `/portal/admin/bookings/${bookingId}/no-show`)
  const staffCancel = (bookingId: string, credit: 'return' | 'keep') =>
    call('POST', one.admin.headers, `/portal/admin/bookings/${bookingId}/cancel`, { credit })
  const refund = (who: Member, packageId: string) =>
    call('POST', one.admin.headers, `/portal/admin/clients/${who.clientId}/packages/${packageId}/refund`, { reason: 'asked' })
  const history = async (who: Member, packageId: string): Promise<Record<string, any>[]> =>
    expect(
      await call('GET', one.admin.headers, `/portal/admin/clients/${who.clientId}/packages/${packageId}/credit-history`),
      200,
    ).movements

  /* ── state ──────────────────────────────────────────────────────────── */

  const pkg = async (id: string) => {
    const [row] = await harness.db.select().from(schema.clientPackages).where(eq(schema.clientPackages.id, id))
    assert.ok(row)
    return row
  }
  const left = async (id: string) => (await pkg(id)).creditsOrSessionsRemaining
  const booking = async (id: string) => {
    const [row] = await harness.db.select().from(schema.bookings).where(eq(schema.bookings.id, id))
    assert.ok(row)
    return row
  }
  const paidBy = async (id: string) => {
    const b = await booking(id)
    return [b.clientPackageId, b.creditsOrSessionsUsed]
  }
  const movements = (packageId: string) =>
    harness.db
      .select()
      .from(schema.creditMovements)
      .where(eq(schema.creditMovements.clientPackageId, packageId))
      .orderBy(asc(schema.creditMovements.createdAt))
  const auditOf = (who: Member) =>
    harness.db
      .select()
      .from(schema.auditLog)
      .where(and(eq(schema.auditLog.targetId, who.clientId), eq(schema.auditLog.action, 'booking_package_changed')))

  /** Everything a refused change must leave alone. */
  const stateOf = async (bookingId: string, ...packageIds: string[]) => ({
    booking: await booking(bookingId),
    packages: await Promise.all(packageIds.map(pkg)),
    movements: (await Promise.all(packageIds.map(movements))).map(m => m.length),
  })

  /** The preview and the change both refuse with this reason, and nothing has moved. */
  async function refusesBoth(bookingId: string, from: string, to: string, reason: string, message?: RegExp) {
    const before = await stateOf(bookingId, from, to)
    for (const res of [await preview(bookingId, from, to), await change(bookingId, from, to)]) {
      const body = expect(res, 409, 'package_change_not_allowed', reason)
      assert.ok(body.message, 'says why')
      if (message) assert.match(body.message, message)
    }
    assert.deepEqual(await stateOf(bookingId, from, to), before)
  }

  async function studio(tenant: TestApp['tenants']['one']): Promise<Studio> {
    const at = tenant.slug
    const admin = await fixtures.staffAt(tenant, fixtures.at(`admin-${at}`), 'admin')
    const coach = await fixtures.staffAt(tenant, fixtures.at(`coach-${at}`), 'instructor')
    await fixtures.insertRow('instructors', tenant.id, { staff_user_id: coach.row.id })
    const place = async (name: string) => {
      const location = await fixtures.insertRow('locations', tenant.id, { name: `${name} ${run}` })
      const room = await fixtures.insertRow('rooms', tenant.id, { location_id: location.id, name: `${name} room ${run}` })
      return [location.id as string, room.id as string] as const
    }
    const [locationId, roomId] = await place('Change harbour')
    const [otherLocationId, otherRoomId] = await place('Change parkside')
    const entity = async (name: string) =>
      (await fixtures.insertRow('entities', tenant.id, { name: `${name} ${run}`, slug: `${name.toLowerCase()}-${run}` })).id as string
    const entityId = await entity('Changeyoga')
    const otherEntityId = await entity('Changepilates')
    const catalogue = async (name: string, values: Record<string, unknown>) =>
      (await fixtures.insertRow('class_packages', tenant.id, { name: `${name} ${run}`, entity_id: entityId, ...values })).id as string
    return {
      ...tenant,
      admin,
      coach,
      locationId,
      roomId,
      otherLocationId,
      otherRoomId,
      entityId,
      otherEntityId,
      classTypeId: (await fixtures.insertRow('class_types', tenant.id, { name: `Change type ${run}`, entity_id: entityId })).id as string,
      bundle: await catalogue('Ten classes', { kind: 'credit_bundle', credits: 10, validity_days: 90 }),
      plan: await catalogue('Unlimited month', { kind: 'unlimited', credits: null, validity_days: null, duration_months: 1 }),
      otherEntityBundle: await catalogue('Pilates ten', { kind: 'credit_bundle', credits: 10, validity_days: 90, entity_id: otherEntityId }),
      pt: (
        await fixtures.insertRow('pt_packages', tenant.id, {
          name: `Five private ${run}`,
          entity_id: entityId,
          session_type: '1on1',
          num_sessions: 5,
          validity_days: 90,
        })
      ).id as string,
    }
  }

  before(async () => {
    harness = await startTestApp()
    schema = await import('../db/schema')
    trials = inTenantContext(await import('../services/packages/trial-standing'))
    fixtures = memberFixtures(harness, schema, DOMAIN)
    one = await studio(harness.tenants.one)
    two = await studio(harness.tenants.two)
  })

  beforeEach(() => harness.clock.set(T))

  after(async () => {
    if (!harness) return
    await fixtures.cleanup()
    await harness.close()
  })

  /* ── reading ────────────────────────────────────────────────────────── */

  test('PKG-111 PKG-112 staff read what pays now, and the member’s other packages in two groups, each that can’t pay with why', async () => {
    const who = await member()
    const paying = await holds(who, 'credit_bundle', { credits: 2 })
    const plan = await holds(who, 'unlimited', { endsIn: 24 * DAY })
    const waiting = await holds(who, 'credit_bundle', { credits: 10, endsIn: null, validityDays: 30 })
    const pt = await holds(who, 'pt', { credits: 3 })
    const elsewhere = await holds(who, 'unlimited', { locationId: one.otherLocationId })
    const pilates = await holds(who, 'credit_bundle', { source: one.otherEntityBundle })
    const spent = await holds(who, 'credit_bundle', { credits: 0 })
    const expired = await holds(who, 'credit_bundle', { credits: 1, endsIn: -20 * DAY })
    const classId = await addClass()
    const id = await book(who, classId, paying)

    const res = expect(await options(id), 200)
    assert.deepEqual(res.booking, {
      id,
      client: { id: who.clientId, name: 'Ada Lovelace' },
      class: {
        id: classId,
        title: `Change type ${run}`,
        starts_at: (await harness.db.select().from(schema.classes).where(eq(schema.classes.id, classId)))[0]!.startsAt.toISOString(),
        location: { id: one.locationId, name: `Change harbour ${run}` },
      },
      credits_used: 1,
    })
    assert.deepEqual(res.current, {
      client_package_id: paying,
      name: `Ten classes ${run}`,
      kind: 'credit_bundle',
      remaining: 1,
      total: 10,
      expires_at: fromNow(60 * DAY).toISOString(),
      not_started: false,
      purchased_at: fromNow(-90 * DAY).toISOString(),
      amount_paid_sgd: '400.00',
    })
    assert.equal(res.blocked, null)
    assert.deepEqual(
      res.can_pay.map((p: any) => [p.client_package_id, p.remaining, p.credits_charged, p.starts_until, p.reason]),
      [
        [plan, null, 0, null, null],
        [waiting, 10, 1, fromNow(30 * DAY).toISOString(), null],
      ],
    )
    assert.deepEqual(
      Object.fromEntries(res.cannot_pay.map((p: any) => [p.client_package_id, [p.reason, p.reason_text.replace(/\d+ \w+ \d{4}/, 'DATE')]])),
      {
        [pt]: ['private_training_only', 'For private training only'],
        [elsewhere]: ['location_not_covered', `For Change parkside ${run} only`],
        [pilates]: ['not_for_class', 'Not for this class'],
        [spent]: ['insufficient_credits', 'No credits left'],
        [expired]: ['plan_expires_before_class', 'Expired DATE, before this class'],
      },
    )
  })

  /* ── moving the charge ──────────────────────────────────────────────── */

  test('PKG-113 bundle to bundle: one credit back, one used, each movement naming the booking and the Admin, whatever the attendance, which stays as it was', async () => {
    for (const attendance of ['booked', 'attended', 'no_show'] as const) {
      const who = await member()
      const from = await holds(who)
      const to = await holds(who, 'credit_bundle', { credits: 20 })
      const id = await book(who, await addClass(), from)
      if (attendance === 'attended') expect(await mark(id, true), 200)
      if (attendance === 'no_show') expect(await noShow(id), 200)
      const was = await booking(id)
      const marks = () => harness.db.select().from(schema.checkIns).where(eq(schema.checkIns.bookingId, id))
      const wasMarked = await marks()
      assert.equal(wasMarked.length, attendance === 'attended' ? 1 : 0)
      const endedAt = (await pkg(from)).expiresAt

      const shown = expect(await preview(id, from, to), 200)
      assert.deepEqual([shown.from.remaining, shown.from.remaining_after, shown.from.credits_returned], [4, 5, 1])
      assert.deepEqual([shown.to.remaining, shown.to.remaining_after, shown.to.credits_charged], [20, 19, 1])
      assert.deepEqual(shown.warnings, [])
      assert.deepEqual(await paidBy(id), [from, 1], 'a preview moves nothing')
      assert.equal(await left(from), 4)

      assert.deepEqual(expect(await change(id, from, to), 200), shown, 'the change does what the preview said')

      assert.deepEqual([await left(from), await left(to)], [5, 19], attendance)
      assert.deepEqual(await booking(id), { ...was, clientPackageId: to, creditsOrSessionsUsed: 1 })
      assert.deepEqual(await marks(), wasMarked)
      assert.deepEqual((await pkg(from)).expiresAt, endedAt)

      const back = (await movements(from)).at(-1)!
      assert.deepEqual(
        [back.cause, back.delta, back.balanceAfter, back.bookingId, back.actor, back.actedByStaffId, back.note],
        ['returned', 1, 5, id, 'staff', one.admin.row.id, `Class moved to Ten classes ${run}: ${REASON}`],
      )
      const taken = (await movements(to)).find(m => m.cause === 'booked')!
      assert.deepEqual(
        [taken.delta, taken.balanceAfter, taken.bookingId, taken.actor, taken.actedByStaffId, taken.note],
        [-1, 19, id, 'staff', one.admin.row.id, `Class moved from Ten classes ${run}: ${REASON}`],
      )
    }
  })

  test('PKG-114 bundle to Unlimited gives one back and uses nothing, Unlimited to bundle uses one, and Unlimited to Unlimited moves no credit', async () => {
    const who = await member()
    const bundle = await holds(who)
    const plan = await holds(who, 'unlimited')
    const other = await holds(who, 'unlimited')
    const id = await book(who, await addClass(), bundle)

    const toPlan = expect(await change(id, bundle, plan), 200)
    assert.deepEqual([toPlan.from.remaining_after, toPlan.to.remaining_after, toPlan.to.credits_charged], [5, null, 0])
    assert.deepEqual(await paidBy(id), [plan, 0])
    assert.equal(await left(bundle), 5)

    const toOther = expect(await change(id, plan, other), 200)
    assert.deepEqual([toOther.from.credits_returned, toOther.from.remaining_after, toOther.to.credits_charged], [0, null, 0])
    assert.deepEqual(await paidBy(id), [other, 0])

    expect(await change(id, other, bundle), 200)
    assert.deepEqual(await paidBy(id), [bundle, 1])
    assert.equal(await left(bundle), 4)
    for (const p of [plan, other]) {
      assert.equal(await left(p), null)
      assert.deepEqual(await movements(p), [], 'a plan has no credits to move')
    }
    assert.equal((await auditOf(who)).length, 3, 'every change is on record, a plan’s too')
  })

  test('PKG-115 exactly what the booking was charged goes back, though the class costs something else by now', async () => {
    const who = await member()
    const from = await holds(who)
    const to = await holds(who)
    const plan = await holds(who, 'unlimited')
    const classId = await addClass({ creditCost: 2 })
    const id = await book(who, classId, from)
    await harness.db.update(schema.classes).set({ creditCost: 3 }).where(eq(schema.classes.id, classId))

    expect(await change(id, from, to), 200)
    assert.deepEqual([await left(from), await left(to)], [5, 3])
    expect(await change(id, to, plan), 200)
    assert.equal(await left(to), 5)
    // Off a plan nothing was ever charged, so it costs what the class costs now.
    expect(await change(id, plan, from), 200)
    assert.deepEqual(await paidBy(id), [from, 3])
    assert.equal(await left(from), 2)
  })

  test('PKG-141 a booking brought back with no credit taken costs what it was last charged, and one booked free stays free, whatever the class costs by now', async () => {
    const who = await member()
    const from = await holds(who)
    const to = await holds(who)
    const cost = (classId: string, creditCost: number) =>
      harness.db.update(schema.classes).set({ creditCost }).where(eq(schema.classes.id, classId))

    const freeClass = await addClass({ creditCost: 0 })
    const free = await book(who, freeClass, from)
    await cost(freeClass, 2)
    assert.equal(expect(await change(free, from, to), 200).to.credits_charged, 0)
    assert.deepEqual([await paidBy(free), await left(to)], [[to, 0], 5])

    const classId = await addClass({ creditCost: 2 })
    const unpaid = await book(who, classId, from)
    const status = async (was: string, to: string) =>
      expect(await call('POST', one.admin.headers, `/portal/admin/bookings/${unpaid}/status`, { from: was, to }), 200)
    await status('booked', 'cancelled')
    await harness.db.update(schema.clientPackages).set({ creditsOrSessionsRemaining: 0, active: false }).where(eq(schema.clientPackages.id, from))
    await status('cancelled', 'attended')
    assert.deepEqual(await paidBy(unpaid), [from, 0])
    await cost(classId, 4)
    const plan = expect(await change(unpaid, from, to), 200)
    assert.deepEqual([plan.from.credits_returned, plan.to.credits_charged], [0, 2])
    assert.deepEqual([await paidBy(unpaid), await left(from), await left(to)], [[to, 2], 0, 3])
  })

  test('PKG-116 the credit goes back to a package that has expired, with a warning, and the package keeps its dates and never returns to Not started', async () => {
    const who = await member()
    const from = await holds(who, 'credit_bundle', { endsIn: null, credits: 1, validityDays: 30 })
    const to = await holds(who)
    const id = await book(who, await addClass(), from)
    const started = (await pkg(from)).expiresAt
    assert.deepEqual(started, fromNow(30 * DAY))

    // This was its only class, and it stays started.
    expect(await change(id, from, to), 200)
    assert.deepEqual([(await pkg(from)).expiresAt, await left(from), (await pkg(from)).active], [started, 1, true])
    expect(await change(id, to, from), 200)

    const over = fromNow(-DAY)
    await harness.db.update(schema.clientPackages).set({ expiresAt: over }).where(eq(schema.clientPackages.id, from))
    const shown = expect(await preview(id, from, to), 200)
    assert.deepEqual(shown.warnings.map((w: any) => w.code), ['returned_credit_unusable'])
    assert.match(shown.warnings[0].message, /Ada Lovelace can’t use it unless the package is extended/)
    expect(await change(id, from, to), 200)
    const old = await pkg(from)
    assert.deepEqual([old.expiresAt, old.creditsOrSessionsRemaining, old.active], [over, 1, false])
    assert.deepEqual((await movements(from)).slice(-1).map(m => [m.cause, m.balanceAfter]), [['returned', 1]])
  })

  test('PKG-117 choosing a Not started package starts it from the moment of the change, as the preview said, and a class past the end it would get is refused', async () => {
    const who = await member()
    const from = await holds(who, 'credit_bundle', { endsIn: 200 * DAY })
    const waiting = await holds(who, 'credit_bundle', { endsIn: null, validityDays: 30, credits: 20 })
    const past = await book(who, await addClass({ startsIn: -5 * DAY }), from)

    const shown = expect(await preview(past, from, waiting), 200)
    const end = fromNow(30 * DAY)
    assert.deepEqual([shown.to.not_started, shown.to.expires_at, shown.to.expires_at_after], [true, null, end.toISOString()])
    assert.deepEqual(shown.warnings.map((w: any) => w.code), ['starts_package'])
    assert.equal((await pkg(waiting)).expiresAt, null, 'a preview starts nothing')
    assert.deepEqual(expect(await change(past, from, waiting), 200), shown)
    assert.deepEqual((await pkg(waiting)).expiresAt, end, 'from now, not from the class five days ago')

    const second = await holds(who, 'credit_bundle', { endsIn: null, validityDays: 30 })
    const within = await book(who, await addClass({ startsIn: 30 * DAY }), from)
    expect(await preview(within, from, second), 200)
    const beyond = await book(who, await addClass({ startsIn: 30 * DAY + HOUR }), from)
    await refusesBoth(beyond, from, second, 'plan_expires_before_class', /Would expire/)
    assert.equal((await pkg(second)).expiresAt, null)
  })

  test('PKG-118 a package valid when the class started may pay though it has expired since, or was bought after the class; one that had ended by then may not', async () => {
    const who = await member()
    const from = await holds(who)
    const id = await book(who, await addClass({ startsIn: -5 * DAY }), from)
    const since = await holds(who, 'credit_bundle', { endsIn: -DAY })
    const before = await holds(who, 'credit_bundle', { endsIn: -6 * DAY })
    const later = await holds(who, 'credit_bundle', { boughtIn: -HOUR })

    await refusesBoth(id, from, before, 'plan_expires_before_class', /Expired .*, before this class/)
    expect(await change(id, from, since), 200)
    const ended = await pkg(since)
    assert.deepEqual([ended.creditsOrSessionsRemaining, ended.active], [4, false])
    expect(await change(id, since, later), 200)
    assert.deepEqual([await left(since), await left(later)], [5, 4])
  })

  /* ── refusals ───────────────────────────────────────────────────────── */

  test('PKG-119 a class of up to 30 of the studio’s days ago may be changed, and an older one is refused and points to the customer page', async () => {
    const who = await member()
    const from = await holds(who)
    const to = await holds(who)
    // 00:10 in Singapore: 30 calendar days ago began less than 30 times 24 hours and 10 minutes ago.
    const today = new Date(T.getTime() + 8 * HOUR).toISOString().slice(0, 10)
    const at = (days: number, time: string) => new Date(Date.parse(`${today}T${time}:00+08:00`) + days * DAY)
    const asked = at(0, '00:10')
    const oldest = await book(who, await addClass({ startsIn: at(-30, '00:05').getTime() - T.getTime() }), from)
    const tooOld = await book(who, await addClass({ startsIn: at(-31, '23:55').getTime() - T.getTime() }), from)

    harness.clock.set(asked)
    expect(await preview(oldest, from, to), 200)
    await refusesBoth(tooOld, from, to, 'class_too_old', /more than 30 days ago.*customer page/)
    const read = expect(await options(tooOld), 200)
    assert.equal(read.blocked.reason, 'class_too_old')
    assert.equal(read.current.client_package_id, from, 'what paid is still shown')
    assert.deepEqual([read.can_pay, read.cannot_pay], [[], []])
  })

  test('PKG-120 a booking that is cancelled, late or not, on a cancelled class, paid by ClassPass or a refunded package, or with no package recorded is refused, and says why', async () => {
    const who = await member()
    const from = await holds(who, 'credit_bundle', { credits: 10 })
    const to = await holds(who)
    const upcoming = () => addClass({ startsIn: 3 * DAY + slots++ * HOUR })

    const late = await book(who, await upcoming(), from)
    expect(await staffCancel(late, 'keep'), 200)
    await refusesBoth(late, from, to, 'booking_cancelled')
    const cancelled = await book(who, await upcoming(), from)
    expect(await staffCancel(cancelled, 'return'), 200)
    await refusesBoth(cancelled, from, to, 'booking_cancelled')

    const offClass = await addClass()
    const off = await book(who, offClass, from)
    await harness.db.update(schema.classes).set({ lifecycle: 'cancelled' }).where(eq(schema.classes.id, offClass))
    await refusesBoth(off, from, to, 'class_cancelled')

    const classId = await addClass()
    const visit = async (values: Record<string, unknown>) =>
      (
        await fixtures.insertRow('bookings', one.id, {
          client_id: who.clientId,
          class_id: classId,
          client_package_id: null,
          state: 'confirmed',
          credits_or_sessions_used: 0,
          ...values,
        })
      ).id as string
    await refusesBoth(await visit({ source: 'classpass', classpass_reservation_id: `r-${run}` }), from, to, 'classpass')
    const unpaid = await visit({})
    await refusesBoth(unpaid, from, to, 'no_package', /customer page/)
    assert.equal(expect(await options(unpaid), 200).current, null)
    // A bundle paid, and nobody recorded how much: what to give back would be a guess.
    await refusesBoth(await visit({ client_package_id: from, credits_or_sessions_used: null }), from, to, 'charge_unknown')

    const session = await fixtures.insertRow('pt_sessions', one.id, { pt_request_id: null })
    const pt = await visit({ kind: 'pt', class_id: null, pt_session_id: session.id, client_package_id: await holds(who, 'pt') })
    const tier = await fixtures.insertRow('workshop_tiers', one.id, {})
    const place = await visit({
      kind: 'workshop',
      class_id: null,
      workshop_id: tier.workshop_id,
      workshop_tier_id: tier.id,
      list_price_sgd: '10.00',
      amount_paid_sgd: '10.00',
    })
    for (const other of [pt, place]) {
      await refusesBoth(other, from, to, 'not_a_class')
      expect(await options(other), 409, 'package_change_not_allowed', 'not_a_class')
    }
  })

  test('PKG-121 a package that is refunded, out of credits, for another location, another Entity or private training, or that the class does not accept can’t be chosen, nor the one that pays already', async () => {
    const who = await member()
    const from = await holds(who)
    const classId = await addClass()
    const id = await book(who, classId, from)

    await refusesBoth(id, from, from, 'same_package')
    await refusesBoth(id, from, await holds(who, 'credit_bundle', { sale: { status: 'refunded' } }), 'package_voided', /Refunded/)
    await refusesBoth(id, from, await holds(who, 'credit_bundle', { credits: 0 }), 'insufficient_credits', /No credits left/)
    await refusesBoth(id, from, await holds(who, 'pt'), 'private_training_only')
    await refusesBoth(id, from, await holds(who, 'credit_bundle', { source: one.otherEntityBundle }), 'not_for_class')
    await refusesBoth(id, from, await holds(who, 'unlimited', { locationId: one.otherLocationId }), 'location_not_covered', /For Change parkside/)

    // With the Cross-Location Add-On the same plan covers this location too.
    const everywhere = await holds(who, 'unlimited', { locationId: one.otherLocationId, addOn: true })
    expect(await preview(id, from, everywhere), 200)

    // The class's own Package rule, as on a booking.
    const plan = await holds(who, 'unlimited')
    await harness.db.update(schema.classes).set({ packageRuleMode: 'except' }).where(eq(schema.classes.id, classId))
    await fixtures.insertRow('class_rule_packages', one.id, { class_id: classId, class_package_id: one.plan })
    await refusesBoth(id, from, plan, 'not_accepted')

    // Off a package that was refunded: refused, its class already run.
    await harness.db.execute(sql`UPDATE class_rule_packages SET class_package_id = ${one.otherEntityBundle} WHERE class_id = ${classId}`)
    const gone = await holds(who, 'credit_bundle', { sale: {} })
    const ran = await book(who, await addClass(), gone)
    expect(await refund(who, gone), 200)
    await refusesBoth(ran, gone, from, 'package_voided', /was refunded/)
    assert.equal(expect(await options(ran), 200).blocked.reason, 'package_voided')
  })

  test('PKG-123 a reason is required, and is kept with both packages, their balances before and after, who and when', async () => {
    const who = await member()
    const from = await holds(who)
    const to = await holds(who, 'credit_bundle', { endsIn: null, validityDays: 30, credits: 20 })
    const classId = await addClass()
    const id = await book(who, classId, from)
    for (const reason of ['', '   ']) assert.equal((await change(id, from, to, one.admin, reason)).status, 400)
    const bare = await call('POST', one.admin.headers, `/portal/admin/bookings/${id}/package-change`, {
      current_client_package_id: from,
      client_package_id: to,
    })
    assert.equal(bare.status, 400)
    assert.deepEqual(await paidBy(id), [from, 1])

    expect(await change(id, from, to), 200)
    const [row, ...more] = await auditOf(who)
    assert.equal(more.length, 0)
    assert.equal(row!.actorStaffId, one.admin.row.id)
    assert.ok(row!.createdAt)
    assert.deepEqual(row!.payload, {
      bookingId: id,
      classId,
      reason: REASON,
      oldPackage: { id: from, name: `Ten classes ${run}`, balanceBefore: 4, balanceAfter: 5, creditsReturned: 1 },
      newPackage: {
        id: to,
        name: `Ten classes ${run}`,
        balanceBefore: 20,
        balanceAfter: 19,
        creditsCharged: 1,
        startedUntil: fromNow(30 * DAY).toISOString(),
      },
    })
    const routeRows = await harness.db.select().from(schema.auditLog).where(sql`${schema.auditLog.action} like ${`%${id}%`}`)
    assert.deepEqual(routeRows.map(r => r.action), [], 'recorded once, not once more by the route')
  })

  /* ── two at once ────────────────────────────────────────────────────── */

  const classOf = async (bookingId: string) => sql`SELECT id FROM classes WHERE id = ${(await booking(bookingId)).classId}`
  const packageRow = (id: string) => sql`SELECT id FROM client_packages WHERE id = ${id}`

  test('PKG-122 the same change pressed twice, or two staff choosing differently at once, moves the credit once, and the second is told to look again', async () => {
    for (const same of [true, false]) {
      const who = await member()
      const from = await holds(who)
      const to = await holds(who)
      const other = await holds(who)
      const id = await book(who, await addClass(), from)
      const second = same ? to : other
      const [won, lost] = await inFlightTogether(harness.db, await classOf(id), [
        () => change(id, from, to),
        () => change(id, from, second),
      ])
      expect(won!, 200)
      assert.match(expect(lost!, 409, 'booking_package_changed').message, /open it again/)
      assert.deepEqual([await left(from), await left(to), await left(other)], [5, 4, 5])
      assert.deepEqual(await paidBy(id), [to, 1])
      // Pressed again later on a screen still showing the old package.
      expect(await change(id, from, second), 409, 'booking_package_changed')
      expect(await preview(id, from, second), 409, 'booking_package_changed')
    }
  })

  test('PKG-122 the last credit pays for a change or for a booking made at the same moment, never both', async () => {
    for (const bookingFirst of [false, true]) {
      const who = await member()
      const from = await holds(who)
      const last = await holds(who, 'credit_bundle', { credits: 1 })
      const id = await book(who, await addClass(), from)
      const next = await addClass({ startsIn: 3 * DAY })
      const moves = () => change(id, from, last)
      const books = () => call('POST', who.headers, '/me/bookings/class', { class_id: next, client_package_id: last })
      const answers = await inFlightTogether(harness.db, packageRow(last), bookingFirst ? [books, moves] : [moves, books])
      const [changed, booked] = bookingFirst ? [answers[1]!, answers[0]!] : [answers[0]!, answers[1]!]
      expect(changed, bookingFirst ? 409 : 200)
      assert.equal(booked.status, bookingFirst ? 201 : 404, JSON.stringify(booked.body))
      assert.equal(await left(last), 0)
      assert.equal(await left(from), bookingFirst ? 4 : 5)
    }
  })

  test('PKG-122 a change and a cancel at the same moment return the credit once, to whichever package paid', async () => {
    for (const cancelFirst of [true, false]) {
      const who = await member()
      const from = await holds(who)
      const to = await holds(who)
      const id = await book(who, await addClass({ startsIn: 3 * DAY }), from)
      const calls = [() => staffCancel(id, 'return'), () => change(id, from, to)]
      const [first, second] = await inFlightTogether(harness.db, await classOf(id), cancelFirst ? calls : calls.reverse())
      expect(first!, 200)
      if (cancelFirst) expect(second!, 409, 'package_change_not_allowed', 'booking_cancelled')
      else expect(second!, 200)
      assert.deepEqual([await left(from), await left(to)], [5, 5])
      assert.equal((await booking(id)).state, 'cancelled')
    }
  })

  test('PKG-122 a package refunded at the same moment is not chosen; one chosen first is Voided with the class it then paid for', async () => {
    for (const refundFirst of [true, false]) {
      const who = await member()
      const from = await holds(who)
      const to = await holds(who, 'credit_bundle', { sale: {} })
      const id = await book(who, await addClass({ startsIn: 3 * DAY }), from)
      const calls = [() => refund(who, to), () => change(id, from, to)]
      const [first, second] = await inFlightTogether(harness.db, packageRow(to), refundFirst ? calls : calls.reverse())
      expect(first!, 200)
      if (refundFirst) {
        expect(second!, 409, 'package_change_not_allowed', 'package_voided')
        assert.deepEqual(await paidBy(id), [from, 1])
        assert.equal((await booking(id)).state, 'confirmed')
        assert.equal(await left(from), 4)
      } else {
        expect(second!, 200)
        assert.equal((await booking(id)).state, 'cancelled')
        assert.equal(await left(from), 5)
      }
      assert.equal((await pkg(to)).active, false)
    }
  })

  test('PKG-122 a refund of the package that paid, at the same moment, takes the class only if it is still on it', async () => {
    for (const refundFirst of [true, false]) {
      const who = await member()
      const from = await holds(who, 'credit_bundle', { sale: {} })
      const to = await holds(who)
      const id = await book(who, await addClass({ startsIn: 3 * DAY }), from)
      const calls = [() => refund(who, from), () => change(id, from, to)]
      const [first, second] = await inFlightTogether(harness.db, await classOf(id), refundFirst ? calls : calls.reverse())
      expect(first!, 200)
      if (refundFirst) expect(second!, 409, 'package_change_not_allowed', 'booking_cancelled')
      else expect(second!, 200)
      assert.equal((await booking(id)).state, refundFirst ? 'cancelled' : 'confirmed')
      assert.equal(await left(to), refundFirst ? 5 : 4)
      assert.equal((await pkg(from)).active, false)
    }
  })

  test('PKG-122 a mark made at the same moment stands on the changed booking, and two classes swapping packages at once both go through', async () => {
    const who = await member()
    const from = await holds(who)
    const to = await holds(who)
    const id = await book(who, await addClass(), from)
    const marks = [() => mark(id, true), () => noShow(id)]
    for (const [i, marked] of marks.entries()) {
      const bookingRow = sql`SELECT id FROM bookings WHERE id = ${id}`
      const [a, b] = i === 0 ? [from, to] : [to, from]
      if (i === 1) expect(await mark(id, false), 200)
      const [moved, put] = await inFlightTogether(harness.db, bookingRow, [() => change(id, a!, b!), marked])
      expect(moved!, 200)
      expect(put!, 200)
      assert.deepEqual(await paidBy(id), [b, 1])
      assert.equal((await booking(id)).checkInState, i === 0 ? 'attended' : 'no_show')
    }
    assert.deepEqual((await history(who, from)).filter(m => m.cause === 'no_show').length, 1)

    const other = await book(who, await addClass(), to)
    const answers = await inFlightTogether(harness.db, packageRow(from < to ? from : to), [
      () => change(id, from, to),
      () => change(other, to, from),
    ])
    for (const answer of answers) expect(answer, 200)
    assert.deepEqual([await paidBy(id), await paidBy(other)], [[to, 1], [from, 1]])
    assert.deepEqual([await left(from), await left(to)], [4, 4])
  })

  /* ── what follows from it ───────────────────────────────────────────── */

  test('PKG-124 a cancel after a change returns the credit to the package that pays now, or keeps that one’s, by the member, staff or the whole class', async () => {
    const cases: [string, (id: string, who: Member, classId: string) => Promise<Reply>, number][] = [
      ['member', (id, who) => call('DELETE', who.headers, `/me/bookings/${id}`), 5],
      ['staff returns', id => staffCancel(id, 'return'), 5],
      ['staff keeps', id => staffCancel(id, 'keep'), 4],
      ['whole class', (_id, _who, classId) => call('POST', one.admin.headers, `/portal/admin/schedule/classes/${classId}/cancel`, { reason: 'Leak' }), 5],
    ]
    for (const [name, cancel, leftOnNew] of cases) {
      const who = await member()
      const from = await holds(who)
      const to = await holds(who)
      const classId = await addClass({ startsIn: 5 * DAY + slots++ * HOUR })
      const id = await book(who, classId, from)
      expect(await change(id, from, to), 200)
      expect(await cancel(id, who, classId), 200)
      assert.equal((await booking(id)).state, 'cancelled', name)
      assert.deepEqual([await left(from), await left(to)], [5, leftOnNew], name)
    }

    // Moved onto a plan, there is no credit to give back to anyone.
    const who = await member()
    const from = await holds(who)
    const plan = await holds(who, 'unlimited')
    const id = await book(who, await addClass({ startsIn: 5 * DAY + slots++ * HOUR }), from)
    expect(await change(id, from, plan), 200)
    assert.equal(expect(await staffCancel(id, 'return'), 200).refund_outcome, 'n_a')
    assert.equal(await left(from), 5)
  })

  test('PKG-125 a Refund after a change reads the classes each package pays for now: the old one is Untouched and takes no class with it, the new one cancels the class still to come', async () => {
    const who = await member()
    const old = await holds(who, 'credit_bundle', { sale: {} })
    const next = await holds(who, 'credit_bundle', { sale: {} })
    const attended = await book(who, await addClass(), old)
    expect(await mark(attended, true), 200)
    const upcoming = await book(who, await addClass({ startsIn: 6 * DAY }), old)
    const notices = async () => {
      const { packages, past_packages } = expect(await call('GET', one.admin.headers, `/portal/admin/clients/${who.clientId}`), 200)
      const all = [...packages, ...past_packages]
      return [old, next].map(id => {
        const p = all.find((x: any) => x.id === id)
        return [p.used_count, p.refund_notice !== null]
      })
    }
    assert.deepEqual(await notices(), [[1, true], [0, false]])
    expect(await change(attended, old, next), 200)
    expect(await change(upcoming, old, next), 200)
    assert.deepEqual(await notices(), [[0, false], [1, true]])

    expect(await refund(who, old), 200)
    assert.deepEqual([(await booking(attended)).state, (await booking(upcoming)).state], ['confirmed', 'confirmed'])
    assert.equal(await left(next), 3)
    expect(await refund(who, next), 200)
    assert.deepEqual([(await booking(attended)).state, (await booking(upcoming)).state], ['confirmed', 'cancelled'])
  })

  test('PKG-126 a No-show moved to another package forfeits that one’s credit: its history says so, the old one’s no longer does, and a mistaken sale it was taken off counts as unused', async () => {
    const who = await member()
    const trial = await holds(who, 'credit_bundle', { isTrial: true, sale: { metadata: { sold_by: 'staff' } } })
    const to = await holds(who)
    const id = await book(who, await addClass(), trial)
    expect(await noShow(id), 200)
    const causes = async (p: string) => (await history(who, p)).map(m => [m.cause, m.delta, m.package_changed])
    assert.deepEqual(await causes(trial), [['no_show', 0, false], ['booked', -1, false]])

    expect(await change(id, trial, to), 200)
    assert.deepEqual(await causes(trial), [['returned', 1, true], ['booked', -1, false]])
    assert.deepEqual(await causes(to), [['no_show', 0, false], ['booked', -1, true]])

    // There and back again: the No-show that stands is the trial's once more, once.
    expect(await change(id, to, trial), 200)
    assert.deepEqual((await causes(trial)).filter(m => m[0] === 'no_show').length, 1)
    assert.deepEqual((await causes(to)).filter(m => m[0] === 'no_show').length, 0)
    expect(await change(id, trial, to), 200)

    // Staff take the trial back: nothing on it was used, so the member may have theirs.
    expect(await refund(who, trial), 200)
    const held = await trials.heldForTrial(one.id, who.clientId)
    assert.deepEqual(held.map(h => h.isTrial), [false])

    // The mark taken back: the credit stays spent on the new package, and no history shows a No-show.
    expect(await mark(id, false), 200)
    assert.deepEqual([...(await causes(trial)), ...(await causes(to))].filter(m => m[0] === 'no_show'), [])
  })

  test('PKG-133 the Admin who changed the package is never named as the one who booked the class or marked the No-show, on a booking from before the Status history', async () => {
    const who = await member()
    const plan = await holds(who, 'unlimited')
    const bundle = await holds(who)
    const other = await holds(who)
    const classId = await addClass()
    const onPlan = await book(who, classId, plan)
    const missed = await book(who, await addClass(), bundle)
    expect(await noShow(missed), 200)
    const forget = (id: string) =>
      harness.db.delete(schema.bookingStatusChanges).where(eq(schema.bookingStatusChanges.bookingId, id))
    for (const id of [onPlan, missed]) await forget(id)
    const changes = async (id: string) =>
      expect(await call('GET', one.admin.headers, `/portal/admin/bookings/${id}/history`), 200).changes
    const inTable = async () => {
      const held = (await booking(missed)).classId
      const { attendance } = expect(await call('GET', one.admin.headers, `/portal/admin/schedule/classes/${held}`), 200)
      return attendance.rows.find((r: any) => r.booking_id === missed).change
    }
    const before = { onPlan: await changes(onPlan), missed: await changes(missed), row: await inTable() }
    // A plan spends nothing, so nobody is on record as having booked that one.
    assert.deepEqual([before.onPlan[0].by, before.missed[0].by, before.row.by], [null, 'staff', 'staff'])

    expect(await change(onPlan, plan, bundle), 200)
    expect(await change(missed, bundle, other), 200)
    assert.deepEqual({ onPlan: await changes(onPlan), missed: await changes(missed), row: await inTable() }, before)
  })

  test('PKG-127 the member reads the move in both packages’ histories without the Admin’s name or reason, and their booking shows the package that pays now', async () => {
    const who = await member()
    const from = await holds(who)
    const plan = await holds(who, 'unlimited')
    const to = await holds(who)
    const id = await book(who, await addClass(), from)
    expect(await change(id, from, to), 200)
    for (const [p, cause] of [[from, 'returned'], [to, 'booked']] as const) {
      const [latest] = expect(await call('GET', who.headers, `/me/packages/${p}/credit-history`), 200).movements
      assert.deepEqual([latest.cause, latest.booking.id, latest.actor, latest.package_changed], [cause, id, 'staff', true])
      assert.ok(!('note' in latest) && !('staff_name' in latest))
    }
    expect(await change(id, to, plan), 200)
    const past = expect(await call('GET', one.admin.headers, `/portal/admin/clients/${who.clientId}`), 200).past_bookings
    assert.deepEqual(past.map((b: any) => [b.booking_id, b.package_name, b.credits_used]), [[id, `Unlimited month ${run}`, 0]])
  })

  /* ── who may ────────────────────────────────────────────────────────── */

  test('PKG-128 only an Admin may: an Instructor is refused on every route, their own class included, and has none of their own', async () => {
    const who = await member()
    const from = await holds(who)
    const to = await holds(who)
    const id = await book(who, await addClass(), from)
    for (const res of [await options(id, one.coach), await preview(id, from, to, one.coach), await change(id, from, to, one.coach)]) {
      expect(res, 403, 'forbidden_role')
    }
    const theirs = await call('POST', one.coach.headers, `/portal/instructor/bookings/${id}/package-change`, {
      current_client_package_id: from,
      client_package_id: to,
      reason: REASON,
    })
    assert.equal(theirs.status, 404)
    assert.deepEqual(await paidBy(id), [from, 1])
  })

  test('PKG-129 another studio’s booking or package, and another member’s package, are not found, and nothing moves', async () => {
    const who = await member()
    const from = await holds(who)
    const id = await book(who, await addClass(), from)
    const neighbour = await member()
    const abroad = await member(two)
    const theirs = await holds(neighbour)
    const foreign = await holds(abroad, 'credit_bundle', { at: two })
    const foreignBooking = await book(abroad, await addClass({ at: two }), foreign, two)
    const foreignOther = await holds(abroad, 'credit_bundle', { at: two })

    for (const other of [theirs, foreign, randomUUID()]) {
      expect(await preview(id, from, other), 404, 'client_package_not_found')
      expect(await change(id, from, other), 404, 'client_package_not_found')
    }
    expect(await options(foreignBooking), 404, 'booking_not_found')
    expect(await preview(foreignBooking, foreign, foreignOther), 404, 'booking_not_found')
    expect(await change(foreignBooking, foreign, foreignOther), 404, 'booking_not_found')
    assert.deepEqual(await paidBy(id), [from, 1])
    assert.deepEqual(await paidBy(foreignBooking), [foreign, 1])
    assert.deepEqual([await left(theirs), await left(foreign), await left(foreignOther)], [5, 4, 5])
  })
})
