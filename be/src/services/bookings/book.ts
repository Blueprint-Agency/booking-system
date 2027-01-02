/**
 * Class booking: capacity check + credit deduct in a single transaction.
 * See be-client.md §4a.
 *
 * A member (`bookClass`) and staff booking a member (`staffBookClass`) are the
 * same booking; they differ in which seat they may take, which is `./seats`
 * (spec-waitlist.md §2), and in that only staff may book a class that has
 * started.
 *
 * Which package pays is `services/packages/selection` — a pure module, so the
 * Location, ordering and prospective-expiry rules are testable without a
 * database. This file loads rows, locks them, and writes what it is told.
 *
 * Concurrency: the class row is locked FOR UPDATE so concurrent bookings for the
 * same class serialise (capacity + double-book checks are race-safe); the
 * client's package rows are locked too so a double-click can't double-debit —
 * and so a Dormant package has exactly one writer at Activation.
 */
import { and, eq, gte, inArray, isNull, lte, or, sql, type SQL } from 'drizzle-orm'
import { afterCommit, db } from '../../db'
import { classes } from '../../db/schema/schedule'
import { bookings, waitlistEntries } from '../../db/schema/bookings'
import { clients } from '../../db/schema/identity'
import { purchases } from '../../db/schema/ledger'
import { classPackages, clientPackages } from '../../db/schema/packages'
import { classTypes, locations } from '../../db/schema/catalog'
import type { BookingSeat } from '../../db/enums'
import { generateBookingCodes } from './qr'
import { countSeats, SEAT_HOLDING_STATES, seatFor, type SeatRole } from './seats'
import type { Tx } from '../schedule/roster'
import { debitCredits, lockPackages, withPackageHolds } from '../packages/ledger'
import { activatePackage, sweepExpired } from '../packages/activation'
import { isActivated, isDormant } from '../packages/validity'
import {
  classifyPackages,
  refusalOf,
  selectPackage,
  type CandidatePackage,
  type SelectionRefusal,
} from '../packages/selection'
import { lineState, settleWaitingOnBooking, waitingLine } from '../waitlist/line'
import { clashError, lockMemberTime, memberClash, type HeldWindow } from './member-time'
import { byBooker, recordBooked } from './status-history'
import { readClassRule } from '../schedule/package-rules'
import type { PackageRuleMode } from '../../db/enums'
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from '../../shared/errors'
import { now as clockNow } from '../../lib/clock'
import { isUniqueViolation } from '../../db/unique-violation'
import { sendClassBookingEmail } from '../notifications/send-booking-email'
import { assertMemberMayBook } from '../clients/booking-ban'

export interface BookClassInput {
  clientId: string
  classId: string
  /**
   * The package the member picked on the Book sheet — the one piece of client
   * input selection accepts. Absent, the Default payer pays (be/docs/adr/0010).
   */
  clientPackageId?: string | null
}

/** The package that paid for a booking, named for the member or staff who made it. */
export interface PaidWith {
  id: string
  name: string
  kind: CandidateKind
}

export interface BookClassResult {
  bookingId: string
  qrToken: string
  code: string
  seat: BookingSeat
  /** The package that paid; null on a ClassPass booking, which ClassPass paid for. */
  paidWith: PaidWith | null
}

/** A member booking themselves: an online seat or nothing. */
export async function bookClass(
  tenantId: string,
  input: BookClassInput,
): Promise<BookClassResult> {
  return bookIntoClass(tenantId, { ...input, role: 'member', overbook: false })
}

export interface StaffBookClassInput {
  clientId: string
  classId: string
  role: Exclude<SeatRole, 'member'>
  /** The staff member booking. An instructor may only book onto a class they teach. */
  actorStaffId: string
  /** Admin only: take an overbook seat when online and buffer are full. Ignored for instructors. */
  overbook?: boolean
  /**
   * Staff's "Book anyway": book the member although they already hold a
   * booking at an overlapping time, having been shown it (`time_clash`).
   */
  allowClash?: boolean
  /**
   * The package staff picked for the member, as the member would on the Book
   * sheet: refused with its own reason unless it is Eligible. Absent,
   * the Default payer pays.
   */
  clientPackageId?: string | null
}

/**
 * Staff booking a member onto a class (spec-waitlist.md §7): a free online
 * seat, else a buffer seat, else an overbook seat for an admin who asked
 * (`seatFor`). Everything else — package selection
 * (staff's pick or the Default payer), the debit, Activation, the QR code — is
 * the member's booking, unchanged.
 *
 * Unlike a member, staff may still add someone once the class has started or
 * ended. Then a package that was valid at the class's start may pay though it
 * has expired since, after every one still in use; a Dormant one is Activated as
 * of now and not as of the class. The member is not checked in by it and is sent
 * no email.
 */
