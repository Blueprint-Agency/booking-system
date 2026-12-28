import { frameStudioEmail, type FramedEmail } from './frame'
import { sendMail, PLATFORM_MAIL_FROM_NAME, type MailAttachment } from '../../lib/mailer'
import { tenantMailIdentity } from '../tenants/mail-identity'
import { requireTenantUrl } from '../tenants/urls'
import { db } from '../../db'
import { emailLog } from '../../db/schema/content'
import { staffUsers } from '../../db/schema/identity'
import { and, eq, ne } from 'drizzle-orm'
import { reportError } from '../../shared/logger'
import type { StudioEmailSlug } from './switches'
import { emailEnabled } from './switch-state'

export interface TemplateRecipient {
  email: string
  /** staff_users.id or clients.id — nullable when we don't yet have a row. */
  userId?: string | null
  userKind: 'client' | 'staff'
}

export interface SendInput {
  /** Whose email this is: its name, logo and links, and where the `email_log` row is filed. */
  tenantId: string
  slug: StudioEmailSlug
  recipient: TemplateRecipient
  /** What the copy is filled with: this slug's entry in `./variables.ts`. */
  variables: Record<string, string>
  /**
   * Variables that are credentials — a sign-in code, a reset link. They are
   * sent, but the `email_log` copy shows them redacted: a code hashed at rest in
   * the auth tables and readable in plain text in the mail log is not hashed at
   * rest.
   */
  secretVariables?: readonly string[]
  /** Files sent with the message. `email_log` keeps the rendered subject and body, not the files. */
  attachments?: readonly MailAttachment[]
  /**
   * Markup the frame draws under the copy: the Receipt block
   * (`services/receipts/email.ts:withReceipt`). Trusted HTML.
   */
  appendixHtml?: string
  /**
   * Staff did this to the member, so the email is sent whatever the studio's
   * switch says: anything staff did to a member's booking always sends.
   */
  staffAction?: boolean
}

const REDACTED = '[redacted]'

/**
 * Send one of a studio's emails: its copy (`./email-copy.ts`) with the studio's
 * own name, logo and links, through the mailer, with one `email_log` row. Every
 * email a studio sends goes through here.
 *
 * Send failures LOG (status='failed') but do not throw — emails are best-effort
 * in v1; we don't want to roll back business actions (e.g. an invitation)
 * because of a transient provider hiccup. An email the studio has switched off
 * is filed `skipped` before anything is read or rendered for it, and so is one
 * the mailer holds back because no mailbox can exist at its address.
 *
 * Answers whether the send went out, because a link nobody receives is a flow
 * that cannot finish — its caller has to be able to say so.
 *
 * Throws when this environment configures no address for one of the studio's
 * apps (`requireTenantUrl`): a missing or borrowed link is a dead button found
 * by a member, so nothing is sent.
 */
export async function sendTemplatedEmail(input: SendInput): Promise<boolean> {
  return sendTemplated(input, input.staffAction === true || (await emailEnabled(input.tenantId, input.slug)))
}

/** `sendTemplatedEmail` once the studio's switch has been read. */
async function sendTemplated(input: SendInput, enabled: boolean): Promise<boolean> {
  const { tenantId, slug, recipient, variables, secretVariables = [], attachments, appendixHtml } = input
  if (!enabled) {
    await logSkipped(tenantId, slug, recipient)
    return false
  }

  // The studio's identity, not the platform's: the envelope address is shared
  // and authenticated, the display name and Reply-To are this tenant's own. The
  // name also heads the email and is what its words call the studio, so the
  // From name, the frame and the words agree. Its links are read from its slug
  // on every send, so a studio that moved address needs nothing rewritten.
  const identity = await tenantMailIdentity(tenantId)
  const brand = {
    studio: identity.fromName,
    logoUrl: identity.logoUrl,
    clientUrl: await requireTenantUrl('client', tenantId),
    portalUrl: await requireTenantUrl('portal', tenantId),
  }

  const logged = { ...variables }
  for (const name of secretVariables) if (name in logged) logged[name] = REDACTED

  const frame = (vars: Record<string, string>) =>
    frameStudioEmail({ slug, recipientKind: recipient.userKind, brand, variables: vars, appendixHtml })
  return deliver({ tenantId, slug, recipient, identity, email: frame(variables), loggedEmail: frame(logged), attachments })
}

/**
 * A switched-off email's `email_log` row: its slug and recipient, `skipped`.
 * Nothing was rendered, so its subject and body are empty, and it never
 * reaches the mailer.
 */
async function logSkipped(tenantId: string, slug: StudioEmailSlug, recipient: TemplateRecipient): Promise<void> {
  await db.insert(emailLog).values({
    tenantId,
    templateSlug: slug,
    recipientEmail: recipient.email,
    recipientUserId: recipient.userId ?? null,
    recipientUserKind: recipient.userKind,
    subjectRendered: '',
    bodyRendered: '',
    status: 'skipped',
  })
}

