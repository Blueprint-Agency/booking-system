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
import { undoReturn } from './failed-refunds'
import { remainingCents, setPartRefunds, winBackPart } from './part-refunds'
import { paymentWithPurchaseHeld } from './purchases'
import { unwindRefundForTenant } from './refunds'

export type DisputeEventType = 'charge.dispute.created' | 'charge.dispute.updated' | 'charge.dispute.closed'

export const isDisputeEvent = (type: string): type is DisputeEventType =>
  type === 'charge.dispute.created' || type === 'charge.dispute.updated' || type === 'charge.dispute.closed'

export const disputedIntent = (dispute: Stripe.Dispute): string | null =>
  typeof dispute.payment_intent === 'string' ? dispute.payment_intent : (dispute.payment_intent?.id ?? null)

/**
 * Whether a lost Dispute took the whole of what was left of a payment. Not a
 * plain comparison: the provider converts a foreign card's dispute back at the
 * day's rate, so one over the whole charge can come a few percent short of it. A
 * member disputing part of a purchase asks for a good deal less than nine tenths.
 */
const tookItAll = (disputedCents: number, leftCents: number): boolean => disputedCents >= leftCents * 0.9

const DISPUTE_LOST = 'payment_dispute_lost'

/**
 * Whether losing this Dispute is what returned the payment. A loss on a payment
 * already refunded takes nothing, and only one that took something is recorded.
 */
async function tookThePayment(tenantId: string, paymentId: string, disputeId: string): Promise<boolean> {
  const [lost] = await db
    .select({ id: auditLog.id })
    .from(auditLog)
    .where(
      and(
        eq(auditLog.tenantId, tenantId),
        eq(auditLog.targetTable, 'stripe_payments'),
        eq(auditLog.targetId, paymentId),
        eq(auditLog.action, DISPUTE_LOST),
        sql`${auditLog.payload}->>'disputeId' = ${disputeId}`,
      ),
    )
    .limit(1)
  return lost !== undefined
}

/**
 * Record what the provider says about a Dispute. Safe to run again: the
 * provider retries, and does not promise its events arrive in order.
 *
 * ponytail: two limits, both rare. A payment remembers its latest Dispute only:
 * two at once on one payment needs two part disputes, and winning one lifts the
 * hold of both; if that shows up, make them rows of their own. And a loss counts
 * for no more than what was left of the payment, so a studio that had returned
 * part of it and then lost a dispute over all of it is out by more than Finance says.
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
    // Stripe can turn a loss into a win afterwards, and pays the money back.
    const wonLate =
      payment.disputeId === dispute.id && payment.disputeStatus === 'lost' && dispute.status === 'won'
    if (payment.disputeId === dispute.id) {
      // Decided already: this is a redelivery, or an earlier event arriving late.
      if (!disputeOpen(payment.disputeStatus) && !wonLate) return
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

    const taken = payment.partRefunds.some(p => p.dispute_id === dispute.id)
    const won = { id: dispute.id, reason: 'dispute_won', cents: null, at } as const
    if (wonLate && taken) {
      // The rest was refunded since: that Refund stays what it was, and the studio holds the part.
      if (payment.status === 'refunded') {
        return undoReturn(tenantId, payment, won, winBackPart(payment, dispute.id, at))
      }
      return setPartRefunds(tenantId, payment, payment.partRefunds.filter(p => p.dispute_id !== dispute.id))
    }
    if (wonLate && payment.status === 'refunded') {
      // Refunded before the loss, which then took nothing: the win gives nothing back.
      if (!(await tookThePayment(tenantId, payment.id, dispute.id))) return
      // The studio holds the money again from today. The package was Voided and its
      // bookings cancelled when it went, which cannot be put back by itself: the
      // bell asks an Admin to settle it with the member (`failed-refunds.ts`).
      return undoReturn(tenantId, payment, won)
    }
    if (dispute.status !== 'lost' || payment.status === 'refunded' || taken) return

    // The one record of why a package ended with nobody pressing Refund, and of
    // which returns were this Dispute's doing (`tookThePayment`).
    await db.insert(auditLog).values({
      tenantId,
      actorType: 'system',
      action: DISPUTE_LOST,
      targetTable: 'stripe_payments',
      targetId: payment.id,
      payload: { purchaseId: payment.purchaseId, disputeId: dispute.id, amountSgd: toSgd(dispute.amount) },
    })
    if (tookItAll(dispute.amount, remainingCents(payment))) return unwindRefundForTenant(intent, { at })
    await setPartRefunds(tenantId, payment, [
      ...payment.partRefunds,
      { amount_sgd: toSgd(dispute.amount), at: at.toISOString(), dispute_id: dispute.id },
    ])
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
