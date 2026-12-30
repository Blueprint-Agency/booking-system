/**
 * The small value formats every Mindbody report shares, read one way.
 */

/** A wall-clock date and time with no zone: what a Mindbody report prints. */
export type LocalDateTime = {
  year: number
  month: number
  day: number
  hour: number
  minute: number
  second: number
}

/**
 * Which way round a column writes its dates.
 *
 * Not guessed from the value. Mindbody mixes both orders across reports and even
 * within one row (Retention Management's "Member Since" is D/M, its "Membership
 * Expiration" M/D), and a guess is right for every date whose day is 12 or less
 * and silently wrong for the others. Each reader states the order per column.
 */
type DateOrder = 'DM' | 'MD'

const DATE = /^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([ap]m)?)?$/i

/** `24/4/2023 8:38:19 pm`, `29/5/2023`, `11/26/2026 3:04:00 PM` — or null for `-`, blank or nonsense. */
export function parseMindbodyDate(raw: string, order: DateOrder): LocalDateTime | null {
  const m = DATE.exec(raw.trim())
  if (!m) return null
  const [first, second] = [Number(m[1]), Number(m[2])]
  const day = order === 'DM' ? first : second
  const month = order === 'DM' ? second : first
  const year = Number(m[3])
  let hour = m[4] ? Number(m[4]) : 0
  const meridiem = m[7]?.toLowerCase()
  if (meridiem === 'am' && hour === 12) hour = 0
  if (meridiem === 'pm' && hour < 12) hour += 12

  // Round-tripped through a Date so 31/2 is refused instead of becoming 2/3.
  const probe = new Date(Date.UTC(year, month - 1, day))
  if (probe.getUTCFullYear() !== year || probe.getUTCMonth() !== month - 1 || probe.getUTCDate() !== day) {
    return null
  }
  return { year, month, day, hour, minute: m[5] ? Number(m[5]) : 0, second: m[6] ? Number(m[6]) : 0 }
}

/**
 * A studio-local wall-clock time as an instant, in the studio's timezone.
 *
 * Every Mindbody date is studio-local. The offset is read for that moment, not
 * once, so a zone with daylight saving is right on both sides of the change.
 */
export function zonedToInstant(local: LocalDateTime, timeZone: string): Date {
  const asUtc = Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute, local.second)
  // Two passes: the first offset is read at the naive instant, which is off by
  // the offset itself; reading again at the corrected instant settles it.
  let instant = asUtc - offsetMs(new Date(asUtc), timeZone)
  instant = asUtc - offsetMs(new Date(instant), timeZone)
  return new Date(instant)
}

/** A time of day on the studio's clock. */
export type ClockTime = { hour: number; minute: number }

/**
 * A workbook's date cell: a count of days since 30 December 1899, as Excel
 * keeps it. A real workbook date has no D/M or M/D to get wrong.
 */
export function excelDate(raw: string): CalendarDate | null {
  const serial = Number(raw)
  if (!raw.trim() || !Number.isFinite(serial) || serial < 1) return null
  const d = new Date(Date.UTC(1899, 11, 30) + Math.floor(serial) * 86_400_000)
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() }
}

/** A workbook's time cell: the fraction of a day gone, so 0.375 is 9:00. Rounded to the minute. */
export function excelTime(raw: string): ClockTime | null {
  const fraction = Number(raw)
  if (!raw.trim() || !Number.isFinite(fraction) || fraction < 0) return null
  const minutes = Math.round((fraction % 1) * 1440) % 1440
  return { hour: Math.floor(minutes / 60), minute: minutes % 60 }
}

/** Seconds are written only where nobody chose the time: a visit rung in at the front desk. */
const CLOCK = /^(\d{1,2}):(\d{2})(?::\d{2})?\s*([ap]m)$/i

/** `11:15 am`, `1:45 PM`. */
export function parseClock(raw: string): ClockTime | null {
  const m = CLOCK.exec(raw.trim())
  if (!m) return null
  let hour = Number(m[1]) % 12
  if (m[3]!.toLowerCase() === 'pm') hour += 12
  return { hour, minute: Number(m[2]) }
}

/**
 * One key for a class's name, however a report writes it: padded, in two cases,
 * and — on the staff schedule — with `***` after it where a substitute taught.
 * NFKC folds the "fancy" bold letters some names are typed in back to plain ones.
 */
export function normaliseClassName(raw: string): string {
  return raw.normalize('NFKC').replace(/\*+\s*$/, '').replace(/\s+/g, ' ').trim().toLowerCase()
}

/** A day on the studio's calendar. Every `LocalDateTime` is one. */
export type CalendarDate = { year: number; month: number; day: number }

