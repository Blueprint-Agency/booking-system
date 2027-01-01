/**
 * Delivery for what staff did to a member's booking, money or account: one
 * booking cancelled, a class, private session or workshop moved, a refund, a
 * PayNow payment not found, a complimentary package removed, a changed email.
 * The words are `./email-copy.ts`; here are the reads and the sends.
 *
 * **Nothing here can throw.** Each runs AFTER the act it announces has
 * committed (`afterCommit`), so nothing here may undo or fail that work. A
 * send fault is a failed `email_log` row (`./send.ts`), and a failed read is
 * reported (shared/logger.ts) rather than thrown.
 */
import { and, asc, eq, gt, inArray, isNull, ne, or } from 'drizzle-orm'
import { db } from '../../db'
import { bookings, waitlistEntries } from '../../db/schema/bookings'
import { classes, corporateRequests, ptSessions, workshopDays, workshops, workshopTierDays } from '../../db/schema/schedule'
import { classTypes, locations } from '../../db/schema/catalog'
import { clients, staffUsers } from '../../db/schema/identity'
import { purchases, stripePayments } from '../../db/schema/ledger'
import { paynowPayments } from '../../db/schema/paynow'
import { clientPackages } from '../../db/schema/packages'
import type { RefundOutcome } from '../../db/enums'
import { packageEndedBy } from '../bookings/refund-outcome'
import { now as clockNow } from '../../lib/clock'
import { NotFoundError } from '../../shared/errors'
import { reportError } from '../../shared/logger'
import { toCents, toSgd } from '../../shared/money'
import { partsReturnedCents } from '../billing/part-refunds'
import { paymentsForPurchase } from '../billing/purchases'
import { CLASSPASS_CANCEL_LINE, studioCancelLine } from './booking-email'
import { sendTemplatedEmail } from './send'
import { clientUrl, sessionTimeFormat } from './send-booking-email'
import { sendPtSessionApprovedEmail } from './send-pt-request-email'
import { amountPaid } from './purchase-email'

/**
 * A staff member (admin or instructor) cancelled one member's booking
 * (`services/bookings/cancel.ts`, source `admin` or `instructor`). The member
 * is told the studio did it, and whether what the booking used came back,
 * whichever the staff member chose.
 */
export async function sendStudioCancelledBookingEmail(
  tenantId: string,
  input: { bookingId: string; refundOutcome: RefundOutcome },
): Promise<void> {
  try {
    const [row] = await db
      .select({
        kind: bookings.kind,
        source: bookings.source,
        used: bookings.creditsOrSessionsUsed,
        cancelledAt: bookings.cancelledAt,
        packageExpiresAt: clientPackages.expiresAt,
        clientId: clients.id,
        clientName: clients.name,
        clientEmail: clients.email,
        className: classTypes.name,
        classStartsAt: classes.startsAt,
        ptStartsAt: ptSessions.startsAt,
        ptInstructorName: staffUsers.name,
      })
      .from(bookings)
      .innerJoin(clients, and(eq(clients.tenantId, bookings.tenantId), eq(clients.id, bookings.clientId)))
      .leftJoin(clientPackages, and(eq(clientPackages.tenantId, bookings.tenantId), eq(clientPackages.id, bookings.clientPackageId)))
      .leftJoin(classes, eq(classes.id, bookings.classId))
      .leftJoin(classTypes, eq(classTypes.id, classes.classTypeId))
      .leftJoin(ptSessions, eq(ptSessions.id, bookings.ptSessionId))
      .leftJoin(staffUsers, eq(staffUsers.id, ptSessions.instructorId))
      .where(and(eq(bookings.tenantId, tenantId), eq(bookings.id, input.bookingId)))
      .limit(1)
    if (!row) throw new NotFoundError('booking_not_found', { bookingId: input.bookingId })
    if (row.kind !== 'class' && row.kind !== 'pt') return

    const isClass = row.kind === 'class'
    const startsAt = isClass ? row.classStartsAt : row.ptStartsAt
    await sendTemplatedEmail({
      tenantId,
      slug: 'booking_cancelled_by_studio',
      recipient: { email: row.clientEmail, userId: row.clientId, userKind: 'client' },
      variables: {
        client_name: row.clientName,
        kind: row.kind,
        title: isClass ? (row.className ?? 'Your class') : row.ptInstructorName || 'your instructor',
        date: startsAt ? (await sessionTimeFormat(tenantId)).format(startsAt) : '',
        refund_line:
          row.source === 'classpass'
            ? CLASSPASS_CANCEL_LINE
            : studioCancelLine(
                row.kind,
                input.refundOutcome,
                row.used ?? 0,
                isClass && packageEndedBy(row.packageExpiresAt, row.cancelledAt),
              ),
      },
    })
  } catch (err) {
    reportError(err, 'staff cancel email failed', { scope: 'booking-email', tenantId, bookingId: input.bookingId })
  }
}

