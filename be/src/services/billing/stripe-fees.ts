/**
 * The **Stripe Fee**: what Stripe kept of each payment that went through it,
 * read off the payment's balance transaction and written to
 * `stripe_payments.fee_sgd`.
 *
 * Only the `captureStripeFees` job (`jobs/index.ts`) fills it, for new and past
 * payments alike. Nothing in a payment waits for it: Stripe makes the balance
 * transaction in the background, up to an hour after the payment succeeds, so
 * it is usually absent when the webhook runs. Stripe announces it with
 * `charge.updated`, which the studios' endpoints do not subscribe to
 * (`PROVIDER_WEBHOOK_EVENTS`), and the job needs no event.
 *
 * Null stays null for a fee that was not read. Nothing here estimates one.
 * Every call is a read, so a run that stops anywhere is picked up by the next.
 *
 * Not covered: the separate fee Stripe charges for a Dispute, which is on the
 * Dispute's own balance transactions.
 */
import type Stripe from 'stripe'
import { and, desc, eq, inArray, isNull, lte, ne, or, sql, type SQL } from 'drizzle-orm'
import { db, withTenant } from '../../db'
import { stripePayments } from '../../db/schema/ledger'
import { now } from '../../lib/clock'
import { outbound, retryable } from '../../lib/outbound'
import { providerAccountForTenant, stripeForAccount } from '../../lib/stripe'
import { logger } from '../../shared/logger'

/** Payments asked about per studio per run. */
const BATCH = 50
/** Between two calls: at most 5 a second, where Stripe allows 25 on one endpoint. */
const PAUSE_MS = 200

const HOUR_MS = 60 * 60_000
const DAY_MS = 24 * HOUR_MS
/** The fee is not there yet, or Stripe did not answer. */
const SOON_MS = HOUR_MS
/** The payment cannot be read as things stand. */
const LATER_MS = 7 * DAY_MS
/** The key was refused. Its permissions can be put right at Stripe, which tells us nothing, and asking costs one call. */
const REFUSED_MS = DAY_MS

type FeeReading =
  | { kind: 'fee'; sgd: string }
  /** No balance transaction yet. */
  | { kind: 'not_yet' }
  /** There is one, and it does not give a fee in SGD. */
  | { kind: 'not_available' }
  /** The key may read the payment and not its balance transaction. */
  | { kind: 'refused' }

/** The fee as a retrieved intent states it, with its charge and balance transaction expanded. */
export function readFee(intent: Pick<Stripe.PaymentIntent, 'latest_charge'>): FeeReading {
  const charge = intent.latest_charge
  if (typeof charge !== 'object' || charge === null) return { kind: 'not_yet' }
  const transaction = charge.balance_transaction
  if (!transaction) return { kind: 'not_yet' }
  // Still an id although it was asked for whole.
  if (typeof transaction === 'string') return { kind: 'refused' }
  // `fee` is in the currency of the studio's balance, which need not be the payment's.
  if (transaction.currency !== 'sgd' || !Number.isInteger(transaction.fee)) return { kind: 'not_available' }
  return { kind: 'fee', sgd: (transaction.fee / 100).toFixed(2) }
}

export type FeeCaptureResult = {
  /** Fees read and written. */
  recorded: number
  /** Payments asked about that gave no fee. */
  unread: number
  /** Stripe refused the studio's key, so nothing more was asked. */
  refused: boolean
}

/**
 * Read the missing fees of one studio's payments, newest first, on the studio's
 * own account.
 *
 * Call it with no Tenant context open: each read and write here opens its own,
 * so no transaction is held while Stripe answers.
 */
