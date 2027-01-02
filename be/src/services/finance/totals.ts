/**
 * Finance grouping + totalling — pure, no DB, no HTTP.
 *
 * THE one place any money figure is computed. The tiles, the table and the CSV
 * export all come out of this function, so they cannot disagree about a period.
 * Routes pick fields from what it returns; they do no arithmetic of their own.
 *
 * Rules encoded here (see be/docs/adr/0002-finance-replaces-payroll.md):
 *   - discount is derived, List Price minus amount paid — never read from a
 *     Redemption, which is absent on a comp grant and partial when a Promotion
 *     and a Promo Code stack;
 *   - a Refund carries a negative `paidSgd` and is reported as a positive
 *     magnitude; the purchase it reverses stays in the set, tagged;
 *   - an Unpriced session contributes nothing and is counted separately — pay
 *     not decided yet is not pay of zero;
 *   - a row's mutability is a property of its kind and is carried on the row,
 *     so no frontend re-derives which rows may be edited;
 *   - rows are newest-first; per-instructor totals are by instructor name.
 */
import {
  isEditable,
  isMoneyIn,
  type MoneyEvent,
  type MoneyEventKind,
  type MoneyEventType,
} from './events'
import type { ProcessedByView } from '../billing/sale-processor'
import { methodLabel, type MethodCategory } from './methods'
import { inOneShare, paidWhere, type PaidWhere, type Share } from './paid-through'

/** One way a Money Event was paid, as the endpoints serialize it. */
export interface FinanceMethod {
  category: MethodCategory
  /** The provider's method name (`card`, `paynow`, `grabpay`), or the offline method. */
  method: string
  card_brand: string | null
  card_last4: string | null
  /** `apple_pay`, `google_pay` — for a card that came through a wallet. */
  wallet: string | null
  /** An offline method's name in the system it came from. */
  label: string | null
}

/** A Money Event as the endpoints serialize it (snake_case, JSON-ready). */
export interface FinanceLine {
  kind: MoneyEventKind
  /** What this transaction was — the column an owner reads. See MoneyEventType. */
  type: MoneyEventType
  id: string
  occurred_at: string
  ends_at: string | null
  /** Which one of the type — "Bundle of 10", the class's name. */
  variant: string | null
  /** On a Refund, the name of what was refunded; null on every other row, and where nothing names it. */
  refund_of: string | null
  /**
   * The person this row is with: the member who paid, or the instructor being
   * paid. Collapsed to one column deliberately — a ledger has one counterparty
   * per line, and which side of the studio they stand on is what `type` says.
   */
  user_name: string | null
  /** The member's id; null on money out, and where the member is permanently deleted. */
  client_id: string | null
  /** The workshop a ticket is for; null on every other row. */
  workshop_id: string | null
  location_id: string | null
  location_name: string | null
  /** True where the platform records no Location for this row at all. */
  unattributed: boolean
  /** The Entity the row is filed under; null is "No entity". See ./entity.ts. */
  entity_id: string | null
  entity_name: string | null
  list_price_sgd: number | null
  paid_sgd: number | null
  /** List Price minus amount paid. Null on money-out rows and on a comp. */
  discount_sgd: number | null
  promo_code: string | null
  refunded: boolean
  /** Given by an admin at no charge: shown at 0, counted in no total. */
  complimentary: boolean
  /** How it was paid; empty on money out and wherever none was recorded. */
  methods: FinanceMethod[]
  /** The methods as one cell — "Visa ··4242", "Visa ··4242 + PayNow". Null when there are none. */
  method_label: string | null
  /** How much of `paid_sgd` went through Stripe and how much did not, by method. Adds up to it; empty on money out and on a comp. */
  paid_through: readonly Share[]
  /** Where the customer paid: in the app, outside it, or some of each. */
  paid_where: PaidWhere
  /** What Stripe kept of it; null where none of it went through Stripe, or no fee was recorded. */
  stripe_fee_sgd: number | null
  /** Its payments through Stripe whose fee is not recorded. */
  stripe_fees_missing: number
  /** Who Processed the sale, and the row an edit of it changes. Null on instructor pay. */
  processed_by: ProcessedByView | null
  instructor_id: string | null
  instructor_name: string | null
  pay_sgd: number | null
  /** True where this is a session whose pay has not been decided. */
  unpriced: boolean
  /** Which table a pay edit on this row writes to. Null on every money-in row. */
  pay_kind: 'class' | 'pt' | 'workshop' | 'manual' | null
  class_type_id: string | null
  session_type: '1on1' | '2on1' | null
  duration_minutes: number | null
  /** Whether an admin may change this row's amount. Never re-derive it. */
  editable: boolean
}

/** A row as far as the sums go: none of what only a listed one says (`getFinanceFigures` in ./list.ts). */
export type FigureLine = Omit<
  FinanceLine,
  'variant' | 'refund_of' | 'client_id' | 'workshop_id' | 'location_id' | 'location_name' | 'unattributed' | 'entity_id' | 'entity_name' | 'refunded' | 'processed_by'
>

