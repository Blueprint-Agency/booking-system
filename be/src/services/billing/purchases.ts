/**
 * The Purchase record: what was bought, what it costs, how much has been paid.
 *
 * Every sale opens one — a plan, a workshop, Merch, a standalone Cross-Location
 * Add-On alike — and every payment the provider confirms is written against it.
 * The grant then depends on one question and not on the payment that triggered
 * it: is there anything still outstanding?
 *
 * A sale paid in full at the first attempt settles on that first payment; a
 * part payment leaves the Purchase open until the Balance reaches zero.
 */
import { and, eq, ne } from 'drizzle-orm'

import { db } from '../../db'
import { purchases, stripePayments } from '../../db/schema/ledger'
import { toCents, toSgd } from '../../shared/money'
import type { BillingAddress } from '../billing-details/billing-details'
import { issueReceipt, stampReceiptRefunded } from '../receipts/issue'
import { amountPaidCents, isSettled, outstandingCents, type PaymentEvidence } from './balance'
import type { PartRefund, RefundReversal } from './part-refunds'
import { linesTotalCents, type PurchaseLine } from './purchase-lines'
import type { ProcessorColumns } from './sale-processor'

export type PurchaseRow = typeof purchases.$inferSelect
export type PurchaseKind = PurchaseRow['kind']

export interface OpenPurchaseInput {
  /** Named by the caller so asking twice is one sale (`packages/staff-sale.ts`); made here otherwise. */
  id?: string
  tenantId: string
  clientId: string
  kind: PurchaseKind
  /** The whole charge, in cents, exactly as the checkout lines add up. */
  totalCents: number
  /** What the webhook will grant from, frozen beside the price. */
  metadata: Record<string, string>
  /**
   * What was in the sale, line by line, frozen beside the price. Empty
   * only where nothing knows them: a payment from a session opened before
   * Purchases existed, which the webhook gives a Purchase after the fact.
   */
  lines: PurchaseLine[]
  /**
   * Who the sale is billed to: the member's chosen Billing details,
   * copied. Every member checkout names a set, free ones included, except
   * a trial's, which may name none. Otherwise null only where no member
   * checkout opened the sale, as the webhook's fallback for a session from
   * before Purchases existed.
   */
  billTo?: BillingAddress | null
  /** Who processed it, on a sale staff added. Left out of any other, which reads as its customer's. */
  processor?: ProcessorColumns
}

/**
 * A Purchase's lines are what its total is made of, so lines that add up to
 * anything else are a checkout that priced the sale twice and got two answers.
 * Refused before the row is written: a Receipt built from them would print a
 * total the member was not charged.
 */
function assertLinesMakeTotal(lines: PurchaseLine[], totalCents: number): void {
  if (lines.length > 0 && linesTotalCents(lines) !== totalCents) {
    throw new Error(`purchase lines add up to ${linesTotalCents(lines)} cents, not the total ${totalCents}`)
  }
}

/**
 * Open a Purchase for a sale about to reach the payment provider.
 *
 * The price is frozen here and never recomputed. A free purchase never gets
 * this far: it skips the provider entirely and is granted on the spot, so there
 * is no money for a Purchase to own — see `grantsWithoutPaying`.
 */
export async function openPurchase(input: OpenPurchaseInput): Promise<PurchaseRow> {
  assertLinesMakeTotal(input.lines, input.totalCents)
  const [row] = await db
    .insert(purchases)
    .values({
      id: input.id,
      tenantId: input.tenantId,
      clientId: input.clientId,
      kind: input.kind,
      totalSgd: toSgd(input.totalCents),
      amountPaidSgd: '0.00',
      status: 'open',
      metadata: input.metadata,
      lines: input.lines,
      billTo: input.billTo ?? null,
      ...input.processor,
    })
    .returning()
  return row!
}

