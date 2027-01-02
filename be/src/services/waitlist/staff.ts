/**
 * Staff working a class's waitlist from the session page (spec-waitlist.md §7,
 * §10): the panel's rows, "Add to class" and "Remove". Staff putting a member
 * *into* the line is `join` in `./entries` — the same join as the member's own.
 *
 * Every write takes the class row lock first, like booking, cancel and
 * promotion, so a staff action and a cancel's automatic promotion take turns.
 * An instructor reaches the classes they are the main instructor of and no
 * others — the rule booking and check-in use.
 */
import { and, eq, inArray } from 'drizzle-orm'
import { afterCommit, db } from '../../db'
import { waitlistEntries } from '../../db/schema/bookings'
import {
  bookClassPassEntry,
  candidatePackages,
  holdsSeat,
  lockClass,
  packageDisplayName,
  payAndBook,
  refusalError,
  type BookClassResult,
} from '../bookings/book'
import { countSeats, seatFor } from '../bookings/seats'
import { selectPackage, type PackageRule, type SelectionRefusal } from '../packages/selection'
import { ConflictError, ForbiddenError, NotFoundError } from '../../shared/errors'
import { now as clockNow } from '../../lib/clock'
import { beforeWindow } from './rules'
import { lineState, listForClass, staffLine } from './line'
import { classCancelWindow } from '../policy/cancel-window'
import { blockedMember } from '../clients/blocked'
import { sendPromotionEmails } from './promote'
import { sendClassBookingEmail } from '../notifications/send-booking-email'

export type StaffRole = 'admin' | 'instructor'

export interface StaffActor {
  role: StaffRole
  staffId: string
}

/** 403 unless the actor may work this class's line: any admin, or the class's own main instructor. */
export function assertMayWorkClass(actor: StaffActor, cls: { mainInstructorId: string }): void {
  if (actor.role === 'instructor' && cls.mainInstructorId !== actor.staffId) {
    throw new ForbiddenError('not_your_session', { message: 'This class is not one you are teaching.' })
  }
}

/* ── The panel ─────────────────────────────────────────────────────── */

/**
 * Whether a waiting member's packages could pay if they were added now:
 * `pending` names the package that would, `cannot_pay` the selection's reason.
 * `classpass` is a ClassPass waiting entry, which ClassPass paid for: no
 * package is asked for.
 */
export type WaitlistPaymentStatus =
  | { status: 'pending'; packageName: string }
  | { status: 'cannot_pay'; reason: SelectionRefusal }
  | { status: 'classpass' }

export interface WaitlistPanelRow {
  entryId: string
  position: number
  client: { id: string; name: string }
  joinedAt: Date
  /** `classpass` on a ClassPass waiting entry; `member` on a member's own place in line. */
  source: 'member' | 'classpass'
  paymentStatus: WaitlistPaymentStatus
  /** Credits Add to class would spend now: 0 on an Unlimited Plan or a ClassPass entry, null when no package can pay. */
  creditsToSpend: number | null
  /** Blocked since they joined, so Add to class refuses them. Never a ClassPass entry, which it still books. */
  blocked: boolean
}

/**
 * The class's line in queue order, each row with whether the member could pay.
 * The Default payer is chosen exactly as a promotion would at this instant, and
 * nothing is written: no sweep, no lock, no debit.
 */
export async function waitlistPanel(
  tenantId: string,
  cls: { id: string; locationId: string; startsAt: Date; creditCost: number; entityId: string | null; rule: PackageRule },
  now: Date = clockNow(),
): Promise<WaitlistPanelRow[]> {
  const line = await listForClass(tenantId, cls.id, now)
  if (line.length === 0) return []

  return db.transaction(async tx => {
    const rows: WaitlistPanelRow[] = []
    for (const e of line) {
      const row = {
        entryId: e.id,
        position: e.position,
        client: { id: e.clientId, name: e.clientName || 'Member' },
        joinedAt: e.joinedAt,
        blocked: e.blocked && e.classpassReservationId === null,
      }
      if (e.classpassReservationId) {
        rows.push({ ...row, source: 'classpass', paymentStatus: { status: 'classpass' }, creditsToSpend: 0 })
        continue
      }
      const pkgs = await candidatePackages(tx, tenantId, e.clientId)
      const choice = selectPackage({
        packages: pkgs,
        classLocationId: cls.locationId,
        classStartsAt: cls.startsAt,
        creditCost: cls.creditCost,
        classEntityId: cls.entityId,
        rule: cls.rule,
        now,
      })
      const payer = choice.ok ? pkgs.find(p => p.id === choice.clientPackageId)! : null
      rows.push({
        ...row,
        source: 'member',
        paymentStatus: payer
          ? { status: 'pending', packageName: packageDisplayName(payer.kind, payer.catalogueName) }
          : // No pick is passed, so a refusal is always one of selection's own reasons.
            { status: 'cannot_pay', reason: (choice as { refusal: SelectionRefusal }).refusal },
        creditsToSpend: choice.ok ? choice.creditsUsed : null,
      })
    }
    return rows
  })
}

/* ── Add to class ──────────────────────────────────────────────────── */

export interface StaffPromoteInput {
  classId: string
  entryId: string
  actor: StaffActor
  /** Admin only: take an overbook seat when online and buffer are both full. */
  overbook?: boolean
  /** Staff were shown the member's booking at an overlapping time, and went ahead. */
  allowClash?: boolean
}