export interface FinanceTotals {
  /** Sum of List Price across money-in rows, before anything came off. */
  gross_sgd: number
  /** Money given away by Promotions and Promo Codes. */
  discounts_sgd: number
  /** Refunded money, as a positive magnitude. */
  refunds_sgd: number
  /** Sum over PRICED pay rows only. */
  instructor_pay_sgd: number
  /** gross − discounts − refunds − instructor pay. Not profit. */
  net_sgd: number
}

export interface FinanceInstructorTotal {
  instructor_id: string
  instructor_name: string
  total_sgd: number
  session_count: number
}

export interface FinanceSummary {
  rows: FinanceLine[]
  totals: FinanceTotals
  /** Per-instructor pay breakdown — what to pay each instructor at month end. */
  instructor_totals: FinanceInstructorTotal[]
  /** Sessions with no pay set. Counted, excluded from every total. */
  unpriced_count: number
}

/** Money is numeric(10,2); accumulate in cents so 0.10 + 0.20 stays 0.30. */
export const toCents = (v: string | number) => Math.round(Number(v) * 100)
const fromCents = (c: number) => c / 100
const num = (v: string | null) => (v == null ? null : Number(v))

/**
 * A session row with no pay is Unpriced. A Manual Entry never is: the entry IS
 * its amount, so a null there would be a labelled ghost rather than a decision
 * still to make — and the create path refuses one.
 */
const isUnpriced = (e: MoneyEvent) => e.kind === 'instructor_pay' && e.paySgd == null

function serialize(e: MoneyEvent): FinanceLine {
  const shares = e.complimentary || !Number(e.paidSgd) ? [] : (e.paidThrough ?? inOneShare(e.paidSgd!))
  const list = e.listPriceSgd == null ? null : toCents(e.listPriceSgd)
  const paid = e.paidSgd == null ? null : toCents(e.paidSgd)
  return {
    kind: e.kind,
    type: e.type,
    id: e.id,
    occurred_at: e.occurredAt.toISOString(),
    ends_at: e.endsAt?.toISOString() ?? null,
    variant: e.variant,
    refund_of: e.refundOf ?? null,
    user_name: e.party ?? e.instructorName,
    client_id: e.partyId ?? null,
    workshop_id: e.workshopId ?? null,
    location_id: e.locationId,
    location_name: e.locationName,
    unattributed: e.locationId == null,
    entity_id: e.entityId,
    entity_name: e.entityName,
    list_price_sgd: list == null ? null : fromCents(list),
    paid_sgd: paid == null ? null : fromCents(paid),
    // Money off a sale. A Complimentary Package has none: nobody was charged,
    // so the whole List Price is not a discount somebody granted — and a row
    // saying "S$200 off" beside a Discounts total that excludes it is two
    // answers to one question.
    discount_sgd: e.complimentary || list == null || paid == null ? null : fromCents(list - paid),
    promo_code: e.promoCode,
    refunded: e.refunded,
    complimentary: e.complimentary,
    methods: (e.methods ?? []).map(m => ({
      category: m.category,
      method: m.method,
      card_brand: m.cardBrand,
      card_last4: m.cardLast4,
      wallet: m.wallet,
      label: m.label,
    })),
    method_label: methodLabel(e.methods ?? []),
    paid_through: shares,
    paid_where: paidWhere(shares),
    stripe_fee_sgd: e.complimentary ? null : (e.stripeFee?.sgd ?? null),
    stripe_fees_missing: e.complimentary ? 0 : (e.stripeFee?.missing ?? 0),
    processed_by: e.processedBy ?? null,
    instructor_id: e.instructorId,
    instructor_name: e.instructorName,
    pay_sgd: num(e.paySgd),
    unpriced: isUnpriced(e),
    pay_kind: e.payKind,
    class_type_id: e.classTypeId,
    session_type: e.sessionType,
    duration_minutes: e.endsAt
      ? Math.round((e.endsAt.getTime() - e.occurredAt.getTime()) / 60000)
      : null,
    editable: isEditable(e.kind),
  }
}

/** The whole period's rows, newest first, and every figure over them. */
export function summarizeFinance(events: readonly MoneyEvent[]): FinanceSummary {
  return summarizeLines(
    [...events].sort((a, b) => b.occurredAt.getTime() - a.occurredAt.getTime()).map(serialize),
  )
}

/**
 * Every figure over rows already serialized. Apart from `summarizeFinance` so
 * the ledger can narrow its rows further (`./ledger.ts`) and have the figures
 * follow from this same arithmetic, never a second copy of it.
 */
