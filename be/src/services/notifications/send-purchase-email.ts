/**
 * Delivery for the purchase confirmations (§13) — the reads, the send, and the
 * swallow. The sentences themselves are composed in ./purchase-email.ts, which
 * stays pure.
 *
 * **No `send…` function can throw.** Each runs AFTER the thing it announces is
 * committed, so nothing here may undo — or fail — that work. The templated send
 * already swallows SMTP faults, but it THROWS where the studio has no address, and
 * thrown from the webhook after a committed grant that would take the provider's
 * retry down with it: the retry then finds the row, `created` is false, and the
 * email is lost permanently while the purchase looks fine. This swallow is what
 * makes the `created` flag safe. Failures are reported, never silent.
 *
 * Each confirmation is composed by a function of its own (`packageEmail`,
 * `corporateEmail`, `workshopEmail`), which reads the member as they are at the
 * time of the send. `purchaseEmail` picks the one a Purchase sent, from its
 * Receipt: what an admin's resend sends, so a resent Receipt arrives in
 * the very email the purchase sent.
 */
import { and, eq, isNull, sql } from 'drizzle-orm'
import { db } from '../../db'
import { clients, staffUsers } from '../../db/schema/identity'
import { clientPackages, classPackages, corporatePackages, ptPackages } from '../../db/schema/packages'
import { bookings } from '../../db/schema/bookings'
import { purchases, stripePayments } from '../../db/schema/ledger'
import { toCents, toSgd } from '../../shared/money'
import { locations } from '../../db/schema/catalog'
import { corporateRequests, workshopDays, workshops, workshopTierDays } from '../../db/schema/schedule'
import { now as clockNow } from '../../lib/clock'
import { SOLD_BY_STAFF } from '../billing/gift-sale'
import { requireTenantUrl } from '../tenants/urls'
import { reportError } from '../../shared/logger'
import { ConflictError, NotFoundError } from '../../shared/errors'
import { tenantTimezone } from '../tenants/tenants'
import { receiptPageUrl, withReceipt } from '../receipts/email'
import type { ReceiptRow } from '../receipts/issue'
import { purchaseReceipt } from '../receipts/read'
import { receiptItem } from '../receipts/snapshot'
import { amountPaid, composePurchaseEmail } from './purchase-email'
import { sendTemplatedEmail, type SendInput } from './send'
import { firstWorkshopDays, sessionTimeFormat } from './send-booking-email'

/**
 * The member's own studio's app, per send.
 *
 * Module constants built from one platform-wide `CLIENT_URL` would send a
 * member of the second studio to the first studio's account page — a hostname
 * they cannot sign into — to see the purchase they had just made. The origin is
 * the buying studio's own, derived from its slug.
 *
 * Both callers already run inside a `try` that reports and swallows, because
 * neither may fail the committed purchase it announces; a studio whose origin
 * cannot be built therefore loses the email and gains a report, rather than
 * mailing a link into somebody else's studio.
 */

/** The page that lists what the member owns — where a free purchase points. */
const accountUrlFor = (tenantId: string) =>
  requireTenantUrl('client', tenantId).then(base => `${base}/account`)
/** Where a member's workshop bookings are listed. */
const workshopBookingsUrlFor = (tenantId: string) =>
  requireTenantUrl('client', tenantId).then(base => `${base}/account/workshops`)
/** Where a member's Corporate Requests are listed. */
const corporateRequestsUrlFor = (tenantId: string) =>
  requireTenantUrl('client', tenantId).then(base => `${base}/account/bookings?type=corporate`)

/**
 * The email a Purchase's confirmation is, carrying its Receipt, composed afresh
 * for the member as they are now: their current email, the package, place or
 * request as it stands. What an admin's resend sends.
 *
 * The one place that knows which email each kind of Purchase sends, read off
 * the Receipt's kind and found by the Purchase it names:
 *
 *   - a class or PT package: the package confirmation (`packageEmail`);
 *   - a workshop place: the workshop confirmation;
 *   - a corporate package: the corporate confirmation;
 *   - Merch and a standalone Cross-Location Add-On: `purchase_receipt`,
 *     the email that is their Receipt.
 *
 * Throws `409 receipt_email_unavailable` when nothing the Purchase granted is
 * left to describe.
 */
