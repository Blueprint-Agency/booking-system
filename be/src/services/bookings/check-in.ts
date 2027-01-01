/**
 * Attendance / check-in for class and PT bookings (spec §11 — workshops are not
 * check-in tracked).
 *
 * Three ways in, one set of rules:
 *   - `scanCheckIn` — front desk scans a member's QR, or types the code under it.
 *   - `markAttendance` — the manual tick on the roster, and its undo.
 *   - `listCheckInDay` — today's sessions and their rosters, for the desk.
 *
 * All of them honour the studio's **Check-in Window** (check-in-window.ts):
 * check-in opens `check_in_opens_minutes_before` ahead of the start. A no-show
 * does not — nobody is a no-show before the class begins (no-show.ts).
 *
 * There is deliberately NO automatic no-show flip — admin-restructure.md §11:
 * "No automatic no-show flip. Forfeits only fire when admin/instructor manually
 * marks the row `no-show`." A member who was simply never ticked stays `pending`.
 */
import { and, asc, eq, gte, inArray, lt, lte, ne, or } from 'drizzle-orm'
import { db } from '../../db'
import { now as clockNow } from '../../lib/clock'
import { publicObjectUrl } from '../../lib/r2'
import type { BookingSource } from '../../db/enums'
import { bookings, checkIns, waitlistEntries } from '../../db/schema/bookings'
import { classes, ptSessions, workshops } from '../../db/schema/schedule'
import { classTypes, locations, rooms } from '../../db/schema/catalog'
import { clients, staffUsers } from '../../db/schema/identity'
import { auditLog, purchases } from '../../db/schema/ledger'
import { classPackages, clientPackages, ptPackages } from '../../db/schema/packages'
import { globalPolicy } from '../../db/schema/policy'
import { loadTenantById } from '../tenants/tenants'
import { zoneFormat } from '../../lib/studio-time'
import { addDays, localDateOf, zonedInstant } from '../schedule/series-dates'
import { formatDayNamingYear } from '../attention/format'
import { checkInOpensAt, checkInWindow } from './check-in-window'
import { recordScanRefusal } from './scan-refusal'
import {
  rosterContact,
  rosterContactColumns,
  rosterPackage,
  rosterPackageColumns,
  rosterPackageJoins,
  type RosterContact,
  type RosterPackage,
} from './roster-member'
import { readRoster } from '../schedule/roster'
import { listForClasses } from '../waitlist/line'
import {
  AppError,
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from '../../shared/errors'

/** Who is acting. An instructor reaches their OWN sessions only (§11). */
export type CheckInSource = 'admin' | 'instructor'
export type CheckInMethod = 'qr' | 'code' | 'manual'

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]

type LockedBooking = {
  id: string
  kind: 'class' | 'workshop' | 'pt'
  state: 'confirmed' | 'cancelled' | 'no_show'
  checkInState: 'pending' | 'attended' | 'no_show' | 'n_a'
  classId: string | null
  ptSessionId: string | null
  clientId: string
}

type SessionFacts = {
  kind: 'class' | 'pt'
  id: string
  name: string
  startsAt: Date
  lifecycle: 'active' | 'cancelled'
  mainInstructorId: string
  location: { id: string; name: string } | null
}

const PT_SESSION_NAME = 'PT session'

/** Locks one booking of this Tenant, found by whichever key the caller holds. */
async function lockBooking(
  tx: Tx,
  tenantId: string,
  key: { id: string } | { qrToken: string } | { code: string },
): Promise<LockedBooking> {
  const match =
    'id' in key
      ? eq(bookings.id, key.id)
      : 'qrToken' in key
        ? eq(bookings.qrToken, key.qrToken)
        : eq(bookings.code, key.code)
  const [bk] = await tx
    .select({
      id: bookings.id,
      kind: bookings.kind,
      state: bookings.state,
      checkInState: bookings.checkInState,
      classId: bookings.classId,
      ptSessionId: bookings.ptSessionId,
      clientId: bookings.clientId,
    })
    .from(bookings)
    .where(and(eq(bookings.tenantId, tenantId), match))
    .for('update')
    .limit(1)
  // Another Tenant's code lands here too: the lookup is scoped, so it simply
  // is not found, and the refusal says nothing about whose it might have been.
  if (!bk) {
    throw new NotFoundError('booking_not_found', {
      message: 'No booking at this studio matches that code.',
    })
  }
  return bk
}

