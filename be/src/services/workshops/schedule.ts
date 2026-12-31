import { db } from '../../db'
import { BadRequestError } from '../../shared/errors'
import { recordSessionAssigned } from '../attention/session-assigned'
import { eventSubjects, lockOccupancy } from '../schedule/occupancy'
import { readRoster } from '../schedule/roster'
import { keepPromotionsChargeable, replacePromotionsForParent, type PromotionWriteInput } from '../packages/promotions'
import {
  createWorkshop,
  getWorkshop,
  updateWorkshop,
  type CreateWorkshopInput,
  type UpdateWorkshopInput,
  type WorkshopRow,
} from './publish'
import { createDay, deleteDay, listDays, refuseDayOnceEnded, updateDay, type CreateDayInput, type WorkshopDayRow } from './days'
import { claimWorkshop, namedInstructors, refuseLeave } from './leave'
import { tellingAttendees } from './tell-attendees'
import { createTier, deleteTier, listTiers, updateTier, type CreateTierInput, type TierWithDays } from './tiers'

export interface ScheduleDayInput extends Omit<CreateDayInput, 'ord' | 'basePriceSgd'> {
  id?: string
  ref: string
}

export interface ScheduleTierInput extends Omit<CreateTierInput, 'ord' | 'dayIds'> {
  id?: string
  dayRefs: string[]
}

export async function createWorkshopWithSchedule(
  tenantId: string,
  input: CreateWorkshopInput & {
    days: ScheduleDayInput[]
    tiers: ScheduleTierInput[]
    promotions: PromotionWriteInput[]
  },
): Promise<WorkshopRow> {
  const { days, tiers, promotions, ...basics } = input
  return db.transaction(async tx => {
    // Held before anything is written, as `claimWorkshop` holds them for an existing one.
    await lockOccupancy(tx, tenantId, [
      ...days.flatMap(d => eventSubjects(d.roomId, [])),
      ...eventSubjects(null, namedInstructors(basics)),
    ])
    const row = await createWorkshop(tenantId, basics)
    // Its days are new to everyone on it, so this is also where their leave is asked about.
    if (days.length || tiers.length) await saveWorkshopSchedule(tenantId, row.id, { days, tiers })
    // Told last, so the update can name the workshop's first day.
    await recordSessionAssigned(
      tenantId,
      basics.createdByStaffId,
      { kind: 'workshop', id: row.id },
      {
        main: [basics.mainInstructorId],
        supporting: (basics.supportingInstructors ?? []).map(s => s.instructorId),
      },
    )
    if (promotions.length) {
      await replacePromotionsForParent(tenantId, 'workshop', row.id, promotions, basics.createdByStaffId)
    }
    return row
  })
}

export interface WorkshopScheduleInput {
  days: ScheduleDayInput[]
  tiers: ScheduleTierInput[]
}

/**
 * The editor's one save of an existing workshop: its basics and roster,
 * days, tiers and, when sent, promotions, together or not at all. The
 * counterpart of `createWorkshopWithSchedule`, and like it one savepoint of its
 * own, which takes back the parts already written, the Updates among them.
 *
 * Without `schedule` and `promotions` it is `updateWorkshop` under the workshop
 * row's lock; the route keeps a basics-only save off this path.
 */