/** A calendar day as a count of days, for comparing two and measuring between them. */
export function dayNumber(d: CalendarDate): number {
  return Date.UTC(d.year, d.month - 1, d.day) / 86_400_000
}

/** A calendar day as `YYYY-MM-DD`: how a `date` column is written, and how days sort. */
export function isoDay(d: CalendarDate): string {
  return `${d.year}-${String(d.month).padStart(2, '0')}-${String(d.day).padStart(2, '0')}`
}

/** A time of day as `HH:MM`: how a `time` column is written, and how times sort. */
export function isoClock(t: ClockTime): string {
  return `${String(t.hour).padStart(2, '0')}:${String(t.minute).padStart(2, '0')}`
}

/** ISO weekday of a calendar day: Monday 1 … Sunday 7. */
export function isoWeekday(d: CalendarDate): 1 | 2 | 3 | 4 | 5 | 6 | 7 {
  const js = new Date(Date.UTC(d.year, d.month - 1, d.day)).getUTCDay()
  return (js === 0 ? 7 : js) as 1 | 2 | 3 | 4 | 5 | 6 | 7
}

/**
 * A package row's kind and trial flag from a catalogue entry's kind. `trial` is
 * the config's word for a pricing option sold as a first taste; it is stored as
 * a Credit Bundle with the trial box ticked (be/CONTEXT.md § Trial).
 */
export function storedKind(
  kind: 'credit_bundle' | 'unlimited' | 'trial' | 'pt',
): { kind: 'credit_bundle' | 'unlimited' | 'pt'; is_trial: boolean } {
  return { kind: kind === 'trial' ? 'credit_bundle' : kind, is_trial: kind === 'trial' }
}

/** An amount as a `numeric(…, 2)` column holds it. */
export function money(n: number): string {
  return n.toFixed(2)
}

/** The day an ISO timestamp names in the offset it was written with: its first ten characters. */
export function dateOfIso(iso: string): CalendarDate {
  const [year, month, day] = iso.slice(0, 10).split('-').map(Number)
  return { year: year!, month: month!, day: day! }
}

/** The day it is at the studio at some instant. */
export function localDateOf(at: Date, timeZone: string): CalendarDate {
  const wall = new Date(at.getTime() + offsetMs(at, timeZone))
  return { year: wall.getUTCFullYear(), month: wall.getUTCMonth() + 1, day: wall.getUTCDate() }
}

/**
 * One formatter per timezone, kept.
 *
 * Building an `Intl.DateTimeFormat` is expensive — tens of microseconds — and
 * every date this transform reads is converted through one, twice. A studio
 * importing its whole history converts hundreds of thousands of them, and a
 * fresh formatter each time is most of the run.
 */
const FORMATTERS = new Map<string, Intl.DateTimeFormat>()

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let formatter = FORMATTERS.get(timeZone)
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    })
    FORMATTERS.set(timeZone, formatter)
  }
  return formatter
}

function offsetMs(at: Date, timeZone: string): number {
  const parts = formatterFor(timeZone).formatToParts(at)
  const get = (type: string) => Number(parts.find(p => p.type === type)?.value)
  const wall = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'))
  return wall - Math.floor(at.getTime() / 1000) * 1000
}

/** Mindbody's "no phone entered": `1` and ten zeros. */
const PLACEHOLDER_PHONE = '10000000000'

/**
 * A phone as the platform keeps it: E.164 (`+6591234567`), which is what the
 * member sign-up's phone field writes — or empty.
 *
 * Punctuation goes because some records carry a US input mask over a local
 * number — `(912) 345-6789` — which is formatting, not data. The studio's own
 * country is Singapore's numbering here only in the one shape that can mean
 * nothing else: eight bare digits get `+65`, and `65` plus eight digits gets its
 * `+`. Another country's number written with its code keeps it (`+`, or `00`);
 * one written the national way with a leading `0` names no country, so it is
 * kept as typed rather than guessed at. Fewer than eight digits is not a phone.
 */
export function cleanPhone(raw: string): string {
  const trimmed = raw.trim()
  const digits = trimmed.replace(/[^\d]/g, '')
  if (!digits || digits === PLACEHOLDER_PHONE || digits.length < 8) return ''
  if (trimmed.startsWith('+')) return digits.length <= 15 ? `+${digits}` : ''
  if (digits.startsWith('00')) return digits.length - 2 >= 8 && digits.length - 2 <= 15 ? `+${digits.slice(2)}` : ''
  if (digits.length === 8) return `+65${digits}`
  if (digits.length === 10 && digits.startsWith('65')) return `+${digits}`
  if (digits.startsWith('0')) return digits
  return digits.length <= 15 ? `+${digits}` : ''
}

