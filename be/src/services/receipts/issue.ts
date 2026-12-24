/**
 * Issuing a Receipt. **The one way anything writes to `receipts`.**
 *
 * Called inside the transaction that settles a Purchase, wherever settlement
 * happens: the webhook, for every kind, once the payment that brings the
 * Balance to zero is banked, and `openSettledPurchase`, for every free path.
 * Never for a Complimentary Package (not a Purchase), an Open or Abandoned one
 * (not settled), or a migrated one (no settle path writes it). The Refund stamp
 * and the backfill reach it the same way. Settling and
 * issuing commit or roll back together: a delivery that fails leaves no
 * Receipt and hands its number back.
 *
 * Idempotent per Purchase. A webhook redelivery, or the confirmation page's
 * fallback racing the webhook, gets back the Receipt the first one issued —
 * with `issued: false`, so whoever sends the member's email sends it
 * from the delivery that issued it and from no other.
 */
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm'
import type { db } from '../../db'
import { clients } from '../../db/schema/identity'
import { purchases, receiptCounters, receipts, stripePayments } from '../../db/schema/ledger'
import { tenants, tenantSettings } from '../../db/schema/tenancy'
import type { PurchaseLine } from '../billing/purchase-lines'
import { DEFAULT_RECEIPT_PREFIX, displayNumber, receiptLines, receiptTotals, type ReceiptPayment } from './snapshot'

/** A handle that can read and write: the transaction the Purchase settles in. */
type ReceiptTx = Pick<typeof db, 'select' | 'insert' | 'update'>

export type ReceiptRow = typeof receipts.$inferSelect

/** A Purchase that can carry a Receipt: one paid in full, or since refunded. */
const RECEIPTED = new Set(['paid', 'refunded'])

async function existingReceipt(tx: ReceiptTx, tenantId: string, purchaseId: string): Promise<ReceiptRow | null> {
  const [row] = await tx
    .select()
    .from(receipts)
    .where(and(eq(receipts.tenantId, tenantId), eq(receipts.purchaseId, purchaseId)))
    .limit(1)
  return row ?? null
}

/**
 * Issue the Purchase's Receipt, or hand back the one it already has.
 *
 * Takes the studio's next number under a row lock on its counter, then writes
 * the snapshot: the studio's display name and receipt details (numbered under
 * its prefix as it stands now), the member's name and email, the
 * Purchase's lines and totals, and its payments as they stand in `tx`. Nothing
 * on it is ever recomputed.
 *
 * The Purchase must be settled in `tx` already, and its settling payment
 * banked, so the payment it prints is the one that paid.
 *
 * Dated now, the moment of the sale, unless `issuedAt` says otherwise: only
 * the backfill does, dating a Receipt for a sale made before Receipts
 * existed on the day that sale was paid.
 */