/**
 * A sale with nothing left to charge — a free product, or a discount that took
 * the total to zero. It skips the payment provider entirely and is granted on
 * the spot, so its Purchase is opened and closed in the same breath: a total of
 * zero leaves nothing outstanding, which is the same rule every other sale
 * settles by rather than an exception to it.
 *
 * It exists because a Purchase is the record of a sale, not of a payment. A
 * free trial pass and a $500 plan are both things a member acquired on a day,
 * and a history that shows only the ones that moved money is a history with
 * holes in it.
 *
 * Settled here, so its Receipt is issued here too: a S$0.00 Receipt
 * with no payments, in the same transaction as the sale, which is every free
 * path's — package, trial, Merch, corporate and workshop alike.
 */
export async function openSettledPurchase(
  input: Omit<OpenPurchaseInput, 'totalCents'>,
): Promise<PurchaseRow> {
  assertLinesMakeTotal(input.lines, 0)
  const [row] = await db
    .insert(purchases)
    .values({
      id: input.id,
      tenantId: input.tenantId,
      clientId: input.clientId,
      kind: input.kind,
      totalSgd: '0.00',
      amountPaidSgd: '0.00',
      status: 'paid',
      metadata: input.metadata,
      lines: input.lines,
      billTo: input.billTo ?? null,
      ...input.processor,
      settledAt: new Date(),
    })
    .returning()
  await issueReceipt(db, input.tenantId, row!.id)
  return row!
}

/**
 * Remember the checkout session now in flight against this Purchase.
 *
 * The session id is what the confirmation page's `sync-session` fallback and a
 * later resume both name, and one Purchase holds one at a time on purpose.
 */
export async function attachCheckoutSession(
  tenantId: string,
  purchaseId: string,
  checkoutSessionId: string,
): Promise<void> {
  await db
    .update(purchases)
    .set({ checkoutSessionId })
    .where(and(eq(purchases.tenantId, tenantId), eq(purchases.id, purchaseId)))
}

/**
 * The Purchase a webhook's session metadata names, or null when it names none.
 *
 * `lock` holds its row for the rest of the transaction (`FOR UPDATE`), and is
 * what a delivery that moves money on it asks for: a payment landing and a
 * refund unwinding then take turns on the Purchase, and whichever goes second
 * reads what the first left rather than a copy from before it (RFD-23). Every
 * path that holds a Purchase — the checkout webhook and the refund unwind
 * through this, a Resume and an Admin's refund of an Open Purchase through
 * their own reads — takes it before writing any of its payment rows, so no two
 * of them can each hold what the other is waiting for.
 */
export async function purchaseById(
  tenantId: string,
  purchaseId: string,
  { lock = false }: { lock?: boolean } = {},
): Promise<PurchaseRow | null> {
  const query = db
    .select()
    .from(purchases)
    .where(and(eq(purchases.tenantId, tenantId), eq(purchases.id, purchaseId)))
    .limit(1)
  const [row] = lock ? await query.for('update') : await query
  return row ?? null
}

export type PaymentProvider = (typeof stripePayments.$inferSelect)['provider']

/** The studio took this money itself, so it is the studio that returns it: no provider can. */
export const takenByStudio = (provider: PaymentProvider): boolean => provider !== 'stripe'

/** One payment on a Purchase, as the Refund path needs to see it. */
export interface PurchasePayment {
  paymentIntentId: string
  amountSgd: string
  status: 'pending' | 'succeeded' | 'refunded' | 'failed'
  /** Who took it — see `takenByStudio`. */
  provider: PaymentProvider
  /**
   * The account this payment was taken on; null is the platform's own.
   *
   * It travels with the payment because the Refund is issued *there* and not
   * wherever the studio sells today — and after a studio moves, one Purchase
   * can hold payments on two different accounts.
   */
  providerAccountId: string | null
  /**
   * When the portal asked the provider to return it. Set on a held
   * payment, it means that Refund is on its way and not to be asked for again.
   */
  refundRequestedAt: Date | null
  /** What has gone back on it in parts, on the provider's dashboard or to a Dispute. */
  partRefunds: PartRefund[]
  /** What had gone back on it and came back to the studio. */
  refundReversals: RefundReversal[]
  /** Where its latest Dispute stands, in the provider's words; null when it never had one. */
  disputeStatus: string | null
}

