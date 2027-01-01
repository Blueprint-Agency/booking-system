/**
 * What a member's open QR learns of the desk's scan of it: that they are marked
 * attended, or why the last scan of it was refused.
 *
 * The member's phone asks every couple of seconds while the QR is on screen, so
 * the answer is one read by primary key. Only a refusal that names a time to
 * come back reads more.
 */
import { and, eq } from 'drizzle-orm'
import { db } from '../../db'
import { bookings, checkIns, scanRefusals } from '../../db/schema/bookings'
import { classes, ptSessions } from '../../db/schema/schedule'
import { now as clockNow } from '../../lib/clock'
import { NotFoundError } from '../../shared/errors'
import { windowMinutes } from './check-in'
import { checkInOpensAt } from './check-in-window'

/**
 * Why a scan was refused, as far as the member is told. The desk's other
 * reasons (an Instructor scanning a class they do not teach) are staff
 * business, and reach the member as `other`.
 */
type MemberRefusalReason = 'not_open' | 'closed' | 'booking_cancelled' | 'session_cancelled' | 'other'

const MEMBER_REASONS: Record<string, MemberRefusalReason> = {
  check_in_not_open: 'not_open',
  check_in_closed: 'closed',
  booking_cancelled: 'booking_cancelled',
  session_cancelled: 'session_cancelled',
}

export interface ScanResultView {
  state: 'pending' | 'attended' | 'no_show' | 'n_a'
  /** When they were marked attended; null while not, and on an imported visit. */
  markedAt: Date | null
  /** This read's moment on the server's clock, which a `since` is told from. */
  now: Date
  /** The latest refused scan after `since`; none without a `since`. */
  refused: { reason: MemberRefusalReason; at: Date; opensAt?: Date } | null
}

/** One of the member's own bookings; anyone else's is not found. */
export async function readScanResult(
  tenantId: string,
  clientId: string,
  bookingId: string,
  since?: Date,
): Promise<ScanResultView> {
  const now = clockNow()
  const [row] = await db
    .select({
      state: bookings.checkInState,
      markedAt: checkIns.checkedInAt,
      refusedCode: scanRefusals.code,
      refusedAt: scanRefusals.refusedAt,
      classId: bookings.classId,
      ptSessionId: bookings.ptSessionId,
    })
    .from(bookings)
    .leftJoin(checkIns, and(eq(checkIns.tenantId, bookings.tenantId), eq(checkIns.bookingId, bookings.id)))
    .leftJoin(scanRefusals, and(eq(scanRefusals.tenantId, bookings.tenantId), eq(scanRefusals.bookingId, bookings.id)))
    .where(and(eq(bookings.tenantId, tenantId), eq(bookings.id, bookingId), eq(bookings.clientId, clientId)))
    .limit(1)
  if (!row) throw new NotFoundError('booking_not_found')

  const attended = row.state === 'attended'
  const result: ScanResultView = { state: row.state, markedAt: attended ? row.markedAt : null, now, refused: null }
  // Marked since, by a later scan or by hand: the refusal is over.
  if (attended || !since || !row.refusedAt || row.refusedAt <= since) return result

  const reason = MEMBER_REASONS[row.refusedCode ?? ''] ?? 'other'
  result.refused = { reason, at: row.refusedAt }
  if (reason === 'not_open') result.refused.opensAt = await opensAt(tenantId, row)
  return result
}

/** When the scan will be taken: the session's start now, less the studio's Check-in Window. */
async function opensAt(
  tenantId: string,
  booking: { classId: string | null; ptSessionId: string | null },
): Promise<Date | undefined> {
  const table = booking.classId ? classes : ptSessions
  const [session] = await db
    .select({ startsAt: table.startsAt })
    .from(table)
    .where(and(eq(table.tenantId, tenantId), eq(table.id, (booking.classId ?? booking.ptSessionId)!)))
    .limit(1)
  return session && checkInOpensAt(session.startsAt, await windowMinutes(db, tenantId))
}