export async function captureStripeFees(
  tenantId: string,
  { until = Infinity, batch = BATCH }: { until?: number; batch?: number } = {},
): Promise<FeeCaptureResult> {
  const result: FeeCaptureResult = { recorded: 0, unread: 0, refused: false }
  const due = and(
    eq(stripePayments.tenantId, tenantId),
    // In the text, so that `stripe_payments_fee_missing_idx` can serve it.
    sql`${stripePayments.provider} = 'stripe'`,
    // Stripe keeps its fee on a Refund, so a refunded payment has one too.
    inArray(stripePayments.status, ['succeeded', 'refunded']),
    isNull(stripePayments.feeSgd),
    or(isNull(stripePayments.feeNextTryAt), lte(stripePayments.feeNextTryAt, now())),
  )
  const write = (patch: { feeSgd?: string; feeNextTryAt: Date | null }, which: SQL) =>
    withTenant(tenantId, () =>
      db
        .update(stripePayments)
        .set(patch)
        .where(and(eq(stripePayments.tenantId, tenantId), isNull(stripePayments.feeSgd), which)),
    )
  const tryAgainIn = (ms: number) => ({ feeNextTryAt: new Date(now().getTime() + ms) })

  const [waiting] = await withTenant(tenantId, () =>
    db.select({ id: stripePayments.id }).from(stripePayments).where(due).limit(1),
  )
  if (!waiting) return result

  // A payment on an account the studio has since replaced or removed, or on the
  // platform's former one (null), is beyond any key held here: no call is made.
  const account = await providerAccountForTenant(tenantId)
  await write(
    tryAgainIn(LATER_MS),
    and(
      due,
      account
        ? or(isNull(stripePayments.providerAccountId), ne(stripePayments.providerAccountId, account.accountId))
        : undefined,
    )!,
  )
  if (!account) return result

  const rows = await withTenant(tenantId, () =>
    db
      .select({
        id: stripePayments.id,
        paymentIntentId: stripePayments.paymentIntentId,
        createdAt: stripePayments.createdAt,
      })
      .from(stripePayments)
      .where(and(due, eq(stripePayments.providerAccountId, account.accountId)))
      .orderBy(desc(stripePayments.createdAt))
      .limit(batch),
  )

  const stripe = stripeForAccount(account)
  for (const [i, row] of rows.entries()) {
    if (i > 0) await new Promise(resolve => setTimeout(resolve, PAUSE_MS))
    if (Date.now() >= until) break
    const thisOne = eq(stripePayments.id, row.id)

    let reading: FeeReading
    try {
      reading = readFee(
        await outbound('stripe', 'paymentIntents.retrieve', () =>
          stripe.paymentIntents.retrieve(row.paymentIntentId, { expand: ['latest_charge.balance_transaction'] }),
        ),
      )
    } catch (err) {
      if (retryable(err)) {
        // Stripe is down, slow or asking for less. The other payments keep
        // their turn, and the next run finds out whether it has recovered.
        result.unread += 1
        await write(tryAgainIn(SOON_MS), thisOne)
        break
      }
      const status = (err as { statusCode?: unknown }).statusCode
      // 401 is a key Stripe no longer takes, 403 one without the permission.
      // Anything else is about this payment alone, such as an unknown intent.
      reading = { kind: status === 401 || status === 403 ? 'refused' : 'not_available' }
    }

    if (reading.kind === 'refused') {
      // Every other payment would get the same answer, so none is asked for.
      result.refused = true
      await write(tryAgainIn(REFUSED_MS), due!)
      logger.warn(
        { scope: 'stripe-fees', accountId: account.accountId },
        "Stripe refused the studio's key: its payment fees cannot be read",
      )
      break
    }
    if (reading.kind === 'fee') {
      result.recorded += 1
      await write({ feeSgd: reading.sgd, feeNextTryAt: null }, thisOne)
      continue
    }
    result.unread += 1
    // Stripe promises it within the hour. One still missing after a day is not
    // worth a call every hour for good.
    const young = now().getTime() - row.createdAt.getTime() < DAY_MS
    await write(tryAgainIn(reading.kind === 'not_yet' && young ? SOON_MS : LATER_MS), thisOne)
  }

  if (rows.length > 0) logger.info({ scope: 'stripe-fees', ...result }, 'stripe fees read')
  return result
}
