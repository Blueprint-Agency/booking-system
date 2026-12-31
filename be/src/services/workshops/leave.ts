/**
 * Leave and a workshop: nobody is put on a workshop day they are away for.
 *
 * A workshop's instructors teach all its days, and a save can change both at
 * once, so the question is asked of what the save leaves behind, once, after it
 * is written: every way an admin writes a workshop's days or roster calls
 * `claimWorkshop` first and `refuseLeave` last, inside one transaction.
 *
 * Only leave. An instructor on a workshop and a class at the same time is not
 * refused here, as it never was.
 */
import { and, eq } from 'drizzle-orm'
import { workshopDays, workshops } from '../../db/schema/schedule'
import { now as clockNow } from '../../lib/clock'
import { assertNotOnLeave, eventSubjects, lockOccupancy } from '../schedule/occupancy'
import { readRoster, type Tx } from '../schedule/roster'

/** Who teaches a workshop and when, at one point of a save. */
interface Staffing {
  instructorIds: string[]
  days: { id: string; roomId: string | null; startsAt: Date; endsAt: Date }[]
}

async function staffingOf(tx: Tx, tenantId: string, workshopId: string): Promise<Staffing> {
  const roster = await readRoster(tenantId, { kind: 'workshop', id: workshopId }, tx)
  const days = await tx
    .select({
      id: workshopDays.id,
      roomId: workshopDays.roomId,
      startsAt: workshopDays.startsAt,
      endsAt: workshopDays.endsAt,
    })
    .from(workshopDays)
    .where(and(eq(workshopDays.tenantId, tenantId), eq(workshopDays.workshopId, workshopId)))
  return { instructorIds: roster.map(r => r.instructorId), days }
}

/** Every instructor id a workshop's input names, main and supporting, in either shape. */
export const namedInstructors = (input: {
  mainInstructorId?: string
  supportingInstructors?: readonly { instructorId: string }[]
  supportingInstructorIds?: readonly string[]
}): string[] => [
  ...(input.mainInstructorId ? [input.mainInstructorId] : []),
  ...(input.supportingInstructors ?? []).map(s => s.instructorId),
  ...(input.supportingInstructorIds ?? []),
]

/**
 * Hold everything a save of this workshop can touch: the rooms and instructors
 * it has now, and those the save names. All at once and before anything is
 * written: claimed one by one, two saves naming the same ones in opposite order
 * would each hold what the other waits for. A leave request holds its applicant
 * the same way, so it and this save are decided one after the other.
 *
 * Returns the staffing before the save, for `refuseLeave`. The caller holds the
 * workshop's row.
 */
export async function claimWorkshop(
  tx: Tx,
  tenantId: string,
  workshopId: string,
  names: { roomIds?: readonly string[]; instructorIds?: readonly string[] } = {},
): Promise<Staffing> {
  const before = await staffingOf(tx, tenantId, workshopId)
  await lockOccupancy(tx, tenantId, [
    ...[...before.days.map(d => d.roomId), ...(names.roomIds ?? [])].flatMap(id => eventSubjects(id, [])),
    ...eventSubjects(null, [...before.instructorIds, ...(names.instructorIds ?? [])]),
  ])
  return before
}

/**
 * Refuse the save if it puts someone on a day they are away for.
 *
 * Someone who was already on that day at that time is not asked about: medical
 * leave leaves the sessions an instructor holds as they are, so an admin must
 * be able to edit the workshop, and take them off it, meanwhile. Nor is a day
 * that has started, where who taught it is a fact.
 */
export async function refuseLeave(tx: Tx, tenantId: string, workshopId: string, before: Staffing): Promise<void> {
  const [workshop] = await tx
    .select({ lifecycle: workshops.lifecycle })
    .from(workshops)
    .where(and(eq(workshops.tenantId, tenantId), eq(workshops.id, workshopId)))
  if (workshop?.lifecycle !== 'active') return

  const after = await staffingOf(tx, tenantId, workshopId)
  const now = clockNow()
  const wasOn = new Set(before.instructorIds)
  const dayBefore = new Map(before.days.map(d => [d.id, d]))
  const toCome = after.days.filter(d => d.startsAt > now)
  const newOrMoved = toCome.filter(d => {
    const was = dayBefore.get(d.id)
    return was?.startsAt.getTime() !== d.startsAt.getTime() || was.endsAt.getTime() !== d.endsAt.getTime()
  })
  for (const id of after.instructorIds) {
    await assertNotOnLeave(tx, tenantId, id, wasOn.has(id) ? newOrMoved : toCome)
  }
}
