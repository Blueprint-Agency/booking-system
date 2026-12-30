/**
 * The change history of one pay row: who changed the amount, when, from what
 * and to what.
 *
 * It is read from the audit log, which every route that writes pay gives the
 * amounts to: Finance's own (`payDetail`), a session's own form (`payEdits`), and
 * whatever schedules one (`firstPay`). `middleware/audit.ts` writes the rows.
 * There is no table of its own: the audit row is already the record of who and
 * when, and a second copy could disagree with it.
 *
 * Pay written before the amounts were recorded is not here.
 */
import { and, desc, eq, inArray, sql } from 'drizzle-orm'
import type { AuditEntry } from '../../middleware/audit'
import { db } from '../../db'
import { anyOf } from '../../db/any-of'
import { staffUsers } from '../../db/schema/identity'
import { auditLog } from '../../db/schema/ledger'
import { manualPayrollEntries } from '../../db/schema/schedule'
import { readRosters, type PayMove } from '../schedule/roster'
import { payrollAuditTable, rosterKind, type PayrollKind } from './list'
import type { PaySaved } from './save-reasons'

/** What a pay edit's audit row records, under `payload.detail.pay`. Null is Unpriced. */
interface PayChangeDetail {
  instructor_id: string
  from_sgd: number | null
  to_sgd: number | null
  /** Set while the session was being scheduled: its first amount, not a change of one. */
  first?: true
}

/** What adding or deleting a Manual Entry records, under `payload.detail.manual_entry`. */
interface ManualEntryDetail {
  instructor_id: string
  amount_sgd: number
  label: string
  entry_date: string
}

export function payDetail(saved: PaySaved): Record<string, unknown> {
  const pay: PayChangeDetail = { instructor_id: saved.instructorId, from_sgd: saved.fromSgd, to_sgd: saved.toSgd }
  return { pay }
}

type SessionKind = Exclude<PayrollKind, 'manual'>

/** One audit row for each person whose pay a session's own form changed. */
export const payEdits = (kind: SessionKind, id: string, moves: readonly PayMove[]): AuditEntry[] =>
  moves.map(m => ({
    table: payrollAuditTable[kind],
    id,
    detail: payDetail({ ok: true, ...m }),
  }))

/** One audit row for each amount on sessions just scheduled. Whoever has none is Unpriced, and has no history yet. */
export async function firstPay(tenantId: string, kind: SessionKind, ids: string[]): Promise<AuditEntry[]> {
  const rosters = await readRosters(tenantId, rosterKind[kind], ids)
  return [...rosters].flatMap(([id, roster]) =>
    roster.flatMap(({ instructorId, paySgd }): AuditEntry[] => {
      if (paySgd == null) return []
      const pay: PayChangeDetail = { instructor_id: instructorId, from_sgd: null, to_sgd: paySgd, first: true }
      return [{ table: payrollAuditTable[kind], id, detail: { pay } }]
    }),
  )
}

export function manualEntryDetail(entry: typeof manualPayrollEntries.$inferSelect): Record<string, unknown> {
  const manual_entry: ManualEntryDetail = {
    instructor_id: entry.instructorId,
    amount_sgd: Number(entry.amountSgd),
    label: entry.label,
    entry_date: entry.entryDate.toISOString(),
  }
  return { manual_entry }
}

export interface PayRow {
  kind: PayrollKind
  id: string
  instructorId: string | null
}

export interface PayChange {
  /** `added` is the first amount: a Manual Entry's own, or a session's set while scheduling it. */
  event: 'added' | 'changed'
  at: string
  /** Null when whoever did it is not on the studio's staff list (the platform's operator). */
  by: string | null
  from_sgd: number | null
  to_sgd: number | null
}

const changedPay = sql<PayChangeDetail | null>`${auditLog.payload}->'detail'->'pay'`
const addedEntry = sql<ManualEntryDetail | null>`${auditLog.payload}->'detail'->'manual_entry'`

/** Newest first. Empty where nothing is recorded, another studio's row included. */
export async function payHistory(
  tenantId: string,
  row: { kind: PayrollKind; id: string; instructorId?: string },
): Promise<PayChange[]> {
  const rows = await db
    .select({ at: auditLog.createdAt, by: staffUsers.name, pay: changedPay, entry: addedEntry })
    .from(auditLog)
    .leftJoin(staffUsers, and(eq(staffUsers.id, auditLog.actorStaffId), eq(staffUsers.tenantId, tenantId)))
    .where(
      and(
        eq(auditLog.tenantId, tenantId),
        eq(auditLog.targetTable, payrollAuditTable[row.kind]),
        eq(auditLog.targetId, row.id),
        sql`(${changedPay} is not null or ${addedEntry} is not null)`,
        // A session pays several people, each with a history of their own.
        row.instructorId && row.kind !== 'manual'
          ? sql`${changedPay}->>'instructor_id' = ${row.instructorId.toLowerCase()}`
          : undefined,
      ),
    )
    .orderBy(desc(auditLog.createdAt), desc(auditLog.id))
  return rows.flatMap(({ at, by, pay, entry }): PayChange[] => {
    const seen = { at: at.toISOString(), by }
    // Saving the amount already there changed nothing.
    if (pay) {
      const event = pay.first ? 'added' : 'changed'
      return pay.from_sgd === pay.to_sgd ? [] : [{ event, ...seen, from_sgd: pay.from_sgd, to_sgd: pay.to_sgd }]
    }
    return entry ? [{ event: 'added', ...seen, from_sgd: null, to_sgd: entry.amount_sgd }] : []
  })
}

export interface EditedPay {
  pay_kind: PayrollKind
  id: string
  instructor_id: string | null
}

/** Which of `rows` have had their amount changed, so a screen offers a history only where there is one. */
export async function editedPay(tenantId: string, rows: readonly PayRow[]): Promise<EditedPay[]> {
  if (rows.length === 0) return []
  const found = await db
    .selectDistinct({
      table: auditLog.targetTable,
      id: auditLog.targetId,
      instructorId: sql<string>`${changedPay}->>'instructor_id'`,
    })
    .from(auditLog)
    .where(
      and(
        eq(auditLog.tenantId, tenantId),
        inArray(auditLog.targetTable, Object.values(payrollAuditTable)),
        anyOf(auditLog.targetId, [...new Set(rows.map(r => r.id))]),
        sql`${changedPay}->'from_sgd' is distinct from ${changedPay}->'to_sgd'`,
        sql`${changedPay}->'first' is null`,
      ),
    )
  const changed = new Set(found.map(f => `${f.table}:${f.id}:${f.instructorId}`))
  return rows
    .filter(r => changed.has(`${payrollAuditTable[r.kind]}:${r.id}:${r.instructorId}`))
    .map(r => ({ pay_kind: r.kind, id: r.id, instructor_id: r.instructorId }))
}
