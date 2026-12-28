import { and, eq } from 'drizzle-orm'
import { db } from '../../db'
import { classpassInboundEmails, classpassSettings } from '../../db/schema'
import type { ClassPassEmailKind, ClassPassEmailOutcome, ClassPassReviewReason } from '../../db/enums'
import { placeClassPassBooking } from './import-booking'
import { parseClassPassCancellation, placeClassPassCancellation } from './import-cancellation'
import { MAX_BODY_CHARS, parseClassPassBooking, withoutTags, type ClassPassBookingFields } from './parse'
import { placeIsolated, recordPlaced, type Placed } from './review-items'
import { ensureClassPassSettings } from './settings'
import { currentEnv } from '../../env'

/**
 * The one way into the ClassPass import: every email that reaches a
 * studio's ClassPass address comes through `receiveClassPassEmail`, whether the
 * Resend webhook delivered it or a test built it. It decides what the email is,
 * and records it with its outcome, in the caller's Tenant transaction.
 *
 * One that can't be trusted is `refused`, and Gmail's forwarding confirmation
 * gives up its code and its confirmation link to the ClassPass page. With the import on, a
 * booking email books the member (`import-booking.ts`): `imported`, or
 * `noop` for a reservation already booked, or `review` / `unparsed` with the
 * reason it could not be placed. A cancellation cancels the ClassPass booking
 * it names (`import-cancellation.ts`): `cancelled`, or `noop` when
 * there is no live booking for it. With the import off, a trusted booking or
 * cancellation is kept for ClassPass review as `import_off`, for an Admin to
 * decide on; switching the import on later does not place it. Every other
 * ClassPass email is `ignored`; a roster is kept so, and read when the
 * ClassPass page is (`roster.ts`).
 *
 * Keeping the email never depends on placing it: placing runs in a savepoint,
 * and one that throws is undone, logged, and the email kept for review as
 * `import_error`.
 */

/** A received email, as Resend's receiving API returns it. */
export interface InboundEmail {
  /** The email's own Message-ID header: the per-studio dedupe key. */
  messageId: string
  /** The From header as sent, display name included. */
  from: string
  to: string[]
  subject: string
  text: string | null
  html: string | null
  headers: Record<string, string> | null
  /**
   * The receiving server's verdict, which the sender cannot forge. Null when
   * Resend has none for the message.
   */
  authentication: { dkim?: string | null; spf?: string | null; dmarc?: string | null } | null
  /** When it reached us. */
  receivedAt: Date
}

export type ReceivedClassPassEmail = {
  id: string
  kind: ClassPassEmailKind
  outcome: ClassPassEmailOutcome
  /** Why it was not placed, for ClassPass review; null when it was, or was never meant to be. */
  reason: ClassPassReviewReason | null
  /** The ClassPass booking it made, or the one it found already made. */
  bookingId: string | null
  /** The same Message-ID was already kept for this studio; nothing was done again. */
  duplicate: boolean
}

const CLASSPASS_SENDER = 'noreply@info.classpass.com'
const GMAIL_FORWARDING_SENDER = 'forwarding-noreply@google.com'

const KIND_BY_SUBJECT: Record<string, ClassPassEmailKind> = {
  'classpass user reservation': 'booking',
  'classpass reservation canceled by user': 'cancellation',
  'classpass daily roster': 'roster',
}

/**
 * The bare, lower-cased address of a recipient like `Studio <token@inbound.example>`.
 * For finding where mail was sent, never for deciding who sent it (`senderOf`).
 */
export function addressOf(header: string): string {
  const angled = /<([^<>\s]+@[^<>\s]+)>/.exec(header)
  return (angled?.[1] ?? header).trim().toLowerCase()
}

const BARE_ADDRESS = /^[^\s@<>()[\]\\,;:"]+@[^\s@<>()[\]\\,;:"]+$/
const QUOTED_NAME = /^"(?:[^"\\]|\\.)*"$/

/**
 * The one address a From header holds, lower-cased, on its own or after a
 * display name. Null for anything else: no address, more than one, an angle
 * bracket in the name, or an unquoted name that reads as an address or a list.
 */
