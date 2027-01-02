/**
 * Who **Sold** a sale (be/CONTEXT.md § Money), `processed_by` in code and
 * columns: the customer it was sold to, or a staff member. Finance shows, filters and exports it, the customer's page
 * shows it, and both change it through `setSaleProcessor`.
 *
 * What staff chose is stored, and always wins. Where nobody chose, a sale the
 * customer made themselves (the card checkout, PayNow in the app, a free item)
 * reads as theirs, and any other (added by staff before this was asked, or
 * imported) as Not set.
 *
 * It is not who typed the sale in: that is the staff sale's own audit entry,
 * which the export has under Recorded by.
 */
import { and, asc, eq, getTableName, inArray, isNull, like, ne, sql, type AnyColumn, type SQL } from 'drizzle-orm'
import type { PgTable } from 'drizzle-orm/pg-core'
import { db } from '../../db'
import { anyOf } from '../../db/any-of'
import type { TableName } from '../../db/table-names'
import { bookings } from '../../db/schema/bookings'
import { merchOrders } from '../../db/schema/catalog'
import { staffUsers } from '../../db/schema/identity'
import { auditLog, manualAdjustments, purchases, stripePayments } from '../../db/schema/ledger'
import { clientPackages } from '../../db/schema/packages'
import { paynowPayments } from '../../db/schema/paynow'
import { BadRequestError, ConflictError, NotFoundError } from '../../shared/errors'
import { ADD_ON_ATTACHED_REASON } from '../packages/add-on-sale'

/** The customer, where a staff member's id would say anyone else. */
export const CUSTOMER = 'customer'
/** The Finance filter's value for a sale nobody is recorded for. */
export const NOT_SET = 'not_set'

/**
 * The row that says who processed a sale: its Purchase, or, for a sale that names
 * none, its own. That is a package or a workshop place imported or from before
 * every sale had a Purchase, and the order of a free item a member took.
 */
export const SALE_ROWS = ['purchase', 'package', 'booking', 'order'] as const
export interface SaleRef {
  of: (typeof SALE_ROWS)[number]
  id: string
}

export const saleRef = (purchaseId: string | null, own: SaleRef): SaleRef =>
  purchaseId === null ? own : { of: 'purchase', id: purchaseId }

const TABLE = {
  purchase: purchases,
  package: clientPackages,
  booking: bookings,
  order: merchOrders,
} as const satisfies Record<SaleRef['of'], PgTable>
const tableName = (of: SaleRef['of']) => getTableName(TABLE[of]) as TableName

export interface SaleProcessor {
  by: 'customer' | 'staff' | typeof NOT_SET
  staffId: string | null
  staffName: string | null
}

const UNSET: SaleProcessor = { by: NOT_SET, staffId: null, staffName: null }

/** As the API sends it, beside the row that `setSaleProcessor` changes. `name` is what the screen and the CSV say. */
export interface ProcessedByView {
  by: SaleProcessor['by']
  staff_id: string | null
  name: string
  sale: SaleRef
}

/** `customerName` is null once the customer is permanently deleted. */
export const processedByView = (sale: SaleRef, p: SaleProcessor, customerName: string | null): ProcessedByView => ({
  by: p.by,
  staff_id: p.staffId,
  name: p.by === 'staff' ? (p.staffName ?? 'Staff') : p.by === 'customer' ? (customerName ?? 'Customer') : 'Not set',
  sale,
})

/**
 * Whether the query's `purchases` row is a sale the customer did not make
 * themselves. Staff's say so in the metadata, which goes when the customer is
 * permanently deleted, so what outlives it is read too: the payment the studio
 * took by hand, the package given free, the workshop ticket kept as a gift, and
 * the Merch Order that has its Purchase's id, as only a Staff Sale's does.
 */
const madeForTheCustomer = sql<boolean>`(
  coalesce(purchases.metadata->>'sold_by' = 'staff', false)
  or purchases.source_sale_id is not null
  or coalesce(purchases.metadata->'workshop_ticket'->>'gift' = 'true', false)
  or exists (select 1 from stripe_payments taken where taken.purchase_id = purchases.id and taken.provider = 'manual')
  or exists (select 1 from client_packages given where given.purchase_id = purchases.id and given.complimentary)
  or exists (select 1 from merch_orders sold where sold.id = purchases.id))`

