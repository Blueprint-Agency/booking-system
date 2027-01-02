/**
 * The rules of a **Package change** (be/CONTEXT.md § Package change): an Admin
 * moving one class booking from the package that paid for it to another of the
 * member's. Three questions, each answered here and nowhere else:
 *
 *  1. May this booking's package be changed at all? (`changeBlockedBy`)
 *  2. Which of the member's packages can pay for the class, and why not the
 *     others? (`readOptions`) The test is booking's own, `readAgainstClass`,
 *     asked of packages that have ended since the class as well.
 *  3. What does moving it to one of them do? (`planChange`) The preview shows
 *     this plan and the change carries out this plan, so they cannot differ.
 *
 * Every refusal carries the sentence staff are shown, dates on the studio's clock.
 *
 * Pure: `./package-change.ts` loads the rows, holds them and writes.
 */
import type { BookingKind, BookingSource, BookingState, Lifecycle } from '../../db/enums'
import { daysBetween, localDate } from '../../lib/studio-time'
import { formatDate } from '../attention/format'
import { entitiesMatch } from '../catalog/entity-rules'
import {
  defaultOrder,
  readAgainstClass,
  type CandidatePackage,
  type PackageRule,
  type SelectionRefusal,
} from '../packages/selection'
import { isActivated, isDormant, packageStanding } from '../packages/validity'

/** A class may have started at most this many of the studio's calendar days ago. */
export const CHANGE_WITHIN_DAYS = 30

/** One of the member's packages, live or ended, as staff choose between them. */
export interface HeldPackage extends CandidatePackage {
  name: string
  /** What its catalogue package sells; null on an Unlimited Plan, and with no catalogue package behind it. */
  total: number | null
  amountPaidSgd: string
  active: boolean
  /** Its Purchase was Refunded (be/CONTEXT.md § Void). */
  voided: boolean
  /** Its Home Location's name, on an Unlimited Plan. */
  locationName: string | null
}

export interface ChangeableBooking {
  id: string
  clientId: string
  clientName: string
  kind: BookingKind
  source: BookingSource
  state: BookingState
  /** What the booking spent; null where that was never recorded. */
  creditsUsed: number | null
  /** What the credit ledger last charged for it, on any package; 0 where it never did, as for a class that was free. */
  lastCharged: number
  clientPackageId: string | null
}

export interface BookedClass {
  id: string
  title: string
  startsAt: Date
  locationId: string
  locationName: string
  entityId: string | null
  creditCost: number
  lifecycle: Lifecycle
  rule: PackageRule
}

/** When the rules are asked, and on whose clock. */
export interface Asked {
  now: Date
  timezone: string
}

type BlockedReason =
  | 'not_a_class'
  | 'classpass'
  | 'class_cancelled'
  | 'booking_cancelled'
  | 'class_too_old'
  | 'no_package'
  | 'package_voided'
  | 'package_refund_in_progress'
  | 'charge_unknown'

/** Why a package can't pay for the class: booking's own reasons, and those of a package booking never reads. */
type NoPayReason = SelectionRefusal | 'private_training_only' | 'package_voided' | 'not_for_class' | 'package_ended'

/** Why a change is refused, and the sentence that says so. */
export interface Refusal<Reason extends string = BlockedReason | NoPayReason | 'same_package'> {
  reason: Reason
  message: string
}

const BLOCKED: Record<BlockedReason, string> = {
  not_a_class: 'Only the package that paid for a class can be changed here.',
  classpass: 'ClassPass paid for this booking, so there is no package to change.',
  class_cancelled: 'This class was cancelled, so the package that paid for it can’t be changed.',
  booking_cancelled: 'This booking was cancelled, so the package that paid for it can’t be changed.',
  class_too_old: `This class was more than ${CHANGE_WITHIN_DAYS} days ago, so its package can’t be changed here. Adjust the client’s packages on their customer page instead.`,
  // What paid for it is not known: a drop-in, a package its old system already
  // took the class off. Charging one now could charge the member twice.
  no_package:
    'No package is recorded for this booking, so there is nothing to move. Adjust the client’s packages on their customer page instead.',
  package_voided: 'The package that paid for this class was refunded, so the class can’t be moved off it.',
  package_refund_in_progress: 'The package that paid for this class is being refunded, so the class can’t be moved off it.',
  charge_unknown:
    'How many credits this booking used isn’t recorded, so they can’t be returned. Adjust the client’s packages on their customer page instead.',
}

