import type { CatalogueEntry, StudioConfigInput } from './config'
import type { MindbodyReports } from './mapper'
import type { HoldingRow, OptionSaleRow } from './readers'
import { dayNumber, normaliseOptionName, type CalendarDate } from './values'

/**
 * The catalogue a studio's Mindbody implies, proposed for a person to correct.
 *
 * Mindbody has no report of its pricing options as such, so each one is read
 * back from what was sold under its name: how many sessions people bought, how
 * long they had to use them, what they paid. The most common value wins, because
 * a pricing option's terms were edited over the years and discounted at the
 * till, and the commonest figure is the one the studio means by that name.
 */

/**
 * Live: something left, and not yet expired on the day of the download. The
 * expiry day itself still counts — Mindbody lets a member in on it.
 */
export function isLive(h: HoldingRow, asOf: CalendarDate): boolean {
  const left = h.remaining !== null && (h.remaining.unlimited || h.remaining.count > 0)
  return left && h.lastExpiration !== null && dayNumber(h.lastExpiration) >= dayNumber(asOf)
}

/** The value seen most often; between equals, the smaller, so the answer never depends on report order. */
function commonest(values: number[]): number | null {
  const counts = new Map<number, number>()
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1)
  const ranked = [...counts].sort(([a, n], [b, m]) => m - n || a - b)
  return ranked[0]?.[0] ?? null
}

/** Whole calendar months, near enough: nobody sells a plan of a month and a half. */
const monthsIn = (days: number) => Math.max(1, Math.round(days / 30.44))

/**
 * Terms in the catalogue that no purchase in Mindbody shows, one line each: a
 * length none ever ran, a number of credits none was ever bought with. Where the
 * reports proposed none, `fill` writes the answers' `defaults` (`./fill.ts`),
 * which reads like any other figure in the config: a package then goes on sale
 * at it unless somebody is told.
 */
export function unconfirmedTerms(catalogue: CatalogueEntry[], reports: Pick<MindbodyReports, 'optionSales' | 'holdings'>): string[] {
  return catalogue.flatMap(e => {
    if (e.migrate === 'skip' || e.kind === 'access_pass') return []
    const names = new Set(e.mindbodyNames.map(normaliseOptionName))
    const holdings = reports.holdings.filter(h => names.has(normaliseOptionName(h.option)))
    const lines: string[] = []
    const say = (what: string, shown: string) =>
      lines.push(
        `catalogue: "${e.name}" (${e.migrate === 'sell' ? 'on sale' : 'not sold'}) ${what} here, and ${shown}: that figure is a default or typed by hand — confirm it with the studio`,
      )

    const ran = runsOf(names, reports.optionSales, holdings)
    const unlimited = e.kind === 'unlimited'
    if (!ran.some(days => (unlimited ? monthsIn(days) === e.durationMonths : days === e.validityDays))) {
      const usual = commonest(ran)
      say(
        `is good for ${unlimited ? `${e.durationMonths} month(s)` : `${e.validityDays} day(s)`}`,
        usual === null
          ? 'no report shows how long Mindbody gave it'
          : `Mindbody most often gave it ${usual} (${ran.filter(days => days === usual).length} of ${ran.length} sold)`,
      )
    }
    // How many it holds: what one was bought with, or its own name ("Bundle of 10").
    if (e.kind !== 'unlimited' && !holdings.some(h => h.purchased && !h.purchased.unlimited && h.purchased.count > 0)) {
      const named = [e.name, ...e.mindbodyNames].some(n => new RegExp(`\\b${e.credits}\\b`).test(n))
      if (!named) say(`holds ${e.credits} credit(s) or session(s)`, 'no report shows how many Mindbody gave')
    }
    return lines
  })
}

/**
 * How many days each purchase of an option ran, first and last both counted. The
 * register has a row per purchase; an option it has dropped is read from Visits
 * Remaining, where a member's purchases of it are one row.
 */
function runsOf(names: Set<string>, optionSales: OptionSaleRow[], holdings: HoldingRow[]): number[] {
  const registered = optionSales.filter(s => names.has(normaliseOptionName(s.option)))
  if (registered.length > 0) return registered.map(s => dayNumber(s.expiration) - dayNumber(s.activation) + 1)
  return holdings.flatMap(h => (h.firstActivation && h.lastExpiration ? [dayNumber(h.lastExpiration) - dayNumber(h.firstActivation) + 1] : []))
}

type Proposal = NonNullable<StudioConfigInput['catalogue']>[number]

const TRIAL = /\btrial\b/i
const PT = /\bpt\b|personal training/i
/** What a package is called, where only the sales still name it. */
const PACKAGE = /\bunlimited\b|\bbundle\b|\bpacks?\b|\btrial\b/i
/** What Mindbody writes for a visit nothing paid for. */
const UNPAID = /^unpaid\b/i

