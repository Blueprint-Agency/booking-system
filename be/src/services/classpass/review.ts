import { and, asc, desc, eq, inArray } from 'drizzle-orm'
import { db } from '../../db'
import { classpassInboundEmails, classpassLocationMappings, locations, staffUsers } from '../../db/schema'
import type { ClassPassEmailKind, ClassPassEmailOutcome, ClassPassReviewReason } from '../../db/enums'
import { BadRequestError, ConflictError, NotFoundError } from '../../shared/errors'
import { confirmClassPassBookings } from './bookings'
import { placeClassPassBooking } from './import-booking'
import { normaliseClassPassLocation } from './location-name'
import { reviewLocations, showsAt } from './location-scope'
import { mapClassPassLocationName, type ClassPassLocationMapping } from './locations'
import { parseClassPassBooking } from './parse'
import { cancelledOnClassPass, isDismissed, isOpen, OPEN_OUTCOMES, recordPlaced, rerunRestored } from './review-items'

/**
 * ClassPass review: the ClassPass emails the importer could not place,
 * open until an Admin closes each one.
 *
 * An open item is a kept email with an outcome of `review` or `unparsed` and
 * no `resolved_at`: a booking it could not place, one kept while the import
 * was off (`import_off`, a cancellation too), or one whose placing failed. An
 * Admin closes it by booking it into a class they pick (through the same
 * ClassPass booking path as the importer), by dismissing it, or by mapping its
 * location, which re-runs the import on every open item from that location.
 * Closing records who and when. A dismissed item can be restored, which opens
 * it again.
 */

export type ClassPassReviewItem = {
  id: string
  kind: ClassPassEmailKind
  receivedAt: Date
  subject: string
  outcome: ClassPassEmailOutcome
  reason: ClassPassReviewReason | null
  reservationId: string | null
  className: string | null
  locationName: string | null
  startsAt: Date | null
  memberName: string | null
  memberEmail: string | null
  text: string | null
  html: string | null
  bookingId: string | null
  resolvedAt: Date | null
  resolvedByStaffId: string | null
  /** The studio Location the item's ClassPass location maps to; null when it is unmapped. */
  mappedLocation: { id: string; name: string } | null
}

type ItemRow = Omit<ClassPassReviewItem, 'mappedLocation'>

/** Each item with the Location its ClassPass location name maps to, read once for them all. */
async function withMappedLocations(tenantId: string, rows: ItemRow[]): Promise<ClassPassReviewItem[]> {
  if (rows.length === 0) return []
  const mappings = await db
    .select({ name: classpassLocationMappings.locationName, id: locations.id, locationName: locations.name })
    .from(classpassLocationMappings)
    .innerJoin(
      locations,
      and(eq(locations.tenantId, classpassLocationMappings.tenantId), eq(locations.id, classpassLocationMappings.locationId)),
    )
    .where(eq(classpassLocationMappings.tenantId, tenantId))
  const byName = new Map(mappings.map(m => [m.name, { id: m.id, name: m.locationName }]))
  return rows.map(r => ({
    ...r,
    mappedLocation: (r.locationName && byName.get(normaliseClassPassLocation(r.locationName))) || null,
  }))
}

const columns = {
  id: classpassInboundEmails.id,
  kind: classpassInboundEmails.kind,
  receivedAt: classpassInboundEmails.receivedAt,
  subject: classpassInboundEmails.subject,
  outcome: classpassInboundEmails.outcome,
  reason: classpassInboundEmails.reviewReason,
  reservationId: classpassInboundEmails.reservationId,
  className: classpassInboundEmails.className,
  locationName: classpassInboundEmails.locationName,
  startsAt: classpassInboundEmails.startsAt,
  memberName: classpassInboundEmails.memberName,
  memberEmail: classpassInboundEmails.memberEmail,
  text: classpassInboundEmails.text,
  html: classpassInboundEmails.html,
  bookingId: classpassInboundEmails.bookingId,
  resolvedAt: classpassInboundEmails.resolvedAt,
  resolvedByStaffId: classpassInboundEmails.resolvedByStaffId,
}

/** Every open item, oldest first; with `locationId`, those that show at that location (`showsAt`). */
export async function listClassPassReview(tenantId: string, locationId?: string): Promise<ClassPassReviewItem[]> {
  const rows = await db
    .select(columns)
    .from(classpassInboundEmails)
    .where(and(eq(classpassInboundEmails.tenantId, tenantId), isOpen))
    .orderBy(asc(classpassInboundEmails.receivedAt), asc(classpassInboundEmails.id))
  const locationOf = await reviewLocations(tenantId)
  return withMappedLocations(
    tenantId,
    rows.filter(r => showsAt(locationOf(r.locationName), locationId)),
  )
}

