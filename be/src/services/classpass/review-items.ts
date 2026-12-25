import { and, asc, count, eq, inArray, isNotNull, isNull, ne, or, sql } from 'drizzle-orm'
import { afterCommit, db } from '../../db'
import { classes, classpassInboundEmails, classpassLocationMappings, classpassSettings } from '../../db/schema'
import type { ClassPassEmailOutcome, ClassPassReviewReason } from '../../db/enums'
import { now as clockNow } from '../../lib/clock'
import { reportError } from '../../shared/logger'
import { zonedInstant } from '../schedule/series-dates'
import { tenantTimezone } from '../tenants/tenants'
import { placeClassPassBooking } from './import-booking'
import { normaliseClassPassLocation } from './location-name'
import { reviewLocations, showsAt } from './location-scope'
import { parseClassPassBooking } from './parse'

/**
 * The open items of ClassPass review, as the importer, the review and
 * the ClassPass location mappings all write them.
 *
 * An open item is a kept email with an outcome of `review` or `unparsed` and
 * no `resolved_at`. A dismissed one keeps that outcome with a `resolved_at`:
 * every other way an item closes changes its outcome.
 */

export const OPEN_OUTCOMES: ClassPassEmailOutcome[] = ['review', 'unparsed']

export const isOpen = and(inArray(classpassInboundEmails.outcome, OPEN_OUTCOMES), isNull(classpassInboundEmails.resolvedAt))

export const isDismissed = and(
  inArray(classpassInboundEmails.outcome, OPEN_OUTCOMES),
  isNotNull(classpassInboundEmails.resolvedAt),
)

/** How many items are open, or with `locationId` how many of them show there (`showsAt`). */
export async function countOpenReview(tenantId: string, locationId?: string): Promise<number> {
  const rows = await db
    .select({ locationName: classpassInboundEmails.locationName, n: count() })
    .from(classpassInboundEmails)
    .where(and(eq(classpassInboundEmails.tenantId, tenantId), isOpen))
    .groupBy(classpassInboundEmails.locationName)
  const locationOf = locationId && rows.length ? await reviewLocations(tenantId) : () => null
  return rows.filter(r => showsAt(locationOf(r.locationName), locationId)).reduce((sum, r) => sum + Number(r.n), 0)
}

/** What placing an email did, as its kept row records it. */
export type Placed = {
  outcome: ClassPassEmailOutcome
  reason: ClassPassReviewReason | null
  startsAt: Date | null
  clientId: string | null
  bookingId: string | null
}

/**
 * Runs `place` in a savepoint, so whatever it wrote is undone if it throws.
 * A throw is logged, and what the email becomes is `review` as `import_error`:
 * keeping an email never depends on placing it.
 */
export async function placeIsolated(
  place: () => Promise<Placed>,
  context: { tenantId: string; inboundEmailId: string },
): Promise<Placed> {
  try {
    return await db.transaction(() => place())
  } catch (err) {
    reportError(err, 'classpass inbound: placing failed; kept for review', { scope: 'classpass-import', ...context })
    return { outcome: 'review', reason: 'import_error', startsAt: null, clientId: null, bookingId: null }
  }
}

/**
 * Writes what placing an email did. Given `closedBy`, a review item that is no
 * longer for review (imported, or found already booked) is closed in that
 * staff member's name (null: nobody's, when no one is signed in).
 */
export async function recordPlaced(tenantId: string, id: string, placed: Placed, closedBy?: string | null): Promise<void> {
  const closed = closedBy !== undefined && !OPEN_OUTCOMES.includes(placed.outcome)
  const staffId = closedBy ?? null
  await db
    .update(classpassInboundEmails)
    .set({
      outcome: placed.outcome,
      reviewReason: placed.reason,
      startsAt: placed.startsAt,
      clientId: placed.clientId,
      bookingId: placed.bookingId,
      ...(closed ? { resolvedAt: new Date(), resolvedByStaffId: staffId } : {}),
    })
    .where(and(eq(classpassInboundEmails.tenantId, tenantId), eq(classpassInboundEmails.id, id)))
}

/**
 * Runs the import again on every open booking item whose ClassPass location
 * normalises to one of `names`, after its mapping changed. Each one that now
 * places is booked and closed in `staffId`'s name; the rest stay open with
 * their new reason. A booking kept while the import was off is left for the
 * Admin to decide on, and one whose reservation ClassPass has since cancelled
 * is closed, not booked. Returns the ids it re-ran, oldest first.
 *
 * `starts`, given when classes were created, narrows it to the items for one
 * of those starts.
 */
