/**
 * Undo a confirmation staff made by mistake: the money was never there.
 *
 * The sale it recorded is not erased. It is closed as a refunded one is, its
 * Receipt with it, because the member was emailed that Receipt and the studio's
 * numbers run without gaps. The PayNow Payment then moves to a new open Purchase
 * on the same terms and waits for staff again, so confirming it later is an
 * ordinary confirmation with a Receipt of its own.
 *
 * Only while the member has used none of it. Undoing a sale they have booked
 * with would cancel classes over a slip of the studio's, so that one is refunded
 * instead, by the dialog that says what it cancels.
 */
import { and, eq, inArray, isNull, ne, or, sql } from 'drizzle-orm'
import { afterCommit, db } from '../../db'
import { bookings } from '../../db/schema/bookings'
import { creditMovements, purchases } from '../../db/schema/ledger'
import { clientPackages } from '../../db/schema/packages'
import { paynowPayments } from '../../db/schema/paynow'
import { corporateRequests, ptRequests } from '../../db/schema/schedule'
import { ConflictError, NotFoundError } from '../../shared/errors'
import { toCents } from '../../shared/money'
import { openPurchase, paymentsForPurchase, purchaseById, type PurchaseRow } from '../billing/purchases'
import { unwindRefundForTenant } from '../billing/refunds'
import { sendPaynowUndoneEmail } from '../notifications/send-notices'
import { forfeitStandsSql } from '../packages/ledger'
import { reholdPromoCode } from '../packages/promo-redemption'
import { audit, lockPayment, promoCodeOf } from './payments'

export async function undoPaynowConfirmation(tenantId: string, id: string, staffId: string): Promise<void> {
  await db.transaction(async () => {
    const row = await lockPayment(tenantId, id)
    if (!row) throw new NotFoundError('paynow_payment_not_found')
    if (row.status !== 'confirmed') {
      throw new ConflictError('paynow_payment_not_pending', {
        message: "This payment isn't confirmed, so there is nothing to undo.",
      })
    }
    const purchase = await purchaseById(tenantId, row.purchaseId, { lock: true })
    if (purchase?.status !== 'paid' || !purchase.clientId) throw new ConflictError('already_refunded')
    // The months it added are on the plan, among any the plan came with: nothing takes them off again.
    if (purchase.kind === 'cross_location_add_on') {
      throw new ConflictError('paynow_undo_refused', { message: 'An Add-On can’t be undone. Refund it instead.' })
    }
    if (await isInUse(tenantId, purchase)) {
      throw new ConflictError('paynow_undo_refused', {
        message:
          purchase.kind === 'corporate_package'
            ? 'This package’s session has already been scheduled, so it can’t be undone. Refund it instead.'
            : 'This customer has already used or booked with this purchase, so it can’t be undone. Refund it from their page instead.',
      })
    }

    const [payment] = (await paymentsForPurchase(tenantId, purchase.id)).filter(p => p.status === 'succeeded')
    if (!payment) throw new Error(`purchase ${purchase.id} is paid by paynow payment ${id} but holds no payment`)
    await unwindRefundForTenant(payment.paymentIntentId, { emailMember: false })
    if (promoCodeOf(purchase)) await reholdPromoCode(tenantId, payment.paymentIntentId)

    const reopened = await openPurchase({
      tenantId,
      clientId: purchase.clientId,
      kind: purchase.kind,
      totalCents: toCents(purchase.totalSgd),
      metadata: purchase.metadata as Record<string, string>,
      lines: purchase.lines,
      billTo: purchase.billTo,
      // Whoever staff said processed it still did. Nobody chosen, it stays the customer's.
      processor: purchase.processedBy
        ? { processedBy: purchase.processedBy, processedByStaffId: purchase.processedByStaffId }
        : undefined,
    })
    await db
      .update(paynowPayments)
      .set({ purchaseId: reopened.id, status: 'submitted', decidedAt: null, decidedByStaffId: null, rejectReason: null })
      .where(and(eq(paynowPayments.tenantId, tenantId), eq(paynowPayments.id, id)))
    await audit(tenantId, id, staffId, 'paynow_confirmation_undone', {
      purchaseId: purchase.id,
      reopenedPurchaseId: reopened.id,
      amountSgd: row.amountSgd,
    })
  })
  // They hold a Receipt for something no longer on their account. Never throws.
  afterCommit(() => sendPaynowUndoneEmail(tenantId, id))
}

