import { Hono, type Context } from 'hono'
import { zValidator } from '@hono/zod-validator'
import { z } from 'zod'
import { getFinance, UNATTRIBUTED } from '../../../services/finance/list'
import { NO_ENTITY } from '../../../services/finance/entity'
import { getFinanceOverview } from '../../../services/finance/overview'
import { financeCsv } from '../../../services/finance/csv'
import { tenantTimezone } from '../../../services/tenants/tenants'
import { MONEY_EVENT_TYPES } from '../../../services/finance/events'
import { METHOD_CATEGORIES } from '../../../services/finance/methods'
import {
  updatePayrollAmount,
  createManualPayroll,
  deleteManualPayroll,
  payrollAuditTable,
  MAX_PAY_SGD,
  type PayrollKind,
} from '../../../services/payroll/list'
import {
  payrollSaveMessage,
  payrollSaveStatus,
  type PayrollSaveReason,
} from '../../../services/payroll/save-reasons'
import { tenantId } from '../../../middleware/tenant'
import { csvFile } from '../../../shared/csv'
import { dateTime } from '../../../shared/date-time'

// Finance: every Money Event in a period — money in and money out — with the
// studio's five figures over it. Replaces the admin Payroll surface; the
// instructor's own Teaching log stays where it is.
// See docs/md/spec-finance.md and be/docs/adr/0002-finance-replaces-payroll.md.
//
// Read/write for admins (gated in routes/portal/admin/index.ts).
// Only Instructor Pay and Manual Entries are writable — there is deliberately no
// endpoint that edits a purchase or a Refund, because those are the payment
// provider's record and not ours to restate.
//
// A save that didn't happen answers with its reason; the status comes from
// `payrollSaveStatus` and the sentence from `payrollSaveMessage` — this file
// decides neither. Body shape matches the error boundary's, `{ error, message }`.

// The filter accepts exactly the Types that exist — adding one to the service
// adds it here, and a stale copy can no longer drift out of the enum.
const financeType = z.enum(MONEY_EVENT_TYPES)

// An Entity id (a retired one still names its history), or "none" for the rows
// filed under no Entity — workshops, merch, manual entries. Another studio's id
// is well-formed and matches nothing.
const entity = z.union([z.string().uuid(), z.literal(NO_ENTITY)]).optional()

const listQuery = z.object({
  instructor_id: z.string().uuid().optional(),
  class_type_id: z.string().uuid().optional(),
  /** What kind of transaction, in the studio's words. */
  type: financeType.optional(),
  /** Free-text over the member's or the instructor's name. */
  q: z.string().trim().min(1).optional(),
  // A Location id, or the Unattributed bucket — the rows that record no Location.
  location: z.union([z.string().uuid(), z.literal(UNATTRIBUTED)]).optional(),
  entity,
  needs_pay: z.enum(['true', 'false']).optional(),
  /** How it was paid, by category. Money out is never paid any way, so it drops out. */
  method: z.enum(METHOD_CATEGORIES).optional(),
  from: dateTime('A from time').optional(),
  to: dateTime('A to time').optional(),
})

// The summary follows the period and the Entity alone: every other table filter
// is a question about rows, not about the Entity (FIN-37, FIN-65).
const overviewQuery = z.object({
  from: dateTime('A from time').optional(),
  to: dateTime('A to time').optional(),
  entity,
})

const patchParam = z.object({
  kind: z.enum(['class', 'pt', 'workshop', 'manual']),
  id: z.string().uuid(),
})
const patchBody = z.object({
  // No `.min(0)` here: a negative amount is refused by `updatePayrollAmount` as
  // `invalid_amount`, so the admin reads the typed reason rather than a zod dump.
  instructor_pay_sgd: z.number().nullable(),
  // Targets a specific instructor's pay row when a session has more than one
  // (main + supporting). Omitted → back-compat: writes the session's own pay
  // column. Required for kind='workshop' (no single default-pay column there).
  instructor_id: z.string().uuid().optional(),
})

