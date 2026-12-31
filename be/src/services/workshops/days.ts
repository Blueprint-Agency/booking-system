import { and, count, eq, inArray, max, sql } from 'drizzle-orm'
import { db } from '../../db'
import {
  workshops,
  workshopDays,
  workshopTierDays,
} from '../../db/schema/schedule'
import { bookings } from '../../db/schema/bookings'
import { now as clockNow } from '../../lib/clock'
import { ConflictError, NotFoundError, BadRequestError } from '../../shared/errors'
import { assertRoomInLocation } from '../schedule/room-conflicts'
import { assertAvailable, eventSubjects } from '../schedule/occupancy'
// The tenant gate every entry point here starts with: the workshop exists AND
// is this tenant's, so an id borrowed from another studio is
// `workshop_not_found` before any day is read, written or deleted. One
// definition, shared with ./tiers.ts.
import { getWorkshop as ensureWorkshop } from './publish'
import { readInstructors, recordSessionChanged } from '../attention/session-updates'
import { confirmedPlacesByDay } from './capacity'
import { claimWorkshop, refuseLeave } from './leave'
import { tellingAttendees } from './tell-attendees'
import { refuseOpenPurchases } from './tiers'

export type WorkshopDayRow = typeof workshopDays.$inferSelect

export interface CreateDayInput {
  ord: number
  roomId: string
  startsAt: Date
  endsAt: Date
  basePriceSgd: string
  capacityOnline: number
  capacityWaitlist?: number
  capacityBuffer?: number
}

type Places = Pick<CreateDayInput, 'capacityOnline' | 'capacityWaitlist' | 'capacityBuffer'>

function assertDayHasCapacity(p: Places): void {
  if (p.capacityOnline + (p.capacityWaitlist ?? 0) + (p.capacityBuffer ?? 0) > 0) return
  throw new BadRequestError('capacity_required', {
    message: 'Give the workshop day at least one online, buffer or waitlist place.',
  })
}

export async function listDays(tenantId: string, workshopId: string): Promise<WorkshopDayRow[]> {
  await ensureWorkshop(tenantId, workshopId)
  return db
    .select()
    .from(workshopDays)
    .where(and(eq(workshopDays.tenantId, tenantId), eq(workshopDays.workshopId, workshopId)))
    .orderBy(workshopDays.ord)
}

/**
 * A workshop whose last day is over was held, and takes no further day: one
 * still to come would take its instructors' pay out of the month it was settled
 * in, and make it one that can be cancelled again (./cancel.ts, the same rule).
 */
export async function refuseDayOnceEnded(tenantId: string, workshopId: string): Promise<void> {
  const [last] = await db
    .select({ endsAt: max(workshopDays.endsAt) })
    .from(workshopDays)
    .where(and(eq(workshopDays.tenantId, tenantId), eq(workshopDays.workshopId, workshopId)))
  if (last?.endsAt && clockNow() > last.endsAt) {
    throw new ConflictError('workshop_ended', {
      message: 'This workshop has ended, so no day can be added to it. Create a new workshop for the new day.',
    })
  }
}

/** One day added on its own, to a workshop that has not ended. */
export async function addDay(tenantId: string, workshopId: string, input: CreateDayInput): Promise<WorkshopDayRow> {
  return db.transaction(async tx => {
    await ensureWorkshop(tenantId, workshopId, { lock: true })
    await refuseDayOnceEnded(tenantId, workshopId)
    const before = await claimWorkshop(tx, tenantId, workshopId, { roomIds: [input.roomId] })
    const day = await createDay(tenantId, workshopId, input)
    await refuseLeave(tx, tenantId, workshopId, before)
    return day
  })
}

/** A day as part of a save that has asked `refuseDayOnceEnded` itself; on its own, `addDay`. */
export async function createDay(
  tenantId: string,
  workshopId: string,
  input: CreateDayInput,
): Promise<WorkshopDayRow> {
  const w = await ensureWorkshop(tenantId, workshopId)
  if (input.endsAt <= input.startsAt) throw new BadRequestError('ends_at_must_be_after_starts_at')
  assertDayHasCapacity(input)
  await assertRoomInLocation(tenantId, input.roomId, w.locationId)
  return db.transaction(async tx => {
    await assertAvailable(tx, tenantId, eventSubjects(input.roomId, []), {
      startsAt: input.startsAt,
      endsAt: input.endsAt,
    })
    const [row] = await tx
      .insert(workshopDays)
      .values({
        tenantId,
        workshopId,
        ord: input.ord,
        roomId: input.roomId,
        startsAt: input.startsAt,
        endsAt: input.endsAt,
        basePriceSgd: input.basePriceSgd,
        capacityOnline: input.capacityOnline,
        capacityWaitlist: input.capacityWaitlist ?? 0,
        capacityBuffer: input.capacityBuffer ?? 0,
      })
      .returning()
    return row!
  })
}

