import { ConfigError, OFFLINE_METHODS, type CatalogueEntry, type OfflineMethod, type StudioConfig } from './config'
import { fold, type ConfigLookups } from './lookups'
import { optionHome, planHome } from './packages'
import type { HoldingRow, MemberListRow, OptionSaleRow, PromotionRow, SaleMethodRow, SaleRow } from './readers'
import { registerCandidates } from './register'
import {
  dayNumber,
  isoDay,
  money,
  normaliseOptionName,
  paymentMethodKey,
  storedKind,
  zonedToInstant,
  type CalendarDate,
} from './values'

/**
 * The studio's takings, sale by sale, from Big Spenders (Detail, accrual).
 *
 * Big Spenders is the one report that knows who bought what by **client id**,
 * on what day, where, and what was given back. Pricing Option Expirations
 * knows what each purchase *became* — when it started, when it runs out, what
 * is left — but names its buyer only by name and phone. So each sale line is
 * joined to the register row it created: the same member (the register row
 * could be theirs by name, and by phone where a name is shared), the same
 * option after folding, activated on or after the sale — the latest such sale,
 * the price it was sold for first. A sale paid two ways is two lines here and one
 * register row, whose price is their sum; and a purchase whose start was put
 * back to before the day it was paid for is joined to the sale inside its run.
 * The member always comes from the sale; the register only lends its dates.
 *
 * A return (quantity −1) is joined to the sale it reverses: the same member and
 * option, sold no later than the return, not already reversed, the same amount
 * first, latest first. The register row of a returned sale is a refunded
 * purchase, which is never a live holding.
 *
 * Pure, like the rest of the mapper.
 */

type Row = Record<string, unknown>

/** A sale line that sold something, with what the other reports say about it. */
export type JoinedSale = {
  sale: SaleRow & { clientId: string }
  /** The register row it created, or null where the register has none (a day pass, a promo bundle, a workshop place). */
  register: OptionSaleRow | null
  /** The return that reversed it, if any. */
  returnedBy: SaleRow | null
  /** What a promotion took off it (Promotions), in dollars; 0 where none did. */
  discount: number
}

export type JoinedSales = {
  /** Every line that sold something, oldest first. */
  sold: JoinedSale[]
  /** Returns that reverse no sale. */
  unreversed: SaleRow[]
  /** Register rows no sale created, and the members each could be. */
  unsold: { row: OptionSaleRow; clientIds: string[] }[]
  /** Lines in a block with no client id. */
  noClient: SaleRow[]
  /** Register rows whose sale was returned: refunded, so never live. */
  refunded: Set<OptionSaleRow>
  /** Register row → the sale lines that created it: one, or one per payment of a sale paid several ways. */
  salesOf: Map<OptionSaleRow, JoinedSale[]>
}

/**
 * A sale number as Promotions shows it, the way Big Spenders' text does: its
 * last four digits, with no link to the full one. The two are joined on those.
 */
const shownSaleNumber = (saleId: string) => Number(saleId) % 10_000
const promotionKey = (saleId: string, item: string) => `${shownSaleNumber(saleId)}/${normaliseOptionName(item)}`

const bySale = (a: SaleRow, b: SaleRow) =>
  dayNumber(a.soldAt) - dayNumber(b.soldAt) || Number(a.saleId) - Number(b.saleId) || a.description.localeCompare(b.description)

/**
 * Big Spenders has a line per payment, so one item paid three ways is three
 * lines. The lines of one item in one sale are put back together where they add
 * up to what one cost (`itemPrices`), in the order they come; two of the item
 * are two lines still. Lines that make no whole number of items are left alone.
 */
