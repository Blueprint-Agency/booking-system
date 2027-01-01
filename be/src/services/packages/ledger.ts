/**
 * The credit ledger — the ONLY code that writes `client_packages.credits_or_sessions_remaining`
 * and `client_packages.active` for a credit/session movement.
 *
 * Why it exists: `active` is what `bookClass` filters candidate packages on, and
 * `computeActive` (./validity.ts) is the stated rule for it. A refund that bumped the
 * balance with raw SQL and never re-derived the flag would leave a bundle that hit zero
 * (active=false) and was then refunded holding credits nothing would spend.
 * Every movement goes through here, so the flag can't drift from the balance.
 *
 * Contract:
 *   - `debit` / `refund` take the caller's transaction handle — they NEVER open their own,
 *     so a movement commits or rolls back with the booking change that caused it.
 *   - The package row is locked FOR UPDATE inside the movement (re-locking a row the caller
 *     already locked in the same transaction is a no-op), so the read-modify-write is safe.
 *   - Overdraw is refused here, so every caller gets the same typed error.
 *   - A debit from a package on hold (being refunded, or its payment disputed) is
 *     refused here too, so no path that spends can forget to ask. A return to one lands as usual.
 *   - Whether a session or credit lands on a package is decided here and nowhere
 *     else, after the row is held: a return to a Voided package moves nothing
 *     and answers `landed: false`, which every caller records (`n_a`).
 *   - Each movement writes a **Credit movement** (`credit_movements`): the cause,
 *     the booking it was for, who did it and the balance after — the history the member
 *     and staff read. A forfeit that leaves the balance alone (Late cancel, Keep credit,
 *     No-show) and an expiry are recorded too, through `recordMovement` / `recordExpired`.
 *   - Each movement also writes a `manual_adjustments` row (the free-text audit) unless
 *     the caller opts out — see `audit` below.
 *
 * Still writes these columns outside this module, deliberately:
 *   - `packages/adjust.ts` — admin manual adjust / set balance / set expiry. Already
 *     recomputes `active` correctly and owns portal-facing error codes. It records
 *     each edit through `recordAdjustment` here.
 *   - `packages/purchase.ts` — creates rows (initial balance, not a movement).
 *   - `packages/expire.ts`, `packages/activation.ts` `sweepExpired` — the time-trigger
 *     that flips `active` on expiry; each records what it ended through `recordExpired`.
 */
import { and, eq, inArray, ne, or, sql } from 'drizzle-orm'
import type { db } from '../../db'
import { clientPackages } from '../../db/schema/packages'
import { creditMovements, manualAdjustments, purchases, stripePayments } from '../../db/schema/ledger'
import type { CancellationSource, creditMovementActorEnum, creditMovementCauseEnum } from '../../db/enums'
import { BadRequestError, ConflictError, NotFoundError } from '../../shared/errors'
import { disputeHoldsSql, refundUnderwaySql } from '../billing/balance'
import { applyMovement } from './validity'

/** The handle `db.transaction(async tx => …)` hands its callback. */
export type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]

/** A transaction, or the pooled handle for a write that is its own statement. */
type Handle = Pick<typeof db, 'select' | 'insert'>

export type CreditMovementCause = (typeof creditMovementCauseEnum.enumValues)[number]
/** Who moved the credits: the member themself, a staff member (named), or the studio's machinery. */
export type CreditMovementActor = (typeof creditMovementActorEnum.enumValues)[number]

/** Whose act a cancel was, from its source. */
export const actorOfSource = (source: CancellationSource): CreditMovementActor =>
  source === 'client' ? 'member' : source === 'system' ? 'system' : 'staff'

interface CreditMovementInput {
  /**
   * The Tenant whose credits these are. Scopes the lookup alongside the owner,
   * so a package id borrowed from another studio names nothing here — a member's
   * credits are never spendable at a studio that did not sell them.
   */
  tenantId: string
  /** Owner of the package — also scopes the lookup, so a mismatched pair can't move credits. */
  clientId: string
  clientPackageId: string
  /** Unsigned whole number of credits/sessions. `debit` subtracts it, `refund` adds it. */
  amount: number
  /** Why the movement happened — written to the audit row. */
  reason: string
  /** What the Credit movement reads as. */
  cause: CreditMovementCause
  /** Who moved it. `staff` names `actedByStaffId`. */
  actor: CreditMovementActor
  /** The booking it was for, when there is one. */
  bookingId?: string | null
  /** Staff actor, when one initiated it (admin cancel). */
  actedByStaffId?: string | null
  /** What a staff member wrote about it, kept on the Credit movement. Staff-only: never sent to the member. */
  note?: string | null
  /**
   * Write the `manual_adjustments` audit row. Default true.
   *
   * The Credit movement is written either way. `bookClass` opts out of the audit row,
   * as it always has: a class debit is on its booking, and `manual_adjustments` stays
   * the record of the reasons credits moved outside one.
   */
  audit?: boolean
  /**
   * A debit by a caller that already read, with the package row held, that it is
   * not being refunded. Asked again, a Refund recorded between the two reads
   * would throw out of a choice already made, and a promotion inside another
   * member's cancel would take that cancel down with it. The Refund's own unwind
   * waits for the row and cancels the booking instead.
   */
  refundRead?: boolean
}

