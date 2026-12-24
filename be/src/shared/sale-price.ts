import { z } from 'zod'
import { BadRequestError } from './errors'
import { toCents } from './money'

/**
 * The price a studio types for anything it sells. Whole cents only, and either
 * free or at least what Stripe will charge a card: a price in between can be
 * saved and advertised, and never bought.
 */

/** Stripe refuses a smaller SGD charge. */
const MIN_CHARGE_CENTS = 50

/** The most a `numeric(10,2)` price column holds. */
const MAX_PRICE_SGD = 99_999_999.99

const PRICE_MESSAGE = 'A price must be a number of dollars, like 120.00.'
const PRICE_MAXIMUM_MESSAGE = 'A price can be at most S$99,999,999.99.'
export const PRICE_CENTS_MESSAGE = 'A price can have at most two decimals, for the cents, like 120.50.'
const PRICE_MINIMUM_MESSAGE = 'A price must be S$0 for free, or at least S$0.50, the least a card can be charged.'

const AMOUNT = /^(\d+\.?\d*|\.\d+)$/

export const refusePrice = (message: string): never => {
  throw new BadRequestError('invalid_price', { message })
}

export const isWholeCents = (sgd: number): boolean => Number(sgd.toFixed(2)) === sgd

/** Free, or enough for a card to be charged. */
export const isChargeable = (cents: number): boolean => cents === 0 || cents >= MIN_CHARGE_CENTS

/**
 * Refuses a price too small to charge. `stored` is what the row already sells
 * at: a form sends every field back, so a price from before this rule may be
 * saved again as it was, beside the field the admin is changing.
 */
export function assertChargeablePrice(priceSgd: string | null | undefined, stored?: string | null): void {
  if (priceSgd == null) return
  const cents = toCents(priceSgd)
  if (isChargeable(cents)) return
  if (stored != null && toCents(stored) === cents) return
  refusePrice(PRICE_MINIMUM_MESSAGE)
}

/**
 * A price in the body of an edit, or of a list that mixes new rows with stored
 * ones: "120.00" or 120, out as a 2dp string. The service that has the stored
 * row must call `assertChargeablePrice`.
 */
export const editedPriceField = z
  .union([z.string(), z.number()], { errorMap: () => ({ message: PRICE_MESSAGE }) })
  .transform(v => {
    const text = String(v).trim()
    const sgd = AMOUNT.test(text) ? Number(text) : refusePrice(PRICE_MESSAGE)
    if (sgd > MAX_PRICE_SGD) refusePrice(PRICE_MAXIMUM_MESSAGE)
    if (!isWholeCents(sgd)) refusePrice(PRICE_CENTS_MESSAGE)
    return sgd.toFixed(2)
  })

/** A price in the body that makes a new row. */
export const priceField = editedPriceField.transform(priceSgd => {
  assertChargeablePrice(priceSgd)
  return priceSgd
})