/* ── Something booked moved ────────────────────────────────────────────── */

/** When and where something booked was, before or after an edit. */
interface TimeAndPlace {
  startsAt: Date
  locationId: string
}

/** A class as it stood before an edit: its time and place, the confirmed bookings on it and the places in its waitlist. */
export interface ClassBefore extends TimeAndPlace {
  bookingIds: readonly string[]
  waitlistEntryIds: readonly string[]
}

async function locationNames(tenantId: string, ids: readonly string[]): Promise<(id: string) => string> {
  const rows = await db
    .select({ id: locations.id, name: locations.name })
    .from(locations)
    .where(and(eq(locations.tenantId, tenantId), inArray(locations.id, [...new Set(ids)])))
  return id => rows.find(r => r.id === id)?.name ?? 'the studio'
}

const sameTimeAndPlace = (a: TimeAndPlace, b: TimeAndPlace) =>
  a.startsAt.getTime() === b.startsAt.getTime() && a.locationId === b.locationId

/** The move as the emails state it; `was_when` and `was_where` are empty where it did not move. */
async function movedVariables(tenantId: string, was: TimeAndPlace, now: TimeAndPlace) {
  const when = await sessionTimeFormat(tenantId)
  const where = await locationNames(tenantId, [was.locationId, now.locationId])
  return {
    when: when.format(now.startsAt),
    was_when: was.startsAt.getTime() === now.startsAt.getTime() ? '' : when.format(was.startsAt),
    where: where(now.locationId),
    was_where: was.locationId === now.locationId ? '' : where(was.locationId),
  }
}

/**
 * What a moved class means for cancelling it. A new start time makes the
 * booking free to cancel until the class starts (`bookings.class_moved_at`); a
 * new Location alone does not. A new Location after an earlier new time leaves
 * the booking free, so it is not told the usual rules apply.
 */
function movedClassCancelLine(classMovedAt: Date | null, startMoved: boolean): string {
  if (!classMovedAt) return 'The usual cancellation rules apply.'
  return startMoved ? 'The time changed, so you can cancel free until the class starts.' : ''
}

/**
 * An admin moved a class to another time or Location
 * (`services/schedule/classes.ts:updateClass`): every member holding a
 * confirmed booking on it before the edit, and still holding it, is told, once
 * each. One the same edit promoted from the waitlist is not: their promotion
 * email gives the time and place as they now are, the only ones they were booked
 * for. Everyone who was in its waitlist and still is gets the same email, saying
 * they may leave the line: a spot that opens would book them into the new time.
 * One the studio has blocked or removed since they joined is not told: the line
 * passes them over. A ClassPass booking's or waiting entry's member is not told: they are
 * ClassPass's, as on a waitlist promotion. An edit that moved
 * nothing a member sees (the room, the capacity, the instructor) sends
 * nothing. One member's failure does not stop the rest.
 */