interface MovementOutcome {
  remaining: number
  active: boolean
  /**
   * Whether the movement happened. A return to a **Voided** package does not:
   * the ledger holds the package row and finds its Purchase refunded, so it
   * moves nothing and writes no Credit movement and no audit row. Every caller
   * that returns a session or credit records this answer, never its own read
   * of the Voided state taken before the package was held (be/CONTEXT.md § Void).
   */
  landed: boolean
}

async function move(tx: Tx, input: CreditMovementInput, sign: 1 | -1): Promise<MovementOutcome> {
  if (!Number.isInteger(input.amount) || input.amount < 0) {
    throw new BadRequestError('invalid_credit_amount')
  }

  const [pkg] = await tx
    .select({
      kind: clientPackages.kind,
      active: clientPackages.active,
      expiresAt: clientPackages.expiresAt,
      remaining: clientPackages.creditsOrSessionsRemaining,
    })
    .from(clientPackages)
    .where(
      and(
        eq(clientPackages.tenantId, input.tenantId),
        eq(clientPackages.id, input.clientPackageId),
        eq(clientPackages.clientId, input.clientId),
      ),
    )
    .for('update')
    .limit(1)
  if (!pkg) throw new NotFoundError('client_package_not_found')

  // Read now the row is held, never before: a Refund's Void holds the row while
  // it ends the package and marks the Purchase refunded before it lets go, so a
  // return that waited for it sees the package Voided, and one that ran first
  // landed before the Void and is Voided along with the package.
  const voided = await isVoided(tx, input.tenantId, input.clientPackageId)
  if (sign === 1 && voided) return { remaining: pkg.remaining ?? 0, active: false, landed: false }
  if (sign === -1 && !input.refundRead) {
    await refuseIfOnHold(tx, input.tenantId, input.clientPackageId, {
      package_refund_in_progress: "That package is being refunded, so it can't be used.",
      package_payment_disputed: "The payment for that package is being disputed, so it can't be used.",
    })
  }

  const result = applyMovement(
    {
      kind: pkg.kind,
      expiresAt: pkg.expiresAt,
      creditsOrSessionsRemaining: pkg.remaining,
      voided,
    },
    sign * input.amount,
  )
  if (!result.ok) {
    if (result.refusal === 'overdraw') throw new ConflictError('insufficient_credits')
    if (result.refusal === 'unlimited_has_no_balance') {
      throw new BadRequestError('cannot_adjust_unlimited_package')
    }
    throw new BadRequestError('invalid_credit_amount')
  }

  // A refund into a spent package lands back on it with its expiry untouched,
  // whatever else of its Family is running (be/docs/adr/0010).
  await tx
    .update(clientPackages)
    .set({ creditsOrSessionsRemaining: result.remaining, active: result.active })
    .where(
      and(
        eq(clientPackages.tenantId, input.tenantId),
        eq(clientPackages.id, input.clientPackageId),
      ),
    )

  await tx.insert(creditMovements).values({
    tenantId: input.tenantId,
    clientId: input.clientId,
    clientPackageId: input.clientPackageId,
    bookingId: input.bookingId ?? null,
    cause: input.cause,
    delta: sign * input.amount,
    balanceAfter: result.remaining,
    actor: input.actor,
    actedByStaffId: input.actedByStaffId ?? null,
    note: input.note ?? null,
  })

  if (input.audit !== false) {
    await tx.insert(manualAdjustments).values({
      tenantId: input.tenantId,
      clientId: input.clientId,
      clientPackageId: input.clientPackageId,
      delta: sign * input.amount,
      reason: input.reason,
      actedByStaffId: input.actedByStaffId ?? null,
    })
  }

  return { remaining: result.remaining, active: result.active, landed: true }
}

/**
 * The package was **Voided**: its Purchase was Refunded (be/CONTEXT.md § Void).
 * The Purchase's status is the record — the unwind's `active = false` alone is
 * indistinguishable from a package spent to zero, which a returned credit
 * rightly revives. Every re-derivation of `active` reads this, so nothing
 * brings a Voided package back.
 */