export async function purchaseEmail(tenantId: string, receipt: ReceiptRow): Promise<SendInput> {
  switch (receipt.kind) {
    case 'class_package':
    case 'pt_package': {
      const clientPackageId = await packageGrantedBy(tenantId, receipt.purchaseId)
      if (!clientPackageId) throw new ConflictError('receipt_email_unavailable')
      return packageEmail(tenantId, clientPackageId, receipt.purchaseId)
    }
    case 'workshop': {
      const [place] = await db
        .select({ id: bookings.id })
        .from(bookings)
        .where(and(eq(bookings.tenantId, tenantId), eq(bookings.purchaseId, receipt.purchaseId), eq(bookings.kind, 'workshop')))
        .limit(1)
      if (!place) throw new ConflictError('receipt_email_unavailable')
      return workshopEmail(tenantId, place.id)
    }
    case 'corporate_package': {
      const [request] = await db
        .select({ id: corporateRequests.id })
        .from(corporateRequests)
        .where(and(eq(corporateRequests.tenantId, tenantId), eq(corporateRequests.purchaseId, receipt.purchaseId)))
        .limit(1)
      if (!request) throw new ConflictError('receipt_email_unavailable')
      // The sale's figure is the Purchase's, which is all a paid one is read from too.
      return corporateEmail(tenantId, request.id, null)
    }
    case 'merch':
    case 'cross_location_add_on':
      return purchaseReceiptEmail(tenantId, receipt)
  }
}

/**
 * The package a class or PT package sale granted.
 *
 * A paid one is on its Purchase (`client_packages.purchase_id`). A free one is
 * granted with no Purchase on it (there is no money for a Refund to return),
 * beside the settled Purchase its checkout opened (`openSettledPurchase`), in
 * the one transaction of that checkout: the member's package of the product
 * the sale names (`metadata.package_id`), bought by no Purchase and given by
 * no admin, whose `purchased_at` is the sale's `created_at`, both being that
 * transaction's `now()`. Every free package sale has carried those since it
 * has had a Purchase at all, so a Receipt of any age resends.
 */
async function packageGrantedBy(tenantId: string, purchaseId: string): Promise<string | null> {
  const [paid] = await db
    .select({ id: clientPackages.id })
    .from(clientPackages)
    .where(and(eq(clientPackages.tenantId, tenantId), eq(clientPackages.purchaseId, purchaseId)))
    .limit(1)
  if (paid) return paid.id

  const source = sql`(CASE WHEN ${purchases.kind} = 'pt_package' THEN ${clientPackages.sourcePtPackageId} ELSE ${clientPackages.sourceClassPackageId} END)`
  const [free] = await db
    .select({ id: clientPackages.id })
    .from(purchases)
    .innerJoin(
      clientPackages,
      and(
        eq(clientPackages.tenantId, purchases.tenantId),
        eq(clientPackages.clientId, purchases.clientId),
        isNull(clientPackages.purchaseId),
        eq(clientPackages.complimentary, false),
        eq(clientPackages.purchasedAt, purchases.createdAt),
        sql`${source}::text = ${purchases.metadata}->>'package_id'`,
      ),
    )
    .where(and(eq(purchases.tenantId, tenantId), eq(purchases.id, purchaseId), eq(purchases.totalSgd, '0.00')))
    .limit(1)
  return free?.id ?? null
}

/**
 * Confirm one granted package — a Credit Bundle, an Unlimited Plan, a PT
 * package or a trial pass. The slug is read off the granted row's kind, not off
 * the caller: a *priced* trial arrives here through the webhook and must still
 * get the trial email.
 *
 * A package staff add is confirmed the same way, a gift included: it is a sale
 * with a Receipt, at S$0 (`packages/staff-sale.ts`).
 *
 * It carries the Purchase's Receipt: the block, the PDF and the link.
 * The Purchase is the package's own; a free package is granted with none on
 * it, beside the settled Purchase its checkout opened, so the free paths name
 * that one (`salePurchaseId`).
 */
export async function sendPackagePurchaseEmail(
  tenantId: string,
  clientPackageId: string,
  salePurchaseId: string | null = null,
): Promise<void> {
  try {
    await sendTemplatedEmail(await packageEmail(tenantId, clientPackageId, salePurchaseId))
  } catch (err) {
    reportError(err, 'purchase confirmation email failed', {
      scope: 'purchase-email',
      tenantId,
      clientPackageId,
    })
  }
}

