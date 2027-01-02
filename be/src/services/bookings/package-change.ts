/**
 * A **Package change** (be/CONTEXT.md § Package change): an Admin changes which
 * of a member's packages pays for one class booking. What may be changed, and
 * what a change does, is `./package-change-rules.ts`; this file reads the rows,
 * holds them and carries the plan out.
 *
 * The preview and the change go through one function, `decide`: the same
 * refusals and the same plan, read without locks for the preview and with the
 * rows held for the change.
 *
 * Only what paid moves. The booking keeps its seat, its attendance and its
 * check-in, and the package that paid keeps its dates, even where this was the
 * only class it ever paid for (Activation is one-way, be/docs/adr/0004).
 *
 * Locks, in the order every booking and cancel takes them: the class, the
 * booking, the member's time, then both packages in id order. The member's time
 * is held because a booking or a promotion for the same member takes it before
 * their packages, so the two take turns there and never meet over the packages.
 */
import { and, eq, sql } from 'drizzle-orm'
import { db, retryingTransaction } from '../../db'
import { bookings } from '../../db/schema/bookings'
import { classTypes, locations } from '../../db/schema/catalog'
import { clients } from '../../db/schema/identity'
import { auditLog, purchases } from '../../db/schema/ledger'
import { classPackages, clientPackages, ptPackages } from '../../db/schema/packages'
import { classes } from '../../db/schema/schedule'
import { now as clockNow } from '../../lib/clock'
import { BadRequestError, ConflictError, NotFoundError } from '../../shared/errors'
import { heldPackageEntityId } from '../catalog/entities'
import { activatePackage, sweepExpired } from '../packages/activation'
import { debitCredits, lockPackages, recordMovement, refundCredits, withPackageHolds, type Tx } from '../packages/ledger'
import { readClassRule } from '../schedule/package-rules'
import { tenantTimezone } from '../tenants/tenants'
import { packageDisplayName } from './book'
import { lockForCancel } from './lock-for-cancel'
import { lockMemberTime } from './member-time'
import {
  changeBlockedBy,
  planChange,
  readOptions,
  type Asked,
  type BookedClass,
  type ChangeableBooking,
  type HeldPackage,
  type PackageChangePlan,
  type PackageOption,
  type Refusal,
} from './package-change-rules'

type Reader = Tx | typeof db

const notAllowed = (refusal: Refusal) => new ConflictError('package_change_not_allowed', { ...refusal })

/** The booking and its class; `cls` is null on a booking that is not for a class. */
async function readBooking(
  reader: Reader,
  tenantId: string,
  bookingId: string,
): Promise<{ bk: ChangeableBooking; cls: BookedClass | null }> {
  const [row] = await reader
    .select({
      id: bookings.id,
      clientId: bookings.clientId,
      clientName: clients.name,
      kind: bookings.kind,
      source: bookings.source,
      state: bookings.state,
      creditsUsed: bookings.creditsOrSessionsUsed,
      lastCharged: sql<number>`coalesce((
        select -m.delta from credit_movements m
        where m.tenant_id = ${bookings.tenantId} and m.booking_id = ${bookings.id} and m.cause = 'booked'
        order by m.created_at desc limit 1), 0)`,
      clientPackageId: bookings.clientPackageId,
      classId: classes.id,
      title: classTypes.name,
      startsAt: classes.startsAt,
      locationId: classes.locationId,
      locationName: locations.name,
      entityId: classTypes.entityId,
      creditCost: classes.creditCost,
      lifecycle: classes.lifecycle,
      packageRuleMode: classes.packageRuleMode,
    })
    .from(bookings)
    .innerJoin(clients, and(eq(clients.tenantId, bookings.tenantId), eq(clients.id, bookings.clientId)))
    .leftJoin(classes, and(eq(classes.tenantId, bookings.tenantId), eq(classes.id, bookings.classId)))
    .leftJoin(classTypes, and(eq(classTypes.tenantId, bookings.tenantId), eq(classTypes.id, classes.classTypeId)))
    .leftJoin(locations, and(eq(locations.tenantId, bookings.tenantId), eq(locations.id, classes.locationId)))
    .where(and(eq(bookings.tenantId, tenantId), eq(bookings.id, bookingId)))
    .limit(1)
  if (!row) throw new NotFoundError('booking_not_found')
  const { id, clientId, clientName, kind, source, state, creditsUsed, lastCharged, clientPackageId } = row
  const bk = { id, clientId, clientName, kind, source, state, creditsUsed, lastCharged, clientPackageId }
  if (!row.classId) return { bk, cls: null }
  const rule = await readClassRule(reader, tenantId, { id: row.classId, packageRuleMode: row.packageRuleMode! })
  return {
    bk,
    cls: {
      id: row.classId,
      title: row.title as string,
      startsAt: row.startsAt!,
      locationId: row.locationId!,
      locationName: row.locationName!,
      entityId: row.entityId as string | null,
      creditCost: row.creditCost!,
      lifecycle: row.lifecycle!,
      rule,
    },
  }
}

/**
 * Every package the member holds, ended ones and private session packages
 * among them: staff are shown why each can't pay. Booking's own read
 * (`candidatePackages`) is of the live ones alone.
 */
