/**
 * Admin edits to a client's package wallet — manual credit/session adjustments,
 * absolute balance sets, expiry changes, the Cross-Location Add-On, Home
 * Location moves and a PT Package's Bound Instructor. Every change writes a
 * manual_adjustments ledger row and its Credit movement (`recordAdjustment`;
 * delta=0 for every edit that moves no credits). See be-portal.md §3d.
 */
import { and, eq, gt, inArray, isNull, max } from 'drizzle-orm'
import { db } from '../../db'
import { clientPackages } from '../../db/schema/packages'
import { locations } from '../../db/schema/catalog'
import { staffUsers } from '../../db/schema/identity'
import { bookings } from '../../db/schema/bookings'
import { auditLog } from '../../db/schema/ledger'
import { classes, ptSessions } from '../../db/schema/schedule'
import { BadRequestError, ConflictError, NotFoundError } from '../../shared/errors'
import { now as clockNow } from '../../lib/clock'
import { localDate, zoneFormat } from '../../lib/studio-time'
import { toCents, toSgd } from '../../shared/money'
import { saleLine } from '../billing/purchase-lines'
import { openPurchase } from '../billing/purchases'
import { chosenProcessor } from '../billing/sale-processor'
import { askedProcessor } from '../billing/staff-sale'
import { deliverStaffSale } from '../billing/webhook-handler'
import { tenantTimezone } from '../tenants/tenants'
import { ADD_ON_ATTACHED_REASON, ADD_ON_REMOVED_REASON, holdAddOnSales, keepAddOnSale, keepSaleLocations } from './add-on-sale'
import { isVoided, lockPackages, recordAdjustment, type Tx } from './ledger'
import { listActiveInstructors } from '../schedule/client-catalog'
import { activationExpiry, computeActive } from './validity'
import { boundInstructorChange, homeLocationMove, liveUnlimited } from './purchase'

export type ClientPackageRow = typeof clientPackages.$inferSelect

/**
 * The one lookup every edit on this page starts from. Scoped by Tenant as well
 * as owner, so a package id belonging to another studio's member names nothing
 * — the refusal is `client_package_not_found`, the same answer an id that does
 * not exist gets, and nothing about the row leaks.
 *
 * A Voided package is refused (`package_voided`): its member has been refunded
 * for it, and it stays as the Void left it (be/CONTEXT.md § Void).
 */
async function editablePackage(
  handle: Pick<typeof db, 'select'>,
  input: { tenantId: string; clientId: string; clientPackageId: string },
): Promise<ClientPackageRow> {
  const [row] = await handle
    .select()
    .from(clientPackages)
    .where(
      and(
        eq(clientPackages.tenantId, input.tenantId),
        eq(clientPackages.id, input.clientPackageId),
        eq(clientPackages.clientId, input.clientId),
      ),
    )
    .limit(1)
  if (!row) throw new NotFoundError('client_package_not_found')
  if (await isVoided(handle, input.tenantId, row.id)) throw new ConflictError('package_voided')
  return row
}

/**
 * The most credits or sessions a package may hold after a staff edit: more than
 * a member could use in the ten years a package may run (`MAX_VALIDITY_DAYS`),
 * and far inside the `integer` balance column, which a larger figure overflowed
 * as a 500.
 */
export const MAX_PACKAGE_BALANCE = 10_000

export interface AdjustInput {
  tenantId: string
  clientId: string
  clientPackageId: string
  delta: number
  reason: string
  actedByStaffId: string
}

/**
 * Apply a signed delta to credits_or_sessions_remaining and log it. Blocks
 * adjustments on unlimited packages (no balance) and any result below zero.
 */
export async function adjustBalance(input: AdjustInput): Promise<ClientPackageRow> {
  if (!Number.isInteger(input.delta) || input.delta === 0) {
    throw new BadRequestError('delta_must_be_nonzero_integer')
  }
  if (!input.reason.trim()) throw new BadRequestError('reason_required')

  return db.transaction(async tx => {
    const pkg = await heldEditablePackage(tx, input)
    if (pkg.creditsOrSessionsRemaining === null) {
      throw new BadRequestError('cannot_adjust_unlimited_package')
    }
    return moveBalance(tx, pkg, pkg.creditsOrSessionsRemaining, input)
  })
}

