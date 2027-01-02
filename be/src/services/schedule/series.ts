/**
 * Class Series: a weekly repeating class, defined once, that creates ordinary
 * classes (be/CONTEXT.md § Class Series).
 *
 * Create and extend are both two steps through this one module:
 *
 *   - a **preview** returns every date the range produces, each with its clash
 *     result — the same occupancy check a single class runs (room, instructor,
 *     instructor on leave), only reported rather than thrown;
 *   - a **commit** re-runs that check inside one transaction and creates every
 *     class or none. A date the admin wants skipped is an excluded date, so the
 *     commit takes exactly the input the preview took.
 *
 * A class created here is a class in every respect — it books, edits, cancels
 * and restaffs through the ordinary class paths. `classes.series_id` only says
 * where it came from, which is also what keeps extend from ever creating a
 * second class on a date the series already has.
 *
 * Nothing here takes an audience. Admins and instructors both create a series
 * (/portal/{admin,instructor}/schedule/series); the instructor route makes the
 * caller the main instructor with no supporting instructors and no pay, as it
 * does for a single class. Extend and end are routed for admins only.
 */
import { and, eq, gte, inArray, sql } from 'drizzle-orm'
import { db } from '../../db'
import {
  classes,
  classSeries,
  classSeriesSupportingInstructors,
} from '../../db/schema/schedule'
import { assertClassTypeInStudio } from '../catalog/class-types'
import { bookings } from '../../db/schema/bookings'
import { staffUsers } from '../../db/schema/identity'
import { loadTenantById } from '../tenants/tenants'
import { BadRequestError, ConflictError, NotFoundError } from '../../shared/errors'
import { assertRoomInLocation } from './room-conflicts'
import { assertHasCapacity } from './classes'
import { cancelClassInTx } from '../bookings/cancel-class'
import { SEAT_HOLDING_STATES } from '../bookings/seats'
import { eventSubjects, findClash, lockOccupancy, type SubjectClash } from './occupancy'
import { recordSessionAssigned } from '../attention/session-assigned'
import { ensureInstructors, exec, replaceRoster, type Tx } from './roster'
import { rerunReviewAfterClassesCreated } from '../classpass/review-items'
import {
  ACCEPTS_ALL,
  nameRule,
  readSeriesRule,
  validateRule,
  writeClassRule,
  writeSeriesRule,
  type NamedPackageRule,
  type PackageRule,
} from './package-rules'
import {
  END_OF_DAY,
  addDays,
  daysFrom,
  localDateOf,
  seriesOccurrences,
  zonedInstant,
  type IsoWeekday,
  type LocalTime,
  type Occurrence,
  type PlainDate,
} from './series-dates'

/** "One year" per create or extend: a typo in the last date cannot make hundreds of classes. */
const MAX_RANGE_DAYS = 366

export interface SeriesTemplate {
  classTypeId: string
  mainInstructorId: string
  /** null = Unpriced: every class of the series is made Unpriced for the main. */
  instructorPaySgd: number | null
  /** null = Unpriced, copied as null onto each class's supporting row. */
  supportingInstructors: { instructorId: string; paySgd: number | null }[]
  locationId: string
  roomId: string
  weekday: IsoWeekday
  startTime: LocalTime
  endTime: LocalTime
  capacityOnline: number
  capacityWaitlist: number
  capacityBuffer: number
  creditCost: number
  /** Copied onto every class the series creates, extends included. Absent = accepts all. */
  packageRule?: PackageRule
}

export interface CreateSeriesInput extends SeriesTemplate {
  firstDate: PlainDate
  lastDate: PlainDate
  excludedDates: PlainDate[]
}

export interface ExtendSeriesInput {
  lastDate: PlainDate
  /** More dates to skip, typically holidays inside the new range. Added to the series'. */
  excludedDates?: PlainDate[]
}

export interface PreviewDate extends Occurrence {
  /** Empty = the class can be created on this date. */
  clashes: SubjectClash[]
}

export interface SeriesDetail extends SeriesTemplate {
  packageRule: PackageRule
  /** The same rule with its packages named, for the series panel. */
  packageRuleNamed: NamedPackageRule
  id: string
  firstDate: PlainDate
  lastDate: PlainDate
  excludedDates: PlainDate[]
  endedFrom: PlainDate | null
  createdAt: Date
}