/**
 * A workshop's code, at a desk that does not check workshops in: says so, whose
 * booking it is and which workshop, so the person holding it can be sent on. An
 * instructor who does not teach the workshop is told only that it is one.
 */
async function refuseWorkshop(
  tx: Tx,
  tenantId: string,
  bk: LockedBooking,
  source: CheckInSource,
  staffId: string,
): Promise<never> {
  const [row] = await tx
    .select({ member: clients.name, workshopId: workshops.id, workshop: workshops.name })
    .from(bookings)
    .innerJoin(clients, and(eq(clients.tenantId, bookings.tenantId), eq(clients.id, bookings.clientId)))
    .innerJoin(workshops, and(eq(workshops.tenantId, bookings.tenantId), eq(workshops.id, bookings.workshopId)))
    .where(and(eq(bookings.tenantId, tenantId), eq(bookings.id, bk.id)))
    .limit(1)
  const mayKnow =
    row &&
    (source === 'admin' ||
      (await readRoster(tenantId, { kind: 'workshop', id: row.workshopId }, tx)).some(r => r.instructorId === staffId))
  const what = !mayKnow
    ? 'This is a workshop booking.'
    : bk.state === 'cancelled'
      ? `This was ${row.member || 'a member'}’s booking for the workshop ${row.workshop}, and it has been cancelled.`
      : `This is ${row.member || 'a member'}’s booking for the workshop ${row.workshop}.`
  throw new BadRequestError('workshop_check_in_unsupported', {
    message: `${what} Workshop attendance isn’t marked here.`,
    ...(mayKnow && row.member ? { member: { name: row.member } } : {}),
  })
}

/** Class and PT carry the same facts under different column names; a workshop is refused. */
async function loadSession(
  tx: Tx,
  tenantId: string,
  bk: LockedBooking,
  source: CheckInSource,
  staffId: string,
): Promise<SessionFacts> {
  if (bk.kind === 'workshop') return refuseWorkshop(tx, tenantId, bk, source, staffId)
  if (bk.kind === 'class') {
    const [row] = await tx
      .select({
        id: classes.id,
        name: classTypes.name,
        startsAt: classes.startsAt,
        lifecycle: classes.lifecycle,
        mainInstructorId: classes.mainInstructorId,
        location: { id: locations.id, name: locations.name },
      })
      .from(classes)
      .leftJoin(classTypes, eq(classTypes.id, classes.classTypeId))
      .leftJoin(locations, eq(locations.id, classes.locationId))
      .where(and(eq(classes.tenantId, tenantId), eq(classes.id, bk.classId!)))
      .limit(1)
    if (!row) throw new NotFoundError('class_not_found')
    return { kind: 'class', ...row, name: row.name ?? 'Class' }
  }
  const [row] = await tx
    .select({
      id: ptSessions.id,
      startsAt: ptSessions.startsAt,
      lifecycle: ptSessions.lifecycle,
      mainInstructorId: ptSessions.instructorId,
      location: { id: locations.id, name: locations.name },
    })
    .from(ptSessions)
    .leftJoin(locations, eq(locations.id, ptSessions.locationId))
    .where(and(eq(ptSessions.tenantId, tenantId), eq(ptSessions.id, bk.ptSessionId!)))
    .limit(1)
  if (!row) throw new NotFoundError('pt_session_not_found')
  return { kind: 'pt', ...row, name: PT_SESSION_NAME }
}

/** The column's own default, for a studio whose policy row has not been seeded. */
const DEFAULT_WINDOW_MINUTES = 30

/**
 * The studio's Check-in Window, in minutes. A studio with no policy row gets
 * the same window a new row would, rather than a refusal at the door.
 */
export async function windowMinutes(tx: Tx | typeof db, tenantId: string): Promise<number> {
  const [row] = await tx
    .select({ minutes: globalPolicy.checkInOpensMinutesBefore })
    .from(globalPolicy)
    .where(eq(globalPolicy.tenantId, tenantId))
    .limit(1)
  return row?.minutes ?? DEFAULT_WINDOW_MINUTES
}

async function timezoneOf(tenantId: string): Promise<string> {
  const tenant = await loadTenantById(tenantId)
  if (!tenant) throw new NotFoundError('tenant_not_found')
  return tenant.timezone
}

