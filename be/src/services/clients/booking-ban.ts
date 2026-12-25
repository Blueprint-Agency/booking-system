/**
 * A **Booking ban** (be/CONTEXT.md): for a number of days an Admin chooses, a
 * member cannot book for themselves.
 *
 * Unlike a block, the member keeps their account: they sign in, see and cancel
 * what they already hold, and can still buy a package. What is refused is every
 * way a member takes a place on their own: a class, a class's waitlist, a
 * private session request and a workshop place. Staff may still book them, and a
 * ClassPass booking is ClassPass's, not the member's own.
 *
 * The ban ends by itself: it is a moment on the member's row, read against the
 * clock, so no job lifts it.
 */
import { and, eq } from 'drizzle-orm'
import { db } from '../../db'
import { clients } from '../../db/schema/identity'
import { auditLog } from '../../db/schema/ledger'
import { now as clockNow } from '../../lib/clock'
import { plusCalendarDays } from '../../lib/studio-time'
import { ConflictError, NotFoundError } from '../../shared/errors'
import type { Tx } from '../packages/ledger'
import { tenantTimezone } from '../tenants/tenants'
import type { ClientRow } from './manage'

export const BOOKING_BAN_MAX_DAYS = 365

/** When the member's ban ends, or null when they have none or it is over. */
export function liveBookingBan(row: Pick<ClientRow, 'bookingBannedUntil'>, now: Date): Date | null {
  return row.bookingBannedUntil && row.bookingBannedUntil > now ? row.bookingBannedUntil : null
}

/** When this member's live ban ends, or null. */
export async function bookingBannedUntil(
  reader: typeof db | Tx,
  tenantId: string,
  clientId: string,
  now: Date,
): Promise<Date | null> {
  const [row] = await reader
    .select({ bookingBannedUntil: clients.bookingBannedUntil })
    .from(clients)
    .where(and(eq(clients.tenantId, tenantId), eq(clients.id, clientId)))
    .limit(1)
  return row ? liveBookingBan(row, now) : null
}

/** 409 `booking_banned { banned_until }` for a member booking for themselves while banned. */
export async function assertMemberMayBook(
  reader: typeof db | Tx,
  tenantId: string,
  clientId: string,
  now: Date,
): Promise<void> {
  const until = await bookingBannedUntil(reader, tenantId, clientId, now)
  if (until) throw new ConflictError('booking_banned', { banned_until: until.toISOString() })
}

export interface BanFromBookingInput {
  tenantId: string
  clientId: string
  actorStaffId: string
  /** Whole days from now, on the studio's clock: the same time of day that many days on. */
  days: number
  reason?: string
}

/**
 * Ban a member from booking for `days` from now. A member already banned gets
 * the new length from now, in place of what was left. Bookings already made
 * stand, and so does a place in a waitlist, which is passed over while the ban
 * lasts (`services/waitlist/promote.ts`).
 */
export async function banFromBooking(input: BanFromBookingInput): Promise<ClientRow> {
  const until = plusCalendarDays(await tenantTimezone(input.tenantId), clockNow(), input.days)
  return writeBan(input, { bookingBannedUntil: until, bookingBanReason: input.reason?.trim() || null }, 'client_booking_banned')
}

export interface LiftBookingBanInput {
  tenantId: string
  clientId: string
  actorStaffId: string
}

/** End a member's ban now. A member with none is left as they are, and nothing is recorded. */
export async function liftBookingBan(input: LiftBookingBanInput): Promise<ClientRow> {
  return writeBan(input, { bookingBannedUntil: null, bookingBanReason: null }, 'client_booking_ban_lifted')
}

async function writeBan(
  who: { tenantId: string; clientId: string; actorStaffId: string },
  ban: Pick<ClientRow, 'bookingBannedUntil' | 'bookingBanReason'>,
  action: 'client_booking_banned' | 'client_booking_ban_lifted',
): Promise<ClientRow> {
  const theMember = and(eq(clients.tenantId, who.tenantId), eq(clients.id, who.clientId))
  return db.transaction(async tx => {
    const [target] = await tx.select().from(clients).where(theMember).for('no key update').limit(1)
    if (!target) throw new NotFoundError('client_not_found')
    // A blocked member's record is closed, as it is to a profile edit: unblock first.
    if (target.deletedAt) throw new ConflictError('client_blocked')
    if (!ban.bookingBannedUntil && !liveBookingBan(target, clockNow())) return target

    const [row] = await tx
      .update(clients)
      .set({ ...ban, updatedAt: new Date() })
      .where(theMember)
      .returning()
    await tx.insert(auditLog).values({
      tenantId: who.tenantId,
      actorStaffId: who.actorStaffId,
      actorType: 'staff',
      action,
      targetTable: 'clients',
      targetId: who.clientId,
      payload: {
        from: { banned_until: target.bookingBannedUntil, reason: target.bookingBanReason },
        to: { banned_until: ban.bookingBannedUntil, reason: ban.bookingBanReason },
      },
    })
    return row!
  })
}