/** Who processed each of `sales`. One that is not there reads as Not set. */
export async function saleProcessors(
  tenantId: string,
  sales: readonly SaleRef[],
): Promise<(sale: SaleRef) => SaleProcessor> {
  const found = new Map<string, SaleProcessor>()
  const idsOf = (of: SaleRef['of']) => [...new Set(sales.filter(s => s.of === of).map(s => s.id))]
  const keep = (
    of: SaleRef['of'],
    rows: { id: string; by: 'customer' | 'staff' | null; staffId: string | null; staffName: string | null }[],
  ) => {
    for (const { id, by, staffId, staffName } of rows) found.set(`${of}:${id}`, { by: by ?? NOT_SET, staffId, staffName })
  }
  const processor = (staffId: AnyColumn) => and(eq(staffUsers.tenantId, tenantId), eq(staffUsers.id, staffId))

  const purchaseIds = idsOf('purchase')
  if (purchaseIds.length > 0) {
    keep(
      'purchase',
      await db
        .select({
          id: purchases.id,
          by: sql<'customer' | 'staff' | null>`case
            when ${purchases.processedBy} is not null then ${purchases.processedBy}::text
            when ${madeForTheCustomer} then null
            else 'customer' end`,
          staffId: purchases.processedByStaffId,
          staffName: staffUsers.name,
        })
        .from(purchases)
        .leftJoin(staffUsers, processor(purchases.processedByStaffId))
        .where(and(eq(purchases.tenantId, tenantId), anyOf(purchases.id, purchaseIds))),
    )
  }
  for (const of of ['package', 'booking', 'order'] as const) {
    const ids = idsOf(of)
    if (ids.length === 0) continue
    const table = TABLE[of]
    const rows = await db
      .select({ id: table.id, by: table.processedBy, staffId: table.processedByStaffId, staffName: staffUsers.name })
      .from(table)
      .leftJoin(staffUsers, processor(table.processedByStaffId))
      .where(and(eq(table.tenantId, tenantId), anyOf(table.id, ids)))
    // Only a member's own checkout makes an order that names no Purchase.
    keep(of, of === 'order' ? rows.map(r => ({ ...r, by: r.by ?? 'customer' })) : rows)
  }
  return sale => found.get(`${sale.of}:${sale.id}`) ?? UNSET
}

/** What the two columns hold. */
export interface ProcessorColumns {
  processedBy: 'customer' | 'staff'
  processedByStaffId: string | null
}

/**
 * The person staff chose, checked: this sale's customer, or a staff member of
 * this studio. A sale made now is processed by someone on the staff now; an
 * older one may have been by somebody who has since left.
 */
export async function chosenProcessor(
  tenantId: string,
  chosen: string | null | undefined,
  { pastStaff = false }: { pastStaff?: boolean } = {},
): Promise<ProcessorColumns> {
  if (!chosen) {
    throw new BadRequestError('processed_by_required', {
      message: 'Choose who sold this. If the form does not ask, reload the page and try again.',
    })
  }
  if (chosen === CUSTOMER) return { processedBy: 'customer', processedByStaffId: null }
  const [staff] = await db
    .select({ id: staffUsers.id })
    .from(staffUsers)
    .where(
      and(
        eq(staffUsers.tenantId, tenantId),
        eq(staffUsers.id, chosen),
        pastStaff ? ne(staffUsers.status, 'pending') : eq(staffUsers.status, 'active'),
        pastStaff ? undefined : isNull(staffUsers.deletedAt),
      ),
    )
    .limit(1)
  if (!staff) {
    throw new BadRequestError('processed_by_invalid', {
      message: 'Sold by must be the customer or someone on your staff. Reload the page and choose again.',
    })
  }
  return { processedBy: 'staff', processedByStaffId: staff.id }
}

/** The stored value as the API takes it: `customer`, a staff id, or null for Not set. */
const asChosen = (p: SaleProcessor): string | null => (p.by === 'customer' ? CUSTOMER : p.staffId)

export interface SaleProcessorChange {
  /** The row changed, for the audit entry. */
  target: { table: TableName; id: string }
  from: string | null
  to: string | null
  /** The sale as it stands, by the row that says it. */
  sale: SaleRef
  now: SaleProcessor
}

/**
 * Say, or correct, who processed a sale already made, however it was made. It
 * can be anyone `chosenProcessor` allows, and never nobody.
 *
 * Returns what it was and is, for the caller's audit entry. The same, where it
 * was theirs already: then nothing was written.
 */