/**
 * Every payment written against a Purchase.
 *
 * A Refund walks these rather than being handed one intent: a Purchase settled
 * by two cards is returned by two provider calls, and the admin who pressed the
 * button pressed it once. Today every Purchase holds exactly one, so this
 * returns a list of one and the Refund is the single call it always was.
 */
export async function paymentsForPurchase(
  tenantId: string,
  purchaseId: string,
): Promise<PurchasePayment[]> {
  return db
    .select({
      paymentIntentId: stripePayments.paymentIntentId,
      amountSgd: stripePayments.amountSgd,
      status: stripePayments.status,
      provider: stripePayments.provider,
      providerAccountId: stripePayments.providerAccountId,
      refundRequestedAt: stripePayments.refundRequestedAt,
      partRefunds: stripePayments.partRefunds,
      refundReversals: stripePayments.refundReversals,
      disputeStatus: stripePayments.disputeStatus,
    })
    .from(stripePayments)
    .where(and(eq(stripePayments.tenantId, tenantId), eq(stripePayments.purchaseId, purchaseId)))
}

/**
 * One payment, read with its Purchase held, so a Refund, a Part Refund and a
 * Dispute landing on it at the same moment take turns. The Purchase first, as
 * every path that holds both does.
 */
export async function paymentWithPurchaseHeld(tenantId: string, paymentIntentId: string) {
  const where = and(eq(stripePayments.tenantId, tenantId), eq(stripePayments.paymentIntentId, paymentIntentId))
  const [found] = await db.select({ purchaseId: stripePayments.purchaseId }).from(stripePayments).where(where).limit(1)
  if (!found) return null
  await purchaseById(tenantId, found.purchaseId, { lock: true })
  const [payment] = await db.select().from(stripePayments).where(where).limit(1)
  return payment ?? null
}

/**
 * Stamp the Purchase refunded, once.
 *
 * `status <> 'refunded'` makes the write its own lock: two concurrent
 * deliveries of the same event both do the (idempotent) unwinding, and exactly
 * one of them gets a row back and sends the member's email.
 *
 * `amount_paid_sgd` goes to zero in the same write, because it means money
 * currently held and none is — the same reading `balance.ts` computes, where a
 * refunded payment counts for nothing. It is also what takes the Purchase out
 * of the refundable set, since a Refund is the whole purchase back.
 *
 * Its Receipt is stamped refunded in the same transaction, by the delivery
 * that wins the flip, so a redelivery never moves the date.
 */
export async function markPurchaseRefunded(
  tenantId: string,
  purchaseId: string,
): Promise<boolean> {
  const rows = await db
    .update(purchases)
    .set({ status: 'refunded', amountPaidSgd: '0.00' })
    .where(
      and(
        eq(purchases.tenantId, tenantId),
        eq(purchases.id, purchaseId),
        ne(purchases.status, 'refunded'),
      ),
    )
    .returning({ id: purchases.id })
  if (rows.length === 0) return false
  await stampReceiptRefunded(db, tenantId, purchaseId)
  return true
}

/**
 * The Balance of a Purchase some of whose payments are back and some still
 * held: what the payments still held add up to, from the payment rows. Its
 * status stays. The Refund is not complete until every payment is back, and a
 * paid Purchase put back to open would ask the member to pay again.
 */
export async function restateBalanceOnPartRefund(
  tenantId: string,
  purchaseId: string,
  payments: PaymentEvidence[],
): Promise<void> {
  await db
    .update(purchases)
    .set({ amountPaidSgd: toSgd(amountPaidCents(payments)) })
    .where(and(eq(purchases.tenantId, tenantId), eq(purchases.id, purchaseId)))
}

/**
 * Stamp the Purchase abandoned, once.
 *
 * The twin of `markPurchaseRefunded`, and separate from it because the two say
 * different things. **Refunded** is a sale unwound: something was delivered and
 * has been taken back. **Abandoned** is a sale that never happened — the member
 * stopped part-way, nothing was granted, and the money they had put down has
 * been returned. Collapsing them would make an abandoned purchase look like a
 * refund in the finance rows, subtracting from a Net it was never in.
 *
 * `status <> 'abandoned'` makes the write its own lock, exactly as the refund
 * flip does: two deliveries of the same event both walk the (idempotent) unwind
 * and exactly one gets a row back and sends the member's email. `refunded` is
 * excluded too, so a Purchase that somehow settled and was refunded between the
 * read and this write is never relabelled underneath it.
 */