/**
 * `editablePackage` with the row held to the end of the transaction, for an
 * edit worked out from what the row says now. A booking, a cancel or another
 * Admin's edit of the same package waits, or is waited for, so the balance
 * written is never one worked out from a balance since spent.
 */
async function heldEditablePackage(
  tx: Tx,
  input: { tenantId: string; clientId: string; clientPackageId: string },
): Promise<ClientPackageRow> {
  await lockPackages(tx, input.tenantId, { packageIds: [input.clientPackageId] })
  return editablePackage(tx, input)
}

/** Writes `delta` onto a package the caller holds and read `current` from, with its ledger rows. */
async function moveBalance(
  tx: Tx,
  pkg: ClientPackageRow,
  current: number,
  input: AdjustInput,
): Promise<ClientPackageRow> {
  const next = current + input.delta
  if (next < 0) throw new BadRequestError('balance_cannot_go_negative')
  // Only a top-up is held to the most: a balance already above it may still come down.
  if (input.delta > 0 && next > MAX_PACKAGE_BALANCE) {
    throw new BadRequestError('balance_too_large', { max: MAX_PACKAGE_BALANCE })
  }

  // Recompute the consumable flag — adding credits to an exhausted bundle must
  // reactivate it, and zeroing one must deactivate it, without waiting for the
  // nightly expiry sweep.
  const nextActive = computeActive({
    kind: pkg.kind,
    expiresAt: pkg.expiresAt,
    creditsOrSessionsRemaining: next,
  })
  // Topping up a spent package revives it with its expiry untouched, whatever
  // else of its Family is running (be/docs/adr/0010).
  const patch = { active: nextActive, expiresAt: pkg.expiresAt }

  await tx
    .update(clientPackages)
    .set({ creditsOrSessionsRemaining: next, ...patch })
    .where(and(eq(clientPackages.tenantId, input.tenantId), eq(clientPackages.id, pkg.id)))

  await recordAdjustment(tx, {
    tenantId: input.tenantId,
    clientId: input.clientId,
    clientPackageId: pkg.id,
    delta: input.delta,
    reason: input.reason.trim(),
    actedByStaffId: input.actedByStaffId,
  })

  return { ...pkg, creditsOrSessionsRemaining: next, ...patch }
}

export interface SetBalanceInput {
  tenantId: string
  clientId: string
  clientPackageId: string
  balance: number
  reason: string
  actedByStaffId: string
}

/**
 * Set an absolute balance. Computed as a delta against the current value so the
 * ledger stays delta-based; a no-op (delta 0) is rejected.
 */
export async function setBalance(input: SetBalanceInput): Promise<ClientPackageRow> {
  if (!Number.isInteger(input.balance) || input.balance < 0) {
    throw new BadRequestError('balance_must_be_nonnegative_integer')
  }
  if (!input.reason.trim()) throw new BadRequestError('reason_required')
  return db.transaction(async tx => {
    const pkg = await heldEditablePackage(tx, input)
    if (pkg.creditsOrSessionsRemaining === null) {
      throw new BadRequestError('cannot_set_balance_on_unlimited_package')
    }
    const delta = input.balance - pkg.creditsOrSessionsRemaining
    if (delta === 0) throw new BadRequestError('balance_unchanged')
    return moveBalance(tx, pkg, pkg.creditsOrSessionsRemaining, {
      tenantId: input.tenantId,
      clientId: input.clientId,
      clientPackageId: input.clientPackageId,
      delta,
      reason: `Set ${input.balance}: ${input.reason.trim()}`,
      actedByStaffId: input.actedByStaffId,
    })
  })
}

export interface SetCrossLocationInput {
  tenantId: string
  clientId: string
  clientPackageId: string
  /** The amount the Add-On is recorded at, or null to remove it. */
  paidSgd: string | null
  /**
   * How it was paid, for one that is a new sale. Null where nobody said: the
   * portal asks, and one from before it did sends none. Never guessed.
   */
  method?: AddOnMethod | null
  /** Who processed it, for one that is a new sale, which is refused without it: `customer`, or a staff id. */
  processedBy?: string | null
  reason: string
  actedByStaffId: string
}