export interface SeriesCommit {
  series: SeriesDetail
  classIds: string[]
}

// ---------------------------------------------------------------------------
// create
// ---------------------------------------------------------------------------

export async function previewSeries(
  tenantId: string,
  input: CreateSeriesInput,
  now = new Date(),
): Promise<PreviewDate[]> {
  const occurrences = await planCreate(tenantId, input, now)
  // A rule the commit would refuse is refused here, before anyone ticks dates.
  if (input.packageRule) await validateRule(db, tenantId, input.packageRule)
  return withClashes(tenantId, input, occurrences)
}

export async function createSeries(
  tenantId: string,
  input: CreateSeriesInput & { createdByStaffId: string },
  now = new Date(),
): Promise<SeriesCommit> {
  const occurrences = await planCreate(tenantId, input, now)
  const packageRule = input.packageRule ? await validateRule(db, tenantId, input.packageRule) : ACCEPTS_ALL
  const created = await db.transaction(async tx => {
    await lockOccupancy(tx, tenantId, takenBy(input))
    await ensureInstructors(
      tenantId,
      [input.mainInstructorId, ...input.supportingInstructors.map(s => s.instructorId)],
      tx,
    )
    const [row] = await tx
      .insert(classSeries)
      .values({
        tenantId,
        classTypeId: input.classTypeId,
        mainInstructorId: input.mainInstructorId,
        instructorPaySgd: input.instructorPaySgd?.toFixed(2) ?? null,
        locationId: input.locationId,
        roomId: input.roomId,
        weekday: input.weekday,
        startTime: input.startTime,
        endTime: endTimeToRow(input.endTime),
        capacityOnline: input.capacityOnline,
        capacityWaitlist: input.capacityWaitlist,
        capacityBuffer: input.capacityBuffer,
        creditCost: input.creditCost,
        firstDate: input.firstDate,
        lastDate: input.lastDate,
        excludedDates: normaliseDates(input.excludedDates),
        createdByStaffId: input.createdByStaffId,
      })
      .returning({ id: classSeries.id })
    if (!row) throw new Error('insert returned no rows')
    if (packageRule.mode !== 'all') await writeSeriesRule(tx, tenantId, row.id, packageRule)
    if (input.supportingInstructors.length) {
      await tx.insert(classSeriesSupportingInstructors).values(
        input.supportingInstructors.map(s => ({
          tenantId,
          seriesId: row.id,
          instructorId: s.instructorId,
          paySgd: s.paySgd?.toFixed(2) ?? null,
        })),
      )
    }
    const classIds = await createClasses(
      tx,
      tenantId,
      row.id,
      { ...input, packageRule },
      occurrences,
      input.createdByStaffId,
    )
    // One update per instructor for the whole series, linked to its first class
    // (the classes are in date order). Extending it later tells no one: they
    // already teach it.
    await recordSessionAssigned(
      tenantId,
      input.createdByStaffId,
      { kind: 'class', id: classIds[0]! },
      { main: [input.mainInstructorId], supporting: input.supportingInstructors.map(s => s.instructorId) },
      { series: true, tx },
    )
    return { id: row.id, classIds }
  })
  // ClassPass bookings kept for review because no class was there may place now.
  rerunReviewAfterClassesCreated(tenantId, created.classIds, input.createdByStaffId)
  return { series: await getSeries(tenantId, created.id), classIds: created.classIds }
}

async function planCreate(
  tenantId: string,
  input: CreateSeriesInput,
  now: Date,
): Promise<Occurrence[]> {
  assertTemplate(input)
  const timezone = await tenantTimezone(tenantId)
  if (input.lastDate < input.firstDate) throw new BadRequestError('last_date_before_first_date')
  if (input.firstDate < localDateOf(now, timezone)) throw new BadRequestError('first_date_in_past')
  assertWithinYear(input.firstDate, input.lastDate)
  await assertTemplateRefs(tenantId, input)

  const occurrences = seriesOccurrences({
    ...input,
    from: input.firstDate,
    to: input.lastDate,
    excluded: input.excludedDates,
    timezone,
  }).filter(o => o.startsAt > now)
  if (occurrences.length === 0) throw new BadRequestError('series_has_no_dates')
  return occurrences
}

// ---------------------------------------------------------------------------
// extend
// ---------------------------------------------------------------------------

