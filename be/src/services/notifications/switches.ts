/**
 * Every email the platform sends on a studio's behalf, and whether it goes out
 * at a studio that has not switched it either way. Every one can be switched.
 *
 * `name` is what the emails API lists it as. `audience` is who receives it: a
 * member, or the studio's staff. `onByDefault` is off for what the reader can
 * already see in the app, a Receipt included: Resend Free sends 100 emails a
 * day for every studio together, and past that sign-in codes stop too.
 *
 * The send path accepts only these slugs (`services/notifications/send.ts`),
 * so a sender cannot pass an email nobody has classified.
 */
export type EmailAudience = 'member' | 'staff'

export const STUDIO_EMAILS = {
  class_booking_confirmed: { name: 'Class booking confirmed', audience: 'member', onByDefault: false },
  class_cancelled_credit_returned: { name: 'Member cancelled a class, credit returned', audience: 'member', onByDefault: false },
  class_cancelled_forfeited: { name: 'Member cancelled a class, credit kept', audience: 'member', onByDefault: false },
  pt_cancelled_session_returned: { name: 'Member cancelled a private session, session returned', audience: 'member', onByDefault: false },
  pt_cancelled_forfeited: { name: 'Member cancelled a private session, session kept', audience: 'member', onByDefault: false },
  pt_request_submitted: { name: 'Private session request received', audience: 'member', onByDefault: false },
  credit_expiry_reminder: { name: 'Package about to expire', audience: 'member', onByDefault: false },
  sign_in_code: { name: 'Sign-in code', audience: 'member', onByDefault: true },
  password_reset: { name: 'Password reset', audience: 'member', onByDefault: true },
  client_invite: { name: 'Member invitation', audience: 'member', onByDefault: true },
  package_purchase_confirmed: { name: 'Package purchase confirmed', audience: 'member', onByDefault: false },
  trial_pass_purchase_confirmed: { name: 'Trial pass purchase confirmed', audience: 'member', onByDefault: false },
  corporate_purchase_confirmed: { name: 'Corporate package purchase confirmed', audience: 'member', onByDefault: false },
  purchase_receipt: { name: 'Receipt', audience: 'member', onByDefault: false },
  workshop_purchase_confirmed: { name: 'Workshop purchase confirmed', audience: 'member', onByDefault: false },
  purchase_refunded: { name: 'Purchase refunded', audience: 'member', onByDefault: true },
  admin_cancel_class: { name: 'Studio cancelled a class', audience: 'member', onByDefault: true },
  admin_cancel_pt: { name: 'Studio cancelled a private session', audience: 'member', onByDefault: true },
  admin_cancel_workshop: { name: 'Studio cancelled a workshop', audience: 'member', onByDefault: true },
  class_rule_cancelled: { name: "Booking cancelled by a change to a class's accepted packages", audience: 'member', onByDefault: true },
  // One slug for a member's cancel and a staff cancel.
  pt_request_cancelled: { name: 'Private session request cancelled', audience: 'member', onByDefault: true },
  pt_session_approved: { name: 'Private session request confirmed', audience: 'member', onByDefault: true },
  pt_request_expired: { name: 'Private session request expired', audience: 'member', onByDefault: true },
  class_waitlist_promoted: { name: 'Booked off the waitlist', audience: 'member', onByDefault: true },
  booking_cancelled_by_studio: { name: 'Studio cancelled one booking', audience: 'member', onByDefault: true },
  class_changed: { name: 'Booked class moved to a new time or place', audience: 'member', onByDefault: true },
  pt_session_changed: { name: 'Private session moved to a new time or place', audience: 'member', onByDefault: true },
  workshop_changed: { name: 'Workshop moved to a new time or place', audience: 'member', onByDefault: true },
  complimentary_removed: { name: 'Bookings cancelled with a complimentary package', audience: 'member', onByDefault: true },
  paynow_payment_rejected: { name: 'PayNow payment not found', audience: 'member', onByDefault: true },
  paynow_confirmation_undone: { name: 'PayNow confirmation undone', audience: 'member', onByDefault: true },
  client_email_changed_notice: { name: 'Account email changed notice', audience: 'member', onByDefault: true },
  // To the instructor; to every admin only when the instructor is archived.
  checkin_nag: { name: 'Attendance reminder to the instructor', audience: 'staff', onByDefault: false },
  // Nothing in the portal's bell says this, so the email is how admins hear.
  instructor_cancel_class: { name: 'Instructor cancelled a class, to admins', audience: 'staff', onByDefault: true },
  leave_request_submitted: { name: 'Leave requested, to admins', audience: 'staff', onByDefault: false },
  leave_approved: { name: 'Leave approved, to the staff member', audience: 'staff', onByDefault: false },
  leave_rejected: { name: 'Leave rejected, to the staff member', audience: 'staff', onByDefault: false },
  leave_revoked: { name: 'Approved leave revoked, to the staff member', audience: 'staff', onByDefault: false },
  staff_two_factor_code: { name: 'Portal verification code', audience: 'staff', onByDefault: true },
  staff_password_reset: { name: 'Portal password reset', audience: 'staff', onByDefault: true },
  admin_invite: { name: 'Admin invitation', audience: 'staff', onByDefault: true },
  instructor_invite: { name: 'Instructor invitation', audience: 'staff', onByDefault: true },
  staff_email_change_link: { name: 'Confirm a new sign-in email', audience: 'staff', onByDefault: true },
  staff_email_changed_notice: { name: 'Sign-in email changed notice', audience: 'staff', onByDefault: true },
} as const satisfies Record<string, { name: string; audience: EmailAudience; onByDefault: boolean }>

export type StudioEmailSlug = keyof typeof STUDIO_EMAILS

export function isStudioEmailSlug(slug: string): slug is StudioEmailSlug {
  return Object.hasOwn(STUDIO_EMAILS, slug)
}
