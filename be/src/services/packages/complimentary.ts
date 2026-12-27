/**
 * Removing a **Complimentary Package** no sale stands behind: one an admin gave
 * before gifts were sales, or one an import brought over.
 *
 * Nothing makes these from the portal any more. A gift is a sale at S$0
 * (`staff-sale.ts`), with a Purchase and a Receipt that must outlive it, so it is
 * taken back by a Refund and refused here.
 *
 * The member is emailed when a Remove cancels bookings: those were theirs.
 */
import { and, asc, eq, inArray } from 'drizzle-orm'
import { afterCommit, db, retryingTransaction } from '../../db'
import { isRetryableAbort } from '../../db/retryable-abort'
import { bookings } from '../../db/schema/bookings'
import { auditLog, manualAdjustments } from '../../db/schema/ledger'
import { classPackages, clientPackages, ptPackages } from '../../db/schema/packages'
import { classes, ptRequests, ptSessions } from '../../db/schema/schedule'
import { BadRequestError, ConflictError, NotFoundError } from '../../shared/errors'
import { reportError } from '../../shared/logger'
import { cancelBooking } from '../bookings/cancel'
import { lockForCancel } from '../bookings/lock-for-cancel'
import { sendComplimentaryRemovedEmail, type ComplimentaryRemoval } from '../notifications/send-notices'
import { cancelPtRequest } from '../pt-sessions/cancel'
import { removalRefusal } from './complimentary-removal'
import type { Tx } from './ledger'

export interface RemoveComplimentaryInput {
  clientId: string
  clientPackageId: string
  reason: string
  actedByStaffId: string
}

export interface RemoveComplimentaryResult {
  /** How many not-yet-held bookings the removal cancelled. */
  cancelledBookings: number
}

/**
 * Take back a Complimentary Package given by mistake, while it is Untouched.
 *
 * A comp has no money behind it, so there is no Refund to issue and nothing for
 * the provider to reverse: the row goes, and the not-yet-held bookings it paid
 * for are cancelled first. Once the package is Touched this is refused — the
 * balance and expiry edits beside it are the tools then, and they leave the
 * history standing.
 *
 * The rows that pointed at the package outlive it with their link cleared
 * rather than deleted: a cancelled booking and a resolved PT request are things
 * that happened to the member, and a studio's own history is not something an
 * admin's correction gets to erase.
 */
export async function removeComplimentaryPackage(
  tenantId: string,
  input: RemoveComplimentaryInput,
): Promise<RemoveComplimentaryResult> {
  const reason = input.reason.trim()
  if (!reason) throw new BadRequestError('reason_required')
  // One unit: a deadlock in any of its cancels starts the whole Remove over,
  // rather than leaving the cancels before it standing under a refusal.
  const { result, removal } = await retryingTransaction('Complimentary Remove', tx => removeUntouched(tx, tenantId, input, reason))
  // The member is told what it cancelled, once it has committed. Never throws.
  afterCommit(() => sendComplimentaryRemovedEmail(tenantId, removal))
  return result
}

