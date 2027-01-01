import { and, eq, sql } from 'drizzle-orm'
import { db } from '../../db'
import { bookings, classes, classpassLocationMappings, classTypes, clients, waitlistEntries } from '../../db/schema'
import type { ClassPassEmailOutcome, ClassPassReviewReason } from '../../db/enums'
import { AppError, ConflictError, NotFoundError } from '../../shared/errors'
import { classPassBookClass } from '../bookings/book'
import { createClient } from '../clients/manage'
import { zonedInstant } from '../schedule/series-dates'
import { tenantTimezone } from '../tenants/tenants'
import { normaliseClassPassLocation } from './location-name'
import { isComplete, type ClassPassBookingFields } from './parse'

/**
 * Placing a ClassPass booking email: what the email says, which class
 * and member it means, and the ClassPass booking it makes.
 *
 * - The location goes through the studio's ClassPass location mapping.
 * - The class is the active one at that Location starting at the email's time,
 *   read in the studio's timezone. Two or more: the one whose Class Type name
 *   is ClassPass's class name, ignoring case.
 * - The member is found by email at this studio, or created with no phone and
 *   sent nothing.
 * - The booking is a ClassPass booking (`classPassBookClass`): an Online seat,
 *   else a Buffer seat, else the class is full and the member goes into its
 *   line as a ClassPass waiting entry (`waitlisted`). Never an Overbook seat,
 *   and nobody is emailed.
 *
 * What it can't place it books nothing for, and says why (`reason`), for
 * ClassPass review. Runs in the caller's Tenant transaction.
 */

export type PlacedBooking = {
  outcome: ClassPassEmailOutcome
  reason: ClassPassReviewReason | null
  fields: ClassPassBookingFields
  startsAt: Date | null
  clientId: string | null
  bookingId: string | null
}

type ClassMatch = { classId: string } | { reason: ClassPassReviewReason }

/** A class at a Location and start, as `pickClass` chooses among them. */
export type ClassAtTime = { id: string; lifecycle: string; typeName: string }

/** A wall-clock time on a date in a studio's zone, which is what an email names. */
type WallTime = { localDate: string; localTime: string; timezone: string }

/**
 * The class at `locationId` starting at that wall-clock time that ClassPass
 * means. Compared on the studio's local wall time, not an instant: the email
 * says "2:30 AM", and the class stored for it is at either occurrence when
 * daylight saving repeats that hour, or at the shifted time when it skips it.
 */
async function matchClass(tenantId: string, locationId: string, at: WallTime, className: string): Promise<ClassMatch> {
  const found = await db
    .select({ id: classes.id, lifecycle: classes.lifecycle, typeName: classTypes.name })
    .from(classes)
    .innerJoin(classTypes, eq(classTypes.id, classes.classTypeId))
    .where(
      and(
        eq(classes.tenantId, tenantId),
        eq(classes.locationId, locationId),
        sql`(${classes.startsAt} at time zone ${at.timezone}) = ${`${at.localDate} ${at.localTime}`}::timestamp`,
      ),
    )
  return pickClass(found, className)
}

/**
 * Which of the classes at one Location and start ClassPass's `className`
 * means: the one active class, or of several the one whose Class Type has that
 * name, ignoring case. The roster check chooses with it too.
 */
export function pickClass(found: ClassAtTime[], className: string): ClassMatch {
  const active = found.filter(c => c.lifecycle === 'active')
  if (active.length === 1) return { classId: active[0]!.id }
  if (active.length > 1) {
    const named = active.filter(c => c.typeName.trim().toLowerCase() === className.trim().toLowerCase())
    return named.length === 1 ? { classId: named[0]!.id } : { reason: 'ambiguous_class' }
  }
  return { reason: found.length > 0 ? 'class_cancelled' : 'no_class' }
}

/** The member with this email here, made when there is none; or why they can't be booked. */
async function memberFor(
  tenantId: string,
  name: string,
  email: string,
): Promise<{ clientId: string } | { reason: ClassPassReviewReason }> {
  const [existing] = await db
    .select({ id: clients.id, deletedAt: clients.deletedAt })
    .from(clients)
    .where(and(eq(clients.tenantId, tenantId), sql`lower(${clients.email}) = ${email}`))
    .limit(1)
  if (existing) return existing.deletedAt ? { reason: 'client_deleted' } : { clientId: existing.id }
  // ClassPass gives no phone, and has already confirmed the booking with them:
  // no invitation, no welcome.
  const created = await createClient({ tenantId, name, email, phone: '', phoneUnknown: true, sendInvite: false })
  return { clientId: created.id }
}