export async function previewExtend(
  tenantId: string,
  seriesId: string,
  input: ExtendSeriesInput,
  now = new Date(),
): Promise<PreviewDate[]> {
  const plan = await planExtend(tenantId, seriesId, input, now)
  return withClashes(tenantId, plan.template, plan.occurrences)
}

export async function extendSeries(
  tenantId: string,
  seriesId: string,
  input: ExtendSeriesInput & { actorStaffId: string },
  now = new Date(),
): Promise<SeriesCommit> {
  const classIds = await db.transaction(async tx => {
    // The series row is the lock: two extends of one series queue here, and the
    // second plans against the dates the first has just created.
    const plan = await planExtend(tenantId, seriesId, input, now, tx)
    await tx
      .update(classSeries)
      .set({
        lastDate: plan.lastDate,
        excludedDates: plan.excludedDates,
      })
      .where(and(eq(classSeries.tenantId, tenantId), eq(classSeries.id, seriesId)))
    if (plan.occurrences.length === 0) return []
    await lockOccupancy(tx, tenantId, takenBy(plan.template))
    await ensureInstructors(
      tenantId,
      [plan.template.mainInstructorId, ...plan.template.supportingInstructors.map(s => s.instructorId)],
      tx,
    )
    return createClasses(tx, tenantId, seriesId, plan.template, plan.occurrences, input.actorStaffId)
  })
  // ClassPass bookings kept for review because no class was there may place now.
  rerunReviewAfterClassesCreated(tenantId, classIds, input.actorStaffId)
  return { series: await getSeries(tenantId, seriesId), classIds }
}

async function planExtend(
  tenantId: string,
  seriesId: string,
  input: ExtendSeriesInput,
  now: Date,
  tx?: Tx,
): Promise<{
  template: SeriesTemplate
  occurrences: Occurrence[]
  lastDate: PlainDate
  excludedDates: PlainDate[]
}> {
  const series = await loadSeries(tenantId, seriesId, tx)
  if (series.endedFrom) throw new ConflictError('series_ended', { ended_from: series.endedFrom })
  const timezone = await tenantTimezone(tenantId)
  const excludedDates = normaliseDates([...series.excludedDates, ...(input.excludedDates ?? [])])
  const lastDate = input.lastDate > series.lastDate ? input.lastDate : series.lastDate

  // Only dates after the series' current end are new. A range that reaches back
  // over dates already covered produces nothing for them, which is what makes
  // extend safe to repeat.
  const today = localDateOf(now, timezone)
  const nextDay = addDays(series.lastDate, 1)
  const from = nextDay > today ? nextDay : today
  if (input.lastDate < from) {
    return { template: series, occurrences: [], lastDate, excludedDates }
  }
  assertWithinYear(from, input.lastDate)
  await assertTemplateRefs(tenantId, series)

  // Belt and braces: a date that already has a class of this series — however
  // it got there — never gets a second one.
  const taken = new Set(
    (
      await exec(tx)
        .select({ startsAt: classes.startsAt })
        .from(classes)
        .where(
          and(
            eq(classes.tenantId, tenantId),
            eq(classes.seriesId, seriesId),
            gte(classes.startsAt, zonedInstant(from, '00:00', timezone)),
          ),
        )
    ).map(c => localDateOf(c.startsAt, timezone)),
  )

  const occurrences = seriesOccurrences({
    ...series,
    from,
    to: input.lastDate,
    excluded: excludedDates,
    timezone,
  }).filter(o => o.startsAt > now && !taken.has(o.date))
  if (occurrences.length > 0) await refuseGoneInstructors(tenantId, series, tx)
  return { template: series, occurrences, lastDate, excludedDates }
}

/**
 * Nobody no longer teaching here is put on new classes. `ensureInstructors`
 * refuses them too, but only on the commit and without a name, and a series has
 * no other instructor to pick.
 */