export async function rerunOpenReviewAt(
  tenantId: string,
  names: string[],
  staffId: string | null,
  starts?: ClassStart[],
): Promise<string[]> {
  const candidates = await db
    .select({
      id: classpassInboundEmails.id,
      locationName: classpassInboundEmails.locationName,
      startsAt: classpassInboundEmails.startsAt,
    })
    .from(classpassInboundEmails)
    .where(rerunnable(tenantId))
  const ids = candidates
    .filter(c => c.locationName && names.includes(normaliseClassPassLocation(c.locationName)))
    .filter(c => !starts || mayStartAt(c.startsAt, starts))
    .map(c => c.id)
  if (ids.length === 0) return []

  // Read again under the lock: another request may have closed one since.
  const locked = await db
    .select({
      id: classpassInboundEmails.id,
      text: classpassInboundEmails.text,
      html: classpassInboundEmails.html,
      reservationId: classpassInboundEmails.reservationId,
    })
    .from(classpassInboundEmails)
    .where(and(rerunnable(tenantId), inArray(classpassInboundEmails.id, ids)))
    .orderBy(asc(classpassInboundEmails.receivedAt), asc(classpassInboundEmails.id))
    .for('update')
  const items = starts ? locked.filter(o => namesStart(o, starts)) : locked
  const cancelled = await cancelledOnClassPass(
    tenantId,
    items.flatMap(o => (o.reservationId ? [o.reservationId] : [])),
  )

  for (const o of items) {
    if (o.reservationId && cancelled.has(o.reservationId)) {
      await closeCancelledReview(tenantId, o.reservationId)
      continue
    }
    await placeOpenItem(tenantId, o, staffId)
  }
  return items.map(o => o.id)
}

/** Runs the import on one open item the caller has locked: placed and closed in `staffId`'s name, or left open with its reason now. */
async function placeOpenItem(
  tenantId: string,
  item: { id: string; text: string | null; html: string | null },
  staffId: string | null,
): Promise<void> {
  const placed = await placeIsolated(() => placeClassPassBooking(tenantId, parseClassPassBooking(item)), {
    tenantId,
    inboundEmailId: item.id,
  })
  await recordPlaced(tenantId, item.id, placed, staffId)
}

/**
 * After a dismissed item is opened again, the import runs on it once more: a
 * class created, or a location mapped, while it was dismissed books it now, as
 * it would have had the item stayed open. Not while the import is off, not for
 * one kept because it was off (an Admin's to decide), and not once the time it
 * names has passed.
 */
export async function rerunRestored(tenantId: string, id: string, staffId: string): Promise<void> {
  const [item] = await db
    .select({
      id: classpassInboundEmails.id,
      text: classpassInboundEmails.text,
      html: classpassInboundEmails.html,
      startsAt: classpassInboundEmails.startsAt,
    })
    .from(classpassInboundEmails)
    .where(and(rerunnable(tenantId), eq(classpassInboundEmails.id, id)))
    .for('update')
  if (!item || !(await importIsOn(tenantId))) return
  // An item whose placing failed, or that couldn't be read then, has no stored start.
  const startsAt = item.startsAt ?? startNamed(item, await tenantTimezone(tenantId))
  if (startsAt && startsAt <= clockNow()) return
  await placeOpenItem(tenantId, item, staffId)
}

/** The start the email names, on the studio's clock; null when it can't be read. */
function startNamed(message: { text: string | null; html: string | null }, timezone: string): Date | null {
  try {
    const { localDate, localTime } = parseClassPassBooking(message)
    return localDate && localTime ? zonedInstant(localDate, localTime, timezone) : null
  } catch {
    return null
  }
}

/**
 * Holds the review items for a reservation, dismissed ones too, until the
 * caller's transaction ends. A cancellation takes it before looking for what to
 * cancel, as a restore, a re-run and an Admin's booking do before placing: the
 * one that comes second then sees what the first did.
 */
export async function lockReviewItemsFor(tenantId: string, reservationId: string): Promise<void> {
  await db
    .select({ id: classpassInboundEmails.id })
    .from(classpassInboundEmails)
    .where(
      and(
        eq(classpassInboundEmails.tenantId, tenantId),
        inArray(classpassInboundEmails.outcome, OPEN_OUTCOMES),
        eq(classpassInboundEmails.kind, 'booking'),
        eq(classpassInboundEmails.reservationId, reservationId),
      ),
    )
    .orderBy(asc(classpassInboundEmails.receivedAt), asc(classpassInboundEmails.id))
    .for('update')
}

const rerunnable = (tenantId: string) =>
  and(
    eq(classpassInboundEmails.tenantId, tenantId),
    isOpen,
    eq(classpassInboundEmails.kind, 'booking'),
    or(isNull(classpassInboundEmails.reviewReason), ne(classpassInboundEmails.reviewReason, 'import_off')),
  )

/** When a class starts: the instant, and `YYYY-MM-DD HH:MM:SS` on the studio's clock. */
type ClassStart = { startsAt: Date; wallTime: string }

