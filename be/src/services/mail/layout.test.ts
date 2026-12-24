import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  EMAIL_COLORS,
  EMAIL_LAYOUT_MARKER,
  emailButton,
  emailDetails,
  htmlToText,
  renderEmail,
} from './layout'
import { SAMPLE_STUDIO, sampleEmails } from './samples'
import { TEMPLATE_VARIABLES } from '../notifications/variables'
import { frameStudioEmail } from '../notifications/frame'

const SAMPLES = sampleEmails()

test('every email the platform sends is sampled — each template slug and the super portal pair', () => {
  const slugs = new Set(SAMPLES.map(s => s.slug))
  for (const slug of Object.keys(TEMPLATE_VARIABLES)) assert.ok(slugs.has(slug), `${slug}: not rendered`)
  assert.ok(slugs.has('platform_two_factor_code'))
  assert.ok(slugs.has('platform_password_reset'))
})

test('a studio logo replaces the initials in the header; a non-http value is ignored, never echoed', () => {
  const withLogo = renderEmail({ brandName: 'Logo Studio', logoUrl: 'https://cdn.example.test/logo.png?a=1&b=2', bodyHtml: '<p>hi</p>', reason: 'r' })
  assert.match(withLogo.html, /<img src="https:\/\/cdn\.example\.test\/logo\.png\?a=1&amp;b=2" alt="" height="28"/)
  assert.ok(!withLogo.html.includes('>LS</td>'), 'no initials beside the logo')
  assert.ok(withLogo.html.includes('Logo Studio'), 'the name is still in the header')
  assert.ok(!withLogo.text.includes('logo.png'), 'the logo is not in the text part')

  for (const bad of ['javascript:alert(1)', '/relative/logo.png', 'https://x.test/a"onerror="x', '  ', 'https://x.test/logo.svg?v=2']) {
    const { html } = renderEmail({ brandName: 'Logo Studio', logoUrl: bad, bodyHtml: '<p>hi</p>', reason: 'r' })
    assert.ok(!html.includes('<img'), `${bad}: rendered as a logo`)
    assert.ok(html.includes('>LS</td>'), `${bad}: the initials are gone`)
  }
})

test('what staff did to a booking or a payment is stated, with what came back', () => {
  const bySlug = new Map(SAMPLES.map(s => [s.slug, s]))
  assert.match(bySlug.get('booking_cancelled_by_studio')!.text, /has cancelled your booking\. The class still runs/)
  assert.match(bySlug.get('booking_cancelled_by_studio')!.text, /1 credit has been returned to your package\./)
  assert.match(bySlug.get('class_changed')!.text, /New time: Mon, 5 Oct, 8:00\sam/)
  assert.match(bySlug.get('class_changed')!.text, /Was: Mon, 5 Oct, 7:00\sam/)
  assert.doesNotMatch(bySlug.get('class_changed')!.text, /New place/, 'the place did not move')
  assert.match(bySlug.get('paynow_payment_rejected')!.text, /Reason: No transfer for this amount/)
  assert.match(bySlug.get('client_email_changed_notice')!.text, /New email: alex\.new@example\.test/)
  for (const s of SAMPLES) assert.ok(!/!(\s|$)/.test(s.text.replace(/<b>|<\/b>/g, '')), `${s.slug}: an exclamation mark`)
})

test('every email renders through the shared layout, in the blue palette', () => {
  for (const s of SAMPLES) {
    assert.ok(s.html.includes(EMAIL_LAYOUT_MARKER), `${s.slug}: not rendered through the layout`)
    assert.ok(s.html.startsWith('<!DOCTYPE html>'), `${s.slug}: not a whole document`)
    assert.ok(s.html.includes(EMAIL_COLORS.primary), `${s.slug}: missing the brand colour`)
    assert.ok(s.html.includes('max-width:600px'), `${s.slug}: not width-capped`)
    assert.ok(s.html.includes('mso-hide:all'), `${s.slug}: no hidden preheader`)
    assert.ok(!/\{\{\w+\}\}/.test(s.html), `${s.slug}: an unrendered placeholder`)
  }
})

test('names, studio names and values are escaped in the HTML', () => {
  for (const s of SAMPLES) {
    assert.ok(!s.html.includes('<b>Studio</b>'), `${s.slug}: raw markup from the studio name`)
    assert.ok(!s.html.includes("<O'Neill>"), `${s.slug}: raw markup from a person's name`)
    if (s.audience !== 'platform') {
      assert.ok(s.html.includes('Sample &lt;b&gt;Studio&lt;/b&gt; &amp; Co'), `${s.slug}: studio name not in the header`)
    }
  }
})

