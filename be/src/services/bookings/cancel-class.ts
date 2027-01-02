/**
 * Cancels an entire class instance — bulk full refund to every confirmed booker.
 * See admin-restructure.md §10 (class detail).
 *
 * Two actors reach this, and they get the SAME outcome for members — only the
 * recorded provenance differs (`source`):
 *   - `admin`      — any admin, no reason required.
 *   - `instructor` — the class's MAIN instructor cancelling their own class
 *                    (spec-instructor-leave.md § instructor-initiated class
 *                    cancellation). Reason required; no notice window; all
 *                    admins are emailed afterwards.
 *
 * Cancellation bypasses window/cap (always full refund). Unlimited bookings
 * (0 credits used) just release the seat — outcome `n_a`, no balance write. All in one
 * transaction; the class row is locked FOR UPDATE so it can't race in-flight bookings/cancels.
 */
import { and, eq, inArray } from 'drizzle-orm'
import { afterCommit, db, retryingTransaction } from '../../db'
import { classes } from '../../db/schema/schedule'
import { classTypes } from '../../db/schema/catalog'
import { staffUsers } from '../../db/schema/identity'
import { bookings, cancellations } from '../../db/schema/bookings'
import { owedStates } from './seats'
import { byStaff, recordStatusChange } from './status-history'
import { lockPackages, refundCredits } from '../packages/ledger'
import { computeEventState } from '../policy/event-state'
import { staffCancelInTime } from '../policy/evaluate-cancellation'
import { now as clockNow } from '../../lib/clock'
import { removeLineForCancelledClass } from '../waitlist/line'
import { emailEveryAdmin } from '../notifications/send'
import { sendClassCancelledByStudioEmails, sendClassCancelledToWaitlistEmails, type StudioCancelNotice } from '../notifications/send-booking-email'
import { emailWhen } from '../notifications/email-dates'
import { tenantTimezone } from '../tenants/tenants'
import { activeAdminIds, recordUpdate, staffNameFor, studioWhen } from '../attention/updates'
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from '../../shared/errors'
import type { Tx } from '../schedule/roster'
import { classSubject, readInstructors, recordSessionCancelledByAdmin } from '../attention/session-updates'

type CancelClassSource = 'admin' | 'instructor'

interface CancelClassInput {
  classId: string
  actorStaffId: string
  /** Who is acting. Defaults to `admin` (the original caller). */
  source?: CancelClassSource
  /** Required when `source` is `instructor`; it goes to every admin in their email. */
  reason?: string
  /**
   * Staff were told members are checked in to a class that has started
   * (`class_has_check_ins`) and are cancelling anyway: those members get their
   * credits back, and the class owes no Instructor Pay.
   */
  allowCheckedIn?: boolean
  /**
   * How many they were told: more checked in since is asked about again. Left
   * out, `allowCheckedIn` holds for any number.
   */
  checkedInShown?: number
}

interface CancelClassResult {
  totalBookings: number
  refundedCount: number
  /** How many of them were checked in. Their `check_ins` rows stay as the record. */
  checkedInCount: number
}

export async function cancelClass(
  tenantId: string,
  input: CancelClassInput,
): Promise<CancelClassResult> {
  // A promotion that passes the head of a line by locks the next member's
  // packages only once it reaches them, after the class's own.
  return retryingTransaction('whole-class cancel', tx => cancelClassInTx(tx, tenantId, input))
}

