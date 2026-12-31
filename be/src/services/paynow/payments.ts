/**
 * PayNow Payments: a checkout the member pays by the studio's own QR, and staff
 * confirm.
 *
 * Three steps, each somebody's act. Checkout opens the Purchase and shows the QR
 * (`awaiting`); the member says they paid (`submitted`); staff find the money in
 * the studio's account and confirm it (`confirmed`), or do not (`rejected`).
 * Until staff decide, the member can cancel it, paid or not (`cancelled`).
 *
 * **What the member says never grants anything.** The Purchase stays open until
 * staff confirm, and confirming runs the same steps a paid card checkout does
 * (`deliverPaynowPayment`), on the terms frozen when the member was quoted.
 */
import { and, asc, count, desc, eq, inArray, isNotNull, or, sql, type SQL } from 'drizzle-orm'
import { afterCommit, db } from '../../db'
import { clients, staffUsers } from '../../db/schema/identity'
import { auditLog, purchases } from '../../db/schema/ledger'
import { clientPackages } from '../../db/schema/packages'
import { paynowPayments } from '../../db/schema/paynow'
import { AppError, BadRequestError, ConflictError, NotFoundError } from '../../shared/errors'
import type { ErrorCode } from '../../shared/error-codes'
import { sgdText, toCents } from '../../shared/money'
import { openCheckoutPurchase, type CheckoutSale } from '../billing/checkout-session'
import { paymentsForPurchase, purchaseById, type PurchaseRow } from '../billing/purchases'
import { unwindRefundForTenant } from '../billing/refunds'
import { deliverPaynowPayment } from '../billing/webhook-handler'
import { keepPromoCodeHold, reclaimPromoCodeHold, releasePromoCodeHold } from '../packages/promo-redemption'
import { assertWorkshopBookable } from '../workshops/book'
import { sendPaynowRejectedEmail } from '../notifications/send-notices'
import { fillMessage } from './message'
import { paynowOffered, paynowPayee } from './settings'

export type PaynowStatus = (typeof paynowPayments.$inferSelect)['status']

/** How long a member's unpaid QR is still offered back to them on their account page. */
const AWAITING_SHOWN = sql`interval '24 hours'`
/** How long a rejected payment stays on it, so the member learns why. */
const REJECTED_SHOWN = sql`interval '14 days'`
/** How many payments the staff page lists of those staff decided, and of those members cancelled. */
const HISTORY_LIMIT = 50

export interface PaynowPaymentView {
  id: string
  purchaseId: string
  kind: PurchaseRow['kind']
  itemName: string
  amountSgd: string
  status: PaynowStatus
  submittedAt: Date | null
  decidedAt: Date | null
  rejectReason: string | null
  /** Cancelled by a newer checkout with the same Promo Code, not by the member. */
  replaced: boolean
  createdAt: Date
}

const PAYMENT = {
  id: paynowPayments.id,
  purchaseId: paynowPayments.purchaseId,
  kind: purchases.kind,
  itemName: sql<string>`coalesce(nullif(${purchases.metadata}->>'item_name', ''), 'Purchase')`,
  amountSgd: paynowPayments.amountSgd,
  status: paynowPayments.status,
  submittedAt: paynowPayments.submittedAt,
  decidedAt: paynowPayments.decidedAt,
  rejectReason: paynowPayments.rejectReason,
  // Only somebody's own decision is dated: a newer checkout ends this one without one.
  replaced: sql<boolean>`(${paynowPayments.status} = 'cancelled' and ${paynowPayments.decidedAt} is null)`,
  createdAt: paynowPayments.createdAt,
}

/**
 * How many payments a member may have waiting on staff at once. Each keeps its
 * Promo Code's place for up to 14 days on the member's word alone, so there are
 * few; five is a plan, a private package, a workshop and two of merch, all paid
 * before the studio next looks.
 */
export const MOST_WAITING_ON_STAFF = 5

/**
 * 429 when the member already has that many. Holds the member's claims until the
 * caller's transaction ends, so two made at once are counted one after the other.
 * Asked before the QR is shown and again at "I've paid", since several can be
 * opened before any is claimed. One refused there stays open to claim later.
 */