export function proposeCatalogue(
  reports: MindbodyReports,
  asOf: CalendarDate | null,
  /**
   * `everySold`: also every option ever sold, held or not — what a
   * studio importing its past purchases needs, since a purchase of an option
   * with no catalogue entry cannot come across.
   */
  options: { everySold?: boolean } = {},
): Proposal[] {
  // Every option still held — and every trial anybody ever held, because a
  // member who has used their trial must arrive having used it.
  const wanted = reports.holdings.filter(
    h =>
      (asOf ? isLive(h, asOf) : h.remaining !== null && (h.remaining.unlimited || h.remaining.count > 0)) ||
      (TRIAL.test(h.option) && !PT.test(`${h.option} ${h.serviceCategory}`)),
  )
  const listed = new Set([...wanted.map(h => h.option), ...(options.everySold ? reports.optionSales.map(s => s.option) : [])].map(normaliseOptionName))
  // An option the studio retired is dropped from the register, and is still in
  // Visits Remaining for whoever held it, and in the sales. One only the sales
  // know is a package where a visit was paid from it or its name says so: the
  // rest of what was sold is the shelf's.
  const retired = new Set<string>()
  if (options.everySold) {
    const visited = new Set(reports.attendance.map(a => normaliseOptionName(a.option)))
    for (const h of reports.holdings) retired.add(normaliseOptionName(h.option))
    for (const s of reports.sales) {
      const key = normaliseOptionName(s.description)
      if (s.quantity > 0 && (visited.has(key) || PACKAGE.test(key) || PT.test(key))) retired.add(key)
    }
    for (const key of [...retired]) if (!key || listed.has(key) || UNPAID.test(key)) retired.delete(key)
  }
  const keys = [...listed, ...retired].sort()

  return keys.map(key => {
    const holdings = reports.holdings.filter(h => normaliseOptionName(h.option) === key)
    const sold = reports.optionSales.filter(s => normaliseOptionName(s.option) === key)
    const rung = holdings.length || sold.length ? [] : reports.sales.filter(s => normaliseOptionName(s.description) === key)
    const written = [...holdings.map(h => h.option), ...(holdings.length ? [] : sold.map(s => s.option)), ...rung.map(s => s.description)]
    const spellings = [...new Set(written)].sort()
    const categories = holdings.map(h => h.serviceCategory).join(' ')
    const name = spellings
      .map(s => ({ s, n: written.filter(w => w === s).length }))
      .sort((a, b) => b.n - a.n || a.s.localeCompare(b.s))[0]!.s

    // Held by nobody now: the register's own sentinel says whether it was unlimited.
    const unlimited = holdings.length
      ? holdings.filter(h => h.purchased?.unlimited).length * 2 > holdings.length
      : sold.length
        ? sold.filter(s => s.remaining?.unlimited).length * 2 > sold.length
        : /\bunlimited\b/i.test(name)
    const about = `${name} ${categories}`
    const kind =
      unlimited && /\baccess\b/i.test(name)
        ? 'access_pass'
        : unlimited
          ? 'unlimited'
          : PT.test(about)
            ? 'pt'
            : TRIAL.test(name)
              ? 'trial'
              : 'credit_bundle'

    // One purchase at a time, from the register; a holding is several combined.
    // Both the activation day and the expiry day are days it can be used, so a
    // 60-day pack activated on the 1st expires on the 60th, not the 61st.
    const spreads = (retired.has(key) ? runsOf(new Set([key]), [], holdings) : sold.map(s => dayNumber(s.expiration) - dayNumber(s.activation) + 1)).filter(
      d => d > 1,
    )
    const days = commonest(spreads)
    const prices = reports.sales
      .filter(s => normaliseOptionName(s.description) === key && s.quantity === 1 && s.total > 0)
      .map(s => s.total)
    const credits = commonest(
      holdings.flatMap(h => (h.purchased && !h.purchased.unlimited && h.purchased.count > 0 ? [h.purchased.count] : [])),
    )

    const dated = kind === 'credit_bundle' || kind === 'trial' || kind === 'pt'
    return {
      name,
      mindbodyNames: spellings,
      // Places on a workshop or a retreat, and things that are not classes at
      // all, are not packages. ClassPass visits are, and nobody buys one here. A
      // retired "workshop" was often one class on the ordinary timetable: `fill`
      // knows which categories are workshops, so it is left to it.
      migrate: (retired.has(key) ? /retreat|storage/i : /workshop|retreat|storage/i).test(about) ? 'skip' : /^classpass$/i.test(name) ? 'legacy' : null,
      kind,
      credits: dated ? credits : null,
      validityDays: dated ? days : null,
      durationMonths: kind === 'unlimited' && days !== null ? monthsIn(days) : null,
      priceSgd: commonest(prices) ?? (holdings.every(h => h.totalPaid === 0) ? 0 : null),
      sessionType: kind === 'pt' ? (/sharing|2\s*on\s*1/i.test(name) ? '2on1' : '1on1') : null,
      location: null,
    }
  })
}
