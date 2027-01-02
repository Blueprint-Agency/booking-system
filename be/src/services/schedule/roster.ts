/**
 * The roster — the ONLY code that writes who is assigned to a scheduled event
 * and what each of them is paid for it.
 *
 * Why it exists: pay for a supporting instructor is entered on the Payroll
 * screen, but the roster was rewritten wholesale from the Schedule screen —
 * `delete … where class_id = ?` followed by an insert of every row with
 * `pay_sgd = NULL`. Pricing an instructor on one screen was silently undone by
 * an unrelated edit on another, and the next payroll run under-reported them.
 * Every roster write now goes through `replaceRoster`, which merges (see
 * `./roster-merge.ts`), so pay can't be lost as a side effect again.
 *
 * Contract:
 *   - `replaceRoster` takes the caller's transaction handle — it NEVER opens its
 *     own, so the roster commits or rolls back with the event change that caused it.
 *   - Storage shape is implementation: pay is `numeric(10,2)` in the DB and a
 *     plain SGD number here; for classes/PT/corporate the main instructor is a
 *     column on the event while workshops model it as a `role='main'` row.
 *     Corporate sessions carry no pay columns at all, so everyone on one reads
 *     back unpriced. Callers see one shape — a list of `RosterEntry`.
 *   - Deduplication and the main-cannot-also-be-supporting rule are enforced in
 *     the merge, not by callers.
 *
 * All four event kinds are here, and nothing outside this module writes an
 * assignment row or a pay column — `payroll/list.ts` prices through
 * `setInstructorPay`. Payroll still READS those tables directly; it needs the
 * joins, the completed-window filter and the name lookups, which are its own
 * business.
 */
import { and, eq, inArray, isNull, ne, not, or } from 'drizzle-orm'
import { anyOf } from '../../db/any-of'
import { db } from '../../db'
import {
  classes,
  classSupportingInstructors,
  corporateSessions,
  corporateSessionSupportingInstructors,
  ptSessions,
  ptSessionSupportingInstructors,
  workshops,
  workshopInstructors,
} from '../../db/schema/schedule'
import { instructors } from '../../db/schema/catalog'
import { staffUsers } from '../../db/schema/identity'
import type { ErrorCode } from '../../shared/error-codes'
import { BadRequestError, NotFoundError } from '../../shared/errors'
import { recordSessionAssigned } from '../attention/session-assigned'
import { managesPt } from '../auth/instructor-permissions'
import { mergeRoster, payMoves, type PayMove, type RosterEntry, type RosterPatch } from './roster-merge'

export type { PayMove, RosterAssignment, RosterPatch } from './roster-merge'

export type OnPay = (moves: PayMove[]) => void

/** The handle `db.transaction(async tx => …)` hands its callback. */
export type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]

export type RosterEventKind = 'class' | 'workshop' | 'pt_session' | 'corporate_session'

/** Which event a roster belongs to. */
export interface RosterRef {
  kind: RosterEventKind
  id: string
}

/** Error identity for "that event doesn't exist", one per kind. */
const notFoundCode: Record<RosterEventKind, ErrorCode> = {
  class: 'class_not_found',
  workshop: 'workshop_not_found',
  pt_session: 'pt_session_not_found',
  corporate_session: 'corporate_session_not_found',
}

/** A transaction handle is the same object at runtime; drizzle just types the
 *  two differently. */
export const exec = (tx?: Tx): typeof db => (tx ? (tx as unknown as typeof db) : db)

/** SGD number → the `numeric(10,2)` text postgres wants. */
const money = (paySgd: number | null): string | null => (paySgd == null ? null : paySgd.toFixed(2))

/** …and back. */
const sgd = (paySgd: string | null): number | null => (paySgd == null ? null : Number(paySgd))

/**
 * Assert every id belongs to an instructor who can be assigned — this studio's,
 * and not archived — and heal a missing `instructors` profile row (orphans exist
 * from before the invite flow created them — see
 * 0008_backfill_instructor_profiles.sql).
 *
 * `archivedToo` is for what is not a new assignment: someone already on the
 * event, or a one-off pay line for someone who has left.
 *
 * `forPt` is a new assignment to a private session, which only an active
 * Instructor who may Manage PT sessions is given (be/docs/adr/0019).
 *
 * The rows are read `FOR KEY SHARE`, so an archive of one of them and this
 * assignment take turns: whichever is second sees the other
 * (auth/staff-archive.ts). No stronger: a leave submission holds the same row.
 *
 * Exported because an event row's own main-instructor FK points at
 * `instructors.staff_user_id`, so a create has to satisfy it before there is an
 * event to hang a roster on.
 */
