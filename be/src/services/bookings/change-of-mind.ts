/**
 * How often a member may book and take it back.
 *
 * Every booking and every cancel mails somebody, so a member who has made and
 * cancelled this many within a day makes no more until the day has passed.
 * Asked before a booking, never before a cancel: a member can always give a
 * place back. Cancelling bookings made earlier than that counts for nothing,
 * however many go at once, and neither does what the studio cancels.
 */
import { and, count, eq, gt } from 'drizzle-orm'
import { db } from '../../db'
import { bookings, cancellations } from '../../db/schema/bookings'
import { ptRequests } from '../../db/schema/schedule'
import { now as clockNow } from '../../lib/clock'
import { AppError } from '../../shared/errors'

/** Classes: somebody rearranging two or three weeks of daily classes changes fewer, and it is 40 emails to them. */
export const CLASS_CHANGES_PER_DAY = 20
/** Private sessions: each request spends sessions from a package and asks staff to arrange one, so fewer. */
export const PT_CHANGES_PER_DAY = 10

const DAY_MS = 24 * 60 * 60_000
const aDayAgo = () => new Date(clockNow().getTime() - DAY_MS)

function refuseFrom(limit: number, changes: { n: number } | undefined, what: string): void {
  if (Number(changes?.n ?? 0) < limit) return
  throw new AppError(429, 'too_many_requests', {
    message: `You've made and cancelled ${what} many times today. Try again tomorrow, or ask the studio to book for you.`,
  })
}

/** 429 for a member who has booked and cancelled their day's worth of classes. */
export async function assertMayBookAgain(tenantId: string, clientId: string): Promise<void> {
  const since = aDayAgo()
  const [changes] = await db
    .select({ n: count() })
    .from(cancellations)
    .innerJoin(bookings, and(eq(bookings.tenantId, cancellations.tenantId), eq(bookings.id, cancellations.bookingId)))
    .where(
      and(
        eq(cancellations.tenantId, tenantId),
        eq(cancellations.clientId, clientId),
        eq(cancellations.source, 'client'),
        eq(bookings.kind, 'class'),
        gt(cancellations.cancelledAt, since),
        gt(bookings.bookedAt, since),
      ),
    )
  refuseFrom(CLASS_CHANGES_PER_DAY, changes, 'classes')
}

/**
 * 429 for a member who has asked for and withdrawn their day's worth of private
 * sessions. Only those withdrawn while they waited: one staff had scheduled took
 * them a step each time, and cancelling it is the studio's cancellation cap's to judge.
 */
export async function assertMayRequestAgain(tenantId: string, clientId: string): Promise<void> {
  const [changes] = await db
    .select({ n: count() })
    .from(ptRequests)
    .where(
      and(
        eq(ptRequests.tenantId, tenantId),
        eq(ptRequests.clientId, clientId),
        eq(ptRequests.status, 'cancelled_before_scheduled'),
        eq(ptRequests.cancelSource, 'client'),
        gt(ptRequests.createdAt, aDayAgo()),
      ),
    )
  refuseFrom(PT_CHANGES_PER_DAY, changes, 'private session requests')
}