/** When the Admin's picked class starts: this studio's active class, or `class_not_found`. */
async function activeClassStart(tenantId: string, classId: string): Promise<Date> {
  const [cls] = await db
    .select({ startsAt: classes.startsAt })
    .from(classes)
    .where(and(eq(classes.tenantId, tenantId), eq(classes.id, classId), eq(classes.lifecycle, 'active')))
  if (!cls) throw new NotFoundError('class_not_found')
  return cls.startsAt
}

/** The class at the email's mapped Location and time, or why there is none. */
async function classFor(
  tenantId: string,
  fields: { locationName: string; className: string },
  at: WallTime,
): Promise<ClassMatch> {
  const [mapping] = await db
    .select({ locationId: classpassLocationMappings.locationId })
    .from(classpassLocationMappings)
    .where(
      and(
        eq(classpassLocationMappings.tenantId, tenantId),
        eq(classpassLocationMappings.locationName, normaliseClassPassLocation(fields.locationName)),
      ),
    )
  if (!mapping) return { reason: 'unmapped_location' }
  return matchClass(tenantId, mapping.locationId, at, fields.className)
}

/**
 * `fields` is what `parseClassPassBooking` read from the email.
 *
 * `classId` is a class an Admin picked in ClassPass review, booked in
 * place of the one the email's Location and time would match. Then a
 * reservation already booked here is refused `classpass_reservation_taken`
 * rather than taken as the same email again, and a class that is not this
 * studio's active one is refused `class_not_found`. The class gives the time
 * and place, so the email need only name the reservation and the member.
 * `staffId` is that Admin, named in the booking's Status history.
 */
export async function placeClassPassBooking(
  tenantId: string,
  fields: ClassPassBookingFields,
  options: { classId?: string; staffId?: string } = {},
): Promise<PlacedBooking> {
  const placed = { fields, startsAt: null as Date | null, clientId: null as string | null, bookingId: null as string | null }
  const review = (reason: ClassPassReviewReason) => ({ ...placed, outcome: 'review' as const, reason })
  const unparsed = { ...placed, outcome: 'unparsed' as const, reason: 'unparsed' as const }

  const { reservationId, memberName, memberEmail } = fields
  if (!reservationId || !memberName || !memberEmail) return unparsed

  // This reservation is already a booking here: the same booking forwarded twice.
  const [held] = await db
    .select({ id: bookings.id, clientId: bookings.clientId })
    .from(bookings)
    .where(and(eq(bookings.tenantId, tenantId), eq(bookings.classpassReservationId, reservationId)))
  if (held && options.classId) throw new ConflictError('classpass_reservation_taken', { booking_id: held.id })
  // ...or a ClassPass waiting entry in a full class's line, live or not: one
  // staff removed, or the member cancelled, is not queued again by a repeat of
  // its email, as a cancelled booking is not. An Admin's pick may queue it again.
  const entries = held
    ? []
    : await db
        .select({ id: waitlistEntries.id, clientId: waitlistEntries.clientId, status: waitlistEntries.status })
        .from(waitlistEntries)
        .where(and(eq(waitlistEntries.tenantId, tenantId), eq(waitlistEntries.classpassReservationId, reservationId)))
  const waiting = entries.find(e => e.status === 'waiting')
  const queued = waiting ?? entries[0]
  if (waiting && options.classId) throw new ConflictError('classpass_reservation_taken', { entry_id: waiting.id })

  let match: ClassMatch
  if (options.classId) {
    placed.startsAt = await activeClassStart(tenantId, options.classId)
    match = { classId: options.classId }
  } else {
    if (!isComplete(fields)) return unparsed
    const timezone = await tenantTimezone(tenantId)
    placed.startsAt = zonedInstant(fields.localDate, fields.localTime, timezone)
    if (held) return { ...placed, clientId: held.clientId, bookingId: held.id, outcome: 'noop', reason: null }
    if (queued) return { ...placed, clientId: queued.clientId, outcome: 'noop', reason: null }
    match = await classFor(tenantId, fields, { localDate: fields.localDate, localTime: fields.localTime, timezone })
  }
  if ('reason' in match) return review(match.reason)

  const who = await memberFor(tenantId, memberName, memberEmail)
  if ('reason' in who) return review(who.reason)
  placed.clientId = who.clientId

  let booked
  try {
    booked = await classPassBookClass(tenantId, {
      clientId: who.clientId,
      classId: match.classId,
      reservationId,
      actorStaffId: options.staffId,
    })
  } catch (err) {
    if (err instanceof AppError && err.code === 'already_booked') return review('already_booked')
    throw err
  }
  // A full class: the member waits in its line, for staff or a freed seat.
  if (booked.placed === 'waitlisted') return { ...placed, outcome: 'waitlisted', reason: null }
  placed.bookingId = booked.bookingId
  return { ...placed, outcome: 'imported', reason: null }
}