/** The package confirmation (`sendPackagePurchaseEmail`), composed. Throws when the package is not there. */
async function packageEmail(tenantId: string, clientPackageId: string, salePurchaseId: string | null): Promise<SendInput> {
  const [row] = await db
    .select({
      kind: clientPackages.kind,
      isTrial: clientPackages.isTrial,
      creditsOrSessions: clientPackages.creditsOrSessionsRemaining,
      expiresAt: clientPackages.expiresAt,
      durationMonths: clientPackages.durationMonths,
      validityDays: clientPackages.validityDays,
      clientName: clients.name,
      clientEmail: clients.email,
      clientId: clients.id,
      classPackageName: classPackages.name,
      ptPackageName: ptPackages.name,
      boundInstructorName: staffUsers.name,
      purchaseId: clientPackages.purchaseId,
      purchasePaidSgd: purchases.amountPaidSgd,
      packagePaidSgd: clientPackages.amountPaidSgd,
      crossLocationPaidSgd: clientPackages.crossLocationPaidSgd,
    })
    .from(clientPackages)
    .innerJoin(clients, eq(clients.id, clientPackages.clientId))
    // The Bound Instructor a PT package's sessions are with. Left, and
    // null on every open package and every other kind.
    .leftJoin(staffUsers, eq(staffUsers.id, clientPackages.boundInstructorId))
    .leftJoin(classPackages, eq(classPackages.id, clientPackages.sourceClassPackageId))
    .leftJoin(ptPackages, eq(ptPackages.id, clientPackages.sourcePtPackageId))
    .leftJoin(purchases, eq(purchases.id, clientPackages.purchaseId))
    .where(and(eq(clientPackages.tenantId, tenantId), eq(clientPackages.id, clientPackageId)))
    .limit(1)
  if (!row) throw new NotFoundError('client_package_not_found', { clientPackageId })

  const receipt = await purchaseReceipt(tenantId, salePurchaseId ?? row.purchaseId)

  const { slug, variables } = composePurchaseEmail({
    kind: row.kind,
    isTrial: row.isTrial,
    clientName: row.clientName,
    packageName: row.classPackageName ?? row.ptPackageName ?? 'Your package',
    creditsOrSessions: row.creditsOrSessions,
    expiresAt: row.expiresAt,
    durationMonths: row.durationMonths,
    validityDays: row.validityDays,
    boundInstructorName: row.boundInstructorName,
    // The sale's own figure: what the Purchase collected, which is
    // the plan and any Cross-Location Add-On bought with it. A free purchase
    // is granted with no Purchase on the package, and the package records
    // what it cost — zero.
    amountPaidSgd:
      row.purchasePaidSgd ??
      toSgd(toCents(row.packagePaidSgd) + toCents(row.crossLocationPaidSgd ?? 0)),
    receiptUrl: receipt ? await receiptPageUrl(tenantId, receipt.id) : null,
    accountUrl: await accountUrlFor(tenantId),
    timezone: await tenantTimezone(tenantId),
  })

  return withReceipt(
    {
      tenantId,
      slug,
      recipient: { email: row.clientEmail, userId: row.clientId, userKind: 'client' },
      variables,
    },
    receipt,
  )
}

/**
 * Confirm a paid corporate package (be-client § Corporate branch, step 5): the
 * package, what was paid for it, and that the studio now arranges the session.
 * No credits, so none of the package confirmation's sentences apply.
 *
 * Called once the delivery that made the Corporate Request has committed, so
 * a delivery that rolled back never mailed anyone. It carries the Receipt of
 * the Purchase the request names.
 *
 * A package with nothing to pay (`paymentIntentId` null) is confirmed the same
 * way, from the zero-total Purchase the request names, and its S$0.00 Receipt.
 */
export async function sendCorporatePurchaseEmail(
  tenantId: string,
  corporateRequestId: string,
  paymentIntentId: string | null,
): Promise<void> {
  try {
    await sendTemplatedEmail(await corporateEmail(tenantId, corporateRequestId, paymentIntentId))
  } catch (err) {
    reportError(err, 'corporate purchase confirmation email failed', {
      scope: 'purchase-email',
      tenantId,
      corporateRequestId,
    })
  }
}

