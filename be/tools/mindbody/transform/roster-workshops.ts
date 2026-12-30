import type { MindbodyReports } from './mapper'
import type { RosterRow, ScheduledClassRow } from './readers'
import { dayNumber, isoClock, isoDay, normaliseClassName, type CalendarDate } from './values'

/**
 * Past workshops and retreats the Staff Schedule does not list. Mindbody drops
 * one the studio has since taken down, but Schedule at a Glance keeps who was
 * on it. A workshop's config entry names the class it ran as there
 * (`classNames`), and its rows are then read as if both reports had them, so
 * the rest of the transform treats it as any other past workshop.
 */

const key = (r: { date: CalendarDate; start: { hour: number; minute: number }; description: string }) =>
  `${isoDay(r.date)} ${isoClock(r.start)} ${normaliseClassName(r.description)}`

/** The reports, with the past roster rows of every workshop's `classNames` added to the timetable and the visits. */
export function withRosterWorkshops<R extends Pick<MindbodyReports, 'schedule' | 'attendance' | 'roster'>>(
  reports: R,
  workshops: { category: string; classNames?: string[]; migrate?: boolean | null }[],
  today: CalendarDate,
): R {
  const categoryOf = new Map(
    workshops.filter(w => w.migrate !== false).flatMap(w => (w.classNames ?? []).map(n => [normaliseClassName(n), w.category] as const)),
  )
  if (categoryOf.size === 0) return reports
  const onSchedule = new Set(reports.schedule.map(key))
  const visited = new Set(reports.attendance.map(a => `${key(a)} ${a.clientId}`))
  const days = new Map<string, ScheduledClassRow>()
  const visits: MindbodyReports['attendance'] = []
  for (const r of reports.roster) {
    const category = categoryOf.get(normaliseClassName(r.description))
    if (!category || dayNumber(r.date) >= dayNumber(today)) continue
    const at = key(r)
    if (!onSchedule.has(at)) {
      days.set(`${at} ${r.staff}`, {
        staff: r.staff,
        date: r.date,
        start: r.start,
        // A retreat kept as a midnight-to-midnight placeholder has no end of its own: an hour, as a past class with none.
        end:
          r.end && isoClock(r.end) > isoClock(r.start)
            ? r.end
            : { hour: Math.min(r.start.hour + 1, 23), minute: r.start.hour === 23 ? 59 : r.start.minute },
        description: r.description,
        substitute: false,
        location: r.location,
        serviceCategory: category,
        room: r.room,
      })
    }
    if (!visited.has(`${at} ${r.clientId}`)) {
      visits.push({ ...r, option: '', saleLocation: '' })
    }
  }
  return { ...reports, schedule: [...reports.schedule, ...days.values()], attendance: [...reports.attendance, ...visits] }
}

/**
 * Which class on the roster a service category's workshop ran as, by category:
 * only where it can be nothing else. The class is past and on neither the Staff
 * Schedule nor the attendance report, the category is on no timetable, and the
 * members on the class are exactly those who hold a place under the category.
 * Never a PT appointment (`pt`), which has members and options of its own too.
 */
export function rosterWorkshopNames(
  r: Pick<MindbodyReports, 'schedule' | 'attendance' | 'roster' | 'holdings'>,
  today: CalendarDate,
  pt: RegExp,
): Map<string, string[]> {
  const known = new Set([...r.schedule, ...r.attendance].map(x => normaliseClassName(x.description)))
  const onIt = new Map<string, { name: string; members: Set<string> }>()
  const past = (x: RosterRow) => dayNumber(x.date) < dayNumber(today) && !/cancel/i.test(x.status)
  for (const x of r.roster.filter(past)) {
    const name = normaliseClassName(x.description)
    if (known.has(name) || pt.test(x.description)) continue
    const had = onIt.get(name) ?? { name: x.description.trim(), members: new Set<string>() }
    had.members.add(x.clientId)
    onIt.set(name, had)
  }
  const fold = (s: string) => s.replace(/\s+/g, ' ').trim().toLowerCase()
  const timetabled = new Set(r.schedule.map(s => fold(s.serviceCategory)))
  const holders = new Map<string, { category: string; held: Set<string> }>()
  for (const h of r.holdings) {
    const k = fold(h.serviceCategory)
    if (!k || timetabled.has(k)) continue
    const had = holders.get(k) ?? { category: h.serviceCategory.trim(), held: new Set<string>() }
    had.held.add(h.clientId)
    holders.set(k, had)
  }
  const found = new Map<string, string[]>()
  for (const { category, held } of holders.values()) {
    // One member proves nothing: anybody's lone class would match.
    if (held.size < 2) continue
    const names = [...onIt.values()].filter(c => c.members.size === held.size && [...held].every(m => c.members.has(m))).map(c => c.name)
    if (names.length > 0) found.set(category, names.sort())
  }
  return found
}
