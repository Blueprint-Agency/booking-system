/**
 * Whether money came through Stripe, or the studio took it itself: PayNow staff
 * confirmed, cash, a card on its own terminal, a transfer. Pure: no database.
 *
 * Read off who took the payment (`stripe_payments.provider`), never off the
 * method's name, because Stripe takes PayNow too. A sale with no payment behind
 * it never went through Stripe.
 *
 * Or, as staff ask it: in the app, where the customer paid by themselves
 * (Stripe's checkout, or PayNow there, which staff confirm), or outside it, where
 * staff typed it in or it came from the old system. The app writes a payment for
 * all it takes, so a sale with none was paid outside it.
 *
 * Every row that moved money carries its own shares, and a row's shares add up
 * to its amount, so the breakdown, the filter and the totals are sums over one
 * set of rows and cannot disagree.
 */
import { toCents } from '../../shared/money'
import type { MethodCategory } from './methods'

const fromCents = (cents: number) => cents / 100

export interface Tender {
  through: 'stripe' | 'not_stripe'
  /** Null where no method was recorded. A card in Apple or Google Pay is a card. */
  method: MethodCategory | null
  /** The customer paid it by themselves. Always so through Stripe. */
  in_app: boolean
}

/** Part of a row's amount and how that part was paid. Negative on a Refund. */
export interface Share extends Tender {
  amount_sgd: number
}

/**
 * What the filter takes: where the customer paid, in the app or outside it, as
 * the portal's own filter asks; or through Stripe or not, as the summary's lines
 * do. `not_recorded` is the money `not_stripe` holds with no method written down.
 */
export const PAID_THROUGH = ['stripe', 'not_stripe', 'not_recorded', 'in_app', 'outside'] as const
export type PaidThrough = (typeof PAID_THROUGH)[number]

export const NOT_RECORDED: Tender = { through: 'not_stripe', method: null, in_app: false }

const sameTender = (a: Tender, b: Tender) => a.through === b.through && a.method === b.method && a.in_app === b.in_app

/** What Stripe kept of a row's payments. */
export interface StripeFee {
  /** Null where none of the row went through Stripe, or no fee of it was recorded. */
  sgd: number | null
  /** Payments through Stripe whose fee is not recorded: said, never guessed and never nought. */
  missing: number
}
export const NO_FEE: StripeFee = { sgd: null, missing: 0 }

/** One payment's fee, for a row that is that payment. */
export const feeOf = (payment: Tender & { feeSgd: string | null }): StripeFee =>
  payment.through !== 'stripe' ? NO_FEE : payment.feeSgd === null ? { sgd: null, missing: 1 } : { sgd: Number(payment.feeSgd), missing: 0 }

/** A row of a sale: how it was paid, and what that cost. */
export interface Paid {
  shares: Share[]
  fee: StripeFee
}

/**
 * Hands one sale's payments out over the rows it is listed as (a plan and the
 * Add-On bought with it), in order: the first payment pays the first row until
 * one of them runs out. Each row's shares add up to the row, and where the rows
 * add up to the payments each payment is handed out whole, to the cent. Its fee
 * goes with it, in the same proportion. None of a fee is ever dropped: what the
 * rows did not reach stays with the last one Stripe took anything of, so it is
 * never on a row that did not go through Stripe.
 *
 * Where staff corrected an amount since, the rows no longer do. What is left of
 * the payments is then nobody's, and a row they do not reach goes with the last.
 */