export async function sendClassChangedEmails(tenantId: string, classId: string, before: ClassBefore): Promise<void> {
  if (before.bookingIds.length + before.waitlistEntryIds.length === 0) return
  let shared
  try {
    const [cls] = await db
      .select({ name: classTypes.name, startsAt: classes.startsAt, locationId: classes.locationId })
      .from(classes)
      .innerJoin(classTypes, eq(classTypes.id, classes.classTypeId))
      .where(and(eq(classes.tenantId, tenantId), eq(classes.id, classId)))
      .limit(1)
    if (!cls) throw new NotFoundError('class_not_found', { classId })
    if (sameTimeAndPlace(before, cls)) return

    const booked = await db
      .select({ clientId: clients.id, name: clients.name, email: clients.email, classMovedAt: bookings.classMovedAt })
      .from(bookings)
      .innerJoin(clients, and(eq(clients.tenantId, bookings.tenantId), eq(clients.id, bookings.clientId)))
      .where(
        and(
          eq(bookings.tenantId, tenantId),
          eq(bookings.classId, classId),
          inArray(bookings.id, [...before.bookingIds]),
          eq(bookings.state, 'confirmed'),
          ne(bookings.source, 'classpass'),
        ),
      )
    const waiting = await db
      .select({ clientId: clients.id, name: clients.name, email: clients.email })
      .from(waitlistEntries)
      .innerJoin(clients, and(eq(clients.tenantId, waitlistEntries.tenantId), eq(clients.id, waitlistEntries.clientId)))
      .where(
        and(
          eq(waitlistEntries.tenantId, tenantId),
          eq(waitlistEntries.classId, classId),
          inArray(waitlistEntries.id, [...before.waitlistEntryIds]),
          eq(waitlistEntries.status, 'waiting'),
          isNull(waitlistEntries.classpassReservationId),
          // Blocked since they joined: they can't sign in to leave the line, nor
          // be booked from it (`blockedMember`).
          eq(clients.status, 'active'),
          isNull(clients.deletedAt),
        ),
      )
    const isBooked = new Set(booked.map(m => m.clientId))
    const members = [
      ...booked.map(m => ({ ...m, waiting: false })),
      ...waiting.filter(m => !isBooked.has(m.clientId)).map(m => ({ ...m, classMovedAt: null, waiting: true })),
    ]
    shared = { members, variables: { title: cls.name, ...(await movedVariables(tenantId, before, cls)) } }
  } catch (err) {
    reportError(err, 'class changed email failed', { scope: 'booking-email', tenantId, classId })
    return
  }
  for (const m of shared.members) {
    try {
      await sendTemplatedEmail({
        tenantId,
        slug: 'class_changed',
        recipient: { email: m.email, userId: m.clientId, userKind: 'client' },
        variables: {
          client_name: m.name,
          ...shared.variables,
          cancel_line: m.waiting ? '' : movedClassCancelLine(m.classMovedAt, shared.variables.was_when !== ''),
          waiting: m.waiting ? 'yes' : '',
        },
      })
    } catch (err) {
      reportError(err, 'class changed email failed', { scope: 'booking-email', tenantId, classId, clientId: m.clientId })
    }
  }
}

/** A private session as it stood before an edit: its time and place, and who held a seat. */
export interface PtSessionBefore extends TimeAndPlace {
  seats: readonly { bookingId: string; clientId: string }[]
}

/**
 * Staff edited a scheduled private session
 * (`services/pt-sessions/schedule.ts:updatePtSession`). Each member gets at
 * most one email: a partner who joined, the confirmation; one who left, that
 * the studio cancelled their place; and everyone who stayed, the move, when
 * the time or the Location changed. An edit that did none of these sends
 * nothing, and nor does one to a session that had already started, unless it
 * is moved to a time still to come: staff are correcting the record of what the
 * members were there for.
 */
