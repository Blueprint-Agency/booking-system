import assert from 'node:assert/strict'
import { test } from 'node:test'
import { cleanMessage, cleanWhatsappNumber, DEFAULT_WHATSAPP_MESSAGE, fillMessage } from './message'

test('PAY-88 a WhatsApp number is kept as digits with its country code, and one without a country code is refused', () => {
  assert.equal(cleanWhatsappNumber('+65 8000 0000'), '6580000000')
  assert.equal(cleanWhatsappNumber('65-8000-0000'), '6580000000')
  assert.equal(cleanWhatsappNumber('  '), null)
  assert.equal(cleanWhatsappNumber(null), null)
  for (const bad of ['8000 0000', 'call me', '+65 8000 0000 ext 2', '0165800000000', '1234567890123456']) {
    assert.throws(() => cleanWhatsappNumber(bad), (err: any) => err.code === 'invalid_request', bad)
  }
})

test('PAY-88 the message names what was bought, its price and the member, wherever the studio put them', () => {
  const facts = { package: '10-class pack', price: 'S$180.00', name: 'Mia $& Tan' }
  assert.equal(
    fillMessage(DEFAULT_WHATSAPP_MESSAGE, facts),
    "Hi! I've paid S$180.00 by PayNow for 10-class pack. My name is Mia $& Tan. Please confirm my payment.",
  )
  assert.equal(fillMessage('{package} {package} {other}', facts), '10-class pack 10-class pack {other}')
})

test('PAY-88 a blank or untouched message is the default, and a long one is refused', () => {
  assert.equal(cleanMessage(''), null)
  assert.equal(cleanMessage(DEFAULT_WHATSAPP_MESSAGE), null)
  assert.equal(cleanMessage(' Paid {price} '), 'Paid {price}')
  assert.throws(() => cleanMessage('x'.repeat(501)), (err: any) => err.code === 'invalid_request')
})