/**
 * Why this booking's package can't be changed, whichever package is chosen;
 * null when it can. Attendance never decides it: a booking marked attended or a
 * No-show is changed like one nobody marked, and keeps its mark. `paying` is
 * the package that pays now, null when the booking names none.
 *
 * A package whose payment is disputed may be moved off: nothing has been given
 * back yet, and what it paid for stands until the bank decides.
 */
export function changeBlockedBy(
  bk: ChangeableBooking,
  cls: BookedClass | null,
  paying: HeldPackage | null,
  { now, timezone }: Asked,
): Refusal<BlockedReason> | null {
  const blocked = (reason: BlockedReason) => ({ reason, message: BLOCKED[reason] })
  if (bk.kind !== 'class' || !cls) return blocked('not_a_class')
  if (bk.source === 'classpass') return blocked('classpass')
  if (cls.lifecycle !== 'active') return blocked('class_cancelled')
  if (bk.state === 'cancelled') return blocked('booking_cancelled')
  if (daysBetween(localDate(timezone, cls.startsAt), localDate(timezone, now)) > CHANGE_WITHIN_DAYS) {
    return blocked('class_too_old')
  }
  if (!paying) return blocked('no_package')
  if (paying.voided) return blocked('package_voided')
  if (paying.refundInProgress) return blocked('package_refund_in_progress')
  if (paying.kind !== 'unlimited' && bk.creditsUsed === null) return blocked('charge_unknown')
  return null
}

const credits = (n: number) => `${n} ${n === 1 ? 'credit' : 'credits'}`

/** Exactly what the booking was charged: what goes back to the package that paid. Nothing on an Unlimited Plan. */
const chargedOn = (bk: ChangeableBooking, paying: HeldPackage): number =>
  paying.kind === 'unlimited' ? 0 : (bk.creditsUsed ?? 0)

/**
 * What the class costs the package it moves to. What the booking was charged,
 * where credits paid: editing a class's credit cost never reaches a booking
 * already made, and nor does moving one. So a class booked free stays free, and
 * a booking brought back when its package couldn't pay (`./bring-back.ts`) costs
 * what it was last charged. A class an Unlimited Plan paid for was never charged,
 * so it costs what the class costs now.
 */
const costOf = (bk: ChangeableBooking, cls: BookedClass, paying: HeldPackage): number =>
  paying.kind === 'unlimited' ? cls.creditCost : chargedOn(bk, paying) || bk.lastCharged

/** One of the member's other packages, read against the class. */
export interface PackageOption {
  pkg: HeldPackage
  /** Why it can't pay, in words; null when it can. */
  refusal: Refusal<NoPayReason> | null
  creditsCharged: number
  /** Not started, and it can pay: the end date choosing it now would give it. */
  startsUntil: Date | null
}

function readOption(pkg: HeldPackage, cls: BookedClass, cost: number, asked: Asked): PackageOption {
  const { now, timezone } = asked
  const read = readAgainstClass(pkg, {
    classLocationId: cls.locationId,
    classStartsAt: cls.startsAt,
    creditCost: cost,
    classEntityId: cls.entityId,
    rule: cls.rule,
    now,
  })
  const spent = pkg.kind !== 'unlimited' && (pkg.creditsOrSessionsRemaining ?? 0) <= 0

  // What booking never lists, then booking's own test, then what booking calls
  // ended: a package spent to zero, or switched off for a reason of its own.
  const reason: NoPayReason | null =
    pkg.kind === 'pt'
      ? 'private_training_only'
      : pkg.voided
        ? 'package_voided'
        : !entitiesMatch(pkg.entityId, cls.entityId)
          ? 'not_for_class'
          : (read.reason ??
            (spent ? 'insufficient_credits' : packageStanding(pkg, now) === 'ended' ? 'package_ended' : null))

  const wording = (r: NoPayReason): string => {
    switch (r) {
      case 'private_training_only':
        return 'For private training only'
      case 'package_voided':
        return 'Refunded'
      case 'package_ended':
        return 'No longer in use'
      case 'not_for_class':
      case 'not_accepted':
        return 'Not for this class'
      case 'package_refund_in_progress':
        return 'Being refunded'
      case 'package_payment_disputed':
        return 'Payment disputed'
      case 'location_not_covered':
        return pkg.locationName ? `For ${pkg.locationName} only` : 'Not for this location'
      case 'plan_expires_before_class': {
        const end = pkg.expiresAt ?? read.activateUntil
        if (!end) return 'Ends before this class'
        const verb = !pkg.expiresAt ? 'Would expire' : pkg.expiresAt <= now ? 'Expired' : 'Expires'
        return `${verb} ${formatDate(end, timezone)}, before this class`
      }
      case 'insufficient_credits':
        return spent
          ? 'No credits left'
          : `${credits(pkg.creditsOrSessionsRemaining ?? 0)} left, and this class needs ${cost}`
    }
  }

  return {
    pkg,
    refusal: reason && { reason, message: wording(reason) },
    creditsCharged: read.creditsUsed,
    startsUntil: reason ? null : read.activateUntil,
  }
}