/** "9:30am", in the studio's own time. */
const clockIn = (instant: Date, timezone: string) =>
  zoneFormat(timezone, 'en-US', { hour: 'numeric', minute: '2-digit', hour12: true })
    .format(instant)
    .replace(/\s+/g, '')
    .toLowerCase()

/**
 * The refusals every way in shares, in the order a person at the desk needs
 * them: is this a thing that can be checked in at all, is it yours to check in.
 * Checked in the service, not the route, so no future caller can skip them —
 * same shape as cancelClass.
 */
function refuseIneligible(bk: LockedBooking, ses: SessionFacts, source: CheckInSource, staffId: string): void {
  if (bk.state === 'cancelled') {
    throw new ConflictError('booking_cancelled', { message: 'This booking was cancelled.' })
  }
  if (ses.lifecycle !== 'active') {
    throw new ConflictError('session_cancelled', { message: `${ses.name} was cancelled.` })
  }
  if (source === 'instructor' && ses.mainInstructorId !== staffId) {
    throw new ForbiddenError('not_your_session', { message: 'This booking is for a session you are not teaching.' })
  }
}

/** Refuses unless the Check-in Window is open right now. */
async function refuseOutsideWindow(
  tx: Tx,
  tenantId: string,
  ses: SessionFacts,
  closesWithTheDay: boolean,
): Promise<void> {
  const [minutes, timezone] = await Promise.all([windowMinutes(tx, tenantId), timezoneOf(tenantId)])
  const now = clockNow()
  const state = checkInWindow({ now, startsAt: ses.startsAt, minutesBefore: minutes, timezone, closesWithTheDay })
  if (state === 'not_open') {
    const opensAt = checkInOpensAt(ses.startsAt, minutes)
    const sameDay = localDateOf(opensAt, timezone) === localDateOf(now, timezone)
    throw new AppError(422, 'check_in_not_open', {
      message: sameDay
        ? `Attendance for ${ses.name} opens at ${clockIn(opensAt, timezone)}.`
        : `This booking is for ${ses.name} on ${formatDayNamingYear(ses.startsAt, timezone, now)}, not today.`,
      opens_at: opensAt.toISOString(),
    })
  }
  if (state === 'closed') {
    throw new AppError(422, 'check_in_closed', {
      message: `This booking was for ${ses.name} on ${formatDayNamingYear(ses.startsAt, timezone, now)}. Mark it attended on that day's roster instead.`,
    })
  }
}

/** Writes the check-in. A booking already attended keeps its first row. */
async function writeCheckIn(tx: Tx, tenantId: string, bookingId: string, staffId: string, method: CheckInMethod) {
  await tx
    .insert(checkIns)
    .values({ tenantId, bookingId, checkedInByStaffId: staffId, method })
    .onConflictDoNothing()
  // Attendance implies they showed up — clear any prior no-show AND the forfeit
  // that came with it, or the member stays "forfeited" on a session they attended.
  await tx
    .update(bookings)
    .set({ checkInState: 'attended', state: 'confirmed', refundOutcome: 'n_a' })
    .where(and(eq(bookings.tenantId, tenantId), eq(bookings.id, bookingId)))
}

// ── Manual tick ───────────────────────────────────────────────────────────

export interface MarkAttendanceInput {
  bookingId: string
  staffId: string
  /** true → mark attended; false → undo back to pending. */
  attended: boolean
  /** Who is acting. Defaults to `admin` (the original caller). */
  source?: CheckInSource
}

export async function markAttendance(
  tenantId: string,
  input: MarkAttendanceInput,
): Promise<{ checkInState: 'attended' | 'pending' }> {
  const { bookingId, staffId, attended } = input
  const source: CheckInSource = input.source ?? 'admin'

  return db.transaction(async tx => {
    const bk = await lockBooking(tx, tenantId, { id: bookingId })
    const ses = await loadSession(tx, tenantId, bk, source, staffId)
    refuseIneligible(bk, ses, source, staffId)
    if (attended) {
      // The tick opens with the window and never closes: cleaning up a roster
      // after the class is what it is for. Taking a mark back waits for
      // neither: on a session still to come it can only be a mistake.
      await refuseOutsideWindow(tx, tenantId, ses, false)
      await writeCheckIn(tx, tenantId, bk.id, staffId, 'manual')
      return { checkInState: 'attended' }
    }

    // Undo: remove the check-in and reset to pending. A no-show taken back is
    // undone whole: the booking is held and undecided again, as one never
    // marked is, so no count reads it as a no-show and nothing as forfeited.
    // The credit it spent stays spent either way.
    await tx
      .delete(checkIns)
      .where(and(eq(checkIns.tenantId, tenantId), eq(checkIns.bookingId, bk.id)))
    await tx
      .update(bookings)
      .set(
        bk.state === 'no_show'
          ? { checkInState: 'pending', state: 'confirmed', refundOutcome: 'n_a' }
          : { checkInState: 'pending' },
      )
      .where(and(eq(bookings.tenantId, tenantId), eq(bookings.id, bk.id)))
    return { checkInState: 'pending' }
  })
}

