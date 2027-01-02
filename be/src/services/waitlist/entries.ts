/**
 * A member joining and leaving a class's waitlist (spec-waitlist.md §4, §6).
 *
 * Joining costs nothing: no credit is debited and no package is activated. It
 * checks that the member *could* pay, with the same selection a booking runs,
 * and the package is chosen again at promotion — packages change in between.
 */
import { and, eq, isNull, sql } from 'drizzle-orm'
import { db } from '../../db'
import { waitlistEntries } from '../../db/schema/bookings'
import { clients } from '../../db/schema/identity'
import { candidatePackages, holdsSeat, lockClass } from '../bookings/book'
import { countSeats } from '../bookings/seats'
import { assertMemberFree } from '../bookings/member-time'
import { selectPackage } from '../packages/selection'
import { readClassRule } from '../schedule/package-rules'
import { ConflictError, NotFoundError } from '../../shared/errors'
import { beforeWindow, joinRefusal, positions } from './rules'
import { waitingLine, waitlistEnabled } from './line'
import { classCancelWindow } from '../policy/cancel-window'
import { assertMayWorkClass, type StaffActor } from './staff'
import { assertMemberMayBook } from '../clients/booking-ban'

export interface JoinResult {
  entryId: string
  position: number
}

/**
 * Put a member in a full class's line. The checks run in §4's order under the
 * class row lock, so the line's length and the seat count cannot move between
 * being read and the entry being written.
 *
 * `staff` is set when staff put the member in line from a full class's Add
 * member prompt (§7). The rules are the member's own; staff must also be allowed
 * to work the class, and the member must be one of this studio's. Who did it is
 * the route's audit record — the entry itself is the member's place in line.
 *
 * A member holding a booking at an overlapping time is refused `time_clash`:
 * a place in line is a promise of a seat they could not sit in. Staff may put
 * them in line anyway once warned (`allowClash`); a promotion still skips them
 * while the clash stands (./promote).
 *
 * A member under a Booking ban cannot join (`booking_banned`). Staff may put
 * them in line, where a promotion likewise skips them until the ban ends.
 */
export async function join(
  tenantId: string,
  clientId: string,
  classId: string,
  now: Date,
  staff?: StaffActor,
  opts: { allowClash?: boolean } = {},
): Promise<JoinResult> {
  return db.transaction(async tx => {
    const cls = await lockClass(tx, tenantId, classId)
    if (staff) {
      if (cls) assertMayWorkClass(staff, cls)
      const [client] = await tx
        .select({ id: clients.id })
        .from(clients)
        .where(and(eq(clients.tenantId, tenantId), eq(clients.id, clientId), isNull(clients.deletedAt)))
        .limit(1)
      if (!client) throw new NotFoundError('client_not_found')
    } else {
      await assertMemberMayBook(tx, tenantId, clientId, now)
    }
    const active = !!cls && cls.lifecycle === 'active'
    // The line closes at the class Cancellation Window (§4).
    const windowHours = cls ? await classCancelWindow(tenantId) : 0

    const booked = (await holdsSeat(tx, tenantId, clientId, classId)) !== null
    const waiting = cls ? await waitingLine(tx, tenantId, classId, now) : []
    const counts = await countSeats(tx, tenantId, classId)

    const refusal = joinRefusal({
      enabled: waitlistEnabled(tenantId),
      classActive: active,
      closed: !cls || !beforeWindow(cls.startsAt, windowHours, now),
      alreadyBooked: booked,
      alreadyWaiting: waiting.some(e => e.clientId === clientId),
      onlineFull: !!cls && counts.onlineUsed >= cls.capacityOnline,
      waiting: waiting.length,
      capacityWaitlist: cls?.capacityWaitlist ?? 0,
    })
    if (refusal === 'class_not_found') throw new NotFoundError(refusal)
    if (refusal === 'waitlist_closed') throw new ConflictError(refusal, { window_hours: windowHours })
    if (refusal) throw new ConflictError(refusal)

    await assertMemberFree(
      tx,
      tenantId,
      clientId,
      { startsAt: cls!.startsAt, endsAt: cls!.endsAt },
      { exclude: { kind: 'class', id: cls!.id }, allowClash: !!staff && (opts.allowClash ?? false) },
    )

    // Could the member pay if a seat opened now? The Default payer a promotion
    // would use, read without locking or spending anything.
    const choice = selectPackage({
      packages: await candidatePackages(tx, tenantId, clientId),
      classLocationId: cls!.locationId,
      classStartsAt: cls!.startsAt,
      creditCost: cls!.creditCost,
      classEntityId: cls!.entityId,
      rule: await readClassRule(tx, tenantId, cls!),
      now,
    })
    if (!choice.ok) throw new ConflictError(choice.refusal)

    const [entry] = await tx
      .insert(waitlistEntries)
      // `clock_timestamp()`, not the column's `now()` default: `now()` is when
      // the transaction began, and a join that waited on the class lock began
      // before the one it queued behind — it would jump ahead of it in line.
      .values({ tenantId, clientId, classId, status: 'waiting', joinedAt: sql`clock_timestamp()` })
      .returning({ id: waitlistEntries.id, joinedAt: waitlistEntries.joinedAt })

    const position = positions([...waiting, { id: entry!.id, clientId, joinedAt: entry!.joinedAt }]).get(entry!.id)!
    return { entryId: entry!.id, position }
  })
}

/**
 * The member leaves the line (§6): `withdrawn`, any time before the class
 * starts. Not a cancellation — no `cancellations` row, no inbox item, nothing
 * against the cancellation cap.
 */
export async function leave(tenantId: string, clientId: string, entryId: string, now: Date): Promise<void> {
  await db.transaction(async tx => {
    const [entry] = await tx
      .select({ classId: waitlistEntries.classId })
      .from(waitlistEntries)
      .where(
        and(
          eq(waitlistEntries.tenantId, tenantId),
          eq(waitlistEntries.id, entryId),
          eq(waitlistEntries.clientId, clientId),
        ),
      )
      .limit(1)
    const cls = entry && (await lockClass(tx, tenantId, entry.classId))
    if (!cls || cls.startsAt <= now) throw new NotFoundError('waitlist_entry_not_found')

    const left = await tx
      .update(waitlistEntries)
      .set({ status: 'withdrawn', resolvedAt: now, resolvedBy: 'client' })
      .where(
        and(
          eq(waitlistEntries.tenantId, tenantId),
          eq(waitlistEntries.id, entryId),
          eq(waitlistEntries.status, 'waiting'),
        ),
      )
      .returning({ id: waitlistEntries.id })
    if (left.length === 0) throw new NotFoundError('waitlist_entry_not_found')
  })
}