export function mergePayments(sales: SaleRow[], itemPrices: Record<string, number>): SaleRow[] {
  const keyOf = (s: SaleRow) => `${s.saleId}/${normaliseOptionName(s.description)}`
  const lines = new Map<string, SaleRow[]>()
  for (const s of sales) lines.set(`${s.clientId}/${keyOf(s)}`, [...(lines.get(`${s.clientId}/${keyOf(s)}`) ?? []), s])
  return [...lines.values()].flatMap(mine => {
    const price = itemPrices[keyOf(mine[0]!)]
    if (mine.length < 2 || !price) return mine
    const cents = (n: number) => Math.round(n * 100)
    const whole = mine.filter(s => cents(s.total) === cents(price))
    const items: SaleRow[] = [...whole]
    let part: SaleRow | null = null
    for (const s of mine) {
      if (whole.includes(s)) continue
      const sum: SaleRow = part ? { ...part, total: (cents(part.total) + cents(s.total)) / 100 } : { ...s }
      if (Math.abs(cents(sum.total)) > Math.abs(cents(price))) return mine
      part = sum
      if (cents(sum.total) === cents(price)) {
        items.push(sum)
        part = null
      }
    }
    return part ? mine : items
  })
}

export function joinSales(input: {
  sales: SaleRow[]
  optionSales: OptionSaleRow[]
  promotions: PromotionRow[]
  members: MemberListRow[]
}): JoinedSales {
  const candidatesOf = registerCandidates(input.members)
  const discountOf = new Map<string, number>()
  for (const p of input.promotions) {
    const key = promotionKey(p.saleId, p.item)
    discountOf.set(key, (discountOf.get(key) ?? 0) + p.discount)
  }

  const sold: JoinedSale[] = []
  const noClient: SaleRow[] = []
  const unreversed: SaleRow[] = []
  const lines = [...input.sales].sort(bySale)

  for (const sale of lines) {
    if (sale.quantity < 0) continue
    if (!sale.clientId) {
      noClient.push(sale)
      continue
    }
    // Taken once: a sale of two of one option carries its promotion's discount
    // on one of them, not the whole of it on each.
    const promoted = promotionKey(sale.saleId, sale.description)
    sold.push({
      sale: { ...sale, clientId: sale.clientId },
      register: null,
      returnedBy: null,
      discount: discountOf.get(promoted) ?? 0,
    })
    discountOf.delete(promoted)
  }

  // Each register row to the sale that created it: the latest sale of its
  // option, to a member it could be, on or before the day it started. Asked
  // from the register's side, because a sale the register never recorded (a
  // pack sold years ago, or one it lost) must not reach forward and take a
  // later purchase's row. The surest answer first: the price it was sold for,
  // then a sale paid several ways whose lines add up to that price, then either
  // of those sold after the start (Mindbody lets the desk put a start date back)
  // but inside the run, then any price.
  const salesFor = new Map<string, JoinedSale[]>()
  for (const j of sold) {
    const key = `${j.sale.clientId}/${normaliseOptionName(j.sale.description)}`
    salesFor.set(key, [...(salesFor.get(key) ?? []), j])
  }
  const register = [...input.optionSales].sort(
    (a, b) => dayNumber(a.activation) - dayNumber(b.activation) || a.client.localeCompare(b.client) || a.paid - b.paid,
  )
  const salesOf = new Map<OptionSaleRow, JoinedSale[]>()
  const give = (r: OptionSaleRow, lines: JoinedSale[]) => {
    for (const j of lines) j.register = r
    salesOf.set(r, lines)
  }
  /** The member's sales of this option no register row has yet, latest first. */
  const unclaimed = (r: OptionSaleRow) =>
    candidatesOf(r)
      .flatMap(clientId => salesFor.get(`${clientId}/${normaliseOptionName(r.option)}`) ?? [])
      .filter(j => !j.register)
      .sort((a, b) => bySale(b.sale, a.sale))
  const onOrBefore = (r: OptionSaleRow) => (j: JoinedSale) => dayNumber(j.sale.soldAt) <= dayNumber(r.activation)
  const atItsPrice = (r: OptionSaleRow) => (j: JoinedSale) => money(j.sale.total) === money(r.paid)
  /** The sales among these whose several lines — one per payment — add up to the row's price. */
  const paidInParts = (r: OptionSaleRow, lines: JoinedSale[]) => {
    const bySaleId = new Map<string, JoinedSale[]>()
    for (const j of lines) {
      const key = `${j.sale.clientId}/${j.sale.saleId}`
      bySaleId.set(key, [...(bySaleId.get(key) ?? []), j])
    }
    return [...bySaleId.values()].filter(
      parts => parts.length > 1 && parts.every(j => j.sale.total > 0) && money(parts.reduce((sum, j) => sum + j.sale.total, 0)) === money(r.paid),
    )
  }
  const unjoined = () => register.filter(r => !salesOf.has(r))

  for (const r of unjoined()) {
    const created = unclaimed(r).filter(onOrBefore(r)).find(atItsPrice(r))
    if (created) give(r, [created])
  }
  for (const r of unjoined()) {
    const parts = paidInParts(r, unclaimed(r).filter(onOrBefore(r)))[0]
    if (parts) give(r, parts)
  }
  // Nearest pair first, so a sale goes to the purchase that started closest before it.
  const late = unjoined()
    .flatMap(r => {
      const inRun = unclaimed(r).filter(j => !onOrBefore(r)(j) && dayNumber(j.sale.soldAt) <= dayNumber(r.expiration))
      return [...inRun.filter(atItsPrice(r)).map(j => [j]), ...paidInParts(r, inRun)].map(lines => ({
        r,
        lines,
        gap: dayNumber(lines[0]!.sale.soldAt) - dayNumber(r.activation),
      }))
    })
    .sort((a, b) => a.gap - b.gap)
  for (const { r, lines } of late) if (!salesOf.has(r) && lines.every(j => !j.register)) give(r, lines)
  for (const r of unjoined()) {
    const created = unclaimed(r).find(onOrBefore(r))
    if (created) give(r, [created])
  }

  for (const back of lines) {
    if (back.quantity >= 0) continue
    if (!back.clientId) {
      noClient.push(back)
      continue
    }
    const option = normaliseOptionName(back.description)
    const theirs = sold.filter(j => !j.returnedBy && j.sale.clientId === back.clientId && normaliseOptionName(j.sale.description) === option)
    const candidates = theirs.filter(j => dayNumber(j.sale.soldAt) <= dayNumber(back.soldAt)).reverse()
    const atItsPrice = candidates.filter(j => money(j.sale.total) === money(-back.total))
    // Free passes are all one price, so the price cannot say which went back. The
    // register can: it drops a returned purchase. One given back before the day it
    // was for (a ClassPass booking cancelled ahead) is dated after its return.
    const freePass = back.total === 0 ? (atItsPrice.find(j => !j.register) ?? theirs.find(j => !j.register && j.sale.total === 0)) : undefined
    const reversed = freePass ?? atItsPrice[0] ?? candidates[0]
    if (reversed) reversed.returnedBy = back
    else unreversed.push(back)
  }

  const refunded = new Set<OptionSaleRow>()
  for (const j of sold) if (j.register && j.returnedBy) refunded.add(j.register)
  return { sold, unreversed, noClient, refunded, salesOf, unsold: unjoined().map(row => ({ row, clientIds: candidatesOf(row) })) }
}