async function refuseGoneInstructors(tenantId: string, series: SeriesTemplate, tx?: Tx): Promise<void> {
  const ids = [series.mainInstructorId, ...series.supportingInstructors.map(s => s.instructorId)]
  const people = await exec(tx)
    .select({ name: staffUsers.name, status: staffUsers.status, role: staffUsers.role, deletedAt: staffUsers.deletedAt })
    .from(staffUsers)
    .where(and(eq(staffUsers.tenantId, tenantId), inArray(staffUsers.id, ids)))
    .orderBy(staffUsers.name)
  const gone = people.filter(p => p.role !== 'instructor' || p.deletedAt !== null || p.status === 'archived')
  if (gone.length === 0) return
  const names = gone.map(p => p.name || 'An instructor').join(' and ')
  const back = gone.every(p => p.role === 'instructor' && p.deletedAt === null) ? 'Unarchive them on the Staff page, or end' : 'End'
  throw new BadRequestError('invalid_instructor_id', {
    message:
      `${names} ${gone.length > 1 ? 'no longer teach' : 'no longer teaches'} here, so this series can’t be extended. ` +
      `${back} this series and start a new one with another instructor.`,
  })
}

// ---------------------------------------------------------------------------
// end
// ---------------------------------------------------------------------------

export interface EndSeriesResult {
  endedFrom: PlainDate
  cancelledClassIds: string[]
  /** Future classes of the series that members have booked: left running for
   *  the admin to cancel one by one with the ordinary class-cancel, which refunds. */
  bookedClasses: { classId: string; startsAt: Date; bookedCount: number }[]
}

/**
 * Stop the series from `fromDate`: nothing is created on or after it again, and
 * its classes from then on that nobody has booked are cancelled here. A class
 * with bookings is returned instead of cancelled, so no member loses a class
 * without the admin deciding it.
 *
 * Ending again with an earlier date moves the end back; ending again with the
 * same one re-lists whatever still has bookings.
 */
export async function endSeries(
  tenantId: string,
  seriesId: string,
  input: { fromDate: PlainDate; actorStaffId: string },
  now = new Date(),
): Promise<EndSeriesResult> {
  const timezone = await tenantTimezone(tenantId)
  return db.transaction(async tx => {
    const series = await loadSeries(tenantId, seriesId, tx)
    const endedFrom =
      series.endedFrom && series.endedFrom < input.fromDate ? series.endedFrom : input.fromDate
    await tx
      .update(classSeries)
      .set({ endedFrom })
      .where(and(eq(classSeries.tenantId, tenantId), eq(classSeries.id, seriesId)))

    const boundary = zonedInstant(endedFrom, '00:00', timezone)
    const cutoff = boundary > now ? boundary : now
    // Locked the way a booking locks its class (services/bookings/book.ts), so
    // a booking cannot land between the count below and the cancel. In id
    // order, as a Refund's unwind and a Complimentary Remove take the classes
    // they cancel bookings on (`lockForCancel`).
    const future = await tx
      .select({ id: classes.id, startsAt: classes.startsAt })
      .from(classes)
      .where(
        and(
          eq(classes.tenantId, tenantId),
          eq(classes.seriesId, seriesId),
          eq(classes.lifecycle, 'active'),
          gte(classes.startsAt, cutoff),
        ),
      )
      .orderBy(classes.id)
      .for('update')
    if (future.length === 0) return { endedFrom, cancelledClassIds: [], bookedClasses: [] }

    const counts = await tx
      .select({ classId: bookings.classId, cnt: sql<number>`count(*)::int` })
      .from(bookings)
      .where(
        and(
          eq(bookings.tenantId, tenantId),
          inArray(
            bookings.classId,
            future.map(c => c.id),
          ),
          inArray(bookings.state, SEAT_HOLDING_STATES),
        ),
      )
      .groupBy(bookings.classId)
    const booked = new Map(counts.map(c => [c.classId, Number(c.cnt)]))

    const unbooked = future.filter(c => !booked.has(c.id)).map(c => c.id)
    for (const classId of unbooked) {
      await cancelClassInTx(tx, tenantId, { classId, actorStaffId: input.actorStaffId })
    }
    return {
      endedFrom,
      cancelledClassIds: unbooked,
      bookedClasses: future
        .filter(c => booked.has(c.id))
        .sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime())
        .map(c => ({ classId: c.id, startsAt: c.startsAt, bookedCount: booked.get(c.id)! })),
    }
  })
}

// ---------------------------------------------------------------------------
// package rule
// ---------------------------------------------------------------------------

/**
 * Change the Package rule the series gives the classes it makes. Like the rest
 * of the template, it reaches only classes created from now on — every class an
 * extend adds. The classes it already made keep their own rule; each is changed
 * on the class, where the bookings it would cancel are previewed first.
 */