export async function staffBookClass(
  tenantId: string,
  input: StaffBookClassInput,
): Promise<BookClassResult> {
  return bookIntoClass(tenantId, {
    clientId: input.clientId,
    classId: input.classId,
    role: input.role,
    overbook: input.overbook ?? false,
    allowClash: input.allowClash ?? false,
    actorStaffId: input.actorStaffId,
    clientPackageId: input.clientPackageId ?? null,
  })
}

async function bookIntoClass(
  tenantId: string,
  input: BookClassInput & { role: SeatRole; overbook: boolean; allowClash?: boolean; actorStaffId?: string },
): Promise<BookClassResult> {
  const { clientId, classId } = input

  // One instant for the whole booking: the started check, the expiry sweep,
  // selection and the Activation stamp all agree on what "now" is.
  const now = clockNow()

  const { booking, started } = await db.transaction(async tx => {
    // 1. Lock the class row so capacity is evaluated race-free.
    const cls = await lockClass(tx, tenantId, classId)

    if (!cls || cls.lifecycle !== 'active') throw new NotFoundError('class_not_found')
    assertStaffReaches(cls, input.role, input.actorStaffId)
    // Only a member is too late. Staff record who came to a class at any time
    // after it, however long ago it ended.
    const started = cls.startsAt <= now
    if (started && input.role === 'member') throw new BadRequestError('class_already_started')

    // A member booked by staff must be one of this studio's members. RLS would
    // refuse the insert anyway; this makes it a 404 rather than a 500.
    if (input.role !== 'member') await assertStudioMember(tx, tenantId, clientId)
    // A Booking ban stops the member, not the studio booking them.
    else await assertMemberMayBook(tx, tenantId, clientId, now)

    // 2. Already booked? (one booking holding a seat per client per class.) A
    // no-show is paid for and keeps its seat: someone who came after all is that
    // booking undone, not a second one.
    const held = await holdsSeat(tx, tenantId, clientId, classId)
    if (held) throw new ConflictError(held === 'no_show' && input.role !== 'member' ? 'already_no_show' : 'already_booked')

    // 3. Which seat — counted under the class lock, decided by the seat rules.
    const counts = await countSeats(tx, tenantId, classId)
    const decision = seatFor(counts, cls, input.role, input.overbook)
    if (!decision.ok) {
      // The waitlist fields let the caller offer the queue instead. A member
      // learns only whether it is open; its length and cap are for staff.
      const line = await lineState(tx, tenantId, cls, now)
      throw new ConflictError(
        'class_full',
        input.role === 'member'
          ? { waitlist_open: line.open }
          : { waitlist_open: line.open, waiting: line.waiting, capacity_waitlist: cls.capacityWaitlist },
      )
    }

    // 4–5. Pay and book.
    const paid = await payAndBook(tx, tenantId, cls, {
      clientId,
      seat: decision.seat,
      clientPackageId: input.clientPackageId ?? null,
      // A member is never let through a clash; staff only once they were warned.
      allowClash: input.role !== 'member' && (input.allowClash ?? false),
      expiredSincePays: started && input.role !== 'member',
      now,
      by: input.role === 'member' ? 'member' : { staffId: input.actorStaffId! },
    })
    if (!paid.ok) throw await refusalError(tx, tenantId, clientId, paid)

    // Booked by hand while waiting in the line: the place in it is spent. A
    // class that has started is past its line, which the expiry sweep marks
    // `expired` (spec-waitlist.md §6).
    if (!started) {
      await settleWaitingOnBooking(tx, tenantId, {
        classId,
        clientId,
        by: input.role === 'member' ? 'client' : input.actorStaffId!,
        now,
      })
    }

    return { booking: paid.booking, started }
  })

  // NTF-08: once the request's transaction has committed (`afterCommit`), so
  // the class lock is not held across the send and a mail fault cannot undo a
  // seat that is already the member's. A waitlist promotion books through
  // `payAndBook` and sends its own email (../waitlist/promote.ts). Nobody is
  // told "you're booked" for a class that has already started.
  if (!started) afterCommit(() => sendClassBookingEmail(tenantId, booking.bookingId))
  return booking
}

export interface ClassPassBookClassInput {
  clientId: string
  classId: string
  /** ClassPass's reservation ID: one booking per reservation in a studio. */
  reservationId: string
  /** The Admin who placed it from ClassPass review; absent for the import, which placed it itself. */
  actorStaffId?: string
}