/** File the `email_log` row, send, and record how the send went. True when it went. */
async function deliver(input: {
  tenantId: string
  slug: StudioEmailSlug
  recipient: TemplateRecipient
  identity: Awaited<ReturnType<typeof tenantMailIdentity>>
  email: FramedEmail
  loggedEmail: FramedEmail
  attachments?: readonly MailAttachment[]
}): Promise<boolean> {
  const { tenantId, slug, recipient, identity, email, loggedEmail, attachments } = input
  const [logRow] = await db
    .insert(emailLog)
    .values({
      tenantId,
      templateSlug: slug,
      recipientEmail: recipient.email,
      recipientUserId: recipient.userId ?? null,
      recipientUserKind: recipient.userKind,
      subjectRendered: loggedEmail.subject,
      bodyRendered: loggedEmail.html,
      status: 'queued',
    })
    .returning()
  // Invariant: an insert that succeeds returns its row; a refused one throws.
  if (!logRow) throw new Error('email_log_insert_failed')

  try {
    // The log row's id is the idempotency key, so a retry at the send gate can
    // never deliver this message twice.
    const result = await sendMail({
      to: recipient.email,
      subject: email.subject,
      html: email.html,
      text: email.text,
      slug,
      tenantId,
      idempotencyKey: logRow.id,
      // A member's inbox lists the studio; a staff member's lists the platform
      // whose portal they work in. The words and Reply-To stay the studio's.
      fromName: recipient.userKind === 'staff' ? PLATFORM_MAIL_FROM_NAME : identity.fromName,
      replyTo: identity.replyTo,
      attachments,
    })
    await db
      .update(emailLog)
      .set({
        // Held back by the mailer: `skipped`, with its reason in `smtp_response` and no time sent.
        status: result.withheld ? 'skipped' : 'sent',
        smtpMessageId: result.messageId,
        smtpResponse: result.response,
        sentAt: result.withheld ? null : new Date(),
      })
      .where(and(eq(emailLog.tenantId, tenantId), eq(emailLog.id, logRow.id)))
    return !result.withheld
  } catch (err) {
    // The error OBJECT, so the stack survives — this is the catch a send fault
    // actually lands in, and callers swallow below it, so it is the last chance
    // anyone has to hear about it. `msg` is for the email_log column only.
    // The recipient goes by id: the address is on the `email_log` row it names.
    const msg = err instanceof Error ? err.message : String(err)
    reportError(err, 'email send failed', {
      scope: 'email-send',
      template: slug,
      emailLogId: logRow.id,
      recipientId: recipient.userId ?? null,
      recipientKind: recipient.userKind,
    })
    await db
      .update(emailLog)
      .set({ status: 'failed', error: msg })
      .where(and(eq(emailLog.tenantId, tenantId), eq(emailLog.id, logRow.id)))
    // Swallow — v1 emails are best-effort; failures show in email_log.
    return false
  }
}

/**
 * Email every active admin **of one tenant** — the ONE definition of who "the
 * admins" are.
 *
 * The tenant filter is the load-bearing part: unscoped, a cancelled class at
 * one studio mailed the operational details of that class — member names, the
 * instructor, the room — to every admin on the platform.
 *
 * `variables` is a thunk because building them usually needs a query or two of
 * its own (a class type's name, an instructor's name), and those reads have to
 * sit inside the same swallow as the sends: every caller runs AFTER the row it
 * announces is committed, so nothing here may undo — or fail — that work. A
 * failure is reported (shared/logger.ts) rather than thrown, so a swallowed
 * notification is never a silent one. The studio's switch is read once, and an
 * email it has switched off never builds them: each admin gets a `skipped` row.
 *
 * `exceptStaffId` leaves one admin out: the one whose own action this is. An
 * admin who files leave is not told they filed it.
 *
 * `recipient_name` is filled here, per admin: each is greeted by name.
 */
export async function emailEveryAdmin(
  tenantId: string,
  slug: StudioEmailSlug,
  variables: () => Promise<Record<string, string>>,
  context?: Record<string, unknown>,
  options: { exceptStaffId?: string } = {},
): Promise<void> {
  try {
    const enabled = await emailEnabled(tenantId, slug)
    const vars = enabled ? await variables() : {}
    const admins = await db
      .select({ id: staffUsers.id, email: staffUsers.email, name: staffUsers.name })
      .from(staffUsers)
      .where(
        and(
          eq(staffUsers.tenantId, tenantId),
          eq(staffUsers.role, 'admin'),
          eq(staffUsers.status, 'active'),
          ...(options.exceptStaffId ? [ne(staffUsers.id, options.exceptStaffId)] : []),
        ),
      )

    for (const admin of admins) {
      const recipient = { email: admin.email, userId: admin.id, userKind: 'staff' as const }
      await sendTemplated({ tenantId, slug, recipient, variables: { ...vars, recipient_name: admin.name } }, enabled)
    }
  } catch (err) {
    reportError(err, 'admin notification failed', { tenantId, slug, ...context })
  }
}
