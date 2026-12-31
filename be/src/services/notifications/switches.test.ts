import assert from 'node:assert/strict'
import { test } from 'node:test'
import { STUDIO_EMAILS } from './switches'
import { TEMPLATE_VARIABLES } from './variables'

const MEMBER_OFF = [
  'class_booking_confirmed',
  'class_cancelled_credit_returned',
  'class_cancelled_forfeited',
  'pt_cancelled_session_returned',
  'pt_cancelled_forfeited',
  'pt_request_submitted',
  'credit_expiry_reminder',
  'package_purchase_confirmed',
  'trial_pass_purchase_confirmed',
  'corporate_purchase_confirmed',
  'purchase_receipt',
  'workshop_purchase_confirmed',
]
const MEMBER_ON = [
  'sign_in_code',
  'password_reset',
  'client_invite',
  'purchase_refunded',
  'admin_cancel_class',
  'admin_cancel_pt',
  'admin_cancel_workshop',
  'class_rule_cancelled',
  'pt_request_cancelled',
  'pt_session_approved',
  'pt_request_expired',
  'class_waitlist_promoted',
  'booking_cancelled_by_studio',
  'class_changed',
  'pt_session_changed',
  'workshop_changed',
  'complimentary_removed',
  'paynow_payment_rejected',
  'paynow_confirmation_undone',
  'client_email_changed_notice',
]
const STAFF_OFF = ['checkin_nag', 'leave_request_submitted', 'leave_approved', 'leave_rejected', 'leave_revoked']
const STAFF_ON = ['instructor_cancel_class', 'staff_two_factor_code', 'staff_password_reset', 'admin_invite', 'instructor_invite', 'staff_email_change_link', 'staff_email_changed_notice']

const sorted = (slugs: Iterable<string>) => [...slugs].sort()

test('NTF-38 every email a studio sends is classified to members or staff, and on or off by default, as the spec lists it', () => {
  const expected = [
    ...MEMBER_OFF.map(slug => [slug, { audience: 'member', onByDefault: false }] as const),
    ...MEMBER_ON.map(slug => [slug, { audience: 'member', onByDefault: true }] as const),
    ...STAFF_OFF.map(slug => [slug, { audience: 'staff', onByDefault: false }] as const),
    ...STAFF_ON.map(slug => [slug, { audience: 'staff', onByDefault: true }] as const),
  ]
  assert.deepEqual(
    Object.fromEntries(
      Object.entries(STUDIO_EMAILS)
        .map(([slug, { audience, onByDefault }]) => [slug, { audience, onByDefault }] as const)
        .sort(([a], [b]) => a.localeCompare(b)),
    ),
    Object.fromEntries(expected.sort(([a], [b]) => a.localeCompare(b))),
  )
})

test('NTF-38 every classified email has a plain-language name of its own, not its slug', () => {
  const names = Object.entries(STUDIO_EMAILS).map(([slug, { name }]) => {
    assert.ok(name.trim() !== '', `${slug} has no name`)
    assert.ok(!name.includes('_'), `${slug} is named ${name}`)
    return name
  })
  assert.equal(new Set(names).size, names.length, 'two emails share a name')
})

test('NTF-38 every email whose variables are declared is a classified email, so one no code sends cannot ship', () => {
  const classified = new Set(Object.keys(STUDIO_EMAILS))
  assert.deepEqual(sorted(Object.keys(TEMPLATE_VARIABLES).filter(slug => !classified.has(slug))), [])
})
