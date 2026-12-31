/**
 * The one structure every email has, and the one place it becomes HTML.
 *
 * An email is an `EmailSpec`: plain words in named slots, always drawn in the
 * same order. The heading says what happened; then the greeting, at most one
 * short line, the details, the outcome in money or credits, one button, and
 * fine print. The copy (`./email-copy.ts`) fills the slots and never writes
 * markup, so no email can arrange itself differently from the rest.
 *
 * Every value is plain text and is escaped here, so a member's name or a
 * studio's can never be markup. A slot left empty is not drawn: a sentence the
 * sender had nothing to put in leaves no gap.
 */
import {
  emailButton,
  emailCode,
  emailDetails,
  emailHeading,
  emailLink,
  emailNote,
  emailParagraph,
  escapeHtml,
} from '../mail/layout'

export interface EmailLinkSpec {
  label: string
  url: string
}

export interface EmailSpec {
  subject: string
  /** What happened. */
  heading: string
  /** Who it greets. Left out, the greeting names nobody. */
  name?: string
  /** One short sentence the heading and the details do not already say. */
  line?: string
  /** A one-time code, set apart so it reads at a glance. */
  code?: string
  /** What it is about: class, date, place, amount. A row with no value is left out. */
  details?: ReadonlyArray<readonly [label: string, value: string]>
  /** What happened to the money, the credit or the days. */
  outcome?: string
  /** The one thing to do next. */
  button?: EmailLinkSpec
  /** A second link, only where the button cannot serve both. */
  link?: EmailLinkSpec
  /** Fine print: when a link expires, what to do if this was not you, when to arrive. */
  note?: string
}

export function renderEmailBody(spec: EmailSpec): string {
  const e = escapeHtml
  const details = (spec.details ?? []).filter(([, value]) => value.trim())
  const { button, link } = spec
  return [
    emailHeading(e(spec.heading)),
    emailParagraph(spec.name?.trim() ? `Hi ${e(spec.name.trim())},` : 'Hi,'),
    spec.line?.trim() && emailParagraph(e(spec.line.trim())),
    spec.code && emailCode(e(spec.code)),
    details.length > 0 && emailDetails(details.map(([label, value]) => [e(label), e(value)] as const)),
    spec.outcome?.trim() && emailParagraph(e(spec.outcome.trim())),
    button?.url && emailButton(e(button.url), e(button.label)),
    link?.url && emailParagraph(emailLink(e(link.url), e(link.label))),
    spec.note?.trim() && emailNote(e(spec.note.trim())),
  ]
    .filter(Boolean)
    .join('\n')
}