/**
 * What an imported package cost: List Price is what was paid, plus whatever a
 * promotion took off, so a discount shows only where one really happened. A
 * package that cost nothing and was not discounted to nothing is
 * **Complimentary** — a free pass, a ClassPass visit — except a Trial the
 * catalogue sells for money, which is a Trial at a price even when this one
 * was free.
 */
export function packageMoney(entry: { kind: string; priceSgd?: number | null }, paid: number, discount = 0) {
  return {
    amount_paid_sgd: money(paid),
    list_price_sgd: money(paid + discount),
    complimentary: paid === 0 && discount === 0 && !(entry.kind === 'trial' && (entry.priceSgd ?? 0) > 0),
  }
}

/**
 * How past sales were paid, from the Sales report (`readSaleMethods`) and the
 * config's `paymentMethods` table: a sale number → a Purchase's offline method
 * and its Mindbody label.
 *
 * A sale paid one way is that way. A sale Mindbody split across methods keeps
 * every label, largest part first ("Cash + Credit card (Visa-Keyed)"), and is
 * `other` unless every part maps to the one method — `offline_method` holds one
 * method, and the label is where the split is kept. Only money taken counts: a
 * $0 line's method, and a return's, say nothing of how the sale was paid.
 *
 * Labels asked for that the table does not map are gathered, not guessed, for
 * the caller to refuse the build with.
 */