async function heldPackages(reader: Reader, tenantId: string, clientId: string): Promise<HeldPackage[]> {
  const rows = await reader
    .select({
      id: clientPackages.id,
      kind: clientPackages.kind,
      sourceClassPackageId: clientPackages.sourceClassPackageId,
      entityId: heldPackageEntityId,
      expiresAt: clientPackages.expiresAt,
      locationId: clientPackages.locationId,
      locationName: locations.name,
      durationMonths: clientPackages.durationMonths,
      validityDays: clientPackages.validityDays,
      creditsOrSessionsRemaining: clientPackages.creditsOrSessionsRemaining,
      crossLocationPaidSgd: clientPackages.crossLocationPaidSgd,
      purchasedAt: clientPackages.purchasedAt,
      amountPaidSgd: clientPackages.amountPaidSgd,
      active: clientPackages.active,
      purchaseStatus: purchases.status,
      className: classPackages.name,
      classCredits: classPackages.credits,
      ptName: ptPackages.name,
      ptSessions: ptPackages.numSessions,
    })
    .from(clientPackages)
    .leftJoin(
      classPackages,
      and(eq(classPackages.tenantId, clientPackages.tenantId), eq(classPackages.id, clientPackages.sourceClassPackageId)),
    )
    .leftJoin(
      ptPackages,
      and(eq(ptPackages.tenantId, clientPackages.tenantId), eq(ptPackages.id, clientPackages.sourcePtPackageId)),
    )
    .leftJoin(locations, and(eq(locations.tenantId, clientPackages.tenantId), eq(locations.id, clientPackages.locationId)))
    .leftJoin(purchases, and(eq(purchases.tenantId, clientPackages.tenantId), eq(purchases.id, clientPackages.purchaseId)))
    .where(and(eq(clientPackages.tenantId, tenantId), eq(clientPackages.clientId, clientId)))
  return (await withPackageHolds(reader, tenantId, rows)).map(
    ({ className, classCredits, ptName, ptSessions, purchaseStatus, ...p }) => ({
      ...p,
      name: packageDisplayName(p.kind, className ?? ptName),
      total: p.kind === 'unlimited' ? null : (classCredits ?? ptSessions),
      voided: purchaseStatus === 'refunded',
    }),
  )
}

const payingOf = (bk: ChangeableBooking, held: readonly HeldPackage[]) =>
  held.find(p => p.id === bk.clientPackageId) ?? null

export interface BookingPackageOptions {
  booking: ChangeableBooking
  cls: BookedClass
  /** The package that pays now; null when the booking names none. */
  paying: HeldPackage | null
  /** Why the package can't be changed, whichever is chosen; null when it can. */
  blocked: Refusal | null
  canPay: PackageOption[]
  cannotPay: PackageOption[]
}

/** What staff choose between for one class booking, and the package that pays now. Writes nothing. */
export async function bookingPackageOptions(tenantId: string, bookingId: string): Promise<BookingPackageOptions> {
  const asked: Asked = { now: clockNow(), timezone: await tenantTimezone(tenantId) }
  const { bk, cls } = await readBooking(db, tenantId, bookingId)
  const held = await heldPackages(db, tenantId, bk.clientId)
  const paying = payingOf(bk, held)
  const blocked = changeBlockedBy(bk, cls, paying, asked)
  // A private session or a workshop has no class to show the choices for.
  if (!cls) throw notAllowed(blocked!)
  const options = blocked || !paying ? { canPay: [], cannotPay: [] } : readOptions(bk, cls, paying, held, asked)
  return { booking: bk, cls, paying, blocked, ...options }
}

export interface PackageChoice {
  bookingId: string
  /** The package staff were shown as paying now. Another pays by now: refused, so they look again. */
  currentClientPackageId: string
  /** The package to pay with instead. */
  clientPackageId: string
}

type Decided = { bk: ChangeableBooking; cls: BookedClass; plan: PackageChangePlan }

/**
 * What moving the booking to the chosen package does, or the refusal. `hold`
 * names the transaction that is about to do it: every row is then held before
 * it is read, so a second staff member, a cancel, a check-in mark, a Refund's
 * Void or a booking made at the same moment is decided before or after this one
 * and never beside it.
 */
async function decide(tenantId: string, choice: PackageChoice, asked: Asked, hold?: Tx): Promise<Decided> {
  const reader = hold ?? db
  const { bookingId, currentClientPackageId, clientPackageId } = choice
  if (hold) await lockForCancel(hold, tenantId, { bookingIds: [bookingId] })
  const { bk, cls } = await readBooking(reader, tenantId, bookingId)
  if (hold) {
    await lockMemberTime(hold, tenantId, [bk.clientId])
    const ids = [currentClientPackageId, clientPackageId, ...(bk.clientPackageId ? [bk.clientPackageId] : [])]
    await lockPackages(hold, tenantId, { packageIds: ids })
    // A package past its end that the nightly sweep has not reached yet is ended
    // here, as a booking does, so its history says so before a credit moves on it.
    await sweepExpired(hold, tenantId, bk.clientId, asked.now)
  }
  // After the packages are held: a Void that had one is then seen.
  const held = await heldPackages(reader, tenantId, bk.clientId)
  const paying = payingOf(bk, held)

  const blocked = changeBlockedBy(bk, cls, paying, asked)
  if (blocked) throw notAllowed(blocked)
  if (bk.clientPackageId !== currentClientPackageId) {
    throw new ConflictError('booking_package_changed', {
      message: 'The package for this class has changed since you opened this. Close it and open it again.',
    })
  }
  const chosen = held.find(p => p.id === clientPackageId)
  if (!chosen) throw new NotFoundError('client_package_not_found')
  const result = planChange(bk, cls!, paying!, chosen, asked)
  if (!result.ok) throw notAllowed(result.refusal)
  return { bk, cls: cls!, plan: result.plan }
}