export async function setSeriesRule(tenantId: string, seriesId: string, rule: PackageRule): Promise<SeriesDetail> {
  const valid = await validateRule(db, tenantId, rule)
  await db.transaction(async tx => {
    await loadSeries(tenantId, seriesId, tx)
    await writeSeriesRule(tx, tenantId, seriesId, valid)
  })
  return getSeries(tenantId, seriesId)
}

// ---------------------------------------------------------------------------
// read
// ---------------------------------------------------------------------------

export async function getSeries(tenantId: string, seriesId: string): Promise<SeriesDetail> {
  return loadSeries(tenantId, seriesId)
}

async function loadSeries(tenantId: string, seriesId: string, tx?: Tx): Promise<SeriesDetail> {
  const query = exec(tx)
    .select()
    .from(classSeries)
    .where(and(eq(classSeries.tenantId, tenantId), eq(classSeries.id, seriesId)))
    .limit(1)
  // Inside a commit the read is also the lock (see extendSeries / endSeries).
  const [row] = tx ? await query.for('update') : await query
  if (!row) throw new NotFoundError('series_not_found')
  const supporting = await exec(tx)
    .select()
    .from(classSeriesSupportingInstructors)
    .where(
      and(
        eq(classSeriesSupportingInstructors.tenantId, tenantId),
        eq(classSeriesSupportingInstructors.seriesId, seriesId),
      ),
    )
  const packageRule = await readSeriesRule(exec(tx), tenantId, row)
  return {
    id: row.id,
    classTypeId: row.classTypeId,
    mainInstructorId: row.mainInstructorId,
    instructorPaySgd: row.instructorPaySgd == null ? null : Number(row.instructorPaySgd),
    supportingInstructors: supporting
      .map(s => ({
        instructorId: s.instructorId,
        paySgd: s.paySgd == null ? null : Number(s.paySgd),
      }))
      .sort((a, b) => a.instructorId.localeCompare(b.instructorId)),
    locationId: row.locationId,
    roomId: row.roomId,
    weekday: row.weekday as IsoWeekday,
    // Postgres hands `time` back as HH:MM:SS; a series is minute-grained.
    startTime: row.startTime.slice(0, 5),
    endTime: endTimeFromRow(row.endTime),
    capacityOnline: row.capacityOnline,
    capacityWaitlist: row.capacityWaitlist,
    capacityBuffer: row.capacityBuffer,
    creditCost: row.creditCost,
    packageRule,
    packageRuleNamed: await nameRule(exec(tx), tenantId, packageRule),
    firstDate: row.firstDate,
    lastDate: row.lastDate,
    excludedDates: [...row.excludedDates].sort(),
    endedFrom: row.endedFrom,
    createdAt: row.createdAt,
  }
}

// ---------------------------------------------------------------------------
// shared
// ---------------------------------------------------------------------------

/**
 * Every occurrence, each with what would stop a class being created on it.
 *
 * ponytail: one occupancy scan per subject per date — a year of weekly classes
 * with a main and one supporting instructor is ~150 scans. Batch the window
 * query by subject if a series ever needs to be checked faster than that.
 */
async function withClashes(
  tenantId: string,
  template: SeriesTemplate,
  occurrences: Occurrence[],
  tx?: Tx,
): Promise<PreviewDate[]> {
  const out: PreviewDate[] = []
  for (const o of occurrences) {
    const window = { startsAt: o.startsAt, endsAt: o.endsAt }
    const clashes: SubjectClash[] = []
    for (const subject of takenBy(template)) {
      const clash = await findClash(tenantId, subject, window, undefined, tx)
      if (clash) clashes.push(clash)
    }
    out.push({ ...o, clashes })
  }
  return out
}

function takenBy(template: Pick<SeriesTemplate, 'roomId' | 'mainInstructorId' | 'supportingInstructors'>) {
  return eventSubjects(template.roomId, [
    template.mainInstructorId,
    ...template.supportingInstructors.map(s => s.instructorId),
  ])
}

/**
 * The commit: check every date again, then create every class or none. The
 * caller holds the series' room and roster (`lockOccupancy`), so a class or
 * session saved for them meanwhile is seen here.
 */