/** One day edited on its own: `updateDay`, and its ticket holders told when it moved. */
export function editDay(
  tenantId: string,
  workshopId: string,
  dayId: string,
  patch: Partial<CreateDayInput>,
  actorStaffId?: string,
): Promise<WorkshopDayRow> {
  return tellingAttendees(tenantId, workshopId, () =>
    db.transaction(async tx => {
      await ensureWorkshop(tenantId, workshopId, { lock: true })
      const before = await claimWorkshop(tx, tenantId, workshopId, { roomIds: patch.roomId ? [patch.roomId] : [] })
      const day = await updateDay(tenantId, workshopId, dayId, patch, actorStaffId)
      await refuseLeave(tx, tenantId, workshopId, before)
      return day
    }),
  )
}

/**
 * A day as part of a save that tells the ticket holders itself; on its own,
 * `editDay`. Both hold the workshop row, which every sale of a place waits for,
 * so the places counted here are the places booked.
 */
export async function updateDay(
  tenantId: string,
  workshopId: string,
  dayId: string,
  patch: Partial<CreateDayInput>,
  /** Who made the edit: the workshop's instructors are told of a change by anyone else. */
  actorStaffId?: string,
  /**
   * Who is told of a move: the instructors the day keeps. Left out, it is whoever
   * is on the workshop now. A save that also changes the roster passes the ones
   * on both sides of it, so one it adds is not told the day moved (they are told
   * they were scheduled) and one it removes is told only that they were removed.
   */
  told?: { mainId: string | null; instructorIds: string[] },
): Promise<WorkshopDayRow> {
  const w = await ensureWorkshop(tenantId, workshopId)
  const [existing] = await db
    .select()
    .from(workshopDays)
    .where(
      and(
        eq(workshopDays.tenantId, tenantId),
        eq(workshopDays.id, dayId),
        eq(workshopDays.workshopId, workshopId),
      ),
    )
    .limit(1)
  if (!existing) throw new NotFoundError('workshop_day_not_found')

  const nextStarts = patch.startsAt ?? existing.startsAt
  const nextEnds = patch.endsAt ?? existing.endsAt
  if (nextEnds <= nextStarts) {
    throw new BadRequestError('ends_at_must_be_after_starts_at')
  }
  // A day that has started is a record of when it was held. Its room, and who
  // taught the workshop for what pay, can still be put right; the save re-sends
  // the times of every day, so only a changed one is refused.
  const now = clockNow()
  const started = existing.startsAt <= now
  const movesStart = nextStarts.getTime() !== existing.startsAt.getTime()
  if (started && (movesStart || nextEnds.getTime() !== existing.endsAt.getTime())) {
    throw new ConflictError('workshop_day_started', {
      message: 'A day of this workshop has already started, so its date and time can no longer change.',
    })
  }
  if (movesStart && nextStarts <= now) {
    throw new BadRequestError('starts_at_in_past', {
      message: "A workshop day can't be moved to a time that has already passed. Pick a date and start time still to come.",
    })
  }
  assertDayHasCapacity({
    capacityOnline: patch.capacityOnline ?? existing.capacityOnline,
    capacityWaitlist: patch.capacityWaitlist ?? existing.capacityWaitlist,
    capacityBuffer: patch.capacityBuffer ?? existing.capacityBuffer,
  })
  // Only a lower figure is asked about: a save re-sends every day's, and one already oversold must stay editable.
  if (patch.capacityOnline !== undefined && patch.capacityOnline < existing.capacityOnline) {
    const confirmed = (await confirmedPlacesByDay(tenantId, [existing.id])).get(existing.id) ?? 0
    if (patch.capacityOnline < confirmed) {
      throw new ConflictError('capacity_below_bookings', {
        confirmed,
        message: `This workshop day has ${confirmed} confirmed booking${confirmed === 1 ? '' : 's'}, so its online places can't go below that.`,
      })
    }
  }

  // An empty UPDATE is an error, and the day is as it should be.
  if (Object.values(patch).every(v => v === undefined)) return existing

  // Re-run room validation when the room, start, or end changes.
  const nextRoomId = patch.roomId ?? existing.roomId
  const roomChanged = patch.roomId !== undefined && patch.roomId !== existing.roomId
  const timeChanged = patch.startsAt !== undefined || patch.endsAt !== undefined
  const movedRoom = roomChanged || timeChanged ? nextRoomId : null
  if (movedRoom) await assertRoomInLocation(tenantId, movedRoom, w.locationId)

  return db.transaction(async tx => {
    // Where a day that has started was held is a fact, whatever else is in the room.
    if (!started) {
      await assertAvailable(
        tx,
        tenantId,
        eventSubjects(movedRoom, []),
        { startsAt: nextStarts, endsAt: nextEnds },
        { kind: 'workshop_day', id: dayId },
      )
    }
    const [row] = await tx
      .update(workshopDays)
      .set({
        ...(patch.ord !== undefined ? { ord: patch.ord } : {}),
        ...(patch.roomId !== undefined ? { roomId: patch.roomId } : {}),
        ...(patch.startsAt !== undefined ? { startsAt: patch.startsAt } : {}),
        ...(patch.endsAt !== undefined ? { endsAt: patch.endsAt } : {}),
        ...(patch.basePriceSgd !== undefined ? { basePriceSgd: patch.basePriceSgd } : {}),
        ...(patch.capacityOnline !== undefined ? { capacityOnline: patch.capacityOnline } : {}),
        ...(patch.capacityWaitlist !== undefined ? { capacityWaitlist: patch.capacityWaitlist } : {}),
        ...(patch.capacityBuffer !== undefined ? { capacityBuffer: patch.capacityBuffer } : {}),
      })
      .where(and(eq(workshopDays.tenantId, tenantId), eq(workshopDays.id, dayId)))
      .returning()
    // The instructors are told when someone else moved the day or its room.
    const instructors = told ?? (await readInstructors(tenantId, 'workshop', workshopId))
    const snapshotOf = (d: { startsAt: Date; endsAt: Date; roomId: string | null }) => ({
      startsAt: d.startsAt,
      endsAt: d.endsAt,
      roomId: d.roomId,
      locationId: w.locationId,
      ...instructors,
    })
    await recordSessionChanged(tenantId, {
      actorStaffId,
      kind: 'workshop',
      sessionId: workshopId,
      subject: w.name,
      before: snapshotOf(existing),
      after: snapshotOf(row!),
    })
    return row!
  })
}