async function removeUntouched(
  tx: Tx,
  tenantId: string,
  input: RemoveComplimentaryInput,
  reason: string,
): Promise<{ result: RemoveComplimentaryResult; removal: ComplimentaryRemoval }> {
  const [pkg] = await db
    .select()
    .from(clientPackages)
    .where(
      and(
        eq(clientPackages.tenantId, tenantId),
        eq(clientPackages.id, input.clientPackageId),
        eq(clientPackages.clientId, input.clientId),
      ),
    )
    .limit(1)
  if (!pkg) throw new NotFoundError('client_package_not_found')
  // Only a comp with no sale behind it is removable. Anything sold, a gift
  // included, is refunded, which leaves the row voided: deleting one would
  // delete the sale and strand its Receipt.
  if (!pkg.complimentary || pkg.purchaseId) throw new BadRequestError('not_complimentary')

  await assertUntouched(tenantId, input.clientPackageId)

  await lockForCancel(tx, tenantId, {
    ptRequestIds: await openPtRequestsOn(tenantId, input.clientPackageId),
    bookingIds: await liveBookingsOn(tenantId, input.clientPackageId),
  })
  // Read before anything is cancelled: afterwards nothing links them to the package.
  const removal = await removalNotice(tenantId, pkg.id, input.clientId)

  // PT first: cancelling a request cancels the session and the booking under
  // it, so doing the bookings first would leave a request pointing at a class
  // that no longer has one.
  await cancelPtRequestsOn(tenantId, input.clientPackageId, input.actedByStaffId)
  const cancelledBookings = await cancelFutureBookingsOn(tenantId, input.clientPackageId)

  // Read again inside the transaction: the checks above ran outside it, and a
  // member booking with the package in between must not be quietly deleted.
  await db.transaction(async tx => {
    // The same row a booking locks before it spends from it (`packages/ledger`),
    // locked here first: a booking landing between the check below and the
    // delete would meet the foreign key instead of this refusal.
    const [held] = await tx
      .select({ id: clientPackages.id })
      .from(clientPackages)
      .where(
        and(
          eq(clientPackages.tenantId, tenantId),
          eq(clientPackages.id, input.clientPackageId),
        ),
      )
      .for('update')
      .limit(1)
    // Two admins removing one package at once: the second finds it gone, which
    // is the answer it was going to give anyway.
    if (!held) throw new NotFoundError('client_package_not_found')

    await assertUntouched(tenantId, input.clientPackageId, tx)
    const live = await tx
      .select({ id: bookings.id })
      .from(bookings)
      .where(
        and(
          eq(bookings.tenantId, tenantId),
          eq(bookings.clientPackageId, input.clientPackageId),
          // A seat still standing on the package — one that would not cancel, or
          // one booked between the cancel pass and here. Either way the removal
          // stops rather than leaving somebody holding a place nothing paid for.
          eq(bookings.state, 'confirmed'),
        ),
      )
    if (live.length > 0) throw new ConflictError('package_has_live_bookings')

    await tx
      .update(bookings)
      .set({ clientPackageId: null })
      .where(
        and(
          eq(bookings.tenantId, tenantId),
          eq(bookings.clientPackageId, input.clientPackageId),
        ),
      )
    await tx
      .update(ptRequests)
      .set({ debitedClientPackageId: null })
      .where(
        and(
          eq(ptRequests.tenantId, tenantId),
          eq(ptRequests.debitedClientPackageId, input.clientPackageId),
        ),
      )
    // The ledger rows are the package's own history — the grant's reason and
    // any credit moved on it. They cannot outlive the row they describe, and
    // the audit entry below is what survives the removal.
    await tx
      .delete(manualAdjustments)
      .where(
        and(
          eq(manualAdjustments.tenantId, tenantId),
          eq(manualAdjustments.clientPackageId, input.clientPackageId),
        ),
      )
    await tx
      .delete(clientPackages)
      .where(
        and(
          eq(clientPackages.tenantId, tenantId),
          eq(clientPackages.id, input.clientPackageId),
        ),
      )

    await tx.insert(auditLog).values({
      tenantId,
      actorStaffId: input.actedByStaffId,
      actorType: 'staff',
      action: 'complimentary_package_removed',
      targetTable: 'client_packages',
      targetId: input.clientPackageId,
      payload: {
        reason,
        clientId: input.clientId,
        kind: pkg.kind,
        listPriceSgd: pkg.listPriceSgd,
        cancelledBookings,
      },
    })
  })

  return { result: { cancelledBookings }, removal }
}

/**
 * What the member is told the removal cancelled: the bookings the package pays
 * for, the seats on the private sessions it pays for (a 2-on-1 partner's among
 * them), and the requests nobody has scheduled yet.
 */
async function removalNotice(tenantId: string, clientPackageId: string, clientId: string): Promise<ComplimentaryRemoval> {
  const [named] = await db
    .select({ classPackage: classPackages.name, ptPackage: ptPackages.name })
    .from(clientPackages)
    .leftJoin(classPackages, eq(classPackages.id, clientPackages.sourceClassPackageId))
    .leftJoin(ptPackages, eq(ptPackages.id, clientPackages.sourcePtPackageId))
    .where(and(eq(clientPackages.tenantId, tenantId), eq(clientPackages.id, clientPackageId)))
    .limit(1)
  const requestIds = await openPtRequestsOn(tenantId, clientPackageId)
  const requests = requestIds.length
    ? await db
        .select({ status: ptRequests.status })
        .from(ptRequests)
        .where(and(eq(ptRequests.tenantId, tenantId), inArray(ptRequests.id, requestIds)))
    : []
  const seats = requestIds.length
    ? await db
        .select({ id: bookings.id })
        .from(bookings)
        .innerJoin(ptSessions, eq(ptSessions.id, bookings.ptSessionId))
        .where(
          and(eq(bookings.tenantId, tenantId), eq(bookings.state, 'confirmed'), inArray(ptSessions.ptRequestId, requestIds)),
        )
    : []
  return {
    clientId,
    packageName: named?.classPackage ?? named?.ptPackage ?? 'Complimentary package',
    bookingIds: [...new Set([...(await liveBookingsOn(tenantId, clientPackageId)), ...seats.map(s => s.id)])],
    pendingRequests: requests.filter(r => r.status === 'pending').length,
  }
}