function saleMethods(rows: SaleMethodRow[], table: Record<string, OfflineMethod>) {
  const paidBy = new Map<string, SaleMethodRow[]>()
  for (const r of rows) if (r.amount > 0) paidBy.set(r.saleId, [...(paidBy.get(r.saleId) ?? []), r])
  const mapped = new Map(Object.entries(table).map(([label, method]) => [paymentMethodKey(label), method]))
  const unmapped = new Set<string>()
  let split = 0
  let none = 0
  /** Asked once per Purchase: it counts the split, unpaid and unmapped ones it answers for. */
  const methodOf = (saleId: string): { offline_method: OfflineMethod | null; offline_method_label: string | null } => {
    const parts = [...(paidBy.get(saleId) ?? [])].sort((a, b) => b.amount - a.amount || a.methodLabel.localeCompare(b.methodLabel))
    if (parts.length === 0) {
      none++
      return { offline_method: null, offline_method_label: null }
    }
    const methods = new Set(
      parts.map(p => {
        const method = mapped.get(paymentMethodKey(p.methodLabel))
        if (!method) unmapped.add(p.methodLabel)
        return method
      }),
    )
    if (parts.length > 1) split++
    const [method] = methods
    return {
      offline_method: methods.size === 1 && method ? method : 'other',
      offline_method_label: parts.map(p => p.methodLabel).join(' + '),
    }
  }
  return {
    methodOf,
    /** Every label a Purchase needed that the table does not map, sorted. */
    unmapped: () => [...unmapped].sort(),
    counts: () => ({ split, none }),
  }
}

/** A past purchase as history needs it, to point a past visit at the package that paid for it. */
type PastSlot = {
  clientId: string
  entry: CatalogueEntry
  /** The Location the option bought names, for a plan sold once per Location (`optionHome`). */
  home: string | null
  id: string
  kind: string
  sold: number
  from: number
  to: number
  /** How many visits Mindbody took off it: its size, less what it says is left. Null for a plan, which has no size. */
  used: number | null
}

type Sold = Exclude<CatalogueEntry, { migrate: 'skip' } | { kind: 'access_pass' }>

/**
 * Every sale line in the history window that is not a live holding, as a past,
 * inactive package on the member whose id is on the sale — dated on the sale
 * date, at its sale Location where the platform can hold one. Every one that
 * took money is also a provider-less Purchase the package links to, carrying
 * its Mindbody sale number and how it was paid; a return closes that Purchase
 * as a Refund. What cannot be placed is counted, with its money, for the
 * preflight.
 *
 * Finance counts the sale once, from the package: a paid Purchase with no
 * payment behind it is no Money Event of its own, and only lends the package
 * its method (`src/services/finance/list.ts`).
 */
