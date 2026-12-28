import assert from 'node:assert/strict'
import { test } from 'node:test'
import { classPassEmail, classPassRoster, newReservationId } from '../../test/classpass-email'
import { MAX_BODY_CHARS, parseClassPassBooking, textPieces } from './parse'
import { senderOf } from './receive'

/** Reading a ClassPass email. The CPS rows of `docs/md/test-scenarios.md`. */

test('CPS-166 a From names its sender only when it holds exactly one address and no angle bracket in the name', () => {
  for (const [header, address] of [
    ['ClassPass <noreply@info.classpass.com>', 'noreply@info.classpass.com'],
    ['"ClassPass, Inc." <NoReply@info.classpass.com>', 'noreply@info.classpass.com'],
    ['  noreply@info.classpass.com ', 'noreply@info.classpass.com'],
    ['<noreply@info.classpass.com>', 'noreply@info.classpass.com'],
    ['Gmail Team <forwarding-noreply@google.com>', 'forwarding-noreply@google.com'],
    ['ClassPass\r\n <noreply@info.classpass.com>', 'noreply@info.classpass.com'],
  ] as const) {
    assert.equal(senderOf(header), address, header)
  }
  for (const header of [
    '"<noreply@info.classpass.com>" <someone@example.test>',
    'ClassPass <noreply@info.classpass.com> <someone@example.test>',
    '<noreply@info.classpass.com>, someone@example.test',
    'someone@example.test, ClassPass <noreply@info.classpass.com>',
    'noreply@info.classpass.com, someone@example.test',
    'someone@example.test <noreply@info.classpass.com>',
    'noreply@info.classpass.com (someone@example.test)',
    'Team: <noreply@info.classpass.com>;',
    'ClassPass > <noreply@info.classpass.com>',
    'ClassPass <noreply@info.classpass.com',
    'ClassPass',
    '',
  ]) {
    assert.equal(senderOf(header), null, header)
  }
})

test('CPS-167 the visible text of an email is what stands between its tags, whatever the tags look like', () => {
  const pieces = (html: string) => textPieces({ html, text: null })
  assert.deepEqual(pieces('<html><head><title>No</title></head><body><p>One</p><b class="x">Two</b> three</body></html>'), ['One', 'Two', 'three'])
  assert.deepEqual(pieces('a<STYLE type="x">p{}</STYLE>b<script>x < y</script>c'), ['a', 'b', 'c'])
  assert.deepEqual(pieces('<header>Kept</header>'), ['Kept'], 'a tag that only begins like head')
  assert.deepEqual(pieces('1 &lt; 2 &amp; 3'), ['1 < 2 & 3'])
  assert.deepEqual(pieces('left <b>open'), ['left', 'open'])
  assert.deepEqual(pieces('tail < not a tag'), ['tail < not a tag'], 'a bracket nothing closes is text')
})

test('CPS-167 a booking in either layout, and one with an avatar, reads field for field', () => {
  const reservationId = newReservationId()
  const expected = {
    reservationId,
    className: 'Yoga Stretch',
    locationName: 'Northwind - Harbour',
    localDate: '2026-09-18',
    localTime: '13:30',
    memberName: 'Placeholder Member',
    memberEmail: 'member@classpass-member.test',
  }
  for (const email of [
    classPassEmail({ reservationId }),
    classPassEmail({ reservationId, avatar: true }),
    classPassEmail({ reservationId, layout: '2025-text' }),
  ]) {
    assert.deepEqual(parseClassPassBooking(email), expected)
  }
  const roster = classPassRoster({ html: true, classes: [{ className: 'YOGA', time: '01:30pm', day: 'Fri, Sep 18', members: ['A Member'] }] })
  assert.ok(textPieces(roster).includes('A Member'))
})

test('CPS-167 an email far longer than ClassPass sends is read up to the limit, in time that grows with its length', () => {
  const kept = '<p>Reservation ID</p>'
  const bodies = ['<', '<script>', '<style ', '</', '&#', '<!--'].map(piece => kept + piece.repeat(3_000_000 / piece.length))
  const started = performance.now()
  for (const html of bodies) assert.equal(textPieces({ html, text: null })[0], 'Reservation ID')
  assert.ok(performance.now() - started < 5_000, 'six three-megabyte bodies are read within five seconds')

  const beyond = 'x'.repeat(MAX_BODY_CHARS) + '\nlate'
  assert.ok(!textPieces({ html: null, text: beyond }).includes('late'))
  assert.ok(!textPieces({ html: beyond, text: null }).includes('late'))
})
