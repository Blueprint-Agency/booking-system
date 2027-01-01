import type { StudioEmailSlug } from './switches'

/** What the four "something you booked has moved" emails share. `was_when` or `was_where` is empty where it did not move. */
const MOVED = ['client_name', 'title', 'when', 'was_when', 'where', 'was_where'] as const

/**
 * What each email's copy (`./email-copy.ts`) is given by its sender, and all it
 * may read: `email-copy.test.ts` holds the two to each other, because a name
 * that drifted reads as a blank in a member's inbox and nowhere else.
 *
 * The studio's name and its apps' addresses are not here: every email has them
 * (`EmailBrand`), read when it is sent. A link is a variable only where it
 * names something of the reader's own, such as their Receipt or their code.
 *
 * A name ending in `_line` is a whole composed sentence, chosen in code because
 * it varies: a fragment would be wrong for some package kind.
 */
export const TEMPLATE_VARIABLES: Record<StudioEmailSlug, readonly string[]> = {
  // `code`, `reset_url`, `invite_url` and `confirm_url` are credentials, sent as
  // `secretVariables`, so `email_log` keeps them redacted.
  sign_in_code: ['code'],
  password_reset: ['client_name', 'reset_url'],
  client_invite: ['name', 'invitee_email', 'login_url'],
  client_email_changed_notice: ['client_name', 'new_email'],
  staff_two_factor_code: ['name', 'code'],
  staff_password_reset: ['name', 'reset_url'],
  admin_invite: ['name', 'inviter_name', 'invite_url', 'expires_at'],
  instructor_invite: ['name', 'inviter_name', 'invite_url', 'expires_at'],
  staff_email_change_link: ['name', 'confirm_url'],
  // `changed_by` is empty when the person changed it themselves.
  staff_email_changed_notice: ['name', 'new_email', 'changed_by'],

  // NTF-08: the credits used and what remains, or that an Unlimited Plan used none.
  class_booking_confirmed: ['client_name', 'class_name', 'date', 'instructor_name', 'location', 'qr_url', 'code', 'credits_line'],
  // `cancel_by` is the moment the Cancellation Window closes on the class (spec-waitlist.md §11).
  class_waitlist_promoted: ['client_name', 'class_name', 'date', 'location', 'instructor_name', 'cancel_by'],
  class_cancelled_credit_returned: ['client_name', 'class_name', 'date', 'refund_line'],
  // `reason_line` is `policy/evaluate-cancellation.ts:forfeitLine`: a forfeit has
  // several causes, and only some of them are lateness.
  class_cancelled_forfeited: ['client_name', 'class_name', 'date', 'reason_line'],
  admin_cancel_class: ['client_name', 'class_name', 'date', 'refund_line'],
  class_rule_cancelled: ['client_name', 'class_name', 'date', 'package_name', 'refund_line'],
  // `kind` is `class` or `pt`; `title` the class's name, or the instructor's.
  booking_cancelled_by_studio: ['client_name', 'kind', 'title', 'date', 'refund_line'],
  // `cancel_line` is `./send-notices.ts:movedClassCancelLine`, empty where there is nothing true to add.
  // `waiting` is `yes` for a member in the class's waitlist, empty for one booked on it.
  class_changed: [...MOVED, 'cancel_line', 'waiting'],

  // `starts_at` is every time the member proposed, on the two emails about a request.
  pt_request_submitted: ['client_name', 'starts_at'],
  pt_request_expired: ['client_name', 'starts_at', 'refund_line'],
  pt_session_approved: ['client_name', 'instructor_name', 'starts_at', 'location', 'qr_url'],
  // NTF-11: `instructor_name` and `starts_at` are empty for a request cancelled
  // before it was scheduled, `refund_line` when no session came back.
  pt_request_cancelled: ['client_name', 'instructor_name', 'starts_at', 'refund_line'],
  pt_cancelled_session_returned: ['client_name', 'instructor_name', 'starts_at', 'refund_line'],
  pt_cancelled_forfeited: ['client_name', 'instructor_name', 'starts_at', 'reason_line'],
  admin_cancel_pt: ['client_name', 'instructor_name', 'starts_at', 'refund_line'],
  pt_session_changed: MOVED,

  // On every purchase email `amount_paid` is the figure with its currency
  // ("S$120.00"), the zero amount on a free one, and `receipt_url` the member's
  // Receipt, or their account for a grant no Receipt was issued for.
  workshop_purchase_confirmed: ['client_name', 'workshop_name', 'date', 'location', 'booking_url', 'code', 'amount_paid', 'receipt_url'],
  admin_cancel_workshop: ['client_name', 'workshop_name', 'date', 'refund_line'],
  workshop_changed: MOVED,
  package_purchase_confirmed: ['client_name', 'package_name', 'contents_line', 'validity_line', 'amount_paid', 'receipt_url'],
  trial_pass_purchase_confirmed: ['client_name', 'package_name', 'contents_line', 'validity_line', 'amount_paid', 'receipt_url'],
  corporate_purchase_confirmed: ['client_name', 'package_name', 'amount_paid', 'receipt_url'],
  // `item_name` in the Receipt's own phrase; `withReceipt` fills the last two.
  purchase_receipt: ['client_name', 'item_name', 'amount_paid', 'receipt_url', 'receipt_number'],
  // `cancelled_line` names what the Refund cancelled, or says that nothing was.
  // `given` is what a gift taken back was, empty for a package.
  purchase_refunded: ['client_name', 'package_name', 'amount_refunded', 'refund_line', 'cancelled_line', 'given'],
  paynow_payment_rejected: ['client_name', 'item_name', 'amount', 'reason', 'payment_url'],
  paynow_confirmation_undone: ['client_name', 'item_name', 'amount', 'payment_url'],
  // `remaining_line` is `./purchase-email.ts:contentsLine`: a trial pass holds classes, not credits.
  credit_expiry_reminder: ['client_name', 'package_name', 'expires_at', 'remaining_line'],
  complimentary_removed: ['client_name', 'package_name', 'cancelled'],

  // `recipient_name` is the reader: `emailEveryAdmin` fills it per admin.
  checkin_nag: ['recipient_name','instructor_name', 'session_label', 'date', 'pending_count', 'checkin_url'],
  instructor_cancel_class: ['recipient_name', 'class_name', 'date', 'instructor_name', 'reason', 'refunded_count'],
  leave_request_submitted: ['recipient_name', 'instructor_name', 'leave_type', 'dates', 'short_dates', 'days', 'reason', 'cap_warning', 'to_cover'],
  // The applicant's own leave page, by role.
  leave_approved: ['instructor_name', 'leave_type', 'dates', 'days', 'leave_url'],
  leave_rejected: ['instructor_name', 'leave_type', 'dates', 'days', 'reason', 'leave_url'],
  leave_revoked: ['instructor_name', 'leave_type', 'dates', 'days', 'revoked_by', 'revoked_at', 'leave_url'],
}