export async function sendPtSessionEditedEmails(tenantId: string, ptSessionId: string, before: PtSessionBefore): Promise<void> {
  try {
    const [session] = await db
      .select({ startsAt: ptSessions.startsAt, locationId: ptSessions.locationId, instructorName: staffUsers.name })
      .from(ptSessions)
      .innerJoin(staffUsers, eq(staffUsers.id, ptSessions.instructorId))
      .where(and(eq(ptSessions.tenantId, tenantId), eq(ptSessions.id, ptSessionId)))
      .limit(1)
    if (!session) throw new NotFoundError('pt_session_not_found', { ptSessionId })
    const now = clockNow()
    if (before.startsAt <= now && session.startsAt <= now) return

    const seated = await db
      .select({ clientId: clients.id, name: clients.name, email: clients.email })
      .from(bookings)
      .innerJoin(clients, and(eq(clients.tenantId, bookings.tenantId), eq(clients.id, bookings.clientId)))
      .where(and(eq(bookings.tenantId, tenantId), eq(bookings.ptSessionId, ptSessionId), eq(bookings.state, 'confirmed')))
    const was = new Set(before.seats.map(s => s.clientId))
    const is = new Set(seated.map(s => s.clientId))

    const joined = [...is].filter(id => !was.has(id))
    if (joined.length) await sendPtSessionApprovedEmail(tenantId, ptSessionId, joined)

    for (const left of before.seats.filter(s => !is.has(s.clientId))) {
      const [booking] = await db
        .select({ refundOutcome: bookings.refundOutcome })
        .from(bookings)
        .where(and(eq(bookings.tenantId, tenantId), eq(bookings.id, left.bookingId)))
        .limit(1)
      await sendStudioCancelledBookingEmail(tenantId, { bookingId: left.bookingId, refundOutcome: booking?.refundOutcome ?? 'n_a' })
    }

    if (sameTimeAndPlace(before, session)) return
    const moved = await movedVariables(tenantId, before, session)
    for (const m of seated.filter(s => was.has(s.clientId))) {
      await sendTemplatedEmail({
        tenantId,
        slug: 'pt_session_changed',
        recipient: { email: m.email, userId: m.clientId, userKind: 'client' },
        variables: {
          client_name: m.name,
          title: `Private session with ${session.instructorName || 'your instructor'}`,
          ...moved,
        },
      })
    }
  } catch (err) {
    reportError(err, 'private session changed email failed', { scope: 'booking-email', tenantId, ptSessionId })
  }
}

/** A workshop's place and its days, by id, as they stand. */
export interface WorkshopTimes {
  locationId: string
  days: ReadonlyMap<string, Date>
}

/** Read for the "before" of an edit (`services/workshops/tell-attendees.ts`) and again for its "after". */
export async function workshopTimes(tenantId: string, workshopId: string): Promise<WorkshopTimes | null> {
  const [workshop] = await db
    .select({ locationId: workshops.locationId })
    .from(workshops)
    .where(and(eq(workshops.tenantId, tenantId), eq(workshops.id, workshopId)))
    .limit(1)
  if (!workshop) return null
  const days = await db
    .select({ id: workshopDays.id, startsAt: workshopDays.startsAt })
    .from(workshopDays)
    .where(and(eq(workshopDays.tenantId, tenantId), eq(workshopDays.workshopId, workshopId)))
  return { locationId: workshop.locationId, days: new Map(days.map(d => [d.id, d.startsAt])) }
}

/**
 * An admin's save moved a workshop's day to another time, or the workshop to
 * another Location: everyone holding a ticket is told, in one email per save
 * however many days it moved. A ticket covers its tier's days, so only a day it
 * covers counts, and only one still to come: correcting a past day's record is
 * no news to anyone.
 */
