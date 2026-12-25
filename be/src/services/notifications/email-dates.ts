/**
 * The one way an email writes a date and a time: as the member app shows them
 * (`fe-client/src/lib/studio-time.ts`: `formatDayAndTime`, `formatExpiryDate`),
 * on the studio's own clock. The two apps share no code, so the locale and the
 * layout are repeated here and `email-dates.test.ts` holds them to the examples
 * the member app documents.
 */
import { zoneFormat } from '../../lib/studio-time'

const LOCALE = 'en-SG'

/** "Thu, 12 Jun, 4:00 pm": when a class, a session or a deadline is. */
export const emailWhen = (timezone: string): Intl.DateTimeFormat =>
  zoneFormat(timezone, LOCALE, {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  })

/** "Tue, 24 Nov 2026": a day that can be months out, such as an expiry, so it names the year. */
export const emailDay = (timezone: string): Intl.DateTimeFormat =>
  zoneFormat(timezone, LOCALE, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' })