export async function ensureInstructors(
  tenantId: string,
  instructorIds: string[],
  tx?: Tx,
  { archivedToo = false, forPt = false }: { archivedToo?: boolean; forPt?: boolean } = {},
): Promise<void> {
  if (instructorIds.length === 0) return
  const unique = Array.from(new Set(instructorIds.map(id => id.toLowerCase())))
  // Tenant-scoped, and this is the gate that matters most in this module: an
  // instructor id belonging to another studio has to read as
  // `invalid_instructor_id`, or one tenant could staff its classes with
  // another's people.
  const valid = await exec(tx)
    .select({ id: staffUsers.id })
    .from(staffUsers)
    .where(
      and(
        eq(staffUsers.tenantId, tenantId),
        inArray(staffUsers.id, unique),
        eq(staffUsers.role, 'instructor'),
        isNull(staffUsers.deletedAt),
        ...(archivedToo ? [] : [ne(staffUsers.status, 'archived')]),
      ),
    )
    .orderBy(staffUsers.id)
    .for('key share')
  if (valid.length !== unique.length) throw new BadRequestError('invalid_instructor_id')
  await exec(tx)
    .insert(instructors)
    .values(unique.map(staffUserId => ({ tenantId, staffUserId })))
    .onConflictDoNothing({ target: instructors.staffUserId })
  if (!forPt) return
  const [refused] = await exec(tx)
    .select({ name: staffUsers.name, status: staffUsers.status })
    .from(staffUsers)
    .innerJoin(instructors, eq(instructors.staffUserId, staffUsers.id))
    .where(
      and(
        eq(staffUsers.tenantId, tenantId),
        inArray(staffUsers.id, unique),
        or(ne(staffUsers.status, 'active'), not(managesPt())),
      ),
    )
    .limit(1)
  if (refused) {
    const name = refused.name || 'That instructor'
    throw new BadRequestError('instructor_not_for_pt', {
      message:
        refused.status === 'active'
          ? `${name} can't be chosen for PT sessions. Pick someone else, or turn on Manage PT sessions for them on the Staff page.`
          : `${name} hasn't joined yet, so they can't be chosen for PT sessions. Pick someone else.`,
    })
  }
}

/**
 * Who supports each class, by class id, in instructor id order. For a screen
 * that already holds the classes and shows no pay: `readRosters` would read
 * every one of them again to answer with both. A class with nobody supporting
 * is absent.
 */
export async function supportingInstructorsByClass(
  tenantId: string,
  classIds: string[],
): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>()
  if (classIds.length === 0) return out
  const rows = await db
    .select({
      classId: classSupportingInstructors.classId,
      instructorId: classSupportingInstructors.instructorId,
    })
    .from(classSupportingInstructors)
    .where(
      and(
        eq(classSupportingInstructors.tenantId, tenantId),
        anyOf(classSupportingInstructors.classId, classIds),
      ),
    )
    .orderBy(classSupportingInstructors.instructorId)
  for (const r of rows) out.set(r.classId, [...(out.get(r.classId) ?? []), r.instructorId])
  return out
}

/**
 * Rosters for many events at once, keyed by event id. Events that don't exist
 * are absent from the map (rather than mapping to an empty roster, which is a
 * real state for the kinds where every assignment is a row).
 */