export async function cancelClassInTx(
  tx: Tx,
  tenantId: string,
  input: CancelClassInput,
): Promise<CancelClassResult> {
  const { classId, actorStaffId } = input
  const source: CancelClassSource = input.source ?? 'admin'
  const reason = input.reason?.trim() ?? ''
  // Instructors only ever get here for their OWN class, with a reason. Checked
  // in the service (not the route) so no future caller can skip it.
  if (source === 'instructor' && !reason) throw new BadRequestError('reason_required')

  const [cls] = await tx
    .select({
      id: classes.id,
      lifecycle: classes.lifecycle,
      mainInstructorId: classes.mainInstructorId,
      startsAt: classes.startsAt,
      endsAt: classes.endsAt,
      createdAt: classes.createdAt,
      classTypeId: classes.classTypeId,
    })
    .from(classes)
    .where(and(eq(classes.tenantId, tenantId), eq(classes.id, classId)))
    .for('update')
    .limit(1)
  if (!cls) throw new NotFoundError('class_not_found')
  if (source === 'instructor' && cls.mainInstructorId !== actorStaffId) {
    throw new ForbiddenError('not_main_instructor')
  }
  if (cls.lifecycle !== 'active') throw new ConflictError('class_not_active')

  const now = clockNow()

  // A class that has already finished can't be "cancelled" — that would refund
  // every attendee for a class they sat through. Mid-session cancellation (state
  // `ongoing`) stays allowed: the aircon really does break 10 minutes in.
  // One exception: an Admin may take off a class recorded after it had ended,
  // typed in by mistake, once nobody holds a place or a no-show on it.
  const state = computeEventState({
    startsAt: cls.startsAt,
    endsAt: cls.endsAt,
    lifecycle: cls.lifecycle,
    now,
  })
  if (state === 'completed') {
    const recordedAfter = source === 'admin' && cls.createdAt > cls.endsAt
    // Read under the class lock, which every booking takes, so none slips in.
    const [held] = recordedAfter
      ? await tx
          .select({ id: bookings.id })
          .from(bookings)
          .where(
            and(
              eq(bookings.tenantId, tenantId),
              eq(bookings.classId, classId),
              inArray(bookings.state, ['confirmed', 'no_show']),
            ),
          )
          .limit(1)
      : []
    if (!recordedAfter || held) throw new ConflictError('class_completed')
  }

  // All confirmed bookings → cancel + refund, below, with any marked a No-show
  // before the start (`owedStates`). Locked before the check-in question, so a
  // check-in in flight is either counted here or refused after.
  const confirmed = await tx
    .select({
      id: bookings.id,
      clientId: bookings.clientId,
      clientPackageId: bookings.clientPackageId,
      used: bookings.creditsOrSessionsUsed,
      checkInState: bookings.checkInState,
    })
    .from(bookings)
    .where(
      and(
        eq(bookings.tenantId, tenantId),
        eq(bookings.classId, classId),
        inArray(bookings.state, owedStates(cls.startsAt, now)),
      ),
    )
    .for('update')
  const checkedInCount = confirmed.filter(bk => bk.checkInState === 'attended').length
  const acknowledged = input.allowCheckedIn ? (input.checkedInShown ?? checkedInCount) : 0
  if (state === 'ongoing' && checkedInCount > acknowledged) {
    throw new ConflictError('class_has_check_ins', {
      message:
        `${checkedInCount === 1 ? '1 member is' : `${checkedInCount} members are`} marked attended for this class. ` +
        'Cancelling gives them their credits back, and the instructor is not owed for the class.',
      checked_in: checkedInCount,
    })
  }

  // Flip the class.
  await tx
    .update(classes)
    .set({ lifecycle: 'cancelled', cancelledAt: now, cancelledByStaffId: actorStaffId })
    .where(and(eq(classes.tenantId, tenantId), eq(classes.id, classId)))

  // Everyone teaching it is told an admin cancelled it. An instructor
  // cancelling their own class tells the admins by email, not the instructors.
  // Nobody is told about one recorded by mistake after the fact.
  if (source === 'admin' && state !== 'completed') {
    await recordSessionCancelledByAdmin(tenantId, {
      actorStaffId,
      kind: 'class',
      sessionId: classId,
      subject: await classSubject(tenantId, cls.classTypeId),
      startsAt: cls.startsAt,
      instructorIds: (await readInstructors(tenantId, 'class', classId)).instructorIds,
    })
  }

  await lockPackages(tx, tenantId, { packageIds: confirmed.flatMap(b => (b.clientPackageId ? [b.clientPackageId] : [])) })

  // Whether the cancel came before the class window, as a staff cancel of
  // one booking records it: never acted on, every credit comes back.
  const wasWithinWindow = await staffCancelInTime(tenantId, 'class', cls.startsAt, now)

  await recordStatusChange(tx, tenantId, confirmed.map(b => b.id), 'cancelled', byStaff(actorStaffId))

  let refundedCount = 0
  const notices: StudioCancelNotice[] = []
  for (const bk of confirmed) {
    const used = bk.used ?? 0
    // Ledger re-derives `active` — an emptied bundle refunded here is
    // spendable again. Nothing goes back to
    // a Voided package, the member has their money: the ledger says so under
    // the package lock, and the booking settles `n_a`.
    let refundFired = false
    if (used > 0 && bk.clientPackageId) {
      const { landed } = await refundCredits(tx, {
        tenantId,
        clientId: bk.clientId,
        clientPackageId: bk.clientPackageId,
        amount: used,
        reason:
          source === 'instructor'
            ? 'instructor_class_cancellation_refund'
            : 'admin_class_cancellation_refund',
        cause: 'returned',
        bookingId: bk.id,
        actor: 'staff',
        actedByStaffId: actorStaffId,
      })
      refundFired = landed
    }
    if (refundFired) refundedCount++
    notices.push({ bookingId: bk.id, returned: refundFired ? used : 0 })

    await tx.insert(cancellations).values({
      tenantId,
      bookingId: bk.id,
      clientId: bk.clientId,
      kind: 'class',
      source,
      cancelledByStaffId: actorStaffId,
      wasWithinWindow,
      wasWithinCap: true,
      refundFired,
      lateCancel: false,
      cancelledAt: now,
    })

    await tx
      .update(bookings)
      .set({
        state: 'cancelled',
        refundOutcome: refundFired ? 'credit_returned' : 'n_a',
        checkInState: 'n_a',
        cancelledAt: now,
      })
      .where(and(eq(bookings.tenantId, tenantId), eq(bookings.id, bk.id)))
  }

  // Nobody is left queued for a class that will not run (spec-waitlist.md §6).
  // A member also booked on it and still waiting (booking settles the entry, so
  // only an entry that predates that is both) is told once, by the booking's
  // email.
  const booked = new Set(confirmed.map(bk => bk.clientId))
  const waiting = (await removeLineForCancelledClass(tx, tenantId, classId, actorStaffId, now)).filter(id => !booked.has(id))

  // Both once the request's transaction has committed (`afterCommit`), the
  // Admins first.
  if (source === 'instructor') {
    // The bell's Update, in this transaction so it exists exactly when the
    // cancel does. The admin who cancelled their own class through the
    // instructor route is the actor and is left out.
    const [type] = await tx
      .select({ name: classTypes.name })
      .from(classTypes)
      .where(and(eq(classTypes.tenantId, tenantId), eq(classTypes.id, cls.classTypeId)))
      .limit(1)
    await recordUpdate(tenantId, 'class_cancelled_by_instructor', await activeAdminIds(tenantId, actorStaffId), {
      classId,
      className: type?.name ?? 'Class',
      instructorName: await staffNameFor(tenantId, actorStaffId, 'An instructor'),
      when: await studioWhen(tenantId, cls.startsAt),
      reason,
      refundedCount,
    })
    afterCommit(() =>
      emailAdmins({
        tenantId,
        classTypeId: cls.classTypeId,
        startsAt: cls.startsAt,
        instructorStaffId: actorStaffId,
        reason,
        refundedCount,
      }),
    )
  }

  afterCommit(() => sendClassCancelledByStudioEmails(tenantId, notices))
  if (waiting.length > 0) afterCommit(() => sendClassCancelledToWaitlistEmails(tenantId, classId, waiting))

  return { totalBookings: confirmed.length, refundedCount, checkedInCount }
}