// A Manual Entry says why it exists and when, or it is money out nobody can
// account for: a label of spaces records nothing, and `Date.parse` would
// read "1" as a date in 2000.
const createManualBody = z.object({
  instructor_id: z.string().uuid(),
  // Negative is a deduction: an instructor overpaid before pays it back here.
  amount_sgd: z.number().min(-MAX_PAY_SGD).max(MAX_PAY_SGD),
  label: z.string().trim().min(1),
  entry_date: dateTime('An entry date').optional(),
})

const manualParam = z.object({ id: z.string().uuid() })

/** The failure response for a pay write — one shape for both handlers. */
const saveFailure = (c: Context, kind: PayrollKind, reason: PayrollSaveReason) =>
  c.json({ error: reason, message: payrollSaveMessage(reason, kind) }, payrollSaveStatus[reason])

const filterFrom = (q: z.infer<typeof listQuery>) => ({
  instructorId: q.instructor_id,
  classTypeId: q.class_type_id,
  types: q.type ? [q.type] : undefined,
  q: q.q,
  location: q.location,
  entity: q.entity,
  needsPayOnly: q.needs_pay === 'true',
  methods: q.method ? [q.method] : undefined,
  from: q.from ? new Date(q.from) : undefined,
  to: q.to ? new Date(q.to) : undefined,
})

const app = new Hono()
  // Every Money Event for the filtered period, plus the five tiles and the
  // per-instructor pay breakdown. Tiles cover the WHOLE range, never a page.
  .get('/', zValidator('query', listQuery), async c => {
    const { rows, totals, instructor_totals, unpriced_count } = await getFinance(
      tenantId(c),
      filterFrom(c.req.valid('query')),
    )
    return c.json({ rows, totals, instructor_totals, unpriced_count })
  })
  // The period's headline figures: sales by category, members and class
  // popularity. Its own period, independent of the ledger's filters — an
  // "overview" narrowed to one instructor is not an overview — except the
  // Entity, which narrows it as it narrows the table.
  .get('/overview', zValidator('query', overviewQuery), async c => {
    const { from, to, entity } = c.req.valid('query')
    return c.json(
      await getFinanceOverview(tenantId(c), {
        from: from ? new Date(from) : undefined,
        to: to ? new Date(to) : undefined,
        entity,
      }),
    )
  })
  // The same rows the table got, as a file. Same filters, same read — so the
  // bookkeeper's CSV can never disagree with what the admin was looking at.
  .get('/export', zValidator('query', listQuery), async c => {
    const summary = await getFinance(tenantId(c), filterFrom(c.req.valid('query')))
    return c.body(csvFile(financeCsv(summary, await tenantTimezone(tenantId(c)))), 200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': 'attachment; filename="finance.csv"',
    })
  })
  // Create a Manual Entry — money owed an instructor that no session accounts
  // for. entry_date defaults to now.
  .post('/manual', zValidator('json', createManualBody), async c => {
    const body = c.req.valid('json')
    const actorStaffId = c.get('staffUserId')
    const row = await createManualPayroll(
      tenantId(c),
      {
        instructorId: body.instructor_id,
        amountSgd: body.amount_sgd,
        label: body.label,
        entryDate: body.entry_date ? new Date(body.entry_date) : undefined,
      },
      actorStaffId,
    )
    c.set('auditTarget', { table: 'manual_payroll_entries', id: row.id })
    return c.json({ id: row.id }, 201)
  })
  .delete('/manual/:id', zValidator('param', manualParam), async c => {
    const { id } = c.req.valid('param')
    const res = await deleteManualPayroll(tenantId(c), id)
    if (!res.ok) return saveFailure(c, 'manual', res.reason)
    c.set('auditTarget', { table: 'manual_payroll_entries', id })
    return c.json({ ok: true })
  })
  // Inline edit of one session's Instructor Pay. null clears it back to Unpriced.
  .patch('/pay/:kind/:id', zValidator('param', patchParam), zValidator('json', patchBody), async c => {
    const { kind, id } = c.req.valid('param')
    const { instructor_pay_sgd, instructor_id } = c.req.valid('json')
    const res = await updatePayrollAmount(
      tenantId(c),
      kind,
      id,
      instructor_pay_sgd,
      instructor_id,
    )
    if (!res.ok) return saveFailure(c, kind, res.reason)
    c.set('auditTarget', { table: payrollAuditTable[kind], id })
    return c.json({ ok: true })
  })

export default app