/**
 * What a ClassPass booking became: a seat (`booked`, with the booking), or a
 * ClassPass waiting entry in the full class's line (`waitlisted`).
 */
export type ClassPassBookResult =
  | ({ placed: 'booked' } & BookClassResult)
  | { placed: 'waitlisted'; entryId: string; position: number }

/**
 * A ClassPass booking: a seat ClassPass already sold the member, so it
 * is recorded rather than asked for. The same booking as any other — the class
 * lock, the seat count, the roster — with the ClassPass payer in `payAndBook`:
 *
 * - no package pays and no credit is spent;
 * - seats go in the staff order, Online → Buffer, and past both it never takes
 *   an Overbook seat: the member goes into the class's line as a ClassPass
 *   waiting entry (`waitlisted`), whatever the line's own rules say — the
 *   studio switch, the Cancellation Window, the line's size, a package or a
 *   clash. ClassPass already promised the member a spot, so staff decide;
 * - a class that has started still takes it (the email can arrive late), and a
 *   clashing booking of the member's does not stop it;
 * - it withdraws the member's waiting Waitlist entry for the class, as their
 *   own booking does, and sends the member nothing.
 *
 * A reservation ID the studio already holds as a booking or a live ClassPass
 * waiting entry is `classpass_reservation_taken`, decided by the unique
 * indexes. Inside a Tenant context `db.transaction` is a savepoint, so that
 * refusal leaves the caller's transaction usable.
 */
export async function classPassBookClass(tenantId: string, input: ClassPassBookClassInput): Promise<ClassPassBookResult> {
  const now = clockNow()
  try {
    return await db.transaction(async (tx): Promise<ClassPassBookResult> => {
      const cls = await lockClass(tx, tenantId, input.classId)
      if (!cls || cls.lifecycle !== 'active') throw new NotFoundError('class_not_found')
      await assertStudioMember(tx, tenantId, input.clientId)
      if (await holdsSeat(tx, tenantId, input.clientId, input.classId)) throw new ConflictError('already_booked')

      // Staff's order without the overbook seat: Online, then Buffer.
      const decision = seatFor(await countSeats(tx, tenantId, input.classId), cls, 'admin', false)
      if (!decision.ok) return { placed: 'waitlisted', ...(await waitClassPass(tx, tenantId, cls.id, input, now)) }

      const paid = await payAndBook(tx, tenantId, cls, {
        clientId: input.clientId,
        seat: decision.seat,
        clientPackageId: null,
        classPass: { reservationId: input.reservationId },
        allowClash: true,
        now,
        by: input.actorStaffId ? { staffId: input.actorStaffId } : 'system',
      })
      if (!paid.ok) throw new Error('invariant: the ClassPass payer never refuses')

      // Booked while waiting in the line: the place in it is spent, as when the
      // member books the class themselves. A class that has started is past its
      // line, which the expiry sweep marks `expired` (spec-waitlist.md §6).
      if (cls.startsAt > now) {
        await settleWaitingOnBooking(tx, tenantId, {
          classId: input.classId,
          clientId: input.clientId,
          by: 'client',
          now,
        })
      }

      return { placed: 'booked', ...paid.booking }
    })
  } catch (err) {
    if (
      isUniqueViolation(err, 'bookings_classpass_reservation_unique') ||
      isUniqueViolation(err, 'waitlist_entries_classpass_reservation_unique')
    ) {
      throw new ConflictError('classpass_reservation_taken')
    }
    throw err
  }
}

/**
 * Seats a ClassPass waiting entry on the class it waits on, which the caller
 * has locked: a ClassPass booking with the entry's reservation ID — no package,
 * no credits, never confirmed by an Admin yet, so New on the ClassPass page —
 * and a clash never stops it, as on import. Null, writing nothing, when the
 * reservation is already a booking here.
 */
export async function bookClassPassEntry(
  tx: Tx,
  tenantId: string,
  cls: LockedClass,
  entry: { clientId: string; reservationId: string },
  seat: BookingSeat,
  now: Date,
  /** The staff member who added them to the class; `system` when a freed seat did. */
  by: { staffId: string } | 'system' = 'system',
): Promise<BookClassResult | null> {
  const [taken] = await tx
    .select({ id: bookings.id })
    .from(bookings)
    .where(and(eq(bookings.tenantId, tenantId), eq(bookings.classpassReservationId, entry.reservationId)))
    .limit(1)
  if (taken) return null
  const paid = await payAndBook(tx, tenantId, cls, {
    clientId: entry.clientId,
    seat,
    clientPackageId: null,
    classPass: { reservationId: entry.reservationId },
    allowClash: true,
    now,
    by,
  })
  if (!paid.ok) throw new Error('invariant: the ClassPass payer never refuses')
  return paid.booking
}