/**
 * Calling code, and the lengths a national number (trunk prefix dropped) can
 * have, by ISO country code — as Mindbody's Mailing List writes a member's
 * Country. Where the lengths are not listed, any length from 6 to 12 is taken.
 * Grown as studios need it: a country missing here is a number listed in the
 * preflight, never one guessed at.
 *
 * `mobile` is what a mobile there looks like after the code. It is stricter than
 * the lengths, and is asked only of a number whose member's Country does not
 * explain it (`elsewhere`).
 */
const CALLING: Record<string, { code: string; lengths?: number[]; mobile: RegExp }> = {
  SG: { code: '65', lengths: [8], mobile: /^[89]\d{7}$/ },
  MY: { code: '60', lengths: [9, 10], mobile: /^1(1\d{8}|[02-9]\d{7})$/ },
  ID: { code: '62', lengths: [9, 10, 11, 12], mobile: /^8\d{8,11}$/ },
  TH: { code: '66', lengths: [8, 9], mobile: /^[689]\d{8}$/ },
  PH: { code: '63', lengths: [10], mobile: /^9\d{9}$/ },
  VN: { code: '84', lengths: [9, 10], mobile: /^[35789]\d{8}$/ },
  HK: { code: '852', lengths: [8], mobile: /^[4-9]\d{7}$/ },
  MO: { code: '853', lengths: [8], mobile: /^6\d{7}$/ },
  TW: { code: '886', lengths: [8, 9], mobile: /^9\d{8}$/ },
  CN: { code: '86', lengths: [11], mobile: /^1[3-9]\d{9}$/ },
  JP: { code: '81', lengths: [9, 10], mobile: /^[789]0\d{8}$/ },
  KR: { code: '82', lengths: [9, 10], mobile: /^10\d{8}$/ },
  IN: { code: '91', lengths: [10], mobile: /^[6-9]\d{9}$/ },
  AU: { code: '61', lengths: [9], mobile: /^4\d{8}$/ },
  NZ: { code: '64', lengths: [8, 9, 10], mobile: /^2\d{7,9}$/ },
  // North America numbers its mobiles like its land lines.
  US: { code: '1', lengths: [10], mobile: /^[2-9]\d{2}[2-9]\d{6}$/ },
  CA: { code: '1', lengths: [10], mobile: /^[2-9]\d{2}[2-9]\d{6}$/ },
  GB: { code: '44', lengths: [10], mobile: /^7\d{9}$/ },
  IE: { code: '353', lengths: [9], mobile: /^8\d{8}$/ },
  FR: { code: '33', lengths: [9], mobile: /^[67]\d{8}$/ },
  DE: { code: '49', mobile: /^1[567]\d{8,9}$/ },
  NL: { code: '31', lengths: [9], mobile: /^6\d{8}$/ },
  CH: { code: '41', lengths: [9], mobile: /^7\d{8}$/ },
  IT: { code: '39', mobile: /^3\d{8,9}$/ },
  ES: { code: '34', lengths: [9], mobile: /^[67]\d{8}$/ },
  AE: { code: '971', lengths: [8, 9], mobile: /^5\d{8}$/ },
}

/** Every Singapore number: a mobile (8, 9), a land line (6) or a call over the internet (3). */
const SINGAPORE = /^[3689]\d{7}$/
/** A Chinese mobile as dialled inside China: eleven digits, which read as a North American number with its code. */
const CHINESE_MOBILE = /^1[3-9]\d{9}$/

/**
 * A number the member's Country does not explain, read as the one other country
 * it can only belong to, or null. Two readings are certain enough:
 *
 *  - The studio's own country (`home`), where that is Singapore: a number with
 *    Singapore's shape, with or without its 65. Mindbody leaves a profile nobody
 *    set a Country on at its own default, so its Country is the weaker evidence.
 *  - A country's code written without its `+`, and a mobile of that country
 *    after it. No calling code starts another, so at most one can fit.
 */
function elsewhere(digits: string, home: string | undefined): { country: string; phone: string } | null {
  if (home === 'SG') {
    const national = digits.length === 10 && digits.startsWith('65') ? digits.slice(2) : digits
    if (SINGAPORE.test(national)) return { country: 'SG', phone: `+65${national}` }
  }
  if (CHINESE_MOBILE.test(digits)) return null
  const found = Object.entries(CALLING).find(([, c]) => digits.startsWith(c.code) && c.mobile.test(digits.slice(c.code.length)))
  return found ? { country: found[0], phone: `+${digits}` } : null
}

