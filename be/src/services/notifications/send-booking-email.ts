/**
 * Delivery for the booking and cancellation emails (NTF-08..11) — the
 * reads, the send and the swallow. The sentences are composed in
 * ./booking-email.ts, which stays pure.
 *
 * **Nothing here can throw.** Every function runs AFTER the booking or the
 * cancellation it announces has committed, so nothing here may undo — or fail
 * — that work. `sendTemplatedEmail` already records an SMTP fault as a failed
 * `email_log` row, but it throws where the studio has no address to link to,
 * and the reads before it can fail too; each is reported (shared/logger.ts) rather than
 * thrown, so a swallowed email is never a silent one.
 */
import { and, desc, eq, inArray } from 'drizzle-orm'
import { db } from '../../db'
import { bookings } from '../../db/schema/bookings'
import { classes, ptSessions, workshopDays, workshops, workshopTierDays } from '../../db/schema/schedule'
import { purchases } from '../../db/schema/ledger'
import { toCents, toSgd } from '../../shared/money'
import { amountPaid, presentedKind } from './purchase-email'
import { classTypes, locations } from '../../db/schema/catalog'
import { clients, staffUsers } from '../../db/schema/identity'
import { classPackages, clientPackages } from '../../db/schema/packages'
import { tenantTimezone } from '../tenants/tenants'
import { emailWhen } from './email-dates'
import { requireTenantUrl } from '../tenants/urls'
import { reportError } from '../../shared/logger'
import { NotFoundError } from '../../shared/errors'
import { CLASSPASS_BOOKED_LINE, CLASSPASS_CANCEL_LINE, NO_CREDITS_LINE, WAITLIST_CANCEL_LINE,bookingCreditsLine, classRefundLine, sessionsRefundLine, workshopRefundLine } from './booking-email'
import { sendTemplatedEmail } from './send'
import { packageEndedBy } from '../bookings/refund-outcome'
import { forfeitLine, type EvaluateResult } from '../policy/evaluate-cancellation'
import type { PurchasedKind } from './purchase-email'
import type { PtRequestExpiredNotice } from './send-pt-request-email'

/** When something is, as every email writes it (`./email-dates.ts`), on this studio's clock. */
export async function sessionTimeFormat(tenantId: string): Promise<Intl.DateTimeFormat> {
  return emailWhen(await tenantTimezone(tenantId))
}

/**
 * The first day each workshop tier covers, by tier: the date its ticket holder
 * needs. The rest are on their bookings page.
 */
export async function firstWorkshopDays(tenantId: string, tierIds: ReadonlyArray<string | null>): Promise<Map<string, Date>> {
  const ids = [...new Set(tierIds.filter(id => id !== null))]
  if (!ids.length) return new Map()
  const rows = await db
    .select({ tierId: workshopTierDays.workshopTierId, startsAt: workshopDays.startsAt })
    .from(workshopTierDays)
    .innerJoin(workshopDays, eq(workshopDays.id, workshopTierDays.workshopDayId))
    .where(and(eq(workshopTierDays.tenantId, tenantId), inArray(workshopTierDays.workshopTierId, ids)))
    .orderBy(desc(workshopDays.startsAt))
  // Latest first, so the earliest day of each tier is the one left standing.
  return new Map(rows.map(r => [r.tierId, r.startsAt]))
}

/** The member's own studio's app, per send — never a platform-wide origin. */
export const clientUrl = (tenantId: string, path: string) => requireTenantUrl('client', tenantId).then(base => `${base}${path}`)

/** A package as the member reads it: its catalogue name, or its kind when it has none. */
const KIND_NAME: Record<PurchasedKind, string> = {
  credit_bundle: 'your credit bundle',
  unlimited: 'your Unlimited Plan',
  trial: 'your trial pass',
  pt: 'your PT package',
}

/**
 * NTF-08: confirm a class booking to the member — the class, its time, place
 * and instructor, the check-in code, and what it cost the package that paid.
 */