/** The corporate confirmation (`sendCorporatePurchaseEmail`), composed. Throws when the request is not there. */
async function corporateEmail(
  tenantId: string,
  corporateRequestId: string,
  paymentIntentId: string | null,
): Promise<SendInput> {
  const [row] = await db
    .select({
      clientName: clients.name,
      clientEmail: clients.email,
      clientId: clients.id,
      packageName: corporatePackages.name,
      purchaseId: corporateRequests.purchaseId,
      purchasePaidSgd: purchases.amountPaidSgd,
    })
    .from(corporateRequests)
    .innerJoin(clients, eq(clients.id, corporateRequests.clientId))
    .innerJoin(corporatePackages, eq(corporatePackages.id, corporateRequests.corporatePackageId))
    .leftJoin(purchases, eq(purchases.id, corporateRequests.purchaseId))
    .where(and(eq(corporateRequests.tenantId, tenantId), eq(corporateRequests.id, corporateRequestId)))
    .limit(1)
  // Not a refusal anyone is shown: reported by the caller, with the ids.
  if (!row) throw new Error('corporate request not found')

  const payment = paymentIntentId
    ? (
        await db
          .select({
            paymentSgd: stripePayments.amountSgd,
            purchasePaidSgd: purchases.amountPaidSgd,
          })
          .from(stripePayments)
          .leftJoin(purchases, eq(purchases.id, stripePayments.purchaseId))
          .where(and(eq(stripePayments.tenantId, tenantId), eq(stripePayments.paymentIntentId, paymentIntentId)))
          .limit(1)
      )[0]
    : row.purchasePaidSgd != null
      ? { paymentSgd: row.purchasePaidSgd, purchasePaidSgd: row.purchasePaidSgd }
      : undefined
  if (!payment) throw new Error(`no payment ${paymentIntentId ?? '(free)'} for the corporate request`)

  return withReceipt(
    {
      tenantId,
      slug: 'corporate_purchase_confirmed',
      recipient: { email: row.clientEmail, userId: row.clientId, userKind: 'client' },
      variables: {
        client_name: row.clientName,
        package_name: row.packageName,
        // The sale's figure, as on every other confirmation.
        amount_paid: amountPaid(payment.purchasePaidSgd ?? payment.paymentSgd),
        // The member's Receipt (`withReceipt`); where the request is only
        // for a request no Receipt was issued for: an escaped empty href
        // is a link to nowhere.
        receipt_url: await corporateRequestsUrlFor(tenantId),
      },
    },
    await purchaseReceipt(tenantId, row.purchaseId),
  )
}

/**
 * Send the Receipt of a sale that has no confirmation of its own:
 * Merch, paid or free, and a standalone Cross-Location Add-On. Neither grants
 * a package or books a place, so `purchase_receipt` is the whole email: the
 * studio's copy naming what was bought and what it cost, and under it the
 * Receipt itself, its PDF and its link (`withReceipt`).
 *
 * Called once the delivery that issued the Receipt has committed. A Purchase
 * with no Receipt sends nothing, and says so in a report: this email exists
 * only to carry one. It goes to the member's current address, as every
 * confirmation does.
 */
export async function sendPurchaseReceiptEmail(tenantId: string, purchaseId: string): Promise<void> {
  try {
    const receipt = await purchaseReceipt(tenantId, purchaseId)
    if (!receipt) throw new NotFoundError('receipt_not_found', { purchaseId })
    await sendTemplatedEmail(await purchaseReceiptEmail(tenantId, receipt))
  } catch (err) {
    reportError(err, 'purchase receipt email failed', {
      scope: 'purchase-email',
      tenantId,
      purchaseId,
    })
  }
}

/** The `purchase_receipt` email (`sendPurchaseReceiptEmail`), composed. Throws when the Receipt names no member. */
async function purchaseReceiptEmail(tenantId: string, receipt: ReceiptRow): Promise<SendInput> {
  if (!receipt.clientId) throw new Error('the Receipt names no member')

  const [member] = await db
    .select({ id: clients.id, name: clients.name, email: clients.email })
    .from(clients)
    .where(and(eq(clients.tenantId, tenantId), eq(clients.id, receipt.clientId)))
    .limit(1)
  if (!member) throw new NotFoundError('client_not_found', { clientId: receipt.clientId })

  return withReceipt(
    {
      tenantId,
      slug: 'purchase_receipt',
      recipient: { email: member.email, userId: member.id, userKind: 'client' },
      variables: {
        client_name: member.name,
        // What the Receipt calls it, so the copy and the block agree.
        item_name: receiptItem(receipt.lines),
        amount_paid: amountPaid(receipt.totalSgd),
      },
    },
    receipt,
  )
}