export async function updateWorkshopWithSchedule(
  tenantId: string,
  workshopId: string,
  input: {
    basics: UpdateWorkshopInput
    schedule?: WorkshopScheduleInput
    /** Undefined leaves the promotions as they are; an empty list archives them all. */
    promotions?: PromotionWriteInput[]
    actorStaffId: string
  },
): Promise<WorkshopRow> {
  const { basics, schedule, promotions, actorStaffId } = input
  return tellingAttendees(tenantId, workshopId, () => keepPromotionsChargeable(tenantId, 'workshop', workshopId, async tx => {
    const existing = await getWorkshop(tenantId, workshopId, { lock: true })
    if (existing.lifecycle === 'cancelled') throw new BadRequestError('workshop_cancelled')
    const staffedBefore = await claimWorkshop(tx, tenantId, workshopId, {
      roomIds: schedule?.days.map(d => d.roomId),
      instructorIds: namedInstructors(basics),
    })
    const ref = { kind: 'workshop', id: workshopId } as const
    const rosterBefore = await readRoster(tenantId, ref, tx)
    // The basics come first, so a day's room is checked against the location this save sets.
    // Their added instructors are told below, once the days are final.
    const row = await updateWorkshop(tenantId, workshopId, { ...basics, actorStaffId }, { announceAdded: false })
    const rosterAfter = await readRoster(tenantId, ref, tx)
    if (schedule) {
      // A day's move is news to the instructors who were on the workshop and still are.
      const beforeIds = new Set(rosterBefore.map(r => r.instructorId))
      await writeSchedule(tenantId, workshopId, schedule, actorStaffId, {
        mainId: rosterAfter.find(r => r.role === 'main')?.instructorId ?? null,
        instructorIds: rosterAfter.map(r => r.instructorId).filter(id => beforeIds.has(id)),
      })
    }
    await refuseLeave(tx, tenantId, workshopId, staffedBefore)
    // Told last, so the update can name the workshop's first day, as when it is created.
    const had = new Set(rosterBefore.map(r => `${r.role}:${r.instructorId}`))
    const added = rosterAfter.filter(r => !had.has(`${r.role}:${r.instructorId}`))
    await recordSessionAssigned(
      tenantId,
      actorStaffId,
      ref,
      {
        main: added.filter(r => r.role === 'main').map(r => r.instructorId),
        supporting: added.filter(r => r.role === 'supporting').map(r => r.instructorId),
      },
      { tx },
    )
    if (promotions) await replacePromotionsForParent(tenantId, 'workshop', workshopId, promotions, actorStaffId)
    return row
  }))
}

export async function saveWorkshopSchedule(
  tenantId: string,
  workshopId: string,
  input: WorkshopScheduleInput,
  /** Who made the edit: the instructors are told of a moved day by anyone else. */
  actorStaffId?: string,
): Promise<{ days: WorkshopDayRow[]; tiers: TierWithDays[] }> {
  return tellingAttendees(tenantId, workshopId, () => keepPromotionsChargeable(tenantId, 'workshop', workshopId, async tx => {
    await getWorkshop(tenantId, workshopId, { lock: true })
    const staffedBefore = await claimWorkshop(tx, tenantId, workshopId, { roomIds: input.days.map(d => d.roomId) })
    const saved = await writeSchedule(tenantId, workshopId, input, actorStaffId)
    await refuseLeave(tx, tenantId, workshopId, staffedBefore)
    return saved
  }))
}

/** The day-and-tier rules, once, for the schedule-only save and the one save. Runs under the workshop row's lock. */
async function writeSchedule(
  tenantId: string,
  workshopId: string,
  input: WorkshopScheduleInput,
  actorStaffId?: string,
  /** Who is told a day moved, when the roster changed in the same save (see `updateDay`). */
  told?: { mainId: string | null; instructorIds: string[] },
): Promise<{ days: WorkshopDayRow[]; tiers: TierWithDays[] }> {
  const storedTiers = await listTiers(tenantId, workshopId)

  // Asked before any day is deleted, or the days held could be swapped for one to come.
  if (input.days.some(d => !d.id)) await refuseDayOnceEnded(tenantId, workshopId)

  const keptDays = new Set(input.days.map(d => d.id))
  for (const day of await listDays(tenantId, workshopId)) {
    if (!keptDays.has(day.id)) await deleteDay(tenantId, workshopId, day.id)
  }

  const dayIdByRef = new Map<string, string>()
  for (const [i, { id, ref, ...day }] of input.days.entries()) {
    const saved = id
      ? await updateDay(tenantId, workshopId, id, { ...day, ord: i + 1 }, actorStaffId, told)
      : await createDay(tenantId, workshopId, { ...day, ord: i + 1, basePriceSgd: '0.00' })
    dayIdByRef.set(ref, saved.id)
  }

  for (const [i, { id, dayRefs, ...tier }] of input.tiers.entries()) {
    const unknown = dayRefs.filter(ref => !dayIdByRef.has(ref))
    if (unknown.length) throw new BadRequestError('invalid_workshop_day_ids', { invalid: unknown })
    const fields = { ...tier, ord: i + 1, dayIds: dayRefs.map(ref => dayIdByRef.get(ref)!) }
    if (id) await updateTier(tenantId, workshopId, id, fields)
    else await createTier(tenantId, workshopId, fields)
  }

  const keptTiers = new Set(input.tiers.map(t => t.id))
  for (const tier of storedTiers) {
    if (!keptTiers.has(tier.id)) await deleteTier(tenantId, workshopId, tier.id)
  }

  return { days: await listDays(tenantId, workshopId), tiers: await listTiers(tenantId, workshopId) }
}