export async function sendClassBookingEmail(tenantId: string, bookingId: string): Promise<void> {
  try {
    const [row] = await db
      .select({
        code: bookings.code,
        source: bookings.source,
        used: bookings.creditsOrSessionsUsed,
        clientId: clients.id,
        clientName: clients.name,
        clientEmail: clients.email,
        className: classTypes.name,
        startsAt: classes.startsAt,
        locationName: locations.name,
        instructorName: staffUsers.name,
        kind: clientPackages.kind,
        isTrial: clientPackages.isTrial,
        remaining: clientPackages.creditsOrSessionsRemaining,
        packageName: classPackages.name,
      })
      .from(bookings)
      .innerJoin(clients, and(eq(clients.tenantId, bookings.tenantId), eq(clients.id, bookings.clientId)))
      .innerJoin(classes, and(eq(classes.tenantId, bookings.tenantId), eq(classes.id, bookings.classId)))
      .innerJoin(classTypes, eq(classTypes.id, classes.classTypeId))
      .innerJoin(locations, eq(locations.id, classes.locationId))
      .innerJoin(staffUsers, eq(staffUsers.id, classes.mainInstructorId))
      .leftJoin(clientPackages, eq(clientPackages.id, bookings.clientPackageId))
      .leftJoin(classPackages, eq(classPackages.id, clientPackages.sourceClassPackageId))
      .where(and(eq(bookings.tenantId, tenantId), eq(bookings.id, bookingId), eq(bookings.kind, 'class')))
      .limit(1)
    if (!row) throw new NotFoundError('booking_not_found', { bookingId })

    const kind: PurchasedKind = presentedKind(row.kind ?? 'credit_bundle', row.isTrial ?? false)
    const used = row.used ?? 0
    const date = (await sessionTimeFormat(tenantId)).format(row.startsAt)
    // Nothing was charged to a package: a ClassPass or an imported booking, or one
    // whose package could not pay again when staff brought it back.
    const uncharged = row.source === 'classpass' ? CLASSPASS_BOOKED_LINE : used === 0 && kind !== 'unlimited' ? NO_CREDITS_LINE : null
    await sendTemplatedEmail({
      tenantId,
      slug: 'class_booking_confirmed',
      recipient: { email: row.clientEmail, userId: row.clientId, userKind: 'client' },
      variables: {
        client_name: row.clientName,
        class_name: row.className,
        date,
        instructor_name: row.instructorName || 'your instructor',
        location: row.locationName,
        qr_url: await clientUrl(tenantId, '/account/bookings?type=class'),
        code: row.code,
        credits_line:
          uncharged ??
          bookingCreditsLine({
            kind,
            packageName: row.packageName ?? KIND_NAME[kind],
            used,
            remaining: kind === 'unlimited' ? null : row.remaining,
          }),
      },
    })
  } catch (err) {
    reportError(err, 'booking confirmation email failed', { scope: 'booking-email', tenantId, bookingId })
  }
}

/**
 * Cancelled bookings' classes or private sessions, as their cancellation emails
 * name them — every booking a cancellation affected, in one read.
 */
