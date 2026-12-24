import assert from 'node:assert/strict'
import { test } from 'node:test'
import { emailDay, emailWhen } from './email-dates'

/** ICU writes a narrow no-break space before am and pm in some builds. */
const plain = (s: string) => s.replace(/[\u202f\u00a0]/g, ' ')

test('NTF-70 an email writes a time as the member app does, on the studio\'s clock', () => {
  const at = new Date('2026-06-11T20:00:00Z')
  assert.equal(plain(emailWhen('Asia/Singapore').format(at)), 'Fri, 12 Jun, 4:00 am')
  assert.equal(plain(emailWhen('Australia/Sydney').format(at)), 'Fri, 12 Jun, 6:00 am')
  assert.equal(plain(emailWhen('Asia/Singapore').format(new Date('2026-06-12T04:30:00Z'))), 'Fri, 12 Jun, 12:30 pm')
})

test('NTF-70 a day that can be months out names its year', () => {
  assert.equal(plain(emailDay('Asia/Singapore').format(new Date('2026-11-24T04:00:00Z'))), 'Tue, 24 Nov 2026')
})
