/**
 * What every **Staff Sale** shares, whatever it sells: who may be sold to, how
 * the price and the note are checked, and when a request sent again is the same
 * one. `packages/staff-sale.ts` sells a package with it,
 * `workshops/staff-sale.ts` a workshop place, and
 * `catalog/merch-staff-sale.ts` Merch.
 */
import { isDeepStrictEqual } from 'node:util'
import { and, eq } from 'drizzle-orm'
import { db } from '../../db'
import { clients } from '../../db/schema/identity'
import { auditLog } from '../../db/schema/ledger'
import { BadRequestError, ConflictError, NotFoundError } from '../../shared/errors'
import { sgdText, toCents, toSgd } from '../../shared/money'
import type { LineReduction } from './purchase-lines'

export const STAFF_SALE_METHODS = ['card', 'paynow', 'cash', 'bank_transfer', 'gift'] as const
export type StaffSaleMethod = (typeof STAFF_SALE_METHODS)[number]

/**
 * The member must be this studio's, and not blocked: something sold to somebody
 * who cannot sign in is something nobody can use. Held for the whole sale, with
 * the lock the trial rule takes (`assertNoTrialInEntity`).
 */
export async function holdMember(tenantId: string, clientId: string): Promise<void> {
  const [member] = await db
    .select({ deletedAt: clients.deletedAt })
    .from(clients)
    .where(and(eq(clients.tenantId, tenantId), eq(clients.id, clientId)))
    .for('no key update')
  if (!member) throw new NotFoundError('client_not_found')
  if (member.deletedAt) throw new ConflictError('client_blocked')
}

export interface StaffPrice {
  gift: boolean
  priceCents: number
  /** Trimmed; empty when staff gave none. */
  note: string
}

/** The price staff typed: a gift is free, and a gift or any price that is not the catalogue's says why. */
export function staffPrice(
  input: { method: StaffSaleMethod; priceSgd: string; note?: string | null },
  catalogueSgd: string,
): StaffPrice {
  const gift = input.method === 'gift'
  const priceCents = toCents(input.priceSgd)
  const note = input.note?.trim() ?? ''
  if (gift && priceCents !== 0) {
    throw new BadRequestError('invalid_price', { message: 'A gift is free, so its price must be S$0.' })
  }
  if (!note && (gift || priceCents !== toCents(catalogueSgd))) {
    throw new BadRequestError('reason_required', {
      message: gift
        ? 'Add a note saying why this is a gift.'
        : `The price is ${sgdText(toCents(catalogueSgd))} now. Add a note saying why this one is different.`,
    })
  }
  return { gift, priceCents, note }
}

/** What staff's price takes off, on the Receipt. */
export const staffReduction = (gift: boolean, priceSgd: string): LineReduction => ({
  source: 'staff',
  id: null,
  label: gift ? 'Gift' : 'Discount',
  priceSgd,
})

/**
 * Staff have already taken what the form showed, so a sale that comes to
 * anything else would record money nobody has. `changed` names what can have
 * moved since the form opened.
 */
export function assertAgreedTotal(gift: boolean, totalCents: number, shownSgd: string, changed: string): void {
  if (!gift && totalCents === 0) {
    throw new BadRequestError('invalid_price', { message: 'Nothing is being paid, so choose Gift as the payment method.' })
  }
  if (totalCents !== toCents(shownSgd)) {
    throw new ConflictError('conflict', {
      message: `This now comes to ${sgdText(totalCents)}, not ${sgdText(toCents(shownSgd))}, because ${changed} has changed. Close this form and open it again.`,
    })
  }
}

/**
 * A request already answered gets the same answer only when it asks for the
 * same thing. The form can be changed after a reply that never arrived, and
 * "added" would then be said of a price or a package that was not. What was
 * asked the first time is the sale's own audit entry, under the same keys.
 */
export async function assertSameRequest(
  tenantId: string,
  entry: { table: 'client_packages' | 'bookings' | 'merch_orders'; id: string; action: string },
  again: Record<string, unknown>,
  sale: { totalSgd: string; listedUnder: string },
): Promise<void> {
  const [first] = await db
    .select({ payload: auditLog.payload })
    .from(auditLog)
    .where(
      and(
        eq(auditLog.tenantId, tenantId),
        eq(auditLog.targetTable, entry.table),
        eq(auditLog.targetId, entry.id),
        eq(auditLog.action, entry.action),
      ),
    )
    .limit(1)
  // Invariant: the sale and this entry commit together.
  if (!first) throw new Error(`staff sale of ${entry.id} has no audit entry`)
  const asked = first.payload as Record<string, unknown>
  if (isDeepStrictEqual(Object.fromEntries(Object.keys(again).map(key => [key, asked[key]])), again)) return
  throw new ConflictError('conflict', {
    message: `This was already added, at ${sgdText(toCents(sale.totalSgd))}, before your last change. Close this form and check the customer’s ${sale.listedUnder}.`,
  })
}

/** The request id is another sale's: the form was changed to another kind of item after a reply that never arrived. */
export const requestAlreadyUsed = () =>
  new ConflictError('conflict', {
    message:
      'This form has already added something else, so this was not added. Close this form, reload the page and check what was added first.',
  })

/**
 * Who processed the sale, as the audit log keeps it. Not compared when a request
 * names nobody: a portal from before the form asked, sending again what the
 * release before this one recorded, is told it was added and not that it was
 * refused. A new sale that names nobody is refused (`chosenProcessor`).
 */
export const askedProcessor = (processedBy: string | null | undefined) => (processedBy ? { processedBy } : {})

/** The price as the audit log keeps it, so 150 and 150.00 are one request. */
export const askedPrice = (priceSgd: string): string => toSgd(toCents(priceSgd))