export async function readRosters(
  tenantId: string,
  kind: RosterEventKind,
  eventIds: string[],
  tx?: Tx,
): Promise<Map<string, RosterEntry[]>> {
  const out = new Map<string, RosterEntry[]>()
  if (eventIds.length === 0) return out

  // Every query below is filtered on the event's own tenant, so an id from
  // another studio is simply absent from the map — the same answer as an id that
  // does not exist, which is what every caller already handles.
  if (kind === 'workshop') {
    // Every assignment is a row here, main included — so existence comes from
    // the workshop itself, not from having any roster rows.
    const events = await exec(tx)
      .select({ id: workshops.id })
      .from(workshops)
      .where(and(eq(workshops.tenantId, tenantId), inArray(workshops.id, eventIds)))
    for (const e of events) out.set(e.id, [])

    const assigned = await exec(tx)
      .select({
        workshopId: workshopInstructors.workshopId,
        instructorId: workshopInstructors.instructorId,
        role: workshopInstructors.role,
        paySgd: workshopInstructors.paySgd,
      })
      .from(workshopInstructors)
      .where(
        and(
          eq(workshopInstructors.tenantId, tenantId),
          inArray(workshopInstructors.workshopId, eventIds),
        ),
      )
    for (const a of assigned) {
      out.get(a.workshopId)?.push({
        instructorId: a.instructorId,
        role: a.role,
        paySgd: sgd(a.paySgd),
      })
    }
  } else {
    // The other three keep the main instructor on the event row and everyone
    // else in a side table — only the column names differ. Corporate sessions
    // have no pay columns anywhere, so their roster reads back unpriced.
    const mains =
      kind === 'class'
        ? (
            await exec(tx)
              .select({
                id: classes.id,
                instructorId: classes.mainInstructorId,
                paySgd: classes.instructorPaySgd,
              })
              .from(classes)
              .where(and(eq(classes.tenantId, tenantId), inArray(classes.id, eventIds)))
          ).map(e => ({ id: e.id, instructorId: e.instructorId, paySgd: sgd(e.paySgd) }))
        : kind === 'pt_session'
          ? (
              await exec(tx)
                .select({
                  id: ptSessions.id,
                  instructorId: ptSessions.instructorId,
                  paySgd: ptSessions.instructorPaySgd,
                })
                .from(ptSessions)
                .where(and(eq(ptSessions.tenantId, tenantId), inArray(ptSessions.id, eventIds)))
            ).map(e => ({ id: e.id, instructorId: e.instructorId, paySgd: sgd(e.paySgd) }))
          : (
              await exec(tx)
                .select({ id: corporateSessions.id, instructorId: corporateSessions.mainInstructorId })
                .from(corporateSessions)
                .where(
                  and(
                    eq(corporateSessions.tenantId, tenantId),
                    inArray(corporateSessions.id, eventIds),
                  ),
                )
            ).map(e => ({ id: e.id, instructorId: e.instructorId, paySgd: null }))
    for (const m of mains) {
      out.set(m.id, [{ instructorId: m.instructorId, role: 'main', paySgd: m.paySgd }])
    }

    const supporting =
      kind === 'class'
        ? (
            await exec(tx)
              .select({
                eventId: classSupportingInstructors.classId,
                instructorId: classSupportingInstructors.instructorId,
                paySgd: classSupportingInstructors.paySgd,
              })
              .from(classSupportingInstructors)
              .where(
                and(
                  eq(classSupportingInstructors.tenantId, tenantId),
                  inArray(classSupportingInstructors.classId, eventIds),
                ),
              )
          ).map(s => ({ eventId: s.eventId, instructorId: s.instructorId, paySgd: sgd(s.paySgd) }))
        : kind === 'pt_session'
          ? (
              await exec(tx)
                .select({
                  eventId: ptSessionSupportingInstructors.ptSessionId,
                  instructorId: ptSessionSupportingInstructors.instructorId,
                  paySgd: ptSessionSupportingInstructors.paySgd,
                })
                .from(ptSessionSupportingInstructors)
                .where(
                  and(
                    eq(ptSessionSupportingInstructors.tenantId, tenantId),
                    inArray(ptSessionSupportingInstructors.ptSessionId, eventIds),
                  ),
                )
            ).map(s => ({ eventId: s.eventId, instructorId: s.instructorId, paySgd: sgd(s.paySgd) }))
          : (
              await exec(tx)
                .select({
                  eventId: corporateSessionSupportingInstructors.corporateSessionId,
                  instructorId: corporateSessionSupportingInstructors.instructorId,
                })
                .from(corporateSessionSupportingInstructors)
                .where(
                  and(
                    eq(corporateSessionSupportingInstructors.tenantId, tenantId),
                    inArray(corporateSessionSupportingInstructors.corporateSessionId, eventIds),
                  ),
                )
            ).map(s => ({ eventId: s.eventId, instructorId: s.instructorId, paySgd: null }))
    for (const s of supporting) {
      out.get(s.eventId)?.push({
        instructorId: s.instructorId,
        role: 'supporting',
        paySgd: s.paySgd,
      })
    }
  }

  for (const roster of out.values()) {
    roster.sort(
      (a, b) =>
        Number(a.role === 'supporting') - Number(b.role === 'supporting') ||
        a.instructorId.localeCompare(b.instructorId),
    )
  }
  return out
}

