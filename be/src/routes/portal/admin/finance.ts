import { Hono, type Context } from 'hono'
import { zValidator } from '@hono/zod-validator'
import { z } from 'zod'
import { UNATTRIBUTED } from '../../../services/finance/list'
import { readLedger, LEDGER_SIDES, type LedgerFilter } from '../../../services/finance/ledger'
import { financeAttention } from '../../../services/finance/attention'
import { NO_ENTITY } from '../../../services/finance/entity'
import { getFinanceOverview, SALE_CATEGORIES } from '../../../services/finance/overview'
import { exportLedger } from '../../../services/finance/csv'
import { LEDGER_SORTS } from '../../../services/finance/sort'
import { MONEY_EVENT_TYPES } from '../../../services/finance/events'
import { METHOD_CATEGORIES } from '../../../services/finance/methods'
import { PAID_THROUGH } from '../../../services/finance/paid-through'
import {
  updatePayrollAmount,
  createManualPayroll,
  deleteManualPayroll,
  payrollAuditTable,
  MAX_PAY_SGD,
  type PayrollKind,
} from '../../../services/payroll/list'
import { manualEntryDetail, payDetail, payHistory } from '../../../services/payroll/history'
import {
  payrollSaveMessage,
  payrollSaveStatus,
  type PayrollSaveFailure,
} from '../../../services/payroll/save-reasons'
import {
  CUSTOMER,
  NOT_SET,
  processedByView,
  processorChoices,
  SALE_ROWS,
  saleDetails,
  setSaleProcessor,
} from '../../../services/billing/sale-processor'
import { explainInvalid } from '../../explain-invalid'
import { processedByField } from './processed-by'
import { tenantId } from '../../../middleware/tenant'
import { csvFile } from '../../../shared/csv'
import { dateTime } from '../../../shared/date-time'

// Finance: every Money Event in a period — money in and money out — with the
// studio's five figures over it. Replaces the admin Payroll surface; the
// instructor's own Teaching log stays where it is.
// See docs/md/spec-finance.md and be/docs/adr/0002-finance-replaces-payroll.md.
//
// Read/write for admins (gated in routes/portal/admin/index.ts).
// Of the money, only Instructor Pay and Manual Entries are writable — there is
// deliberately no endpoint that edits a purchase's or a Refund's amount, because
// those are the payment provider's record and not ours to restate. Who processed
// a sale is the studio's own note, and may be corrected.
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
  /** What was sold, as the summary groups it. */
  category: z.enum(SALE_CATEGORIES).optional(),
  /** One side of the money: all but instructor pay, what sold, what sold for less, what went back, or instructor pay. */
  side: z.enum(LEDGER_SIDES).optional(),
  /** Free-text over the member's or the instructor's name, and what the row was for. */
  q: z.string().trim().min(1).optional(),
  // A Location id, or the Unattributed bucket — the rows that record no Location.
  location: z.union([z.string().uuid(), z.literal(UNATTRIBUTED)]).optional(),
  entity,
  needs_pay: z.enum(['true', 'false']).optional(),
  /** How it was paid, by category. Money out is never paid any way, so it drops out. */
  method: z.enum(METHOD_CATEGORIES).optional(),
  /** In the app or outside it; or through Stripe, not through it, or that with no method recorded. Money out drops out. */
  through: z.enum(PAID_THROUGH).optional(),
  /** Who sold it: the customer, a staff id, or nobody recorded. A Refund goes with its sale, instructor pay with the instructor. */
  processed_by: z.union([z.enum([CUSTOMER, NOT_SET]), z.string().uuid().toLowerCase()]).optional(),
  from: dateTime('A from time').optional(),
  to: dateTime('A to time').optional(),
  /** The order of the rows, here and in the export alike. Newest first when left out. */
  sort: z.enum(LEDGER_SORTS).optional(),
  dir: z.enum(['asc', 'desc']).optional(),
})
// A page's worth from the top, with `row_count` saying how many there are. Left
// out, every row comes, as a portal from before this expects. Not for the export.
const ledgerQuery = listQuery.extend({ rows: z.coerce.number().int().min(1).max(1_000).optional() })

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
  // The amount the admin was looking at (null: no amount). When another is
  // stored by now, `409 pay_changed` answers with it and nothing is written.
  // Omitted by a portal from before it: written as it always was.
  expected_pay_sgd: z.number().nullable().optional(),
})
const historyQuery = z.object({ instructor_id: z.string().uuid().optional() })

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

// A sale, by the row that says who processed it: a ledger row's `processed_by.sale`.
const saleParam = z.object({ of: z.enum(SALE_ROWS), id: z.string().uuid() })
const processedByBody = z.object({ processed_by: processedByField })

/** The failure response for a pay write — one shape for both handlers. */
const saveFailure = (c: Context, kind: PayrollKind, failure: PayrollSaveFailure) =>
  c.json(
    {
      error: failure.reason,
      message: payrollSaveMessage(failure.reason, kind),
      ...(failure.reason === 'pay_changed' ? { current_pay_sgd: failure.currentSgd } : {}),
    },
    payrollSaveStatus[failure.reason],
  )

