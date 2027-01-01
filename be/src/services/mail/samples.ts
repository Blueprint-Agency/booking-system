/**
 * Every email the platform sends, rendered with invented values — for the
 * layout test and for `render-samples.ts`, which writes them to disk for a
 * human to look at. Pure: no env, no database.
 *
 * The studio is invented on purpose (no real studio may be named in this
 * repo), and its name carries markup so every sample doubles as an escaping
 * check.
 */
import { platformPasswordResetEmail, platformTwoFactorEmail } from '../auth/platform-mail'
import { emailDay, emailWhen } from '../notifications/email-dates'
import { frameStudioEmail } from '../notifications/frame'
import { STUDIO_EMAILS, type StudioEmailSlug } from '../notifications/switches'
import { TEMPLATE_VARIABLES } from '../notifications/variables'

export const SAMPLE_STUDIO = 'Sample <b>Studio</b> & Co'

const PERSON = `Alex <O'Neill>`
const when = (iso: string) => emailWhen('Asia/Singapore').format(new Date(iso))

const CLASS_AT = when('2026-10-05T07:00:00+08:00')
const SESSION_AT = when('2026-10-06T18:30:00+08:00')

const SAMPLE_VALUES: Record<string, string> = {
  client_name: PERSON,
  name: PERSON,
  recipient_name: PERSON,
  inviter_name: 'Casey Lim',
  instructor_name: 'Jordan Tan',
  class_name: 'Morning Flow',
  workshop_name: 'Inversions Workshop',
  package_name: '10-Class Pack',
  title: 'Morning Flow',
  kind: 'class',
  date: CLASS_AT,
  starts_at: SESSION_AT,
  when: when('2026-10-05T08:00:00+08:00'),
  was_when: CLASS_AT,
  where: 'Harbour',
  was_where: '',
  cancel_line: 'The time changed, so you can cancel free until the class starts.',
  location: 'Harbour',
  cancel_by: when('2026-10-04T07:00:00+08:00'),
  code: '482915',
  credits_line: 'This booking used 1 credit from 10-Class Pack, and 9 credits remain on it.',
  item_name: 'Cork Mat',
  receipt_number: 'R-000123',
  refunded_count: '8',
  pending_count: '3',
  session_label: 'Morning Flow',
  reason: 'Unwell.',
  reason_line: 'This cancellation came inside the 12-hour cancellation window, so the credit for it was not returned.',
  contents_line: '10 class credits',
  validity_line: 'Valid 90 days from your first class — your package activates when you make your first booking.',
  remaining_line: '3 class credits',
  amount: 'S$150.00',
  amount_paid: 'S$150.00',
  amount_refunded: 'S$150.00',
  given: '',
  refund_line: '1 credit has been returned to your package.',
  cancelled_line: 'You had no upcoming bookings on it, so nothing was cancelled.',
  cancelled: `Morning Flow on ${CLASS_AT}; Private session on ${SESSION_AT}`,
  expires_at: emailDay('Asia/Singapore').format(new Date('2026-10-14T12:00:00+08:00')),
  leave_type: 'annual',
  dates: '12 Oct 2026 – 14 Oct 2026',
  short_dates: '12–14 Oct',
  days: '3',
  cap_warning: '',
  to_cover: '',
  waiting: '',
  revoked_by: 'Casey Lim',
  revoked_at: when('2026-10-08T15:42:00+08:00'),
  invitee_email: 'alex@example.test',
  new_email: 'alex.new@example.test',
  changed_by: 'Casey Lim',
}

/** Where a sample needs something other than the shared value. */
const OVERRIDES: Partial<Record<StudioEmailSlug, Record<string, string>>> = {
  pt_request_submitted: { starts_at: `${SESSION_AT} or ${when('2026-10-07T18:30:00+08:00')}` },
  pt_request_expired: { starts_at: SESSION_AT, refund_line: '1 session has been returned to your package.' },
  pt_request_cancelled: { refund_line: '1 session has been returned to your package.' },
  pt_cancelled_session_returned: { refund_line: '1 session has been returned to your package.' },
  admin_cancel_pt: { refund_line: '1 session has been returned to your package.' },
  pt_session_changed: { title: 'Private session with Jordan Tan', where: 'Hillside', was_where: 'Harbour' },
  workshop_changed: { title: 'Inversions Workshop' },
  admin_cancel_workshop: {
    refund_line: 'You paid S$150.00 for your place. The studio is arranging your refund and will contact you to settle it.',
  },
  purchase_refunded: { refund_line: '10-Class Pack no longer covers any bookings.' },
  paynow_payment_rejected: { item_name: '10-Class Pack', reason: 'No transfer for this amount reached our account.' },
  paynow_confirmation_undone: { item_name: '10-Class Pack' },
  trial_pass_purchase_confirmed: { package_name: 'Trial Pass', contents_line: '3 classes', amount_paid: 'S$30.00' },
}

const url = (path: string) => `https://sample.example.test${path}?token=abc&x=1`
const urlValue = (name: string) => (name.endsWith('_url') ? url(`/${name.replace(/_url$/, '')}`) : undefined)

export function sampleVariables(slug: StudioEmailSlug): Record<string, string> {
  return Object.fromEntries(
    TEMPLATE_VARIABLES[slug].map(v => [v, urlValue(v) ?? OVERRIDES[slug]?.[v] ?? SAMPLE_VALUES[v] ?? `[${v}]`]),
  )
}

export interface SampleEmail {
  slug: string
  audience: 'client' | 'staff' | 'platform'
  subject: string
  html: string
  text: string
}

export function sampleEmails(studioName: string = SAMPLE_STUDIO, logoUrl: string | null = null): SampleEmail[] {
  const brand = {
    studio: studioName,
    logoUrl,
    clientUrl: 'https://sample.example.test',
    portalUrl: 'https://sample.portal.example.test',
  }
  const studioMail = (Object.keys(STUDIO_EMAILS) as StudioEmailSlug[]).map(slug => {
    const audience = STUDIO_EMAILS[slug].audience === 'staff' ? ('staff' as const) : ('client' as const)
    return { slug, audience, ...frameStudioEmail({ slug, recipientKind: audience, brand, variables: sampleVariables(slug) }) }
  })
  return [
    ...studioMail,
    { audience: 'platform', ...platformTwoFactorEmail(PERSON, '482915') },
    { audience: 'platform', ...platformPasswordResetEmail(PERSON, url('/reset-password/xyz')) },
  ]
}
