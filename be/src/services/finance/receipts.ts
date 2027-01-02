/** What the ledger reads beside its rows, by the Purchase a row names: its Receipt, and for the export who recorded it. */
import { and, eq, inArray, sql } from 'drizzle-orm'
import { db } from '../../db'
import { anyOf } from '../../db/any-of'
import { staffUsers } from '../../db/schema/identity'
import { auditLog, receipts } from '../../db/schema/ledger'
import { addOnRecorders, STAFF_SALE_ACTIONS } from '../billing/sale-processor'
import type { FinanceLine } from './totals'

/** The Purchase a row's sale is; a Refund's is its sale's. Null on pay, and on a sale imported with none. */
const purchaseOf = (r: Pick<FinanceLine, 'processed_by'>) => (r.processed_by?.sale.of === 'purchase' ? r.processed_by.sale.id : null)

const purchasesOf = (rows: readonly FinanceLine[]) => [...new Set(rows.flatMap(r => purchaseOf(r) ?? []))]

export interface RowReceipt {
  id: string
  /** As issued: `R-000123`. */
  number: string
}

export async function receiptsOf(tenantId: string, rows: readonly FinanceLine[]) {
  const ids = purchasesOf(rows)
  const found = ids.length
    ? await db
        .select({ purchaseId: receipts.purchaseId, id: receipts.id, number: receipts.displayNumber })
        .from(receipts)
        .where(and(eq(receipts.tenantId, tenantId), anyOf(receipts.purchaseId, ids)))
    : []
  const byPurchase = new Map(found.map(({ purchaseId, ...receipt }) => [purchaseId, receipt]))
  return (r: FinanceLine): RowReceipt | null => byPurchase.get(purchaseOf(r) ?? '') ?? null
}

/** Who typed in each sale staff added, by name; nobody for one the customer made. */
export async function recordedByOf(tenantId: string, rows: readonly FinanceLine[]) {
  const ids = purchasesOf(rows)
  const purchaseId = sql<string>`${auditLog.payload}->>'purchaseId'`
  const found = ids.length
    ? await db
        .select({ purchaseId, name: staffUsers.name })
        .from(auditLog)
        .innerJoin(staffUsers, and(eq(staffUsers.tenantId, tenantId), eq(staffUsers.id, auditLog.actorStaffId)))
        .where(and(eq(auditLog.tenantId, tenantId), inArray(auditLog.action, STAFF_SALE_ACTIONS)))
    : []
  const entries = new Map(found.map(f => [f.purchaseId, f.name]))
  const byPurchase = new Map([...(await addOnRecorders(tenantId, ids.filter(id => !entries.has(id)))), ...entries])
  return (r: FinanceLine): string | null => byPurchase.get(purchaseOf(r) ?? '') ?? null
}