export async function markPurchaseAbandoned(
  tenantId: string,
  purchaseId: string,
): Promise<boolean> {
  const rows = await db
    .update(purchases)
    .set({ status: 'abandoned', amountPaidSgd: '0.00' })
    .where(
      and(
        eq(purchases.tenantId, tenantId),
        eq(purchases.id, purchaseId),
        eq(purchases.status, 'open'),
      ),
    )
    .returning({ id: purchases.id })
  return rows.length > 0
}

export interface Settlement {
  /** True when nothing is outstanding — the only state in which anything is granted. */
  settled: boolean
  paidCents: number
  outstandingCents: number
}

/**
 * Recompute what has been paid, from the payment rows, and say whether the
 * Balance has reached zero.
 *
 * The stored `amount_paid_sgd` is written from the ledger, never added to: a
 * running total that a redelivery could increment twice is precisely the bug
 * this record exists to make impossible.
 *
 * `creditingIntentId` is the payment being processed right now, whose row the
 * webhook has inserted but not yet flipped to `succeeded` — that flip waits for
 * the grant, so that a crash between the two is recovered by the provider's
 * next redelivery. See `balance.ts`.
 */
export async function recomputeBalance(
  tenantId: string,
  purchase: PurchaseRow,
  creditingIntentId?: string | null,
  /** When the payment being processed was made, which for one delivered late is not now. */
  at: Date = new Date(),
): Promise<Settlement> {
  const rows = await db
    .select({
      paymentIntentId: stripePayments.paymentIntentId,
      amountSgd: stripePayments.amountSgd,
      status: stripePayments.status,
    })
    .from(stripePayments)
    .where(
      and(eq(stripePayments.tenantId, tenantId), eq(stripePayments.purchaseId, purchase.id)),
    )

  const totalCents = toCents(purchase.totalSgd)
  const paidCents = amountPaidCents(rows, creditingIntentId)
  const settled = isSettled(totalCents, paidCents)

  // A refunded Purchase stays refunded, and its Balance stays at zero. The
  // unwind is the later word on it, and a redelivery of the original payment —
  // which the provider will retry for days, and which the confirmation page's
  // `sync-session` fallback can replay by hand — must reopen neither. The
  // Balance matters as much as the status: `amount_paid_sgd` is what
  // says a purchase is refundable, so restoring it would put a Refund button
  // back on a plan already refunded.
  //
  // `abandoned` is closed for the same reason and more sharply: its
  // payments have all been returned, so a redelivery that reopened it would put
  // a Resume button in front of a member whose money is already back and offer
  // them a Balance to clear on a purchase the studio has written off.
  //
  // And a paid one never goes back to open: it has granted. Its Balance falls
  // short once one of its cards has gone back, and only a Refund of the rest
  // ends it (`restateBalanceOnPartRefund`) — reopened, the member would be asked
  // to pay again, and that Refund would leave the package standing (RFD-81).
  if (purchase.status !== 'refunded' && purchase.status !== 'abandoned') {
    await db
      .update(purchases)
      .set({
        amountPaidSgd: toSgd(paidCents),
        status: settled || purchase.status === 'paid' ? ('paid' as const) : ('open' as const),
        ...(settled && !purchase.settledAt ? { settledAt: at } : {}),
        // Money landed and the Balance did not close: this is a part payment,
        // and from here on the Purchase is one the front desk may meet. Stamped
        // once and never cleared — settling it later does not make it untrue
        // that the studio held money against nothing granted in between.
        ...(!settled && paidCents > 0 && !purchase.partPaidAt ? { partPaidAt: at } : {}),
      })
      .where(and(eq(purchases.tenantId, tenantId), eq(purchases.id, purchase.id)))
  }

  return { settled, paidCents, outstandingCents: outstandingCents(totalCents, paidCents) }
}