/**
 * Puts a ClassPass booking that found the class full into its line, at the
 * back. A member already waiting there by their own join keeps their place, and
 * the place becomes the ClassPass reservation's; one already waiting for
 * another ClassPass reservation on this class is `already_booked`.
 */
async function waitClassPass(
  tx: Tx,
  tenantId: string,
  classId: string,
  input: ClassPassBookClassInput,
  now: Date,
): Promise<{ entryId: string; position: number }> {
  const [own] = await tx
    .select({ id: waitlistEntries.id, classpassReservationId: waitlistEntries.classpassReservationId })
    .from(waitlistEntries)
    .where(
      and(
        eq(waitlistEntries.tenantId, tenantId),
        eq(waitlistEntries.classId, classId),
        eq(waitlistEntries.clientId, input.clientId),
        eq(waitlistEntries.status, 'waiting'),
      ),
    )
    .for('update')
    .limit(1)
  let entryId: string
  if (own) {
    if (own.classpassReservationId) throw new ConflictError('already_booked')
    await tx
      .update(waitlistEntries)
      .set({ classpassReservationId: input.reservationId })
      .where(and(eq(waitlistEntries.tenantId, tenantId), eq(waitlistEntries.id, own.id)))
    entryId = own.id
  } else {
    const [entry] = await tx
      .insert(waitlistEntries)
      // `clock_timestamp()`, as a member's join: the line is in arrival order.
      .values({
        tenantId,
        clientId: input.clientId,
        classId,
        status: 'waiting',
        joinedAt: sql`clock_timestamp()`,
        classpassReservationId: input.reservationId,
      })
      .returning({ id: waitlistEntries.id })
    entryId = entry!.id
  }
  // A class that has started has no live line: the entry is past it, and the
  // expiry sweep marks it `expired` (spec-waitlist.md §6).
  const line = await waitingLine(tx, tenantId, classId, now)
  return { entryId, position: line.findIndex(e => e.id === entryId) + 1 || line.length + 1 }
}

/** An instructor reaches their own classes only — the same rule as check-in. */
export function assertStaffReaches(cls: { mainInstructorId: string }, role: SeatRole, actorStaffId?: string) {
  if (role === 'instructor' && cls.mainInstructorId !== actorStaffId) {
    throw new ForbiddenError('not_your_session', { message: 'This class is not one you are teaching.' })
  }
}

/** The member staff act for is one of this studio's, not deleted: `client_not_found` otherwise. */
async function assertStudioMember(reader: Tx | typeof db, tenantId: string, clientId: string) {
  const [client] = await reader
    .select({ id: clients.id })
    .from(clients)
    .where(and(eq(clients.tenantId, tenantId), eq(clients.id, clientId), isNull(clients.deletedAt)))
    .limit(1)
  if (!client) throw new NotFoundError('client_not_found')
}

/** The class row a booking reads, as `lockClass` returns it. */
export interface LockedClass {
  id: string
  locationId: string
  startsAt: Date
  endsAt: Date
  capacityOnline: number
  capacityBuffer: number
  capacityWaitlist: number
  creditCost: number
  lifecycle: string
  mainInstructorId: string
  /** The class's Package rule mode; its list is read by `readClassRule` when it has one. */
  packageRuleMode: PackageRuleMode
  /** The Entity of the class's Class Type: which packages can pay for a seat on it. */
  entityId: string | null
}

/**
 * Lock a class row `FOR UPDATE` and read what booking needs. Every writer of a
 * class's seats or line — booking, cancel, the waitlist — takes this lock first,
 * so they serialise per class.
 */
export async function lockClass(tx: Tx, tenantId: string, classId: string): Promise<LockedClass | undefined> {
  const [cls] = await tx
    .select({
      id: classes.id,
      locationId: classes.locationId,
      startsAt: classes.startsAt,
      endsAt: classes.endsAt,
      capacityOnline: classes.capacityOnline,
      capacityBuffer: classes.capacityBuffer,
      capacityWaitlist: classes.capacityWaitlist,
      creditCost: classes.creditCost,
      lifecycle: classes.lifecycle,
      mainInstructorId: classes.mainInstructorId,
      packageRuleMode: classes.packageRuleMode,
      entityId: classTypes.entityId as SQL<string | null>,
    })
    .from(classes)
    .innerJoin(classTypes, and(eq(classTypes.tenantId, classes.tenantId), eq(classTypes.id, classes.classTypeId)))
    .where(and(eq(classes.tenantId, tenantId), eq(classes.id, classId)))
    // Only the class row: its Class Type is read, not locked, or every booking
    // of one type would queue behind the one before it.
    .for('update', { of: classes })
    .limit(1)
  return cls
}

