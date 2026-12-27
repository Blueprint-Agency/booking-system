/**
 * Disputes: a member's bank asking for a card payment back (a chargeback).
 *
 * The studio answers in the provider's dashboard; this app only follows along.
 * While one is open, the package the payment bought pays for nothing new
 * (`disputeOpenSql`) and the bell tells an Admin until the studio has answered.
 * Then the bank decides:
 *   - won, or withdrawn: the hold comes off;
 *   - lost: the provider has given the member the money, and sends no
 *     `charge.refunded` for it. So a loss of the whole payment runs the Refund's
 *     own unwind here, and a loss of part of it is recorded as a Part Refund.
 */
import { and, asc, count, eq, inArray, sql } from 'drizzle-orm'
import type Stripe from 'stripe'
import { db, withTenant } from '../../db'
import { tenantForPaymentIntent } from '../../db/routing'
import { clients } from '../../db/schema/identity'
import { auditLog, purchases, stripePayments } from '../../db/schema/ledger'
import { toSgd } from '../../shared/money'
import { disputeOpen } from './balance'
import { addPartRefund, remainingCents } from './part-refunds'
import { paymentWithPurchaseHeld } from './purchases'
import { unwindRefundForTenant } from './refunds'

export type DisputeEventType = 'charge.dispute.created' | 'charge.dispute.updated' | 'charge.dispute.closed'

export const isDisputeEvent = (type: string): type is DisputeEventType =>
  type === 'charge.dispute.created' || type === 'charge.dispute.updated' || type === 'charge.dispute.closed'

export const disputedIntent = (dispute: Stripe.Dispute): string | null =>
  typeof dispute.payment_intent === 'string' ? dispute.payment_intent : (dispute.payment_intent?.id ?? null)

/**
 * Record what the provider says about a Dispute. Safe to run again: the
 * provider retries, and does not promise its events arrive in order.
 *
 * ponytail: a payment remembers its latest Dispute only. Two at once on one
 * payment needs two part disputes; if that shows up, make them rows of their own.
 */
export async function recordDispute(
  type: DisputeEventType,
  dispute: Stripe.Dispute,
  /** The studio whose endpoint this arrived on: picks between two studios holding one intent, as for a refund. */
  claimedTenantId: string,
  at: Date,
): Promise<void> {
  const intent = disputedIntent(dispute)
  const tenantId = intent && (await tenantForPaymentIntent(intent, claimedTenantId))
  // A charge this system never recorded: taken on the studio's account by something else.
  if (!intent || !tenantId) return

  await withTenant(tenantId, async () => {
    const payment = await paymentWithPurchaseHeld(tenantId, intent)
    if (!payment) return
    if (payment.disputeId === dispute.id) {
      // Decided already: this is a redelivery, or an earlier event arriving late.
      if (!disputeOpen(payment.disputeStatus)) return
      // Opened already, and it may have moved on since.
      if (type === 'charge.dispute.created') return
    }

    const dueBy = dispute.evidence_details?.due_by
    await db
      .update(stripePayments)
      .set({
        disputeId: dispute.id,
        disputeStatus: dispute.status,
        disputedAt: new Date(dispute.created * 1000),
        disputeDueAt: dueBy ? new Date(dueBy * 1000) : null,
      })
      .where(and(eq(stripePayments.tenantId, tenantId), eq(stripePayments.id, payment.id)))

    if (dispute.status !== 'lost' || payment.status === 'refunded') return

    // The one record of why a package ended with nobody pressing Refund.
    await db.insert(auditLog).values({
      tenantId,
      actorType: 'system',
      action: 'payment_dispute_lost',
      targetTable: 'stripe_payments',
      targetId: payment.id,
      payload: { purchaseId: payment.purchaseId, disputeId: dispute.id, amountSgd: toSgd(dispute.amount) },
    })
    if (dispute.amount >= remainingCents(payment)) return unwindRefundForTenant(intent)
    await addPartRefund(tenantId, payment, {
      amount_sgd: toSgd(dispute.amount),
      at: at.toISOString(),
      dispute_id: dispute.id,
    })
  })
}

/** A Dispute waiting on the studio's answer. */
export interface DisputeToAnswer {
  paymentId: string
  /** Null once the member is permanently deleted: the payment outlives them. */
  clientId: string | null
  clientName: string | null
  itemName: string
  amountSgd: string
  disputedAt: Date
  dueAt: Date | null
}

/** Only the ones the studio still has to answer: one the bank is reviewing leaves nothing to do. */
const toAnswer = (tenantId: string) =>
  and(
    eq(stripePayments.tenantId, tenantId),
    inArray(stripePayments.status, ['succeeded', 'pending']),
    inArray(stripePayments.disputeStatus, ['needs_response', 'warning_needs_response']),
  )

export async function countDisputesToAnswer(tenantId: string): Promise<number> {
  const [row] = await db.select({ n: count() }).from(stripePayments).where(toAnswer(tenantId))
  return Number(row?.n ?? 0)
}

/** The soonest deadline first. */
export async function listDisputesToAnswer(tenantId: string, limit: number): Promise<DisputeToAnswer[]> {
  const rows = await db
    .select({
      paymentId: stripePayments.id,
      clientId: stripePayments.clientId,
      clientName: clients.name,
      itemName: sql<string | null>`${purchases.metadata}->>'item_name'`,
      amountSgd: stripePayments.amountSgd,
      disputedAt: stripePayments.disputedAt,
      dueAt: stripePayments.disputeDueAt,
      createdAt: stripePayments.createdAt,
    })
    .from(stripePayments)
    .innerJoin(purchases, eq(purchases.id, stripePayments.purchaseId))
    .leftJoin(clients, eq(clients.id, stripePayments.clientId))
    .where(toAnswer(tenantId))
    .orderBy(asc(stripePayments.disputeDueAt), asc(stripePayments.disputedAt))
    .limit(limit)
  return rows.map(({ createdAt, ...r }) => ({
    ...r,
    itemName: r.itemName || 'Purchase',
    disputedAt: r.disputedAt ?? createdAt,
  }))
}
