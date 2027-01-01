/**
 * The wording the Attention copy shares. Dates are written in the studio's own
 * zone and look like "Tue 28 Oct, 7:00 pm".
 *
 * Only the parts of an `Intl` format are read, never its string, and the locale
 * is `en-US` because `en-GB` abbreviates September to "Sept".
 */

import { daysBetween, localDate, zoneFormat } from '../../lib/studio-time'

const zoned = (at: Date, timezone: string, opts: Intl.DateTimeFormatOptions) =>
  Object.fromEntries(zoneFormat(timezone, 'en-US', opts).formatToParts(at).map(p => [p.type, p.value]))

/** "Tue 28 Oct, 7:00 pm", in `timezone`. */
export function formatWhen(at: Date, timezone: string): string {
  const parts = zoned(at, timezone, {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  })
  return `${parts.weekday} ${parts.day} ${parts.month}, ${parts.hour}:${parts.minute} ${String(parts.dayPeriod).toLowerCase()}`
}

/** "Tue 28 Oct", in `timezone`. */
export function formatDay(at: Date, timezone: string): string {
  const p = zoned(at, timezone, { weekday: 'short', day: 'numeric', month: 'short' })
  return `${p.weekday} ${p.day} ${p.month}`
}

/** "28 Oct 2026", in `timezone`. */
export function formatDate(at: Date, timezone: string): string {
  const p = zoned(at, timezone, { day: 'numeric', month: 'short', year: 'numeric' })
  return `${p.day} ${p.month} ${p.year}`
}

/** "Tue 28 Oct", and "Tue 28 Oct 2025" in any year but the one `now` is in, in `timezone`. */
export function formatDayNamingYear(at: Date, timezone: string, now: Date): string {
  const year = localDate(timezone, at).slice(0, 4)
  return year === localDate(timezone, now).slice(0, 4) ? formatDay(at, timezone) : `${formatDay(at, timezone)} ${year}`
}

/** "7:00 pm", in `timezone`. */
export function formatClock(at: Date, timezone: string): string {
  const p = zoned(at, timezone, { hour: 'numeric', minute: '2-digit', hour12: true })
  return `${p.hour}:${p.minute} ${String(p.dayPeriod).toLowerCase()}`
}

/** "today 7:00 pm" or "tomorrow 7:00 pm" on the studio's calendar; null for any other day. */
function nearDay(at: Date, timezone: string, now: Date): string | null {
  const away = daysBetween(localDate(timezone, now), localDate(timezone, at))
  return away === 0 || away === 1 ? `${away === 0 ? 'today' : 'tomorrow'} ${formatClock(at, timezone)}` : null
}

/** "today 7:00 pm", "tomorrow 7:00 pm", else "Tue 28 Oct, 7:00 pm": when something starts. */
export const formatStart = (at: Date, timezone: string, now: Date): string =>
  nearDay(at, timezone, now) ?? formatWhen(at, timezone)

/** As `formatStart`, but only the day when it is further off: a deadline whose hour doesn't matter yet. */
export const formatDue = (at: Date, timezone: string, now: Date): string =>
  nearDay(at, timezone, now) ?? formatDay(at, timezone)

/** "Tuesday", in `timezone`. */
export function formatWeekday(at: Date, timezone: string): string {
  return String(zoned(at, timezone, { weekday: 'long' }).weekday)
}

/** "Tue 28 Oct" from a plain `YYYY-MM-DD` date, which has no zone to convert. */
export function formatPlainDay(date: string): string {
  return formatDay(new Date(`${date}T12:00:00Z`), 'UTC')
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/**
 * Plain `YYYY-MM-DD` dates as one short range: "18 Aug", "18–20 Aug",
 * "30 Aug – 2 Sep". A year is written only where it is not `thisYear`.
 */
export function formatDateRange(start: string, end: string, thisYear: string): string {
  const part = (date: string) => ({
    day: Number(date.slice(8, 10)),
    month: MONTHS[Number(date.slice(5, 7)) - 1],
    year: date.slice(0, 4),
  })
  const [a, b] = [part(start), part(end)]
  const year = (y: string) => (y === thisYear ? '' : ` ${y}`)
  if (start === end) return `${a.day} ${a.month}${year(a.year)}`
  if (a.year === b.year && a.month === b.month) return `${a.day}–${b.day} ${b.month}${year(b.year)}`
  return `${a.day} ${a.month}${a.year === b.year ? '' : year(a.year)} – ${b.day} ${b.month}${year(b.year)}`
}

/** "S$120", "S$49.50": a `numeric(10,2)` amount without cents that say nothing. */
export const formatMoney = (sgd: string | number): string => `S$${Number(sgd).toFixed(2).replace(/\.00$/, '')}`

/** The parts of a detail line that have something to say, on one line. */
export const joinParts = (...parts: Array<string | null | undefined | false>): string => parts.filter(Boolean).join(' · ')

/** A portal path with `location={id}` on its query, so the shell opens it on that location. */
export function withLocation(path: string, locationId: string): string {
  return `${path}${path.includes('?') ? '&' : '?'}location=${locationId}`
}
