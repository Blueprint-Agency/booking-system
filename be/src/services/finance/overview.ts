/**
 * The Finance overview: the period as a statement, Revenue less Expenses, which
 * an owner reads before they read any individual row.
 *
 * The money half is NOT re-queried. It is `getFinance`'s own read over the same
 * period (`getFinanceFigures`), regrouped: a category breakdown that came from its own SUM would eventually
 * disagree with the Gross tile sitting inches above it, and the disagreement
 * would be discovered by an owner, not by a test.
 */
import { heldOnOpenPurchases } from '../billing/open-purchases'
import { isMoneyIn } from './events'
import { getFinanceFigures, type FinanceFilter } from './list'
import { revenueByPayment, type RevenueByPayment } from './paid-through'
import { moneyFlow, toCents } from './totals'
import type { FigureLine, FinanceInstructorTotal, FinanceLine, FinanceTotals, MoneyFlow } from './totals'

/**
 * What the studio sells, as an owner groups it — coarser than `MoneyEventType`
 * on purpose. An owner asks "how did classes do", not "how did Credit bundles
 * do versus Unlimited versus Trial"; those three plus the Cross-Location Add-On
 * are all someone paying to come to class.
 */
export const SALE_CATEGORIES = ['classes', 'pt', 'workshops', 'corporate', 'merch'] as const
export type SaleCategory = (typeof SALE_CATEGORIES)[number]

const SALE_CATEGORY: Partial<Record<FinanceLine['type'], SaleCategory>> = {
  credit: 'classes',
  unlimited: 'classes',
  trial: 'classes',
  addon: 'classes',
  pt_package: 'pt',
  workshop: 'workshops',
  corporate: 'corporate',
  merch: 'merch',
}

/** The category a sale is in; undefined for a row that sold nothing. Instructor Pay shares some Types, and is no sale. */
export const saleCategoryOf = (r: Pick<FinanceLine, 'kind' | 'type'>) => (isMoneyIn(r.kind) ? SALE_CATEGORY[r.type] : undefined)

interface CategorySales {
  category: SaleCategory
  /** Sum of List Price — sums to the Gross tile across all categories. */
  gross_sgd: number
  /** What was actually taken. Gross minus this is what the category discounted. */
  collected_sgd: number
  /** How many transactions, not how many items. */
  count: number
}

interface FinanceOverview extends MoneyFlow {
  totals: FinanceTotals
  /** The same Revenue by how it was paid: its two sides add up to `revenue_sgd`. */
  revenue_by_payment: RevenueByPayment
  /** Sessions with no pay set. Excluded from Net, so Net has to say so. */
  unpriced_count: number
  /**
   * Money taken against Purchases that have granted nothing yet — a
   * member who has paid one card of two and not yet come back for the second.
   *
   * **Not revenue, and never in Gross or Net.** A Purchase enters the figures
   * once, at the moment it closes and the grant fires, at its frozen total; a
   * part payment must not inflate a month that has not sold anything. It is
   * reported at all because money the studio is holding is money the studio
   * should be able to see — the alternative is a figure that is simply missing
   * from an owner's picture of their own cash.
   *
   * A **stock, not a flow**: what is held right now, unscoped by the period
   * beside it. There is no column that can say what was held on the last day of
   * June.
   */
  held_on_open_purchases_sgd: number
  /** How many sales Gross adds up: the categories' counts together, no Complimentary Package among them. */
  sales_count: number
  sales_by_category: CategorySales[]
  by_instructor: FinanceInstructorTotal[]
  /**
   * Nothing: Finance no longer says either. Sent because the portal before the
   * two-tab Finance reads both without asking whether they are there, and it is
   * the one being served while this build goes out. Remove both once that
   * portal is no longer live (the release after January 2027's).
   */
  members: { active: 0; joined: 0 }
  classes: []
}

export function salesByCategory(rows: readonly FigureLine[]): CategorySales[] {
  const acc = new Map<SaleCategory, { gross: number; collected: number; count: number }>()
  for (const r of rows) {
    const category = saleCategoryOf(r)
    if (!category) continue
    if (r.list_price_sgd == null || r.paid_sgd == null) continue
    // A Complimentary Package was never sold, so it is in no category's sales
    // either — the same rule `summarizeFinance` applies to the headline Gross,
    // and the two have to agree or the page does not add up.
    if (r.complimentary) continue
    const t = acc.get(category) ?? { gross: 0, collected: 0, count: 0 }
    t.gross += toCents(r.list_price_sgd)
    t.collected += toCents(r.paid_sgd)
    t.count += 1
    acc.set(category, t)
  }
  return SALE_CATEGORIES.map(category => {
    const t = acc.get(category)
    return {
      category,
      gross_sgd: (t?.gross ?? 0) / 100,
      collected_sgd: (t?.collected ?? 0) / 100,
      count: t?.count ?? 0,
    }
  })
}

/**
 * The overview for a period. Takes the same filter the ledger does so the two
 * can be driven by one set of controls, but reads only its date bounds and its
 * Entity: a statement narrowed to one instructor is not a statement of anything.
 * What is held on open Purchases is about neither, and stays studio-wide.
 */
export async function getFinanceOverview(tenantId: string, filter: FinanceFilter): Promise<FinanceOverview> {
  const [finance, held] = await Promise.all([
    getFinanceFigures(tenantId, filter),
    heldOnOpenPurchases(tenantId),
  ])
  const sales = salesByCategory(finance.rows)
  return {
    totals: finance.totals,
    ...moneyFlow(finance),
    revenue_by_payment: revenueByPayment(finance.rows),
    unpriced_count: finance.unpriced_count,
    held_on_open_purchases_sgd: held,
    sales_count: sales.reduce((n, c) => n + c.count, 0),
    sales_by_category: sales,
    by_instructor: finance.instructor_totals,
    members: { active: 0, joined: 0 },
    classes: [],
  }
}
