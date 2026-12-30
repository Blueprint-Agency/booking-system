import type { SaleTotals } from './readers'
import type { JoinedSale } from './sales'
import { localDateOf, money, type CalendarDate } from './values'

/**
 * Finance against Mindbody's own Sales report, month by month.
 *
 * Every other figure is counted off the archive's rows, so a package dated on
 * the wrong day agrees with itself all the way through `verify`. This one is
 * counted off the sales: each month's takings in the Sales report, less what
 * came across on nothing, plus what came across with no sale behind it. Where
 * that is not what the rows add up to, a sale is filed in the wrong month, or
 * twice.
 *
 * Pure, like the rest of the mapper.
 */

type Row = Record<string, unknown>

/** One month (`YYYY-MM`, the studio's own), in cents. `finance` = `report` − `leftOut` + `noSale` + `other`. */
export type SalesMonth = {
  /** What the Sales report says was sold, returns not taken off. */
  report: number
  /** Of that, what is on no package and no workshop place: the preflight says why, item by item. */
  leftOut: number
  /** Money on packages and places no sale was found for, on the day they were dated instead. */
  noSale: number
  /** Add-Ons, sales in parts put on the first one's day, and prices that are not the sale's. */
  other: number
  /** So: what Finance should show as sold. */
  finance: number
}

export type SalesCheck = {
  months: Record<string, SalesMonth>
  /** Months the archive's own rows add up to something else, and sale lines on two rows. Empty unless the transform is wrong. */
  problems: string[]
  /** Each package or place whose money in Finance is not its sales', for a person. */
  notes: string[]
}

const cents = (v: unknown) => (v == null ? 0 : Math.round(Number(v) * 100))
const dollars = (c: number) => money(c / 100)
const monthOf = (d: CalendarDate) => `${d.year}-${String(d.month).padStart(2, '0')}`