export function summarizeLines(rows: FinanceLine[]): FinanceSummary {
  const byInstructor = new Map<string, FinanceInstructorTotal & { cents: number }>()
  let grossCents = 0
  let discountCents = 0
  let refundCents = 0
  let payCents = 0
  let unpricedCount = 0

  for (const r of rows) {
    if (isMoneyIn(r.kind)) {
      // Both columns are NOT NULL on a real purchase; a source that can't supply
      // one contributes nothing rather than poisoning the total with NaN.
      if (r.list_price_sgd == null || r.paid_sgd == null) continue
      // A Complimentary Package is listed and not totalled: its List Price is
      // not Gross (nobody was asked for it) and the gap to zero is not a
      // discount (there was no sale to take money off). It reaches the table
      // and the CSV through `rows` like every other event.
      if (r.complimentary) continue
      const list = toCents(r.list_price_sgd)
      grossCents += list
      discountCents += list - toCents(r.paid_sgd)
      continue
    }

    if (r.kind === 'refund') {
      // Carried negative on the row so the table reads as money leaving; the
      // tile states a magnitude, and Net subtracts it. One that came back to the
      // studio is positive and comes off the tile, on the day it did.
      if (r.paid_sgd != null) refundCents -= toCents(r.paid_sgd)
      continue
    }

    // Its fee is counted with every other's (`moneyFlow`), and it is nobody's pay.
    if (r.kind === 'fee') continue

    // -- money out: Instructor Pay and Manual Entries -------------------------
    if (r.unpriced) {
      unpricedCount += 1
      continue
    }
    if (r.pay_sgd == null || r.instructor_id == null) continue

    const cents = toCents(r.pay_sgd)
    payCents += cents
    const t =
      byInstructor.get(r.instructor_id) ??
      {
        instructor_id: r.instructor_id,
        instructor_name: r.instructor_name ?? '',
        total_sgd: 0,
        session_count: 0,
        cents: 0,
      }
    t.cents += cents
    t.session_count += 1
    byInstructor.set(r.instructor_id, t)
  }

  const instructorTotals = Array.from(byInstructor.values())
    .map(({ cents, ...t }) => ({ ...t, total_sgd: fromCents(cents) }))
    .sort((a, b) => a.instructor_name.localeCompare(b.instructor_name))

  return {
    rows,
    totals: {
      gross_sgd: fromCents(grossCents),
      discounts_sgd: fromCents(discountCents),
      refunds_sgd: fromCents(refundCents),
      instructor_pay_sgd: fromCents(payCents),
      net_sgd: fromCents(grossCents - discountCents - refundCents - payCents),
    },
    instructor_totals: instructorTotals,
    unpriced_count: unpricedCount,
  }
}

/** The figures over a list, and the statement on the summary: the same names and the same arithmetic on both. */
export interface MoneyFlow {
  /** What sales took. */
  in_sgd: number
  /** Refunds, and Instructor Pay. A Refund that came back is money that never went, so it comes off. */
  out_sgd: number
  /** In less out, before Stripe's fees. */
  net_sgd: number
  /** What sales took, less Refunds. */
  revenue_sgd: number
  instructor_pay_sgd: number
  stripe_fees_sgd: number
  /** Payments through Stripe whose fee is not recorded, so not in `stripe_fees_sgd`. */
  stripe_fees_missing: number
  /** Instructor Pay and Stripe's fees: every cost the platform knows. */
  expenses_sgd: number
  /** Revenue less Expenses. */
  profit_sgd: number
}

function flow(
  cents: { sales: number; refunds: number; pay: number },
  rows: readonly Pick<FinanceLine, 'stripe_fee_sgd' | 'stripe_fees_missing'>[],
): MoneyFlow {
  const fees = rows.reduce((sum, r) => sum + toCents(r.stripe_fee_sgd ?? 0), 0)
  const revenue = cents.sales - cents.refunds
  return {
    in_sgd: fromCents(cents.sales),
    out_sgd: fromCents(cents.refunds + cents.pay),
    net_sgd: fromCents(revenue - cents.pay),
    revenue_sgd: fromCents(revenue),
    instructor_pay_sgd: fromCents(cents.pay),
    stripe_fees_sgd: fromCents(fees),
    stripe_fees_missing: rows.reduce((n, r) => n + r.stripe_fees_missing, 0),
    expenses_sgd: fromCents(cents.pay + fees),
    profit_sgd: fromCents(revenue - cents.pay - fees),
  }
}

export const moneyFlow = ({
  totals,
  rows,
}: Pick<FinanceSummary, 'totals'> & { rows: readonly Pick<FinanceLine, 'stripe_fee_sgd' | 'stripe_fees_missing'>[] }): MoneyFlow =>
  flow(
    {
      sales: toCents(totals.gross_sgd) - toCents(totals.discounts_sgd),
      refunds: toCents(totals.refunds_sgd),
      pay: toCents(totals.instructor_pay_sgd),
    },
    rows,
  )

/**
 * The same for rows narrowed to how they were paid: only the part of each that
 * was paid that way counts, so a sale paid half by Stripe is half in each. The
 * fee is Stripe's, so it is none of what did not go through it: `withFees` are the
 * rows whose fee is in it.
 */
export function flowOfShares(
  rows: readonly FinanceLine[],
  sharesOf: (r: FinanceLine) => readonly Share[],
  withFees: readonly FinanceLine[],
): MoneyFlow {
  let sales = 0
  let refunds = 0
  for (const r of rows) {
    if (r.complimentary) continue
    const cents = sharesOf(r).reduce((sum, s) => sum + toCents(s.amount_sgd), 0)
    if (isMoneyIn(r.kind)) sales += cents
    else refunds -= cents
  }
  return flow({ sales, refunds, pay: 0 }, withFees)
}
