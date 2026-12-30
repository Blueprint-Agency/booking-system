import { decodeEntities, readHtmlTable, type TableRow } from './html-table'
import {
  cleanEmail,
  cleanPhone,
  excelDate,
  isoDay,
  normaliseOptionName,
  excelTime,
  parseClock,
  parseMindbodyDate,
  parseMoney,
  parseSessions,
  tidy,
  type CalendarDate,
  type ClockTime,
  type LocalDateTime,
  type SessionCount,
} from './values'

/**
 * One reader per Mindbody report: a file's text in, typed rows out.
 *
 * Each finds its header row by the column names it needs — not by position,
 * because a report's column set changes with the options it was run with — and
 * then keeps only the rows that are data by that report's own test, which is
 * what drops the group headers, subtotals, blank separators and total lines.
 * A report whose header is missing is refused by name: reading it as empty would
 * import a studio with no members and say nothing.
 */

/** A client barcode: nine digits, or the rare imported legacy shape (two letters, six digits). */
const CLIENT_ID = /^(\d{9}|[A-Z]{2}\d{6})$/

type Columns = Record<string, number>

function header(rows: TableRow[], report: string, required: readonly string[]): { at: number; columns: Columns } {
  const at = rows.findIndex(row => required.every(name => row.cells.some(c => c.toLowerCase() === name.toLowerCase())))
  if (at < 0) {
    throw new Error(`${report}: no header row with the columns ${required.join(', ')} — is this the right report?`)
  }
  const columns: Columns = {}
  rows[at]!.cells.forEach((cell, i) => {
    const key = cell.toLowerCase()
    if (!(key in columns)) columns[key] = i
  })
  return { at, columns }
}

function cell(row: TableRow, columns: Columns, name: string): string {
  const i = columns[name.toLowerCase()]
  return i === undefined ? '' : (row.cells[i] ?? '')
}

