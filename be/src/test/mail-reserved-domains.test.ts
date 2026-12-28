/**
 * Mail to an address no mailbox can have is not handed to the mail provider:
 * each one would bounce, on the one sending account every studio shares.
 */
import { after, before, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { inArray } from 'drizzle-orm'
import type { MailTransport, OutboundMessage } from '../lib/mailer'
import { integrationTestsEnabled, SKIP_REASON, startTestApp, type TestApp } from './harness'

describe('mail to a reserved domain', { skip: integrationTestsEnabled ? false : SKIP_REASON }, () => {
  let harness!: TestApp
  let transport!: MailTransport
  const delivered: string[] = []

  before(async () => {
    harness = await startTestApp()
    const { withoutReservedDomains } = await import('../lib/mailer')
    transport = withoutReservedDomains({
      name: 'resend',
      async send(message) {
        delivered.push(message.to)
        return { messageId: 'sent-1', response: null }
      },
    })
  })
  after(() => harness?.close())

  const to = (address: string): OutboundMessage => ({
    from: 'noreply@studio-mail.dev',
    to: address,
    subject: 'Your booking',
    html: '<p>Booked</p>',
    kind: 'everyday',
    idempotencyKey: address,
    tags: [],
  })

  for (const address of [
    'member@example.test',
    'Member@Example.TEST',
    'member@studio.example.test',
    'no-email-12@imported.invalid',
    'member@example.com',
    'member@mail.example.org',
    'member@localhost',
  ]) {
    test(`${address} is not sent, and the caller is not failed`, async () => {
      delivered.length = 0
      const result = await transport.send(to(address))
      assert.deepEqual(delivered, [])
      assert.equal(result.messageId, null)
    })
  }

  test('NTF-83 the email log says a studio email to one was not sent, and why, and one to a real address was', async () => {
    const { useTransport } = await import('../lib/mailer')
    const { sendTemplatedEmail } = await import('../services/notifications/send')
    const { withTenant } = await import('../db')
    const { emailLog } = await import('../db/schema')
    const { one } = harness.tenants
    const run = Date.now().toString(36)
    const held = `held-${run}@imported.invalid`
    const real = `real-${run}@studio-mail.dev`
    const restore = useTransport(transport)
    try {
      const send = (email: string) =>
        withTenant(one.id, () =>
          sendTemplatedEmail({
            tenantId: one.id,
            slug: 'class_rule_cancelled',
            recipient: { email, userKind: 'client' },
            variables: { name: 'Probe' },
          }),
        )
      assert.equal(await send(held), false, 'the caller is told it did not go')
      assert.equal(await send(real), true)
    } finally {
      restore()
    }
    const rows = await harness.db
      .select()
      .from(emailLog)
      .where(inArray(emailLog.recipientEmail, [held, real]))
    const heldRow = rows.find(r => r.recipientEmail === held)!
    assert.equal(heldRow.status, 'skipped')
    assert.equal(heldRow.sentAt, null)
    assert.match(heldRow.smtpResponse ?? '', /reserved domain/)
    const realRow = rows.find(r => r.recipientEmail === real)!
    assert.equal(realRow.status, 'sent')
    assert.ok(realRow.sentAt)
    await harness.db.delete(emailLog).where(inArray(emailLog.recipientEmail, [held, real]))
  })

  for (const address of ['member@gmail.com', 'member@myexample.com', 'member@test.sg', 'test@invalid.co']) {
    test(`${address} is sent`, async () => {
      delivered.length = 0
      const result = await transport.send(to(address))
      assert.deepEqual(delivered, [address])
      assert.equal(result.messageId, 'sent-1')
    })
  }
})