/** Has the member booked, attended or added to what this sale granted? */
async function isInUse(tenantId: string, purchase: PurchaseRow): Promise<boolean> {
  // A workshop place is the sale itself, so it counts only once they came or did not.
  const [place] = await db
    .select({ id: bookings.id })
    .from(bookings)
    .where(
      and(
        eq(bookings.tenantId, tenantId),
        eq(bookings.purchaseId, purchase.id),
        or(eq(bookings.state, 'no_show'), ne(bookings.checkInState, 'pending')),
      ),
    )
    .limit(1)
  if (place) return true

  // Held, so it can't be scheduled between this read and the undo.
  const [request] = await db
    .select({ status: corporateRequests.status })
    .from(corporateRequests)
    .where(and(eq(corporateRequests.tenantId, tenantId), eq(corporateRequests.purchaseId, purchase.id)))
    .for('update')
  if (request?.status === 'scheduled' || request?.status === 'attended') return true

  // Held, so a booking made at this moment is either counted here or refused after.
  const [pkg] = await db
    .select({ id: clientPackages.id })
    .from(clientPackages)
    .where(and(eq(clientPackages.tenantId, tenantId), eq(clientPackages.purchaseId, purchase.id)))
    .for('update')
  if (!pkg) return false

  const [booking] = await db
    .select({ id: bookings.id })
    .from(bookings)
    .where(
      and(eq(bookings.tenantId, tenantId), eq(bookings.clientPackageId, pkg.id), ne(bookings.state, 'cancelled')),
    )
    .limit(1)
  if (booking) return true

  const [ptRequest] = await db
    .select({ id: ptRequests.id })
    .from(ptRequests)
    .where(
      and(
        eq(ptRequests.tenantId, tenantId),
        eq(ptRequests.debitedClientPackageId, pkg.id),
        inArray(ptRequests.status, ['pending', 'scheduled']),
      ),
    )
    .limit(1)
  if (ptRequest) return true

  // A credit a late cancel or a no-show kept, unless it was returned since, or
  // a balance staff have changed: confirming again would grant the whole
  // package afresh.
  const [movement] = await db
    .select({ id: creditMovements.id })
    .from(creditMovements)
    .where(
      and(
        eq(creditMovements.tenantId, tenantId),
        eq(creditMovements.clientPackageId, pkg.id),
        or(
          eq(creditMovements.cause, 'adjusted'),
          and(inArray(creditMovements.cause, ['kept', 'no_show']), forfeitStandsSql('credit_movements')),
        ),
      ),
    )
    .limit(1)
  if (movement) return true

  // An Add-On for the plan, with money of its own: paid, or still being paid
  // for on a card page (a day at most) or by PayNow. It names this package, not
  // the one a new confirmation would grant.
  const [addOn] = await db
    .select({ id: purchases.id })
    .from(purchases)
    .leftJoin(
      paynowPayments,
      and(eq(paynowPayments.tenantId, purchases.tenantId), eq(paynowPayments.purchaseId, purchases.id)),
    )
    .where(
      and(
        eq(purchases.tenantId, tenantId),
        eq(purchases.kind, 'cross_location_add_on'),
        sql`${purchases.metadata}->>'client_package_id' = ${pkg.id}`,
        or(
          eq(purchases.status, 'paid'),
          and(
            eq(purchases.status, 'open'),
            or(
              eq(paynowPayments.status, 'submitted'),
              and(
                or(isNull(paynowPayments.id), eq(paynowPayments.status, 'awaiting')),
                sql`${purchases.createdAt} > now() - interval '24 hours'`,
              ),
            ),
          ),
        ),
      ),
    )
    .limit(1)
  return Boolean(addOn)
}