test('every email has a plain-text fallback that reads as text', () => {
  for (const s of SAMPLES) {
    assert.ok(s.text.length > 80, `${s.slug}: text fallback is empty`)
    assert.ok(!/<[a-z][^>]*>/i.test(s.text.replace(/<O'Neill>|<b>|<\/b>/g, '')), `${s.slug}: markup in the text`)
    assert.ok(!/&(amp|lt|gt|quot|#\d+);/.test(s.text), `${s.slug}: entities in the text`)
    assert.ok(!/\{\{\w+\}\}/.test(s.text), `${s.slug}: an unrendered placeholder in the text`)
    if (s.audience !== 'platform') assert.ok(s.text.startsWith(SAMPLE_STUDIO), `${s.slug}: text not headed by the studio`)
  }
})

test('every link in the HTML survives into the text fallback', () => {
  for (const s of SAMPLES) {
    for (const [, href] of s.html.matchAll(/href="([^"]+)"/g)) {
      const url = href!.replace(/&amp;/g, '&')
      assert.ok(s.text.includes(url), `${s.slug}: ${url} missing from the text`)
    }
  }
})

test('the footer says why the recipient got it, per audience', () => {
  const bySlug = new Map(SAMPLES.map(s => [s.slug, s]))
  assert.match(bySlug.get('class_booking_confirmed')!.text, /you have an account with/)
  assert.match(bySlug.get('leave_approved')!.text, /you're on the .* team/)
  assert.match(bySlug.get('admin_invite')!.text, /invited this address/)
  assert.match(bySlug.get('platform_password_reset')!.text, /super portal account/)
})

test('a one-time code sits alone in its element, where the sign-in tests read it', () => {
  for (const slug of ['sign_in_code', 'staff_two_factor_code', 'platform_two_factor_code']) {
    const s = SAMPLES.find(e => e.slug === slug)!
    assert.match(s.html, />482915</, slug)
  }
})

test('the preheader skips the greeting and carries no URL', () => {
  const s = SAMPLES.find(e => e.slug === 'staff_password_reset')!
  const preheader = s.html.match(/mso-hide:all[^>]*>([^<&]*)/)![1]!
  assert.ok(preheader.length > 20)
  assert.ok(!/^Hi\b/.test(preheader), preheader)
  assert.ok(!preheader.includes('https://'), preheader)
})

test('NTF-71 every email has the one structure: a heading, a greeting, at most one short line before the details, and one button', () => {
  const CODES = new Set(['sign_in_code', 'staff_two_factor_code', 'platform_two_factor_code'])
  const NOTICES = new Set(['client_email_changed_notice', 'staff_email_changed_notice'])
  // The one place a second link is needed: the button cannot serve both.
  const TWO_LINKS = new Set(['workshop_purchase_confirmed', 'trial_pass_purchase_confirmed'])
  for (const s of SAMPLES) {
    const card = s.html.slice(s.html.indexOf('<h1'), s.html.lastIndexOf('class="email-pad"'))
    assert.equal(card.split('<h1').length, 2, `${s.slug}: one heading`)
    const text = htmlToText(card)
    assert.match(text.split(/\n+/)[1]!, /^Hi\b.*,$/, `${s.slug}: greeted after the heading`)

    const buttons = card.split('display:inline-block;padding:13px 26px').length - 1
    const links = card.split('<a href').length - 1
    // A code is typed, and a notice that an address changed asks for nothing: neither has anywhere to go.
    const expected = CODES.has(s.slug) || NOTICES.has(s.slug) ? 0 : 1
    assert.equal(buttons, expected, `${s.slug}: ${buttons} buttons`)
    assert.equal(links, expected + (TWO_LINKS.has(s.slug) ? 1 : 0), `${s.slug}: ${links} links`)

    const details = card.indexOf('data-text="label"')
    const before = card.slice(0, details < 0 ? card.length : details)
    if (details >= 0) assert.ok(before.split('<p').length - 1 <= 2, `${s.slug}: more than a greeting and one line above the details`)
    assert.ok(!s.html.includes('→'), `${s.slug}: an arrow link`)
  }
})

test('NTF-71 no email apologises, pads or shouts', () => {
  for (const s of SAMPLES) {
    assert.doesNotMatch(s.text, /\bsorry\b|heads-up|change of plan|people plan around|when you book one yourself|paste this into/i, s.slug)
  }
})

test('NTF-70 every date and time in an email is in the one format', () => {
  for (const s of SAMPLES) {
    const words = `${s.subject}\n${s.text}`
    assert.doesNotMatch(words, /\d ?(AM|PM)\b/, `${s.slug}: capitals`)
    for (const [time] of words.matchAll(/\d{1,2}:\d{2}.{0,3}/g)) assert.match(time, /^\d{1,2}:\d{2}\s[ap]m$/, `${s.slug}: ${time}`)
  }
})

test('subjects are plain text — a name with an apostrophe is not an entity', () => {
  const mailed = frameStudioEmail({
    slug: 'instructor_cancel_class',
    recipientKind: 'staff',
    brand: { studio: 'S', clientUrl: 'https://a.test', portalUrl: 'https://p.test' },
    variables: { instructor_name: "O'Neill & Co", class_name: 'Flow' },
  })
  assert.equal(mailed.subject, "O'Neill & Co cancelled Flow")
})

test('helpers: details read as "Label: value" and a button as "Label: url" in text', () => {
  const text = htmlToText(emailDetails([['Class', 'Flow']]) + emailButton('https://a.test/?x=1&amp;y=2', 'Go'))
  assert.match(text, /Class: Flow/)
  assert.match(text, /Go: https:\/\/a\.test\/\?x=1&y=2/)
  const { html } = renderEmail({ brandName: '<x>', bodyHtml: '<p>hi</p>', reason: 'r <y>' })
  assert.ok(!html.includes('<x>') && !html.includes('<y>'))
})