/** One event's roster — main first, then supporting by instructor id. Empty when
 *  the event doesn't exist; `replaceRoster` is where a missing event is an error. */
export async function readRoster(
  tenantId: string,
  ref: RosterRef,
  tx?: Tx,
): Promise<RosterEntry[]> {
  return (await readRosters(tenantId, ref.kind, [ref.id], tx)).get(ref.id) ?? []
}

/**
 * Apply `patch` to the event's roster and write the result. Returns the roster
 * as it now stands.
 *
 * The merge is the point: an instructor who stays keeps their recorded pay
 * unless the caller supplies a new value. Omitting `supporting` (and
 * `supportingInstructorIds`) leaves the supporting table untouched entirely;
 * omitting `main` leaves the main role holder and their pay alone.
 */
export async function replaceRoster(
  tx: Tx,
  tenantId: string,
  ref: RosterRef,
  patch: RosterPatch,
  /** Who made the change: the instructors it adds are told (`session_assigned`), unless it was them. */
  announceFor?: { actorStaffId: string },
  /**
   * Told whose pay this changed, for the history Finance shows. Again if the
   * caller's transaction is retried, so keep the last answer only.
   */
  onPay?: OnPay,
): Promise<RosterEntry[]> {
  // As pay set in Finance does, so the amounts told to `onPay` are the ones replaced.
  if (ref.kind !== 'corporate_session') await lockEvent(tx, tenantId, ref)

  // An event belonging to another tenant reads back as absent, so this is also
  // the "not yours" refusal — indistinguishable from "no such event", as it
  // should be.
  const existing = (await readRosters(tenantId, ref.kind, [ref.id], tx)).get(ref.id)
  if (!existing) throw new NotFoundError(notFoundCode[ref.kind])

  const merged = mergeRoster(existing, patch)
  if (!merged.ok) throw new BadRequestError(merged.refusal)
  const roster = merged.roster
  onPay?.(payMoves(existing, roster))

  // Told once the write below is done, so the session they link to reads as it now stands.
  const announce = async () => {
    if (!announceFor) return
    const before = new Set(existing.map(r => `${r.role}:${r.instructorId}`))
    const added = roster.filter(r => !before.has(`${r.role}:${r.instructorId}`))
    await recordSessionAssigned(
      tenantId,
      announceFor.actorStaffId,
      ref,
      {
        main: added.filter(r => r.role === 'main').map(r => r.instructorId),
        supporting: added.filter(r => r.role === 'supporting').map(r => r.instructorId),
      },
      { tx },
    )
  }

  // Anyone may join a roster without pay: they are stored Unpriced (null), never
  // S$0, and priced later from Finance's "Needs pay" filter. An explicit 0 is a
  // price. See be/docs/adr/0008-instructor-pay-is-optional-when-scheduling.md.

  // Only ids the CALLER named: an instructor already on the event has a valid FK
  // by construction, and re-validating them would make a pay-only edit fail on a
  // class whose instructor was archived after it was scheduled. A form re-sends
  // whoever is on it with every save, so the caller naming one of them again is
  // no new assignment; anyone else named has to be assignable.
  const named = [
    ...(patch.main?.instructorId !== undefined ? [patch.main.instructorId] : []),
    ...(patch.supporting?.map(s => s.instructorId) ?? []),
    ...(patch.supportingInstructorIds ?? []),
  ].map(id => id.toLowerCase())
  const already = new Set(existing.map(r => r.instructorId))
  await ensureInstructors(tenantId, named.filter(id => !already.has(id)), tx, { forPt: ref.kind === 'pt_session' })
  await ensureInstructors(tenantId, named.filter(id => already.has(id)), tx, { archivedToo: true })

  if (ref.kind === 'workshop') {
    // Main and supporting are rows in one table, so one rewrite covers both.
    // Safe wholesale: `roster` restates untouched members with their merged pay,
    // so the delete can't drop a price the caller didn't ask to change.
    await exec(tx)
      .delete(workshopInstructors)
      .where(
        and(
          eq(workshopInstructors.tenantId, tenantId),
          eq(workshopInstructors.workshopId, ref.id),
        ),
      )
    if (roster.length > 0) {
      await exec(tx)
        .insert(workshopInstructors)
        .values(
          roster.map(r => ({
            tenantId,
            workshopId: ref.id,
            instructorId: r.instructorId,
            role: r.role,
            paySgd: money(r.paySgd),
          })),
        )
    }
    await announce()
    return roster
  }

  if (patch.main !== undefined) {
    const main = roster.find(r => r.role === 'main')
    if (main) {
      const pay = money(main.paySgd)
      if (ref.kind === 'class') {
        await exec(tx)
          .update(classes)
          .set({ mainInstructorId: main.instructorId, instructorPaySgd: pay })
          .where(and(eq(classes.tenantId, tenantId), eq(classes.id, ref.id)))
      } else if (ref.kind === 'pt_session') {
        await exec(tx)
          .update(ptSessions)
          .set({ instructorId: main.instructorId, instructorPaySgd: pay })
          .where(and(eq(ptSessions.tenantId, tenantId), eq(ptSessions.id, ref.id)))
      } else {
        // No pay column on a corporate session — who runs it is all there is.
        await exec(tx)
          .update(corporateSessions)
          .set({ mainInstructorId: main.instructorId })
          .where(and(eq(corporateSessions.tenantId, tenantId), eq(corporateSessions.id, ref.id)))
      }
    }
  }

  if (patch.supporting !== undefined || patch.supportingInstructorIds !== undefined) {
    // Safe to rewrite wholesale now: the rows being re-inserted already carry
    // the merged pay, so nothing is lost by the delete.
    const supporting = roster.filter(r => r.role === 'supporting')
    if (ref.kind === 'class') {
      await exec(tx)
        .delete(classSupportingInstructors)
        .where(
          and(
            eq(classSupportingInstructors.tenantId, tenantId),
            eq(classSupportingInstructors.classId, ref.id),
          ),
        )
      if (supporting.length > 0) {
        await exec(tx)
          .insert(classSupportingInstructors)
          .values(
            supporting.map(s => ({
              tenantId,
              classId: ref.id,
              instructorId: s.instructorId,
              paySgd: money(s.paySgd),
            })),
          )
      }
    } else if (ref.kind === 'pt_session') {
      await exec(tx)
        .delete(ptSessionSupportingInstructors)
        .where(
          and(
            eq(ptSessionSupportingInstructors.tenantId, tenantId),
            eq(ptSessionSupportingInstructors.ptSessionId, ref.id),
          ),
        )
      if (supporting.length > 0) {
        await exec(tx)
          .insert(ptSessionSupportingInstructors)
          .values(
            supporting.map(s => ({
              tenantId,
              ptSessionId: ref.id,
              instructorId: s.instructorId,
              paySgd: money(s.paySgd),
            })),
          )
      }
    } else {
      await exec(tx)
        .delete(corporateSessionSupportingInstructors)
        .where(
          and(
            eq(corporateSessionSupportingInstructors.tenantId, tenantId),
            eq(corporateSessionSupportingInstructors.corporateSessionId, ref.id),
          ),
        )
      if (supporting.length > 0) {
        await exec(tx)
          .insert(corporateSessionSupportingInstructors)
          .values(
            supporting.map(s => ({
              tenantId,
              corporateSessionId: ref.id,
              instructorId: s.instructorId,
            })),
          )
      }
    }
  }

  await announce()
  return roster
}