/**
 * Delete a workshop day. Refuses if any confirmed booking covers it (booking
 * → tier → tier_days), or if a member can still pay for a tier that does: the
 * delete takes the day off the tier, and they would book fewer days than they
 * were sold. The check sums bookings on tiers whose tier_days set includes this
 * day, under the workshop row's lock, so a sale is waited for or waits.
 */
export async function deleteDay(
  tenantId: string,
  workshopId: string,
  dayId: string,
): Promise<void> {
  await db.transaction(() => deleteDayHeld(tenantId, workshopId, dayId))
}

async function deleteDayHeld(tenantId: string, workshopId: string, dayId: string): Promise<void> {
  await ensureWorkshop(tenantId, workshopId, { lock: true })
  const [existing] = await db
    .select()
    .from(workshopDays)
    .where(
      and(
        eq(workshopDays.tenantId, tenantId),
        eq(workshopDays.id, dayId),
        eq(workshopDays.workshopId, workshopId),
      ),
    )
    .limit(1)
  if (!existing) throw new NotFoundError('workshop_day_not_found')

  // Find tiers that include this day.
  const tierIdsTouchingDay = await db
    .select({ tierId: workshopTierDays.workshopTierId })
    .from(workshopTierDays)
    .where(
      and(eq(workshopTierDays.tenantId, tenantId), eq(workshopTierDays.workshopDayId, dayId)),
    )

  if (tierIdsTouchingDay.length) {
    const tierIds = tierIdsTouchingDay.map(r => r.tierId)
    const rows = await db
      .select({ n: count() })
      .from(bookings)
      .where(
        and(
          eq(bookings.tenantId, tenantId),
          inArray(bookings.workshopTierId, tierIds),
          // any booking still confirmed blocks the delete
          sql`${bookings.state} = 'confirmed'`,
        ),
      )
    const n = Number(rows[0]?.n ?? 0)
    if (n > 0) {
      throw new ConflictError('workshop_day_has_bookings', { bookings: n })
    }
    for (const tierId of tierIds) await refuseOpenPurchases(tenantId, tierId, "a day it covers can't be removed")
  }

  await db
    .delete(workshopDays)
    .where(and(eq(workshopDays.tenantId, tenantId), eq(workshopDays.id, dayId)))
}