export async function sendWorkshopChangedEmails(tenantId: string, workshopId: string, before: WorkshopTimes): Promise<void> {
  try {
    const after = await workshopTimes(tenantId, workshopId)
    if (!after) return
    const now = clockNow()
    const movedPlace = after.locationId !== before.locationId
    const movedDay = (id: string) => before.days.has(id) && before.days.get(id)!.getTime() !== after.days.get(id)!.getTime()
    if (!movedPlace && ![...after.days.keys()].some(movedDay)) return

    const holders = await db
      .select({
        clientId: clients.id,
        name: clients.name,
        email: clients.email,
        workshopName: workshops.name,
        tierId: bookings.workshopTierId,
      })
      .from(bookings)
      .innerJoin(clients, and(eq(clients.tenantId, bookings.tenantId), eq(clients.id, bookings.clientId)))
      .innerJoin(workshops, eq(workshops.id, bookings.workshopId))
      .where(
        and(
          eq(bookings.tenantId, tenantId),
          eq(bookings.workshopId, workshopId),
          eq(bookings.kind, 'workshop'),
          eq(bookings.state, 'confirmed'),
        ),
      )
    const tierIds = [...new Set(holders.flatMap(h => (h.tierId ? [h.tierId] : [])))]
    if (tierIds.length === 0) return
    const covered = await db
      .select({ tierId: workshopTierDays.workshopTierId, dayId: workshopTierDays.workshopDayId })
      .from(workshopTierDays)
      .where(and(eq(workshopTierDays.tenantId, tenantId), inArray(workshopTierDays.workshopTierId, tierIds)))
    const when = await sessionTimeFormat(tenantId)
    const where = await locationNames(tenantId, [before.locationId, after.locationId])

    for (const h of holders) {
      try {
        const days = covered
          .filter(c => c.tierId === h.tierId && after.days.get(c.dayId)! > now)
          .map(c => c.dayId)
          .sort((a, b) => after.days.get(a)!.getTime() - after.days.get(b)!.getTime())
        const moved = days.filter(movedDay)
        if (days.length === 0 || (moved.length === 0 && !movedPlace)) continue
        const times = (of: WorkshopTimes, ids: string[]) => ids.map(id => when.format(of.days.get(id)!)).join('; ')
        await sendTemplatedEmail({
          tenantId,
          slug: 'workshop_changed',
          recipient: { email: h.email, userId: h.clientId, userKind: 'client' },
          variables: {
            client_name: h.name,
            title: h.workshopName,
            when: times(after, moved.length ? moved : days.slice(0, 1)),
            was_when: times(before, moved),
            where: where(after.locationId),
            was_where: movedPlace ? where(before.locationId) : '',
          },
        })
      } catch (err) {
        reportError(err, 'workshop changed email failed', { scope: 'booking-email', tenantId, workshopId, clientId: h.clientId })
      }
    }
  } catch (err) {
    reportError(err, 'workshop changed email failed', { scope: 'booking-email', tenantId, workshopId })
  }
}

/* ── Money and packages ────────────────────────────────────────────────── */

/**
 * A Purchase with no package behind it was refunded: a workshop place, Merch, a
 * standalone Cross-Location Add-On or a corporate package
 * (`services/billing/refunds.ts`, which sends a refunded package's own email).
 * The same `purchase_refunded` email, saying what ended with the money: the
 * workshop place, the corporate request still waiting, the plan's cover for
 * other Locations, or nothing else.
 */
export async function sendPurchaseRefundedEmail(tenantId: string, purchaseId: string): Promise<void> {
  try {
    const [row] = await db
      .select({
        kind: purchases.kind,
        totalSgd: purchases.totalSgd,
        metadata: purchases.metadata,
        clientId: clients.id,
        clientName: clients.name,
        clientEmail: clients.email,
      })
      .from(purchases)
      .innerJoin(clients, and(eq(clients.tenantId, purchases.tenantId), eq(clients.id, purchases.clientId)))
      .where(and(eq(purchases.tenantId, tenantId), eq(purchases.id, purchaseId)))
      .limit(1)
    // A member permanently deleted since is not there to be told.
    if (!row) return
    let ended = 'Nothing else on your account has changed.'
    if (row.kind === 'workshop') {
      const [place] = await db
        .select({ state: bookings.state })
        .from(bookings)
        .where(and(eq(bookings.tenantId, tenantId), eq(bookings.purchaseId, purchaseId), eq(bookings.state, 'cancelled')))
        .limit(1)
      if (place) ended = 'You no longer have a place on this workshop.'
    } else if (row.kind === 'corporate_package') {
      const [request] = await db
        .select({ status: corporateRequests.status })
        .from(corporateRequests)
        .where(and(eq(corporateRequests.tenantId, tenantId), eq(corporateRequests.purchaseId, purchaseId)))
        .limit(1)
      if (request?.status === 'cancelled') ended = 'Your corporate session request has been closed.'
    } else if (row.kind === 'cross_location_add_on') {
      // Read off the plan, not assumed: it keeps its cover where another Add-On
      // stands on it, and a plan already over covered nothing to lose.
      const [plan] = await db
        .select({ home: locations.name })
        .from(stripePayments)
        .innerJoin(clientPackages, and(eq(clientPackages.tenantId, tenantId), eq(clientPackages.id, stripePayments.clientPackageId)))
        .innerJoin(locations, and(eq(locations.tenantId, tenantId), eq(locations.id, clientPackages.locationId)))
        .where(
          and(
            eq(stripePayments.tenantId, tenantId),
            eq(stripePayments.purchaseId, purchaseId),
            isNull(clientPackages.crossLocationPaidSgd),
            eq(clientPackages.active, true),
            or(isNull(clientPackages.expiresAt), gt(clientPackages.expiresAt, clockNow())),
          ),
        )
        .limit(1)
      if (plan) ended = `Your plan now covers only ${plan.home}. Bookings you have already made at other locations still stand.`
    }
    await sendTemplatedEmail({
      tenantId,
      slug: 'purchase_refunded',
      recipient: { email: row.clientEmail, userId: row.clientId, userKind: 'client' },
      variables: {
        client_name: row.clientName,
        package_name: itemNameOf(row.metadata) || 'Your purchase',
        // Less what had already gone back in parts, which this is not about.
        amount_refunded: amountPaid(
          toSgd(toCents(row.totalSgd) - partsReturnedCents(await paymentsForPurchase(tenantId, purchaseId))),
        ),
        // A workshop place or Merch given free are the S$0 sales a Refund takes back here: no money, so no word of it.
        refund_line: toCents(row.totalSgd) === 0 ? '' : 'Your payment has been refunded in full.',
        cancelled_line: ended,
        given: row.kind === 'workshop' ? 'workshop place' : row.kind === 'merch' ? 'item' : '',
      },
    })
  } catch (err) {
    reportError(err, 'refund email failed', { scope: 'refunds', tenantId, purchaseId })
  }
}