/**
 * Best-effort — runs after the transaction commits and never throws (the swallow
 * lives in `emailEveryAdmin`). A class that is already cancelled must not 500
 * because the mail misbehaved.
 */
async function emailAdmins(args: {
  tenantId: string
  classTypeId: string
  startsAt: Date
  instructorStaffId: string
  reason: string
  refundedCount: number
}): Promise<void> {
  await emailEveryAdmin(
    args.tenantId,
    'instructor_cancel_class',
    async () => {
      const [type] = await db
        .select({ name: classTypes.name })
        .from(classTypes)
        .where(and(eq(classTypes.tenantId, args.tenantId), eq(classTypes.id, args.classTypeId)))
        .limit(1)
      const [instructor] = await db
        .select({ name: staffUsers.name })
        .from(staffUsers)
        .where(
          and(eq(staffUsers.tenantId, args.tenantId), eq(staffUsers.id, args.instructorStaffId)),
        )
        .limit(1)
      return {
        class_name: type?.name ?? 'Class',
        date: emailWhen(await tenantTimezone(args.tenantId)).format(args.startsAt),
        instructor_name: instructor?.name ?? 'An instructor',
        reason: args.reason,
        refunded_count: String(args.refundedCount),
      }
    },
    { classTypeId: args.classTypeId, instructorStaffId: args.instructorStaffId },
  )
}
