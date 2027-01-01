import type { AttendanceTable, RosterBooking } from '../../services/bookings/attendance-table'
import { staffCancellationJson } from '../../services/bookings/cancellation-summary'
import { rosterPackageJson } from '../../services/bookings/roster-member'
import type { StatusOptions } from '../../services/bookings/status'
import { statusChangeJson } from '../../services/bookings/status-history'

/**
 * The attendance table as both portals read it: on the Attendance page
 * (`GET …/check-in`), the class page (`classDetailJson`) and the answer to a
 * change of status. One shape, so one component draws it everywhere. Formatting
 * only: each status, and what it may be changed to, was decided by
 * `services/bookings/status.ts`.
 */
export function attendanceTableJson(t: AttendanceTable) {
  return {
    totals: {
      booked: t.totals.booked,
      attended: t.totals.attended,
      no_show: t.totals.noShow,
      late_cancel: t.totals.lateCancel,
    },
    rows: t.rows.map(rowJson),
    cancelled: t.cancelled.map(rowJson),
  }
}

const rowJson = (b: RosterBooking) => ({
  booking_id: b.bookingId,
  client_id: b.clientId,
  name: b.name,
  visits: b.visits,
  // Absent, not null, for an Instructor.
  ...(b.contact ? { contact: b.contact } : {}),
  code: b.code,
  source: b.bookingSource,
  package: rosterPackageJson(b.package),
  covered_by: b.coveredBy,
  status: b.status,
  ...optionsJson(b.options),
  change: statusChangeJson(b.change),
  attended_at: b.status === 'attended' ? (b.checkedInAt?.toISOString() ?? null) : null,
  // Set on a cancelled booking alone: who cancelled it, when, and where the credit went.
  cancellation: b.cancellation && staffCancellationJson(b.cancellation),
})

const optionsJson = (o: StatusOptions) => ({
  choices: o.choices.map(c => ({
    to: c.to,
    credit: c.credit,
    credits: c.credits,
    frees_place: c.freesPlace,
    package_ended: c.packageEnded,
    confirm: c.confirm,
  })),
  blocked: o.blocked.map(b => ({ to: b.to, reason: b.reason, at: b.at?.toISOString() ?? null })),
})