/** Whether an instructor was priced: what they were paid before, or why nothing was written. */
export type PayWrite =
  | { ok: true; fromSgd: number | null }
  | { ok: false; reason: 'no_event' | 'not_on_roster' }
  /** The stored pay is not the one the caller was looking at. */
  | { ok: false; reason: 'changed'; currentSgd: number | null }

/**
 * Hold the event's own row until the caller's transaction ends. Every roster
 * edit takes the same lock before it reads who is on the event, so neither can
 * write over what the other has just changed. False when there is no such event.
 */
async function lockEvent(tx: Tx, tenantId: string, ref: RosterRef): Promise<boolean> {
  const table = {
    class: classes,
    pt_session: ptSessions,
    workshop: workshops,
    corporate_session: corporateSessions,
  }[ref.kind]
  const [row] = await exec(tx)
    .select({ id: table.id })
    .from(table)
    .where(and(eq(table.tenantId, tenantId), eq(table.id, ref.id)))
    .for('update')
    .limit(1)
  return row !== undefined
}

/**
 * Price one instructor on one event (`null` clears it), answering what they
 * were paid before it. With `expectedSgd`, only if that is still what they are
 * paid: an amount somebody else has set meanwhile is answered, not overwritten.
 *
 * This is the write the Finance screen makes; it does not disturb anyone else's
 * pay, so it needs no merge.
 */
