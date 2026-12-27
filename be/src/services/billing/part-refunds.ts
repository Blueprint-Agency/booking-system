/**
 * Money that went back on a payment without returning all of it.
 *
 * The app never makes one: its Refund is always the whole Purchase
 * (`refunds.ts`). But the provider's dashboard lets a studio return any amount,
 * and a bank can rule against only part of a payment, so both arrive here and
 * are recorded for Finance. A **Part Refund** ends nothing: the package keeps
 * running and its bookings stand.
 */
import { and, eq } from 'drizzle-orm'
import { db } from '../../db'
import { stripePayments } from '../../db/schema/ledger'
import { toCents, toSgd } from '../../shared/money'

/** One entry of `stripe_payments.part_refunds`. */
export interface PartRefund {
  amount_sgd: string
  /** When it went back, ISO. */
  at: string
  /** The Dispute that took it, for one lost for less than the payment; absent on a dashboard refund. */
  dispute_id?: string
}

/** Everything that went back in parts. */
export const partRefundedCents = (parts: readonly PartRefund[]): number =>
  parts.reduce((total, p) => total + toCents(p.amount_sgd), 0)

/** What had already gone back in parts across a Purchase's payments: not in the money a Refund of it returns. */
export const partsReturnedCents = (payments: readonly { partRefunds: readonly PartRefund[] }[]): number =>
  payments.reduce((total, p) => total + partRefundedCents(p.partRefunds), 0)

/** What is left of a payment once its parts are off it: what a Refund of the rest returns. */
export const remainingCents = (p: { amountSgd: string; partRefunds: readonly PartRefund[] }): number =>
  Math.max(0, toCents(p.amountSgd) - partRefundedCents(p.partRefunds))

/**
 * The part a `charge.refunded` adds, or null when it adds none. The provider
 * states the running total returned on the charge, so the new part is what that
 * total has over the parts already recorded: a redelivery adds nothing, and
 * neither does an earlier event arriving after a later one.
 */
export function newPartRefund(parts: readonly PartRefund[], returnedCents: number, at: Date): PartRefund | null {
  const cents = returnedCents - partRefundedCents(parts.filter(p => !p.dispute_id))
  return cents > 0 ? { amount_sgd: toSgd(cents), at: at.toISOString() } : null
}

/** Write a payment's parts. The caller holds it (`purchaseById` with `lock`). */
export async function setPartRefunds(
  tenantId: string,
  payment: { paymentIntentId: string },
  partRefunds: PartRefund[],
): Promise<void> {
  await db
    .update(stripePayments)
    .set({ partRefunds })
    .where(and(eq(stripePayments.tenantId, tenantId), eq(stripePayments.paymentIntentId, payment.paymentIntentId)))
}
