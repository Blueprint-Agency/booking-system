/**
 * Activation (spec §3): the moment a Dormant package starts its clock — the
 * first booking it pays for (for a PT package, its first session being put on
 * the calendar — be/docs/adr/0011). Every kind waits Dormant from purchase;
 * this file is the one place the stamp is written, so the class path and the
 * PT path cannot disagree about it.
 *
 * Any number of packages in a Family may be Activated at once (be/docs/adr/0010):
 * the member picks which one pays, and picking a Dormant one while another runs
 * starts its clock there and then. Both writers already hold the row locked
 * FOR UPDATE inside a transaction.
 */
import { and, eq, inArray, isNotNull, lte, or, sql } from 'drizzle-orm'
import { bookings } from '../../db/schema/bookings'
import { clientPackages } from '../../db/schema/packages'
import { manualAdjustments } from '../../db/schema/ledger'
import { isVoided, recordExpired, type Tx } from './ledger'
import { effectiveExpiry, isDormant } from './validity'
import { ConflictError } from '../../shared/errors'
import { now as clockNow } from '../../lib/clock'
import { zoneFormat } from '../../lib/studio-time'
import { tenantTimezone } from '../tenants/tenants'

/**
 * Flip `active` off on the member's own packages whose expiry has passed —
 * the nightly sweep, run early for one member, so the booking path never reads
 * a package that ended at midnight as one that can still pay.
 */
export async function sweepExpired(
  tx: Tx,
  tenantId: string,
  clientId: string,
  now: Date,
): Promise<void> {
  const ended = await tx
    .update(clientPackages)
    .set({ active: false })
    .where(
      and(
        eq(clientPackages.tenantId, tenantId),
        eq(clientPackages.clientId, clientId),
        eq(clientPackages.active, true),
        isNotNull(clientPackages.expiresAt),
        lte(clientPackages.expiresAt, now),
      ),
    )
    .returning({ id: clientPackages.id, clientId: clientPackages.clientId, remaining: clientPackages.creditsOrSessionsRemaining })
  await recordExpired(tx, tenantId, ended)
}

/**
 * Stamp the expiry on a Dormant package. `expiresAt` was computed by the
 * caller through `activationExpiry`, from the booking moment and the length
 * frozen on the row. A PT package names the session whose scheduling
 * Activated it (be/docs/adr/0011), the one session whose cancel can undo it.
 */
export async function activatePackage(
  tx: Tx,
  tenantId: string,
  clientPackageId: string,
  expiresAt: Date,
  activatedByPtSessionId: string | null = null,
): Promise<void> {
  await tx
    .update(clientPackages)
    .set({ expiresAt, activatedByPtSessionId })
    .where(and(eq(clientPackages.tenantId, tenantId), eq(clientPackages.id, clientPackageId)))
}

const expiryDay = (timezone: string) =>
  zoneFormat(timezone, 'en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' })
const expiryTime = (timezone: string) =>
  zoneFormat(timezone, 'en-GB', { hour: 'numeric', minute: '2-digit', hour12: true })

/**
 * A Dormant package is judged by the expiry it would get by Activating at
 * `now`, the moment scheduling would start its clock (be/docs/adr/0011). The
 * refusal names the expiry on the studio's clock.
 */
export function assertPackageCoversSession(
  pkg: Parameters<typeof effectiveExpiry>[0],
  startsAt: Date,
  now: Date,
  timezone: string,
): Date {
  const until = effectiveExpiry(pkg, now)
  if (!until) throw new ConflictError('package_not_consumable')
  if (startsAt <= until) return until
  throw new ConflictError('package_expires_before_session', {
    expires_at: until.toISOString(),
    message: `The package paying for this session ends at ${expiryTime(timezone).format(until)} on ${expiryDay(timezone).format(until)}. Choose a time no later than that.`,
  })
}

