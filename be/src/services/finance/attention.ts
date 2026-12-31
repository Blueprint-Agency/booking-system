/**
 * What in the studio's money is waiting on an Admin, for Finance's summary.
 *
 * Read as of now and studio-wide: none of these belongs to a period or to an
 * Entity. Each is the rule the page that settles it already reads (PayNow
 * payments, a cancelled Workshop's places, Partial payments), so the count here
 * and the list there agree. Sessions with no pay are the fourth, and are the
 * overview's `unpriced_count`.
 */
import { and, count, eq, gt, sql } from 'drizzle-orm'
import { db } from '../../db'
import { bookings } from '../../db/schema/bookings'
import { clients } from '../../db/schema/identity'
import { purchases } from '../../db/schema/ledger'
import { paynowPayments } from '../../db/schema/paynow'
import { toCents } from '../../shared/money'
import { notDismissed } from '../attention/dismissed-subjects'
import { heldOnOpenPurchases } from '../billing/open-purchases'
import { listUnrefundedWorkshopPlaces } from '../billing/refunds'
import { pendingPaynowWhere } from '../paynow/payments'

interface CancelledWorkshop {
  workshop_id: string
  workshop_name: string
  amount_sgd: number
  /**
   * One per ticket. The member's page opens on its Purchase, which is where it
   * is refunded. A ticket paid for before the studio came to the platform has no
   * Purchase yet: it alone carries `booking_id`, for the page to open on, and
   * `by_hand`, because the admin gives that money back themselves.
   */
  places: {
    client_id: string
    client_name: string
    purchase_id: string | null
    booking_id?: string
    by_hand?: true
    amount_sgd: number
  }[]
}

export interface FinanceAttention {
  /** Members who say they paid by PayNow and wait on the studio to confirm it. */
  paynow: { count: number; amount_sgd: number }
  /** Cancelled Workshops whose tickets are still paid for, less any place whose payment an Admin chose to keep. */
  cancelled_workshops: { count: number; amount_sgd: number; customer_count: number; workshops: CancelledWorkshop[] }
  /** Open Purchases with money on them. Never revenue, so never in Net. */
  part_payments: { count: number; held_sgd: number }
}

export async function financeAttention(tenantId: string): Promise<FinanceAttention> {
  const [[paynow], places, [partPaid], heldSgd] = await Promise.all([
    db
      .select({ n: count(), total: sql<string | null>`sum(${paynowPayments.amountSgd})` })
      .from(paynowPayments)
      .innerJoin(purchases, eq(purchases.id, paynowPayments.purchaseId))
      .innerJoin(clients, eq(clients.id, purchases.clientId))
      .where(pendingPaynowWhere(tenantId)),
    listUnrefundedWorkshopPlaces(tenantId, notDismissed(tenantId, 'workshop_cancelled_unrefunded', bookings.id)),
    db
      .select({ n: count() })
      .from(purchases)
      .where(and(eq(purchases.tenantId, tenantId), eq(purchases.status, 'open'), gt(purchases.amountPaidSgd, '0'))),
    // The overview's own figure, less what has gone back in parts.
    heldOnOpenPurchases(tenantId),
  ])

  places.sort((a, b) => a.cancelledAt.getTime() - b.cancelledAt.getTime() || a.clientName.localeCompare(b.clientName))
  const byWorkshop = new Map<string, typeof places>()
  for (const p of places) byWorkshop.set(p.workshopId, [...(byWorkshop.get(p.workshopId) ?? []), p])
  const held = (of: readonly { amountSgd: string }[]) => of.reduce((cents, p) => cents + toCents(p.amountSgd), 0) / 100

  return {
    paynow: { count: Number(paynow?.n ?? 0), amount_sgd: Number(paynow?.total ?? 0) },
    cancelled_workshops: {
      count: byWorkshop.size,
      amount_sgd: held(places),
      customer_count: new Set(places.map(p => p.clientId)).size,
      workshops: [...byWorkshop].map(([workshop_id, its]) => ({
        workshop_id,
        workshop_name: its[0]!.workshopName,
        amount_sgd: held(its),
        places: its.map(p => ({
          client_id: p.clientId,
          client_name: p.clientName,
          purchase_id: p.purchaseId,
          amount_sgd: Number(p.amountSgd),
          ...(p.purchaseId === null ? { booking_id: p.bookingId, by_hand: true as const } : {}),
        })),
      })),
    },
    part_payments: { count: Number(partPaid?.n ?? 0), held_sgd: heldSgd },
  }
}
