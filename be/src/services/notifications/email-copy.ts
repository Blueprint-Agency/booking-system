/**
 * The words of every email a studio sends, read at send time.
 *
 * One entry per email in `STUDIO_EMAILS` (`./switches.ts`), so an email with no
 * copy does not compile. Nothing is stored per studio: a change here reaches
 * every studio's next email. The studio's name and its two apps' origins come
 * in with each send, so a renamed studio, or one whose web address moved, needs
 * nothing rewritten.
 *
 * Each entry fills the slots of one structure (`./render.ts`) and writes no
 * markup. The rules:
 *
 *  1. The heading says what happened. What it is about goes in the details,
 *     never in prose.
 *  2. At most one short line, and only for what the heading and the details do
 *     not say. No apologies, no filler, nothing the reader cannot act on.
 *  3. Money, credits, deadlines and security are never cut.
 *  4. **No sentence may promise behaviour the system does not have.** Where the
 *     outcome varies, the sentence is composed by the sender and arrives whole
 *     (`refund_line`, `reason_line`).
 *  5. Every variable read here is listed in `./variables.ts`, and every one
 *     listed is read (`email-copy.test.ts`).
 */
import type { EmailSpec } from './render'
import type { StudioEmailSlug } from './switches'

/** Whose email it is, and where its links go. */
export interface EmailBrand {
  /** The studio's display name. Plain text. */
  studio: string
  /** Its member app's origin, no trailing slash. */
  clientUrl: string
  /** Its staff portal's origin, no trailing slash. */
  portalUrl: string
}

type Vars = Record<string, string>
type Copy = (v: Vars, brand: EmailBrand) => EmailSpec

const plural = (n: string, one: string, many: string) => `${n} ${n === '1' ? one : many}`
const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)

const IGNORE = "If you weren't expecting this, ignore this email."

/* ── Shapes several emails share ───────────────────────────────────────── */

const invitation =
  (role: string): Copy =>
  (v, { studio }) => ({
    subject: `You're invited to the ${studio} portal`,
    heading: `You're invited to the ${studio} portal`,
    name: v.name,
    line: `${studio} has added you as an ${role}. Set up your account to sign in.`,
    details: [
      ['Invited by', v.inviter_name!],
      ['Expires', v.expires_at!],
    ],
    button: { label: 'Set up your account', url: v.invite_url! },
    note: IGNORE,
  })

/** The member cancelled their own class booking. `outcome` says what became of the credit. */
const classCancelledByMember = (v: Vars, { clientUrl }: EmailBrand, outcome: string): EmailSpec => ({
  subject: `Your booking for ${v.class_name} on ${v.date} is cancelled`,
  heading: 'Your booking is cancelled',
  name: v.client_name,
  details: [
    ['Class', v.class_name!],
    ['When', v.date!],
  ],
  outcome,
  button: { label: 'Book another class', url: `${clientUrl}/classes` },
})

const sessionCancelled = (v: Vars, { clientUrl }: EmailBrand, extra: { line?: string; outcome: string }): EmailSpec => ({
  subject: `Your private session on ${v.starts_at} is cancelled`,
  heading: 'Your private session is cancelled',
  name: v.client_name,
  details: [
    ['With', v.instructor_name!],
    ['When', v.starts_at!],
  ],
  ...extra,
  button: { label: 'View your private sessions', url: `${clientUrl}/account/private-sessions` },
})

/** A booked class, private session or workshop day moved. The booking stands. */
const moved =
  (what: { thing: string; label: string; stands: string; path: string; heading?: string; button?: string }): Copy =>
  (v, { studio, clientUrl }) => ({
    subject: v.was_when ? `${v.title} has moved to ${v.when}` : `${v.title} on ${v.when} has moved to ${v.where}`,
    heading: what.heading ?? `Your ${what.thing} has moved`,
    name: v.client_name,
    line: `${studio} has changed its ${[v.was_when && 'time', v.was_where && 'place'].filter(Boolean).join(' and ')}.`,
    details: [
      [what.label, v.title!],
      [v.was_when ? 'New time' : 'When', v.when!],
      ['Was', v.was_when!],
      [v.was_where ? 'New place' : 'Where', v.where!],
      ['Was at', v.was_where!],
    ],
    outcome: what.stands,
    button: { label: what.button ?? 'See your bookings', url: `${clientUrl}${what.path}` },
  })