export async function setInstructorPay(
  tx: Tx,
  tenantId: string,
  ref: RosterRef,
  instructorId: string,
  paySgd: number | null,
  expectedSgd?: number | null,
): Promise<PayWrite> {
  // A corporate session has no pay column on either table: nobody on one can
  // be priced, so there is nothing to write. Payroll doesn't list them.
  if (ref.kind === 'corporate_session') return { ok: false, reason: 'not_on_roster' }
  if (!(await lockEvent(tx, tenantId, ref))) return { ok: false, reason: 'no_event' }

  const entry = (await readRoster(tenantId, ref, tx)).find(
    r => r.instructorId.toLowerCase() === instructorId.toLowerCase(),
  )
  if (!entry) return { ok: false, reason: 'not_on_roster' }
  // Already the amount asked for is not a disagreement: a save sent twice says so once.
  if (expectedSgd !== undefined && entry.paySgd !== expectedSgd && entry.paySgd !== paySgd) {
    return { ok: false, reason: 'changed', currentSgd: entry.paySgd }
  }

  // Each write names the instructor it prices, the main one too: pay set for
  // somebody who has left the event must not land on whoever took their place.
  if (ref.kind === 'workshop') {
    // Role doesn't matter: main and supporting are the same row shape here.
    await exec(tx)
      .update(workshopInstructors)
      .set({ paySgd: money(paySgd) })
      .where(
        and(
          eq(workshopInstructors.tenantId, tenantId),
          eq(workshopInstructors.workshopId, ref.id),
          eq(workshopInstructors.instructorId, entry.instructorId),
        ),
      )
  } else if (entry.role === 'main' && ref.kind === 'class') {
    await exec(tx)
      .update(classes)
      .set({ instructorPaySgd: money(paySgd) })
      .where(
        and(
          eq(classes.tenantId, tenantId),
          eq(classes.id, ref.id),
          eq(classes.mainInstructorId, entry.instructorId),
        ),
      )
  } else if (entry.role === 'main') {
    await exec(tx)
      .update(ptSessions)
      .set({ instructorPaySgd: money(paySgd) })
      .where(
        and(
          eq(ptSessions.tenantId, tenantId),
          eq(ptSessions.id, ref.id),
          eq(ptSessions.instructorId, entry.instructorId),
        ),
      )
  } else if (ref.kind === 'class') {
    await exec(tx)
      .update(classSupportingInstructors)
      .set({ paySgd: money(paySgd) })
      .where(
        and(
          eq(classSupportingInstructors.tenantId, tenantId),
          eq(classSupportingInstructors.classId, ref.id),
          eq(classSupportingInstructors.instructorId, entry.instructorId),
        ),
      )
  } else {
    await exec(tx)
      .update(ptSessionSupportingInstructors)
      .set({ paySgd: money(paySgd) })
      .where(
        and(
          eq(ptSessionSupportingInstructors.tenantId, tenantId),
          eq(ptSessionSupportingInstructors.ptSessionId, ref.id),
          eq(ptSessionSupportingInstructors.instructorId, entry.instructorId),
        ),
      )
  }
  return { ok: true, fromSgd: entry.paySgd }
}
