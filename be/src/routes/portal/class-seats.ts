import { z } from 'zod'
import {
  serializeMemberPackageForClass,
  serializePaidWith,
  type BookClassResult,
  type MemberPackagesForClass,
} from '../../services/bookings/book'
import type { ClassMemberMatch } from '../../services/bookings/class-members'
import { publicObjectUrl } from '../../lib/r2'
import type { ClassDetail } from '../../services/schedule/detail'
import type { ScheduleEntryRow } from '../../services/schedule/timetable'
import { rosterPackageJson } from '../../services/bookings/roster-member'
import { staffCancelPreviewJson } from '../../services/bookings/staff-cancel-preview'
import { staffCancellationJson } from '../../services/bookings/cancellation-summary'
import { attendanceTableJson } from './attendance-view'

/**
 * The seat shapes the admin and instructor portals share (spec-waitlist.md §2,
 * §10), so the two session pages read one wire format. Formatting only: every
 * number here was counted by `services/bookings/seats`.
 */

/**
 * `POST …/schedule/classes/:id/bookings`. `overbook` is honoured for admins
 * only. `client_package_id` is staff's pick of the member's packages;
 * absent, the Default payer pays. `allow_clash` is staff's "Book anyway" after a
 * `time_clash`: the member holds a booking at an overlapping time.
 */
export const staffBookingSchema = z.object({
  client_id: z.string().uuid(),
  overbook: z.boolean().optional(),
  client_package_id: z.string().uuid().optional(),
  allow_clash: z.boolean().optional(),
})

export function staffBookingJson(res: BookClassResult) {
  return {
    booking_id: res.bookingId,
    seat: res.seat,
    qr_token: res.qrToken,
    code: res.code,
    // The package staff charged, named so they know what was spent.
    paid_with: serializePaidWith(res.paidWith),
  }
}

/** `GET …/schedule/classes/:id/packages?client_id=`: whose packages to read. */
export const staffPackagesQuery = z.object({ client_id: z.string().uuid() })

/** The member's class packages for one class, as the Book sheet's `my_packages` reads them. */
export function staffPackagesJson(res: MemberPackagesForClass) {
  return {
    default_client_package_id: res.defaultPayerId,
    packages: res.packages.map(serializeMemberPackageForClass),
  }
}

/** `GET …/schedule/classes/:id/members?q=`: part of a name, email or phone. */
export const classMembersQuery = z.object({ q: z.string().trim().min(1).max(100) })

/**
 * Add member's search results. A phone is the Admin's alone. An email is nobody's:
 * a member only it found says `matched_by: 'email'`.
 */
export function classMembersJson(res: { members: ClassMemberMatch[]; more: boolean }, opts: { admin: boolean }) {
  return {
    members: res.members.map(m => ({
      id: m.id,
      name: m.name,
      photo_url: publicObjectUrl(m.photoR2Key),
      ...(opts.admin ? { phone: m.phone } : {}),
      matched_by: m.matchedBy,
      on_class: m.onClass,
      // What would pay if nobody picks, and how many could.
      package: m.package && serializeMemberPackageForClass(m.package),
      eligible_packages: m.eligibleCount,
      reason: m.reason,
    })),
    more: res.more,
  }
}

/** A timetable entry's seats. Null on every kind but a class. */
export function seatFields(e: ScheduleEntryRow) {
  return {
    attendance_capacity: e.seats ? e.capacity : null,
    online_used: e.seats?.onlineUsed ?? null,
    buffer_used: e.seats?.bufferUsed ?? null,
    overbook_used: e.seats?.overbookUsed ?? null,
    attending: e.seats?.attending ?? null,
    waiting: e.waiting,
  }
}

/**
 * A class detail's seat counts, its roster (each row tagged with its seat) and
 * its waitlist. How to reach each attendee is the Admin's alone.
 */
export function classSeatsJson(d: ClassDetail, opts: { admin: boolean }) {
  return {
    booked_count: d.bookedCount,
    attendance_capacity: d.attendanceCapacity,
    online_used: d.seats.onlineUsed,
    buffer_used: d.seats.bufferUsed,
    overbook_used: d.seats.overbookUsed,
    attending: d.seats.attending,
    attendance_opens_at: d.attendanceOpensAt.toISOString(),
    attendance: attendanceTableJson(d.attendance),
    // TRANSITIONAL — `attendees` and `cancelled_bookings` are what a portal
    // bundle from before the attendance table draws its roster from. Remove once
    // none is open.
    attendees: d.attendees.map(a => ({
      booking_id: a.bookingId,
      client: a.client,
      ...(opts.admin ? { contact: a.contact } : {}),
      package_kind: a.packageKind,
      package: rosterPackageJson(a.package),
      credits_used: a.creditsUsed,
      check_in_state: a.checkInState,
      code: a.code,
      seat: a.seat,
      // `classpass` on a ClassPass booking, which the roster badges.
      source: a.source,
      promoted_from_waitlist: a.promotedFromWaitlist,
      // Null on a row "Cancel booking" is not offered on.
      cancel_preview: staffCancelPreviewJson(a.cancelPreview),
    })),
    // Apart from the roster, never checked in.
    cancelled_bookings: d.cancelledBookings.map(b => ({
      booking_id: b.bookingId,
      client: b.client,
      credits_used: b.creditsUsed,
      // Set when the class was cancelled with them checked in.
      checked_in_at: b.checkedInAt?.toISOString() ?? null,
      ...staffCancellationJson(b.cancellation),
    })),
    waiting: d.waitlist.length,
    waitlist_enabled: d.waitlistEnabled,
    waitlist: d.waitlist.map(w => ({
      entry_id: w.entryId,
      position: w.position,
      client: w.client,
      joined_at: w.joinedAt.toISOString(),
      // `classpass` on a ClassPass waiting entry, which the panel badges.
      source: w.source,
      payment_status:
        w.paymentStatus.status === 'pending'
          ? { status: 'pending', package_name: w.paymentStatus.packageName }
          : w.paymentStatus.status === 'classpass'
            ? { status: 'classpass' }
            : { status: 'cannot_pay', reason: w.paymentStatus.reason },
      // What Add to class would spend; null when no package can pay.
      credits_to_spend: w.creditsToSpend,
      // Add to class refuses them `client_blocked`.
      blocked: w.blocked,
    })),
  }
}