type Handle = typeof db | Tx

/** Every booking the package paid for, against the Untouched rule. */
async function assertUntouched(
  tenantId: string,
  clientPackageId: string,
  handle: Handle = db,
): Promise<void> {
  const rows = await handle
    .select({
      state: bookings.state,
      checkInState: bookings.checkInState,
      classStartsAt: classes.startsAt,
      ptStartsAt: ptSessions.startsAt,
    })
    .from(bookings)
    .leftJoin(classes, eq(classes.id, bookings.classId))
    .leftJoin(ptSessions, eq(ptSessions.id, bookings.ptSessionId))
    .where(and(eq(bookings.tenantId, tenantId), eq(bookings.clientPackageId, clientPackageId)))

  const refusal = removalRefusal(
    rows.map(r => ({
      state: r.state,
      checkInState: r.checkInState,
      startsAt: r.classStartsAt ?? r.ptStartsAt ?? null,
    })),
    new Date(),
  )
  if (refusal) throw new ConflictError(refusal)
}

/**
 * Cancel the PT requests the package paid for that have not been held. The
 * sessions they return land back on the package that is about to go, which
 * costs nothing and keeps one cancel path instead of two.
 */
async function cancelPtRequestsOn(
  tenantId: string,
  clientPackageId: string,
  actorStaffId: string,
): Promise<void> {
  for (const id of await openPtRequestsOn(tenantId, clientPackageId)) {
    // A system cancel: the Remove cancelled them, not a person
    // cancelling a session. The admin who took the package back is still
    // named on the request and the ledger, like every other row it writes.
    // A scheduled one that names no session is ended too, as an Admin's cancel
    // of it is, rather than refusing the Remove (#549).
    await cancelPtRequest(tenantId, { ptRequestId: id, source: 'system', actorStaffId, endsSessionless: true })
  }
}

/** Cancel the classes the package paid for that have not been held yet. */
async function cancelFutureBookingsOn(
  tenantId: string,
  clientPackageId: string,
): Promise<number> {
  let cancelled = 0
  for (const id of await liveBookingsOn(tenantId, clientPackageId)) {
    try {
      // `packageVoided` is the same arm a refund's unwind uses: the credit is
      // not handed back, because the package it would go to is being removed.
      await cancelBooking(tenantId, { bookingId: id, source: 'system', credit: 'return', packageVoided: true })
      cancelled += 1
    } catch (err) {
      if (isRetryableAbort(err)) throw err
      // A booking that will not cancel is reported and left: the transaction
      // below refuses the removal while any confirmed booking stands, so a
      // failure here ends as a refusal rather than as an orphaned seat.
      reportError(err, 'complimentary removal could not cancel booking', {
        scope: 'complimentary',
        bookingId: id,
      })
    }
  }
  return cancelled
}

async function openPtRequestsOn(tenantId: string, clientPackageId: string): Promise<string[]> {
  const rows = await db
    .select({ id: ptRequests.id })
    .from(ptRequests)
    .where(
      and(
        eq(ptRequests.tenantId, tenantId),
        eq(ptRequests.debitedClientPackageId, clientPackageId),
        inArray(ptRequests.status, ['pending', 'scheduled']),
      ),
    )
  return rows.map(r => r.id)
}

async function liveBookingsOn(tenantId: string, clientPackageId: string): Promise<string[]> {
  const rows = await db
    .select({ id: bookings.id })
    .from(bookings)
    .where(
      and(
        eq(bookings.tenantId, tenantId),
        eq(bookings.clientPackageId, clientPackageId),
        eq(bookings.state, 'confirmed'),
      ),
    )
    // A fixed order, so the bookings are cancelled in the same sequence on every run.
    .orderBy(asc(bookings.id))
  return rows.map(r => r.id)
}