/**
 * A member's phone as the platform keeps it (E.164, as sign-up writes it),
 * formatted with the country the member lives in. `ok: false` is a number that
 * cannot be formatted — for the preflight, never imported half-right. Mindbody's
 * dummy (`1` and ten zeros) is no phone at all, which is fine.
 *
 * A number written with `+` or `00` names its own country. Otherwise the
 * country's code is put in front, after dropping the trunk `0` a national
 * number is dialled with — unless the number already starts with that code
 * and is too long to be a national number without it.
 *
 * With `home`, the studio's own country, a number that Country cannot explain is
 * read as another country's where it can be nothing else (`elsewhere`), and
 * `country` names it, so the preflight can list every one that was changed.
 * One exception to the Country going first: `65` and a Singapore mobile on a US
 * or Canadian profile is Singapore's, though 658 and 659 could be area codes.
 * And eleven digits there that are a Chinese mobile too are neither's.
 */
export function formatPhone(raw: string, country: string, home?: string): { phone: string; ok: boolean; country?: string } {
  const trimmed = raw.trim()
  const digits = trimmed.replace(/[^\d]/g, '')
  if (!digits || digits === PLACEHOLDER_PHONE) return { phone: '', ok: true }
  const international = trimmed.startsWith('+') ? digits : digits.startsWith('00') ? digits.slice(2) : null
  if (international !== null) {
    return international.length >= 8 && international.length <= 15 ? { phone: `+${international}`, ok: true } : { phone: '', ok: false }
  }
  const lives = country.trim().toUpperCase()
  const other = (): { phone: string; ok: boolean; country?: string } => {
    const found = home === undefined ? null : elsewhere(digits, home)
    return found ? { phone: found.phone, ok: true, country: found.country } : { phone: '', ok: false }
  }
  if (home === 'SG' && CALLING[lives]?.code === '1' && (/^65[89]\d{7}$/.test(digits) || CHINESE_MOBILE.test(digits))) return other()
  const calling = CALLING[lives]
  if (!calling) return other()
  const fits = (n: number) => (calling.lengths ? calling.lengths.includes(n) : n >= 6 && n <= 12)
  const national =
    digits.startsWith(calling.code) && !fits(digits.length) && fits(digits.length - calling.code.length)
      ? digits.slice(calling.code.length)
      : digits.replace(/^0/, '')
  if (!fits(national.length) || (lives === 'SG' && !SINGAPORE.test(national))) return other()
  return { phone: `+${calling.code}${national}`, ok: true }
}

/** Shallow on purpose, like the platform's own check: a bounce is the authority on deliverability. */
export const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

/** Trimmed and lower-cased, or null for `-`, blank, or anything that is not an address. */
export function cleanEmail(raw: string): string | null {
  const email = raw.trim().toLowerCase()
  return EMAIL.test(email) ? email : null
}

/** `$1,439.20`, `-850.00`, `3600` — dollars as a number, or null for blank or nonsense. */
export function parseMoney(raw: string): number | null {
  const text = raw.replace(/[$,\s]/g, '')
  if (!/^-?\d+(\.\d+)?$/.test(text)) return null
  return Number(text)
}

/**
 * Mindbody has no "unlimited": it writes 9,999, 99,999 or 999,999 sessions —
 * doubled where two holdings are combined — and counts down from there. Nobody
 * holds nine thousand real sessions, so anything from there up is the sentinel.
 */
const UNLIMITED_FROM = 9_000

export type SessionCount = { unlimited: true } | { unlimited: false; count: number }

/** A session count, with Mindbody's sentinel read as what it means. Null for blank or nonsense. */
export function parseSessions(raw: string): SessionCount | null {
  const n = parseMoney(raw)
  if (n === null || !Number.isInteger(n)) return null
  return n >= UNLIMITED_FROM ? { unlimited: true } : { unlimited: false, count: n }
}

/**
 * One key for a pricing option's name, however a report writes it: the same
 * option turns up in two cases, with doubled spaces, and once behind a stray
 * control character.
 */
export function normaliseOptionName(raw: string): string {
  return raw.replace(/[\u0000-\u001f]/g, '').replace(/\s+/g, ' ').trim().toLowerCase()
}

/** One key for a Mindbody payment method label, as the config's `paymentMethods` table is looked up by. */
export function paymentMethodKey(label: string): string {
  return label.replace(/\s+/g, ' ').trim().toLowerCase()
}

/**
 * One key for a staff member's name, however a report writes it.
 *
 * Staff have no id in any report, so name is the join. The payroll and schedule
 * reports write `Last, First`, the phone book `First Last`, some upper-case, most
 * with stray spaces. The key is the name's words, case-folded and sorted — so
 * word order stops mattering, which is the whole of the difference between those
 * forms.
 */
export function normaliseStaffName(raw: string): string {
  return raw
    .toLowerCase()
    .split(/[\s,]+/)
    .filter(Boolean)
    .sort()
    .join(' ')
}

/** Collapse runs of spaces and trim. */
export function tidy(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim()
}