/** What the change would do, and what to warn staff of. Writes nothing. */
export async function previewPackageChange(tenantId: string, choice: PackageChoice): Promise<PackageChangePlan> {
  const asked: Asked = { now: clockNow(), timezone: await tenantTimezone(tenantId) }
  return (await decide(tenantId, choice, asked)).plan
}

/**
 * Move the booking to the chosen package, in one transaction: the credit it was
 * charged back to the package that paid, the class's cost off the new one, and
 * the new one started if it was waiting. Answers with the plan it carried out.
 */
export async function changeBookingPackage(
  tenantId: string,
  input: PackageChoice & { reason: string; actorStaffId: string },
): Promise<PackageChangePlan> {
  const reason = input.reason.trim()
  if (!reason) throw new BadRequestError('reason_required')
  const timezone = await tenantTimezone(tenantId)
  return retryingTransaction('booking package change', async tx => {
    const decided = await decide(tenantId, input, { now: clockNow(), timezone }, tx)
    await carryOut(tx, tenantId, decided, { reason, actorStaffId: input.actorStaffId })
    return decided.plan
  })
}

async function carryOut(
  tx: Tx,
  tenantId: string,
  { bk, cls, plan }: Decided,
  by: { reason: string; actorStaffId: string },
): Promise<void> {
  const { from, to } = plan
  const movement = {
    tenantId,
    clientId: bk.clientId,
    bookingId: bk.id,
    actor: 'staff' as const,
    actedByStaffId: by.actorStaffId,
  }

  if (from.creditsReturned > 0) {
    const note = `Class moved to ${to.pkg.name}: ${by.reason}`
    const back = await refundCredits(tx, {
      ...movement,
      clientPackageId: from.pkg.id,
      amount: from.creditsReturned,
      cause: 'returned',
      reason: note,
      note,
    })
    agrees(back.landed && back.remaining === from.remainingAfter)
  }
  // Before the debit, which works out whether the package is still in use from its end date.
  if (to.starts) await activatePackage(tx, tenantId, to.pkg.id, to.expiresAt)
  if (to.creditsCharged > 0) {
    const note = `Class moved from ${from.pkg.name}: ${by.reason}`
    const taken = await debitCredits(tx, {
      ...movement,
      clientPackageId: to.pkg.id,
      amount: to.creditsCharged,
      cause: 'booked',
      reason: note,
      note,
    })
    agrees(taken.remaining === to.remainingAfter)
    // The No-show stands, and it is this package's credit it forfeits now. The
    // note marks it a Package change's, so who marked the No-show is not read off it.
    if (bk.state === 'no_show') await recordMovement(tx, { ...movement, clientPackageId: to.pkg.id, cause: 'no_show', note })
  }

  await tx
    .update(bookings)
    .set({ clientPackageId: to.pkg.id, creditsOrSessionsUsed: to.creditsCharged })
    .where(and(eq(bookings.tenantId, tenantId), eq(bookings.id, bk.id)))

  // The whole change in one row, an Unlimited Plan's side included, which writes
  // no Credit movement. Filed on the member, not the booking: the reason is free
  // text that may name them, and deleting them permanently takes their name,
  // email, phone and ids out of it (clients/erase-audit-row.ts).
  await tx.insert(auditLog).values({
    tenantId,
    actorStaffId: by.actorStaffId,
    actorType: 'staff',
    action: 'booking_package_changed',
    targetTable: 'clients',
    targetId: bk.clientId,
    payload: {
      bookingId: bk.id,
      classId: cls.id,
      reason: by.reason,
      oldPackage: {
        id: from.pkg.id,
        name: from.pkg.name,
        balanceBefore: from.pkg.creditsOrSessionsRemaining,
        balanceAfter: from.remainingAfter,
        creditsReturned: from.creditsReturned,
      },
      newPackage: {
        id: to.pkg.id,
        name: to.pkg.name,
        balanceBefore: to.pkg.creditsOrSessionsRemaining,
        balanceAfter: to.remainingAfter,
        creditsCharged: to.creditsCharged,
        startedUntil: to.starts ? to.expiresAt : null,
      },
    },
  })
}

function agrees(asPlanned: boolean): void {
  // Invariant: both packages are held from before they were read, so the ledger finds what the plan did.
  if (!asPlanned) throw new Error('the credit ledger and the package change plan disagree')
}