const leaveDetails = (v: Vars): Array<[string, string]> => [
  ['Leave', capital(v.leave_type ?? '')],
  ['Dates', v.dates!],
  ['Days', v.days!],
]

/* ── The copy ──────────────────────────────────────────────────────────── */

const COPY: Record<StudioEmailSlug, Copy> = {
  /* Sign-in and accounts */

  sign_in_code: (v, { studio }) => ({
    subject: `Your ${studio} sign-in code`,
    heading: 'Your sign-in code',
    line: `Enter this code to sign in to your ${studio} account.`,
    code: v.code,
    note: "The code works once and expires in five minutes. If you didn't ask for it, ignore this email. Nobody can sign in with your address without it.",
  }),
  // Sent both to set a first password and to replace a forgotten one, so it says "set".
  password_reset: (v, { studio }) => ({
    subject: 'Set your password',
    heading: 'Set your password',
    name: v.client_name,
    line: `Choose the password for your ${studio} account.`,
    button: { label: 'Set your password', url: v.reset_url! },
    note: "The link works once, for 30 minutes. If you didn't ask for this, ignore this email. Nothing changes.",
  }),
  client_invite: (v, { studio }) => ({
    subject: `Your ${studio} account is ready`,
    heading: `Your ${studio} account is ready`,
    name: v.name,
    line: 'Sign in with the email below and we will send you a link to set your password.',
    details: [['Email', v.invitee_email!]],
    button: { label: 'Sign in', url: v.login_url! },
    note: IGNORE,
  }),
  client_email_changed_notice: (v, { studio }) => ({
    subject: `Your ${studio} account email was changed`,
    heading: 'Your account email was changed',
    name: v.client_name,
    line: 'This address no longer signs you in.',
    details: [['New email', v.new_email!]],
    note: `If you didn't ask for this, contact ${studio} straight away.`,
  }),
  staff_two_factor_code: (v, { studio }) => ({
    subject: `Your ${studio} portal verification code`,
    heading: 'Your verification code',
    name: v.name,
    line: `Your password was accepted. Enter this code to finish signing in to the ${studio} portal.`,
    code: v.code,
    note: "The code works once and expires in five minutes. If you didn't just sign in, someone has your password. Change it from the portal's sign-in screen.",
  }),
  staff_password_reset: (v, { studio }) => ({
    subject: `Set your ${studio} portal password`,
    heading: 'Set your portal password',
    name: v.name,
    line: `Choose the password for your ${studio} portal account.`,
    button: { label: 'Set your password', url: v.reset_url! },
    note: "The link works once and expires in one hour. If you didn't ask for this, ignore this email. Your password stays as it is.",
  }),
  admin_invite: invitation('admin'),
  instructor_invite: invitation('instructor'),
  staff_email_change_link: (v, { studio }) => ({
    subject: `Confirm your new ${studio} portal email`,
    heading: 'Confirm your new email',
    name: v.name,
    line: `This address was entered as your new sign-in email for the ${studio} portal.`,
    button: { label: 'Confirm email', url: v.confirm_url! },
    note: "The link works once and expires in 24 hours. Until you confirm, you keep signing in with your current email. If you weren't expecting this, ignore it. Nothing changes.",
  }),
  staff_email_changed_notice: (v, { studio }) => ({
    subject: `Your ${studio} portal email was changed`,
    heading: 'Your sign-in email was changed',
    name: v.name,
    line: 'This address no longer signs you in. Your password is unchanged.',
    details: [
      ['New email', v.new_email!],
      ['Changed by', v.changed_by!],
    ],
    note: `If you didn't expect this, contact ${studio} straight away.`,
  }),

  /* Classes */

  class_booking_confirmed: v => ({
    subject: `${v.class_name} on ${v.date} is booked`,
    heading: 'Your class is booked',
    name: v.client_name,
    details: [
      ['Class', v.class_name!],
      ['When', v.date!],
      ['With', v.instructor_name!],
      ['Where', v.location!],
      ['Attendance code', v.code!],
    ],
    outcome: v.credits_line,
    button: { label: 'Show your QR code', url: v.qr_url! },
    note: 'Please arrive at least 10 minutes early so you can settle before class starts.',
  }),
  // A promotion only happens outside the Cancellation Window (spec-waitlist.md
  // §11), so `cancel_by` is always still ahead of the reader.
  class_waitlist_promoted: (v, { clientUrl }) => ({
    subject: `You're booked: ${v.class_name} on ${v.date}`,
    heading: "You're booked off the waitlist",
    name: v.client_name,
    details: [
      ['Class', v.class_name!],
      ['When', v.date!],
      ['With', v.instructor_name!],
      ['Where', v.location!],
      ['Cancel by', v.cancel_by!],
    ],
    outcome: 'Your package paid for this class. A credit is not returned if you cancel later than that.',
    button: { label: 'See your bookings', url: `${clientUrl}/account/bookings?type=class` },
  }),
  class_cancelled_credit_returned: (v, brand) => classCancelledByMember(v, brand, v.refund_line!),
  class_cancelled_forfeited: (v, brand) => classCancelledByMember(v, brand, v.reason_line!),
  admin_cancel_class: (v, { studio, clientUrl }) => ({
    subject: `${v.class_name} on ${v.date} was cancelled`,
    heading: 'This class was cancelled',
    name: v.client_name,
    line: `${studio} has cancelled this class.`,
    details: [
      ['Class', v.class_name!],
      ['When', v.date!],
    ],
    outcome: v.refund_line,
    button: { label: 'Find another class', url: `${clientUrl}/classes` },
  }),
  class_rule_cancelled: (v, { clientUrl }) => ({
    subject: `Your booking for ${v.class_name} on ${v.date} was cancelled`,
    heading: 'Your booking was cancelled',
    name: v.client_name,
    line: 'This class no longer accepts the package you booked with.',
    details: [
      ['Class', v.class_name!],
      ['When', v.date!],
      ['Package', v.package_name!],
    ],
    outcome: `${v.refund_line ?? ''} This does not count against your cancellations.`,
    button: { label: 'Find another class', url: `${clientUrl}/classes` },
  }),
  // The member did not do this, so it says the studio did, and that a class
  // still runs without them.
  booking_cancelled_by_studio: (v, { studio, clientUrl }) => {
    const isClass = v.kind !== 'pt'
    return {
      subject: isClass ? `Your booking for ${v.title} on ${v.date} was cancelled` : `Your private session on ${v.date} was cancelled`,
      heading: 'The studio cancelled your booking',
      name: v.client_name,
      line: isClass
        ? `${studio} has cancelled your booking. The class still runs.`
        : `${studio} has cancelled your place on this private session.`,
      details: [
        [isClass ? 'Class' : 'With', v.title!],
        ['When', v.date!],
      ],
      outcome: v.refund_line,
      button: isClass
        ? { label: 'Book another class', url: `${clientUrl}/classes` }
        : { label: 'View your private sessions', url: `${clientUrl}/account/private-sessions` },
    }
  },
  class_changed: (v, brand) =>
    // A member in its waitlist holds no booking to stand or cancel: a spot that
    // opens books them into the new time, so the way out is to leave the line.
    v.waiting
      ? moved({
          thing: 'class',
          label: 'Class',
          heading: "A class you're waiting for has moved",
          stands:
            "You're still on its waitlist, and nothing has been taken from your package. If a spot opens we may book you into the class as it is now, so if that no longer suits you, leave the waitlist from your bookings.",
          path: '/account/bookings?type=class&when=upcoming',
          button: 'Keep or leave your place',
        })(v, brand)
      : moved({
          thing: 'class',
          label: 'Class',
          stands: ["Your booking stands. If you can't make it, cancel from your bookings.", v.cancel_line].filter(Boolean).join(' '),
          path: '/account/bookings?type=class',
        })(v, brand),

  /* Private sessions */

  // The debit is real: submitting a request takes the session from the package.
  pt_request_submitted: (v, { clientUrl }) => ({
    subject: 'Your private session request was received',
    heading: 'Your private session request was received',
    name: v.client_name,
    line: 'Nothing is confirmed until the studio schedules it.',
    details: [['Times you asked for', v.starts_at!]],
    outcome: 'The session for this request is held from your package until it is answered.',
    button: { label: 'View your request', url: `${clientUrl}/account/private-sessions` },
  }),
  pt_session_approved: v => ({
    subject: `Your private session on ${v.starts_at} is confirmed`,
    heading: 'Your private session is confirmed',
    name: v.client_name,
    details: [
      ['With', v.instructor_name!],
      ['When', v.starts_at!],
      ['Where', v.location!],
    ],
    button: { label: 'Show your QR code', url: v.qr_url! },
    note: 'Please arrive at least 10 minutes early so you can settle before the session starts.',
  }),
  // `refund_line` is empty where the package took nothing back (a Voided one),
  // and the copy says nothing about it either way.
  pt_request_expired: (v, { clientUrl }) => ({
    subject: 'Your private session request expired',
    heading: 'Your private session request expired',
    name: v.client_name,
    line: 'It was not answered in time.',
    details: [['Times you asked for', v.starts_at!]],
    outcome: v.refund_line,
    button: { label: 'Request another time', url: `${clientUrl}/account/private-sessions` },
  }),
  // One email before and after scheduling: a request never scheduled has no
  // instructor and no time to name.
  pt_request_cancelled: (v, brand) =>
    v.starts_at
      ? sessionCancelled(v, brand, { outcome: v.refund_line! })
      : {
          ...sessionCancelled(v, brand, { outcome: v.refund_line! }),
          subject: 'Your private session request was cancelled',
          heading: 'Your private session request was cancelled',
        },
  pt_cancelled_session_returned: (v, brand) => sessionCancelled(v, brand, { outcome: v.refund_line! }),
  pt_cancelled_forfeited: (v, brand) => sessionCancelled(v, brand, { outcome: v.reason_line! }),
  admin_cancel_pt: (v, brand) =>
    sessionCancelled(v, brand, { line: `${brand.studio} has cancelled this session.`, outcome: v.refund_line! }),
  pt_session_changed: moved({
    thing: 'private session',
    label: 'Session',
    stands: "Your booking stands. If you can't make it, cancel from your private sessions. The usual cancellation rules apply.",
    path: '/account/private-sessions',
  }),

  /* Workshops */

  workshop_purchase_confirmed: v => ({
    subject: `Your place at ${v.workshop_name} is confirmed`,
    heading: 'Your workshop place is confirmed',
    name: v.client_name,
    details: [
      ['Workshop', v.workshop_name!],
      ['Starts', v.date!],
      ['Where', v.location!],
      ['Booking code', v.code!],
      ['Amount paid', v.amount_paid!],
    ],
    button: { label: 'View your booking', url: v.booking_url! },
    link: { label: 'View your purchase', url: v.receipt_url! },
  }),
  // Nothing is refunded automatically, so `refund_line` says what the studio
  // does next, and says no refund at all for a place that was free.
  admin_cancel_workshop: (v, { studio, clientUrl }) => ({
    subject: `${v.workshop_name} was cancelled`,
    heading: 'This workshop was cancelled',
    name: v.client_name,
    line: `${studio} has cancelled this workshop.`,
    details: [
      ['Workshop', v.workshop_name!],
      ['Was on', v.date!],
    ],
    outcome: v.refund_line,
    button: { label: 'See upcoming workshops', url: `${clientUrl}/workshops` },
  }),
  // One email however many days moved, so the subject names none of them.
  workshop_changed: (v, brand) => ({
    ...moved({
      thing: 'workshop',
      label: 'Workshop',
      stands: `Your place stands. If you can't make it, contact ${brand.studio}.`,
      path: '/account/workshops',
    })(v, brand),
    subject: `${v.title} has moved`,
  }),

  /* Purchases and packages */

  package_purchase_confirmed: v => ({
    subject: 'Your package is confirmed',
    heading: 'Your package is confirmed',
    name: v.client_name,
    details: [
      ['Package', v.package_name!],
      ['Includes', v.contents_line!],
      ['Validity', v.validity_line!],
      ['Amount paid', v.amount_paid!],
    ],
    button: { label: 'View your purchase', url: v.receipt_url! },
  }),
  /** A first-timer's welcome: the next step is a class, so that is the button. */
  trial_pass_purchase_confirmed: (v, { studio, clientUrl }) => ({
    subject: `Welcome to ${studio}`,
    heading: `Welcome to ${studio}`,
    name: v.client_name,
    line: 'Your trial pass is ready. Book your first class when you are.',
    details: [
      ['Your pass', v.package_name!],
      ['Includes', v.contents_line!],
      ['Validity', v.validity_line!],
      ['Amount paid', v.amount_paid!],
    ],
    button: { label: 'Book a class', url: `${clientUrl}/classes` },
    link: { label: 'View your purchase', url: v.receipt_url! },
  }),
  corporate_purchase_confirmed: v => ({
    subject: 'Your corporate package is confirmed',
    heading: 'Your corporate package is confirmed',
    name: v.client_name,
    line: 'The studio will contact you to arrange the date, time and venue.',
    details: [
      ['Package', v.package_name!],
      ['Amount paid', v.amount_paid!],
    ],
    button: { label: 'View your purchase', url: v.receipt_url! },
  }),
  purchase_receipt: v => ({
    subject: `Your receipt for ${v.item_name}`,
    heading: 'Your purchase is confirmed',
    name: v.client_name,
    details: [
      ['Purchase', v.item_name!],
      ['Amount paid', v.amount_paid!],
      ['Receipt', v.receipt_number!],
    ],
    button: { label: 'View your receipt', url: v.receipt_url! },
  }),
  // A gift taken back returns no money, so it never says "refunded".
  purchase_refunded: (v, { studio, clientUrl }) => {
    const free = v.amount_refunded === 'S$0.00'
    // What a gift was, where it wasn't a package.
    const given = v.given || 'package'
    const subject = free ? `${v.package_name} has been removed from your account` : 'Your purchase has been refunded'
    return {
      subject,
      heading: subject,
      name: v.client_name,
      line: free ? `${studio} has taken back this free ${given}.` : undefined,
      details: [
        [free && given === 'package' ? 'Package' : 'Purchase', v.package_name!],
        ...(free ? [] : [['Refunded', v.amount_refunded!] as [string, string]]),
      ],
      outcome: [v.refund_line, v.cancelled_line].filter(Boolean).join(' '),
      button: { label: 'View your account', url: `${clientUrl}/account` },
    }
  },
  paynow_payment_rejected: (v, { studio }) => ({
    subject: `Your PayNow payment for ${v.item_name} was not found`,
    heading: 'Your PayNow payment was not found',
    name: v.client_name,
    line: `${studio} could not find your payment, so your purchase has not gone through.`,
    details: [
      ['Purchase', v.item_name!],
      ['Amount', v.amount!],
      ['Reason', v.reason!],
    ],
    outcome: `If you have already paid, contact ${studio}.`,
    button: { label: 'View your payment', url: v.payment_url! },
  }),
  // The confirmation was staff's slip: no money is going back, so it never says "refunded".
  paynow_confirmation_undone: (v, { studio }) => ({
    subject: `Your PayNow payment for ${v.item_name} is being checked again`,
    heading: 'Your PayNow payment is being checked again',
    name: v.client_name,
    line: `${studio} confirmed your payment by mistake, so your purchase has been taken off your account while they check for it.`,
    details: [
      ['Purchase', v.item_name!],
      ['Amount', v.amount!],
    ],
    outcome: `The receipt you were sent is no longer valid. If you have already paid, don't pay again: ${studio} will confirm it once they find it.`,
    button: { label: 'View your payment', url: v.payment_url! },
  }),
  credit_expiry_reminder: (v, { clientUrl }) => ({
    subject: `Your ${v.package_name} expires on ${v.expires_at}`,
    heading: 'Your package expires soon',
    name: v.client_name,
    details: [
      ['Package', v.package_name!],
      ['Expires', v.expires_at!],
      ['Left', v.remaining_line!],
    ],
    outcome: 'Whatever is left is lost when it expires.',
    button: { label: 'Book a class', url: `${clientUrl}/classes` },
  }),
  // Sent only when the removal cancelled something; the package itself was free.
  complimentary_removed: (v, { studio, clientUrl }) => ({
    subject: 'Your upcoming bookings were cancelled',
    heading: 'Your upcoming bookings were cancelled',
    name: v.client_name,
    line: `${studio} has removed the complimentary package that paid for them.`,
    details: [
      ['Package', v.package_name!],
      ['Cancelled', v.cancelled!],
    ],
    outcome: 'You were not charged for this package.',
    button: { label: 'See your bookings', url: `${clientUrl}/account/bookings` },
  }),

  /* Staff */

  checkin_nag: v => ({
    subject: `Attendance is still open for ${v.session_label}`,
    heading: 'Attendance is still open',
    name: v.recipient_name,
    line: 'Mark who came and who did not. Credits and pay depend on it.',
    details: [
      ['Session', v.session_label!],
      ['When', v.date!],
      ['Instructor', v.instructor_name!],
      ['Not marked', plural(v.pending_count ?? '', 'member', 'members')],
    ],
    button: { label: 'Open attendance', url: v.checkin_url! },
  }),
  instructor_cancel_class: (v, { portalUrl }) => ({
    subject: `${v.instructor_name} cancelled ${v.class_name}`,
    heading: 'An instructor cancelled a class',
    name: v.recipient_name,
    details: [
      ['Class', v.class_name!],
      ['When', v.date!],
      ['Instructor', v.instructor_name!],
      ['Reason', v.reason!],
    ],
    // Credits are returned, never refunded: that word is money's (be/CONTEXT.md, Credit movement).
    outcome:
      v.refunded_count === '0'
        ? 'There were no credits to return.'
        : `Credits returned to ${plural(v.refunded_count ?? '', 'member', 'members')}.`,
    button: { label: 'Open the schedule', url: `${portalUrl}/admin/schedule` },
  }),
  // `cap_warning` is the admins' only notice that medical leave breaches a Leave
  // Cap or a Leave Conflict, which it is never refused for. Usually empty.
  leave_request_submitted: (v, { portalUrl }) => ({
    subject: `Leave request: ${v.instructor_name}, ${v.short_dates}`,
    heading: 'A leave request needs a decision',
    name: v.recipient_name,
    // `to_cover`: the sessions an instructor on medical leave is still on, empty for any other leave.
    details: [['From', v.instructor_name!], ...leaveDetails(v), ['Reason', v.reason!], ['Needs a substitute', v.to_cover!]],
    outcome: v.cap_warning,
    button: { label: 'Review the request', url: `${portalUrl}/admin/leave` },
  }),
  leave_approved: v => ({
    subject: `Your leave on ${v.dates} is approved`,
    heading: 'Your leave is approved',
    name: v.instructor_name,
    details: leaveDetails(v),
    button: { label: 'View your leave', url: v.leave_url! },
  }),
  leave_rejected: v => ({
    subject: `Your leave request for ${v.dates} was rejected`,
    heading: 'Your leave request was rejected',
    name: v.instructor_name,
    details: [...leaveDetails(v), ['Reason', v.reason!]],
    outcome: 'The days are back in your balance.',
    button: { label: 'View your leave', url: v.leave_url! },
  }),
  leave_revoked: v => ({
    subject: `Your approved leave on ${v.dates} was revoked`,
    heading: 'Your approved leave was revoked',
    name: v.instructor_name,
    line: 'You may be scheduled on these dates again.',
    details: [...leaveDetails(v), ['Revoked by', v.revoked_by!], ['Revoked on', v.revoked_at!]],
    outcome: 'The days are back in your balance.',
    button: { label: 'View your leave', url: v.leave_url! },
  }),
}

/** One email's copy, filled. A variable the sender did not supply reads as blank, never as "undefined". */
export function emailCopy(slug: StudioEmailSlug, variables: Vars, brand: EmailBrand): EmailSpec {
  const filled = new Proxy(variables, {
    get: (vars, name) => (typeof name === 'string' && Object.hasOwn(vars, name) ? vars[name] : ''),
  })
  return COPY[slug](filled, brand)
}