/** How staff can say an Add-On they attach was paid. */
export const ADD_ON_METHODS = ['card', 'paynow', 'cash', 'bank_transfer'] as const
export type AddOnMethod = (typeof ADD_ON_METHODS)[number]

/**
 * Staff attach, correct or remove a **Cross-Location Add-On** (§5). Logged as a
 * delta-0 manual_adjustment carrying the reason, exactly how an expiry-only edit
 * is already recorded.
 *
 * What the plan carries when they do it says which of the three it is:
 *  - nothing, or one given free: the money is new. It is a sale of its own, on
 *    the day staff record it, so no month already closed moves;
 *  - one that was paid for: they are correcting the amount that sale was
 *    recorded at, and it stays the one sale, on its own day;
 *  - removing it changes what the plan covers, never what was sold.
 */
export async function setCrossLocationAddOn(
  input: SetCrossLocationInput,
): Promise<ClientPackageRow> {
  if (!input.reason.trim()) throw new BadRequestError('reason_required')

  return db.transaction(async tx => {
    await holdAddOnSales(tx, input.tenantId, [input.clientPackageId])
    // Held, so pressing Save twice is one sale and then a correction to the same amount.
    const pkg = await heldEditablePackage(tx, input)
    // Only an Unlimited Plan has a Home Location to extend.
    if (pkg.kind !== 'unlimited') throw new BadRequestError('cross_location_requires_unlimited')
    const newSale =
      input.paidSgd !== null && toCents(input.paidSgd) > 0 && toCents(pkg.crossLocationPaidSgd ?? 0) === 0
    await keepAddOnSale(tx, pkg, newSale ? null : input.paidSgd)

    const reason =
      input.paidSgd === null
        ? `${ADD_ON_REMOVED_REASON}${input.reason.trim()}`
        : `${ADD_ON_ATTACHED_REASON}$${input.paidSgd}: ${input.reason.trim()}`

    await tx
      .update(clientPackages)
      // A new sale's grant fills the column itself, and only one that is empty.
      .set({ crossLocationPaidSgd: newSale ? null : input.paidSgd })
      .where(and(eq(clientPackages.tenantId, input.tenantId), eq(clientPackages.id, pkg.id)))
    if (newSale) await sellAddOn(input, pkg.id, input.paidSgd!)

    await recordAdjustment(tx, {
      tenantId: input.tenantId,
      clientId: input.clientId,
      clientPackageId: pkg.id,
      delta: 0,
      reason,
      actedByStaffId: input.actedByStaffId,
    })

    return { ...pkg, crossLocationPaidSgd: input.paidSgd }
  })
}

/**
 * Record an Add-On staff took the money for, as a **Staff Sale** is recorded: a
 * Purchase, the payment they say they took, a Receipt emailed to the member, and
 * the Add-On on the plan. A Refund of it is given back by hand.
 */
async function sellAddOn(input: SetCrossLocationInput, planId: string, amountSgd: string): Promise<void> {
  const { tenantId, clientId } = input
  const processor = await chosenProcessor(tenantId, input.processedBy)
  const lines = [saleLine({ description: 'Cross-Location Add-On', listPriceSgd: amountSgd })]
  const metadata = {
    kind: 'cross_location_add_on',
    client_package_id: planId,
    client_id: clientId,
    item_name: 'Cross-Location Add-On',
    sold_by: 'staff',
    amount_sgd: amountSgd,
  }
  const purchase = await openPurchase({
    tenantId,
    clientId,
    kind: 'cross_location_add_on',
    totalCents: toCents(amountSgd),
    metadata,
    lines,
    processor,
  })
  await deliverStaffSale(
    tenantId,
    {
      metadata: { ...metadata, purchase_id: purchase.id },
      paymentIntentId: `manual_${purchase.id}`,
      capturedSgd: amountSgd,
    },
    input.method ?? null,
  )
  // As every other Staff Sale leaves one: who added it, for the sale's details.
  await db.insert(auditLog).values({
    tenantId,
    actorStaffId: input.actedByStaffId,
    actorType: 'staff',
    action: 'add_on_sold',
    targetTable: 'client_packages',
    targetId: planId,
    payload: {
      clientId,
      purchaseId: purchase.id,
      totalSgd: toSgd(toCents(amountSgd)),
      method: input.method ?? null,
      ...askedProcessor(input.processedBy),
    },
  })
}