async function createClasses(
  tx: Tx,
  tenantId: string,
  seriesId: string,
  template: SeriesTemplate,
  occurrences: Occurrence[],
  createdByStaffId: string,
): Promise<string[]> {
  const dated = await withClashes(tenantId, template, occurrences, tx)
  const clashing = dated.filter(d => d.clashes.length > 0)
  if (clashing.length > 0) {
    throw new ConflictError('series_conflict', { dates: clashing.map(previewDateJson) })
  }

  const rows = await tx
    .insert(classes)
    .values(
      occurrences.map(o => ({
        tenantId,
        seriesId,
        classTypeId: template.classTypeId,
        mainInstructorId: template.mainInstructorId,
        locationId: template.locationId,
        roomId: template.roomId,
        startsAt: o.startsAt,
        endsAt: o.endsAt,
        capacityOnline: template.capacityOnline,
        capacityWaitlist: template.capacityWaitlist,
        capacityBuffer: template.capacityBuffer,
        creditCost: template.creditCost,
        instructorPaySgd: template.instructorPaySgd?.toFixed(2) ?? null,
        createdByStaffId,
      })),
    )
    .returning({ id: classes.id })

  // The series' Package rule, copied as its Cancellation Window is.
  const rule = template.packageRule ?? ACCEPTS_ALL
  if (rule.mode !== 'all') await writeClassRule(tx, tenantId, rows.map(r => r.id), rule)

  // Supporting instructors join each class through the roster module, like any
  // class's — its instructor checks are the ones that apply. A null pay is passed
  // explicitly, so each class's supporting row is stored Unpriced.
  if (template.supportingInstructors.length) {
    for (const { id } of rows) {
      await replaceRoster(tx, tenantId, { kind: 'class', id }, {
        supporting: template.supportingInstructors,
      })
    }
  }
  return rows.map(r => r.id)
}

/** A preview date as the API and the `series_conflict` payload carry it. */
export function previewDateJson(d: PreviewDate) {
  return {
    date: d.date,
    starts_at: d.startsAt.toISOString(),
    ends_at: d.endsAt.toISOString(),
    clashes: d.clashes,
  }
}

/**
 * Midnight at the end of the day is `24:00` in the row and `00:00` everywhere
 * else: Postgres keeps the two apart, and the table's check that a series ends
 * after it starts holds for the first.
 */
const END_OF_DAY_IN_ROW = '24:00'
const endTimeToRow = (endTime: LocalTime) => (endTime === END_OF_DAY ? END_OF_DAY_IN_ROW : endTime)
const endTimeFromRow = (endTime: string): LocalTime => {
  const time = endTime.slice(0, 5)
  return time === END_OF_DAY_IN_ROW ? END_OF_DAY : time
}

function assertTemplate(t: SeriesTemplate): void {
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(t.startTime) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(t.endTime)) {
    throw new BadRequestError('invalid_time')
  }
  // Same-day only: a class that runs past midnight is not something a weekly
  // timetable has, and allowing it would make "the date" of an occurrence ambiguous.
  // Ending at midnight is still that day's class.
  const endsAtMidnight = t.endTime === END_OF_DAY && t.startTime !== END_OF_DAY
  if (t.endTime <= t.startTime && !endsAtMidnight) throw new BadRequestError('end_time_before_start_time')
  assertHasCapacity(t)
  const supporting = t.supportingInstructors.map(s => s.instructorId.toLowerCase())
  if (supporting.includes(t.mainInstructorId.toLowerCase())) {
    throw new BadRequestError('supporting_instructor_duplicates_main')
  }
  if (new Set(supporting).size !== supporting.length) {
    throw new BadRequestError('duplicate_supporting_instructor')
  }
}

/** The room, location and class type are this studio's and in use. */
async function assertTemplateRefs(tenantId: string, t: SeriesTemplate): Promise<void> {
  await assertRoomInLocation(tenantId, t.roomId, t.locationId)
  await assertClassTypeInStudio(tenantId, t.classTypeId)
}

function assertWithinYear(from: PlainDate, to: PlainDate): void {
  if (daysFrom(from, to) >= MAX_RANGE_DAYS) {
    throw new BadRequestError('series_range_too_long', { max_days: MAX_RANGE_DAYS })
  }
}

async function tenantTimezone(tenantId: string): Promise<string> {
  const tenant = await loadTenantById(tenantId)
  if (!tenant) throw new NotFoundError('tenant_not_found')
  return tenant.timezone
}

const normaliseDates = (dates: PlainDate[]) => [...new Set(dates)].sort()
