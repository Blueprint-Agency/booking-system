import { test } from 'node:test'
import assert from 'node:assert/strict'
import { htmlToText } from '../mail/layout'
import { sampleEmails, sampleVariables } from '../mail/samples'
import { emailCopy, type EmailBrand } from './email-copy'
import { frameStudioEmail } from './frame'
import { renderEmailBody } from './render'
import { STUDIO_EMAILS, type StudioEmailSlug } from './switches'
import { TEMPLATE_VARIABLES } from './variables'

// An invented studio: the copy must have none of its own to fall back to.
const BRAND: EmailBrand = { studio: 'Test Studio', clientUrl: 'https://app.test', portalUrl: 'https://portal.test' }
const SLUGS = Object.keys(STUDIO_EMAILS) as StudioEmailSlug[]

const frame = (slug: StudioEmailSlug, brand = BRAND, variables = sampleVariables(slug)) =>
  frameStudioEmail({ slug, recipientKind: 'client', brand, variables })

/** What a reader reads of one email, with the given values and nothing else. */
const readAs = (slug: StudioEmailSlug, vars: Record<string, string>) =>
  htmlToText(renderEmailBody(emailCopy(slug, vars, BRAND))).replace(/\s+/g, ' ')

/**
 * A name that drifted between a sender and the copy reads as a blank in a
 * member's inbox, and nothing else in the system notices. So the copy may read
 * only what is declared, and must read all of it.
 */
test('each email reads exactly the variables declared for it', () => {
  for (const slug of SLUGS) {
    const read = new Set<string>()
    const watched = (values: Record<string, string>) =>
      new Proxy(values, {
        getOwnPropertyDescriptor: (vars, name) => {
          read.add(String(name))
          return Object.getOwnPropertyDescriptor(vars, name)
        },
      })
    // Filled and blank: a branch taken only one way still counts.
    emailCopy(slug, watched(sampleVariables(slug)), BRAND)
    emailCopy(slug, watched({}), BRAND)
    assert.deepEqual([...read].sort(), [...TEMPLATE_VARIABLES[slug]].sort(), slug)
  }
})

test('NTF-51 there is no welcome, referral-credited, declined-request or workshop-waitlist email, because nothing sends any of them', () => {
  for (const slug of ['welcome', 'referral_credited', 'pt_session_declined', 'workshop_waitlist_promoted']) {
    assert.ok(!(slug in STUDIO_EMAILS) && !(slug in TEMPLATE_VARIABLES), slug)
  }
})

test('NTF-61 the request-received email says the session is held from the package, because submitting debits it, and not that nothing was deducted', () => {
  const text = readAs('pt_request_submitted', { client_name: 'Ana', starts_at: 'Mon 9:00 am' })
  assert.match(text, /The session for this request is held from your package until it is answered\./)
  assert.doesNotMatch(text, /deducted/i)
})

test('NTF-61 the request-expired email states the refund as its own sentence, so it is silent where the package took nothing back, and never says nothing was deducted', () => {
  const vars = { client_name: 'Ana', starts_at: 'Mon 9:00 am' }
  const returned = readAs('pt_request_expired', { ...vars, refund_line: '1 session has been returned to your package.' })
  assert.match(returned, /It was not answered in time\. .*1 session has been returned to your package\. Request another time/)
  const kept = readAs('pt_request_expired', { ...vars, refund_line: '' })
  assert.doesNotMatch(kept, /returned|deducted/i, 'with nothing returned it claims nothing either way')
  assert.doesNotMatch(returned, /deducted/i)
})

test('NTF-11 a request cancelled before it was scheduled is named as a request; a scheduled one by its instructor and time', () => {
  const pending = emailCopy('pt_request_cancelled', { client_name: 'Ana' }, BRAND)
  assert.equal(pending.subject, 'Your private session request was cancelled')
  assert.ok(!htmlToText(renderEmailBody(pending)).includes('When'), 'no empty time')
  const scheduled = readAs('pt_request_cancelled', { client_name: 'Ana', instructor_name: 'Jo', starts_at: 'Mon 9:00 am' })
  assert.match(scheduled, /With: Jo When: Mon 9:00 am/)
})