/**
 * The state of the booking the member already holds on the class, one per member
 * per class, or null. A no-show is one, before the class starts too: staff may
 * mark it at any time.
 */
export async function holdsSeat(
  tx: Tx,
  tenantId: string,
  clientId: string,
  classId: string,
): Promise<(typeof SEAT_HOLDING_STATES)[number] | null> {
  const rows = await tx
    .select({ state: bookings.state })
    .from(bookings)
    .where(
      and(
        eq(bookings.tenantId, tenantId),
        eq(bookings.clientId, clientId),
        eq(bookings.classId, classId),
        inArray(bookings.state, SEAT_HOLDING_STATES),
      ),
    )
  return SEAT_HOLDING_STATES.find(s => rows.some(r => r.state === s)) ?? null
}

type CandidateKind = CandidatePackage['kind']

const KIND_NAME: Record<CandidateKind, string> = {
  credit_bundle: 'Credit bundle',
  unlimited: 'Unlimited',
  pt: 'PT package',
}

/** A package as a member reads it: its catalogue name, or its kind when it has none. */
export function packageDisplayName(kind: CandidateKind, catalogueName: string | null): string {
  return catalogueName ?? KIND_NAME[kind]
}

/** `paid_with` as the member's and the staff booking responses both carry it. */
export function serializePaidWith(p: PaidWith | null) {
  return p && { client_package_id: p.id, name: p.name, kind: p.kind }
}

interface CandidateOptions {
  lock?: boolean
  /**
   * Also read the packages that were valid at this instant and have expired by
   * `now`, which the ledger has switched off. Never a Voided one.
   */
  expiredSince?: { startsAt: Date; now: Date }
}

/**
 * The member's packages that could pay for a class, as selection reads them,
 * with the catalogue name the Book sheet and staff are shown. Pass `lock` when
 * about to spend one: the rows are then held before whether each is being
 * refunded is read.
 */
export function candidatePackages(
  reader: Tx | typeof db,
  tenantId: string,
  clientId: string,
  opts: CandidateOptions = {},
) {
  return candidatePackagesOf(reader, tenantId, [clientId], opts)
}

/** `candidatePackages` of several members in one read, each row saying whose it is. */
async function candidatePackagesOf(
  reader: Tx | typeof db,
  tenantId: string,
  clientIds: readonly string[],
  opts: CandidateOptions = {},
) {
  const since = opts.expiredSince
  // Held in a statement of its own first: one that waited for a row would still
  // read its Purchase as it stood before, and miss a Void made meanwhile.
  if (since && opts.lock) await lockPackages(reader as Tx, tenantId, { clientIds })
  const query = reader
    .select({
      id: clientPackages.id,
      clientId: clientPackages.clientId,
      kind: clientPackages.kind,
      sourceClassPackageId: clientPackages.sourceClassPackageId,
      // A held package belongs to the Entity of the catalogue package it was
      // bought as. None where it has no source: it is then in no Entity.
      entityId: classPackages.entityId,
      creditsOrSessionsRemaining: clientPackages.creditsOrSessionsRemaining,
      expiresAt: clientPackages.expiresAt,
      locationId: clientPackages.locationId,
      durationMonths: clientPackages.durationMonths,
      validityDays: clientPackages.validityDays,
      crossLocationPaidSgd: clientPackages.crossLocationPaidSgd,
      purchasedAt: clientPackages.purchasedAt,
      catalogueName: classPackages.name,
    })
    .from(clientPackages)
    .leftJoin(classPackages, eq(classPackages.id, clientPackages.sourceClassPackageId))
    .leftJoin(purchases, and(eq(purchases.tenantId, clientPackages.tenantId), eq(purchases.id, clientPackages.purchaseId)))
    .where(
      and(
        // The credit-isolation rule, at the one place credits are chosen to be
        // spent: a plan sold by another studio is not a candidate here.
        eq(clientPackages.tenantId, tenantId),
        inArray(clientPackages.clientId, [...clientIds]),
        or(
          eq(clientPackages.active, true),
          since &&
            and(
              lte(clientPackages.expiresAt, since.now),
              gte(clientPackages.expiresAt, since.startsAt),
              sql`${purchases.status} is distinct from 'refunded'`,
            ),
        ),
      ),
    )
  // Postgres refuses to lock the nullable side of the outer join.
  const rows = opts.lock ? await query.for('update', { of: clientPackages }) : await query
  return withPackageHolds(reader, tenantId, rows)
}

