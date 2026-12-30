import { test } from 'node:test'
import assert from 'node:assert/strict'
import { onlyToAllowed, type MailTransport, type OutboundMessage } from './mailer'

/** A transport that remembers who it was asked to write to. */
function recording() {
  const to: string[] = []
  const inner: MailTransport = {
    name: 'resend',
    send: async message => {
      to.push(message.to)
      return { messageId: 'sent', response: 'ok' }
    },
  }
  return { to, inner }
}

const mailTo = (to: string) => ({ to }) as OutboundMessage

test('a developer machine mails the listed addresses and nobody else', async () => {
  const { to, inner } = recording()
  const transport = onlyToAllowed(inner, 'one@studio.test, Two@Studio.test')

  assert.equal((await transport.send(mailTo('one@studio.test'))).messageId, 'sent')
  assert.equal((await transport.send(mailTo(' TWO@studio.test'))).messageId, 'sent')
  assert.equal((await transport.send(mailTo('one+member@studio.test'))).messageId, 'sent', 'a tag is the same mailbox')

  const refused = await transport.send(mailTo('member@elsewhere.test'))
  assert.equal(refused.messageId, null)
  assert.equal(refused.withheld, true)
  assert.equal((await transport.send(mailTo('one@studio.test.elsewhere.test'))).withheld, true)
  assert.deepEqual(to, ['one@studio.test', ' TWO@studio.test', 'one+member@studio.test'])
})

test('a developer machine with no list mails nobody', async () => {
  for (const blank of ['', ' , ']) {
    const { to, inner } = recording()
    assert.equal((await onlyToAllowed(inner, blank).send(mailTo('member@elsewhere.test'))).withheld, true)
    assert.equal((await onlyToAllowed(inner, blank).send(mailTo(''))).withheld, true)
    assert.deepEqual(to, [])
  }
})