export type DismissedClassPassReviewItem = ClassPassReviewItem & {
  /** The Admin who dismissed it; null when their account is gone. */
  dismissedBy: string | null
  /** The member has cancelled on ClassPass, so there is nothing to restore. */
  cancelledOnClassPass: boolean
}

/** One page of the dismissed items, latest dismissed first, narrowed to a location as the open list is. */
export async function listDismissedClassPassReview(
  tenantId: string,
  opts: { locationId?: string | undefined; page: number; pageSize: number },
): Promise<{ rows: DismissedClassPassReviewItem[]; total: number }> {
  // Which location an item is at needs its name normalised, so two light
  // columns are read for them all, and the emails only for the page asked for.
  const all = await db
    .select({ id: classpassInboundEmails.id, locationName: classpassInboundEmails.locationName })
    .from(classpassInboundEmails)
    .where(and(eq(classpassInboundEmails.tenantId, tenantId), isDismissed))
    .orderBy(desc(classpassInboundEmails.resolvedAt), asc(classpassInboundEmails.id))
  const locationOf = await reviewLocations(tenantId)
  const here = all.filter(r => showsAt(locationOf(r.locationName), opts.locationId)).map(r => r.id)
  const ids = here.slice((opts.page - 1) * opts.pageSize, opts.page * opts.pageSize)
  if (ids.length === 0) return { rows: [], total: here.length }

  const found = await db
    .select({ item: columns, dismissedBy: staffUsers.name })
    .from(classpassInboundEmails)
    .leftJoin(staffUsers, eq(staffUsers.id, classpassInboundEmails.resolvedByStaffId))
    .where(and(eq(classpassInboundEmails.tenantId, tenantId), inArray(classpassInboundEmails.id, ids)))
    .orderBy(desc(classpassInboundEmails.resolvedAt), asc(classpassInboundEmails.id))
  const cancelled = await cancelledOnClassPass(
    tenantId,
    found.flatMap(({ item }) => (item.kind === 'booking' && item.reservationId ? [item.reservationId] : [])),
  )
  const items = await withMappedLocations(
    tenantId,
    found.map(f => f.item),
  )
  return {
    rows: items.map((item, i) => ({
      ...item,
      dismissedBy: found[i]!.dismissedBy,
      cancelledOnClassPass: item.kind === 'booking' && item.reservationId !== null && cancelled.has(item.reservationId),
    })),
    total: here.length,
  }
}

async function readItem(tenantId: string, id: string): Promise<ClassPassReviewItem> {
  const [row] = await db
    .select(columns)
    .from(classpassInboundEmails)
    .where(and(eq(classpassInboundEmails.tenantId, tenantId), eq(classpassInboundEmails.id, id)))
  if (!row) throw new NotFoundError('classpass_review_not_found')
  const [item] = await withMappedLocations(tenantId, [row])
  return item!
}

/** The open item, locked so two Admins cannot both close it; refused when it is not open. */
async function lockOpenItem(tenantId: string, id: string) {
  const [row] = await db
    .select({
      id: classpassInboundEmails.id,
      kind: classpassInboundEmails.kind,
      outcome: classpassInboundEmails.outcome,
      resolvedAt: classpassInboundEmails.resolvedAt,
      text: classpassInboundEmails.text,
      html: classpassInboundEmails.html,
      locationName: classpassInboundEmails.locationName,
    })
    .from(classpassInboundEmails)
    .where(and(eq(classpassInboundEmails.tenantId, tenantId), eq(classpassInboundEmails.id, id)))
    .for('update')
  if (!row) throw new NotFoundError('classpass_review_not_found')
  if (row.resolvedAt || !OPEN_OUTCOMES.includes(row.outcome)) throw new ConflictError('classpass_review_resolved')
  return row
}

/**
 * Books the item's member into the class the Admin picked, as a ClassPass
 * booking with the email's reservation ID; a full class puts them in its line
 * as a ClassPass waiting entry instead, and the item closes `waitlisted`. Booking needs only what the class
 * does not give: the reservation ID and the member's name and email; the time
 * and location are the class's. The member is found by email or created, as
 * the importer does. Refused when the item is not a booking
 * (`classpass_review_not_booking`), the email did not name the reservation and
 * the member (`classpass_review_incomplete`), the reservation is already a
 * booking here (`classpass_reservation_taken`), the member is already on the
 * class (`already_booked`), their record was removed
 * (`classpass_client_deleted`), or the class is not this studio's active one
 * (`class_not_found`).
 */
