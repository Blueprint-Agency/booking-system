import { and, eq, gt, gte, inArray, lt, ne } from 'drizzle-orm'
import { afterCommit, db, retryingTransaction } from '../../db'
import { bookings, classes, clientPackages, clients } from '../../db/schema'
import { recordSessionAssigned } from '../attention/session-assigned'
import { resetEarlyCheckIns } from '../bookings/check-in'
import { reseatIntoOnline, type Reseat } from '../bookings/reseat'
import { countSeats, SEAT_HOLDING_STATES } from '../bookings/seats'
import { assertClassTypeInStudio } from '../catalog/class-types'
import { assertRoomInLocation } from './room-conflicts'
import { assertAvailable, eventSubjects, plannedInstructorIds, stillOn } from './occupancy'
import { computeEventState } from '../policy/event-state'
import { now as clockNow } from '../../lib/clock'
import { BadRequestError, ConflictError, NotFoundError } from '../../shared/errors'
import {
  ensureInstructors,
  readRoster,
  replaceRoster,
  type OnPay,
  type RosterAssignment,
  type RosterPatch,
  type Tx,
} from './roster'
import { mergeRoster, type RosterEntry } from './roster-merge'

import { ACCEPTS_ALL, validateRule, writeClassRule, type PackageRule } from './package-rules'
import { applyRuleChange, previewRuleChange, sendRuleCancelledEmails } from './package-rule-change'
import { waitingLine } from '../waitlist/line'
import { promoteFromWaitlist,sendPromotionEmails } from '../waitlist/promote'
import { sendClassChangedEmails } from '../notifications/send-notices'
import { classSubject, readInstructors, recordSessionChanged } from '../attention/session-updates'
import { rerunReviewAfterClassesCreated } from '../classpass/review-items'

/** What an instructor would notice changing about a class row. */
const snapshotOf = (c: Pick<typeof classes.$inferSelect, 'startsAt' | 'endsAt' | 'locationId' | 'roomId'>) => ({
  startsAt: c.startsAt,
  endsAt: c.endsAt,
  locationId: c.locationId,
  roomId: c.roomId,
})

export type { RosterAssignment } from './roster'

export interface CreateClassInput {
  classTypeId: string
  mainInstructorId: string
  /** Preferred — per-instructor pay. `supportingInstructorIds` (bare ids) is the older shape. */
  supportingInstructors?: RosterAssignment[]
  supportingInstructorIds?: string[]
  locationId: string
  roomId: string
  startsAt: Date
  endsAt: Date
  capacityOnline: number
  capacityWaitlist: number
  capacityBuffer: number
  creditCost: number
  /**
   * Gross pay to the main instructor for this class, in SGD. null = Unpriced,
   * never S$0: an admin may leave it blank, and an instructor scheduling their
   * own class never sees pay at all. Either way an admin prices it later from
   * Finance's "Needs pay" filter. See
   * be/docs/adr/0008-instructor-pay-is-optional-when-scheduling.md.
   */
  instructorPaySgd?: number | null
  /** Which packages may pay for the class. Absent = accepts all. */
  packageRule?: PackageRule
  createdByStaffId: string
  /** Staff were told the class has already ended, and are recording it anyway. */
  allowPast?: boolean
}

export type ClassRow = typeof classes.$inferSelect

/** A class ends after it starts — on create, and on every edit of either end. */
function assertEndsAfterStart(startsAt: Date, endsAt: Date): void {
  if (endsAt <= startsAt) throw new BadRequestError('ends_at_must_be_after_starts_at')
}

type Places = Pick<CreateClassInput, 'capacityOnline' | 'capacityWaitlist' | 'capacityBuffer'>

export function assertHasCapacity(p: Places): void {
  if (p.capacityOnline + p.capacityWaitlist + p.capacityBuffer > 0) return
  throw new BadRequestError('capacity_required', {
    message: 'Give the class at least one online, buffer or waitlist place.',
  })
}