/** Packages still in use first, in default order, then those that have ended since. */
function listOrder(now: Date) {
  const over = (p: HeldPackage) => Number(!isDormant(p) && !isActivated(p, now))
  return (a: HeldPackage, b: HeldPackage) => over(a) - over(b) || defaultOrder(a, b)
}

/** Every other package the member holds: those that can pay for the class, and those that can't, each with why. */
export function readOptions(
  bk: ChangeableBooking,
  cls: BookedClass,
  paying: HeldPackage,
  held: readonly HeldPackage[],
  asked: Asked,
): { canPay: PackageOption[]; cannotPay: PackageOption[] } {
  const cost = costOf(bk, cls, paying)
  const options = held
    .filter(p => p.id !== paying.id)
    .sort(listOrder(asked.now))
    .map(p => readOption(p, cls, cost, asked))
  return { canPay: options.filter(o => !o.refusal), cannotPay: options.filter(o => o.refusal) }
}

/** What the confirmation says beside the balances. */
export interface ChangeWarning {
  code: 'starts_package' | 'returned_credit_unusable'
  title: string
  message: string
}

/** What moving the booking does to both packages. Balances are null on an Unlimited Plan. */
export interface PackageChangePlan {
  from: { pkg: HeldPackage; creditsReturned: number; remainingAfter: number | null }
  to: {
    pkg: HeldPackage
    creditsCharged: number
    remainingAfter: number | null
    /** When it ends once it has paid. */
    expiresAt: Date
    /** It has not started: this change Activates it, and it ends on `expiresAt`. */
    starts: boolean
  }
  warnings: ChangeWarning[]
}

/**
 * Moving the booking from `paying` to `chosen`, worked out in full, or why it
 * can't be. What the booking was charged goes back, the class's cost is taken,
 * and a package that has not started starts now, as any package that pays does.
 * Only `chosen`'s dates ever move.
 */
export function planChange(
  bk: ChangeableBooking,
  cls: BookedClass,
  paying: HeldPackage,
  chosen: HeldPackage,
  asked: Asked,
): { ok: true; plan: PackageChangePlan } | { ok: false; refusal: Refusal } {
  if (chosen.id === paying.id) {
    return { ok: false, refusal: { reason: 'same_package', message: `${paying.name} already pays for this class.` } }
  }
  const { now, timezone } = asked
  const { refusal, creditsCharged, startsUntil } = readOption(chosen, cls, costOf(bk, cls, paying), asked)
  if (refusal) {
    return {
      ok: false,
      refusal: { reason: refusal.reason, message: `${chosen.name} can’t pay for this class: ${refusal.message}.` },
    }
  }

  const creditsReturned = chargedOn(bk, paying)
  const warnings: ChangeWarning[] = []
  if (startsUntil) {
    warnings.push({
      code: 'starts_package',
      title: `This starts ${chosen.name}.`,
      message: `It hasn’t been used yet. Its countdown would start today and it would expire on ${formatDate(startsUntil, timezone)}.`,
    })
  }
  if (creditsReturned > 0 && paying.expiresAt !== null && paying.expiresAt <= now) {
    const one = creditsReturned === 1
    warnings.push({
      code: 'returned_credit_unusable',
      title: `${paying.name} expired on ${formatDate(paying.expiresAt, timezone)}.`,
      message: `The ${one ? 'credit goes' : `${creditsReturned} credits go`} back to it, but ${bk.clientName || 'the client'} can’t use ${one ? 'it' : 'them'} unless the package is extended.`,
    })
  }

  const moved = (p: HeldPackage, by: number) => (p.kind === 'unlimited' ? null : (p.creditsOrSessionsRemaining ?? 0) + by)
  return {
    ok: true,
    plan: {
      from: { pkg: paying, creditsReturned, remainingAfter: moved(paying, creditsReturned) },
      to: {
        pkg: chosen,
        creditsCharged,
        remainingAfter: moved(chosen, -creditsCharged),
        // One of the two is set: a package with neither was refused above.
        expiresAt: startsUntil ?? chosen.expiresAt!,
        starts: startsUntil !== null,
      },
      warnings,
    },
  }
}