/**
 * Confirm one workshop booking, paid or free. The free path is the worst case
 * in the set — it produces a confirmed booking with a QR code and a date, so it
 * must send too.
 *
 * Fills the workshop template's declared variables and carries the place's
 * Receipt, whose Purchase the booking names, paid or free. A place staff add
 * once its days are over sends nothing: nobody is told "you're booked" for
 * something already past. Its Receipt is in their account all the same.
 */
export async function sendWorkshopPurchaseEmail(
  tenantId: string,
  bookingId: string,
): Promise<void> {
  try {
    if (await addedAfterItEnded(tenantId, bookingId)) return
    await sendTemplatedEmail(await workshopEmail(tenantId, bookingId))
  } catch (err) {
    reportError(err, 'workshop confirmation email failed', {
      scope: 'purchase-email',
      tenantId,
      bookingId,
    })
  }
}

/** Whether staff sold this place, and the last day its tier covers has ended. */
async function addedAfterItEnded(tenantId: string, bookingId: string): Promise<boolean> {
  const [row] = await db
    .select({ metadata: purchases.metadata, endsAt: sql<string | null>`max(${workshopDays.endsAt})` })
    .from(bookings)
    .innerJoin(purchases, eq(purchases.id, bookings.purchaseId))
    .innerJoin(workshopTierDays, eq(workshopTierDays.workshopTierId, bookings.workshopTierId))
    .innerJoin(workshopDays, eq(workshopDays.id, workshopTierDays.workshopDayId))
    .where(and(eq(bookings.tenantId, tenantId), eq(bookings.id, bookingId)))
    .groupBy(purchases.metadata)
  if (!row?.endsAt || new Date(row.endsAt) > clockNow()) return false
  return (row.metadata as Record<string, string> | null)?.sold_by === SOLD_BY_STAFF.sold_by
}

/** The workshop confirmation (`sendWorkshopPurchaseEmail`), composed. Throws when the booking is not there. */
async function workshopEmail(tenantId: string, bookingId: string): Promise<SendInput> {
  const [row] = await db
    .select({
      code: bookings.code,
      workshopTierId: bookings.workshopTierId,
      workshopName: workshops.name,
      locationName: locations.name,
      clientName: clients.name,
      clientEmail: clients.email,
      clientId: clients.id,
      purchaseId: bookings.purchaseId,
      purchasePaidSgd: purchases.amountPaidSgd,
      bookingPaidSgd: bookings.amountPaidSgd,
    })
    .from(bookings)
    .innerJoin(clients, eq(clients.id, bookings.clientId))
    .innerJoin(workshops, eq(workshops.id, bookings.workshopId))
    .innerJoin(locations, eq(locations.id, workshops.locationId))
    .leftJoin(purchases, eq(purchases.id, bookings.purchaseId))
    .where(
      and(
        eq(bookings.tenantId, tenantId),
        eq(bookings.id, bookingId),
        eq(bookings.kind, 'workshop'),
      ),
    )
    .limit(1)
  if (!row) throw new NotFoundError('workshop_booking_not_found', { bookingId })

  const firstDay = row.workshopTierId ? (await firstWorkshopDays(tenantId, [row.workshopTierId])).get(row.workshopTierId) : undefined

  return withReceipt(
    {
      tenantId,
      slug: 'workshop_purchase_confirmed',
      recipient: { email: row.clientEmail, userId: row.clientId, userKind: 'client' },
      variables: {
        client_name: row.clientName,
        workshop_name: row.workshopName,
        date: firstDay ? (await sessionTimeFormat(tenantId)).format(firstDay) : 'See your account for the date',
        location: row.locationName,
        booking_url: await workshopBookingsUrlFor(tenantId),
        code: row.code,
        // The sale's figure; a place booked before free places had a
        // Purchase records the zero it cost (required on every workshop place).
        amount_paid: amountPaid(row.purchasePaidSgd ?? row.bookingPaidSgd ?? '0.00'),
        // The member's Receipt (`withReceipt`); the account page only for
        // a place no Receipt was issued for.
        receipt_url: await accountUrlFor(tenantId),
      },
    },
    await purchaseReceipt(tenantId, row.purchaseId),
  )
}