export interface SetHomeLocationInput {
  tenantId: string
  clientId: string
  clientPackageId: string
  /** The Location the member is moved to. */
  locationId: string
  reason: string
  actedByStaffId: string
}

/**
 * Move a member's **Home Location** (§7). Admin only, audited, no frequency
 * limit — the correction for a member who picked the wrong Location at checkout,
 * whose only other route out is a refund and a repurchase.
 *
 * The move takes the member's Activated plan **and** any Dormant renewal in one
 * transaction: `homeLocationMove` decides which, so the rule that keeps two live
 * plans agreeing sits beside the purchase rule it mirrors.
 *
 * Bookings are deliberately untouched, including bookings at the Location being
 * left — correcting a record does not cancel a member's classes.
 */
export async function setHomeLocation(input: SetHomeLocationInput): Promise<ClientPackageRow> {
  if (!input.reason.trim()) throw new BadRequestError('reason_required')

  return db.transaction(async tx => {
    const pkg = await editablePackage(tx, input)

    // Somewhere real, and somewhere classes can still be scheduled — moving a
    // member onto an archived Location strands them exactly as the wrong
    // Location already has.
    const [to] = await tx
      .select({ id: locations.id, name: locations.name, archivedAt: locations.archivedAt })
      .from(locations)
      .where(
        and(
          eq(locations.tenantId, input.tenantId),
          eq(locations.id, input.locationId),
          isNull(locations.deletedAt),
        ),
      )
      .limit(1)
    if (!to) throw new NotFoundError('location_not_found')
    if (to.archivedAt) throw new BadRequestError('location_archived')

    // The same set a renewal is counted against (§6) — read through the
    // transaction's own handle, and never re-derived here.
    const live = await liveUnlimited(input.tenantId, input.clientId, new Date(), tx)

    const move = homeLocationMove(pkg.kind, pkg.id, live, input.locationId)
    if (!move.ok) throw new BadRequestError(move.refusal)

    // Both Locations by name, per plan. There are two studios, so reading the
    // lot costs nothing — and each row states where *that* plan was, which is
    // the whole point on the day two plans disagree.
    const names = new Map(
      (
        await tx
          .select({ id: locations.id, name: locations.name })
          .from(locations)
          .where(eq(locations.tenantId, input.tenantId))
      ).map(l => [l.id, l.name]),
    )
    const wasAt = new Map(live.map(p => [p.id, p.locationId]))

    await holdAddOnSales(tx, input.tenantId, move.moveIds)
    await tx
      .update(clientPackages)
      .set({ locationId: input.locationId })
      .where(
        and(
          eq(clientPackages.tenantId, input.tenantId),
          inArray(clientPackages.id, move.moveIds),
        ),
      )

    // One ledger row per plan moved — the Dormant renewal moved too, and an
    // audit trail that only names one of them hides half the change.
    for (const id of move.moveIds) {
      // What was sold before the move stays at the Location it was sold at.
      await keepSaleLocations(tx, input.tenantId, id, wasAt.get(id) ?? null)
      await recordAdjustment(tx, {
        tenantId: input.tenantId,
        clientId: input.clientId,
        clientPackageId: id,
        delta: 0,
        reason: `Home Location changed from ${names.get(wasAt.get(id) ?? '') ?? 'unknown'} to ${to.name}: ${input.reason.trim()}`,
        actedByStaffId: input.actedByStaffId,
      })
    }

    return { ...pkg, locationId: input.locationId }
  })
}

export interface SetBoundInstructorInput {
  tenantId: string
  clientId: string
  clientPackageId: string
  /** The instructor the package is bound to, or null to reopen it to anyone. */
  instructorId: string | null
  reason: string
  actedByStaffId: string
}

/**
 * Bind, move or clear a purchased PT Package's **Bound Instructor** —
 * the admin-side counterpart to the choice a member makes at checkout, for a
 * package sold open, a member changing coach, or a coach who has left.
 *
 * Sessions already on the calendar are deliberately untouched, exactly as a
 * Home Location move leaves bookings standing: the binding decides who may pick
 * up FUTURE requests, and rewriting a scheduled session under an instructor is
 * a different act with different consequences.
 *
 * The refusals live in `boundInstructorChange` beside the purchase rule, so the
 * dialog and the route stay presentation and plumbing.
 */