export async function issueReceipt(
  tx: ReceiptTx,
  tenantId: string,
  purchaseId: string,
  options: { issuedAt?: Date } = {},
): Promise<{ receipt: ReceiptRow; issued: boolean }> {
  const already = await existingReceipt(tx, tenantId, purchaseId)
  if (already) return { receipt: already, issued: false }

  const [purchase] = await tx
    .select()
    .from(purchases)
    .where(and(eq(purchases.tenantId, tenantId), eq(purchases.id, purchaseId)))
    .limit(1)
  // Invariant: only a settle path calls this, and only for a Purchase it found in this Tenant.
  if (!purchase) throw new Error(`issueReceipt: no purchase ${purchaseId} in tenant ${tenantId}`)
  // Invariant: a Receipt stands for a completed sale; an open or abandoned one is a caller's bug.
  if (!RECEIPTED.has(purchase.status)) {
    throw new Error(`issueReceipt: purchase ${purchaseId} is ${purchase.status}, not paid`)
  }

  // The studio's counter, made on its first Receipt. A second transaction
  // making it at the same moment waits here for the first to commit.
  await tx.insert(receiptCounters).values({ tenantId }).onConflictDoNothing()
  const [counter] = await tx
    .select({ nextNumber: receiptCounters.nextNumber })
    .from(receiptCounters)
    .where(eq(receiptCounters.tenantId, tenantId))
    .for('update')

  // Asked again under the lock. A delivery that raced this one and won has
  // committed by now, and its Receipt is the Receipt: taking a number here
  // as well would leave a gap where this one's insert failed.
  const raced = await existingReceipt(tx, tenantId, purchaseId)
  if (raced) return { receipt: raced, issued: false }

  // The studio's receipt details as they stand now: copied on, so a
  // later edit or prefix change reaches only the Receipts issued after it.
  const [seller] = await tx
    .select({
      name: tenants.name,
      displayName: tenantSettings.displayName,
      prefix: tenantSettings.receiptPrefix,
      businessName: tenantSettings.businessName,
      registrationNumber: tenantSettings.receiptRegistrationNumber,
      address: tenantSettings.receiptAddress,
      footer: tenantSettings.receiptFooter,
      // Its contact email: the reply-to address. Read through the mail
      // identity function, which answers for the tenant whose context is open:
      // the application role has no SELECT on the mail columns themselves.
      email: sql<string | null>`(SELECT reply_to FROM current_tenant_mail_identity())`,
    })
    .from(tenants)
    .leftJoin(tenantSettings, eq(tenantSettings.tenantId, tenants.id))
    .where(eq(tenants.id, tenantId))
    .limit(1)

  const [buyer] = purchase.clientId
    ? await tx
        .select({ name: clients.name, email: clients.email })
        .from(clients)
        .where(and(eq(clients.tenantId, tenantId), eq(clients.id, purchase.clientId)))
        .limit(1)
    : []

  const recorded = await tx
    .select({
      method: stripePayments.method,
      cardBrand: stripePayments.cardBrand,
      cardLast4: stripePayments.cardLast4,
      wallet: stripePayments.wallet,
      amountSgd: stripePayments.amountSgd,
      createdAt: stripePayments.createdAt,
      refundedAt: stripePayments.refundedAt,
    })
    .from(stripePayments)
    .where(
      and(
        eq(stripePayments.tenantId, tenantId),
        eq(stripePayments.purchaseId, purchaseId),
        inArray(stripePayments.status, ['succeeded', 'refunded']),
      ),
    )
    .orderBy(asc(stripePayments.createdAt))
  // The payments that paid it. One given back before the Purchase settled — a
  // card the studio returned from the provider's dashboard while another was
  // still held — paid nothing towards it: the Balance counted it for nothing
  // and the member paid that much again. One refunded since (the backfill
  // issues Receipts for sales already refunded) did pay it, and stays.
  const settledAt = purchase.settledAt
  const paid = recorded.filter(p => !(p.refundedAt && settledAt && p.refundedAt < settledAt))
  const payments: ReceiptPayment[] = paid.map(p => ({
    method: p.method,
    cardBrand: p.cardBrand,
    cardLast4: p.cardLast4,
    wallet: p.wallet,
    amountSgd: p.amountSgd,
    paidAt: p.createdAt.toISOString(),
  }))

  const itemName = (purchase.metadata as Record<string, string> | null)?.item_name || 'Purchase'
  const lines: PurchaseLine[] = receiptLines(purchase.lines, itemName, purchase.totalSgd)
  const number = counter!.nextNumber

  await tx
    .update(receiptCounters)
    .set({ nextNumber: sql`${receiptCounters.nextNumber} + 1` })
    .where(eq(receiptCounters.tenantId, tenantId))

  const [receipt] = await tx
    .insert(receipts)
    .values({
      tenantId,
      purchaseId,
      clientId: purchase.clientId,
      number,
      ...(options.issuedAt ? { issuedAt: options.issuedAt } : {}),
      displayNumber: displayNumber(seller!.prefix || DEFAULT_RECEIPT_PREFIX, number),
      // What the studio calls itself to members, as of now.
      sellerName: seller!.displayName || seller!.name,
      // The name it trades under, as of now.
      sellerBusinessName: seller!.businessName ?? seller!.name,
      sellerRegistrationNumber: seller!.registrationNumber,
      sellerAddress: seller!.address,
      sellerFooter: seller!.footer,
      sellerEmail: seller!.email?.trim() || null,
      buyerName: buyer?.name ?? null,
      buyerEmail: buyer?.email ?? null,
      // Bill to, as the Purchase copied it when it opened.
      billTo: purchase.billTo,
      kind: purchase.kind,
      lines,
      ...receiptTotals(lines, purchase.totalSgd),
      payments,
    })
    .returning()
  return { receipt: receipt!, issued: true }
}

/**
 * Stamp the Purchase's Receipt refunded: the one later change a Receipt
 * undergoes. Called in the transaction that marks the Purchase refunded
 * (`markPurchaseRefunded`), so the two commit or roll back together, and dated
 * by it. None of the figures move: a Refund is a fact about the money since,
 * not a correction of what was sold.
 *
 * Once. `refunded_at IS NULL` keeps the first date whatever reaches it again.
 * A Purchase with no Receipt — a migrated one — has nothing to stamp, and an
 * Abandoned one never reaches here.
 *
 * Dated now, as the Refund lands, unless `at` says otherwise: only the
 * backfill does, for a Refund that landed before Receipts existed.
 */
export async function stampReceiptRefunded(tx: ReceiptTx, tenantId: string, purchaseId: string, at?: Date): Promise<void> {
  await tx
    .update(receipts)
    .set({ refundedAt: at ?? sql`now()` })
    .where(and(eq(receipts.tenantId, tenantId), eq(receipts.purchaseId, purchaseId), isNull(receipts.refundedAt)))
}
