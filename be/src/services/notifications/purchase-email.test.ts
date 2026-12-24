import assert from 'node:assert'
import { test } from 'node:test'
import {
  amountPaid,
  composePurchaseEmail,
  contentsLine,
  purchaseSlug,
  validityLine as validityLineIn,
  type PurchaseEmailInput,
} from './purchase-email'

/** The studio the dates below are written for; Sydney's own case names its zone. */
const SINGAPORE = 'Asia/Singapore'
const validityLine = (
  kind: Parameters<typeof validityLineIn>[0],
  expiresAt: Date | null,
  durationMonths: number | null,
  validityDays: number | null,
) => validityLineIn(kind, expiresAt, durationMonths, validityDays, SINGAPORE)

const EXPIRY = new Date('2027-02-14T12:00:00Z')
const ACCOUNT_URL = 'https://northwind.reservetoday.app/account'

function input(over: Partial<PurchaseEmailInput> = {}): PurchaseEmailInput {
  return {
    kind: 'credit_bundle',
    isTrial: false,
    clientName: 'Sarah',
    packageName: '10 Class Credit Bundle',
    creditsOrSessions: 10,
    expiresAt: EXPIRY,
    durationMonths: null,
    validityDays: 90,
    amountPaidSgd: '150.00',
    receiptUrl: null,
    accountUrl: ACCOUNT_URL,
    timezone: SINGAPORE,
    ...over,
  }
}

test('TEN-73 the expiry a purchase email prints is the day on the studio\'s clock: 23:00 on 14 February in Singapore is already the 15th in Sydney', () => {
  const evening = new Date('2027-02-14T15:00:00Z')
  assert.strictEqual(validityLineIn('credit_bundle', evening, null, 90, 'Australia/Sydney'), 'Expires Mon, 15 Feb 2027')
  assert.strictEqual(validityLineIn('credit_bundle', evening, null, 90, SINGAPORE), 'Expires Sun, 14 Feb 2027')
  const { variables } = composePurchaseEmail(input({ expiresAt: evening, timezone: 'Australia/Sydney' }))
  assert.strictEqual(variables.validity_line, 'Expires Mon, 15 Feb 2027')
})

// --- the contents line for each of the four package shapes -------------------
// It replaces `credits_or_sessions`, which was null for an Unlimited Plan and
// left any label the template wrapped around it dangling.
{
  assert.strictEqual(
    contentsLine('unlimited', null),
    'Unlimited classes',
    'an Unlimited Plan has no number to print, so the line says what it is',
  )
  assert.strictEqual(
    contentsLine('credit_bundle', 10),
    '10 class credits',
    'a Credit Bundle counts credits',
  )
  assert.strictEqual(
    contentsLine('pt', 5),
    '5 private sessions',
    'a PT package counts private sessions',
  )
  assert.strictEqual(
    contentsLine('trial', 3),
    '3 classes',
    'a trial pass counts plain classes — a first-timer has never heard of a credit',
  )
  assert.strictEqual(
    contentsLine('credit_bundle', 1),
    '1 class credit',
    'one credit is singular',
  )
}

// --- a bound PT package names the instructor in that same line --------
// The renderer has no conditionals, so a variable of its own would leave a
// dangling label on every open package. Folding it in is what keeps ONE
// template correct for a bound purchase and an open one.
{
  assert.strictEqual(
    contentsLine('pt', 5, 'Mei Ling'),
    '5 private sessions with Mei Ling',
    'a bound PT package tells the member who their sessions are with',
  )
  assert.strictEqual(
    contentsLine('pt', 1, 'Mei Ling'),
    '1 private session with Mei Ling',
    'the count is still singular beside the name',
  )
  assert.strictEqual(
    contentsLine('pt', 5, null),
    '5 private sessions',
    'an open PT package says nothing about an instructor, rather than saying nobody',
  )
  // Only a PT package can be bound, so a name arriving on any other kind is a
  // caller's mistake and must not reach the member's inbox as a sentence.
  assert.strictEqual(
    contentsLine('credit_bundle', 10, 'Mei Ling'),
    '10 class credits',
    'a Credit Bundle never names an instructor',
  )
  assert.strictEqual(
    composePurchaseEmail(input({ kind: 'pt', creditsOrSessions: 5, boundInstructorName: 'Mei Ling' }))
      .variables.contents_line,
    '5 private sessions with Mei Ling',
    'the whole email carries the binding through, not just the helper',
  )
}

// --- a Dormant purchase's validity line carries the activation sentence -----
// Every purchase is Dormant when the confirmation goes out. The length is the
// frozen `duration_months` or `validity_days`, so a later edit to the catalogue
// cannot restate what was sold.
{
  assert.strictEqual(
    validityLine('unlimited', null, 6, null),
    'Valid 6 months from your first class — your package activates when you make your first booking.',
    'a Dormant plan promises Activation on the first booking, in the domain’s words',
  )
  assert.strictEqual(
    validityLine('unlimited', null, 1, null),
    'Valid 1 month from your first class — your package activates when you make your first booking.',
    'one month is singular',
  )
  assert.strictEqual(
    validityLine('credit_bundle', null, null, 90),
    'Valid 90 days from your first class — your package activates when you make your first booking.',
    'a Dormant bundle promises the same, in days',
  )
  assert.strictEqual(
    validityLine('trial', null, null, 1),
    'Valid 1 day from your first class — your package activates when you make your first booking.',
    'one day is singular',
  )
  assert.strictEqual(
    validityLine('pt', null, null, 365),
    'Valid 365 days from your first scheduled session — your package activates when the studio schedules your first session.',
    'a PT package starts when its first session is scheduled, not requested, and says so (be/docs/adr/0011)',
  )
}