export type PayAndBookResult =
  | { ok: true; booking: BookClassResult }
  | { ok: false; refusal: SelectionRefusal }
  | { ok: false; refusal: 'time_clash'; clash: HeldWindow }

/** The 409 a refused `payAndBook` becomes for a caller booking by hand. */
export async function refusalError(
  reader: Tx | typeof db,
  tenantId: string,
  clientId: string,
  paid: Extract<PayAndBookResult, { ok: false }>,
) {
  return 'clash' in paid ? clashError(reader, tenantId, clientId, paid.clash) : new ConflictError(paid.refusal)
}

/**
 * Pay for a seat on a class the caller has locked, and insert the booking:
 * package selection, the debit, Activation, the QR code. The one booking path —
 * a member, staff and a waitlist promotion all come through here, so a promoted
 * booking is paid for exactly as if the member had booked it by hand.
 *
 * The member must be free for the class's whole time (./member-time): a
 * booking at an overlapping time refuses it `time_clash` unless staff allowed it.
 *
 * A package that cannot pay, or a clash, is returned, not thrown, so a
 * promotion can skip to the next member in line inside the same transaction.
 * Nothing has been written by then except the expiry sweep, which is the
 * nightly job's own write early.
 */
export async function payAndBook(
  tx: Tx,
  tenantId: string,
  cls: LockedClass,
  input: {
    clientId: string
    seat: BookingSeat
    /** The member's or staff's pick; null where nobody picked, and the Default payer pays. */
    clientPackageId: string | null
    /**
     * The ClassPass payer: ClassPass paid for this seat. No package is
     * chosen, nothing is debited, and the booking records its source and
     * ClassPass's reservation ID. `clientPackageId` is ignored.
     */
    classPass?: { reservationId: string }
    /** Staff were shown the member's clash and booked anyway. */
    allowClash?: boolean
    /** Staff are adding to a class that has started: a package expired since may pay. */
    expiredSincePays?: boolean
    now: Date
    /** Who booked, for the Credit movement and the Status history: a staff member's id, or no one (the member, or a waitlist promotion). */
    by: { staffId: string } | 'member' | 'system'
  },
): Promise<PayAndBookResult> {
  const { clientId, now } = input

  // One body, one class at a time. Held from here to commit, so a second
  // booking for this member made at the same moment sees this one.
  await lockMemberTime(tx, tenantId, [clientId])
  if (!input.allowClash) {
    const clash = await memberClash(
      tx,
      tenantId,
      clientId,
      { startsAt: cls.startsAt, endsAt: cls.endsAt },
      { kind: 'class', id: cls.id },
    )
    if (clash) return { ok: false, refusal: 'time_clash', clash }
  }

  if (input.classPass) {
    const { qrToken, code } = generateBookingCodes()
    const [row] = await tx
      .insert(bookings)
      .values({
        tenantId,
        clientId,
        kind: 'class',
        classId: cls.id,
        clientPackageId: null,
        state: 'confirmed',
        seat: input.seat,
        // Zero, not null: the roster and the cancel preview read "nothing spent".
        creditsOrSessionsUsed: 0,
        source: 'classpass',
        classpassReservationId: input.classPass.reservationId,
        qrToken,
        code,
      })
      .returning({ id: bookings.id })
    await recordBooked(tx, tenantId, row!.id, byBooker(input.by))
    return { ok: true, booking: { bookingId: row!.id, qrToken, code, seat: input.seat, paidWith: null } }
  }

  // Pick a package to pay with (lock the client's rows).
  // A package whose expiry has passed since the nightly sweep still says
  // `active`. Sweep the member's own rows first so the rows read below are the
  // ones the cron would leave — the same flip it does, a day early.
  await sweepExpired(tx, tenantId, clientId, now)
  const pkgs = await candidatePackages(tx, tenantId, clientId, {
    lock: true,
    expiredSince: input.expiredSincePays ? { startsAt: cls.startsAt, now } : undefined,
  })

  const choice = selectPackage({
    packages: pkgs,
    classLocationId: cls.locationId,
    classStartsAt: cls.startsAt,
    creditCost: cls.creditCost,
    classEntityId: cls.entityId,
    rule: await readClassRule(tx, tenantId, cls),
    clientPackageId: input.clientPackageId,
    expiredSincePays: input.expiredSincePays,
    now,
  })
  if (!choice.ok) {
    // Another member's package, a PT package, or one already spent: not one of
    // this member's to pay with, whatever id the client sent.
    if (choice.refusal === 'client_package_not_found') throw new NotFoundError('client_package_not_found')
    return { ok: false, refusal: choice.refusal }
  }

  const { clientPackageId, creditsUsed } = choice
  const payer = pkgs.find(p => p.id === clientPackageId)!

  // Activation (§3): the first confirmed class booking a Dormant package pays
  // for starts its clock, stamped here because this transaction already holds
  // the row locked — one writer, no race. One-way: no cancellation un-stamps it.
  // Other packages of the Family may be running beside it (ADR 0010).
  if (choice.activateUntil) {
    await activatePackage(tx, tenantId, clientPackageId, choice.activateUntil)
  }

  // Create the booking.
  const { qrToken, code } = generateBookingCodes()
  const [row] = await tx
    .insert(bookings)
    .values({
      tenantId,
      clientId,
      kind: 'class',
      classId: cls.id,
      clientPackageId,
      state: 'confirmed',
      seat: input.seat,
      creditsOrSessionsUsed: creditsUsed,
      qrToken,
      code,
    })
    .returning({ id: bookings.id })
  await recordBooked(tx, tenantId, row!.id, byBooker(input.by))

  // Paid after the booking exists, so the debit's Credit movement can name it;
  // an overdraw refused here rolls the booking back with it.
  if (creditsUsed > 0) {
    // The ledger re-derives `active` — a bundle spent to exactly zero stops
    // being a booking candidate immediately, not at the nightly sweep.
    await debitCredits(tx, {
      tenantId,
      clientId,
      clientPackageId,
      amount: creditsUsed,
      reason: 'class_booking_debit',
      cause: 'booked',
      bookingId: row!.id,
      ...(typeof input.by === 'string' ? { actor: input.by } : { actor: 'staff', actedByStaffId: input.by.staffId }),
      // See ledger.ts — a class debit is on its booking, not in the audit rows.
      audit: false,
      // Read by `candidatePackages` with the rows held; selection refused it otherwise.
      refundRead: true,
    })
  }

  return {
    ok: true,
    booking: {
      bookingId: row!.id,
      qrToken,
      code,
      seat: input.seat,
      paidWith: { id: payer.id, name: packageDisplayName(payer.kind, payer.catalogueName), kind: payer.kind },
    },
  }
}