/**
 * An upcoming session moved, inside the mover's transaction: when its check-in
 * is not open yet at the new time, the members already checked in for the old
 * one are booked and undecided again. They have not come to a session that has
 * not happened, and an attended booking can't be cancelled. Who had been checked
 * in goes to the audit log, since the `check_ins` rows do not stay.
 */
export async function resetEarlyCheckIns(
  tx: Tx,
  tenantId: string,
  session: { kind: 'class' | 'pt'; id: string; from: Date; to: Date },
  actorStaffId: string | undefined,
): Promise<void> {
  const minutes = await windowMinutes(tx, tenantId)
  if (clockNow() >= checkInOpensAt(session.to, minutes)) return
  // Every seat is locked, not only the marked ones: a check-in in flight for the
  // old time is waited for and taken back, and a later one finds the new time.
  const seats = await tx
    .select({ id: bookings.id, checkInState: bookings.checkInState })
    .from(bookings)
    .where(
      and(
        eq(bookings.tenantId, tenantId),
        eq(session.kind === 'class' ? bookings.classId : bookings.ptSessionId, session.id),
        eq(bookings.state, 'confirmed'),
      ),
    )
    .orderBy(bookings.id)
    .for('update')
  const marked = seats.filter(s => s.checkInState === 'attended').map(s => s.id)
  if (marked.length === 0) return

  const taken = await tx
    .delete(checkIns)
    .where(and(eq(checkIns.tenantId, tenantId), inArray(checkIns.bookingId, marked)))
    .returning()
  const takenOf = new Map(taken.map(c => [c.bookingId, c]))
  await tx
    .update(bookings)
    .set({ checkInState: 'pending' })
    .where(and(eq(bookings.tenantId, tenantId), inArray(bookings.id, marked)))
  await tx.insert(auditLog).values({
    tenantId,
    actorStaffId: actorStaffId ?? null,
    actorType: actorStaffId ? 'staff' : 'system',
    action: 'check_ins_reset',
    targetTable: session.kind === 'class' ? 'classes' : 'pt_sessions',
    targetId: session.id,
    payload: {
      from: session.from.toISOString(),
      to: session.to.toISOString(),
      check_ins: marked.map(id => ({
        booking_id: id,
        checked_in_at: takenOf.get(id)?.checkedInAt.toISOString() ?? null,
        checked_in_by_staff_id: takenOf.get(id)?.checkedInByStaffId ?? null,
        method: takenOf.get(id)?.method ?? null,
      })),
    },
  })
}

// ── Scan ──────────────────────────────────────────────────────────────────

export interface ScanCheckInInput {
  /** Exactly one: the token the member's QR encodes, or the code under it. */
  qrToken?: string
  code?: string
  staffId: string
  source: CheckInSource
}

export interface ScanCheckInResult {
  /** `already_checked_in` is a friendly no-op, never an error. */
  outcome: 'checked_in' | 'already_checked_in'
  bookingId: string
  method: CheckInMethod
  member: { id: string; name: string; photo_url: string | null }
  session: {
    kind: 'class' | 'pt'
    id: string
    name: string
    startsAt: Date
    location: { id: string; name: string } | null
  }
  message: string
  /** The package that paid, on the scan that marked them; null when none did. */
  package: RosterPackage | null
}

/** The package behind one booking, as the roster reads it (`./roster-member.ts`). */
async function paidWith(tx: Tx, tenantId: string, bookingId: string): Promise<RosterPackage | null> {
  const [row] = await tx
    .select({ package: rosterPackageColumns })
    .from(bookings)
    .leftJoin(clientPackages, rosterPackageJoins.clientPackages)
    .leftJoin(classPackages, rosterPackageJoins.classPackages)
    .leftJoin(ptPackages, rosterPackageJoins.ptPackages)
    .leftJoin(purchases, rosterPackageJoins.purchases)
    .where(and(eq(bookings.tenantId, tenantId), eq(bookings.id, bookingId)))
    .limit(1)
  return row ? rosterPackage(row.package, await timezoneOf(tenantId), clockNow()) : null
}

