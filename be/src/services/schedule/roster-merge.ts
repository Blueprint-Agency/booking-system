/**
 * The roster merge rule, as a pure function — `./roster.ts` is the only thing
 * that writes the result to the DB.
 *
 * THE RULE: replacing a roster MERGES against the roster that is already there.
 * An instructor who is on the event before and after keeps the pay recorded
 * against them unless the caller supplies a new value. Pay is only lost when
 * the instructor leaves the roster (their entry simply isn't in the result), or
 * when the caller explicitly supplies `null` (= unpriced).
 *
 * Why it exists: the Payroll screen is where a supporting instructor's pay is
 * priced, and a Schedule screen that rewrote the whole assignment table with
 * `paySgd: null` on every roster edit would silently wipe it. The merge
 * prevents that, and it lives here so the four scheduling modules can't each
 * get it slightly wrong.
 *
 * Kept free of imports so it stays checkable without a DB or a loaded env
 * (see roster-merge.test.ts). Refusals are returned rather than thrown for the
 * same reason; `roster.ts` maps them to the project's typed errors.
 */

export type RosterRole = 'main' | 'supporting'

/** One instructor's place on one event. `paySgd` null = not priced yet. */
export interface RosterEntry {
  instructorId: string
  role: RosterRole
  paySgd: number | null
}

/** One instructor as the CALLER supplies them. */
export interface RosterAssignment {
  instructorId: string
  /**
   * Omitted/`undefined` = leave pay alone (the merge keeps whatever is recorded).
   * `null` = explicitly unpriced. A number sets it.
   */
  paySgd?: number | null
}

/** The main-role holder as the caller supplies them. Both halves are optional:
 *  a caller may move the role to another instructor, re-price the current
 *  holder, or both. */
export interface MainAssignment {
  /** Omitted = whoever holds the main role today keeps it. */
  instructorId?: string
  /** Same three-way meaning as `RosterAssignment.paySgd`. */
  paySgd?: number | null
}

/** What one person is owed for one event, before and after an edit. Null is Unpriced, or not on the event. */
export interface PayMove {
  instructorId: string
  fromSgd: number | null
  toSgd: number | null
}

/**
 * Whose pay an edit changed: a new amount for someone who stays, what somebody
 * who left was owed, and what whoever joined is. Someone who only changes role
 * keeps their pay and is not one.
 */
export function payMoves(before: readonly RosterEntry[], after: readonly RosterEntry[]): PayMove[] {
  // As the column keeps it, so what is recorded is what was stored.
  const pays = (roster: readonly RosterEntry[]) =>
    new Map(roster.map(e => [uuidKey(e.instructorId), e.paySgd == null ? null : Number(e.paySgd.toFixed(2))]))
  const [was, is] = [pays(before), pays(after)]
  return [...new Set([...was.keys(), ...is.keys()])]
    .map(instructorId => ({ instructorId, fromSgd: was.get(instructorId) ?? null, toSgd: is.get(instructorId) ?? null }))
    .filter(m => m.fromSgd !== m.toSgd)
}

export interface RosterPatch {
  /** Omitted = the main role holder and their pay are left as they are. */
  main?: MainAssignment
  /** Omitted = the supporting roster is left exactly as it is, pay included. */
  supporting?: RosterAssignment[]
  /**
   * The older request shape that carries only instructor ids. It means "these
   * are the supporting instructors, leave their pay alone" — NOT "pay is
   * nothing". That is a deliberate behaviour change, and this is the ONE place
   * it is expressed; routes pass the id list straight through.
   *
   * Ignored when `supporting` is also supplied (the richer shape wins).
   */
  supportingInstructorIds?: string[]
}

type RosterRefusal = 'supporting_instructor_duplicates_main'

const uuidKey = (id: string): string => id.toLowerCase()

type RosterMergeResult =
  | { ok: true; roster: RosterEntry[] }
  | { ok: false; refusal: RosterRefusal }

/**
 * Merge `patch` onto `existing` and return the roster the event should end up
 * with: the main entry first (when the event has one), then supporting entries
 * ordered by instructor id.
 *
 * Deduplication, the main-cannot-also-be-supporting rule and pay carry-over all
 * happen here. Note that carry-over is per INSTRUCTOR, not per role: an
 * instructor promoted from supporting to main brings their recorded pay with
 * them, and a departing main's pay does not stick to their replacement.
 */
export function mergeRoster(existing: RosterEntry[], patch: RosterPatch): RosterMergeResult {
  const recorded = new Map(existing.map(e => [uuidKey(e.instructorId), e.paySgd]))
  /** Supplied value wins; otherwise the instructor keeps what is recorded for them. */
  const payFor = (key: string, supplied: number | null | undefined): number | null =>
    supplied !== undefined ? supplied : (recorded.get(key) ?? null)

  const spelling = new Map(existing.map(e => [uuidKey(e.instructorId), e.instructorId]))
  const register = (instructorId: string): string => {
    const key = uuidKey(instructorId)
    if (!spelling.has(key)) spelling.set(key, instructorId)
    return key
  }

  const named = patch.main?.instructorId ?? existing.find(e => e.role === 'main')?.instructorId
  const mainId = named === undefined ? undefined : register(named)

  // Untouched supporting roster → re-state today's members with pay omitted, so
  // they fall through to carry-over like anyone else.
  const supplied: RosterAssignment[] =
    patch.supporting ??
    patch.supportingInstructorIds?.map(instructorId => ({ instructorId })) ??
    existing.filter(e => e.role === 'supporting').map(e => ({ instructorId: e.instructorId }))

  // Collapse duplicates: the last SUPPLIED pay wins, and a later bare repeat of
  // the same instructor doesn't erase a value given earlier in the same list.
  const bySupporting = new Map<string, number | null | undefined>()
  for (const s of supplied) {
    const key = register(s.instructorId)
    bySupporting.set(key, s.paySgd !== undefined ? s.paySgd : bySupporting.get(key))
  }

  if (mainId !== undefined && bySupporting.has(mainId)) {
    return { ok: false, refusal: 'supporting_instructor_duplicates_main' }
  }

  const roster: RosterEntry[] = []
  if (mainId !== undefined) {
    roster.push({ instructorId: spelling.get(mainId)!, role: 'main', paySgd: payFor(mainId, patch.main?.paySgd) })
  }
  for (const [key, paySgd] of [...bySupporting].sort(([a], [b]) => a.localeCompare(b))) {
    roster.push({ instructorId: spelling.get(key)!, role: 'supporting', paySgd: payFor(key, paySgd) })
  }

  return { ok: true, roster }
}