export async function isVoided(tx: Pick<Handle, 'select'>, tenantId: string, clientPackageId: string): Promise<boolean> {
  const [row] = await tx
    .select({ id: clientPackages.id })
    .from(clientPackages)
    .innerJoin(purchases, and(eq(purchases.tenantId, tenantId), eq(purchases.id, clientPackages.purchaseId)))
    .where(
      and(
        eq(clientPackages.tenantId, tenantId),
        eq(clientPackages.id, clientPackageId),
        eq(purchases.status, 'refunded'),
      ),
    )
    .limit(1)
  return row !== undefined
}

/** Why a live package pays for nothing new, as the error code every path refuses it with. */
export type PackageHold = 'package_refund_in_progress' | 'package_payment_disputed'

/**
 * Which of these packages are on hold, and why: the money that bought them is on
 * its way back, or may be. Such a package pays for nothing new.
 *  - **being refunded**: staff pressed Refund on its Purchase and it has not
 *    finished (`refundUnderwaySql`). A finished Refund is Void, not this;
 *  - **disputed**: the member's bank has asked for a payment back and not yet
 *    decided, or has taken one of several back (`disputeHoldsSql`).
 * A standalone Cross-Location Add-On's own Purchase is not read.
 *
 * About to spend one, ask in a statement of its own once the row is held: a
 * statement that waited for the row still reads payments as they stood before
 * it waited, and would miss a Refund committed meanwhile.
 */
export async function packageHolds(
  reader: Pick<Handle, 'select'>,
  tenantId: string,
  clientPackageIds: readonly string[],
): Promise<Map<string, PackageHold>> {
  if (clientPackageIds.length === 0) return new Map()
  const refunding = refundUnderwaySql({ status: stripePayments.status, requestedAt: stripePayments.refundRequestedAt })
  const disputed = disputeHoldsSql({ status: stripePayments.status, disputeStatus: stripePayments.disputeStatus })
  const rows = await reader
    .select({ id: clientPackages.id, refunding: sql<boolean>`bool_or(${refunding})` })
    .from(clientPackages)
    .innerJoin(purchases, and(eq(purchases.tenantId, tenantId), eq(purchases.id, clientPackages.purchaseId)))
    .innerJoin(stripePayments, and(eq(stripePayments.tenantId, tenantId), eq(stripePayments.purchaseId, purchases.id)))
    .where(
      and(
        eq(clientPackages.tenantId, tenantId),
        inArray(clientPackages.id, [...clientPackageIds]),
        ne(purchases.status, 'refunded'),
        or(refunding, disputed),
      ),
    )
    .groupBy(clientPackages.id)
  return new Map(rows.map(r => [r.id, r.refunding ? 'package_refund_in_progress' : 'package_payment_disputed']))
}

/** Refuse a package on hold, saying why in the caller's own words. */
export async function refuseIfOnHold(
  reader: Pick<Handle, 'select'>,
  tenantId: string,
  clientPackageId: string,
  messages: Record<PackageHold, string>,
): Promise<void> {
  const hold = (await packageHolds(reader, tenantId, [clientPackageId])).get(clientPackageId)
  if (hold) throw new ConflictError(hold, { message: messages[hold] })
}

/** Package rows already read (and held, when one is about to pay), each with whether it is on hold and why. */
export async function withPackageHolds<T extends { id: string }>(
  reader: Pick<Handle, 'select'>,
  tenantId: string,
  rows: readonly T[],
): Promise<Array<T & { refundInProgress: boolean; paymentDisputed: boolean }>> {
  const holds = await packageHolds(reader, tenantId, rows.map(r => r.id))
  return rows.map(r => ({
    ...r,
    refundInProgress: holds.get(r.id) === 'package_refund_in_progress',
    paymentDisputed: holds.get(r.id) === 'package_payment_disputed',
  }))
}

export async function lockPackages(
  tx: Tx,
  tenantId: string,
  of: { packageIds?: readonly string[]; clientIds?: readonly string[] },
): Promise<void> {
  const named = [
    ...(of.packageIds?.length ? [inArray(clientPackages.id, [...of.packageIds])] : []),
    ...(of.clientIds?.length ? [inArray(clientPackages.clientId, [...of.clientIds])] : []),
  ]
  if (!named.length) return
  await tx
    .select({ id: clientPackages.id })
    .from(clientPackages)
    .where(and(eq(clientPackages.tenantId, tenantId), or(...named)))
    .orderBy(clientPackages.id)
    .for('update')
}

/** Spend `amount` credits/sessions. Throws 409 `insufficient_credits` rather than overdrawing. */
export function debitCredits(tx: Tx, input: CreditMovementInput): Promise<MovementOutcome> {
  return move(tx, input, -1)
}

/** Return `amount` credits/sessions. Re-derives `active`, so an emptied bundle becomes spendable again. */
export function refundCredits(tx: Tx, input: CreditMovementInput): Promise<MovementOutcome> {
  return move(tx, input, 1)
}