/** One of the member's class packages, read against one class for the Book sheet. */
export interface MemberPackageForClass {
  id: string
  name: string
  kind: CandidateKind
  /** Started. False means Dormant. */
  running: boolean
  /** Credits left; null on an Unlimited Plan. */
  remaining: number | null
  /** Past only on a package that has expired since a class staff are adding to. */
  expiresAt: Date | null
  /** Dormant only: the end date picking it for this class would stamp. */
  activationEndIfPicked: Date | null
  /** Home Location of an Unlimited Plan, for "Covers {Location} only". */
  location: { id: string; name: string } | null
  eligible: boolean
  reason: SelectionRefusal | null
}

/**
 * Every live class package the member holds, each Eligible for this class or
 * with the reason it is not, in default order — so the first Eligible row IS
 * the Default payer the Book sheet pre-selects. Read-only: no sweep, no lock.
 * Null when the class is not bookable.
 */
export async function memberPackagesForClass(
  tenantId: string,
  clientId: string,
  classId: string,
): Promise<MemberPackagesForClass | null> {
  const cls = await readBookableClass(tenantId, classId)
  if (!cls) return null
  return (await classifyMembersForClass(tenantId, [clientId], cls, { expiredSincePays: false }, clockNow())).get(clientId)!
}

/**
 * The same read for staff about to book a member — what the roster's
 * package select lists. A member of another studio is `client_not_found`, and
 * an instructor reads only a class they teach, as they book only onto one.
 */
export async function staffPackagesForClass(
  tenantId: string,
  input: Omit<StaffBookClassInput, 'overbook' | 'clientPackageId'>,
): Promise<MemberPackagesForClass> {
  const cls = await readBookableClass(tenantId, input.classId)
  if (!cls) throw new NotFoundError('class_not_found')
  assertStaffReaches(cls, input.role, input.actorStaffId)
  await assertStudioMember(db, tenantId, input.clientId)
  return (await classifyMembersForStaff(tenantId, [input.clientId], cls)).get(input.clientId)!
}

