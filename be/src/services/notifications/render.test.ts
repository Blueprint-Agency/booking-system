import assert from 'node:assert/strict'
import { test } from 'node:test'
import { htmlToText } from '../mail/layout'
import { renderEmailBody } from './render'

test('NTF-21 a value the sender does not supply leaves no gap: its row or sentence is not drawn', () => {
  const html = renderEmailBody({
    subject: 'x',
    heading: 'Your class is booked',
    name: 'Ana',
    line: '',
    details: [
      ['Class', 'Flow'],
      ['Where', ''],
    ],
    outcome: ' ',
    button: { label: 'Open', url: '' },
  })
  assert.equal(htmlToText(html), 'Your class is booked\n\nHi Ana,\n\nClass: Flow')
})

test('every value is escaped', () => {
  const hostile = `<b>O'Neill & co</b>`
  const html = renderEmailBody({
    subject: hostile,
    heading: hostile,
    name: hostile,
    line: hostile,
    code: hostile,
    details: [[hostile, hostile]],
    outcome: hostile,
    button: { label: hostile, url: `https://a.test/?x="><b>` },
    link: { label: hostile, url: 'https://a.test/' },
    note: hostile,
  })
  assert.ok(!html.includes('<b>'), html)
  assert.equal(html.split('&lt;b&gt;O&#39;Neill &amp; co&lt;/b&gt;').length - 1, 10)
})

test('NTF-71 the slots are drawn in one order, whatever order the copy names them in', () => {
  const text = htmlToText(
    renderEmailBody({
      note: 'note',
      link: { label: 'second', url: 'https://a.test/2' },
      button: { label: 'button', url: 'https://a.test/1' },
      outcome: 'outcome',
      details: [['label', 'value']],
      code: '123456',
      line: 'line',
      heading: 'heading',
      subject: 'subject',
    }),
  )
  assert.deepEqual(text.split(/\n+/), [
    'heading',
    'Hi,',
    'line',
    '123456',
    'label: value',
    'outcome',
    'button: https://a.test/1',
    'second: https://a.test/2',
    'note',
  ])
})