const filterFrom = (q: z.infer<typeof listQuery>): LedgerFilter => ({
  instructorId: q.instructor_id,
  classTypeId: q.class_type_id,
  types: q.type ? [q.type] : undefined,
  category: q.category,
  side: q.side,
  q: q.q,
  location: q.location,
  entity: q.entity,
  needsPayOnly: q.needs_pay === 'true',
  methods: q.method ? [q.method] : undefined,
  through: q.through,
  processedBy: q.processed_by,
  from: q.from ? new Date(q.from) : undefined,
  to: q.to ? new Date(q.to) : undefined,
  sort: q.sort && { by: q.sort, down: q.dir === 'desc' },
})

const app = new Hono()
  // Every Money Event for the filtered period, plus the five figures, what came
  // in and went out, and the per-instructor pay breakdown. The figures cover the
  // WHOLE filtered range, never a page.
  .get('/', zValidator('query', ledgerQuery), async c => {
    const { rows, ...filter } = c.req.valid('query')
    return c.json(await readLedger(tenantId(c), filterFrom(filter), rows))
  })
  // What is waiting on an admin before the money is settled: studio-wide and as
  // of now, whatever period and Entity the figures beside it are for.
  .get('/attention', async c => c.json(await financeAttention(tenantId(c))))
  // The period as a statement: Revenue by what was sold and how it was paid,
  // Expenses and Profit. Its own period, independent of the ledger's filters — an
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
    return c.body(csvFile(await exportLedger(tenantId(c), filterFrom(c.req.valid('query')))), 200, {
      'Content-Type': 'text/csv; charset=utf-8',
      // Made from the rows as they are now: never a copy from before an edit.
      'Cache-Control': 'private, no-store',
      'Content-Disposition': 'attachment; filename="finance.csv"',
    })
  })
  // Who a sale may be processed by, and whom the filter offers.
  .get('/processors', async c => {
    const staff = await processorChoices(tenantId(c))
    return c.json({ staff: staff.map(s => ({ id: s.id, name: s.name, left: s.left, has_sales: s.hasSales })) })
  })
  // What a sale's details say beside its row: who recorded it (read only by a portal from before January 2027), and who confirmed its PayNow.
  .get('/sales/:of/:id', zValidator('param', saleParam), async c => {
    const { addedBy, paynowConfirmedBy } = await saleDetails(tenantId(c), c.req.valid('param'))
    return c.json({ added_by: addedBy, paynow_confirmed_by: paynowConfirmedBy })
  })
  // Say or correct who processed any sale, its own customer's included. The one
  // thing about a sale that is the studio's to write: no money moves with it.
  .put(
    '/sales/:of/:id/processed-by',
    zValidator('param', saleParam),
    zValidator('json', processedByBody, explainInvalid('That change is not valid.')),
    async c => {
      const { target, from, to, sale, now } = await setSaleProcessor(
        tenantId(c),
        c.req.valid('param'),
        c.req.valid('json').processed_by,
      )
      if (from === to) {
        // Nothing changed, so there is nothing to file.
        c.set('auditFiled', true)
      } else {
        c.set('auditTarget', target)
        c.set('auditDetail', { processed_by: { from, to } })
      }
      // A customer is not named here: whoever asked has their name.
      return c.json({ processed_by: processedByView(sale, now, null) })
    },
  )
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
    c.set('auditDetail', manualEntryDetail(row))
    return c.json({ id: row.id }, 201)
  })
  .delete('/manual/:id', zValidator('param', manualParam), async c => {
    const { id } = c.req.valid('param')
    const res = await deleteManualPayroll(tenantId(c), id)
    if (!res.ok) return saveFailure(c, 'manual', res)
    c.set('auditTarget', { table: 'manual_payroll_entries', id })
    c.set('auditDetail', manualEntryDetail(res.entry))
    return c.json({ ok: true })
  })
  // Inline edit of one session's Instructor Pay. null clears it back to Unpriced.
  .patch('/pay/:kind/:id', zValidator('param', patchParam), zValidator('json', patchBody), async c => {
    const { kind, id } = c.req.valid('param')
    const { instructor_pay_sgd, instructor_id, expected_pay_sgd } = c.req.valid('json')
    const res = await updatePayrollAmount(
      tenantId(c),
      kind,
      id,
      instructor_pay_sgd,
      instructor_id,
      expected_pay_sgd,
    )
    if (!res.ok) return saveFailure(c, kind, res)
    c.set('auditTarget', { table: payrollAuditTable[kind], id })
    c.set('auditDetail', payDetail(res))
    return c.json({ ok: true, instructor_pay_sgd: res.toSgd, previous_pay_sgd: res.fromSgd })
  })
  // Who changed one row's amount, when, from what and to what. `instructor_id`
  // names whose, on a session that pays several.
  .get('/pay/:kind/:id/history', zValidator('param', patchParam), zValidator('query', historyQuery), async c => {
    const { kind, id } = c.req.valid('param')
    const changes = await payHistory(tenantId(c), { kind, id, instructorId: c.req.valid('query').instructor_id })
    return c.json({ changes })
  })

export default app
