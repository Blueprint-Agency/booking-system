import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, describe, test } from 'node:test'
import { and, eq } from 'drizzle-orm'
import { integrationTestsEnabled, SKIP_REASON, startTestApp, type TestApp } from './harness'
import type { MailReporter, ResendClient, ResendPayload, ResendResponse } from '../lib/send-gate'

/**
 * `sendTemplatedEmail` through the Resend transport and its send gate, with a
 * scripted fake standing in for Resend — the pacing and retry rules themselves
 * are pinned in `lib/send-gate.test.ts`; this is what a studio's message looks
 * like when it reaches the gate, and what `email_log` says afterwards.
 */
describe('mail through the send gate', { skip: integrationTestsEnabled ? false : SKIP_REASON }, () => {
  let harness!: TestApp
  let schema!: typeof import('../db/schema')
  let mailer!: typeof import('../lib/mailer')
  let send!: typeof import('../services/notifications/send')
  let withTenant!: typeof import('../db')['withTenant']
  let db!: typeof import('../db')['db']

  const run = Date.now().toString(36)
  const at = (name: string) => `${name}-${run}@send-gate.test`

  const calls: { payload: ResendPayload; idempotencyKey: string }[] = []
  const script: ResendResponse[] = []
  const alerts: string[] = []
  let restore: () => void = () => {}

  const client: ResendClient = {
    async send(payload, options) {
      calls.push({ payload, idempotencyKey: options.idempotencyKey })
      return script.shift() ?? { data: { id: `fake-${calls.length}` }, error: null, headers: {} }
    },
  }
  const reporter: MailReporter = {
    warn: () => {},
    alert: code => alerts.push(code),
    usage: () => {},
  }

  const logRow = async (tenantId: string, email: string) => {
    const [row] = await harness.db
      .select()
      .from(schema.emailLog)
      .where(and(eq(schema.emailLog.tenantId, tenantId), eq(schema.emailLog.recipientEmail, email)))
    return row
  }

  before(async () => {
    harness = await startTestApp()
    schema = await import('../db/schema')
    mailer = await import('../lib/mailer')
    send = await import('../services/notifications/send')
    ;({ withTenant, db } = await import('../db'))
    restore = mailer.useTransport(mailer.createResendTransport(client, { report: reporter }))
  })

  after(async () => {
    restore()
    await harness?.close()
  })

  test("a studio's message leaves on noreply@ wearing the studio's name, tagged and keyed by its log row", async () => {
    const { one } = harness.tenants
    const email = at('member')
    await withTenant(one.id, () =>
      send.sendTemplatedEmail({
        tenantId: one.id,
        slug: 'class_rule_cancelled',
        recipient: { email, userKind: 'client' },
        variables: { name: 'Probe' },
      }),
    )

    const identity = await withTenant(one.id, async () => {
      const { tenantMailIdentity } = await import('../services/tenants/mail-identity')
      return tenantMailIdentity(one.id)
    })
    const call = calls.find(c => c.payload.to === email)!
    assert.equal(call.payload.from, `"${identity.fromName}" <noreply@reservetoday.app>`)
    assert.notEqual(identity.fromName, 'ReserveToday', "the studio's own name, not the platform's")

    const row = await logRow(one.id, email)
    assert.equal(row?.status, 'sent')
    assert.equal(call.idempotencyKey, row!.id)
    assert.deepEqual(call.payload.tags, [
      { name: 'kind', value: 'everyday' },
      { name: 'template', value: 'class_rule_cancelled' },
      { name: 'tenant', value: one.id },
    ])
  })

  test("NTF-27 a studio's message to its staff leaves wearing the platform's name, its words and Reply-To still the studio's", async () => {
    const { one } = harness.tenants
    const email = at('staff')
    await withTenant(one.id, () =>
      send.sendTemplatedEmail({
        tenantId: one.id,
        slug: 'checkin_nag',
        recipient: { email, userKind: 'staff' },
        variables: { session_label: 'Probe' },
      }),
    )

    const identity = await withTenant(one.id, async () => {
      const { tenantMailIdentity } = await import('../services/tenants/mail-identity')
      return tenantMailIdentity(one.id)
    })
    const call = calls.find(c => c.payload.to === email)
    assert.ok(call, `no message reached the gate for ${email}`)
    assert.equal(call.payload.from, '"ReserveToday" <noreply@reservetoday.app>')
    assert.equal(call.payload.replyTo ?? null, identity.replyTo, "replies still reach the studio's Reply-To")
    assert.ok(call.payload.html.includes(identity.fromName), 'the email itself still names the studio')
    assert.equal((await logRow(one.id, email))?.status, 'sent')
  })

  test('a sign-in code is tagged as credential mail', async () => {
    const { two } = harness.tenants
    const email = at('code')
    await withTenant(two.id, () =>
      send.sendTemplatedEmail({
        tenantId: two.id,
        slug: 'sign_in_code',
        recipient: { email, userKind: 'client' },
        variables: { code: '123456' },
        secretVariables: ['code'],
      }),
    )
    const call = calls.find(c => c.payload.to === email)!
    assert.deepEqual(call.payload.tags.find(t => t.name === 'kind'), { name: 'kind', value: 'credential' })
    assert.deepEqual(call.payload.tags.find(t => t.name === 'tenant'), { name: 'tenant', value: two.id })
  })

  test('a quota refusal is not retried, files the send as failed and raises the quota alert', async () => {
    const { one } = harness.tenants
    const email = at('quota')
    script.push({
      data: null,
      error: { name: 'daily_quota_exceeded', message: 'You have reached your daily email sending quota.', statusCode: 429 },
      headers: { 'retry-after': '1' },
    })
    await withTenant(one.id, () =>
      send.sendTemplatedEmail({
        tenantId: one.id,
        slug: 'class_rule_cancelled',
        recipient: { email, userKind: 'client' },
        variables: { name: 'Probe' },
      }),
    )

    assert.equal(calls.filter(c => c.payload.to === email).length, 1, 'tried once')
    const row = await logRow(one.id, email)
    assert.equal(row?.status, 'failed')
    assert.match(row!.error ?? '', /daily_quota_exceeded/)
    assert.deepEqual(alerts, ['mail_quota_exhausted'])
  })

  test('NTF-82 a failed send is reported by its email_log row and the recipient’s id, never by their address', async () => {
    const { one } = harness.tenants
    const email = at('unlogged')
    const userId = randomUUID()
    script.push({ data: null, error: { name: 'validation_error', message: 'Refused.', statusCode: 422 }, headers: {} })
    harness.logs.clear()
    await withTenant(one.id, () =>
      send.sendTemplatedEmail({
        tenantId: one.id,
        slug: 'class_rule_cancelled',
        recipient: { email, userId, userKind: 'client' },
        variables: { name: 'Probe' },
      }),
    )

    const lines = harness.logs.lines()
    const reported = lines.find(l => l.msg === 'email send failed')
    assert.ok(reported, 'the failure is reported')
    assert.equal(reported.recipientId, userId)
    assert.equal(reported.emailLogId, (await logRow(one.id, email))?.id)
    assert.ok(!JSON.stringify(lines).includes(email), 'no line carries the address')
  })

  test("today's count reads every tenant's sent mail", async () => {
    const { one, two } = harness.tenants
    const count = () =>
      withTenant(one.id, async () => {
        const { sql } = await import('drizzle-orm')
        const rows = (await db.execute(sql`SELECT public.email_log_sent_today() AS sent`)) as unknown as { sent: number }[]
        return Number(rows[0]!.sent)
      })

    const before = await count()
    for (const tenant of [one, two]) {
      await harness.db.insert(schema.emailLog).values({
        tenantId: tenant.id,
        templateSlug: 'welcome',
        recipientEmail: at(`counted-${tenant.slug}`),
        recipientUserKind: 'client',
        subjectRendered: 's',
        bodyRendered: 'b',
        status: 'sent',
        sentAt: new Date(),
      })
    }
    assert.equal(await count(), before + 2, "the other studio's mail counts too")

    // Resend's webhook moves a sent row on to its outcome; the slot stays used.
    await harness.db.insert(schema.emailLog).values({
      tenantId: one.id,
      templateSlug: 'welcome',
      recipientEmail: at('counted-delivered'),
      recipientUserKind: 'client',
      subjectRendered: 's',
      bodyRendered: 'b',
      status: 'delivered',
      sentAt: new Date(),
      outcomeAt: new Date(),
    })
    assert.equal(await count(), before + 3, 'delivered mail still counts')
  })

  test("NTF-86 today's count includes the ClassPass emails received at every studio, and none from before today", async () => {
    const { one, two } = harness.tenants
    const count = () =>
      withTenant(one.id, async () => {
        const { sql } = await import('drizzle-orm')
        const rows = (await db.execute(sql`SELECT public.email_log_sent_today() AS sent`)) as unknown as { sent: number }[]
        return Number(rows[0]!.sent)
      })
    const received = (tenantId: string, receivedAt: Date) => ({
      tenantId,
      receivedAt,
      messageId: `<${randomUUID()}@send-gate.test>`,
      fromAddress: at('classpass'),
      subject: 's',
      kind: 'other' as const,
      outcome: 'ignored' as const,
    })

    const before = await count()
    const inserted = await harness.db
      .insert(schema.classpassInboundEmails)
      .values([
        received(one.id, new Date()),
        received(two.id, new Date()),
        received(one.id, new Date(Date.now() - 48 * 60 * 60 * 1000)),
      ])
      .returning({ id: schema.classpassInboundEmails.id })
    try {
      assert.equal(await count(), before + 2)
    } finally {
      const { inArray } = await import('drizzle-orm')
      await harness.db.delete(schema.classpassInboundEmails).where(inArray(schema.classpassInboundEmails.id, inserted.map(r => r.id)))
    }
  })
})
