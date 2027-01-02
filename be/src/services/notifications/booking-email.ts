/**
 * The sentences the booking and cancellation emails are made of
 * (NTF-08..11).
 *
 * A sentence that is right for one package kind is wrong for another: "0
 * credits remain" on an Unlimited Plan, or a refund line on a cancellation that
 * returned nothing. Each line here is a whole sentence, chosen in code, the way
 * `./purchase-email.ts` composes the purchase confirmations.
 *
 * Pure on purpose: nothing here reads the database or the clock.
 */
import type { RefundOutcome } from '../../db/enums'
import { emailWhen } from './email-dates'
import type { PurchasedKind } from './purchase-email'

/** Both forms are spelled out — a few nouns do not need an English pluraliser. */
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

/** A trial pass counts classes: a first-timer has never heard of a credit. */
const unitOf = (kind: PurchasedKind) => (kind === 'trial' ? (['class', 'classes'] as const) : (['credit', 'credits'] as const))

/**
 * What a class booking cost the package that paid for it (NTF-08): the credits
 * it used and what is left, or, on an Unlimited Plan, that it used none.
 */
export function bookingCreditsLine(input: {
  kind: PurchasedKind
  packageName: string
  used: number
  /** Null on an Unlimited Plan, which has no balance. */
  remaining: number | null
}): string {
  if (input.kind === 'unlimited') return 'Booked on your Unlimited Plan, so no credits were used.'
  const [one, many] = unitOf(input.kind)
  const remaining = input.remaining ?? 0
  return `This booking used ${plural(input.used, one, many)} from ${input.packageName}, and ${plural(remaining, one, many)} ${remaining === 1 ? 'remains' : 'remain'} on it.`
}

/** In place of that line on a ClassPass booking, and on any other that no package paid for. */
export const CLASSPASS_BOOKED_LINE = 'You booked this class through ClassPass, so no credits were used here.'
export const NO_CREDITS_LINE = 'No credits were used for this booking.'

/** The rest of "returned to your package", where that package had already ended. */
const endedPackage = (returned: number) => `, but that package has ended, so ${returned === 1 ? 'it' : 'they'} can’t be used.`

/**
 * What came back when the studio cancelled a class (NTF-10): the credits
 * returned, or — for a booking that spent none, as an Unlimited Plan's does —
 * that there was nothing to return. `packageEnded`: they went back to a package
 * already over (the studio had moved the class past its end), so they are no use.
 */
export function classRefundLine(creditsReturned: number, packageEnded = false): string {
  return creditsReturned > 0
    ? `${plural(creditsReturned, 'credit has', 'credits have')} been returned to your package${packageEnded ? endedPackage(creditsReturned) : '.'}`
    : 'The booking did not use any credits, so nothing was taken from your package.'
}

/**
 * In place of either line above on a ClassPass booking the studio cancelled:
 * ClassPass took what it cost, so no package here is part of it, and what
 * becomes of it is ClassPass's to say.
 */
export const CLASSPASS_CANCEL_LINE = 'You booked this class through ClassPass, so ask ClassPass about any credits you spent on it.'

export const WAITLIST_CANCEL_LINE = 'You were on the waitlist for this class, so nothing was taken from your package.'

/**
 * The refund line on a private-session cancellation (NTF-10, NTF-11): the
 * sessions returned, or empty when none were — the line is left out rather
 * than saying something false.
 */
export function sessionsRefundLine(sessionsReturned: number): string {
  return sessionsReturned > 0
    ? `${plural(sessionsReturned, 'session has', 'sessions have')} been returned to your package.`
    : ''
}

/**
 * What a cancelled workshop place cost, and what happens to the money (NTF-10).
 * Nothing is refunded automatically, so a paid place is told the studio
 * is arranging it; a place that was free gets the amount alone — no refund is
 * coming, and the email must not say one is.
 *
 * `amountPaid` is already in the member-facing money form ("S$120.00").
 */
export function workshopRefundLine(amountPaid: string, paidCents: number): string {
  return paidCents > 0
    ? `You paid ${amountPaid} for your place. The studio is arranging your refund and will contact you to settle it.`
    : `You paid ${amountPaid} for your place.`
}

/**
 * The times a member proposed on a private session request, in the order of
 * the calendar: "Thu, 8 Oct, 9:00 am or Thu, 8 Oct, 2:30 pm".
 *
 * A slot is a date and a time of day the member typed, a wall-clock reading in
 * the studio's own day, so it is written back as typed rather than moved
 * through a time zone. `startTime` is `HH:mm` or `HH:mm:ss`.
 */
export function proposedTimesLine(slots: ReadonlyArray<{ proposedDate: string; startTime: string }>): string {
  const format = emailWhen('UTC')
  return [...slots]
    .sort((a, b) => `${a.proposedDate}T${a.startTime}`.localeCompare(`${b.proposedDate}T${b.startTime}`))
    .map(s => format.format(new Date(`${s.proposedDate}T${s.startTime.slice(0, 5)}:00Z`)))
    .join(' or ')
}

/**
 * What a staff cancel of one booking did with what it used: staff chose to
 * return it or keep it, or the booking had spent nothing.
 */
export function studioCancelLine(kind: 'class' | 'pt', outcome: RefundOutcome, used: number, packageEnded = false): string {
  const [one, many] = kind === 'class' ? ['credit', 'credits'] : ['session', 'sessions']
  if (used > 0 && (outcome === 'credit_returned' || outcome === 'session_returned')) {
    return `${plural(used, `${one} has`, `${many} have`)} been returned to your package${packageEnded ? endedPackage(used) : '.'}`
  }
  if (used > 0 && outcome === 'forfeited') {
    return `The ${plural(used, one, many)} it used ${used === 1 ? 'was' : 'were'} not returned.`
  }
  // A Voided package takes nothing back whatever staff chose, so a booking that
  // did spend something is not told that it spent nothing.
  return used > 0 ? '' : `The booking did not use any ${many}, so nothing was taken from your package.`
}