export async function setBoundInstructor(
  input: SetBoundInstructorInput,
): Promise<ClientPackageRow> {
  if (!input.reason.trim()) throw new BadRequestError('reason_required')

  return db.transaction(async tx => {
    const pkg = await editablePackage(tx, input)

    // The Tenant's active instructors, read only when there is a pick to check
    // against them — clearing a binding needs no roster. Same set the checkout
    // picker is fed from, so the two paths refuse the same people. Read through
    // the transaction's own handle: tenant context is transaction-local, so a
    // read on another pooled connection is outside it.
    const roster = input.instructorId
      ? (await listActiveInstructors(input.tenantId, tx)).map(i => i.id)
      : []

    const change = boundInstructorChange(pkg.kind, pkg.boundInstructorId, input.instructorId, roster)
    if (!change.ok) throw new BadRequestError(change.refusal)

    // Both names, read by id and not filtered on status: the instructor being
    // moved AWAY from may well be archived by now, and an audit row that calls
    // them "unknown" loses the only record of who the sessions were with.
    const ids = [pkg.boundInstructorId, change.instructorId].filter((v): v is string => v !== null)
    const names = new Map(
      ids.length
        ? (
            await tx
              .select({ id: staffUsers.id, name: staffUsers.name })
              .from(staffUsers)
              .where(and(eq(staffUsers.tenantId, input.tenantId), inArray(staffUsers.id, ids)))
          ).map(s => [s.id, s.name || 'Instructor'])
        : [],
    )
    const who = (id: string | null) => (id ? (names.get(id) ?? 'unknown') : 'anyone')
    const reason = `Bound instructor changed from ${who(pkg.boundInstructorId)} to ${who(change.instructorId)}: ${input.reason.trim()}`

    await tx
      .update(clientPackages)
      .set({ boundInstructorId: change.instructorId })
      .where(and(eq(clientPackages.tenantId, input.tenantId), eq(clientPackages.id, pkg.id)))

    await recordAdjustment(tx, {
      tenantId: input.tenantId,
      clientId: input.clientId,
      clientPackageId: pkg.id,
      delta: 0,
      reason,
      actedByStaffId: input.actedByStaffId,
    })

    return { ...pkg, boundInstructorId: change.instructorId }
  })
}

export interface SetExpiryInput {
  tenantId: string
  clientId: string
  clientPackageId: string
  /** New expiry as a Date, or null to remove expiry. */
  expiresAt: Date | null
  reason: string
  actedByStaffId: string
}

/**
 * The latest start among the confirmed class bookings and the scheduled PT
 * sessions this package pays for that are still to come. Null when there are none.
 */
async function latestPaidStart(tx: Tx, tenantId: string, clientPackageId: string, now: Date): Promise<Date | null> {
  const paid = and(
    eq(bookings.tenantId, tenantId),
    eq(bookings.clientPackageId, clientPackageId),
    eq(bookings.state, 'confirmed'),
  )
  const [klass] = await tx
    .select({ at: max(classes.startsAt) })
    .from(bookings)
    .innerJoin(classes, and(eq(classes.tenantId, bookings.tenantId), eq(classes.id, bookings.classId)))
    .where(and(paid, eq(classes.lifecycle, 'active'), gt(classes.startsAt, now)))
  const [pt] = await tx
    .select({ at: max(ptSessions.startsAt) })
    .from(bookings)
    .innerJoin(ptSessions, and(eq(ptSessions.tenantId, bookings.tenantId), eq(ptSessions.id, bookings.ptSessionId)))
    .where(and(paid, eq(ptSessions.lifecycle, 'active'), gt(ptSessions.startsAt, now)))
  const starts = [klass?.at, pt?.at].filter((d): d is Date => d instanceof Date)
  return starts.length ? new Date(Math.max(...starts.map(d => d.getTime()))) : null
}

const startDay = (timezone: string) =>
  zoneFormat(timezone, 'en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' })
const startTime = (timezone: string) => zoneFormat(timezone, 'en-GB', { hour: 'numeric', minute: '2-digit', hour12: true })