export function setSaleProcessor(
  tenantId: string,
  asked: SaleRef,
  chosen: string | null | undefined,
): Promise<SaleProcessorChange> {
  return db.transaction(async () => {
    const sale = await owningRow(tenantId, asked)
    const table = TABLE[sale.of]
    const thisOne = and(eq(table.tenantId, tenantId), eq(table.id, sale.id), isASale[sale.of])
    // Held to the end, so two changes at once are each recorded from what they replaced.
    const [held] = await db.select({ id: table.id }).from(table).where(thisOne).for('update')
    if (!held) throw new NotFoundError('purchase_not_found')
    // Given a Purchase while this waited for it: a Refund opens one (`./refunds.ts`).
    if ((await owningRow(tenantId, sale)).of !== sale.of) {
      throw new ConflictError('conflict', { message: 'This sale has just changed. Reload the page and try again.' })
    }
    const from = asChosen((await saleProcessors(tenantId, [sale]))(sale))
    const columns = await chosenProcessor(tenantId, chosen, { pastStaff: true })
    // Already theirs: nothing to write, and no change to record.
    if ((columns.processedByStaffId ?? CUSTOMER) !== from) await db.update(table).set(columns).where(thisOne)
    const now = (await saleProcessors(tenantId, [sale]))(sale)
    return { target: { table: tableName(sale.of), id: sale.id }, from, to: asChosen(now), sale, now }
  })
}

/** What of each table is a sale made. */
const isASale: Record<SaleRef['of'], SQL | undefined> = {
  // An open one is no sale yet, and an abandoned one never will be.
  purchase: inArray(purchases.status, ['paid', 'refunded']),
  package: undefined,
  // A class or a private session is paid for by a package.
  booking: eq(bookings.kind, 'workshop'),
  order: undefined,
}

/** A sale that has a Purchase, even one opened since the page was read, is said there. */
async function owningRow(tenantId: string, sale: SaleRef): Promise<SaleRef> {
  if (sale.of === 'purchase') return sale
  if (sale.of === 'order') {
    const [row] = await db
      .select({ purchaseId: orderPurchaseId })
      .from(merchOrders)
      .leftJoin(stripePayments, orderPayment)
      .leftJoin(purchases, orderStaffSale)
      .where(and(eq(merchOrders.tenantId, tenantId), eq(merchOrders.id, sale.id)))
      .limit(1)
    return saleRef(row?.purchaseId ?? null, sale)
  }
  const table = TABLE[sale.of]
  const [row] = await db
    .select({ purchaseId: table.purchaseId })
    .from(table)
    .where(and(eq(table.tenantId, tenantId), eq(table.id, sale.id)))
    .limit(1)
  return saleRef(row?.purchaseId ?? null, sale)
}

/** A Merch Order's payment, which names its Purchase. */
export const orderPayment = and(
  eq(stripePayments.tenantId, merchOrders.tenantId),
  eq(stripePayments.paymentIntentId, merchOrders.stripePaymentIntentId),
)
/** The Purchase of a Merch Order staff sold, which has the order's own id (`catalog/merch-staff-sale.ts`). */
export const orderStaffSale = and(eq(purchases.tenantId, merchOrders.tenantId), eq(purchases.id, merchOrders.id))
/** The Purchase of a Merch Order, over both joins. */
export const orderPurchaseId = sql<string | null>`coalesce(${purchases.id}, ${stripePayments.purchaseId})`

/** The audit entries a Staff Sale leaves, each naming its Purchase. */
export const STAFF_SALE_ACTIONS = ['package_added', 'workshop_place_added', 'merch_sold', 'add_on_sold']

export interface SaleDetails {
  /** Who typed a Staff Sale in. Null for any other sale, and for one from before that was recorded. */
  addedBy: string | null
  /**
   * Who confirmed the money of a sale paid by PayNow to the studio: whoever confirmed it, paid in the
   * app, and whoever recorded the sale, paid at the desk. Null where nobody is known, and on any other sale.
   */
  paynowConfirmedBy: string | null
}

/** What a sale's details say beside its Finance row. */
export async function saleDetails(tenantId: string, asked: SaleRef): Promise<SaleDetails> {
  const sale = await owningRow(tenantId, asked)
  if (sale.of !== 'purchase') return { addedBy: null, paynowConfirmedBy: null }
  const [added] = await db
    .select({ name: staffUsers.name })
    .from(auditLog)
    .innerJoin(staffUsers, and(eq(staffUsers.tenantId, tenantId), eq(staffUsers.id, auditLog.actorStaffId)))
    .where(
      and(
        eq(auditLog.tenantId, tenantId),
        inArray(auditLog.action, STAFF_SALE_ACTIONS),
        sql`${auditLog.payload}->>'purchaseId' = ${sale.id}`,
      ),
    )
    .limit(1)
  const [confirmed] = await db
    .select({ name: staffUsers.name })
    .from(paynowPayments)
    .innerJoin(staffUsers, and(eq(staffUsers.tenantId, tenantId), eq(staffUsers.id, paynowPayments.decidedByStaffId)))
    .where(
      and(
        eq(paynowPayments.tenantId, tenantId),
        eq(paynowPayments.purchaseId, sale.id),
        sql`${paynowPayments.status} = 'confirmed'`,
      ),
    )
    .limit(1)
  const confirmer = confirmed?.name ?? (await confirmerOnRecord(tenantId, sale.id))
  const recorder = (await paidByPaynowAtTheDesk(tenantId, sale.id)) ? (added?.name ?? (await addOnRecorders(tenantId, [sale.id])).get(sale.id)) : null
  const names = new Set([confirmer, recorder].filter(name => name != null))
  return { addedBy: added?.name ?? null, paynowConfirmedBy: [...names].join(', ') || null }
}

