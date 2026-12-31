import { Resend } from 'resend'
import { sql } from 'drizzle-orm'
import { env } from '../env'
import { db } from '../db'
import { logger, reportError } from '../shared/logger'
import { outbound } from './outbound'
import {
  createSendGate,
  type MailKind,
  type MailReporter,
  type MailTag,
  type ResendClient,
  type SendGate,
  type SendGateDeps,
} from './send-gate'

export type { MailKind } from './send-gate'

/**
 * Outbound mail leaves through Resend's HTTP API — no SMTP, no credentials
 * beyond `RESEND_API_KEY`, and every call through the one send gate in
 * `./send-gate.ts`.
 *
 * The platform's half of the identity is fixed, so it is code, not env: one
 * envelope address in the domain verified on Resend, for members and staff
 * alike, and the platform's name for mail no studio speaks for. SPF, DKIM and
 * DMARC pass on that address; what a recipient actually reads is the studio's
 * name and its Reply-To.
 *
 * The *tenant's* half of the identity is not here. One sender serves every
 * studio, and each studio's mail wears its own display name and `Reply-To` —
 * see docs/md/mail-identity.md and services/tenants/mail-identity.ts.
 */
import { PLATFORM_MAIL_FROM_EMAIL, PLATFORM_MAIL_FROM_NAME } from './mailer-identity'
export { PLATFORM_MAIL_FROM_NAME }

/**
 * The one place a message's kind is decided. Credential mail is what someone
 * is waiting on to get in; it takes the next slot at the gate. The kind sets
 * queue priority and a tag, never the address.
 */
const CREDENTIAL_SLUGS: ReadonlySet<string> = new Set([
  'sign_in_code',
  'staff_two_factor_code',
  'staff_password_reset',
  'staff_email_change_link',
  'platform_two_factor_code',
  'platform_password_reset',
])

function mailKind(slug: string): MailKind {
  return CREDENTIAL_SLUGS.has(slug) ? 'credential' : 'everyday'
}

/** A file sent with a message — a Receipt PDF, for one. */
export interface MailAttachment {
  /** What the recipient's mail client names the file. */
  filename: string
  contentType: string
  /** The file itself, byte for byte. */
  content: Buffer
}

interface SendMailInput {
  to: string
  subject: string
  /** Rendered through the shared design — `services/mail/layout.ts`. */
  html: string
  /** The plain-text alternative the same render produced. */
  text: string
  /** The template slug — or the super portal's own — which decides the kind. */
  slug: string
  /** Null for super portal mail, which no studio sends. */
  tenantId: string | null
  /**
   * Stable for this one message: the `email_log` row id, or a generated one
   * for super portal mail. Resend drops a repeat for 24 hours.
   */
  idempotencyKey: string
  /** The studio's name, shown in the recipient's inbox before the address. */
  fromName?: string
  /** The studio's own address, so a reply reaches the studio and not the platform. */
  replyTo?: string | null
  /** Files to send with the message. None, when absent or empty. */
  attachments?: readonly MailAttachment[]
}

export interface SendMailResult {
  messageId: string | null
  response: string | null
  /** Set when the message was held back on purpose and nobody was sent it; `response` says why. */
  withheld?: true
}

/** A fully-formed message, ready for whichever transport is live. */
export interface OutboundMessage {
  from: string
  to: string
  subject: string
  html: string
  text?: string
  replyTo?: string
  /** Present only when the message carries at least one file. */
  attachments?: MailAttachment[]
  kind: MailKind
  idempotencyKey: string
  tags: MailTag[]
}

export interface MailTransport {
  /** `resend` delivers; `null` renders and discards. Asserted on under test. */
  readonly name: 'resend' | 'null'
  send(message: OutboundMessage): Promise<SendMailResult>
}

/**
 * Under test, no transport at all: the message is accepted and dropped. `.env`
 * holds a live API key and the harness cannot know a fake key from a real one,
 * so the guard has to sit here, on the mode, not on the credentials. Before it,
 * every test that sent a templated email sent it for real — to an
 * `@example.test` address — and each one bounced into the platform inbox.
 */
const nullTransport: MailTransport = {
  name: 'null',
  async send(message) {
    discardedMail.push(message)
    if (discardedMail.length > DISCARDED_MAIL_KEPT) discardedMail.shift()
    return { messageId: `null-${Date.now()}`, response: 'discarded (NODE_ENV=test)' }
  },
}

/**
 * The last few messages the null transport dropped, newest last — so a test
 * can read what was "sent". The sign-in code tests need it: a one-time code is
 * stored hashed and redacted from `email_log`, so the rendered message is the
 * only place the code exists. Empty outside tests, where nothing is discarded.
 */
export const discardedMail: OutboundMessage[] = []
const DISCARDED_MAIL_KEPT = 50

/**
 * What today's quota has been spent on since midnight UTC, across every tenant:
 * mail sent, and ClassPass mail received, which Resend counts the same. Super
 * portal mail and the other deployment's are not in it, so Resend's own count
 * can be a little higher. Through migration 0165's function, because Row-Level
 * Security shows the application role one tenant's rows at most.
 */
async function usedTodayAcrossTenants(): Promise<number> {
  // In its own savepoint: this runs inside the caller's Tenant transaction, and
  // a failed count must not abort the transaction the `email_log` update and
  // the business action still need.
  return db.transaction(async tx => {
    const rows = (await tx.execute(sql`SELECT public.email_log_sent_today() AS sent`)) as unknown as {
      sent: number
    }[]
    return Number(rows[0]?.sent ?? 0)
  })
}

const loggingReporter: MailReporter = {
  warn: (code, context) => logger.warn({ code, ...context }, `mail: ${code}`),
  alert: (code, err, context) => reportError(err, `mail: ${code}`, { code, ...context }),
  usage: context => logger.info(context, 'mail: resend usage'),
}