export async function createClass(tenantId: string, input: CreateClassInput): Promise<ClassRow> {
  assertEndsAfterStart(input.startsAt, input.endsAt)
  assertHasCapacity(input)
  // One already running can be put on the timetable — the form opens on the
  // current hour. One already over is a mistyped time unless staff say they mean
  // it (`allowPast`): no member can book it, and its instructor is owed for it.
  const now = clockNow()
  const over = input.endsAt <= now
  if (over && !input.allowPast) {
    throw new BadRequestError('starts_at_in_past', {
      message: 'That class would already have ended. Pick a date and start time still to come.',
    })
  }
  // The room gate doubles as the location gate: a room only passes if it is this
  // tenant's and sits in the location named, so neither can be borrowed.
  await assertRoomInLocation(tenantId, input.roomId, input.locationId)
  await assertClassTypeInStudio(tenantId, input.classTypeId)

  const created = await db.transaction(async tx => {
    await assertAvailable(
      tx,
      tenantId,
      eventSubjects(input.roomId, [
        input.mainInstructorId,
        ...(input.supportingInstructors?.map(s => s.instructorId) ??
          input.supportingInstructorIds ??
          []),
      ]),
      { startsAt: input.startsAt, endsAt: input.endsAt },
    )
    const rule = input.packageRule ? await validateRule(tx, tenantId, input.packageRule) : ACCEPTS_ALL
    // The class row's own main_instructor_id FK points at instructors.staff_user_id,
    // so the profile row has to exist before there is a class to hang a roster on.
    await ensureInstructors(tenantId, [input.mainInstructorId], tx)
    const rows = await tx
      .insert(classes)
      .values({
        tenantId,
        classTypeId: input.classTypeId,
        mainInstructorId: input.mainInstructorId,
        locationId: input.locationId,
        roomId: input.roomId,
        startsAt: input.startsAt,
        endsAt: input.endsAt,
        capacityOnline: input.capacityOnline,
        capacityWaitlist: input.capacityWaitlist,
        capacityBuffer: input.capacityBuffer,
        creditCost: input.creditCost,
        // Initial value on a brand-new row, not a movement — nothing to merge
        // against yet. Every later change goes through the roster module.
        instructorPaySgd:
          input.instructorPaySgd == null ? null : input.instructorPaySgd.toFixed(2),
        createdByStaffId: input.createdByStaffId,
        // Recorded after the fact: nobody is nagged about a check-in that could
        // not have been done on the day (bookings/check-in-nag.ts).
        ...(over ? { checkinNagSentAt: now } : {}),
      })
      .returning()
    let row = rows[0]
    // Unreachable DB invariant, not a client error — deliberately left untyped so
    // errorBoundary logs + reports it as a 500 rather than blaming the caller.
    if (!row) throw new Error('insert returned no rows')
    if (rule.mode !== 'all') {
      await writeClassRule(tx, tenantId, [row.id], rule)
      row = { ...row, packageRuleMode: rule.mode }
    }

    if (input.supportingInstructors !== undefined || input.supportingInstructorIds !== undefined) {
      await replaceRoster(
        tx,
        tenantId,
        { kind: 'class', id: row.id },
        {
          ...(input.supportingInstructors !== undefined
            ? { supporting: input.supportingInstructors }
            : {}),
          ...(input.supportingInstructorIds !== undefined
            ? { supportingInstructorIds: input.supportingInstructorIds }
            : {}),
        },
        over ? undefined : { actorStaffId: input.createdByStaffId },
      )
    }
    // The main instructor is on the row itself, not added through the roster.
    // Nobody is told they were assigned a class that is already over.
    if (!over) {
      await recordSessionAssigned(
        tenantId,
        input.createdByStaffId,
        { kind: 'class', id: row.id },
        { main: [input.mainInstructorId] },
        { tx },
      )
    }
    return row
  })
  // A ClassPass booking kept for review because no class was there may place now.
  rerunReviewAfterClassesCreated(tenantId, [created.id], input.createdByStaffId)
  return created
}