export function senderOf(header: string): string | null {
  const from = header.replace(/\r?\n(?=[ \t])/g, '').trim()
  if (BARE_ADDRESS.test(from)) return from.toLowerCase()
  const open = from.indexOf('<')
  if (open < 0 || !from.endsWith('>')) return null
  const name = from.slice(0, open).trim()
  const address = from.slice(open + 1, -1)
  if (!BARE_ADDRESS.test(address) || name.includes('>')) return null
  if (!QUOTED_NAME.test(name) && /[@,;:"\r\n]/.test(name)) return null
  return address.toLowerCase()
}

/** Who sent a message; null when its own From header names someone else than the From it arrived with. */
function sender(message: InboundEmail): string | null {
  const from = senderOf(message.from)
  const header = message.headers?.from
  return header === undefined || senderOf(header) === from ? from : null
}

type Decision = {
  kind: ClassPassEmailKind
  outcome: ClassPassEmailOutcome
  gmail?: { code: string | null; link: string | null }
}

/**
 * What the email is and what becomes of it.
 *
 * Trust rests on Resend's DKIM verdict together with the From address: Resend
 * reports `dkim: pass` only for a signature by the From's own domain (`gray`
 * for another's), so a pass on mail From `noreply@info.classpass.com` is
 * ClassPass's own signature. That holds only for the address the verdict was
 * reached on, so a From that could be read as another is nobody's (`senderOf`).
 * SPF is ignored, because forwarding breaks it. Resend exposes no signing
 * domain (`d=`) or `Authentication-Results`; if it ever does, also require
 * `d=info.classpass.com` here.
 */
function decide(message: InboundEmail): Decision {
  const from = sender(message)
  if (from === null) return { kind: 'other', outcome: 'refused' }
  const signed = message.authentication?.dkim === 'pass'

  if (from === CLASSPASS_SENDER || isTestSender(from)) {
    const kind = KIND_BY_SUBJECT[message.subject.trim().toLowerCase()] ?? 'marketing'
    if (!signed) return { kind, outcome: 'refused' }
    // A booking is placed when the switch is on; anything else trusted
    // is kept as it came.
    return { kind, outcome: 'ignored' }
  }

  if (from === GMAIL_FORWARDING_SENDER && /gmail forwarding confirmation/i.test(message.subject)) {
    if (!signed) return { kind: 'gmail_confirmation', outcome: 'refused' }
    return { kind: 'gmail_confirmation', outcome: 'ignored', gmail: { code: gmailCode(message), link: gmailLink(message) } }
  }

  return { kind: 'other', outcome: 'refused' }
}

/**
 * A tester's address named in `CLASSPASS_TEST_SENDERS`, outside production
 * only. Its mail is then read as ClassPass's, under the same DKIM rule, so the
 * import can be tried with a copied email; production never reads the setting.
 */
function isTestSender(from: string): boolean {
  if (currentEnv('APP_ENV') === 'production') return false
  const senders = (currentEnv('CLASSPASS_TEST_SENDERS') ?? '').split(',').map(s => s.trim().toLowerCase())
  return from !== '' && senders.includes(from)
}

/** `Confirmation code: 123456789` in the body, or `(#123456789)` in the subject. Gmail's newer confirmation has neither. */
function gmailCode(message: InboundEmail): string | null {
  const body = `${(message.text ?? '').slice(0, MAX_BODY_CHARS)}\n${withoutTags(message.html ?? '')}`
  return /confirmation code:\s*(\d{4,})/i.exec(body)?.[1] ?? /\(#(\d{4,})\)/.exec(message.subject)?.[1] ?? null
}

const GMAIL_CONFIRMATION_LINK = /https:\/\/mail-settings\.google\.com\/mail\/vf-[^\s"'<>]+/

/**
 * Gmail's confirmation link, from the text or the html: only a link to
 * `https://mail-settings.google.com/mail/vf-…`, since the page offers it to
 * the Admin to open, and anything else in the email is not Gmail's to vouch for.
 */
function gmailLink(message: InboundEmail): string | null {
  for (const body of [message.text ?? '', (message.html ?? '').replace(/&amp;/g, '&')]) {
    const found = GMAIL_CONFIRMATION_LINK.exec(body)?.[0]
    if (!found) continue
    try {
      const url = new URL(found)
      if (url.protocol === 'https:' && url.hostname === 'mail-settings.google.com' && url.pathname.startsWith('/mail/vf-')) {
        return url.href
      }
    } catch {
      // Not a URL after all: look in the other body.
    }
  }
  return null
}

/** Runs inside the studio's Tenant context (`withTenant`), as every service does. */
export async function receiveClassPassEmail(tenantId: string, message: InboundEmail): Promise<ReceivedClassPassEmail> {
  const settings = await ensureClassPassSettings(tenantId)
  const decision = decide(message)
  const booking = decision.kind === 'booking' && decision.outcome !== 'refused'
  const cancellation = decision.kind === 'cancellation' && decision.outcome !== 'refused'
  // A trusted booking or cancellation is read whether or not the import is on,
  // so what it says is kept with it. With the import off it waits in ClassPass
  // review for an Admin.
  const read = readEmail(message, booking, cancellation)
  const fields = read.fields
  const cancelledKey = read.cancelledKey
  const held = (booking || cancellation) && !settings.enabled
  const outcome: ClassPassEmailOutcome = held ? 'review' : decision.outcome
  const reason: ClassPassReviewReason | null = held ? 'import_off' : null

  const [inserted] = await db
    .insert(classpassInboundEmails)
    .values({
      tenantId,
      receivedAt: message.receivedAt,
      messageId: message.messageId,
      fromAddress: message.from,
      subject: message.subject,
      kind: decision.kind,
      outcome,
      reviewReason: reason,
      authentication: message.authentication,
      headers: message.headers,
      text: message.text,
      html: message.html,
      reservationId: fields?.reservationId ?? cancelledKey,
      className: fields?.className,
      locationName: fields?.locationName,
      memberName: fields?.memberName,
      memberEmail: fields?.memberEmail,
    })
    .onConflictDoNothing({ target: [classpassInboundEmails.tenantId, classpassInboundEmails.messageId] })
    .returning({ id: classpassInboundEmails.id })

  if (!inserted) {
    const [kept] = await db
      .select({
        id: classpassInboundEmails.id,
        kind: classpassInboundEmails.kind,
        outcome: classpassInboundEmails.outcome,
        reason: classpassInboundEmails.reviewReason,
        bookingId: classpassInboundEmails.bookingId,
      })
      .from(classpassInboundEmails)
      .where(and(eq(classpassInboundEmails.tenantId, tenantId), eq(classpassInboundEmails.messageId, message.messageId)))
    // Invariant: the conflict that skipped the insert is this row.
    if (!kept) throw new Error('classpass inbound email conflict without a kept row')
    return { ...kept, duplicate: true }
  }

  // A newer confirmation replaces the last one whole: its code and link go together.
  if (decision.gmail && (decision.gmail.code || decision.gmail.link)) {
    await db
      .update(classpassSettings)
      .set({
        gmailConfirmationCode: decision.gmail.code,
        gmailConfirmationLink: decision.gmail.link,
        gmailConfirmationAt: message.receivedAt,
        updatedAt: new Date(),
      })
      .where(eq(classpassSettings.tenantId, tenantId))
  }

  const kept = { id: inserted.id, kind: decision.kind, duplicate: false }
  if (!(booking || cancellation) || held) return { ...kept, outcome, reason, bookingId: null }

  const placed = await placeIsolated(
    async () => {
      if (read.error) throw read.error
      return fields ? placeClassPassBooking(tenantId, fields) : placeCancellation(tenantId, cancelledKey)
    },
    { tenantId, inboundEmailId: inserted.id },
  )
  await recordPlaced(tenantId, inserted.id, placed)
  return { ...kept, outcome: placed.outcome, reason: placed.reason, bookingId: placed.bookingId }
}

async function placeCancellation(tenantId: string, cancelledKey: string | null): Promise<Placed> {
  const placed = await placeClassPassCancellation(tenantId, cancelledKey)
  const reason = placed.outcome === 'unparsed' ? ('unparsed' as const) : null
  return { outcome: placed.outcome, reason, startsAt: null, clientId: placed.clientId, bookingId: placed.bookingId }
}

/** What a booking or cancellation says; reading one that throws keeps the error for placing to report. */
function readEmail(
  message: InboundEmail,
  booking: boolean,
  cancellation: boolean,
): { fields: ClassPassBookingFields | null; cancelledKey: string | null; error?: unknown } {
  try {
    return {
      fields: booking ? parseClassPassBooking(message) : null,
      cancelledKey: cancellation ? parseClassPassCancellation(message) : null,
    }
  } catch (error) {
    return { fields: null, cancelledKey: null, error }
  }
}
