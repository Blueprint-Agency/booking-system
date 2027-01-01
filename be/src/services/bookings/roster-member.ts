/**
 * What an attendance row says about its member beyond their name: the package
 * that paid for the booking, as it stands now, and how to reach them. Shared by
 * the class page's roster (`services/schedule/detail.ts`) and the check-in
 * desk's (`./check-in.ts`), so the two never word a package differently.
 */
import { and, eq } from 'drizzle-orm'
import { bookings } from '../../db/schema/bookings'
import { clients } from '../../db/schema/identity'
import { purchases } from '../../db/schema/ledger'
import { classPackages, clientPackages, ptPackages } from '../../db/schema/packages'
import { isPlaceholderEmail } from '../auth/account-access'
import { renewalSigns, type RenewalSigns } from '../packages/renewal'
import { packageDisplayName } from './book'

/** The package columns a roster read selects, from the joins in `rosterPackageJoins`. */
export const rosterPackageColumns = {
  kind: clientPackages.kind,
  classPackageName: classPackages.name,
  ptPackageName: ptPackages.name,
  remaining: clientPackages.creditsOrSessionsRemaining,
  expiresAt: clientPackages.expiresAt,
  active: clientPackages.active,
  purchaseStatus: purchases.status,
}

/** Left joins, in order, from `bookings` to what `rosterPackageColumns` reads. Each stays inside the booking's Tenant. */
export const rosterPackageJoins = {
  clientPackages: and(eq(clientPackages.tenantId, bookings.tenantId), eq(clientPackages.id, bookings.clientPackageId)),
  classPackages: and(
    eq(classPackages.tenantId, bookings.tenantId),
    eq(classPackages.id, clientPackages.sourceClassPackageId),
  ),
  ptPackages: and(eq(ptPackages.tenantId, bookings.tenantId), eq(ptPackages.id, clientPackages.sourcePtPackageId)),
  purchases: and(eq(purchases.tenantId, bookings.tenantId), eq(purchases.id, clientPackages.purchaseId)),
}

interface RosterPackageRow {
  kind: typeof clientPackages.$inferSelect.kind | null
  classPackageName: string | null
  ptPackageName: string | null
  remaining: number | null
  expiresAt: Date | null
  active: boolean | null
  purchaseStatus: typeof purchases.$inferSelect.status | null
}

export interface RosterPackage extends RenewalSigns {
  name: string
  kind: NonNullable<RosterPackageRow['kind']>
  /** Credits or sessions left now; null on an Unlimited Plan, which has no count. */
  remaining: number | null
  /** Null while Dormant. */
  expiresAt: Date | null
  voided: boolean
}

/** The package behind a booking, or null when none paid: ClassPass did, or an imported visit names none. */
export function rosterPackage(r: RosterPackageRow, timezone: string, now: Date): RosterPackage | null {
  if (r.kind === null) return null
  const voided = r.purchaseStatus === 'refunded'
  const remaining = r.kind === 'unlimited' ? null : (r.remaining ?? 0)
  return {
    name: packageDisplayName(r.kind, r.classPackageName ?? r.ptPackageName),
    kind: r.kind,
    remaining,
    expiresAt: r.expiresAt,
    voided,
    ...renewalSigns(
      {
        kind: r.kind,
        expiresAt: r.expiresAt,
        creditsOrSessionsRemaining: remaining,
        active: r.active ?? false,
        voided,
      },
      timezone,
      now,
    ),
  }
}

export const rosterPackageJson = (p: RosterPackage | null) =>
  p && {
    name: p.name,
    kind: p.kind,
    remaining: p.remaining,
    expires_at: p.expiresAt?.toISOString() ?? null,
    standing: p.standing,
    voided: p.voided,
    ends_soon: p.endsSoon,
    running_low: p.runningLow,
  }

/** How to reach a member. For Admins only: an Instructor's response never carries it. */
export interface RosterContact {
  phone: string | null
  email: string | null
}

export const rosterContactColumns = { phone: clients.phone, email: clients.email }

/** Null for a phone never given, and for a placeholder address, which reaches nobody. */
export function rosterContact(r: { phone: string | null; email: string }): RosterContact {
  return { phone: r.phone?.trim() || null, email: isPlaceholderEmail(r.email) ? null : r.email }
}