const itemNameOf = (metadata: unknown): string => {
  const name = (metadata as Record<string, unknown> | null)?.item_name
  return typeof name === 'string' ? name.trim() : ''
}

/**
 * Staff did not find a member's PayNow transfer
 * (`services/paynow/payments.ts:rejectPaynowPayment`). The member is told,
 * with staff's reason, and linked to the payment's page.
 */
export const sendPaynowRejectedEmail = (tenantId: string, paymentId: string): Promise<void> =>
  sendPaynowEmail(tenantId, paymentId, { slug: 'paynow_payment_rejected', whileStatus: 'rejected' })

/**
 * Staff undid a confirmation made by mistake (`services/paynow/undo.ts`). The
 * member has a Receipt for something no longer on their account, so they are
 * told, and linked to the payment's page.
 */
export const sendPaynowUndoneEmail = (tenantId: string, paymentId: string): Promise<void> =>
  sendPaynowEmail(tenantId, paymentId, { slug: 'paynow_confirmation_undone', whileStatus: 'submitted' })

async function sendPaynowEmail(
  tenantId: string,
  paymentId: string,
  // Decided again in the moment since: that decision has an email of its own.
  { slug, whileStatus }: { slug: 'paynow_payment_rejected' | 'paynow_confirmation_undone'; whileStatus: string },
): Promise<void> {
  try {
    const [row] = await db
      .select({
        amountSgd: paynowPayments.amountSgd,
        reason: paynowPayments.rejectReason,
        status: paynowPayments.status,
        metadata: purchases.metadata,
        clientId: clients.id,
        clientName: clients.name,
        clientEmail: clients.email,
      })
      .from(paynowPayments)
      .innerJoin(purchases, and(eq(purchases.tenantId, paynowPayments.tenantId), eq(purchases.id, paynowPayments.purchaseId)))
      .innerJoin(clients, and(eq(clients.tenantId, purchases.tenantId), eq(clients.id, purchases.clientId)))
      .where(and(eq(paynowPayments.tenantId, tenantId), eq(paynowPayments.id, paymentId)))
      .limit(1)
    if (!row) throw new NotFoundError('paynow_payment_not_found', { paymentId })
    if (row.status !== whileStatus) return
    await sendTemplatedEmail({
      tenantId,
      slug,
      recipient: { email: row.clientEmail, userId: row.clientId, userKind: 'client' },
      variables: {
        client_name: row.clientName,
        item_name: itemNameOf(row.metadata) || 'your purchase',
        amount: amountPaid(row.amountSgd),
        ...(slug === 'paynow_payment_rejected' ? { reason: row.reason ?? '' } : {}),
        payment_url: await clientUrl(tenantId, `/checkout/paynow/${paymentId}`),
      },
    })
  } catch (err) {
    reportError(err, 'paynow email failed', { scope: 'paynow-email', tenantId, paymentId, slug })
  }
}