/** Codes are read aloud and typed; case and stray spaces are not meaningful. */
const normaliseBookingCode = (code: string) => code.trim().toUpperCase()

/**
 * A booking's QR or typed code, checked in. The code alone names the member
 * and the session (§11), so there is no "wrong session" to refuse.
 *
 * Idempotent: a second scan of the same booking answers `already_checked_in`,
 * writes nothing, and keeps the first scan's row as the record.
 *
 * A refusal of a booking that was found is kept for the member's own phone
 * (`./scan-refusal.ts`), and names them to staff who may know whose it is: an
 * Admin, or the session's Instructor.
 */
export async function scanCheckIn(tenantId: string, input: ScanCheckInInput): Promise<ScanCheckInResult> {
  const { staffId, source } = input
  const key =
    input.qrToken !== undefined
      ? { qrToken: input.qrToken.trim() }
      : input.code !== undefined
        ? { code: normaliseBookingCode(input.code) }
        : null
  if (!key) throw new BadRequestError('bad_request', { message: 'Scan a QR code or type a booking code.' })
  const method: CheckInMethod = 'qrToken' in key ? 'qr' : 'code'

  return db.transaction(async tx => {
    const bk = await lockBooking(tx, tenantId, key)
    const ses = await loadSession(tx, tenantId, bk, source, staffId)

    const [client] = await tx
      .select({ id: clients.id, name: clients.name, photoKey: clients.photoR2Key })
      .from(clients)
      .where(and(eq(clients.tenantId, tenantId), eq(clients.id, bk.clientId)))
      .limit(1)
    const member = { id: bk.clientId, name: client?.name ?? 'Member', photo_url: publicObjectUrl(client?.photoKey) }
    const session = { kind: ses.kind, id: ses.id, name: ses.name, startsAt: ses.startsAt, location: ses.location }

    const refused = (err: unknown): never => {
      if (err instanceof AppError) {
        recordScanRefusal(tenantId, bk.id, ses.lifecycle === 'active' ? err.code : 'session_cancelled')
        if (client?.name && (source === 'admin' || ses.mainInstructorId === staffId)) {
          err.details = { ...err.details, member: { name: client.name } }
        }
      }
      throw err
    }
    try {
      refuseIneligible(bk, ses, source, staffId)
    } catch (err) {
      refused(err)
    }

    if (bk.checkInState === 'attended') {
      return {
        outcome: 'already_checked_in',
        bookingId: bk.id,
        method,
        member,
        session,
        message: `${member.name} is already marked attended for ${ses.name}.`,
        package: null,
      }
    }

    await refuseOutsideWindow(tx, tenantId, ses, true).catch(refused)
    await writeCheckIn(tx, tenantId, bk.id, staffId, method)
    return {
      outcome: 'checked_in',
      bookingId: bk.id,
      method,
      member,
      session,
      message: `${member.name} is marked attended for ${ses.name}.`,
      package: await paidWith(tx, tenantId, bk.id),
    }
  })
}

// ── Today's sessions ──────────────────────────────────────────────────────

export interface CheckInRosterEntry {
  bookingId: string
  clientId: string
  name: string
  photoUrl: string | null
  code: string
  state: 'confirmed' | 'no_show'
  checkInState: 'pending' | 'attended' | 'no_show' | 'n_a'
  method: CheckInMethod | null
  checkedInAt: Date | null
  /** The seat a class booking holds (spec-waitlist.md §2); null on a PT booking. */
  seat: 'online' | 'buffer' | 'overbook' | null
  /** The booking came from the class's waitlist. */
  promotedFromWaitlist: boolean
  /** `classpass` for a ClassPass booking, which ClassPass paid for. */
  bookingSource: BookingSource
  /** The package that paid, as it stands now; null when none did. */
  package: RosterPackage | null
  /**
   * On a 2-on-1, the member whose package paid for this seat too
   * (`pt-sessions/schedule.ts` books the partner's with none of its own).
   */
  coveredBy: string | null
  /** How to reach them; null on an Instructor's desk, which is not given it. */
  contact: RosterContact | null
}

/** A member still waiting for a seat on a class, in queue order (spec-waitlist.md §10). */
export interface CheckInWaitingEntry {
  entryId: string
  clientId: string
  name: string
  position: number
}