/** The client id from its cell, or from a `/clients/<id>/` link where the cell has only a name. */
function clientId(row: TableRow, columns: Columns, name: string): string | null {
  const text = cell(row, columns, name)
  if (CLIENT_ID.test(text)) return text
  for (const link of row.links) {
    const id = link?.match(/\/clients\/([A-Z0-9]+)\//i)?.[1]
    if (id && CLIENT_ID.test(id)) return id
  }
  return null
}

function dataRows(rows: TableRow[], at: number) {
  return rows.slice(at + 1)
}

/* ── 02 Mailing Lists — Mailing List (or Email List): the client master ───── */

export type MemberListRow = {
  id: string
  firstName: string
  lastName: string
  email: string | null
  /** Read the one way every report's phone is, which is how a past sale is told apart by phone (`./register.ts`). */
  phone: string
  /** The Mobile phone cell as written: the mapper formats it with `country`. */
  mobile: string
  /** Where the member lives, as an ISO code (`SG`); empty where the report has no Country. */
  country: string
}

/** `.` and `,` are what a surname field holds when nobody typed one. */
function surname(raw: string): string {
  const name = tidy(raw)
  return /^[.,\s-]*$/.test(name) ? '' : name
}

export function readMemberList(html: string): MemberListRow[] {
  const rows = readHtmlTable(html)
  const { at, columns } = header(rows, 'Member list (Mailing Lists)', ['Last name', 'First name', 'ID', 'Email'])
  const out: MemberListRow[] = []
  for (const row of dataRows(rows, at)) {
    const id = clientId(row, columns, 'ID')
    if (!id) continue // the "Total clients: N" line
    out.push({
      id,
      firstName: tidy(cell(row, columns, 'First name')),
      lastName: surname(cell(row, columns, 'Last name')),
      email: cleanEmail(cell(row, columns, 'Email')),
      phone: cleanPhone(cell(row, columns, 'Mobile phone')),
      mobile: tidy(cell(row, columns, 'Mobile phone')),
      country: tidy(cell(row, columns, 'Country')).toUpperCase(),
    })
  }
  return out
}

/** How many members have an address in the member list. Counted for the preflight; none is imported. */
export function countAddresses(html: string): number {
  const rows = readHtmlTable(html)
  const { at, columns } = header(rows, 'Member list (Mailing Lists)', ['Last name', 'First name', 'ID', 'Email'])
  return dataRows(rows, at).filter(row => clientId(row, columns, 'ID') && /[\p{L}\p{N}]/u.test(cell(row, columns, 'Address'))).length
}

/* ── Birthdays: Schedule at a Glance and Retention Management ─────────────── */

/** `birthday` is a `date` column's own form, `YYYY-MM-DD`. */
export type BirthdayRow = { clientId: string; birthday: string }

/**
 * Every birthday a report with that column gives, one per row that has one. Both
 * write it day first, and `1/1/1900` where nobody typed one.
 */
export function readBirthdays(rows: TableRow[]): BirthdayRow[] {
  const at = rows.findIndex(row => row.cells.some(c => c.toLowerCase() === 'birthday'))
  if (at < 0) return []
  const columns: Columns = {}
  rows[at]!.cells.forEach((c, i) => {
    if (!(c.toLowerCase() in columns)) columns[c.toLowerCase()] = i
  })
  return dataRows(rows, at).flatMap(row => {
    const id = clientId(row, columns, 'Client ID') ?? clientId(row, columns, 'ID')
    const born = parseMindbodyDate(cell(row, columns, 'Birthday'), 'DM')
    return id && born && born.year > 1900 ? [{ clientId: id, birthday: isoDay(born) }] : []
  })
}

/* ── 01 Membership — New Version Detail: the Location a membership is held at ─ */

export type MembershipRow = {
  id: string
  /** `Active`, `Expired`, … */
  status: string
  /** The Location's name, as the timetable spells it. */
  location: string
}

/** Takes a workbook already read into rows (`./xlsx.ts`): one row per member who has held a membership. */
export function readMembership(rows: TableRow[]): MembershipRow[] {
  const { at, columns } = header(rows, 'Membership (New Version Detail)', ['BarcodeID', 'Status', 'Location'])
  const out: MembershipRow[] = []
  for (const row of dataRows(rows, at)) {
    const id = clientId(row, columns, 'BarcodeID')
    if (!id) continue
    out.push({ id, status: tidy(cell(row, columns, 'Status')), location: tidy(cell(row, columns, 'Location')) })
  }
  return out
}

/* ── 21 Referral Types (detail files): each client's profile creation date ─── */

export type ReferralRow = { id: string; createdAt: LocalDateTime }

export function readReferralTypes(html: string): ReferralRow[] {
  const rows = readHtmlTable(html)
  const { at, columns } = header(rows, 'Referral Types', ['Client', 'Barcode', 'Entry Date'])
  const out: ReferralRow[] = []
  for (const row of dataRows(rows, at)) {
    const id = clientId(row, columns, 'Barcode')
    // Entry Date is D/M/YYYY with a lower-case am/pm, or the date alone.
    const createdAt = parseMindbodyDate(cell(row, columns, 'Entry Date'), 'DM')
    if (!id || !createdAt) continue
    out.push({ id, createdAt })
  }
  return out
}

/* ── 24 Retention Management: gender, for members holding a membership ────── */

export type RetentionRow = {
  id: string
  gender: 'female' | 'male' | null
  /** Mindbody's numeric location id, as the report prints it. */
  location: string
  memberSince: LocalDateTime | null
  membershipExpiration: LocalDateTime | null
  lastVisit: LocalDateTime | null
}

export function readRetentionManagement(html: string): RetentionRow[] {
  const rows = readHtmlTable(html)
  const { at, columns } = header(rows, 'Retention Management', ['ID', 'Gender', 'Member Since'])
  const out: RetentionRow[] = []
  for (const row of dataRows(rows, at)) {
    const id = clientId(row, columns, 'ID')
    if (!id) continue
    const gender = cell(row, columns, 'Gender').toUpperCase()
    out.push({
      id,
      gender: gender === 'F' ? 'female' : gender === 'M' ? 'male' : null,
      location: cell(row, columns, 'Location'),
      memberSince: parseMindbodyDate(cell(row, columns, 'Member Since'), 'DM'),
      // The one M/D column in an otherwise D/M report.
      membershipExpiration: parseMindbodyDate(cell(row, columns, 'Membership Expiration'), 'MD'),
      lastVisit: parseMindbodyDate(cell(row, columns, 'Last'), 'DM'),
    })
  }
  return out
}

/* ── 35 Phone Book: the staff master ──────────────────────────────────────── */

export type PhoneBookRow = {
  /** `First Last`, spaces collapsed. There is no staff id in any report. */
  name: string
  phone: string
  email: string | null
  active: boolean
  teacher: boolean
  staff: boolean
}

export function readPhoneBook(html: string): PhoneBookRow[] {
  const rows = readHtmlTable(html)
  const { at, columns } = header(rows, 'Staff phone book', ['Name', 'Email', 'Active', 'Teacher'])
  const flag = (row: TableRow, name: string) => cell(row, columns, name).toLowerCase() === 'true'
  const out: PhoneBookRow[] = []
  for (const row of dataRows(rows, at)) {
    const name = tidy(cell(row, columns, 'Name'))
    if (!name) continue
    out.push({
      name,
      phone: cleanPhone(cell(row, columns, 'Mobile phone')),
      email: cleanEmail(cell(row, columns, 'Email')),
      active: flag(row, 'Active'),
      teacher: flag(row, 'Teacher'),
      staff: flag(row, 'Staff'),
    })
  }
  return out
}

/* ── 15 Visits Remaining — Detail: what every client holds, by pricing option ─ */

export type HoldingRow = {
  clientId: string
  serviceCategory: string
  /** The pricing option's name as written: case and spacing vary, and some contain ` | `. */
  option: string
  firstActivation: LocalDateTime | null
  lastExpiration: LocalDateTime | null
  /** What was paid for these holdings, in dollars. */
  totalPaid: number
  purchased: SessionCount | null
  remaining: SessionCount | null
  /** Remaining, less the future visits already booked against it. */
  unbooked: SessionCount | null
}

/**
 * Takes a workbook already read into rows (`./xlsx.ts`). One row per client,
 * service category and pricing option — a client's holdings of one option are
 * combined, so this is what they hold and not what they bought.
 */
export function readVisitsRemaining(rows: TableRow[]): HoldingRow[] {
  const { at, columns } = header(rows, 'Visits Remaining', ['Client ID', 'Pricing option', 'Visits Remaining', 'Unbooked'])
  const out: HoldingRow[] = []
  for (const row of dataRows(rows, at)) {
    const id = clientId(row, columns, 'Client ID')
    const option = tidy(cell(row, columns, 'Pricing option'))
    if (!id || !option) continue
    out.push({
      clientId: id,
      serviceCategory: tidy(cell(row, columns, 'Service Category')),
      option,
      firstActivation: parseMindbodyDate(cell(row, columns, 'First Activation Date'), 'DM'),
      lastExpiration: parseMindbodyDate(cell(row, columns, 'Last Expiration Date'), 'DM'),
      totalPaid: parseMoney(cell(row, columns, 'Total Amount')) ?? 0,
      purchased: parseSessions(cell(row, columns, 'Purchased')),
      remaining: parseSessions(cell(row, columns, 'Visits Remaining')),
      unbooked: parseSessions(cell(row, columns, 'Unbooked')),
    })
  }
  return out
}

/* ── 13 Pricing Option Expirations: every option sold, one row per purchase ── */

export type OptionSaleRow = {
  /** `Surname, First`. The report carries no client id, not even in a link. */
  client: string
  /** Digits only, and empty where the report has no phone column: the tie-break when two members share a name. */
  phone: string
  option: string
  activation: LocalDateTime
  expiration: LocalDateTime
  paid: number
  /**
   * Sessions left on this purchase at the download. Read with the same
   * sentinel as everywhere else, and null where the report has no such column.
   */
  remaining: SessionCount | null
}

export function readPricingOptionRegister(html: string): OptionSaleRow[] {
  const rows = readHtmlTable(html)
  const { at, columns } = header(rows, 'Pricing Option Expirations', [
    'Client',
    'Pricing Options/Memberships',
    'Activation Date',
    'Expiration Date',
  ])
  const out: OptionSaleRow[] = []
  for (const row of dataRows(rows, at)) {
    const activation = parseMindbodyDate(cell(row, columns, 'Activation Date'), 'DM')
    const expiration = parseMindbodyDate(cell(row, columns, 'Expiration Date'), 'DM')
    const option = tidy(cell(row, columns, 'Pricing Options/Memberships'))
    if (!activation || !expiration || !option) continue
    out.push({
      client: tidy(cell(row, columns, 'Client')),
      phone: cleanPhone(cell(row, columns, 'Phone #') || cell(row, columns, 'Phone') || cell(row, columns, 'Mobile phone')),
      option,
      activation,
      expiration,
      paid: parseMoney(cell(row, columns, 'Paid')) ?? 0,
      remaining: parseSessions(cell(row, columns, 'Remaining')),
    })
  }
  return out
}

/* ── 19 Big Spenders — Detail (accrual): every sale line ──────────────────── */

export type SaleRow = {
  /** The client whose block the line is in, from the block header's link. Null where the header has no link. */
  clientId: string | null
  /**
   * The full sale number, from the Sale ID cell's link (`saleno=`). The cell's
   * text is only its last four digits, which repeat every 10,000 sales.
   */
  saleId: string
  soldAt: LocalDateTime
  description: string
  location: string
  /** -1 on a return. */
  quantity: number
  total: number
}

/**
 * Sale lines only. The report is client blocks — a header row repeated per
 * client (and again at each page break), a section row, the lines, subtotals
 * and a total — and a line is the one row whose first cell is a sale number and
 * whose second is a date. The one report whose dates are M/D.
 *
 * The header's first cell is the client's name, linked to their
 * `/clients/<id>/purchases` page: that id is who every line under it belongs
 * to, until the next header.
 */
export function readSales(html: string): SaleRow[] {
  const rows = readHtmlTable(html)
  const { at, columns } = header(rows, 'Big Spenders (detail)', ['Sale Date', 'Description', 'Quantity', 'Sales Total'])
  const out: SaleRow[] = []
  let client: string | null = null
  for (const row of rows.slice(at)) {
    if (row.cells.some(c => c.toLowerCase() === 'sale date')) {
      client = clientId(row, {}, '')
      continue
    }
    const saleId = row.links[0]?.match(/[?&]saleno=(\d+)/i)?.[1] ?? row.cells[0] ?? ''
    const soldAt = parseMindbodyDate(cell(row, columns, 'Sale Date'), 'MD')
    if (!/^\d+$/.test(saleId) || !soldAt) continue
    out.push({
      clientId: client,
      saleId,
      soldAt,
      description: tidy(cell(row, columns, 'Description')),
      location: tidy(cell(row, columns, 'Location')),
      quantity: parseMoney(cell(row, columns, 'Quantity')) ?? 0,
      total: parseMoney(cell(row, columns, 'Sales Total')) ?? 0,
    })
  }
  return out
}

/* ── 23 Promotions — Detail: every sale a promotion took money off ─────────── */

export type PromotionRow = {
  /**
   * The sale number, shortened to its last four digits as Big Spenders' text
   * shows it, and with no link to the full one. Joined on those four digits
   * (`./sales.ts`): this report has no client id.
   */
  saleId: string
  soldAt: LocalDateTime
  /** The promotion's own name, as the studio set it up. */
  promotion: string
  item: string
  /** Dollars taken off the line. */
  discount: number
  /** Dollars paid for the line, after the discount. */
  total: number
}

/** One row per discounted line, and a totals row with no sale number at the end. D/M, like most of Mindbody. */
export function readPromotions(html: string): PromotionRow[] {
  const rows = readHtmlTable(html)
  const { at, columns } = header(rows, 'Promotions (detail)', ['Date', 'Sale ID', 'Promotion', 'Item', 'Discount', 'Total'])
  const out: PromotionRow[] = []
  for (const row of dataRows(rows, at)) {
    const saleId = tidy(cell(row, columns, 'Sale ID'))
    const soldAt = parseMindbodyDate(cell(row, columns, 'Date'), 'DM')
    if (!/^\d+$/.test(saleId) || !soldAt) continue
    out.push({
      saleId,
      soldAt,
      promotion: tidy(cell(row, columns, 'Promotion')),
      item: tidy(cell(row, columns, 'Item')),
      discount: parseMoney(cell(row, columns, 'Discount')) ?? 0,
      total: parseMoney(cell(row, columns, 'Total')) ?? 0,
    })
  }
  return out
}

/* ── 44 Sales — Detail (accrual): how each sale was paid ──────────────────── */

export type SaleMethodRow = {
  /**
   * The full sale number. Big Spenders shows only its last four digits, and has
   * the full one in its Sale ID link (`saleno=`): join on that.
   */
  saleId: string
  /** Mindbody's own name for the method, as the report writes it: `Cash`, `Credit card (<card>-Keyed)`, `Misc. (<method>)`. */
  methodLabel: string
  /** Dollars paid this way on this sale; negative on a return. */
  amount: number
}

/**
 * One row per sale × method. The workbook has a line per item × payment: a sale
 * paid two ways repeats each item line, "Item Total" the whole line and "Total
 * Paid w/ Payment Method" the part paid that way. Those parts are added up per
 * method, so two items on one card, or two payments by one method, are one row.
 * A line is a row whose Sale ID is a number, which drops any heading, blank or
 * total row. A return that moved no money has no method and is dropped; a paid
 * line with no method is refused, since any method given it would be a guess.
 */
export function readSaleMethods(rows: TableRow[]): SaleMethodRow[] {
  const { at, columns } = header(rows, 'Sales (detail)', ['Sale ID', 'Total Paid w/ Payment Method', 'Payment Method'])
  const out = new Map<string, SaleMethodRow>()
  for (const row of dataRows(rows, at)) {
    const saleId = tidy(cell(row, columns, 'Sale ID'))
    if (!/^\d+$/.test(saleId)) continue
    const methodLabel = tidy(cell(row, columns, 'Payment Method'))
    const amount = parseMoney(cell(row, columns, 'Total Paid w/ Payment Method')) ?? 0
    if (!methodLabel) {
      if (amount === 0) continue
      throw new Error(`Sales (detail): sale ${saleId} paid ${amount} with no payment method`)
    }
    const key = `${saleId}\n${methodLabel}`
    const seen = out.get(key)
    if (seen) seen.amount = Math.round((seen.amount + amount) * 100) / 100
    else out.set(key, { saleId, methodLabel, amount })
  }
  return [...out.values()]
}

/**
 * The same report's client for each sale number. Its Client ID is the member's
 * own today, where Big Spenders' link can still hold one Mindbody has replaced.
 * A sale number with two clients is left out.
 */
export function readSaleClients(rows: TableRow[]): Record<string, string> {
  const { at, columns } = header(rows, 'Sales (detail)', ['Sale ID'])
  const out = new Map<string, string | null>()
  for (const row of dataRows(rows, at)) {
    const saleId = tidy(cell(row, columns, 'Sale ID'))
    const id = tidy(cell(row, columns, 'Client ID'))
    if (!/^\d+$/.test(saleId) || !CLIENT_ID.test(id)) continue
    out.set(saleId, out.has(saleId) && out.get(saleId) !== id ? null : id)
  }
  return Object.fromEntries([...out].flatMap(([saleId, id]) => (id === null ? [] : [[saleId, id]])))
}

/**
 * What one of an item cost in each sale, by `<sale number>/<item, normalised>`:
 * Item Total is the whole item's on every row, however many payments paid it.
 * An item at two prices in one sale is left out.
 */
export function readItemPrices(rows: TableRow[]): Record<string, number> {
  const { at, columns } = header(rows, 'Sales (detail)', ['Sale ID'])
  const out = new Map<string, number | null>()
  for (const row of dataRows(rows, at)) {
    const saleId = tidy(cell(row, columns, 'Sale ID'))
    const price = parseMoney(cell(row, columns, 'Item Total'))
    const item = normaliseOptionName(cell(row, columns, 'Item name'))
    if (!/^\d+$/.test(saleId) || price === null || !item) continue
    const key = `${saleId}/${item}`
    out.set(key, out.has(key) && out.get(key) !== price ? null : price)
  }
  return Object.fromEntries([...out].flatMap(([key, price]) => (price === null ? [] : [[key, price]])))
}

/** What was sold in a month and what was given back, in dollars: `returned` is negative. */
export type SaleTotals = { sold: number; returned: number }

/**
 * The same report's own total for each month (`YYYY-MM`), by Sale Date: what
 * `./sales-check.ts` holds Finance against. The payments are added up, so a
 * sale paid two ways counts once. Null where the workbook has no Sale Date.
 */
export function readSalesByMonth(rows: TableRow[]): Record<string, SaleTotals> | null {
  const { at, columns } = header(rows, 'Sales (detail)', ['Sale ID', 'Total Paid w/ Payment Method'])
  if (!('sale date' in columns)) return null
  const cents = new Map<string, { sold: number; returned: number }>()
  for (const row of dataRows(rows, at)) {
    const saleId = tidy(cell(row, columns, 'Sale ID'))
    if (!/^\d+$/.test(saleId)) continue
    const day = excelDate(cell(row, columns, 'Sale Date'))
    if (!day) throw new Error(`Sales (detail): sale ${saleId} has no date`)
    const month = isoDay(day).slice(0, 7)
    const amount = Math.round((parseMoney(cell(row, columns, 'Total Paid w/ Payment Method')) ?? 0) * 100)
    const had = cents.get(month) ?? { sold: 0, returned: 0 }
    had[amount < 0 ? 'returned' : 'sold'] += amount
    cents.set(month, had)
  }
  return Object.fromEntries([...cents].sort().map(([month, c]) => [month, { sold: c.sold / 100, returned: c.returned / 100 }]))
}

/* ── 04 Account Balances — All balances: money on account, either way ─────── */

export type AccountBalanceRow = {
  clientId: string
  /** Negative when the client owes the studio. */
  balance: number
}

export function readAccountBalances(html: string): AccountBalanceRow[] {
  const rows = readHtmlTable(html)
  const { at, columns } = header(rows, 'Account Balances', ['ID', 'Client', 'Account balance'])
  const out: AccountBalanceRow[] = []
  for (const row of dataRows(rows, at)) {
    const id = clientId(row, columns, 'ID')
    const balance = parseMoney(cell(row, columns, 'Account balance'))
    if (!id || balance === null) continue // the "Total:" line
    out.push({ clientId: id, balance })
  }
  return out
}

/* ── 34 Staff Schedule — ALL, Scheduled: the timetable, empty classes and all ─ */

export type ScheduledClassRow = {
  /** The teacher, from the section heading: `FIRST LAST`, upper-case. */
  staff: string
  date: CalendarDate
  start: ClockTime
  end: ClockTime
  /** The class name with any trailing `***` removed. */
  description: string
  /** `***` after the name: a substitute is teaching, and `staff` is that substitute. */
  substitute: boolean
  location: string
  /** Mindbody's service category: the studio's programme, or a workshop's or a retreat's own. */
  serviceCategory: string
  room: string
}

const SECTION = /^SCHEDULE FOR\s+(.+)$/i
const DAY_HEADING = /^[A-Za-z]+,\s+(\d{1,2})\s+([A-Za-z]+)\s+(\d{4})$/
const TIME_RANGE = /^(\d{1,2}:\d{2}\s*[ap]m)\s*-\s*(\d{1,2}:\d{2}\s*[ap]m)$/i
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december']

/**
 * The one report with no header row. It is nested tables: a `SCHEDULE FOR …`
 * heading per teacher, a bold day heading, then six cells per row — time,
 * name, location, service category, room, notes — so a heading can share a row
 * with whatever follows it and every cell is looked at for what it is.
 *
 * Three kinds of row carry a time, and one is a class:
 *  - a class, with its Location filled;
 *  - the italic "Unavailable - Teaching Class" block Mindbody writes beside
 *    every class, with everything after the name blank;
 *  - an appointment-availability window, with no Location either.
 * The `TOTAL # OF CLASSES` footer sits in a cell like a day heading's and is neither.
 */
export function readStaffSchedule(html: string): ScheduledClassRow[] {
  const out: ScheduledClassRow[] = []
  let staff: string | null = null
  let date: CalendarDate | null = null
  for (const row of readHtmlTable(html)) {
    for (const [i, text] of row.cells.entries()) {
      const section = SECTION.exec(text)
      if (section) {
        staff = tidy(section[1]!)
        date = null
        continue
      }
      const day = DAY_HEADING.exec(text)
      if (day) {
        const month = MONTHS.indexOf(day[2]!.toLowerCase()) + 1
        date = month > 0 ? { year: Number(day[3]), month, day: Number(day[1]) } : null
        continue
      }
      const range = TIME_RANGE.exec(text)
      if (!range || !staff || !date) continue
      const [start, end] = [parseClock(range[1]!), parseClock(range[2]!)]
      const name = tidy(row.cells[i + 1] ?? '')
      const location = tidy(row.cells[i + 2] ?? '')
      if (!start || !end || !name || !location || /^unavailable\b/i.test(name)) break
      out.push({
        staff,
        date,
        start,
        end,
        description: tidy(name.replace(/\*+\s*$/, '')),
        substitute: /\*+\s*$/.test(name),
        location,
        serviceCategory: tidy(row.cells[i + 3] ?? ''),
        room: tidy(row.cells[i + 4] ?? ''),
      })
      break
    }
  }
  return out
}

/* ── 17 Schedule at a Glance: the roster, one row per client per class ─────── */

export type RosterRow = {
  date: CalendarDate
  start: ClockTime
  end: ClockTime | null
  description: string
  /** `Last, First`. */
  staff: string
  room: string
  location: string
  clientId: string
  /** `Reserved`, `Signed in`, `Late Cancel`, … */
  status: string
  /** What was written on the appointment (`Appointment Notes`). Not `Notes`, which may be the member's own account notes. */
  notes: string
  /** Who booked it: a member of staff (`First Last`), `Client` for the member themselves, or a system user. */
  scheduledBy: string
}

/**
 * Takes a workbook already read into rows (`./xlsx.ts`). Dates and times are
 * real workbook values here — a day count and a fraction of a day — and are
 * read as such; a text date is accepted too, D/M like the rest of Mindbody.
 */
export function readRoster(rows: TableRow[]): RosterRow[] {
  const { at, columns } = header(rows, 'Schedule at a Glance', ['Date', 'Start time', 'Description', 'Staff', 'Client ID', 'Status'])
  const out: RosterRow[] = []
  for (const row of dataRows(rows, at)) {
    const id = clientId(row, columns, 'Client ID')
    const date = excelDate(cell(row, columns, 'Date')) ?? parseMindbodyDate(cell(row, columns, 'Date'), 'DM')
    const start = excelTime(cell(row, columns, 'Start time')) ?? parseClock(cell(row, columns, 'Start time'))
    if (!id || !date || !start) continue
    out.push({
      date: { year: date.year, month: date.month, day: date.day },
      start,
      end: excelTime(cell(row, columns, 'End time')) ?? parseClock(cell(row, columns, 'End time')),
      description: tidy(cell(row, columns, 'Description')),
      staff: tidy(cell(row, columns, 'Staff')),
      room: tidy(cell(row, columns, 'Room')),
      location: tidy(cell(row, columns, 'Location')),
      clientId: id,
      status: tidy(cell(row, columns, 'Status')),
      notes: tidy(cell(row, columns, 'Appointment Notes')),
      scheduledBy: tidy(cell(row, columns, 'Scheduled by')),
    })
  }
  return out
}

/* ── 38 Pay Rates: what each teacher is paid for a class ──────────────────── */

export type PayRateRow = {
  /** `Last, First`. */
  staff: string
  /**
   * Dollars per class; 0 where every slot is 0 (the teacher really is paid
   * nothing); null where they have no per-class rate but are paid per head.
   */
  perClass: number | null
  /** Dollars per client on the class, or null where there is no such rate. */
  perClient: number | null
}

/**
 * Takes a workbook already read into rows. A block per teacher: a row naming
 * them and the rate slots, then a `Rate` row of amounts under those slots, then
 * bonus and tier rows nobody uses. The per-class rate is the first amount above
 * zero in a slot whose name says "Per Class", and the per-head rate the same
 * under "Per Client".
 */
export function readPayRates(rows: TableRow[]): PayRateRow[] {
  const out: PayRateRow[] = []
  let block: { staff: string; slots: string[] } | null = null
  for (const row of rows) {
    const [first = '', second = '', ...rest] = row.cells
    if (first && !second && rest.some(c => /\brate\b/i.test(c)) && !/^default:/i.test(first)) {
      block = { staff: tidy(first), slots: rest }
      continue
    }
    if (block && /^rate$/i.test(second)) {
      const slots = block.slots
      const amounts = rest.map((c, i) => ({ slot: slots[i] ?? '', amount: parseMoney(c) }))
      const first = (slot: RegExp) => amounts.find(a => slot.test(a.slot) && a.amount !== null && a.amount > 0)?.amount ?? null
      const perClient = first(/per client/i)
      // A real 0 only where every slot says $0.00: a blank or a percentage says nothing about per-class pay.
      const perClass = first(/per class/i) ?? (amounts.length > 0 && amounts.every(a => a.amount === 0) ? 0 : null)
      out.push({ staff: block.staff, perClass, perClient })
      block = null
    }
  }
  return out
}

/* ── 16 Attendance — Date: every visit that was booked, and how it ended ──── */

export type AttendanceRow = {
  date: CalendarDate
  start: ClockTime
  end: ClockTime | null
  description: string
  /** `Last, First`. */
  staff: string
  room: string
  location: string
  clientId: string
  /** `Signed in`, `Absent`, `Late Cancel`, `Early Cancel`, `Reserved`, … */
  status: string
  /** The pricing option the visit was taken from, as written. Blank where Mindbody recorded none. */
  option: string
  /** Where that option was sold: a Location's name, or `Online Store`. Empty where the report has no such column. */
  saleLocation: string
  /**
   * The status was read from the Yes/No flags, where "neither" cannot tell a
   * visit from a seat nobody marked: the roster's Status says which.
   */
  fromFlags?: boolean
  /**
   * Whether the visit counted towards the teacher's pay (`Staff Paid`). False
   * too on a roster-shaped row whose Status is `Unpaid`; null (or absent) where
   * the report does not say.
   */
  staffPaid?: boolean | null
}

/** The columns of Attendance without Revenue's detail views, which say how a visit ended in three flags rather than a Status. */
const ATTENDANCE_FLAGS = ['Date', 'Time', 'Type', 'Staff', 'Client ID', 'Pricing Option', 'Staff Paid', 'Late Cancel', 'No-show'] as const

/**
 * A visit's Status, from the Yes/No flags the Attendance without Revenue report
 * writes instead of one. Late cancel and no-show are what the flags say; a
 * visit that is neither is one the member came to. `Staff Paid` is not read:
 * it says whether the visit counted towards the teacher's pay, and a visit that
 * did not was still attended. The report's own "upcoming" rows, on the day of
 * the download, are neither too — the roster's Status tells those apart, which
 * is the mapper's to join (`./history.ts`).
 */
function statusFromFlags(row: TableRow, columns: Columns): string {
  const yes = (name: string) => /^yes$/i.test(cell(row, columns, name).trim())
  if (yes('Late Cancel')) return 'Late Cancel'
  if (yes('No-show')) return 'No Show'
  return 'Signed in'
}

/**
 * Takes a workbook already read into rows (`./xlsx.ts`), like the roster. One
 * file, or one per year where a studio's history is too much for one.
 *
 * One row per visit — the history that the platform's past bookings, check-ins
 * and cancellations are made from — with the pricing option the visit was
 * taken from, which is what lets an imported booking point at the package that
 * paid for it.
 *
 * Mindbody's **Attendance without Revenue** report (any of its detail views:
 * Date, Client, Staff member, Visit type) writes a visit as `Time`, `Type` (the
 * class name) and `Visit Location`, and says how it ended in the `Staff Paid`,
 * `Late Cancel` and `No-show` flags; it has no Room and no end time, which the
 * schedule report supplies. A roster-shaped export (`Start time`,
 * `Description`, `Status`) is read too. Early cancellations are in neither: the
 * reservation is gone from the report once it is cancelled early.
 */
export function readAttendance(rows: TableRow[]): AttendanceRow[] {
  const flagged = rows.some(row => ATTENDANCE_FLAGS.every(name => row.cells.some(c => c.toLowerCase() === name.toLowerCase())))
  const { at, columns } = flagged
    ? header(rows, 'Attendance', ATTENDANCE_FLAGS)
    : header(rows, 'Attendance', ['Date', 'Start time', 'Description', 'Staff', 'Client ID', 'Status', 'Pricing option'])
  const time = flagged ? 'Time' : 'Start time'
  const out: AttendanceRow[] = []
  for (const row of dataRows(rows, at)) {
    const id = clientId(row, columns, 'Client ID')
    const date = excelDate(cell(row, columns, 'Date')) ?? parseMindbodyDate(cell(row, columns, 'Date'), 'DM')
    const start = excelTime(cell(row, columns, time)) ?? parseClock(cell(row, columns, time))
    if (!id || !date || !start) continue
    // `n/a` is how this report writes "no pricing option".
    const option = tidy(cell(row, columns, 'Pricing option'))
    const status = flagged ? statusFromFlags(row, columns) : tidy(cell(row, columns, 'Status'))
    out.push({
      date: { year: date.year, month: date.month, day: date.day },
      start,
      end: flagged ? null : (excelTime(cell(row, columns, 'End time')) ?? parseClock(cell(row, columns, 'End time'))),
      description: tidy(cell(row, columns, flagged ? 'Type' : 'Description')),
      staff: tidy(cell(row, columns, 'Staff')),
      room: flagged ? '' : tidy(cell(row, columns, 'Room')),
      location: tidy(cell(row, columns, flagged ? 'Visit Location' : 'Location')),
      clientId: id,
      status,
      option: /^n\/a$/i.test(option) ? '' : option,
      saleLocation: tidy(cell(row, columns, 'Sale Location')),
      ...(flagged ? { fromFlags: true } : {}),
      staffPaid: flagged ? /^yes$/i.test(cell(row, columns, 'Staff Paid').trim()) : /^unpaid\b/i.test(status) ? false : null,
    })
  }
  return out
}

/* ── 08 Cancellations — Individual records: when each booking was given up ── */

export type CancellationRow = {
  /** When it was cancelled, on the studio's clock. */
  cancelledAt: LocalDateTime
  /** The client's own name (`First Last`), a staff member's, or a system user such as `_ClassPass API`. */
  cancelledBy: string
  /** The class it was cancelled from. */
  date: CalendarDate
  start: ClockTime | null
  /** The class name, cut to 14 characters by Mindbody. */
  description: string
  /** The client, `First Last`. The report has no client id. */
  client: string
  /** `early` or `late`. */
  method: string
}

/**
 * One row per cancelled reservation. The rows have no opening `<tr>`, which
 * `readHtmlTable` forgives; an empty piece is the header and "No Cancellations".
 */
export function readCancellations(html: string): CancellationRow[] {
  const rows = readHtmlTable(html)
  const { at, columns } = header(rows, 'Cancellations', CANCELLATION_COLUMNS)
  return dataRows(rows, at).flatMap(row => cancellationLine(row, columns) ?? [])
}

const CANCELLATION_COLUMNS = ['Cancel Date/Time', 'Cancelled By', 'Date', 'Time', 'Client', 'Method']

/** One cancelled reservation, as both views of the report write it; null for any other row. */
function cancellationLine(row: TableRow, columns: Columns): CancellationRow | null {
  const cancelledAt = parseMindbodyDate(cell(row, columns, 'Cancel Date/Time'), 'DM')
  const date = parseMindbodyDate(cell(row, columns, 'Date'), 'DM')
  if (!cancelledAt || !date) return null
  return {
    cancelledAt,
    cancelledBy: tidy(cell(row, columns, 'Cancelled By')),
    date: { year: date.year, month: date.month, day: date.day },
    // `h:mm am`, now and then with seconds; `TBD` on an appointment.
    start: parseClock(cell(row, columns, 'Time').trim().replace(/^(\d{1,2}:\d{2}):\d{2}(\s*[ap]m)$/i, '$1$2')),
    description: tidy(cell(row, columns, 'Type')),
    client: tidy(cell(row, columns, 'Client')),
    method: tidy(cell(row, columns, 'Method')).toLowerCase(),
  }
}

/* ── 08 Cancellations — Group cancellations: the classes the studio called off ─ */

export type GroupCancellationRow = CancellationRow & {
  /** Mindbody's id for the group: one per class cancelled, from the block's "restore group" link. */
  group: string
  location: string
  /** The class's teacher, cut to 20 characters by Mindbody. */
  teacher: string
}

/**
 * The same columns as the Individual records, in blocks: a `Group
 * Cancellation:` row per class the studio cancelled, then a line per member
 * whose reservation went with it. A class nobody was booked on has no line,
 * so it is not in this report at all.
 */
export function readGroupCancellations(html: string): GroupCancellationRow[] {
  const rows = readHtmlTable(html)
  const { at, columns } = header(rows, 'Group cancellations', [...CANCELLATION_COLUMNS, 'Teacher'])
  const out: GroupCancellationRow[] = []
  let group: string | null = null
  let blocks = 0
  for (const row of dataRows(rows, at)) {
    if (row.cells.some(c => /^group cancellation:?$/i.test(c))) {
      blocks++
      group = row.links.map(link => link?.match(/[?&]id=(\d+)/)?.[1]).find(Boolean) ?? `#${blocks}`
      continue
    }
    const line = group === null ? null : cancellationLine(row, columns)
    if (!line) continue
    out.push({ ...line, group: group!, location: tidy(cell(row, columns, 'Location')), teacher: tidy(cell(row, columns, 'Teacher')) })
  }
  return out
}

/* ── 39 Payroll — Detail: what each teacher was actually paid, per class ──── */

export type PayrollRow = {
  /** The teacher, from the heading above their block. */
  staff: string
  date: CalendarDate
  /** Null where Mindbody wrote `TBD` — a revenue share on something with no set time (a retreat). */
  start: ClockTime | null
  /** The class name; blank on the per-client and appointment tables, which have none. */
  description: string
  /** Dollars earned for that one class (or client, or appointment). */
  earnings: number
  /**
   * Which table the line is in: `class` (one line per class taught), `class_per_client`
   * (a percentage-rate class: one line per client) or `appointment` (PT).
   */
  table: 'class' | 'class_per_client' | 'appointment'
  /**
   * The pay rate named above the line's table — `Per Class Rate`, `PT (50%)`,
   * `Percentage Rate (30%)`, a flat `PT` — or null where the report names none.
   */
  rate: PayrollRate | null
  /** The `Base Pay` column: on a flat rate, what one class or appointment pays. Null where the table has none. */
  basePay: number | null
}

/** A pay rate as Payroll names it: `PT (50%)` is `{ name: 'PT', percent: 50 }`. */
export type PayrollRate = { name: string; percent: number | null }

/** `Pay rate: PT (50%)` → `{ name: 'PT', percent: 50 }`; null where the text names no rate. */
function payrollRate(text: string): PayrollRate | null {
  const rate = tidy(text).replace(/^pay rate:\s*/i, '')
  if (!rate) return null
  const percent = /^(.*?)\s*\((\d+(?:\.\d+)?)\s*%\)$/.exec(rate)
  return percent ? { name: percent[1]!, percent: Number(percent[2]) } : { name: rate, percent: null }
}

/** A lone-cell heading that is the studio's own furniture rather than a teacher's name. */
const NOT_A_TEACHER = /^(pay rate|rate|total|subtotal|grand total|payroll|earnings)\b/i
const RATE_HEADING = /^pay rate:/i

/**
 * Read top to bottom, because the two things that identify a block — the
 * teacher and the pay rate they were on — are headings *outside* the table of
 * classes rather than columns in it. So the reader carries the current teacher
 * down the file and re-reads the column positions at every header row it meets:
 * a teacher paid two ways has two tables under one name, and Mindbody repeats
 * the header at every page break.
 *
 * A heading is a row with exactly one filled cell. It names the teacher unless
 * it is a rate or a total; a `Pay Rate: …` heading is the rate the tables
 * under it were paid on.
 */
export function readPayroll(html: string): PayrollRow[] {
  // Mindbody's own layout names each teacher in a `staffName` span, and each
  // table's rate in a `payscale` span, *between* the tables, where no table row
  // can see them: so the file is cut at every teacher, and each teacher's piece
  // at every rate, and each is read with its teacher and rate already known.
  const STAFF_HEADER = /<div[^>]*class\s*=\s*["']staffHeader["'][^>]*>/i
  const RATE_HEADER = /<div[^>]*class\s*=\s*["']payscaleHeader["'][^>]*>/i
  const span = (piece: string, name: string) => {
    const found = new RegExp(`<span[^>]*class\\s*=\\s*["']${name}["'][^>]*>([\\s\\S]*?)<\\/span>`, 'i').exec(piece)
    return found ? tidy(decodeEntities(found[1]!.replace(/<[^>]*>/g, ' '))) : ''
  }
  if (STAFF_HEADER.test(html)) {
    const out: PayrollRow[] = []
    for (const piece of html.split(STAFF_HEADER).slice(1)) {
      const staff = span(piece, 'staffName')
      if (!staff) continue
      const [before, ...rated] = piece.split(RATE_HEADER)
      out.push(...payrollLines(readHtmlTable(before!), staff, null))
      for (const part of rated) out.push(...payrollLines(readHtmlTable(part), staff, payrollRate(span(part, 'payscale'))))
    }
    return out
  }
  return payrollLines(readHtmlTable(html), null, null)
}

/** The first of these column names a header row has. */
const PAYROLL_DATE = ['date', 'class date', 'appointment date']
const PAYROLL_TIME = ['time', 'class time', 'appt. time']
const PAYROLL_CLASS = ['class', 'class name']

/**
 * The paid lines under one teacher (`staff`), or — where `staff` is null — under
 * whichever lone-cell heading last named one. Column positions are re-read at
 * every header row: a teacher paid two ways has two tables, and the per-class,
 * percentage and appointment tables each lay their columns out differently. A
 * percentage-rate class is a line per client; the lines of one class add up.
 */
function payrollLines(rows: TableRow[], staff: string | null, rated: PayrollRate | null): PayrollRow[] {
  const out: PayrollRow[] = []
  let teacher = staff
  let rate = rated
  let columns: Columns | null = null
  const pick = (names: string[]) => names.find(n => columns && n in columns) ?? names[0]!
  for (const row of rows) {
    const filled = row.cells.filter(c => c !== '')
    if (filled.length === 1 && RATE_HEADING.test(tidy(filled[0]!))) {
      rate = payrollRate(filled[0]!)
      continue
    }
    if (staff === null && filled.length === 1) {
      const text = tidy(filled[0]!)
      if (text && !NOT_A_TEACHER.test(text)) {
        // A new teacher: whatever rate the last one was on is not theirs.
        teacher = text
        rate = null
      }
      continue
    }
    const has = (names: string[]) => row.cells.some(c => names.includes(c.toLowerCase()))
    if (has(PAYROLL_DATE) && has(['earnings'])) {
      const found: Columns = {}
      row.cells.forEach((c, i) => {
        const key = c.toLowerCase()
        if (key && !(key in found)) found[key] = i
      })
      columns = found
      continue
    }
    if (!teacher || !columns) continue
    const rawDate = cell(row, columns, pick(PAYROLL_DATE))
    // Appointment tables write the day out: `Thursday, 2 January 2025`.
    const long = DAY_HEADING.exec(rawDate.trim())
    const month = long ? MONTHS.indexOf(long[2]!.toLowerCase()) + 1 : 0
    const date = long
      ? month > 0
        ? { year: Number(long[3]), month, day: Number(long[1]) }
        : null
      : parseMindbodyDate(rawDate, 'DM')
    const rawTime = cell(row, columns, pick(PAYROLL_TIME))
    const start = parseClock(rawTime)
    const earnings = parseMoney(cell(row, columns, 'Earnings'))
    // A line at no set time (`TBD`) is still money paid: kept, for the mapper to place or report.
    if (!date || (!start && !/^tbd$/i.test(rawTime.trim())) || earnings === null) continue
    const table = 'appointment date' in columns ? 'appointment' : 'client name' in columns ? 'class_per_client' : 'class'
    out.push({
      staff: teacher,
      date,
      start,
      description: tidy(cell(row, columns, pick(PAYROLL_CLASS))),
      earnings,
      table,
      rate,
      basePay: 'base pay' in columns ? parseMoney(cell(row, columns, 'Base Pay')) : null,
    })
  }
  return out
}

/* ── 43 Autopay Detail (Payment Processing): the autopays still to run ────── */

export type AutopayRow = {
  /** When it is next due, as the page prints it. Only listed for a person, so not read as a date. */
  date: string
  /** From the client link, where the page gives one. */
  clientId: string | null
  client: string
  email: string
  location: string
  /** The pricing option or contract the autopay charges for. */
  item: string
  status: string
}

/**
 * One row per autopay run due. Nothing here is imported: each is an autopay
 * someone must stop in Mindbody and re-sign on the platform. A studio with none
 * gets the page's "No autopay transactions found" line, one cell wide.
 */
export function readAutopayDetail(html: string): AutopayRow[] {
  const rows = readHtmlTable(html)
  const { at, columns } = header(rows, 'Autopay Detail', ['Date', 'Client', 'Item', 'Status'])
  return dataRows(rows, at).flatMap(row => {
    const client = tidy(cell(row, columns, 'Client'))
    if (row.cells.length < 2 || !client) return []
    return [{
      date: tidy(cell(row, columns, 'Date')),
      clientId: clientId(row, columns, 'Client'),
      client,
      email: tidy(cell(row, columns, 'Email')),
      location: tidy(cell(row, columns, 'Location')),
      item: tidy(cell(row, columns, 'Item')),
      status: tidy(cell(row, columns, 'Status')),
    }]
  })
}

/* ── 45 Class Waitlists (scraped): who is waiting for a seat, in queue order ── */

export type WaitlistRow = {
  /** The class, as the Staff Schedule the download read it from names it. */
  date: CalendarDate
  start: ClockTime
  description: string
  /** `FIRST LAST`, as the Staff Schedule's section heading writes it. */
  staff: string
  /** Empty where the screen showed none (a guest with no profile): named in the preflight, never imported. */
  clientId: string
  client: string
  /** Place in the class's line, 1 at the head, as the Class Sign In screen numbers it. */
  position: number
  /** How the screen says the seat would be paid (`Paid`, `Unpaid`, a pricing option): for a person, not read. */
  paymentStatus: string
}

const ISO_DAY = /^(\d{4})-(\d{2})-(\d{2})$/
const CLOCK_24 = /^(\d{1,2}):(\d{2})$/

/**
 * No Mindbody report has a class's waitlist: the download reads each future
 * class's Class Sign In screen and writes this workbook itself
 * (`../download/waitlists.ts`), one row per waiting client in queue order, so
 * its dates and times are the plain `YYYY-MM-DD` and `HH:MM` it wrote them in.
 */
export function readWaitlists(rows: TableRow[]): WaitlistRow[] {
  const { at, columns } = header(rows, 'Class Waitlists', ['Class date', 'Start', 'Description', 'Staff', 'Client ID', 'Position'])
  const out: WaitlistRow[] = []
  for (const row of dataRows(rows, at)) {
    const id = clientId(row, columns, 'Client ID')
    const day = ISO_DAY.exec(cell(row, columns, 'Class date'))
    const clock = CLOCK_24.exec(cell(row, columns, 'Start'))
    const position = Number(cell(row, columns, 'Position'))
    if (!day || !clock || !Number.isInteger(position) || position < 1) continue
    out.push({
      date: { year: Number(day[1]), month: Number(day[2]), day: Number(day[3]) },
      start: { hour: Number(clock[1]), minute: Number(clock[2]) },
      description: tidy(cell(row, columns, 'Description')),
      staff: tidy(cell(row, columns, 'Staff')),
      clientId: id ?? '',
      client: tidy(cell(row, columns, 'Client')),
      position,
      paymentStatus: tidy(cell(row, columns, 'Payment status')),
    })
  }
  return out
}