test('NTF-77 the leave request email is headed by who and when, short enough to read in a list, and gives the full dates inside', () => {
  const mail = emailCopy(
    'leave_request_submitted',
    { instructor_name: 'Jo Lim', leave_type: 'annual', dates: '18 Aug 2026 – 20 Aug 2026', short_dates: '18–20 Aug' },
    BRAND,
  )
  assert.equal(mail.subject, 'Leave request: Jo Lim, 18–20 Aug')
  assert.match(htmlToText(renderEmailBody(mail)), /Dates: 18 Aug 2026 – 20 Aug 2026/)
})

test('NTF-78 the email about a class an instructor cancelled says credits were returned, never refunded', () => {
  const said = (refunded_count: string) => emailCopy('instructor_cancel_class', { refunded_count }, BRAND).outcome
  assert.equal(said('8'), 'Credits returned to 8 members.')
  assert.equal(said('1'), 'Credits returned to 1 member.')
  assert.equal(said('0'), 'There were no credits to return.')
  assert.doesNotMatch(readAs('instructor_cancel_class', { refunded_count: '8' }), /refund/i)
})

test('the purchase receipt email names its receipt number (#387, #388)', () => {
  assert.match(readAs('purchase_receipt', { receipt_number: 'R-000123' }), /Receipt: R-000123/)
})

test('every sign-in and password email says what to do if it was not you, and how long it lasts', () => {
  for (const slug of ['sign_in_code', 'password_reset', 'staff_two_factor_code', 'staff_password_reset', 'staff_email_change_link'] as const) {
    const { note } = emailCopy(slug, {}, BRAND)
    assert.match(note!, /works once/, slug)
    assert.match(note!, /minutes|hour/, slug)
    assert.match(note!, /If you (didn't|weren't)/, slug)
  }
  for (const slug of ['client_email_changed_notice', 'staff_email_changed_notice'] as const) {
    assert.match(emailCopy(slug, {}, BRAND).note!, /contact Test Studio straight away/, slug)
  }
})

/**
 * One missed literal would put one studio's name or address in every other
 * studio's mail, and still render and still ship.
 */
test('a second studio gets its own name and links everywhere, and no trace of the first', () => {
  const second = { studio: 'Second Studio', clientUrl: 'https://app.second', portalUrl: 'https://portal.second' }
  for (const slug of SLUGS) {
    const mailed = frame(slug, second)
    const whole = `${mailed.subject}\n${mailed.html}\n${mailed.text}`
    assert.ok(!whole.includes(BRAND.studio) && !whole.includes('app.test') && !whole.includes('portal.test'), slug)
    assert.ok(mailed.html.includes('Second Studio'), `${slug}: never names its own studio`)
    assert.ok(mailed.subject.trim(), `${slug}: empty subject`)
  }
})

test("a studio's name is escaped before it reaches the HTML", () => {
  const brand = { ...BRAND, studio: '<script>x</script> & Co' }
  for (const slug of SLUGS) {
    const { html } = frame(slug, brand)
    assert.ok(!html.includes('<script>'), `${slug}: raw markup reached the body`)
    assert.ok(html.includes('&lt;script&gt;'), slug)
  }
})

test('no email reads "undefined", even with nothing supplied', () => {
  for (const slug of SLUGS) {
    const mailed = frame(slug, BRAND, {})
    assert.doesNotMatch(`${mailed.subject}${mailed.text}`, /undefined|null|NaN/, slug)
  }
  assert.ok(sampleEmails().every(s => !/\[\w+\]/.test(s.text)), 'a sample value is missing')
})

test('NTF-87 a booked class and a confirmed private session ask the member to arrive at least 10 minutes early', () => {
  for (const slug of ['class_booking_confirmed', 'pt_session_approved'] as const) {
    assert.match(readAs(slug, sampleVariables(slug)), /Please arrive at least 10 minutes early/, slug)
  }
})