async function assertMayClaimPayment(tenantId: string, clientId: string): Promise<void> {
  await db.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`paynow-claims:${tenantId}:${clientId}`}, 0))`)
  const [waiting] = await db
    .select({ n: count() })
    .from(paynowPayments)
    .innerJoin(purchases, eq(purchases.id, paynowPayments.purchaseId))
    .where(and(pendingPaynowWhere(tenantId), eq(purchases.clientId, clientId)))
  if (Number(waiting?.n ?? 0) < MOST_WAITING_ON_STAFF) return
  throw new AppError(429, 'too_many_requests', {
    message: `The studio is still checking ${MOST_WAITING_ON_STAFF} PayNow payments of yours. Once it has dealt with one, try again.`,
  })
}

/**
 * Open the Purchase and the PayNow Payment for it. The studio needs no Stripe
 * account of its own: no money goes through one.
 */
export async function beginPaynowPayment(sale: CheckoutSale): Promise<string> {
  if (!(await paynowOffered(sale.tenantId))) {
    throw new ConflictError('paynow_not_available', { message: "This studio isn't taking PayNow right now." })
  }
  await assertMayClaimPayment(sale.tenantId, sale.metadata.client_id!)
  const purchase = await openCheckoutPurchase(sale)
  const [row] = await db
    .insert(paynowPayments)
    .values({ tenantId: sale.tenantId, purchaseId: purchase.id, amountSgd: purchase.totalSgd })
    .returning({ id: paynowPayments.id })
  return row!.id
}

// ── The member ──────────────────────────────────────────────────────────────

/** One payment as its own page shows it, with the QR to pay and the message to send. */
export interface MemberPaynowPayment extends PaynowPaymentView {
  qrUrl: string | null
  whatsapp: { number: string; message: string } | null
}

const mine = (tenantId: string, clientId: string, extra: SQL | undefined) =>
  and(eq(paynowPayments.tenantId, tenantId), eq(purchases.clientId, clientId), extra)

export async function memberPaynowPayment(
  tenantId: string,
  clientId: string,
  id: string,
): Promise<MemberPaynowPayment> {
  const [row] = await db
    .select({ ...PAYMENT, memberName: clients.name })
    .from(paynowPayments)
    .innerJoin(purchases, eq(purchases.id, paynowPayments.purchaseId))
    .innerJoin(clients, eq(clients.id, purchases.clientId))
    .where(mine(tenantId, clientId, eq(paynowPayments.id, id)))
    .limit(1)
  if (!row) throw new NotFoundError('paynow_payment_not_found')
  const { memberName, ...payment } = row
  const payee = await paynowPayee(tenantId)
  return {
    ...payment,
    qrUrl: payment.status === 'awaiting' ? (payee?.qrUrl ?? null) : null,
    whatsapp: payee && {
      number: payee.whatsappNumber,
      message: fillMessage(payee.whatsappMessage, {
        package: payment.itemName,
        price: sgdText(toCents(payment.amountSgd)),
        name: memberName,
      }),
    },
  }
}

/** The payments the member's account page lists: waiting on them, waiting on staff, or lately rejected. */
export async function listMemberPaynowPayments(tenantId: string, clientId: string): Promise<PaynowPaymentView[]> {
  return db
    .select(PAYMENT)
    .from(paynowPayments)
    .innerJoin(purchases, eq(purchases.id, paynowPayments.purchaseId))
    .where(
      mine(
        tenantId,
        clientId,
        or(
          eq(paynowPayments.status, 'submitted'),
          and(eq(paynowPayments.status, 'awaiting'), sql`${paynowPayments.createdAt} > now() - ${AWAITING_SHOWN}`),
          and(eq(paynowPayments.status, 'rejected'), sql`${paynowPayments.decidedAt} > now() - ${REJECTED_SHOWN}`),
        ),
      ),
    )
    .orderBy(desc(paynowPayments.createdAt))
}

/**
 * The member says they have paid. Grants nothing: it puts the payment in front
 * of staff. A second tap finds it done.
 */
export async function submitPaynowPayment(tenantId: string, clientId: string, id: string): Promise<void> {
  const row = await lockPayment(tenantId, id)
  const purchase = row && (await purchaseById(tenantId, row.purchaseId))
  if (!row || purchase?.clientId !== clientId) throw new NotFoundError('paynow_payment_not_found')
  if (row.status === 'submitted' || row.status === 'confirmed') return
  if (row.status !== 'awaiting') {
    throw new ConflictError('paynow_payment_not_pending', {
      message: "This payment isn't open any more. If you've already paid, please contact the studio.",
    })
  }
  await assertMayClaimPayment(tenantId, clientId)
  await db
    .update(paynowPayments)
    .set({ status: 'submitted', submittedAt: new Date() })
    .where(and(eq(paynowPayments.tenantId, tenantId), eq(paynowPayments.id, id)))
  // Their place on a capped code outlasts the half-hour a checkout holds it:
  // they have paid the discounted price, and staff may be hours away.
  const promoCodeId = promoCodeOf(purchase)
  if (promoCodeId) await keepPromoCodeHold({ tenantId, promoCodeId, clientId })
}

/**
 * The member cancels a payment staff have not decided: one they never made, or
 * "I've paid" pressed by mistake. Nothing was granted, so nothing is undone: it
 * leaves their account and staff's list, and frees a held Promo Code. One they
 * had said they paid can still be confirmed, for a member who had after all. A
 * second tap finds it done.
 */
export async function cancelPaynowPayment(tenantId: string, clientId: string, id: string): Promise<void> {
  await db.transaction(async () => {
    const row = await lockPayment(tenantId, id)
    const purchase = row && (await purchaseById(tenantId, row.purchaseId))
    if (!row || purchase?.clientId !== clientId) throw new NotFoundError('paynow_payment_not_found')
    if (row.status === 'cancelled') return
    if (row.status !== 'awaiting' && row.status !== 'submitted') {
      throw new ConflictError('paynow_payment_not_pending', {
        message: "The studio has already dealt with this payment, so it can't be cancelled.",
      })
    }
    await db
      .update(paynowPayments)
      .set({ status: 'cancelled', decidedAt: new Date() })
      .where(and(eq(paynowPayments.tenantId, tenantId), eq(paynowPayments.id, id)))
    const promoCodeId = promoCodeOf(purchase)
    if (promoCodeId) await releasePromoCodeHold({ tenantId, promoCodeId, clientId })
  })
}

// ── Staff ───────────────────────────────────────────────────────────────────

export interface StaffPaynowPayment extends PaynowPaymentView {
  clientId: string
  clientName: string
  clientEmail: string
  clientPhone: string | null
  decidedByName: string | null
  /** Confirmed, and the money since sent back. */
  refunded: boolean
}

/** Payments waiting on staff. The list, its count and the bell all read this. */
export const pendingPaynowWhere = (tenantId: string) =>
  and(eq(paynowPayments.tenantId, tenantId), eq(paynowPayments.status, 'submitted'), eq(purchases.status, 'open'))

const staffRows = () =>
  db
    .select({
      ...PAYMENT,
      clientId: clients.id,
      clientName: clients.name,
      clientEmail: clients.email,
      clientPhone: clients.phone,
      decidedByName: staffUsers.name,
      refunded: sql<boolean>`${purchases.status} = 'refunded'`,
    })
    .from(paynowPayments)
    .innerJoin(purchases, eq(purchases.id, paynowPayments.purchaseId))
    .innerJoin(clients, eq(clients.id, purchases.clientId))
    .leftJoin(staffUsers, eq(staffUsers.id, paynowPayments.decidedByStaffId))

/** Payments to confirm, longest waiting first. One member's, with `clientId`. */
export async function listPendingPaynowPayments(
  tenantId: string,
  options: { clientId?: string; limit?: number } = {},
): Promise<StaffPaynowPayment[]> {
  const query = staffRows()
    .where(and(pendingPaynowWhere(tenantId), options.clientId ? eq(purchases.clientId, options.clientId) : undefined))
    .orderBy(asc(paynowPayments.submittedAt))
  return options.limit === undefined ? query : query.limit(options.limit)
}

export async function countPendingPaynowPayments(tenantId: string): Promise<number> {
  const [row] = await db
    .select({ n: count() })
    .from(paynowPayments)
    .innerJoin(purchases, eq(purchases.id, paynowPayments.purchaseId))
    .innerJoin(clients, eq(clients.id, purchases.clientId))
    .where(pendingPaynowWhere(tenantId))
  return Number(row?.n ?? 0)
}

/**
 * The latest payments that stopped waiting on staff, newest first: confirmed,
 * rejected, or taken back by the member. A checkout replaced before the member
 * said they paid was never in front of staff, so it is not here either.
 *
 * Cancelled ones have a limit of their own: members make them without staff, and
 * a run of them must not push out a confirmed sale, whose Refund button is here.
 */
export async function listDecidedPaynowPayments(tenantId: string): Promise<StaffPaynowPayment[]> {
  const latest = (statuses: PaynowStatus[]) =>
    staffRows()
      .where(
        and(
          eq(paynowPayments.tenantId, tenantId),
          inArray(paynowPayments.status, statuses),
          isNotNull(paynowPayments.submittedAt),
        ),
      )
      .orderBy(desc(paynowPayments.decidedAt))
      .limit(HISTORY_LIMIT)
  const decided = await latest(['confirmed', 'rejected'])
  const cancelled = await latest(['cancelled'])
  return [...decided, ...cancelled].sort((a, b) => (b.decidedAt?.getTime() ?? 0) - (a.decidedAt?.getTime() ?? 0))
}

export async function lockPayment(tenantId: string, id: string) {
  const [row] = await db
    .select()
    .from(paynowPayments)
    .where(and(eq(paynowPayments.tenantId, tenantId), eq(paynowPayments.id, id)))
    .for('update')
  return row ?? null
}

export const promoCodeOf = (purchase: PurchaseRow): string | null =>
  (purchase.metadata as Record<string, string>).promo_code_id || null

/**
 * Why a payment staff want to confirm cannot be granted, for each refusal the
 * grant can make. The money is in the studio's own account, so each one ends
 * with what staff can do about it: `undo`, which for a payment already off their
 * list is only to send the money back.
 */
const GRANT_REFUSALS: Partial<Record<ErrorCode, (undo: string) => string>> = {
  trial_already_used: undo =>
    `This member has already used their trial, so it can’t be added again. Please ${undo}.`,
  already_booked: undo => `This member already has a place in this workshop. Please ${undo}.`,
  workshop_full: undo =>
    `This workshop has filled up since they paid. Add a place to it and confirm again, or ${undo}.`,
  workshop_not_active: undo => `This workshop has been cancelled since they paid. Please ${undo}.`,
  workshop_tier_not_found: undo =>
    `This workshop option has been removed since they paid. Please ${undo}.`,
  cross_location_already_added: undo => `This member’s plan already covers every location. Please ${undo}.`,
  cross_location_plan_not_live: undo => `The plan this Add-On is for was taken back since they paid. Please ${undo}.`,
  promo_code_invalid: undo =>
    `This member has since used this payment’s promo code on another purchase, so it can’t be added at the discounted price. Please ${undo}.`,
  checkout_session_busy: () =>
    'This member has another payment page open with the same promo code. Wait a moment, then confirm again.',
}

/**
 * Staff have seen the money. Records it and grants what was bought, or refuses
 * and records nothing.
 *
 * A payment staff rejected, or the member cancelled after saying they paid, can
 * still be confirmed: money that shows up anyway is found this way. Two staff
 * confirming at once take turns on the row, and the second is told it is done.
 */
export async function confirmPaynowPayment(tenantId: string, id: string, staffId: string): Promise<void> {
  let undo = 'send the money back, then mark this payment as not received'
  try {
    await db.transaction(async () => {
      const row = await lockPayment(tenantId, id)
      if (!row) throw new NotFoundError('paynow_payment_not_found')
      const purchase = await purchaseById(tenantId, row.purchaseId, { lock: true })
      const confirmable = row.submittedAt !== null && row.status !== 'confirmed'
      if (!purchase?.clientId || purchase.status !== 'open' || !confirmable) {
        throw notPending(row.status)
      }
      // Rejected or cancelled, it gave its Promo Code back: it needs it again.
      if (row.status !== 'submitted') {
        undo = 'send the money back'
        const promoCodeId = promoCodeOf(purchase)
        if (promoCodeId) {
          await reclaimPromoCodeHold({
            tenantId,
            promoCodeId,
            clientId: purchase.clientId,
            productName: (purchase.metadata as Record<string, string>).item_name ?? '',
          })
        }
      }

      // A card is refused before it is charged for a full workshop, and the two
      // are seconds apart. Here they can be days apart, so it is asked again.
      const metadata = purchase.metadata as Record<string, string>
      if (purchase.kind === 'workshop') {
        await assertWorkshopBookable(tenantId, {
          clientId: purchase.clientId,
          workshopId: metadata.workshop_id!,
          workshopTierId: metadata.workshop_tier_id!,
        })
      }

      // Days apart again: the plan it extends may have been refunded or undone since.
      if (purchase.kind === 'cross_location_add_on' && (await planTakenBack(tenantId, metadata.client_package_id!))) {
        throw new ConflictError('cross_location_plan_not_live')
      }

      await deliverPaynowPayment(tenantId, {
        metadata: { ...metadata, purchase_id: purchase.id },
        paymentIntentId: paymentIdOf(purchase.id),
        capturedSgd: row.amountSgd,
      })
      // Invariant: this payment is the whole price, so delivering it settles the Purchase.
      const settled = await purchaseById(tenantId, purchase.id)
      if (settled?.status !== 'paid') throw new Error(`paynow payment ${id} was delivered but purchase ${purchase.id} is not paid`)

      await decide(tenantId, id, staffId, { status: 'confirmed', rejectReason: null })
      await audit(tenantId, id, staffId, 'paynow_payment_confirmed', { purchaseId: purchase.id, amountSgd: row.amountSgd })
    })
  } catch (err) {
    const message = err instanceof AppError ? GRANT_REFUSALS[err.code as ErrorCode] : undefined
    if (message) throw new ConflictError((err as AppError).code as ErrorCode, { message: message(undo) })
    throw err
  }
}

/** Whether the sale that granted this plan has been refunded, or its confirmation undone. */
async function planTakenBack(tenantId: string, clientPackageId: string): Promise<boolean> {
  const [plan] = await db
    .select({ status: purchases.status })
    .from(clientPackages)
    .innerJoin(purchases, and(eq(purchases.tenantId, clientPackages.tenantId), eq(purchases.id, clientPackages.purchaseId)))
    .where(and(eq(clientPackages.tenantId, tenantId), eq(clientPackages.id, clientPackageId)))
    .limit(1)
  return plan?.status === 'refunded'
}

/** Staff found no such payment. Nothing is granted, and the member is shown why. */
export async function rejectPaynowPayment(
  tenantId: string,
  id: string,
  reason: string,
  staffId: string,
): Promise<void> {
  const text = reason.trim()
  if (!text) throw new BadRequestError('invalid_request', { message: 'Say why, so the member knows what to do.' })
  await db.transaction(async () => {
    const row = await lockPayment(tenantId, id)
    if (!row) throw new NotFoundError('paynow_payment_not_found')
    if (row.status !== 'submitted') throw notPending(row.status)
    await decide(tenantId, id, staffId, { status: 'rejected', rejectReason: text })
    const purchase = await purchaseById(tenantId, row.purchaseId)
    const promoCodeId = purchase && promoCodeOf(purchase)
    if (promoCodeId && purchase.clientId) {
      await releasePromoCodeHold({ tenantId, promoCodeId, clientId: purchase.clientId })
    }
    await audit(tenantId, id, staffId, 'paynow_payment_rejected', { purchaseId: row.purchaseId, reason: text })
  })
  // The member is told, once the rejection has committed. Never throws.
  afterCommit(() => sendPaynowRejectedEmail(tenantId, id))
}

/**
 * Record that the studio sent a confirmed payment back, and undo what it
 * granted: the unwind a card's refund runs. For Merch and the like, which the
 * member's payments list refunds too (`issueSaleRefund`); a package or a workshop
 * place is refunded only from the member's page, which shows what was used.
 */
export async function refundPaynowPayment(
  tenantId: string,
  id: string,
  reason: string,
  staffId: string,
): Promise<void> {
  await db.transaction(async () => {
    const row = await lockPayment(tenantId, id)
    if (!row) throw new NotFoundError('paynow_payment_not_found')
    if (row.status !== 'confirmed') throw new ConflictError('purchase_not_refundable')
    const purchase = await purchaseById(tenantId, row.purchaseId, { lock: true })
    if (purchase?.status !== 'paid') throw new ConflictError('already_refunded')
    for (const payment of await paymentsForPurchase(tenantId, purchase.id)) {
      await unwindRefundForTenant(payment.paymentIntentId)
    }
    await audit(tenantId, id, staffId, 'paynow_payment_refunded', { purchaseId: row.purchaseId, reason: reason.trim() })
  })
}

/**
 * What the payment row carries in place of a provider's intent. The Purchase's
 * id, not the PayNow Payment's: one undone and confirmed again is a second
 * payment, on a second Purchase (`./undo.ts`).
 */
const paymentIdOf = (purchaseId: string) => `paynow_${purchaseId}`

const notPending = (status: PaynowStatus) =>
  new ConflictError('paynow_payment_not_pending', {
    message:
      status === 'confirmed'
        ? 'This payment has already been confirmed.'
        : status === 'rejected'
          ? 'This payment has already been marked as not received.'
          : status === 'cancelled'
            ? 'The customer has cancelled this payment.'
            : "This payment isn't waiting to be confirmed.",
  })

const decide = (
  tenantId: string,
  id: string,
  staffId: string,
  decision: { status: 'confirmed' | 'rejected'; rejectReason: string | null },
) =>
  db
    .update(paynowPayments)
    .set({ ...decision, decidedAt: new Date(), decidedByStaffId: staffId })
    .where(and(eq(paynowPayments.tenantId, tenantId), eq(paynowPayments.id, id)))

export const audit = (tenantId: string, id: string, staffId: string, action: string, payload: Record<string, unknown>) =>
  db.insert(auditLog).values({
    tenantId,
    actorStaffId: staffId,
    actorType: 'staff',
    action,
    targetTable: 'paynow_payments',
    targetId: id,
    payload,
  })