export interface MemberPackagesForClass {
  packages: MemberPackageForClass[]
  /** The first Eligible package — what pays when nobody picks. */
  defaultPayerId: string | null
  /** With nothing Eligible, what a booking would be refused with; null otherwise. */
  refusal: SelectionRefusal | null
  /**
   * Whether the member holds any live package, one that pays for no class at all
   * (a PT package, another Entity's) included: `packages` leaves those out.
   */
  holdsAny: boolean
}

type BookableClass = NonNullable<Awaited<ReturnType<typeof readBookableClass>>>

/** A class as the package reads need it; null unless it is still running. */
export async function readBookableClass(tenantId: string, classId: string) {
  const [cls] = await db
    .select({
      id: classes.id,
      locationId: classes.locationId,
      startsAt: classes.startsAt,
      creditCost: classes.creditCost,
      lifecycle: classes.lifecycle,
      packageRuleMode: classes.packageRuleMode,
      mainInstructorId: classes.mainInstructorId,
      entityId: classTypes.entityId as SQL<string | null>,
    })
    .from(classes)
    .innerJoin(classTypes, and(eq(classTypes.tenantId, classes.tenantId), eq(classTypes.id, classes.classTypeId)))
    .where(and(eq(classes.tenantId, tenantId), eq(classes.id, classId)))
    .limit(1)
  return cls && cls.lifecycle === 'active' ? cls : null
}

/**
 * What staff adding each member would be paid by: on a class that has started,
 * a package expired since as well, as `staffBookClass` takes it.
 */
export function classifyMembersForStaff(
  tenantId: string,
  clientIds: readonly string[],
  cls: BookableClass,
): Promise<Map<string, MemberPackagesForClass>> {
  const now = clockNow()
  return classifyMembersForClass(tenantId, clientIds, cls, { expiredSincePays: cls.startsAt <= now }, now)
}

/** The same read for several members at once, in as many queries as for one. Every id given has an answer. */
async function classifyMembersForClass(
  tenantId: string,
  clientIds: readonly string[],
  cls: BookableClass,
  { expiredSincePays }: { expiredSincePays: boolean },
  now: Date,
): Promise<Map<string, MemberPackagesForClass>> {
  const pkgs = await candidatePackagesOf(db, tenantId, clientIds, {
    expiredSince: expiredSincePays ? { startsAt: cls.startsAt, now } : undefined,
  })
  const locationIds = [...new Set(pkgs.flatMap(p => (p.locationId ? [p.locationId] : [])))]
  const locationNames = new Map(
    locationIds.length === 0
      ? []
      : (
          await db
            .select({ id: locations.id, name: locations.name })
            .from(locations)
            .where(and(eq(locations.tenantId, tenantId), inArray(locations.id, locationIds)))
        ).map(l => [l.id, l.name] as const),
  )

  const rule = await readClassRule(db, tenantId, cls)
  const forMember = (held: typeof pkgs): MemberPackagesForClass => {
    const classified = classifyPackages({
      packages: held,
      classLocationId: cls.locationId,
      classStartsAt: cls.startsAt,
      creditCost: cls.creditCost,
      classEntityId: cls.entityId,
      rule,
      expiredSincePays,
      now,
    })
    const packages = classified.map(({ pkg, running, reason, activateUntil }) => {
      const p = held.find(x => x.id === pkg.id)!
      return {
        id: p.id,
        name: packageDisplayName(p.kind, p.catalogueName),
        kind: p.kind,
        running,
        remaining: p.kind === 'unlimited' ? null : p.creditsOrSessionsRemaining,
        expiresAt: p.expiresAt,
        activationEndIfPicked: activateUntil,
        location: p.locationId ? { id: p.locationId, name: locationNames.get(p.locationId) ?? 'another studio' } : null,
        eligible: reason === null,
        reason,
      }
    })
    const defaultPayerId = packages.find(p => p.eligible)?.id ?? null
    return {
      packages,
      defaultPayerId,
      refusal: defaultPayerId ? null : refusalOf(classified),
      holdsAny: held.some(p => isDormant(p) || isActivated(p, now)),
    }
  }
  return new Map(clientIds.map(id => [id, forMember(pkgs.filter(p => p.clientId === id))]))
}

/** One classified package as the member's Book sheet and the staff roster both read it. */
export function serializeMemberPackageForClass(p: MemberPackageForClass) {
  return {
    id: p.id,
    name: p.name,
    kind: p.kind,
    running: p.running,
    remaining: p.remaining,
    expires_at: p.expiresAt?.toISOString() ?? null,
    activation_end_if_picked: p.activationEndIfPicked?.toISOString() ?? null,
    location: p.location,
    eligible: p.eligible,
    reason: p.reason,
  }
}