async function readCancelledBookings(tenantId: string, bookingIds: readonly string[]) {
  if (!bookingIds.length) return new Map<string, never>()
  const rows = await db
    .select({
      id: bookings.id,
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
    .where(and(eq(bookings.tenantId, tenantId), inArray(bookings.id, [...bookingIds])))
  return new Map(rows.map(r => [r.id, r]))
}

/** One booking out of a `readCancelledBookings` read; a missing one is reported by the caller's catch. */
function found<T>(rows: Map<string, T>, bookingId: string): T {
  const row = rows.get(bookingId)
  if (!row) throw new NotFoundError('booking_not_found', { bookingId })
  return row
}

/**
 * NTF-09: a member cancelled in time, and what the booking used came back —
 * `class_cancelled_credit_returned` for a class, `pt_cancelled_session_returned`
 * for a private session. The caller sends it only when the refund fired.
 */
export async function sendMemberCancelReturnedEmail(tenantId: string, bookingId: string): Promise<void> {
  try {
    const row = found(await readCancelledBookings(tenantId, [bookingId]), bookingId)
    const when = await sessionTimeFormat(tenantId)
    const recipient = { email: row.clientEmail, userId: row.clientId, userKind: 'client' as const }
    if (row.kind === 'class') {
      await sendTemplatedEmail({
        tenantId,
        slug: 'class_cancelled_credit_returned',
        recipient,
        variables: {
          client_name: row.clientName,
          class_name: row.className ?? 'Your class',
          date: row.classStartsAt ? when.format(row.classStartsAt) : '',
          refund_line: classRefundLine(row.used ?? 0, packageEndedBy(row.packageExpiresAt, row.cancelledAt)),
        },
      })
    } else if (row.kind === 'pt') {
      await sendTemplatedEmail({
        tenantId,
        slug: 'pt_cancelled_session_returned',
        recipient,
        variables: {
          client_name: row.clientName,
          instructor_name: row.ptInstructorName || 'your instructor',
          starts_at: row.ptStartsAt ? when.format(row.ptStartsAt) : '',
          refund_line: sessionsRefundLine(row.used ?? 0),
        },
      })
    }
  } catch (err) {
    reportError(err, 'cancellation email failed', { scope: 'booking-email', tenantId, bookingId })
  }
}

/** A member's cancel that kept what the booking spent, and why (`forfeitLine`). */
export interface ForfeitNotice {
  bookingId: string
  reason: EvaluateResult['reason']
  /** The cancellation window the cancel was judged by, in hours. */
  windowHours: number
}

/**
 * A member cancelled and the credit or session was kept, not returned —
 * `class_cancelled_forfeited` for a class, `pt_cancelled_forfeited` for a
 * private session. Its counterpart is `sendMemberCancelReturnedEmail`: a
 * cancel sends one or the other, never both. The caller sends it only when
 * something was spent and kept.
 */
export async function sendMemberCancelForfeitedEmail(tenantId: string, notice: ForfeitNotice): Promise<void> {
  try {
    const row = found(await readCancelledBookings(tenantId, [notice.bookingId]), notice.bookingId)
    const when = await sessionTimeFormat(tenantId)
    const recipient = { email: row.clientEmail, userId: row.clientId, userKind: 'client' as const }
    const reasonLine = forfeitLine(notice.reason, notice.windowHours)
    if (row.kind === 'class') {
      await sendTemplatedEmail({
        tenantId,
        slug: 'class_cancelled_forfeited',
        recipient,
        variables: {
          client_name: row.clientName,
          class_name: row.className ?? 'Your class',
          date: row.classStartsAt ? when.format(row.classStartsAt) : '',
          reason_line: reasonLine,
        },
      })
    } else if (row.kind === 'pt') {
      await sendTemplatedEmail({
        tenantId,
        slug: 'pt_cancelled_forfeited',
        recipient,
        variables: {
          client_name: row.clientName,
          instructor_name: row.ptInstructorName || 'your instructor',
          starts_at: row.ptStartsAt ? when.format(row.ptStartsAt) : '',
          reason_line: reasonLine,
        },
      })
    }
  } catch (err) {
    reportError(err, 'cancellation email failed', { scope: 'booking-email', tenantId, bookingId: notice.bookingId })
  }
}

/** One member's booking a studio cancelled, and what came back to their package. */
export interface StudioCancelNotice {
  bookingId: string
  /** Credits (a class) or sessions (a private session) returned; 0 when nothing was. */
  returned: number
}

/**
 * NTF-10: the studio cancelled a class — every member booked on it is told,
 * with the credits returned (`admin_cancel_class`). One send per booking; one
 * member's failure does not stop the rest.
 */
export async function sendClassCancelledByStudioEmails(tenantId: string, notices: readonly StudioCancelNotice[]): Promise<void> {
  const batch = await cancelledBatch(tenantId, notices.map(n => n.bookingId))
  if (!batch) return
  for (const n of notices) {
    try {
      const row = found(batch.rows, n.bookingId)
      await sendTemplatedEmail({
        tenantId,
        slug: 'admin_cancel_class',
        recipient: { email: row.clientEmail, userId: row.clientId, userKind: 'client' },
        variables: {
          client_name: row.clientName,
          class_name: row.className ?? 'Your class',
          date: row.classStartsAt ? batch.when.format(row.classStartsAt) : '',
          refund_line:
            row.source === 'classpass'
              ? CLASSPASS_CANCEL_LINE
              : classRefundLine(n.returned, packageEndedBy(row.packageExpiresAt, row.cancelledAt)),
        },
      })
    } catch (err) {
      reportError(err, 'cancellation email failed', { scope: 'booking-email', tenantId, bookingId: n.bookingId })
    }
  }
}

/** spec-waitlist §6. Never throws; one member's failure does not stop the rest. */
export async function sendClassCancelledToWaitlistEmails(tenantId: string, classId: string, clientIds: readonly string[]): Promise<void> {
  if (!clientIds.length) return
  let shared
  try {
    const [cls] = await db
      .select({ className: classTypes.name, startsAt: classes.startsAt })
      .from(classes)
      .innerJoin(classTypes, eq(classTypes.id, classes.classTypeId))
      .where(and(eq(classes.tenantId, tenantId), eq(classes.id, classId)))
      .limit(1)
    if (!cls) throw new NotFoundError('class_not_found', { classId })
    const rows = await db
      .select({ id: clients.id, name: clients.name, email: clients.email })
      .from(clients)
      .where(and(eq(clients.tenantId, tenantId), inArray(clients.id, [...clientIds])))
    shared = {
      className: cls.className,
      date: (await sessionTimeFormat(tenantId)).format(cls.startsAt),
      clients: new Map(rows.map(r => [r.id, r])),
    }
  } catch (err) {
    reportError(err, 'cancellation email failed', { scope: 'booking-email', tenantId, classId })
    return
  }
  for (const clientId of clientIds) {
    try {
      const client = shared.clients.get(clientId)
      if (!client) throw new NotFoundError('client_not_found', { clientId })
      await sendTemplatedEmail({
        tenantId,
        slug: 'admin_cancel_class',
        recipient: { email: client.email, userId: clientId, userKind: 'client' },
        variables: {
          client_name: client.name,
          class_name: shared.className,
          date: shared.date,
          refund_line: WAITLIST_CANCEL_LINE,
        },
      })
    } catch (err) {
      reportError(err, 'cancellation email failed', { scope: 'booking-email', tenantId, classId, clientId })
    }
  }
}

/**
 * NTF-10: the studio cancelled a private session — every member on it is told,
 * with the sessions returned to their own package (`admin_cancel_pt`).
 */
async function sendPtCancelledByStudioEmails(tenantId: string, notices: readonly StudioCancelNotice[]): Promise<void> {
  const batch = await cancelledBatch(tenantId, notices.map(n => n.bookingId))
  if (!batch) return
  for (const n of notices) {
    try {
      const row = found(batch.rows, n.bookingId)
      await sendTemplatedEmail({
        tenantId,
        slug: 'admin_cancel_pt',
        recipient: { email: row.clientEmail, userId: row.clientId, userKind: 'client' },
        variables: {
          client_name: row.clientName,
          instructor_name: row.ptInstructorName || 'your instructor',
          starts_at: row.ptStartsAt ? batch.when.format(row.ptStartsAt) : '',
          refund_line: sessionsRefundLine(n.returned),
        },
      })
    } catch (err) {
      reportError(err, 'cancellation email failed', { scope: 'booking-email', tenantId, bookingId: n.bookingId })
    }
  }
}

/**
 * What every email of one cancellation shares, read once before its loop: the
 * affected bookings and the studio's time format.
 * Null — reported, never thrown — when there is nothing to send or the reads
 * fail.
 */
async function cancelledBatch(tenantId: string, bookingIds: readonly string[]) {
  if (!bookingIds.length) return null
  try {
    return {
      rows: await readCancelledBookings(tenantId, bookingIds),
      when: await sessionTimeFormat(tenantId),
    }
  } catch (err) {
    reportError(err, 'cancellation email failed', { scope: 'booking-email', tenantId, bookingIds })
    return null
  }
}

/**
 * The emails a private-session cancel owes, gathered inside its transaction
 * (services/pt-sessions/cancel.ts) and sent by `sendPtCancelMail` once it has
 * committed — so a rolled-back cancel mails nobody.
 */
export interface PtCancelMail {
  /** NTF-10: staff cancelled a manual session — each seat, and the sessions it got back. */
  studio: StudioCancelNotice[]
  /** NTF-09: a member cancelled their own seat in time and got its session back. */
  memberReturned: string[]
  /** A member cancelled their own seat and the session was kept, past the Cancellation Cap. */
  memberForfeited: ForfeitNotice[]
  /** NTF-11: a PT Request was cancelled — each member it booked, and what they got back. */
  request: PtRequestCancelNotice[]
  /**
   * A pending request lapsed (the expiry job's own end of one). Sent by
   * `sendPtRequestExpiredEmails`, not `sendPtCancelMail`: it is not a cancel
   * anyone made, and tells the member its own way.
   */
  expired: PtRequestExpiredNotice[]
}

export interface PtRequestCancelNotice {
  clientId: string
  sessionsReturned: number
  /** The scheduled session; null for a request cancelled before it was scheduled. */
  ptSessionId: string | null
}

export const emptyPtCancelMail = (): PtCancelMail => ({ studio: [], memberReturned: [], memberForfeited: [], request: [], expired: [] })

/** Send what a private-session cancel gathered. Never throws. */
export async function sendPtCancelMail(tenantId: string, mail: PtCancelMail): Promise<void> {
  await sendPtCancelledByStudioEmails(tenantId, mail.studio)
  for (const bookingId of mail.memberReturned) await sendMemberCancelReturnedEmail(tenantId, bookingId)
  for (const notice of mail.memberForfeited) await sendMemberCancelForfeitedEmail(tenantId, notice)
  await sendPtRequestCancelledEmails(tenantId, mail.request)
}

/**
 * NTF-11: a PT Request was cancelled, before or after it was scheduled, by the
 * member or by staff (admin-restructure §9e). One email for both paths
 * (`pt_request_cancelled`); the refund line is there only when sessions came
 * back — a 2-on-1 partner, who paid nothing, gets none.
 */
async function sendPtRequestCancelledEmails(tenantId: string, notices: readonly PtRequestCancelNotice[]): Promise<void> {
  if (!notices.length) return
  // Everything the emails share, read once before the loop.
  let shared
  try {
    const clientIds = [...new Set(notices.map(n => n.clientId))]
    const sessionIds = [...new Set(notices.flatMap(n => (n.ptSessionId ? [n.ptSessionId] : [])))]
    const clientRows = await db
      .select({ id: clients.id, name: clients.name, email: clients.email })
      .from(clients)
      .where(and(eq(clients.tenantId, tenantId), inArray(clients.id, clientIds)))
    const sessionRows = sessionIds.length
      ? await db
          .select({ id: ptSessions.id, startsAt: ptSessions.startsAt, instructorName: staffUsers.name })
          .from(ptSessions)
          .innerJoin(staffUsers, eq(staffUsers.id, ptSessions.instructorId))
          .where(and(eq(ptSessions.tenantId, tenantId), inArray(ptSessions.id, sessionIds)))
      : []
    shared = {
      clients: new Map(clientRows.map(c => [c.id, c])),
      sessions: new Map(sessionRows.map(s => [s.id, s])),
      when: await sessionTimeFormat(tenantId),
    }
  } catch (err) {
    reportError(err, 'cancellation email failed', { scope: 'booking-email', tenantId })
    return
  }
  for (const n of notices) {
    try {
      const client = shared.clients.get(n.clientId)
      if (!client) throw new NotFoundError('client_not_found', { clientId: n.clientId })
      const session = n.ptSessionId ? shared.sessions.get(n.ptSessionId) : undefined
      await sendTemplatedEmail({
        tenantId,
        slug: 'pt_request_cancelled',
        recipient: { email: client.email, userId: n.clientId, userKind: 'client' },
        variables: {
          client_name: client.name,
          // Both empty for a request that was never scheduled: the copy names it as one.
          instructor_name: session ? session.instructorName || 'your instructor' : '',
          starts_at: session ? shared.when.format(session.startsAt) : '',
          refund_line: sessionsRefundLine(n.sessionsReturned),
        },
      })
    } catch (err) {
      reportError(err, 'cancellation email failed', { scope: 'booking-email', tenantId, clientId: n.clientId })
    }
  }
}

/**
 * NTF-10: the studio cancelled a workshop — every attendee is told, with what
 * they paid (`admin_cancel_workshop`). Nobody is refunded automatically:
 * the studio refunds each place by hand, so the email states the amount paid
 * and that the refund is being arranged, not that it has happened — and a
 * place that was free, with nothing to refund, is told no refund at all.
 */
export async function sendWorkshopCancelledEmails(tenantId: string, bookingIds: readonly string[]): Promise<void> {
  if (!bookingIds.length) return
  // Every affected place in one read, and what the emails share, before the loop.
  let shared
  try {
    const rows = await db
      .select({
        id: bookings.id,
        clientId: clients.id,
        clientName: clients.name,
        clientEmail: clients.email,
        workshopName: workshops.name,
        tierId: bookings.workshopTierId,
        purchasePaidSgd: purchases.amountPaidSgd,
        bookingPaidSgd: bookings.amountPaidSgd,
      })
      .from(bookings)
      .innerJoin(clients, and(eq(clients.tenantId, bookings.tenantId), eq(clients.id, bookings.clientId)))
      .innerJoin(workshops, eq(workshops.id, bookings.workshopId))
      .leftJoin(purchases, eq(purchases.id, bookings.purchaseId))
      .where(and(eq(bookings.tenantId, tenantId), inArray(bookings.id, [...bookingIds]), eq(bookings.kind, 'workshop')))
    const firstDays = await firstWorkshopDays(tenantId, rows.map(r => r.tierId))
    shared = { rows: new Map(rows.map(r => [r.id, r])), firstDays, when: await sessionTimeFormat(tenantId) }
  } catch (err) {
    reportError(err, 'cancellation email failed', { scope: 'booking-email', tenantId, bookingIds })
    return
  }
  for (const bookingId of bookingIds) {
    try {
      const row = shared.rows.get(bookingId)
      if (!row) throw new NotFoundError('workshop_booking_not_found', { bookingId })
      // The sale's figure, as the purchase confirmation states it.
      const paidCents = toCents(row.purchasePaidSgd ?? row.bookingPaidSgd ?? '0.00')
      const paid = toSgd(paidCents)
      const firstDay = row.tierId ? shared.firstDays.get(row.tierId) : undefined
      await sendTemplatedEmail({
        tenantId,
        slug: 'admin_cancel_workshop',
        recipient: { email: row.clientEmail, userId: row.clientId, userKind: 'client' },
        variables: {
          client_name: row.clientName,
          workshop_name: row.workshopName,
          date: firstDay ? shared.when.format(firstDay) : '',
          refund_line: workshopRefundLine(amountPaid(paid), paidCents),
        },
      })
    } catch (err) {
      reportError(err, 'cancellation email failed', { scope: 'booking-email', tenantId, bookingId })
    }
  }
}