export interface UpdateClassInput {
  classTypeId?: string
  mainInstructorId?: string
  supportingInstructors?: RosterAssignment[]
  supportingInstructorIds?: string[]
  locationId?: string
  roomId?: string
  startsAt?: Date
  endsAt?: Date
  capacityOnline?: number
  capacityWaitlist?: number
  capacityBuffer?: number
  creditCost?: number
  /** undefined = leave unchanged; null = clear; number = set (SGD). */
  instructorPaySgd?: number | null
  /**
   * undefined = leave unchanged. A new rule cancels the bookings paid by a
   * package it no longer accepts (./package-rule-change) — preview the count
   * first with `previewClassRuleChange`.
   */
  packageRule?: PackageRule
}

/** How an edit is made, as against what it changes. */
export interface UpdateClassOptions {
  /**
   * Staff were shown whose package ends before the new time
   * (`packages_end_before_class`) and moved the class anyway.
   */
  allowEndedPackages?: boolean
  /** Told whose pay the edit changed (`replaceRoster`). */
  onPay?: OnPay
  /** Told whose seats the edit moved, none included: a retried edit says it again. */
  onReseat?: (moved: Reseat[]) => void
}

/**
 * How many bookings setting this rule on the class would cancel. Validates the
 * rule as saving it would, and writes nothing.
 */
export async function previewClassRuleChange(tenantId: string, id: string, rule: PackageRule): Promise<number> {
  const [existing] = await db
    .select({ id: classes.id })
    .from(classes)
    .where(and(eq(classes.tenantId, tenantId), eq(classes.id, id)))
    .limit(1)
  if (!existing) throw new NotFoundError('class_not_found')
  return previewRuleChange(tenantId, id, await validateRule(db, tenantId, rule))
}

const INSTRUCTOR_FIELDS: readonly string[] = [
  'mainInstructorId',
  'supportingInstructors',
  'supportingInstructorIds',
  'instructorPaySgd',
] satisfies (keyof UpdateClassInput)[]

/** Whether an edit names instructors, and nothing but instructors and their pay. */
function namesOnlyInstructors(patch: UpdateClassInput): boolean {
  const named = Object.entries(patch).flatMap(([field, value]) => (value === undefined ? [] : [field]))
  return named.length > 0 && named.every(field => INSTRUCTOR_FIELDS.includes(field))
}

/**
 * Whether an edit changes the pay of someone who keeps the place they have. After
 * the start pay is set in Finance; the class's edit may only price a person it
 * puts in a place.
 */
function repricesWhoStays(before: RosterEntry[], patch: RosterPatch): boolean {
  const merged = mergeRoster(before, patch)
  // A roster the merge refuses is refused by `replaceRoster`, with its reason.
  if (!merged.ok) return false
  return merged.roster.some(now =>
    before.some(was => was.role === now.role && was.instructorId === now.instructorId && was.paySgd !== now.paySgd),
  )
}

/**
 * The members whose credits this move would strand: they paid for a seat with a
 * package that covers the class where it is and ends before the new start, so a
 * credit given back afterwards is one they can't use. A plan spends none, and a
 * package already past its end by an earlier move is not asked about again.
 *
 * Asked, not refused as a private session's move is (pt-sessions/schedule.ts): a
 * class has many members, and one short package must not pin it to its time.
 */
async function refuseUnaskedStranding(
  tx: Tx,
  tenantId: string,
  classId: string,
  from: Date,
  to: Date,
): Promise<void> {
  const stranded = await tx
    .select({ clientId: clients.id, clientName: clients.name, endsAt: clientPackages.expiresAt })
    .from(bookings)
    .innerJoin(
      clientPackages,
      and(eq(clientPackages.tenantId, bookings.tenantId), eq(clientPackages.id, bookings.clientPackageId)),
    )
    .innerJoin(clients, and(eq(clients.tenantId, bookings.tenantId), eq(clients.id, bookings.clientId)))
    .where(
      and(
        eq(bookings.tenantId, tenantId),
        eq(bookings.classId, classId),
        eq(bookings.state, 'confirmed'),
        gt(bookings.creditsOrSessionsUsed, 0),
        gte(clientPackages.expiresAt, from),
        lt(clientPackages.expiresAt, to),
      ),
    )
    .orderBy(clients.name, clients.id)
  if (stranded.length === 0) return
  const names = stranded.slice(0, 3).map(s => s.clientName || 'A member')
  const who = stranded.length > 3 ? `${names.join(', ')} and ${stranded.length - 3} more` : names.join(', ')
  throw new ConflictError('packages_end_before_class', {
    message:
      `The package that paid for this class ends before the new time for: ${who}. ` +
      'They keep their seat, but a credit returned after that package ends can’t be used.',
    members: stranded.map(s => ({
      client_id: s.clientId,
      client_name: s.clientName,
      package_ends_at: s.endsAt!.toISOString(),
    })),
  })
}

