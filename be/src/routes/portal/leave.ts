import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { zValidator } from '@hono/zod-validator'
import { z } from 'zod'
import * as svc from '../../services/leave/requests'
import { SUPPORTING_DOCUMENT_MAX_BYTES } from '../../services/leave/rules'
import { ERROR_CODES } from '../../shared/error-codes'
import { tenantId } from '../../middleware/tenant'
import { MULTIPART_ENVELOPE_BYTES, uploadedFile } from '../uploaded-file'
import { explainInvalid } from '../explain-invalid'
import { plainDate } from '../../shared/plain-date'

/**
 * /api/v1/portal/leave — the caller's OWN leave, whichever role they hold.
 *
 * Leave belongs to a staff member, admin or instructor (be/docs/adr/0009), so
 * this is mounted at the portal ROOT like the leave calendar, not in either
 * role's subtree: the parent's staffAuth + requireActiveStaff is its access
 * control (see routes/portal/index.ts).
 *
 * The acting staff member is always `staffUserId` from the auth context and is
 * never read from the body or the query, so nobody can file, withdraw or read
 * leave as someone else. Approve / reject / revoke are the admin queue's
 * (routes/portal/admin/leave.ts) and are not mounted here.
 */

const submitSchema = z.object({
  // The one place a new Leave Type fails at runtime instead of at compile time
  // — every other per-type structure is a Record keyed by the union.
  type: z.enum(['annual', 'medical', 'study'], { message: 'A leave type is annual, medical or study.' }),
  start_date: plainDate('A start date'),
  end_date: plainDate('An end date'),
  // Only valid on a single date — the service refuses it on a range.
  half_day: z
    .enum(['none', 'morning', 'afternoon'], { message: 'A half day is none, morning or afternoon.' })
    .default('none'),
  reason: z
    .string({ message: 'A reason must be text.' })
    .trim()
    .min(1, 'Give a reason for the leave.')
    .max(500, 'A reason can be at most 500 characters.'),
})
const explainSubmit = explainInvalid('That leave request is not valid.')

const YEAR_MESSAGE = 'A leave year must be a year like 2026.'
const yearQuery = z.object({
  year: z.coerce.number({ message: YEAR_MESSAGE }).int(YEAR_MESSAGE).min(1, YEAR_MESSAGE).max(9999, YEAR_MESSAGE).optional(),
})

function serialize(r: svc.LeaveRequestRow) {
  return {
    id: r.id,
    type: r.type,
    start_date: r.startDate,
    end_date: r.endDate,
    half_day: r.halfDay,
    days: Number(r.days),
    leave_year: r.leaveYear,
    status: r.status,
    reason: r.reason,
    decision_reason: r.decisionReason,
    decided_at: r.decidedAt,
    created_at: r.createdAt,
    // The key itself is never sent anywhere — only whether there is one, so the
    // portal knows to offer the link that mints a signed URL.
    has_supporting_document: r.supportingDocumentR2Key !== null,
  }
}

const app = new Hono()
  .get('/', zValidator('query', yearQuery, explainInvalid('That leave year is not valid.')), async c => {
    // No year given means the current leave year — which year that is, is the
    // service's call, so the route passes through what it was given or nothing.
    const res = await svc.getOwnLeave(
      tenantId(c),
      c.get('staffUserId'),
      c.req.valid('query').year,
    )
    return c.json({
      leave_year: res.leave_year,
      balances: res.balances,
      requests: res.requests.map(serialize),
    })
  })
  .post('/', zValidator('json', submitSchema, explainSubmit), async c => {
    const body = c.req.valid('json')
    const row = await svc.submitLeaveRequest(tenantId(c), {
      staffUserId: c.get('staffUserId'), // forced — never from the body
      type: body.type,
      startDate: body.start_date,
      endDate: body.end_date,
      halfDay: body.half_day,
      reason: body.reason,
    })
    c.set('auditTarget', { table: 'leave_requests', id: row.id })
    return c.json({ ...serialize(row), sessions_to_cover: row.sessionsToCover.map(svc.heldSessionJson) }, 201)
  })
  /**
   * Attach a Supporting Document — multipart, field name `file`.
   *
   * The upload comes THROUGH the API rather than straight to storage from the
   * browser: type and size are then checked on the server, and the private
   * bucket needs no CORS. `bodyLimit` stops an oversized body before it is
   * buffered at all; the service re-checks the real byte length, because a
   * content-length header is only a claim.
   *
   * The body limit is the FILE limit plus room for the multipart envelope
   * (boundaries, part headers, filename): the body is always larger than the
   * file it carries, so capping it at the file limit exactly refused a file
   * just under the maximum. The exact byte rule stays the service's.
   */
  .post(
    '/:id/document',
    bodyLimit({
      maxSize: SUPPORTING_DOCUMENT_MAX_BYTES + MULTIPART_ENVELOPE_BYTES,
      onError: c =>
        c.json(
          {
            error: ERROR_CODES.document_too_large,
            message: `A Supporting Document can be at most ${SUPPORTING_DOCUMENT_MAX_BYTES / (1024 * 1024)}MB.`,
          },
          413,
        ),
    }),
    zValidator('param', z.object({ id: z.string().uuid() })),
    async c => {
      const { id } = c.req.valid('param')
      const file = await uploadedFile(c, { code: 'document_required', message: 'Attach a JPG, PNG or PDF file.' })
      const row = await svc.attachSupportingDocument({
        tenantId: tenantId(c),
        staffUserId: c.get('staffUserId'), // forced — their own request only
        id,
        contentType: file.type,
        bytes: new Uint8Array(await file.arrayBuffer()),
      })
      c.set('auditTarget', { table: 'leave_requests', id })
      return c.json(serialize(row))
    },
  )
  // A signed GET, minted per click. The service refuses an instructor anyone's
  // but their own; an admin passes, as through the admin queue's route.
  .get('/:id/document', zValidator('param', z.object({ id: z.string().uuid() })), async c =>
    c.json(
      await svc.supportingDocumentUrl(
        svc.leaveViewer(c.get('staffRow')),
        c.req.valid('param').id,
      ),
    ),
  )
  .post('/:id/withdraw', zValidator('param', z.object({ id: z.string().uuid() })), async c => {
    const { id } = c.req.valid('param')
    const row = await svc.transitionOwnLeaveRequest(
      tenantId(c),
      'withdraw',
      c.get('staffUserId'),
      id,
    )
    c.set('auditTarget', { table: 'leave_requests', id })
    return c.json(serialize(row))
  })
  .post('/:id/cancel', zValidator('param', z.object({ id: z.string().uuid() })), async c => {
    const { id } = c.req.valid('param')
    const row = await svc.transitionOwnLeaveRequest(
      tenantId(c),
      'cancel',
      c.get('staffUserId'),
      id,
    )
    c.set('auditTarget', { table: 'leave_requests', id })
    return c.json(serialize(row))
  })

export default app