/**
 * Book one waiting member onto the class (§7, Mindbody's "Add to class"), before
 * or after it has started (`staffLine`):
 * whatever the Cancellation Window says, into the seat any staff booking takes
 * (`seatFor`): a free online seat, else a buffer seat, else an overbook seat
 * for an admin who asked, else `class_full`. The booking is paid for as any
 * booking is; a package that cannot pay is refused with the selection's reason
 * and the member keeps their place. A ClassPass waiting entry is booked as a
 * ClassPass booking instead (no package, no credits, New on the ClassPass
 * page), and its member is never emailed.
 *
 * The member is emailed as an automatic promotion would email them only while
 * the free cancel that email promises is still theirs — before the window.
 * Inside it they get the confirmation any booking staff make for a member sends
 * (prd.md §7.3), which promises none. Once the class has started they are sent
 * nothing.
 */
export async function staffPromote(tenantId: string, input: StaffPromoteInput): Promise<BookClassResult> {
  const now = clockNow()
  const { booking, promotion, email } = await db.transaction(async tx => {
    const cls = await lockClass(tx, tenantId, input.classId)
    if (!cls || cls.lifecycle !== 'active') throw new NotFoundError('class_not_found')
    assertMayWorkClass(input.actor, cls)

    const entry = (await staffLine(tx, tenantId, [cls.id], now)).find(e => e.id === input.entryId)
    if (!entry) throw new NotFoundError('waitlist_entry_not_found')
    // Booking by hand settles a place in line, so this is a guard, not a path.
    if (await holdsSeat(tx, tenantId, entry.clientId, cls.id)) throw new ConflictError('already_booked')

    const decision = seatFor(
      await countSeats(tx, tenantId, cls.id),
      cls,
      input.actor.role,
      input.overbook ?? false,
    )
    if (!decision.ok) {
      const line = await lineState(tx, tenantId, cls, now)
      throw new ConflictError('class_full', {
        waitlist_open: line.open,
        waiting: line.waiting,
        capacity_waitlist: cls.capacityWaitlist,
      })
    }

    let booking: BookClassResult
    if (entry.classpassReservationId) {
      // A ClassPass waiting entry becomes a ClassPass booking: ClassPass paid.
      const booked = await bookClassPassEntry(
        tx,
        tenantId,
        cls,
        { clientId: entry.clientId, reservationId: entry.classpassReservationId },
        decision.seat,
        now,
        { staffId: input.actor.staffId },
      )
      if (!booked) throw new ConflictError('classpass_reservation_taken')
      booking = booked
    } else {
      if (await blockedMember(tx, tenantId, entry.clientId)) {
        throw new ConflictError('client_blocked', {
          message: 'This member has been blocked, so they can’t be added to the class. Unblock them first, or remove them from the waitlist.',
        })
      }
      // Nobody is there to pick, so the Default payer pays.
      const paid = await payAndBook(tx, tenantId, cls, {
        clientId: entry.clientId,
        seat: decision.seat,
        clientPackageId: null,
        allowClash: input.allowClash ?? false,
        now,
        by: { staffId: input.actor.staffId },
      })
      if (!paid.ok) throw await refusalError(tx, tenantId, entry.clientId, paid)
      booking = paid.booking
    }

    await tx
      .update(waitlistEntries)
      .set({ status: 'promoted', bookingId: booking.bookingId, resolvedAt: now, resolvedBy: input.actor.staffId })
      .where(and(eq(waitlistEntries.tenantId, tenantId), eq(waitlistEntries.id, entry.id)))

    // A ClassPass member is not ours to email, and nobody is told "you're
    // booked" for a class that has already started.
    const email = entry.classpassReservationId || cls.startsAt <= now
      ? null
      : beforeWindow(cls.startsAt, await classCancelWindow(tenantId), now)
        ? ('promotion' as const)
        : ('confirmation' as const)
    return {
      booking,
      promotion: { entryId: entry.id, bookingId: booking.bookingId, clientId: entry.clientId, classId: cls.id },
      email,
    }
  })

  // Once the request's transaction has committed (`afterCommit`), never inside it.
  if (email === 'promotion') afterCommit(() => sendPromotionEmails(tenantId, [promotion]))
  if (email === 'confirmation') afterCommit(() => sendClassBookingEmail(tenantId, booking.bookingId))
  return booking
}

/* ── Remove ────────────────────────────────────────────────────────── */

/**
 * Take a waiting member out of the line (§6): `removed`, by this staff member.
 * Everyone behind moves up, since positions are counted, never stored.
 */
export async function staffRemove(
  tenantId: string,
  input: { classId: string; entryId: string; actor: StaffActor },
): Promise<void> {
  const now = clockNow()
  await db.transaction(async tx => {
    const cls = await lockClass(tx, tenantId, input.classId)
    if (!cls) throw new NotFoundError('class_not_found')
    assertMayWorkClass(input.actor, cls)

    const live = (await staffLine(tx, tenantId, [cls.id], now)).some(e => e.id === input.entryId)
    if (!live) throw new NotFoundError('waitlist_entry_not_found')

    await tx
      .update(waitlistEntries)
      .set({ status: 'removed', resolvedAt: now, resolvedBy: input.actor.staffId })
      .where(
        and(
          eq(waitlistEntries.tenantId, tenantId),
          eq(waitlistEntries.id, input.entryId),
          eq(waitlistEntries.classId, cls.id),
          // `expired` is a started class's line once swept.
          inArray(waitlistEntries.status, ['waiting', 'expired']),
        ),
      )
  })
}
