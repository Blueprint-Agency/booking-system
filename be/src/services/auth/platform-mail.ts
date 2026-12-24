/**
 * The super portal's own mail, rendered.
 *
 * The super portal has no Tenant, so its mail has no studio to speak for and no
 * studio name to wear. It is platform mail — the platform's name, in the same
 * structure and design as every other email — in copy that lives here because
 * it belongs to no studio. Sending is `./sign-in-mail.ts`; this half is pure so
 * the sample renderer and tests can reach it without an environment.
 */
import { PLATFORM_MAIL_FROM_NAME } from '../../lib/mailer-identity'
import { renderEmail, type RenderedEmail } from '../mail/layout'
import { renderEmailBody, type EmailSpec } from '../notifications/render'

export type PlatformMailSlug = 'platform_two_factor_code' | 'platform_password_reset'

export interface PlatformEmail extends RenderedEmail {
  slug: PlatformMailSlug
  subject: string
}

const REASON = `You're receiving this because this address has a ${PLATFORM_MAIL_FROM_NAME} super portal account.`

function render(slug: PlatformMailSlug, spec: EmailSpec): PlatformEmail {
  const { subject } = spec
  return {
    slug,
    subject,
    ...renderEmail({ brandName: PLATFORM_MAIL_FROM_NAME, subject, bodyHtml: renderEmailBody(spec), reason: REASON }),
  }
}

export function platformTwoFactorEmail(name: string, code: string): PlatformEmail {
  return render('platform_two_factor_code', {
    subject: `Your ${PLATFORM_MAIL_FROM_NAME} super portal verification code`,
    heading: 'Your verification code',
    name,
    line: 'Your password was accepted. Enter this code to finish signing in to the super portal.',
    code,
    note: "The code works once and expires in five minutes. If you didn't just sign in, someone has your password.",
  })
}

export function platformPasswordResetEmail(name: string, resetUrl: string): PlatformEmail {
  return render('platform_password_reset', {
    subject: `Set your ${PLATFORM_MAIL_FROM_NAME} super portal password`,
    heading: 'Set your super portal password',
    name,
    line: 'Choose the password for your super portal account.',
    button: { label: 'Set your password', url: resetUrl },
    note: "The link works once and expires in one hour. If you didn't ask for it, ignore this email.",
  })
}
