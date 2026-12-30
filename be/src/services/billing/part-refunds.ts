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

/** One entry of `stripe_payments.refund_reversals`: money that went back, and came back to the studio. */
export interface RefundReversal {
  /** The provider's id for the refund that failed, or the Dispute that was won. */
  id: string
  reason: 'refund_failed' | 'dispute_won'
  amount_sgd: string
  /** When it had gone back, ISO; null where nothing on record says it did, so Finance has nothing to undo. */
  refunded_at: string | null
  /** When it came back, ISO. */
  reversed_at: string
  /** When the provider made the refund that failed, ISO; absent on a Dispute, and where the event did not say. */
  made_at?: string
}

type ReversiblePayment = Pick<
  typeof stripePayments.$inferSelect,
  'paymentIntentId' | 'amountSgd' | 'status' | 'refundedAt' | 'partRefunds' | 'refundReversals'
>

/** One return on a payment to undo. `madeAt` is when the provider made the refund, where it said. */
export interface Undo {
  id: string
  reason: RefundReversal['reason']
  cents: number | null
  at: Date
  madeAt?: Date
}

type HoldingAgain = Pick<ReversiblePayment, 'status' | 'refundedAt' | 'partRefunds' | 'refundReversals'> & {
  refundRequestedAt: null
}

/** What a refunded payment's last return gave back, as the part it becomes once the payment holds money again. */
const lastReturn = (payment: ReversiblePayment): PartRefund | null =>
  payment.status === 'refunded' && payment.refundedAt
    ? { amount_sgd: toSgd(remainingCents(payment)), at: payment.refundedAt.toISOString() }
    : null

/**
 * A payment once one return on it is undone. The return leaves `part_refunds`
 * (or `refunded_at`) for `refund_reversals`, and the payment holds money again.
 * What else went back stays, as parts.
 *
 * A failed refund is matched by its amount: the last of the money if that is
 * what it was, else a part of the same size, never one a Dispute took.
 */
export function reverseReturn(payment: ReversiblePayment, undo: Undo): HoldingAgain {
  const last = lastReturn(payment)
  const sameSize = (p: PartRefund) => !p.dispute_id && toCents(p.amount_sgd) === undo.cents
  const undone =
    last && (undo.cents === null || toCents(last.amount_sgd) === undo.cents)
      ? last
      : ([...payment.partRefunds].reverse().find(sameSize) ?? last)
  return {
    status: payment.status === 'refunded' ? 'succeeded' : payment.status,
    refundedAt: null,
    // Free to be asked for again: nothing is on its way any more.
    refundRequestedAt: null,
    partRefunds: [...payment.partRefunds, ...(last ? [last] : [])].filter(p => p !== undone),
    refundReversals: [
      ...payment.refundReversals,
      {
        id: undo.id,
        reason: undo.reason,
        amount_sgd: undone?.amount_sgd ?? toSgd(undo.cents ?? 0),
        refunded_at: undone?.at ?? null,
        reversed_at: undo.at.toISOString(),
        ...(undo.madeAt ? { made_at: undo.madeAt.toISOString() } : {}),
      },
    ],
  }
}

/**
 * A refunded payment once a part of it lost to a Dispute is won back: the loss
 * is off the books, as it is on a payment still held, and what the studio itself
 * refunded stays, at its own amount and day. The reversal is what tells an Admin
 * that the studio holds the part again; dated by nothing, it is no row in Finance.
 */
export function winBackPart(payment: ReversiblePayment, disputeId: string, at: Date): HoldingAgain {
  const last = lastReturn(payment)
  const won = payment.partRefunds.filter(p => p.dispute_id === disputeId)
  return {
    status: 'succeeded',
    refundedAt: null,
    refundRequestedAt: null,
    partRefunds: [...payment.partRefunds.filter(p => p.dispute_id !== disputeId), ...(last ? [last] : [])],
    refundReversals: [
      ...payment.refundReversals,
      {
        id: disputeId,
        reason: 'dispute_won',
        amount_sgd: toSgd(partRefundedCents(won)),
        refunded_at: null,
        reversed_at: at.toISOString(),
      },
    ],
  }
}

/**
 * What the provider counted as returned on the charge at `at` that has failed
 * since. An event states the charge's running total on its own day, so one that
 * comes late still counts a refund already undone here, which is not to be
 * recorded again; the rest of the total is.
 *
 * A refund made after `at` was in no such total. `from` is `at`, moved up to the
 * day the sale settled where the return was recorded no earlier than that. One
 * whose own day nobody said is taken to have been in it.
 */
export function failedSinceCents(reversals: readonly RefundReversal[], at: Date, from: Date): number {
  // To the second, as the provider dates its events (`unwindPayment` can record one 1ms later).
  const second = (iso: string) => Math.floor(new Date(iso).getTime() / 1000) * 1000
  return reversals
    .filter(r => r.reason === 'refund_failed' && new Date(r.reversed_at) >= at)
    .filter(r => {
      const made = r.made_at ?? r.refunded_at
      return made === null || second(made) <= from.getTime()
    })
    .reduce((total, r) => total + toCents(r.amount_sgd), 0)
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