/**
 * Resend behind the send gate. Takes the client so a test can hand it a
 * scripted fake; everything else defaults to the real clock, logger and count.
 */
export function createResendTransport(
  client: ResendClient,
  options: Partial<Omit<SendGateDeps, 'client'>> = {},
): MailTransport {
  const gate: SendGate = createSendGate({
    client,
    report: loggingReporter,
    usedToday: usedTodayAcrossTenants,
    ...options,
  })
  return {
    name: 'resend',
    send: ({ kind, idempotencyKey, attachments, ...payload }) =>
      gate.send({
        kind,
        idempotencyKey,
        payload: {
          ...payload,
          // Base64, not the Buffer: the SDK puts `content` into a JSON body
          // as it is, and a Buffer serialises there as an array of numbers.
          ...(attachments?.length
            ? {
                attachments: attachments.map(({ filename, contentType, content }) => ({
                  filename,
                  contentType,
                  content: content.toString('base64'),
                })),
              }
            : {}),
        },
      }),
  }
}

/**
 * The Resend call itself, under the outbound deadline. Below the gate and with
 * no retry of its own: a timeout throws, the gate reads it as a network failure,
 * and the gate's backoff decides whether to go again.
 */
function resendClient(apiKey: string): ResendClient {
  const resend = new Resend(apiKey)
  return {
    send: (payload, options) => outbound('resend', 'emails.send', () => resend.emails.send(payload, options)),
  }
}

/**
 * Domains reserved so that no mailbox can exist there (RFC 2606, RFC 6761):
 * placeholders for people imported with no email, and invented members.
 */
const RESERVED_DOMAIN = /[@.](?:test|invalid|example|localhost|example\.(?:com|net|org))$/i

/**
 * `inner`, without the mail nobody can receive. Every such message bounces, and
 * bounces count against the one sending account every studio shares.
 */
export function withoutReservedDomains(inner: MailTransport): MailTransport {
  return {
    name: inner.name,
    async send(message) {
      if (!RESERVED_DOMAIN.test(message.to.trim())) return inner.send(message)
      return { messageId: null, response: 'not sent: the address is on a reserved domain', withheld: true }
    },
  }
}

/** `Person+tag@Gmail.com` → `person@gmail.com`: a tagged address is the same mailbox. */
const mailbox = (address: string) => address.trim().toLowerCase().replace(/\+[^@]*(?=@)/, '')

/**
 * `inner`, sending to the mailboxes on `allowed` (comma-separated) and nobody
 * else; an empty list sends to nobody. What a developer's machine sends
 * through: its database may be a copy of a real studio's, whose members the
 * scheduled jobs would otherwise write to.
 */
export function onlyToAllowed(inner: MailTransport, allowed: string): MailTransport {
  const mailboxes = new Set(allowed.split(',').map(mailbox).filter(Boolean))
  return {
    name: inner.name,
    async send(message) {
      if (mailboxes.has(mailbox(message.to))) return inner.send(message)
      // Super portal mail has no `email_log` row, so this line is its only trace.
      logger.warn(
        { code: 'mail_not_on_allowlist', idempotencyKey: message.idempotencyKey },
        'mail: not sent, the address is not on DEV_MAIL_ALLOWLIST',
      )
      return { messageId: null, response: 'not sent: the address is not on DEV_MAIL_ALLOWLIST', withheld: true }
    },
  }
}

/** The transport a running server sends through, by environment. */
function liveTransport(): MailTransport {
  const resend = withoutReservedDomains(createResendTransport(resendClient(env.RESEND_API_KEY)))
  return env.APP_ENV === 'development' ? onlyToAllowed(resend, env.DEV_MAIL_ALLOWLIST) : resend
}

export let transport: MailTransport = env.NODE_ENV === 'test' ? nullTransport : liveTransport()

/** Swap the live transport — for tests. Returns the undo. */
export function useTransport(next: MailTransport): () => void {
  const previous = transport
  transport = next
  return () => {
    transport = previous
  }
}

/**
 * A display name safe to put in a `From` header.
 *
 * A name is tenant-supplied text, and a `"` or a newline in it would break the
 * header apart — a CRLF there is header injection, not a formatting bug. So the
 * name is quoted, and everything that could end the quoted string is removed.
 */
function fromHeader(name: string, email: string): string {
  const safe = name.replace(/[\r\n"\\]/g, ' ').trim()
  return safe ? `"${safe}" <${email}>` : email
}

/** Resend accepts only ASCII letters, digits, `_` and `-` in a tag. */
const tagValue = (value: string) => value.replace(/[^A-Za-z0-9_-]/g, '_')

/**
 * Thin wrapper around the live transport.
 *
 * The address is always the platform's; the *name* is the tenant's. Callers that
 * know their tenant pass `fromName` and `replyTo` from
 * `tenantMailIdentity()`; ones that do not send platform-branded mail.
 */
export async function sendMail(input: SendMailInput): Promise<SendMailResult> {
  const kind = mailKind(input.slug)
  return transport.send({
    from: fromHeader(input.fromName ?? PLATFORM_MAIL_FROM_NAME, PLATFORM_MAIL_FROM_EMAIL),
    ...(input.replyTo ? { replyTo: input.replyTo } : {}),
    to: input.to,
    subject: input.subject,
    html: input.html,
    text: input.text,
    ...(input.attachments?.length ? { attachments: [...input.attachments] } : {}),
    kind,
    idempotencyKey: input.idempotencyKey,
    tags: [
      { name: 'kind', value: kind },
      { name: 'template', value: tagValue(input.slug) },
      ...(input.tenantId ? [{ name: 'tenant', value: tagValue(input.tenantId) }] : []),
    ],
  })
}
