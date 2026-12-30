/**
 * Money that had gone back to the member and is the studio's again.
 *
 * Two things do it, both days or weeks later: the member's bank could not take a
 * refund, so the provider returned it (`charge.refund.updated`, status `failed`,
 * or `canceled` in the dashboard); or a Dispute the studio lost was turned into
 * a win. Either way the payment holds money again, and Finance counts it from
 * the day it came back: the month it left is closed and stays as it was.
 *
 * What the return ended stays ended. A Voided package's classes were cancelled
 * and its seats given away, which cannot be put back by itself, so the bell tells
 * an Admin, who settles it with the member: returns the money another way, or
 * gives them a package.
 */
import { and, desc, eq, sql, type SQL } from 'drizzle-orm'
import type Stripe from 'stripe'
import { db, withTenant } from '../../db'
import { tenantForPaymentIntent } from '../../db/routing'
import { attentionDismissals } from '../../db/schema/attention'
import { clients } from '../../db/schema/identity'
import { auditLog, purchases, stripePayments } from '../../db/schema/ledger'
import { reverseReturn, type RefundReversal, type Undo } from './part-refunds'
import { paymentsForPurchase, paymentWithPurchaseHeld, restateBalanceOnPartRefund } from './purchases'

/** The bell's kind for one, here so undoing a return can put a dismissed one back. */
export const MONEY_CAME_BACK = 'refund_returned_to_studio'

/**
 * `charge.refund.updated` is the one our endpoints subscribe to; the other two
 * are its names on later API versions, which an endpoint made by hand may use.
 */
export const isRefundUpdateEvent = (type: string): boolean =>
  type === 'charge.refund.updated' || type === 'refund.updated' || type === 'refund.failed'

export const refundedIntent = (refund: Stripe.Refund): string | null =>
  typeof refund.payment_intent === 'string' ? refund.payment_intent : (refund.payment_intent?.id ?? null)

/** Record a refund the provider could not complete. Safe to run again: each refund is undone once. */
export async function recordFailedRefund(refund: Stripe.Refund, claimedTenantId: string, at: Date): Promise<void> {
  // Any other update (its bank reference, a note) says nothing about where the money is.
  if (refund.status !== 'failed' && refund.status !== 'canceled') return
  const intent = refundedIntent(refund)
  const tenantId = intent && (await tenantForPaymentIntent(intent, claimedTenantId))
  // A charge this system never recorded.
  if (!intent || !tenantId) return
  await withTenant(tenantId, async () => {
    const payment = await paymentWithPurchaseHeld(tenantId, intent)
    if (!payment || payment.refundReversals.some(r => r.id === refund.id)) return
    await undoReturn(tenantId, payment, {
      id: refund.id,
      reason: 'refund_failed',
      cents: refund.amount,
      at,
      ...(refund.created ? { madeAt: new Date(refund.created * 1000) } : {}),
    })
  })
}

/**
 * Undo one return on a payment the caller holds (`paymentWithPurchaseHeld`).
 * `after` is the payment once it is undone, where that is not the return `undo` finds.
 */
export async function undoReturn(
  tenantId: string,
  payment: typeof stripePayments.$inferSelect,
  undo: Undo,
  after = reverseReturn(payment, undo),
): Promise<void> {
  await db
    .update(stripePayments)
    .set(after)
    .where(and(eq(stripePayments.tenantId, tenantId), eq(stripePayments.id, payment.id)))
  // Money held again, so there is something to refund again.
  await restateBalanceOnPartRefund(tenantId, payment.purchaseId, await paymentsForPurchase(tenantId, payment.purchaseId))
  // One already settled, and now again: it is news again.
  await db
    .delete(attentionDismissals)
    .where(
      and(
        eq(attentionDismissals.tenantId, tenantId),
        eq(attentionDismissals.kind, MONEY_CAME_BACK),
        eq(attentionDismissals.subjectId, payment.id),
      ),
    )
  await db.insert(auditLog).values({
    tenantId,
    actorType: 'system',
    action: undo.reason === 'refund_failed' ? 'payment_refund_failed' : 'payment_dispute_won_late',
    targetTable: 'stripe_payments',
    targetId: payment.id,
    payload: { purchaseId: payment.purchaseId, providerId: undo.id },
  })
}

/** A payment holding money that had once gone back, until it is returned or an Admin says it is settled. */
export interface ReturnedToStudio {
  paymentId: string
  purchaseId: string
  /** Null once the member is permanently deleted: the payment outlives them. */
  clientId: string | null
  clientName: string | null
  last: RefundReversal
}

const cameBack = (tenantId: string, extra: SQL) =>
  and(
    eq(stripePayments.tenantId, tenantId),
    eq(stripePayments.status, 'succeeded'),
    sql`${stripePayments.refundReversals} <> '[]'::jsonb`,
    extra,
  )

export async function countReturnedToStudio(tenantId: string, extra: SQL): Promise<number> {
  const [row] = await db.select({ n: sql<number>`count(*)::int` }).from(stripePayments).where(cameBack(tenantId, extra))
  return row?.n ?? 0
}

/** The latest first. */
export async function listReturnedToStudio(tenantId: string, extra: SQL, limit: number): Promise<ReturnedToStudio[]> {
  const rows = await db
    .select({
      paymentId: stripePayments.id,
      purchaseId: purchases.id,
      clientId: stripePayments.clientId,
      clientName: clients.name,
      reversals: stripePayments.refundReversals,
    })
    .from(stripePayments)
    .innerJoin(purchases, eq(purchases.id, stripePayments.purchaseId))
    .leftJoin(clients, eq(clients.id, stripePayments.clientId))
    .where(cameBack(tenantId, extra))
    .orderBy(desc(sql`${stripePayments.refundReversals}->-1->>'reversed_at'`))
    .limit(limit)
  return rows.map(({ reversals, ...r }) => ({ ...r, last: reversals.at(-1)! }))
}