interface RecordedMovement {
  tenantId: string
  clientId: string
  clientPackageId: string
  cause: CreditMovementCause
  actor: CreditMovementActor
  /** The change the caller already made to the balance; 0 for a forfeit. */
  delta?: number
  bookingId?: string | null
  actedByStaffId?: string | null
  /** A staff adjustment's reason. */
  note?: string | null
}

/**
 * Record a Credit movement whose balance change (if any) is already written —
 * a forfeit (`kept`, `no_show`), or a staff edit `adjust.ts` made. The balance
 * after is read back from the package, in the caller's transaction.
 */
export async function recordMovement(tx: Handle, m: RecordedMovement): Promise<void> {
  const [pkg] = await tx
    .select({ remaining: clientPackages.creditsOrSessionsRemaining })
    .from(clientPackages)
    .where(and(eq(clientPackages.tenantId, m.tenantId), eq(clientPackages.id, m.clientPackageId)))
    .limit(1)
  if (!pkg) throw new NotFoundError('client_package_not_found')
  await tx.insert(creditMovements).values({
    tenantId: m.tenantId,
    clientId: m.clientId,
    clientPackageId: m.clientPackageId,
    bookingId: m.bookingId ?? null,
    cause: m.cause,
    delta: m.delta ?? 0,
    balanceAfter: pkg.remaining,
    actor: m.actor,
    actedByStaffId: m.actedByStaffId ?? null,
    note: m.note ?? null,
  })
}

/**
 * A forfeit: the credit a cancel kept (a Late cancel, an over-cap one, a staff
 * Keep credit), recorded as a `kept` Credit movement. A Voided package has no
 * credit to keep, so nothing is recorded and the answer is `false`: the caller
 * settles the cancel as `n_a`. Nothing moves, but the package row is held
 * before Voided is read, as a return holds it: a Refund's Void holds the row
 * while it ends the package, so a keep that waited for it finds it Voided and
 * one that ran first is Voided along with the package. The row is the last lock
 * a cancel takes, so holding it here changes no lock order.
 */
export async function keepCredit(
  tx: Handle,
  m: Pick<RecordedMovement, 'tenantId' | 'clientId' | 'clientPackageId' | 'actor' | 'bookingId' | 'actedByStaffId'>,
): Promise<boolean> {
  await tx
    .select({ id: clientPackages.id })
    .from(clientPackages)
    .where(and(eq(clientPackages.tenantId, m.tenantId), eq(clientPackages.id, m.clientPackageId)))
    .for('update')
    .limit(1)
  if (await isVoided(tx, m.tenantId, m.clientPackageId)) return false
  await recordMovement(tx, { ...m, cause: 'kept' })
  return true
}

/**
 * Whether a forfeit (`kept` or `no_show`) still holds its credit. The forfeit
 * stays in the history for good, so one whose credit went back to the same
 * package afterwards is told by the later return beside it: a No-show booking
 * moved to another package (`services/bookings/package-change.ts`) forfeits
 * that one's credit, and this one's no longer. `m` is the name
 * `credit_movements` goes by in the query, never user input.
 */
export const forfeitStandsSql = (m: string) => {
  const movement = sql.raw(m)
  return sql<boolean>`not exists (
    select 1 from ${creditMovements} back
    where back.tenant_id = ${movement}.tenant_id
      and back.client_package_id = ${movement}.client_package_id
      and back.booking_id = ${movement}.booking_id
      and back.cause = 'returned'
      and back.created_at > ${movement}.created_at
  )`
}

/**
 * A staff edit to a package: the `manual_adjustments` audit row and its Credit
 * movement, together. `delta` is what the edit already did to the balance —
 * 0 for an expiry, Home Location, Bound instructor or Add-On edit.
 */
export async function recordAdjustment(
  tx: Handle,
  a: { tenantId: string; clientId: string; clientPackageId: string; delta: number; reason: string; actedByStaffId: string },
): Promise<void> {
  await tx.insert(manualAdjustments).values(a)
  await recordMovement(tx, {
    tenantId: a.tenantId,
    clientId: a.clientId,
    clientPackageId: a.clientPackageId,
    cause: 'adjusted',
    actor: 'staff',
    delta: a.delta,
    actedByStaffId: a.actedByStaffId,
    note: a.reason,
  })
}

/**
 * Packages an expiry sweep just ended, each recorded as `expired` with what it
 * still held. A package whose member was deleted has nobody's history to join.
 */
export async function recordExpired(
  tx: Handle,
  tenantId: string,
  ended: Array<{ id: string; clientId: string | null; remaining: number | null }>,
): Promise<void> {
  const rows = ended.flatMap(p =>
    p.clientId
      ? [{ tenantId, clientId: p.clientId, clientPackageId: p.id, cause: 'expired' as const, delta: 0, balanceAfter: p.remaining, actor: 'system' as const }]
      : [],
  )
  if (rows.length) await tx.insert(creditMovements).values(rows)
}
