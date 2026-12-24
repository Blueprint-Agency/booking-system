/**
 * One of a studio's emails, whole: its copy (`./email-copy.ts`) in the one
 * structure (`./render.ts`), wrapped in the shared design
 * (`services/mail/layout.ts`) with the studio's name and logo.
 *
 * Pure: `sendTemplatedEmail` calls it twice (once with the real variables, once
 * with the secrets redacted for `email_log`), and the tests and the samples
 * call it for every email without a database.
 */
import { renderEmail, type RenderedEmail } from '../mail/layout'
import { emailCopy, type EmailBrand } from './email-copy'
import { renderEmailBody } from './render'
import type { StudioEmailSlug } from './switches'

export interface FrameInput {
  slug: StudioEmailSlug
  recipientKind: 'client' | 'staff'
  brand: EmailBrand & {
    /** The studio's logo for the header, when it has one: `tenantMailIdentity().logoUrl`. */
    logoUrl?: string | null
  }
  variables: Record<string, string>
  /**
   * Markup the backend builds, drawn under the copy: the Receipt block
   * (`services/receipts/email.ts`). Trusted HTML: whoever builds it escapes
   * every value in it.
   */
  appendixHtml?: string
}

export interface FramedEmail extends RenderedEmail {
  subject: string
}

/** The footer's "why am I getting this" line, where it is not simply who the reader is to the studio. */
function reasonLine(slug: StudioEmailSlug, recipientKind: 'client' | 'staff', studio: string): string {
  switch (slug) {
    case 'admin_invite':
    case 'instructor_invite':
    case 'client_invite':
      return `You're receiving this because ${studio} invited this address to an account.`
    case 'sign_in_code':
    case 'staff_two_factor_code':
      return `You're receiving this because someone asked to sign in to ${studio} with this address.`
    case 'staff_email_change_link':
      return `You're receiving this because this address was entered as a new sign-in email at ${studio}.`
    case 'staff_email_changed_notice':
    case 'client_email_changed_notice':
      return `You're receiving this because this address was your sign-in email at ${studio}.`
    default:
      return recipientKind === 'staff'
        ? `You're receiving this because you're on the ${studio} team.`
        : `You're receiving this because you have an account with ${studio}.`
  }
}

export function frameStudioEmail(input: FrameInput): FramedEmail {
  const { brand } = input
  const spec = emailCopy(input.slug, input.variables, brand)
  const rendered = renderEmail({
    brandName: brand.studio,
    logoUrl: brand.logoUrl,
    subject: spec.subject,
    bodyHtml: [renderEmailBody(spec), input.appendixHtml].filter(Boolean).join('\n'),
    reason: reasonLine(input.slug, input.recipientKind, brand.studio),
  })
  return { subject: spec.subject, ...rendered }
}