export async function updateClass(
  tenantId: string,
  id: string,
  patch: UpdateClassInput,
  /** Who made the edit — named on the refunds a rule change makes. */
  actorStaffId?: string,
  { allowEndedPackages = false, onPay, onReseat }: UpdateClassOptions = {},
): Promise<ClassRow> {
  // A rule change cancels bookings and promotes from their lines, and more
  // online seats promote too, so it can deadlock with a member's cancel as a
  // promotion can (`cancelBooking`).
  const { row, promotions, cancellations, movedFrom } = await retryingTransaction('Package rule change', async tx => {
    // The lock booking takes (bookings/book.ts `lockClass`), before anything is
    // read: a booking made meanwhile is counted below, and one made after
    // waits and is judged by the edit.
    const [existing] = await tx
      .select()
      .from(classes)
      .where(and(eq(classes.tenantId, tenantId), eq(classes.id, id)))
      .for('update')
      .limit(1)
    if (!existing) throw new NotFoundError('class_not_found')

    // A foreign key ignores row-level security, so another studio's class type
    // would pass it: the id has to be this studio's before anything is written.
    if (patch.classTypeId !== undefined) await assertClassTypeInStudio(tenantId, patch.classTypeId)

    // Once a class has started it is a record of what happened, not a plan — moving,
    // repricing or resizing it rewrites history under the people who already sat in it.
    // The one part still put right is who taught it (`namesOnlyInstructors`), so the
    // person who really did is paid. Admin only: this is reached by their route alone.
    // Same predicate every read path uses (policy/event-state.ts).
    const now = clockNow()
    const state = computeEventState({
      startsAt: existing.startsAt,
      endsAt: existing.endsAt,
      lifecycle: existing.lifecycle,
      now,
    })
    const started = state === 'ongoing' || state === 'completed'
    if (state !== 'scheduled' && !(started && namesOnlyInstructors(patch))) throw new ConflictError(`class_${state}`)

    const newStartsAt = patch.startsAt ?? existing.startsAt
    const newEndsAt = patch.endsAt ?? existing.endsAt
    assertEndsAfterStart(newStartsAt, newEndsAt)
    // Nor may an edit make an upcoming class one that has already started: that is
    // the guard above's state reached by a typo, and from it there is no way back —
    // its time can't be edited, nor the class cancelled to refund its bookings, and
    // its Instructor Pay is owed.
    if (!started) {
      if (newStartsAt <= now) throw new BadRequestError('starts_at_in_past')
      assertHasCapacity({
        capacityOnline: patch.capacityOnline ?? existing.capacityOnline,
        capacityWaitlist: patch.capacityWaitlist ?? existing.capacityWaitlist,
        capacityBuffer: patch.capacityBuffer ?? existing.capacityBuffer,
      })
    }

    // Online capacity can't drop below the members already holding an online seat.
    // Buffer and overbook seats are staff's and don't count against it.
    if (patch.capacityOnline !== undefined) {
      const { onlineUsed } = await countSeats(tx, tenantId, id)
      if (patch.capacityOnline < onlineUsed) {
        throw new ConflictError('capacity_below_bookings', { confirmed: onlineUsed })
      }
    }

    const newRoomId = patch.roomId ?? existing.roomId
    const newLocationId = patch.locationId ?? existing.locationId
    const movesRoom =
      patch.roomId !== undefined ||
      patch.locationId !== undefined ||
      patch.startsAt !== undefined ||
      patch.endsAt !== undefined
    if (movesRoom && newRoomId) await assertRoomInLocation(tenantId, newRoomId, newLocationId)

    // Who is on the class, and what they're paid, belongs to the roster module —
    // including main_instructor_id and instructor_pay_sgd, which live on this row.
    const touchesMain = patch.mainInstructorId !== undefined || patch.instructorPaySgd !== undefined
    const touchesRoster =
      touchesMain ||
      patch.supportingInstructors !== undefined ||
      patch.supportingInstructorIds !== undefined

    const rosterPatch: RosterPatch = {
      ...(touchesMain
        ? {
            main: {
              ...(patch.mainInstructorId !== undefined
                ? { instructorId: patch.mainInstructorId }
                : {}),
              ...(patch.instructorPaySgd !== undefined ? { paySgd: patch.instructorPaySgd } : {}),
            },
          }
        : {}),
      ...(patch.supportingInstructors !== undefined
        ? { supporting: patch.supportingInstructors }
        : {}),
      ...(patch.supportingInstructorIds !== undefined
        ? { supportingInstructorIds: patch.supportingInstructorIds }
        : {}),
    }
    if (started && repricesWhoStays(await readRoster(tenantId, { kind: 'class', id }, tx), rosterPatch)) {
      throw new ConflictError(`class_${state}`)
    }

    // A new roster, or the same roster at a new time, can put someone in two
    // places at once. Ask about whoever the class will END UP with. Not once it has
    // started: who taught it is a fact, whatever the rota or their leave says, and
    // two instructors who swapped classes could never be put right one at a time.
    const movesRoster = touchesRoster || patch.startsAt !== undefined || patch.endsAt !== undefined
    if (!started) {
      await assertAvailable(
        tx,
        tenantId,
        eventSubjects(
          movesRoom ? newRoomId : null,
          movesRoster ? await plannedInstructorIds(tenantId, { kind: 'class', id }, rosterPatch) : [],
        ),
        { startsAt: newStartsAt, endsAt: newEndsAt },
        { kind: 'class', id },
        await stillOn(
          tenantId,
          { kind: 'class', id },
          newStartsAt.getTime() !== existing.startsAt.getTime() || newEndsAt.getTime() !== existing.endsAt.getTime(),
        ),
      )
    }
    const rule = patch.packageRule ? await validateRule(tx, tenantId, patch.packageRule) : undefined

    const set: Partial<typeof classes.$inferInsert> = {}
    if (patch.classTypeId !== undefined) set.classTypeId = patch.classTypeId
    if (patch.locationId !== undefined) set.locationId = patch.locationId
    if (patch.roomId !== undefined) set.roomId = patch.roomId
    if (patch.startsAt !== undefined) set.startsAt = patch.startsAt
    if (patch.endsAt !== undefined) set.endsAt = patch.endsAt
    if (patch.capacityOnline !== undefined) set.capacityOnline = patch.capacityOnline
    if (patch.capacityWaitlist !== undefined) set.capacityWaitlist = patch.capacityWaitlist
    if (patch.capacityBuffer !== undefined) set.capacityBuffer = patch.capacityBuffer
    if (patch.creditCost !== undefined) set.creditCost = patch.creditCost

    // Who was booked before the edit, for the emails a move owes them: a rule
    // change below can promote someone who never knew the old time.
    const movesStart = newStartsAt.getTime() !== existing.startsAt.getTime()
    const movesClass = movesStart || newLocationId !== existing.locationId
    if (newStartsAt > existing.startsAt && !allowEndedPackages) {
      await refuseUnaskedStranding(tx, tenantId, id, existing.startsAt, newStartsAt)
    }
    const bookedBefore = movesClass
      ? await tx
          .select({ id: bookings.id })
          .from(bookings)
          .where(and(eq(bookings.tenantId, tenantId), eq(bookings.classId, id), inArray(bookings.state, SEAT_HOLDING_STATES)))
      : []
    const waitingBefore = movesClass ? await waitingLine(tx, tenantId, id, now) : []

    // Who taught it before the edit, for the Updates it may owe them.
    const instructorsBefore = await readInstructors(tenantId, 'class', id)

    let row = existing
    if (Object.keys(set).length) {
      const rows = await tx
        .update(classes)
        .set(set)
        .where(and(eq(classes.tenantId, tenantId), eq(classes.id, id)))
        .returning()
      row = rows[0]!
    }

    // Whoever held a booking for the old time may cancel free until the class
    // starts (policy/evaluate-cancellation.ts). Before the rule change below: one
    // it promotes is booked for the new time. This is the one place a class's
    // start time changes. A ClassPass booking is ClassPass's to cancel.
    if (movesStart) {
      await resetEarlyCheckIns(tx, tenantId, { kind: 'class', id, from: existing.startsAt, to: newStartsAt }, actorStaffId)
      await tx
        .update(bookings)
        .set({ classMovedAt: now })
        .where(
          and(
            eq(bookings.tenantId, tenantId),
            eq(bookings.classId, id),
            eq(bookings.state, 'confirmed'),
            ne(bookings.source, 'classpass'),
          ),
        )
    }

    if (touchesRoster) {
      await replaceRoster(tx, tenantId, { kind: 'class', id }, rosterPatch, actorStaffId ? { actorStaffId } : undefined, onPay)
      // main_instructor_id / instructor_pay_sgd may have moved under us.
      const [fresh] = await tx
        .select()
        .from(classes)
        .where(and(eq(classes.tenantId, tenantId), eq(classes.id, id)))
        .limit(1)
      if (fresh) row = fresh
    }

    // With more online seats, or a smaller buffer, whoever is already coming with
    // no seat to hold them takes the free online ones. Before the rule change and
    // the promotion below: both fill what is left.
    const reseats =
      row.capacityOnline > existing.capacityOnline || row.capacityBuffer < existing.capacityBuffer
        ? await reseatIntoOnline(tx, tenantId, id, row)
        : []
    onReseat?.(reseats)

    // Last: a booking made meanwhile is waiting on the class row locked above,
    // and is then judged by the new rule.
    let ruleChange: Awaited<ReturnType<typeof applyRuleChange>> | null = null
    if (rule) {
      ruleChange = await applyRuleChange(tx, tenantId, id, rule, actorStaffId ?? null)
      row = { ...row, packageRuleMode: rule.mode }
    }

    // More online seats go to the line first, by the rules a freed seat follows
    // (spec-waitlist.md §7). After everything else the edit changes: whoever is
    // booked is booked for the class as it now stands. Never past attendance
    // capacity: members in buffer and overbook seats are in the room too.
    const promotions = [
      ...(ruleChange?.promotions ?? []),
      ...(row.capacityOnline > existing.capacityOnline
        ? await promoteFromWaitlist(tx, tenantId, id, now, { withinAttendance: true })
        : []),
    ]

    // The instructors are told when someone else moved the class or changed who teaches it.
    const instructorsAfter = await readInstructors(tenantId, 'class', id)
    await recordSessionChanged(tenantId, {
      actorStaffId,
      kind: 'class',
      sessionId: id,
      subject: await classSubject(tenantId, row.classTypeId),
      before: { ...snapshotOf(existing), ...instructorsBefore },
      after: { ...snapshotOf(row), ...instructorsAfter },
    })
    return {
      row,
      promotions,
      cancellations: ruleChange?.cancellations ?? [],
      movedFrom: movesClass
        ? {
            startsAt: existing.startsAt,
            locationId: existing.locationId,
            bookingIds: bookedBefore.map(b => b.id),
            waitlistEntryIds: waitingBefore.map(e => e.id),
          }
        : null,
    }
  })

  // Its booked members, and those in its waitlist, are told when it moved to another time or place.
  if (movedFrom) afterCommit(() => sendClassChangedEmails(tenantId, id, movedFrom))

  // Once the request's transaction has committed (`afterCommit`), never inside
  // it: this transaction is only a savepoint of the request's.
  if (promotions.length) afterCommit(() => sendPromotionEmails(tenantId, promotions))
  if (cancellations.length) afterCommit(() => sendRuleCancelledEmails(tenantId, cancellations))
  return row
}

export async function listSupportingInstructors(
  tenantId: string,
  classId: string,
): Promise<{ instructorId: string; paySgd: number | null }[]> {
  const roster = await readRoster(tenantId, { kind: 'class', id: classId })
  return roster
    .filter(r => r.role === 'supporting')
    .map(r => ({ instructorId: r.instructorId, paySgd: r.paySgd }))
}
