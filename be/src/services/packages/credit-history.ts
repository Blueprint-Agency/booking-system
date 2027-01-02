/**
 * A package's Credit history: its Credit movements, newest first, each
 * with the booking it was for and who made it. One read for both readers — the
 * member's My packages and the staff profile — which differ only in what the
 * route lets out (a staff member's name and note are staff-only).
 *
 * The ledger keeps every No-show ever marked; the history shows the one that
 * stands. A mark staff took back, or one the member's check-in cleared, forfeited
 * nothing, and one marked again is still one No-show. One whose booking another
 * package pays for now (`services/bookings/package-change.ts`) forfeited that
 * package's credit, and is in that package's history instead.
 *
 * So with a credit a cancel kept: one whose booking staff brought back since
 * (`services/bookings/bring-back.ts`) was not forfeited, and one kept again after
 * that is still one. A kept credit that was returned stays, the return after it.
 */
import { and, desc, eq } from 'drizzle-orm'
import { db } from '../../db'
import { clientPackages } from '../../db/schema/packages'
import { creditMovements } from '../../db/schema/ledger'
import { bookings, cancellations } from '../../db/schema/bookings'
import { classes, ptSessions } from '../../db/schema/schedule'
import { classTypes } from '../../db/schema/catalog'
import { staffUsers } from '../../db/schema/identity'
import { NotFoundError } from '../../shared/errors'
import type { CreditMovementActor, CreditMovementCause } from './ledger'

interface CreditMovementView {
  id: string
  at: Date
  cause: Exclude<CreditMovementCause, 'opening'>
  delta: number
  balanceAfter: number | null
  actor: CreditMovementActor
  booking: {
    id: string
    kind: 'class' | 'workshop' | 'pt'
    title: string | null
    startsAt: Date | null
    /** On a `kept` row: whether its cancel was a Late cancel (else over the cap, or staff's Keep). */
    cancelledLate: boolean | null
  } | null
  /**
   * A `returned` or `booked` made by a Package change: the class moved to or
   * from another of the member's packages, and was neither cancelled nor booked
   * then. Only a Package change writes a note on either cause.
   */
  packageChanged: boolean
  staffName: string | null
  note: string | null
}

interface CreditHistory {
  /** Where the record starts: the migration's `opening` row, else the purchase. */
  historyFrom: Date
  /** An `opening` row exists: the package was held before the record began, so what came earlier is not listed. */
  startsPartway: boolean
  movements: CreditMovementView[]
}