export async function bookClassPassReviewItem(
  tenantId: string,
  id: string,
  classId: string,
  staffId: string,
): Promise<ClassPassReviewItem> {
  const item = await lockOpenItem(tenantId, id)
  if (item.kind !== 'booking') throw new BadRequestError('classpass_review_not_booking')
  const placed = await placeClassPassBooking(tenantId, parseClassPassBooking(item), { classId, staffId })
  if (placed.outcome === 'unparsed') throw new BadRequestError('classpass_review_incomplete')
  if (placed.outcome === 'review') {
    throw placed.reason === 'already_booked'
      ? new ConflictError('already_booked')
      : new ConflictError('classpass_client_deleted')
  }
  // A full class puts the member in its line (`waitlisted`), which closes the
  // item as a booking does.
  await recordPlaced(tenantId, id, placed, staffId)
  // The Admin chose this class for this member: they have seen the booking, so it is never New.
  if (placed.outcome === 'imported' && placed.bookingId) {
    await confirmClassPassBookings(tenantId, [placed.bookingId], staffId)
  }
  return readItem(tenantId, id)
}

/** Closes the item and books nothing. */
export async function dismissClassPassReviewItem(tenantId: string, id: string, staffId: string): Promise<ClassPassReviewItem> {
  await lockOpenItem(tenantId, id)
  await db
    .update(classpassInboundEmails)
    .set({ resolvedAt: new Date(), resolvedByStaffId: staffId })
    .where(and(eq(classpassInboundEmails.tenantId, tenantId), eq(classpassInboundEmails.id, id)))
  return readItem(tenantId, id)
}

/**
 * Undoes a dismissal: the item is open again, and the import runs on it once
 * more (`rerunRestored`), so a class that matches it by now is booked at once.
 * Returns what became of it. Refused when it was not dismissed
 * (`classpass_review_not_dismissed`), or the member has cancelled the
 * reservation on ClassPass (`classpass_review_cancelled`).
 */
export async function restoreClassPassReviewItem(tenantId: string, id: string, staffId: string): Promise<ClassPassReviewItem> {
  const [row] = await db
    .select({
      kind: classpassInboundEmails.kind,
      outcome: classpassInboundEmails.outcome,
      resolvedAt: classpassInboundEmails.resolvedAt,
      reservationId: classpassInboundEmails.reservationId,
    })
    .from(classpassInboundEmails)
    .where(and(eq(classpassInboundEmails.tenantId, tenantId), eq(classpassInboundEmails.id, id)))
    .for('update')
  if (!row) throw new NotFoundError('classpass_review_not_found')
  if (!row.resolvedAt || !OPEN_OUTCOMES.includes(row.outcome)) throw new ConflictError('classpass_review_not_dismissed')
  if (row.kind === 'booking' && row.reservationId && (await cancelledOnClassPass(tenantId, [row.reservationId])).size > 0) {
    throw new ConflictError('classpass_review_cancelled')
  }
  await db
    .update(classpassInboundEmails)
    .set({ resolvedAt: null, resolvedByStaffId: null })
    .where(and(eq(classpassInboundEmails.tenantId, tenantId), eq(classpassInboundEmails.id, id)))
  await rerunRestored(tenantId, id, staffId)
  return readItem(tenantId, id)
}

/**
 * Maps the item's location, as ClassPass wrote it, to one of the studio's
 * Locations (`mapClassPassLocationName`: a mapping already there to that same
 * Location is used as it is), which runs the import again on every open item
 * from that location. Returns the mapping and what became of each item it
 * re-ran.
 */
export async function mapClassPassReviewLocation(
  tenantId: string,
  id: string,
  locationId: string,
  staffId: string,
): Promise<{ mapping: ClassPassLocationMapping; items: ClassPassReviewItem[] }> {
  const item = await lockOpenItem(tenantId, id)
  if (!item.locationName) throw new BadRequestError('classpass_review_incomplete')
  const { mapping, rerun } = await mapClassPassLocationName(tenantId, { locationName: item.locationName, locationId }, staffId)
  const items = rerun.length
    ? await db
        .select(columns)
        .from(classpassInboundEmails)
        .where(and(eq(classpassInboundEmails.tenantId, tenantId), inArray(classpassInboundEmails.id, rerun)))
        .orderBy(asc(classpassInboundEmails.receivedAt), asc(classpassInboundEmails.id))
    : []
  return { mapping, items: await withMappedLocations(tenantId, items) }
}