export interface CheckInSession {
  kind: 'class' | 'pt'
  id: string
  name: string
  startsAt: Date
  endsAt: Date
  checkInOpensAt: Date
  location: { id: string; name: string } | null
  room: { id: string; name: string } | null
  instructor: { id: string; name: string } | null
  roster: CheckInRosterEntry[]
  /** The class's live waitlist, empty for a PT session or a class with no line. */
  waitlist: CheckInWaitingEntry[]
}

export interface CheckInDay {
  /** The studio's calendar day, `YYYY-MM-DD`. */
  date: string
  opensMinutesBefore: number
  sessions: CheckInSession[]
}

/**
 * Today's classes and PT sessions, each with its roster and check-in state —
 * what the front desk works from. "Today" is the studio's own day, plus the
 * sessions after midnight whose Check-in Window is already open: a scan or a
 * tick checks a member into a 00:05 class at 23:50, so the roster the desk
 * works from must carry it too.
 *
 * An Admin sees every Location (there are no per-location grants; see
 * CONTEXT.md § Admin), narrowed by `locationId` when the desk stands at one.
 * An Instructor sees only the sessions they teach. Cancelled sessions and
 * cancelled bookings are left out: nobody is arriving for them.
 */
export async function listCheckInDay(
  tenantId: string,
  input: { staffId: string; source: CheckInSource; locationId?: string; now?: Date; date?: string },
): Promise<CheckInDay> {
  const now = input.now ?? clockNow()
  const timezone = await timezoneOf(tenantId)
  const today = localDateOf(now, timezone)
  // A chosen day (`YYYY-MM-DD`, the studio's own) lists just that day; none is today.
  const date = input.date ?? today
  const dayStart = zonedInstant(date, '00:00', timezone)
  const dayEnd = zonedInstant(addDays(date, 1), '00:00', timezone)
  const minutes = await windowMinutes(db, tenantId)
  // Tomorrow's first sessions, once their Check-in Window is open: only on
  // today's desk. Another day's list is that day alone.
  const windowOpenUntil = date === today ? new Date(now.getTime() + minutes * 60_000) : dayStart
  const mine = input.source === 'instructor'

  const classRows = await db
    .select({
      id: classes.id,
      name: classTypes.name,
      startsAt: classes.startsAt,
      endsAt: classes.endsAt,
      locationId: locations.id,
      locationName: locations.name,
      roomId: rooms.id,
      roomName: rooms.name,
      instructorId: staffUsers.id,
      instructorName: staffUsers.name,
    })
    .from(classes)
    .leftJoin(classTypes, eq(classTypes.id, classes.classTypeId))
    .leftJoin(locations, eq(locations.id, classes.locationId))
    .leftJoin(rooms, eq(rooms.id, classes.roomId))
    .leftJoin(staffUsers, eq(staffUsers.id, classes.mainInstructorId))
    .where(
      and(
        eq(classes.tenantId, tenantId),
        eq(classes.lifecycle, 'active'),
        gte(classes.startsAt, dayStart),
        or(lt(classes.startsAt, dayEnd), lte(classes.startsAt, windowOpenUntil)),
        mine ? eq(classes.mainInstructorId, input.staffId) : undefined,
        input.locationId ? eq(classes.locationId, input.locationId) : undefined,
      ),
    )

  const ptRows = await db
    .select({
      id: ptSessions.id,
      startsAt: ptSessions.startsAt,
      endsAt: ptSessions.endsAt,
      locationId: locations.id,
      locationName: locations.name,
      roomId: rooms.id,
      roomName: rooms.name,
      instructorId: staffUsers.id,
      instructorName: staffUsers.name,
    })
    .from(ptSessions)
    .leftJoin(locations, eq(locations.id, ptSessions.locationId))
    .leftJoin(rooms, eq(rooms.id, ptSessions.roomId))
    .leftJoin(staffUsers, eq(staffUsers.id, ptSessions.instructorId))
    .where(
      and(
        eq(ptSessions.tenantId, tenantId),
        eq(ptSessions.lifecycle, 'active'),
        gte(ptSessions.startsAt, dayStart),
        or(lt(ptSessions.startsAt, dayEnd), lte(ptSessions.startsAt, windowOpenUntil)),
        mine ? eq(ptSessions.instructorId, input.staffId) : undefined,
        input.locationId ? eq(ptSessions.locationId, input.locationId) : undefined,
      ),
    )

  const classIds = classRows.map(r => r.id)
  const ptIds = ptRows.map(r => r.id)
  const rosterRows =
    classIds.length + ptIds.length === 0
      ? []
      : await db
          .select({
            bookingId: bookings.id,
            classId: bookings.classId,
            ptSessionId: bookings.ptSessionId,
            clientId: bookings.clientId,
            name: clients.name,
            photoKey: clients.photoR2Key,
            code: bookings.code,
            state: bookings.state,
            checkInState: bookings.checkInState,
            method: checkIns.method,
            checkedInAt: checkIns.checkedInAt,
            seat: bookings.seat,
            bookingSource: bookings.source,
            promotedEntryId: waitlistEntries.id,
            package: rosterPackageColumns,
            contact: rosterContactColumns,
          })
          .from(bookings)
          .innerJoin(clients, and(eq(clients.tenantId, bookings.tenantId), eq(clients.id, bookings.clientId)))
          .leftJoin(checkIns, eq(checkIns.bookingId, bookings.id))
          .leftJoin(clientPackages, rosterPackageJoins.clientPackages)
          .leftJoin(classPackages, rosterPackageJoins.classPackages)
          .leftJoin(ptPackages, rosterPackageJoins.ptPackages)
          .leftJoin(purchases, rosterPackageJoins.purchases)
          .leftJoin(
            waitlistEntries,
            and(eq(waitlistEntries.tenantId, bookings.tenantId), eq(waitlistEntries.bookingId, bookings.id)),
          )
          .where(
            and(
              eq(bookings.tenantId, tenantId),
              ne(bookings.state, 'cancelled'),
              or(
                classIds.length ? inArray(bookings.classId, classIds) : undefined,
                ptIds.length ? inArray(bookings.ptSessionId, ptIds) : undefined,
              ),
            ),
          )
          .orderBy(asc(clients.name))

  const coveredBy = (r: (typeof rosterRows)[number]): string | null =>
    r.ptSessionId && r.package.kind === null
      ? (rosterRows.find(o => o.ptSessionId === r.ptSessionId && o.package.kind !== null)?.name ?? null)
      : null

  const rosterOf = (sessionId: string): CheckInRosterEntry[] =>
    rosterRows
      .filter(r => r.classId === sessionId || r.ptSessionId === sessionId)
      .map(r => ({
        bookingId: r.bookingId,
        clientId: r.clientId,
        name: r.name,
        photoUrl: publicObjectUrl(r.photoKey),
        code: r.code,
        state: r.state as 'confirmed' | 'no_show',
        checkInState: r.checkInState,
        method: r.method,
        checkedInAt: r.checkedInAt,
        seat: r.classId ? r.seat : null,
        promotedFromWaitlist: r.promotedEntryId !== null,
        bookingSource: r.bookingSource,
        package: rosterPackage(r.package, timezone, now),
        coveredBy: coveredBy(r),
        contact: mine ? null : rosterContact(r.contact),
      }))

  // A line on a class that has started is expired (spec-waitlist.md §6), so a
  // class already under way shows none.
  const lines = await listForClasses(tenantId, classIds, now)
  const waitlistOf = (classId: string): CheckInWaitingEntry[] =>
    (lines.get(classId) ?? []).map(e => ({
      entryId: e.id,
      clientId: e.clientId,
      name: e.clientName || 'Member',
      position: e.position,
    }))

  const ref = (id: string | null, name: string | null) => (id && name ? { id, name } : null)
  const sessions: CheckInSession[] = [
    ...classRows.map(r => ({ kind: 'class' as const, ...r, name: r.name ?? 'Class' })),
    ...ptRows.map(r => ({ kind: 'pt' as const, ...r, name: PT_SESSION_NAME })),
  ]
    .map(r => ({
      kind: r.kind,
      id: r.id,
      name: r.name,
      startsAt: r.startsAt,
      endsAt: r.endsAt,
      checkInOpensAt: checkInOpensAt(r.startsAt, minutes),
      location: ref(r.locationId, r.locationName),
      room: ref(r.roomId, r.roomName),
      instructor: ref(r.instructorId, r.instructorName),
      roster: rosterOf(r.id),
      waitlist: r.kind === 'class' ? waitlistOf(r.id) : [],
    }))
    .sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime())

  return { date, opensMinutesBefore: minutes, sessions }
}