// --- an Activated package prints its date and never mentions activation ----
// A resent confirmation for a package that has since started tells the member
// the date its clock is actually running to.
{
  for (const kind of ['unlimited', 'credit_bundle', 'trial', 'pt'] as const) {
    const line = validityLine(kind, EXPIRY, 6, 90)
    assert.strictEqual(line, 'Expires Sun, 14 Feb 2027', `${kind} prints its expiry date`)
    assert.ok(!/activat/i.test(line), `${kind} is not waiting to activate`)
  }
}

// --- the receipt URL is the member's Receipt, else the account page ----------
// Paid or free, a purchase links the member's Receipt in the booking app.
// An escaped empty value inside an href renders a visible link that
// goes nowhere, so a grant with no Receipt points at the page that lists what
// they own.
{
  const RECEIPT_URL = 'https://northwind.reservetoday.app/account/receipts/0b9c1d2e'
  const free = composePurchaseEmail(input({ kind: 'trial', creditsOrSessions: 3, amountPaidSgd: '0.00', receiptUrl: RECEIPT_URL }))
  assert.strictEqual(free.variables.receipt_url, RECEIPT_URL, 'a free purchase links its S$0.00 Receipt')
  const paid = composePurchaseEmail(input({ receiptUrl: RECEIPT_URL }))
  assert.strictEqual(paid.variables.receipt_url, RECEIPT_URL, 'a paid purchase links its Receipt')
  const none = composePurchaseEmail(input({ receiptUrl: null }))
  assert.strictEqual(
    none.variables.receipt_url,
    ACCOUNT_URL,
    'a grant with no Receipt links the account page',
  )
}

// --- the amount paid, as a receipt prints it ---------------------------
// The confirmation is the member's receipt. The figure is in the form the
// studio's other member-facing money is ("S$150.00", as a refund notice and a
// part payment print it), always shows cents, and a free purchase shows the
// zero amount rather than a blank line.
{
  assert.strictEqual(amountPaid('120.00'), 'S$120.00', 'a figure with its currency')
  assert.strictEqual(amountPaid('1500.00'), 'S$1500.00', 'the same form a refund notice prints')
  assert.strictEqual(amountPaid('0.00'), 'S$0.00', 'a free purchase prints the zero amount')
  assert.strictEqual(amountPaid('19.9'), 'S$19.90', 'cents are always shown')
  assert.strictEqual(
    composePurchaseEmail(input({ kind: 'trial', creditsOrSessions: 3, amountPaidSgd: '0.00' })).variables.amount_paid,
    'S$0.00',
    'the whole email carries the amount through, not just the helper',
  )
}

// --- the slug is chosen from the granted package's trial flag ----------------
// A *priced* trial goes through the payment provider and the webhook, so a
// branch on the code path would send it the paid-package email. A group trial
// gets the welcome; a PT trial, scheduled with the studio, the package email.
{
  assert.strictEqual(purchaseSlug(true, 'credit_bundle'), 'trial_pass_purchase_confirmed')
  assert.strictEqual(purchaseSlug(false, 'credit_bundle'), 'package_purchase_confirmed')
  for (const kind of ['trial', 'credit_bundle', 'unlimited'] as const) {
    assert.strictEqual(
      composePurchaseEmail(input({ kind, isTrial: true, creditsOrSessions: 3 })).slug,
      'trial_pass_purchase_confirmed',
      `a ${kind} trial gets the welcome`,
    )
  }
  assert.strictEqual(
    composePurchaseEmail(input({ kind: 'pt', isTrial: true, creditsOrSessions: 1 })).slug,
    'package_purchase_confirmed',
    'a PT trial gets the package email, which names its sessions',
  )
  for (const kind of ['credit_bundle', 'unlimited', 'pt'] as const) {
    assert.strictEqual(
      composePurchaseEmail(input({ kind, isTrial: false })).slug,
      'package_purchase_confirmed',
      `a ${kind} that is no trial gets the package email`,
    )
  }
}

// --- every declared variable is filled ---------------------------------------
// The renderer substitutes a missing variable with an empty string, so a
// forgotten key is a silently blank sentence rather than a failure.
{
  const composed = composePurchaseEmail(
    input({
      kind: 'unlimited',
      packageName: 'Unlimited 6 Months — Harbour Studio',
      creditsOrSessions: null,
      expiresAt: null,
      durationMonths: 6,
      validityDays: null,
      amountPaidSgd: '1500.00',
    }),
  )
  assert.deepStrictEqual(
    composed.variables,
    {
      client_name: 'Sarah',
      package_name: 'Unlimited 6 Months — Harbour Studio',
      contents_line: 'Unlimited classes',
      validity_line:
        'Valid 6 months from your first class — your package activates when you make your first booking.',
      amount_paid: 'S$1500.00',
      receipt_url: ACCOUNT_URL,
    },
    'the six allow-listed variables, each a whole sentence or the amount with its currency',
  )
}

console.log('notifications/purchase-email.test ok')