/**
 * A PT package Activates when its first session is put on the calendar, not
 * when the member asks for one (be/docs/adr/0011): a package the request left
 * Dormant starts its clock now, from the scheduling moment, and records this
 * session as the one that started it. A package already running keeps its
 * date. The row is locked, so two requests on one Dormant package scheduled
 * at once Activate it once. A manual session's seat Activates its package the
 * same way (services/pt-sessions/manual.ts).
 */
export async function activateOnSchedule(
  tx: Tx,
  tenantId: string,
  clientPackageId: string,
  session: { id: string; startsAt: Date },
): Promise<void> {
  const [pkg] = await tx
    .select({
      kind: clientPackages.kind,
      expiresAt: clientPackages.expiresAt,
      durationMonths: clientPackages.durationMonths,
      validityDays: clientPackages.validityDays,
    })
    .from(clientPackages)
    .where(and(eq(clientPackages.tenantId, tenantId), eq(clientPackages.id, clientPackageId)))
    .for('update')
    .limit(1)
  if (!pkg) return
  const until = assertPackageCoversSession(pkg, session.startsAt, clockNow(), await tenantTimezone(tenantId))
  if (isDormant(pkg)) await activatePackage(tx, tenantId, clientPackageId, until, session.id)
}

/**
 * The session that Activated a PT package has been cancelled: return the
 * package to Dormant unless the cancel was late (be/docs/adr/0011). Only that
 * session undoes it — a package Activated by another, or by staff's hand, is
 * left alone — and only once, since going back to Dormant clears the pointer.
 * Balance is the cancel's business, not this: whatever it returned stays. The
 * move is written to the ledger as a zero-delta row, like an expiry edit.
 *
 * An Admin taking back a session recorded by mistake (`takingBack`) reverses it
 * however late, but not while another booking that wasn't given back still
 * sits on the package: that one keeps the clock running.
 */
export async function reverseActivationOnCancel(
  tx: Tx,
  input: {
    tenantId: string
    clientId: string
    clientPackageId: string
    ptSessionId: string
    /** Inside the PT cancellation window, by whoever cancelled. */
    late: boolean
    takingBack?: boolean
    actedByStaffId?: string | null
  },
): Promise<void> {
  if (input.late && !input.takingBack) return
  const [pkg] = await tx
    .select({ id: clientPackages.id })
    .from(clientPackages)
    .where(
      and(
        eq(clientPackages.tenantId, input.tenantId),
        eq(clientPackages.id, input.clientPackageId),
        eq(clientPackages.clientId, input.clientId),
        eq(clientPackages.activatedByPtSessionId, input.ptSessionId),
      ),
    )
    .for('update')
    .limit(1)
  if (!pkg) return
  // A Voided package has ended and stays exactly as the Void left it: no expiry
  // cleared, no row written. Read now the row is held, so a Void that was
  // waiting on it is seen; callers do not gate this on a read of their own.
  if (await isVoided(tx, input.tenantId, input.clientPackageId)) return

  if (input.takingBack) {
    const [held] = await tx
      .select({ id: bookings.id })
      .from(bookings)
      .where(
        and(
          eq(bookings.tenantId, input.tenantId),
          eq(bookings.clientPackageId, input.clientPackageId),
          sql`${bookings.ptSessionId} is distinct from ${input.ptSessionId}`,
          or(inArray(bookings.state, ['confirmed', 'no_show']), eq(bookings.refundOutcome, 'forfeited')),
        ),
      )
      .limit(1)
    if (held) return
  }

  await tx
    .update(clientPackages)
    // Dormant again, and live if anything is left: one that had ended since was
    // switched off. A Voided one returned above.
    .set({
      expiresAt: null,
      activatedByPtSessionId: null,
      active: sql`coalesce(${clientPackages.creditsOrSessionsRemaining}, 0) > 0`,
    })
    .where(and(eq(clientPackages.tenantId, input.tenantId), eq(clientPackages.id, input.clientPackageId)))

  await tx.insert(manualAdjustments).values({
    tenantId: input.tenantId,
    clientId: input.clientId,
    clientPackageId: input.clientPackageId,
    delta: 0,
    reason: 'pt_activation_reversed',
    actedByStaffId: input.actedByStaffId ?? null,
  })
}