/**
 * Change a package's expiry (duration). Logged as a delta-0 manual_adjustment
 * with a human-readable reason so it shows in the audit trail.
 *
 * A date before a class or PT session the package already pays for would
 * leave that booking paid by a package that has ended, so it is refused,
 * naming the earliest date allowed (scheduling is held to the same rule).
 * The row is locked first, so a booking made meanwhile is seen.
 *
 * A blank expiry (back to Dormant) is refused only when the package pays for a
 * booking that a fresh Activation now would not reach.
 */
export async function setPackageExpiry(input: SetExpiryInput): Promise<ClientPackageRow> {
  if (!input.reason.trim()) throw new BadRequestError('reason_required')
  // Every date this writes or words is a day on the studio's clock.
  const timezone = await tenantTimezone(input.tenantId)

  return db.transaction(async tx => {
    await tx
      .select({ id: clientPackages.id })
      .from(clientPackages)
      .where(and(eq(clientPackages.tenantId, input.tenantId), eq(clientPackages.id, input.clientPackageId)))
      .for('update')
    const pkg = await editablePackage(tx, input)

    const now = clockNow()
    const earliest = await latestPaidStart(tx, input.tenantId, pkg.id, now)
    if (earliest && input.expiresAt && input.expiresAt < earliest) {
      throw new ConflictError('expiry_before_paid_booking', {
        earliest_expires_at: earliest.toISOString(),
        message: `This package pays for a booking at ${startTime(timezone).format(earliest)} on ${startDay(timezone).format(earliest)}. Set its expiry no earlier than that.`,
      })
    }

    // A blank expiry returns the package to Dormant (§8) — the escape hatch the
    // one-way activation rule depends on, the way an admin undoes an Activation
    // caused by a class the studio itself cancelled. Every kind can be Dormant.
    // A null expiry means Dormant and nothing else — "no expiry" has left the domain.
    //
    // It is refused only when the package pays for a booking that a fresh
    // Activation now would not reach: any later Activation counts from its own
    // moment, so it ends no earlier than now plus the package's length, and a
    // booking within that reach cannot be stranded. Past it, staff had extended
    // the date by hand, and the same booking would then be paid by a package
    // that could end before it.
    if (earliest && !input.expiresAt) {
      const reach = activationExpiry(pkg, now)
      if (reach && earliest > reach) {
        throw new ConflictError('expiry_before_paid_booking', {
          earliest_expires_at: earliest.toISOString(),
          message: `This package pays for a booking at ${startTime(timezone).format(earliest)} on ${startDay(timezone).format(earliest)}. Returned to Dormant it could end before then. Keep an expiry no earlier than that.`,
        })
      }
    }
    const fmt = (d: Date | null) => (d ? localDate(timezone, d) : 'Dormant')
    const reason = `Expiry changed from ${fmt(pkg.expiresAt)} to ${fmt(input.expiresAt)}: ${input.reason.trim()}`

    // Extending an expired package's expiry must make its credits usable again
    // (and shortening it past `now` must deactivate it) — recompute, don't wait
    // for the nightly sweep. `bookClass` filters on `active = true`.
    const nextActive = computeActive({
      kind: pkg.kind,
      expiresAt: input.expiresAt,
      creditsOrSessionsRemaining: pkg.creditsOrSessionsRemaining,
    })

    // Giving a Dormant package a date IS an Activation by hand, allowed while
    // another of its Family runs — several may run at once (be/docs/adr/0010).
    // A date staff chose is theirs: no later session cancel may take it back to
    // Dormant, so the pointer to the session that Activated it goes
    // (be/docs/adr/0011).
    await tx
      .update(clientPackages)
      .set({ expiresAt: input.expiresAt, active: nextActive, activatedByPtSessionId: null })
      .where(and(eq(clientPackages.tenantId, input.tenantId), eq(clientPackages.id, pkg.id)))

    await recordAdjustment(tx, {
      tenantId: input.tenantId,
      clientId: input.clientId,
      clientPackageId: pkg.id,
      delta: 0,
      reason,
      actedByStaffId: input.actedByStaffId,
    })

    return { ...pkg, expiresAt: input.expiresAt, active: nextActive, activatedByPtSessionId: null }
  })
}