export function checkSales(input: {
  /** The Sales report by month; null where it was not downloaded, and Big Spenders' sale lines stand in for it. */
  report: Record<string, SaleTotals> | null
  sold: JoinedSale[]
  /** Package or booking id → the sale lines whose money it carries. */
  carried: Map<string, JoinedSale[]>
  /** Package id → the sales of the passes that are its Add-On. */
  addOnSales: Map<string, JoinedSale[]>
  clientPackages: Row[]
  bookings: Row[]
  /** Platform client id → who, for the notes. */
  nameOf: (clientId: string) => string
  timezone: string
}): SalesCheck {
  const { report, sold, carried } = input
  const tally = (counts: Map<string, number>, month: string, by: number) => counts.set(month, (counts.get(month) ?? 0) + by)
  const reported = new Map<string, number>()
  if (report) for (const [month, t] of Object.entries(report)) tally(reported, month, cents(t.sold))
  else for (const { sale } of sold) tally(reported, monthOf(sale.soldAt), cents(sale.total))

  const placed = new Map<string, number>()
  const noSale = new Map<string, number>()
  const other = new Map<string, number>()
  const shown = new Map<string, number>()
  const problems: string[] = []
  const notes: string[] = []
  const seen = new Set<JoinedSale>()
  let addOns = 0
  let addOnMoney = 0

  const count = (row: Row, at: unknown, paid: number, addOn: number, what: string) => {
    const rowMonth = monthOf(localDateOf(new Date(String(at)), input.timezone))
    if (paid + addOn !== 0) tally(shown, rowMonth, paid + addOn)
    const sales = [...(carried.get(String(row.id)) ?? [])].sort(
      (a, b) => Date.UTC(a.sale.soldAt.year, a.sale.soldAt.month - 1, a.sale.soldAt.day) - Date.UTC(b.sale.soldAt.year, b.sale.soldAt.month - 1, b.sale.soldAt.day),
    )
    const who = () => `${input.nameOf(String(row.client_id))}: ${what}`
    if (addOn !== 0) {
      addOns++
      addOnMoney += addOn
    }
    const place = (j: JoinedSale) => {
      const month = monthOf(j.sale.soldAt)
      const total = cents(j.sale.total)
      tally(placed, month, total)
      tally(other, month, -total)
      if (seen.has(j)) problems.push(`${who()} carries sale ${j.sale.saleId} (${dollars(total)}), which another package or place carries too`)
      seen.add(j)
    }
    // An Add-On is on its plan's day, whenever its pass was sold.
    for (const j of input.addOnSales.get(String(row.id)) ?? []) place(j)
    if (sales.length === 0) {
      tally(noSale, rowMonth, paid)
      tally(other, rowMonth, addOn)
      return
    }
    // The sale's own month, never the row's: a row dated anywhere else is what this is here to find.
    const first = monthOf(sales[0]!.sale.soldAt)
    tally(other, first, paid + addOn)
    for (const j of sales) place(j)
    const cost = sales.reduce((sum, j) => sum + cents(j.sale.total), 0)
    const months = [...new Set(sales.map(j => monthOf(j.sale.soldAt)))]
    if (cost !== paid) notes.push(`${who()} is ${dollars(paid)} in Finance in ${first}, and its sale(s) come to ${dollars(cost)}`)
    else if (months.length > 1) notes.push(`${who()} is ${dollars(paid)} in Finance in ${first}, and was sold in parts in ${months.join(', ')}`)
  }

  for (const p of input.clientPackages) {
    // An Add-On paid for on a plan given free is money all the same (spec-finance §Dates).
    if (p.complimentary === true) count(p, p.purchased_at, 0, cents(p.cross_location_paid_sgd), 'a free package')
    else count(p, p.purchased_at, cents(p.amount_paid_sgd), cents(p.cross_location_paid_sgd), 'a package')
  }
  for (const b of input.bookings) if (b.kind === 'workshop') count(b, b.booked_at, cents(b.amount_paid_sgd), 0, 'a workshop place')

  const months: Record<string, SalesMonth> = {}
  for (const month of [...new Set([reported, placed, noSale, other, shown].flatMap(m => [...m.keys()]))].sort()) {
    const [r, p, n, o] = [reported, placed, noSale, other].map(m => m.get(month) ?? 0) as [number, number, number, number]
    if (!r && !p && !n && !o && !shown.get(month)) continue
    months[month] = { report: r, leftOut: r - p, noSale: n, other: o, finance: p + n + o }
    const is = shown.get(month) ?? 0
    if (is !== p + n + o) problems.push(wrongMonth(month, months[month]!, is))
  }
  if (addOns > 0) {
    notes.push(`${addOns} Add-On(s), ${dollars(addOnMoney)} in all, are on the day their plan was sold: the platform dates an Add-On that came with a plan as the plan is`)
  }
  return { months, problems, notes }
}

/** A month whose sales in Finance are not what the Sales report and the preflight make them. */
export function wrongMonth(month: string, want: SalesMonth, got: number): string {
  return (
    `${month}: Finance shows ${dollars(got)} sold, and the Sales report makes it ${dollars(want.finance)} ` +
    `(${dollars(want.report)} sold, less ${dollars(want.leftOut)} left out, ${dollars(want.noSale)} with no sale found, ${dollars(want.other)} otherwise)`
  )
}

/** The months as a table, for the preflight and the terminal. `got` is what Finance shows, where that is known. */
export function salesTable(months: Record<string, SalesMonth>, got?: Record<string, number>): string[] {
  const line = (cells: string[]) => `| ${cells.join(' | ')} |`
  const heads = ['Month', 'Sales report', 'Left out', 'No sale found', 'Other', 'Finance should show', ...(got ? ['Finance shows'] : [])]
  return [
    line(heads),
    line(heads.map((_, i) => (i === 0 ? '---' : '---:'))),
    ...Object.keys(months)
      .sort()
      .map(month => {
        const m = months[month]!
        return line([month, ...[m.report, -m.leftOut, m.noSale, m.other, m.finance, ...(got ? [got[month] ?? 0] : [])].map(dollars)])
      }),
  ]
}