/** The member's own package's history. Another member's, or another studio's, is not found. */
export async function creditHistory(tenantId: string, clientId: string, clientPackageId: string): Promise<CreditHistory> {
  const [pkg] = await db
    .select({ id: clientPackages.id, purchasedAt: clientPackages.purchasedAt })
    .from(clientPackages)
    .where(
      and(
        eq(clientPackages.tenantId, tenantId),
        eq(clientPackages.id, clientPackageId),
        eq(clientPackages.clientId, clientId),
      ),
    )
    .limit(1)
  if (!pkg) throw new NotFoundError('client_package_not_found')

  const rows = await db
    .select({
      id: creditMovements.id,
      at: creditMovements.createdAt,
      cause: creditMovements.cause,
      delta: creditMovements.delta,
      balanceAfter: creditMovements.balanceAfter,
      actor: creditMovements.actor,
      note: creditMovements.note,
      staffName: staffUsers.name,
      bookingId: bookings.id,
      bookingKind: bookings.kind,
      paidBy: bookings.clientPackageId,
      checkInState: bookings.checkInState,
      classTitle: classTypes.name,
      classStartsAt: classes.startsAt,
      ptStartsAt: ptSessions.startsAt,
      bookingState: bookings.state,
      cancelledBy: cancellations.source,
      wasWithinWindow: cancellations.wasWithinWindow,
    })
    .from(creditMovements)
    .leftJoin(bookings, and(eq(bookings.tenantId, tenantId), eq(bookings.id, creditMovements.bookingId)))
    .leftJoin(classes, and(eq(classes.tenantId, tenantId), eq(classes.id, bookings.classId)))
    .leftJoin(classTypes, and(eq(classTypes.tenantId, tenantId), eq(classTypes.id, classes.classTypeId)))
    .leftJoin(ptSessions, and(eq(ptSessions.tenantId, tenantId), eq(ptSessions.id, bookings.ptSessionId)))
    .leftJoin(staffUsers, and(eq(staffUsers.tenantId, tenantId), eq(staffUsers.id, creditMovements.actedByStaffId)))
    // A kept credit's cancel: was it a Late cancel, or over the cap? A booking is cancelled once.
    .leftJoin(
      cancellations,
      and(
        eq(cancellations.tenantId, tenantId),
        eq(cancellations.bookingId, creditMovements.bookingId),
        eq(creditMovements.cause, 'kept'),
      ),
    )
    .where(and(eq(creditMovements.tenantId, tenantId), eq(creditMovements.clientPackageId, clientPackageId)))
    .orderBy(desc(creditMovements.createdAt), desc(creditMovements.id))

  const opening = rows.find(r => r.cause === 'opening')
  // Newest first, so the first No-show met on a booking is the one that stands.
  const noShowShown = new Set<string>()
  /** Of each booking's kept and returned credits, the one met last: the next after the row in hand. */
  const nextOn = new Map<string, 'kept' | 'returned'>()
  const superseded = (r: (typeof rows)[number]): boolean => {
    if (r.bookingId && (r.cause === 'kept' || r.cause === 'returned')) {
      const next = nextOn.get(r.bookingId)
      nextOn.set(r.bookingId, r.cause)
      if (r.cause === 'returned') return false
      const broughtBack = next === undefined && r.bookingState !== 'cancelled'
      // The record of the member's own cancel goes when their booking is brought back.
      const recordGone = r.actor === 'member' && r.cancelledBy !== 'client'
      return next === 'kept' || broughtBack || recordGone
    }
    if (r.cause !== 'no_show' || !r.bookingId) return false
    if (r.checkInState !== 'no_show' || r.paidBy !== pkg.id || noShowShown.has(r.bookingId)) return true
    noShowShown.add(r.bookingId)
    return false
  }
  return {
    historyFrom: opening?.at ?? pkg.purchasedAt,
    startsPartway: opening !== undefined,
    movements: rows.flatMap(r =>
      r.cause === 'opening' || superseded(r)
        ? []
        : [
            {
              id: r.id,
              at: r.at,
              cause: r.cause,
              delta: r.delta,
              balanceAfter: r.balanceAfter,
              actor: r.actor,
              booking: r.bookingId
                ? {
                    id: r.bookingId,
                    kind: r.bookingKind!,
                    title: r.bookingKind === 'class' ? ((r.classTitle as string | null) ?? null) : null,
                    startsAt: r.classStartsAt ?? r.ptStartsAt,
                    cancelledLate: r.wasWithinWindow === null ? null : !r.wasWithinWindow,
                  }
                : null,
              packageChanged: (r.cause === 'returned' || r.cause === 'booked') && r.note !== null,
              staffName: r.staffName,
              note: r.note,
            },
          ],
    ),
  }
}

/**
 * The wire shape. `staff` adds who acted and the adjustment's reason — a
 * staff member's name and free text are the studio's, never the member's to read.
 */
export function serializeCreditHistory(h: CreditHistory, audience: 'member' | 'staff') {
  return {
    history_from: h.historyFrom,
    starts_partway: h.startsPartway,
    movements: h.movements.map(m => ({
      id: m.id,
      at: m.at,
      cause: m.cause,
      delta: m.delta,
      balance_after: m.balanceAfter,
      actor: m.actor,
      booking: m.booking && {
        id: m.booking.id,
        kind: m.booking.kind,
        title: m.booking.title,
        starts_at: m.booking.startsAt,
        cancelled_late: m.booking.cancelledLate,
      },
      package_changed: m.packageChanged,
      ...(audience === 'staff' ? { staff_name: m.staffName, note: m.note } : {}),
    })),
  }
}