export function shareOut(
  amounts: readonly string[],
  payments: readonly (Tender & { amountSgd: string; feeSgd?: string | null })[],
): Paid[] {
  const left = payments.map(p => ({
    through: p.through,
    method: p.method,
    in_app: p.in_app,
    total: toCents(p.amountSgd),
    cents: toCents(p.amountSgd),
    fee: p.through === 'stripe' && p.feeSgd != null ? toCents(p.feeSgd) : null,
    feeGiven: 0,
    missing: p.through === 'stripe' && p.feeSgd == null,
  }))
  const last: Tender = payments.at(-1) ?? NOT_RECORDED
  const rows = amounts.map(amount => {
    const shares: (Tender & { cents: number })[] = []
    const row = { shares, fee: null as number | null, missing: 0 }
    const add = ({ through, method, in_app }: Tender, cents: number) => {
      const same = shares.find(s => sameTender(s, { through, method, in_app }))
      if (same) same.cents += cents
      else shares.push({ through, method, in_app, cents })
    }
    let owing = toCents(amount)
    for (const p of left) {
      const part = Math.min(owing, p.cents)
      if (part <= 0) continue
      add(p, part)
      p.cents -= part
      owing -= part
      if (p.fee !== null) {
        const sofar = Math.round((p.fee * (p.total - p.cents)) / p.total)
        row.fee = (row.fee ?? 0) + sofar - p.feeGiven
        p.feeGiven = sofar
      }
      if (p.missing) row.missing += 1
      p.missing = false
    }
    if (owing > 0) add(last, owing)
    return row
  })
  const end = rows.filter(r => r.shares.some(s => s.through === 'stripe')).at(-1) ?? rows.at(-1)
  for (const p of left) {
    if (!end) break
    if (p.fee !== null && p.fee > p.feeGiven) end.fee = (end.fee ?? 0) + p.fee - p.feeGiven
    if (p.missing) end.missing += 1
  }
  return rows.map(r => ({
    shares: r.shares.map(({ cents, ...tender }) => ({ ...tender, amount_sgd: fromCents(cents) })),
    fee: { sgd: r.fee === null ? null : fromCents(r.fee), missing: r.missing },
  }))
}

/** A row's whole amount, paid one way: a Refund, which goes back the way its payment came. */
export const inOneShare = (amount: string, tender: Tender = NOT_RECORDED): Share[] => [
  { ...tender, amount_sgd: fromCents(toCents(amount)) },
]

/** A row as far as how it was paid goes. */
interface PaidRow {
  paid_through: readonly Share[]
  /** Listed, and counted in no total. */
  complimentary: boolean
}

const PAID: Record<PaidThrough, (s: Share) => boolean> = {
  stripe: s => s.through === 'stripe',
  not_stripe: s => s.through === 'not_stripe',
  not_recorded: s => sameTender(s, NOT_RECORDED),
  in_app: s => s.in_app,
  outside: s => !s.in_app,
}

/** Where a row was paid. Null where nothing was: pay, a gift, a free item. */
export type PaidWhere = 'in_app' | 'outside' | 'both' | null
export function paidWhere(shares: readonly Share[]): PaidWhere {
  const inApp = shares.some(s => s.in_app)
  const outside = shares.some(s => !s.in_app)
  return inApp && outside ? 'both' : inApp ? 'in_app' : outside ? 'outside' : null
}

/** The shares of a row that were paid this way. */
export function sharesPaid(
  row: PaidRow,
  { through, methods }: { through: PaidThrough; methods?: readonly MethodCategory[] },
): readonly Share[] {
  return row.paid_through.filter(s => PAID[through](s) && (!methods?.length || (s.method !== null && methods.includes(s.method))))
}

export interface RevenueByPayment {
  stripe_sgd: number
  not_stripe_sgd: number
  /** `not_stripe_sgd` by method, in the order below; null is "not recorded". Only those something was paid by. */
  not_stripe: { method: MethodCategory | null; amount_sgd: number }[]
}

const NOT_STRIPE_ORDER: readonly (MethodCategory | null)[] = ['paynow', 'card', 'bank_transfer', 'cash', 'wallet', 'gift', 'other', null]

/** Revenue by how it was paid. Refunds are negative shares, so each comes off the side it was paid on. */
export function revenueByPayment(rows: readonly PaidRow[]): RevenueByPayment {
  let stripe = 0
  const own = new Map<MethodCategory | null, number>()
  for (const row of rows) {
    if (row.complimentary) continue
    for (const s of row.paid_through) {
      const cents = toCents(s.amount_sgd)
      if (s.through === 'stripe') stripe += cents
      else own.set(s.method, (own.get(s.method) ?? 0) + cents)
    }
  }
  return {
    stripe_sgd: fromCents(stripe),
    not_stripe_sgd: fromCents([...own.values()].reduce((a, b) => a + b, 0)),
    not_stripe: NOT_STRIPE_ORDER.flatMap(method => {
      const cents = own.get(method)
      return cents === undefined ? [] : [{ method, amount_sgd: fromCents(cents) }]
    }),
  }
}