/** What removing a complimentary package cancelled, gathered while it still named them. */
export interface ComplimentaryRemoval {
  clientId: string
  packageName: string
  /** Every booking it ended: the member's own, and a 2-on-1 partner's. */
  bookingIds: readonly string[]
  /** Private session requests it ended before they were scheduled. */
  pendingRequests: number
}

/**
 * Staff removed a complimentary package, which cancelled what it paid for
 * (`services/packages/complimentary.ts`): the member is told in one email that
 * names each. A 2-on-1 partner who lost their place with it is told that the
 * studio cancelled it. A removal that cancelled nothing sends nothing.
 */
export async function sendComplimentaryRemovedEmail(tenantId: string, removal: ComplimentaryRemoval): Promise<void> {
  try {
    const rows = removal.bookingIds.length
      ? await db
          .select({
            id: bookings.id,
            clientId: bookings.clientId,
            className: classTypes.name,
            classStartsAt: classes.startsAt,
            ptStartsAt: ptSessions.startsAt,
          })
          .from(bookings)
          .leftJoin(classes, eq(classes.id, bookings.classId))
          .leftJoin(classTypes, eq(classTypes.id, classes.classTypeId))
          .leftJoin(ptSessions, eq(ptSessions.id, bookings.ptSessionId))
          .where(
            and(eq(bookings.tenantId, tenantId), inArray(bookings.id, [...removal.bookingIds]), eq(bookings.state, 'cancelled')),
          )
          .orderBy(asc(bookings.id))
      : []
    for (const partner of rows.filter(r => r.clientId !== removal.clientId)) {
      await sendStudioCancelledBookingEmail(tenantId, { bookingId: partner.id, refundOutcome: 'n_a' })
    }

    const when = await sessionTimeFormat(tenantId)
    const cancelled = rows
      .filter(r => r.clientId === removal.clientId)
      .map(r => ({ name: r.className ?? 'Private session', startsAt: r.classStartsAt ?? r.ptStartsAt }))
      .sort((a, b) => (a.startsAt?.getTime() ?? 0) - (b.startsAt?.getTime() ?? 0))
      .map(b => (b.startsAt ? `${b.name} on ${when.format(b.startsAt)}` : b.name))
    for (let i = 0; i < removal.pendingRequests; i++) cancelled.push('Private session request')
    if (cancelled.length === 0) return

    const [member] = await db
      .select({ name: clients.name, email: clients.email })
      .from(clients)
      .where(and(eq(clients.tenantId, tenantId), eq(clients.id, removal.clientId)))
      .limit(1)
    if (!member) throw new NotFoundError('client_not_found', { clientId: removal.clientId })
    await sendTemplatedEmail({
      tenantId,
      slug: 'complimentary_removed',
      recipient: { email: member.email, userId: removal.clientId, userKind: 'client' },
      variables: { client_name: member.name, package_name: removal.packageName, cancelled: cancelled.join('; ') },
    })
  } catch (err) {
    reportError(err, 'complimentary removal email failed', { scope: 'complimentary', tenantId, clientId: removal.clientId })
  }
}

/* ── The account ───────────────────────────────────────────────────────── */

/**
 * An admin changed a member's sign-in email (`services/clients/change-email.ts`):
 * the old address is told, since it no longer signs in.
 */
export async function sendClientEmailChangedNotice(
  tenantId: string,
  input: { clientId: string; clientName: string; previousEmail: string; newEmail: string },
): Promise<void> {
  try {
    await sendTemplatedEmail({
      tenantId,
      slug: 'client_email_changed_notice',
      recipient: { email: input.previousEmail, userId: input.clientId, userKind: 'client' },
      variables: { client_name: input.clientName, new_email: input.newEmail },
    })
  } catch (err) {
    reportError(err, 'member email change notice failed', { scope: 'member-email-change', tenantId, clientId: input.clientId })
  }
}