/** Who confirmed a sale whose confirmation was undone since: that moved its PayNow Payment to another Purchase, and the audit log still names them. */
async function confirmerOnRecord(tenantId: string, purchaseId: string): Promise<string | undefined> {
  const [entry] = await db
    .select({ name: staffUsers.name })
    .from(auditLog)
    .innerJoin(staffUsers, and(eq(staffUsers.tenantId, tenantId), eq(staffUsers.id, auditLog.actorStaffId)))
    .where(
      and(
        eq(auditLog.tenantId, tenantId),
        eq(auditLog.action, 'paynow_payment_confirmed'),
        sql`${auditLog.payload}->>'purchaseId' = ${purchaseId}`,
      ),
    )
    .limit(1)
  return entry?.name
}

/** Whether staff recorded any of a sale's payments as PayNow they had taken. Given back since, it was taken first. */
async function paidByPaynowAtTheDesk(tenantId: string, purchaseId: string): Promise<boolean> {
  const [payment] = await db
    .select({ id: stripePayments.id })
    .from(stripePayments)
    .where(
      and(
        eq(stripePayments.tenantId, tenantId),
        eq(stripePayments.purchaseId, purchaseId),
        eq(stripePayments.provider, 'manual'),
        eq(stripePayments.method, 'paynow'),
        inArray(stripePayments.status, ['succeeded', 'refunded']),
      ),
    )
    .limit(1)
  return payment !== undefined
}

/**
 * Who recorded each Add-On staff sold before that left an audit entry of its own,
 * by Purchase, read for all of them at once: the plan's history names them, written in the sale's own transaction and so at
 * the same instant.
 */
export async function addOnRecorders(tenantId: string, purchaseIds: readonly string[]): Promise<Map<string, string>> {
  if (purchaseIds.length === 0) return new Map()
  const rows = await db
    .select({ id: purchases.id, name: staffUsers.name })
    .from(purchases)
    .innerJoin(
      manualAdjustments,
      and(
        eq(manualAdjustments.tenantId, tenantId),
        sql`${manualAdjustments.clientPackageId}::text = ${purchases.metadata}->>'client_package_id'`,
        eq(manualAdjustments.createdAt, purchases.createdAt),
        like(manualAdjustments.reason, `${ADD_ON_ATTACHED_REASON}%`),
      ),
    )
    .innerJoin(staffUsers, and(eq(staffUsers.tenantId, tenantId), eq(staffUsers.id, manualAdjustments.actedByStaffId)))
    .where(and(eq(purchases.tenantId, tenantId), anyOf(purchases.id, purchaseIds), eq(purchases.kind, 'cross_location_add_on')))
  return new Map(rows.map(r => [r.id, r.name]))
}

export interface ProcessorChoice {
  id: string
  name: string
  /** No longer on the staff: still named on their sales, and never offered on a new one. */
  left: boolean
  /** Whether any sale names them, so a filter offers a leaver only where it would find something. */
  hasSales: boolean
}

/** Everyone who works or has worked at the studio, by name. */
export async function processorChoices(tenantId: string): Promise<ProcessorChoice[]> {
  const sales = sql.join(
    SALE_ROWS.map(tableName).map(
      table => sql`exists (select 1 from ${sql.identifier(table)} sale where sale.processed_by_staff_id = staff_users.id)`,
    ),
    sql` or `,
  )
  return db
    .select({
      id: staffUsers.id,
      name: staffUsers.name,
      left: sql<boolean>`(${staffUsers.status} <> 'active' or ${staffUsers.deletedAt} is not null)`,
      hasSales: sql<boolean>`(${sales})`,
    })
    .from(staffUsers)
    .where(and(eq(staffUsers.tenantId, tenantId), ne(staffUsers.status, 'pending')))
    .orderBy(asc(sql`lower(${staffUsers.name})`), asc(staffUsers.id))
}