export function pastPackages(input: {
  joined: JoinedSales
  /** How each sale was paid (Sales, Detail Accrual): empty where the report was not downloaded. */
  saleMethods: SaleMethodRow[]
  from: string
  today: CalendarDate
  config: StudioConfig
  tenantId: string
  id: (kind: string, key: string) => string
  ids: Record<string, Record<string, string>>
  memberNames: Map<string, string>
  lookups: ConfigLookups
  workshopOptions: Set<string>
  /** Sale lines that are on a workshop place already (`./workshops.ts`): placed, so neither a package nor a loss. */
  onWorkshops?: Set<JoinedSale>
  /** Sale lines a live package or a spent trial already carries (`./packages.ts`): their money is there, so never here too. */
  onPackages: Set<JoinedSale>
  /** Members who already came across holding a trial, live or spent: a member has one, ever. */
  hasTrial: Set<string>
  /** What Visits Remaining says each member held: when a purchase the register has dropped ran. */
  holdings: HoldingRow[]
}): { clientPackages: Row[]; purchases: Row[]; slots: PastSlot[]; carried: Map<string, JoinedSale[]>; notes: string[] } {
  const { joined, from, today, config, tenantId, id, ids, memberNames } = input
  const tz = config.studio.timezone
  const endOfDay = (d: CalendarDate) => zonedToInstant({ ...d, hour: 23, minute: 59, second: 59 }, tz).toISOString()
  const startOf = (d: CalendarDate) => zonedToInstant({ ...d, hour: 0, minute: 0, second: 0 }, tz).toISOString()
  const entryOf = new Map<string, CatalogueEntry>()
  for (const e of config.catalogue) for (const s of e.mindbodyNames) entryOf.set(normaliseOptionName(s), e)
  const catalogueIds = { ...ids.class_packages, ...ids.pt_packages }

  const clientPackages: Row[] = []
  const purchases: Row[] = []
  const slots: PastSlot[] = []
  const carried = new Map<string, JoinedSale[]>()
  const notes: string[] = []
  const taken = new Set<string>()
  const trials = new Set(input.hasTrial)

  /**
   * When a purchase no register row lends its dates to ran: the member's holding
   * of the option in Visits Remaining. That row is all their purchases of it
   * together, so only where the one sale is all of them.
   */
  const slotKey = (clientId: string, option: string) => `${clientId}/${normaliseOptionName(option)}`
  const boughtOnce = new Map<string, Set<string>>()
  for (const { sale } of joined.sold) {
    const key = slotKey(sale.clientId, sale.description)
    boughtOnce.set(key, (boughtOnce.get(key) ?? new Set()).add(sale.saleId))
  }
  const holdingsOf = new Map<string, HoldingRow[]>()
  for (const h of input.holdings) holdingsOf.set(slotKey(h.clientId, h.option), [...(holdingsOf.get(slotKey(h.clientId, h.option)) ?? []), h])
  const heldAs = (sale: SaleRow & { clientId: string }) => {
    const key = slotKey(sale.clientId, sale.description)
    const [held, ...others] = holdingsOf.get(key) ?? []
    if (!held?.firstActivation || !held.lastExpiration || others.length > 0 || boughtOnce.get(key)!.size > 1) return null
    return { activation: held.firstActivation, expiration: held.lastExpiration, remaining: held.unbooked }
  }
  /** Register rows whose Remaining is already on a package: one sale paid in parts is several lines of one row. */
  const balanceTaken = new Set<OptionSaleRow>()

  /** Why a line was not placed → the lines, and their money. */
  const unplaced = new Map<string, { n: number; total: number }>()
  const miss = (sale: SaleRow, why: string) => {
    const key = `"${sale.description}" — ${why}`
    const had = unplaced.get(key) ?? { n: 0, total: 0 }
    unplaced.set(key, { n: had.n + 1, total: had.total + sale.total })
  }
  const trialsPaidFor = new Map<string, number>()
  let refunds = 0
  const methods = saleMethods(input.saleMethods, config.paymentMethods)

  /** Why a line of this option cannot be a package here, or the entry it is. */
  const placeable = (description: string): Sold | string => {
    const option = normaliseOptionName(description)
    if (input.workshopOptions.has(option)) return 'a place on a workshop, which is a booking, not a package'
    const entry = entryOf.get(option)
    if (!entry) return 'in no catalogue entry'
    if (entry.migrate === 'skip') return 'skipped in the catalogue'
    if (entry.kind === 'access_pass') return 'an access pass, which is no package here'
    return entry
  }
  const inWindow = (sale: SaleRow) => isoDay(sale.soldAt) >= from

  let locationsDropped = 0
  let freeReturned = 0
  const lapsed = { packages: 0, credits: 0 }
  for (const j of joined.sold) {
    const { sale, register, returnedBy } = j
    if (input.onWorkshops?.has(j) || input.onPackages.has(j)) continue
    if (!inWindow(sale)) {
      // Its sale is before the cutoff and did not come across, so there is nothing here to refund.
      if (returnedBy && inWindow(returnedBy)) miss(returnedBy, `returns a sale from before ${from}, which did not come across`)
      continue
    }
    const entry = placeable(sale.description)
    if (typeof entry === 'string') {
      miss(sale, entry)
      if (returnedBy) miss(returnedBy, entry)
      continue
    }
    if (!memberNames.has(sale.clientId)) {
      miss(sale, `client ${sale.clientId} is not in the member list`)
      if (returnedBy) miss(returnedBy, `client ${sale.clientId} is not in the member list`)
      continue
    }
    // A free pass that was given back (ClassPass, for a booking cancelled in time)
    // took no money and paid for nothing, and Mindbody no longer lists it. Written,
    // it would read as a package the member used up.
    if (returnedBy && sale.total === 0) {
      freeReturned++
      continue
    }
    // Still live at the download, by the same test the live packages use:
    // something left and not expired. No live package took it (`onPackages`),
    // and it is not history either: the member is owed it, so they are named.
    // A returned one is refunded, and is history whatever the register says.
    const left = register?.remaining != null && (register.remaining.unlimited || register.remaining.count > 0)
    // One that books no class (`classes: false`) is history too, however much Mindbody shows left.
    if (!returnedBy && entry.classes !== false && register && left && dayNumber(register.expiration) >= dayNumber(today)) {
      miss(sale, 'still live in the register, and on no package that came across')
      notes.push(
        `history purchases: ${memberNames.get(sale.clientId)} (${sale.clientId}) — "${sale.description}" sold ${isoDay(sale.soldAt)} for ${money(sale.total)} is still live in the register ` +
          `(${isoDay(register.activation)} to ${isoDay(register.expiration)}) and came across on no package: add it by hand`,
      )
      continue
    }

    // A member has one trial, ever — the platform holds them to it — so a
    // second is not written; the money it took is named instead.
    if (entry.kind === 'trial' && trials.has(sale.clientId)) {
      if (sale.total > 0) trialsPaidFor.set(`${memberNames.get(sale.clientId)} (${sale.clientId}) — ${sale.description}, ${money(sale.total)}`, 1)
      continue
    }
    if (entry.kind === 'trial') trials.add(sale.clientId)

    const day = isoDay(sale.soldAt)
    const home = optionHome(config, entry, sale.description)
    let key = `past/${sale.clientId}/${day}/${entry.name}`
    for (let n = 2; taken.has(key); n++) key = `past/${sale.clientId}/${day}/${entry.name}#${n}`
    taken.add(key)

    const run = register ?? heldAs(sale)
    const ends = run?.expiration ?? lastDay(sale.soldAt, entry)
    // Nothing of it can be used here, so it does not run past the download.
    const expiry = entry.classes === false && dayNumber(ends) > dayNumber(today) ? today : ends
    const catalogueId = catalogueIds[entry.name] ?? null
    const soldAt = zonedToInstant(sale.soldAt, tz).toISOString()
    // A sale that took money is a Purchase: provider-less, because it never
    // reached a payment provider here, and closed as refunded on the day of its
    // return where it has one. A $0 sale (a comp, a ClassPass visit) is none.
    const refund = returnedBy && sale.total > 0 ? returnedBy : null
    const purchaseId = sale.total > 0 ? id('purchase', key) : null
    // What it ended with, by Mindbody: credits nobody used before it expired stay
    // on it, as they do on one that expires here. None on one given back, or on
    // one that could book no class here.
    const over = !returnedBy && entry.classes !== false && dayNumber(expiry) < dayNumber(today)
    const counted = over && !(register && balanceTaken.has(register)) ? run?.remaining : null
    const unused = entry.kind !== 'unlimited' && counted && !counted.unlimited ? Math.max(0, counted.count) : 0
    if (register) balanceTaken.add(register)
    if (unused > 0) {
      lapsed.packages++
      lapsed.credits += unused
    }
    const row: Row = {
      id: id('client-package', key),
      tenant_id: tenantId,
      client_id: ids.clients![sale.clientId],
      ...storedKind(entry.kind),
      source_class_package_id: entry.kind === 'pt' ? null : catalogueId,
      source_pt_package_id: entry.kind === 'pt' ? catalogueId : null,
      // Only a plan holds a Location here, and it must: its Home Location is
      // the one the option bought names, where Mindbody sold it once per
      // Location; else where it was sold, where that is a Location.
      location_id:
        entry.kind === 'unlimited'
          ? ids.locations![home ?? input.lookups.locations.get(fold(sale.location)) ?? planHome(config, entry)]
          : null,
      ...(entry.kind === 'unlimited'
        ? { duration_months: entry.durationMonths, validity_days: null }
        : { duration_months: null, validity_days: entry.validityDays }),
      cross_location_paid_sgd: null,
      credits_or_sessions_remaining: entry.kind === 'unlimited' ? null : unused,
      expires_at: endOfDay(expiry),
      active: false,
      purchased_at: soldAt,
      ...packageMoney(entry, sale.total, j.discount),
      purchase_id: purchaseId,
    }
    clientPackages.push(row)
    carried.set(row.id as string, [j])
    ids.client_packages![key] = row.id as string
    if (entry.kind !== 'unlimited' && input.lookups.locations.has(fold(sale.location))) locationsDropped++
    slots.push({
      clientId: sale.clientId,
      entry,
      home,
      id: row.id as string,
      kind: entry.kind,
      sold: dayNumber(sale.soldAt),
      from: dayNumber(run?.activation ?? sale.soldAt),
      to: dayNumber(expiry),
      used: entry.kind === 'unlimited' ? null : Math.max(0, entry.credits - unused),
    })

    if (purchaseId) {
      purchases.push({
        id: purchaseId,
        tenant_id: tenantId,
        client_id: ids.clients![sale.clientId],
        kind: entry.kind === 'pt' ? 'pt_package' : 'class_package',
        total_sgd: money(sale.total),
        // What its payment rows add up to, and it has none: the money was taken
        // in Mindbody. So the platform offers no refund of money it never held,
        // and a refunded one holds nothing, as one refunded here does.
        amount_paid_sgd: '0.00',
        status: refund ? 'refunded' : 'paid',
        settled_at: soldAt,
        refunded_at: refund ? startOf(refund.soldAt) : null,
        created_at: soldAt,
        source_sale_id: sale.saleId,
        ...methods.methodOf(sale.saleId),
      })
    }
    if (refund) {
      refunds++
      if (money(-refund.total) !== money(sale.total)) {
        notes.push(
          `history purchases: ${memberNames.get(sale.clientId)} (${sale.clientId}) — "${sale.description}" sold ${day} for ${money(sale.total)} was returned for ${money(-refund.total)}; a Refund here is the whole purchase back`,
        )
      }
    }
  }

  for (const back of joined.unreversed) {
    if (!inWindow(back)) continue
    const entry = placeable(back.description)
    if (typeof entry === 'string') miss(back, entry)
    else {
      notes.push(
        `history purchases: a return of "${back.description}" on ${isoDay(back.soldAt)} for ${memberNames.get(back.clientId!) ?? back.clientId} (${back.clientId}), ${money(back.total)}, reverses no sale, so no Refund was written`,
      )
    }
  }
  for (const line of joined.noClient) if (inWindow(line)) miss(line, 'no client id on the sale')

  // Bought, by the register, and sold by no report: with no sale there is no
  // package and no money, so it is named rather than lost. One still live has a
  // package already, and its own line (`./packages.ts`), as a spent trial has; and
  // one paid for after it had ended took its dates from what the member held.
  for (const { row: r, clientIds } of joined.unsold) {
    const live = r.remaining !== null && (r.remaining.unlimited || r.remaining.count > 0) && dayNumber(r.expiration) >= dayNumber(today)
    const entry = placeable(r.option)
    if (live || r.paid <= 0 || isoDay(r.activation) < from || typeof entry === 'string' || entry.kind === 'trial') continue
    if (slots.some(s => s.entry === entry && s.to === dayNumber(r.expiration) && clientIds.includes(s.clientId))) continue
    notes.push(
      `history purchases: ${r.client} — "${r.option}", ${money(r.paid)}, ${isoDay(r.activation)} to ${isoDay(r.expiration)}, is in Pricing Option Expirations with no sale in Mindbody's sales reports, ` +
        'so neither it nor its money came across: add it by hand if the studio took the money',
    )
  }

  if (unplaced.size > 0) {
    const all = [...unplaced.values()].reduce((sum, u) => ({ n: sum.n + u.n, total: sum.total + u.total }), { n: 0, total: 0 })
    notes.push(`history purchases: ${all.n} sale line(s) totalling ${money(all.total)} were not placed on any member's package`)
    for (const [what, u] of [...unplaced].sort(([a], [b]) => a.localeCompare(b))) {
      notes.push(`history purchases: ${what} — ${u.n} sale line(s), ${money(u.total)}`)
    }
  }
  for (const what of [...trialsPaidFor.keys()].sort()) {
    notes.push(`history purchases: ${what} — a trial for a member who already came across holding one, so the money is not in Finance; a member may hold only one trial ever`)
  }
  if (locationsDropped > 0) {
    notes.push(
      `history purchases: ${locationsDropped} past package(s) were sold at a Location, which is not recorded: the platform keeps a Location only on an Unlimited Plan, so Finance shows them Unattributed`,
    )
  }
  if (lapsed.packages > 0) {
    notes.push(
      `history purchases: ${lapsed.packages} past package(s) expired with ${lapsed.credits} credit(s) or session(s) unused; each keeps that number, as one that expires here does, so the studio can extend it for a member it decides to honour`,
    )
  }
  if (freeReturned > 0) notes.push(`history purchases: ${freeReturned} free pass(es) were given back unused (ClassPass, for a booking cancelled in time), so they are on no member`)
  if (refunds > 0) notes.push(`history purchases: ${refunds} return(s) came across as a Refund on the purchase each reverses`)

  // A method nobody mapped is refused rather than guessed: every one at once, for the answers file.
  const unmapped = methods.unmapped()
  if (unmapped.length > 0) {
    throw new ConfigError(
      unmapped.map(
        label =>
          `paymentMethods: Mindbody's payment method "${label}" is on past purchases and is not mapped — ` +
          `add it to the answers file's paymentMethods as one of ${OFFLINE_METHODS.join(', ')}`,
      ),
    )
  }
  const { split, none } = methods.counts()
  if (purchases.length > 0 && input.saleMethods.length === 0) {
    notes.push(`history purchases: no Sales (Detail Accrual) report was downloaded, so the ${purchases.length} past purchase(s) carry no payment method`)
  } else if (none > 0) {
    notes.push(`history purchases: ${none} past purchase(s) have no payment in the Sales report, so carry no payment method`)
  }
  if (split > 0) {
    notes.push(`history purchases: ${split} past purchase(s) were paid more than one way: every Mindbody method is in the label, and the method is "other" unless they are all one method here`)
  }
  return { clientPackages, purchases, slots, carried, notes }
}

/** The last day a package bought that day was good for, where no register row says: its validity from the sale. */
function lastDay(soldAt: CalendarDate, entry: Sold): CalendarDate {
  const d =
    entry.kind === 'unlimited'
      ? new Date(Date.UTC(soldAt.year, soldAt.month - 1 + entry.durationMonths, soldAt.day - 1))
      : new Date(Date.UTC(soldAt.year, soldAt.month - 1, soldAt.day + entry.validityDays - 1))
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() }
}