/**
 * Whether an item's stored start is near enough to one of `starts` to read its
 * email. Deliberately wide: the stored instant can differ from the class's by
 * a daylight-saving shift, or by any zone change since. An item with no stored
 * start (its placing failed) is always read. `namesStart` then decides.
 */
const NEAR_MS = 27 * 60 * 60 * 1000
const mayStartAt = (stored: Date | null, starts: ClassStart[]) =>
  !stored || starts.some(s => Math.abs(s.startsAt.getTime() - stored.getTime()) <= NEAR_MS)

/** Whether the email names one of `starts` on the studio's clock, as the import matches a class. */
function namesStart(message: { text: string | null; html: string | null }, starts: ClassStart[]): boolean {
  try {
    const { localDate, localTime } = parseClassPassBooking(message)
    return !!localDate && !!localTime && starts.some(s => s.wallTime === `${localDate} ${localTime}:00`)
  } catch {
    // Unreadable: no class created can be the one it means.
    return false
  }
}

/** Which of these reservations ClassPass has cancelled: a trusted cancellation email for it was kept, whatever came of it. */
export async function cancelledOnClassPass(tenantId: string, reservationIds: string[]): Promise<Set<string>> {
  if (reservationIds.length === 0) return new Set()
  const rows = await db
    .select({ reservationId: classpassInboundEmails.reservationId })
    .from(classpassInboundEmails)
    .where(
      and(
        eq(classpassInboundEmails.tenantId, tenantId),
        eq(classpassInboundEmails.kind, 'cancellation'),
        ne(classpassInboundEmails.outcome, 'refused'),
        inArray(classpassInboundEmails.reservationId, reservationIds),
      ),
    )
  return new Set(rows.flatMap(r => (r.reservationId ? [r.reservationId] : [])))
}

/**
 * Closes the open booking items for a reservation the member cancelled on
 * ClassPass: `noop`, since the booking email changed nothing here, and
 * resolved by nobody. Returns whether there was one.
 */
export async function closeCancelledReview(tenantId: string, reservationId: string): Promise<boolean> {
  const closed = await db
    .update(classpassInboundEmails)
    .set({ outcome: 'noop', reviewReason: null, resolvedAt: new Date(), resolvedByStaffId: null })
    .where(
      and(
        eq(classpassInboundEmails.tenantId, tenantId),
        isOpen,
        eq(classpassInboundEmails.kind, 'booking'),
        eq(classpassInboundEmails.reservationId, reservationId),
      ),
    )
    .returning({ id: classpassInboundEmails.id })
  return closed.length > 0
}

async function importIsOn(tenantId: string): Promise<boolean> {
  const [settings] = await db
    .select({ enabled: classpassSettings.enabled })
    .from(classpassSettings)
    .where(eq(classpassSettings.tenantId, tenantId))
  return settings?.enabled ?? false
}

/**
 * Runs the import again on the open booking items these new classes could
 * place: those whose ClassPass location maps to a class's Location and that
 * name a class's start. Nothing while the import is off, when nothing is
 * booked without an Admin.
 */
async function rerunOpenReviewForClasses(tenantId: string, classIds: string[], staffId: string): Promise<void> {
  if (!(await importIsOn(tenantId))) return
  const timezone = await tenantTimezone(tenantId)
  const created = await db
    .select({
      locationId: classes.locationId,
      startsAt: classes.startsAt,
      wallTime: sql<string>`to_char(${classes.startsAt} at time zone ${timezone}, 'YYYY-MM-DD HH24:MI:SS')`,
    })
    .from(classes)
    .where(and(eq(classes.tenantId, tenantId), inArray(classes.id, classIds)))
  if (created.length === 0) return
  const names = await db
    .select({ name: classpassLocationMappings.locationName })
    .from(classpassLocationMappings)
    .where(
      and(
        eq(classpassLocationMappings.tenantId, tenantId),
        inArray(classpassLocationMappings.locationId, [...new Set(created.map(c => c.locationId))]),
      ),
    )
  if (names.length === 0) return
  await rerunOpenReviewAt(
    tenantId,
    names.map(n => n.name),
    staffId,
    created,
  )
}

/**
 * After classes are created, once the request has committed: the open
 * ClassPass review they could place is run again in the creator's name, once
 * for all the classes the request made. Never fails the class creation: a fault is
 * logged and the items stay open.
 */
export function rerunReviewAfterClassesCreated(tenantId: string, classIds: string[], staffId: string): void {
  if (classIds.length === 0) return
  afterCommit(async () => {
    try {
      await rerunOpenReviewForClasses(tenantId, classIds, staffId)
    } catch (err) {
      reportError(err, 'classpass review: re-run after a class was created failed', { scope: 'classpass-import', tenantId })
    }
  })
}
