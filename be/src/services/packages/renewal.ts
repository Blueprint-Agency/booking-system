import { addDays, localDate } from '../../lib/studio-time'
import { isCurrentStanding, packageStanding, type PackageStanding, type PackageValidity } from './validity'

/**
 * How many of the studio's calendar days before its end a package counts as
 * ending soon. Also how far ahead the expiry reminder email is sent
 * (`expire.ts`), which goes to fewer packages: Credit Bundles with credits left,
 * and only where the studio has switched it on.
 */
export const ENDING_SOON_DAYS = 7

/** At or under this many credits or sessions a package is running low, as on the customer page's balance bar. */
export const RUNNING_LOW_AT = 1

export interface RenewalSigns {
  /** `packageStanding`, but `ended` whenever the package is Voided, whatever its date or balance. */
  standing: PackageStanding
  /**
   * Running or spent, and its last day is within `ENDING_SOON_DAYS` on the
   * studio's clock. A spent one still shows its date, and a credit returned to
   * it has to be used by then.
   */
  endsSoon: boolean
  /** Spent, or down to the last credit or session. Never an Unlimited Plan, nor a package past using. */
  runningLow: boolean
}

/** What staff are shown about when a package will need renewing. */
export function renewalSigns(
  p: PackageValidity & { active: boolean },
  timezone: string,
  now: Date,
): RenewalSigns {
  const standing = p.voided ? 'ended' : packageStanding(p, now)
  const lastNoticeDay = addDays(localDate(timezone, now), ENDING_SOON_DAYS)
  return {
    standing,
    endsSoon:
      (standing === 'running' || standing === 'used_up') &&
      p.expiresAt !== null &&
      localDate(timezone, p.expiresAt) <= lastNoticeDay,
    runningLow:
      p.kind !== 'unlimited' &&
      (isCurrentStanding(standing) || standing === 'used_up') &&
      (p.creditsOrSessionsRemaining ?? 0) <= RUNNING_LOW_AT,
  }
}
