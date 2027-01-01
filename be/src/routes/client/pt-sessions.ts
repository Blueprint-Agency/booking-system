import { Hono } from 'hono'
import { zValidator } from '@hono/zod-validator'
import { z } from 'zod'
import { submitPtRequest } from '../../services/pt-sessions/request'
import { cancelPtRequest } from '../../services/pt-sessions/cancel'
import { listClientPtRequests, lookupPartnerByEmail } from '../../services/pt-sessions/list'
import { tenantId } from '../../middleware/tenant'
import { plainDate } from '../../shared/plain-date'
import { explainInvalid } from '../explain-invalid'

const TIME_MESSAGE = 'A proposed time must be a time of day like 09:00.'
const time = (pattern: RegExp) => z.string({ message: TIME_MESSAGE }).regex(pattern, TIME_MESSAGE)

const slotSchema = z.object({
  proposedDate: plainDate('A proposed date'),
  startTime: time(/^([01]\d|2[0-3]):[0-5]\d$/),
  // Retired: members propose a start time only. Still accepted so an app
  // loaded before the change can submit, midnight at the day's end included.
  endTime: time(/^(([01]\d|2[0-3]):[0-5]\d|24:00)$/).optional(),
})

const requestIdParam = z.object({ id: z.string().uuid('That is not the id of a private session request.') })

const requestSchema = z.object({
  // Null or absent means "any class type".
  classTypeId: z.string().uuid().nullish(),
  locationId: z.string().uuid(),
  sessionType: z.enum(['1on1', '2on1']),
  clientPackageId: z.string().uuid(),
  // Each is a row, and a line for staff to weigh up: more times than one arrangement needs.
  slots: z.array(slotSchema).min(1).max(10, 'Suggest at most 10 times.'),
  message: z.string().max(2000).optional(),
  partner: z
    .union([
      z.object({ kind: z.literal('existing'), coClientId: z.string().uuid() }),
      z.object({ kind: z.literal('new'), name: z.string().min(1).max(160), email: z.string().email() }),
    ])
    .optional(),
})

const explainRequest = explainInvalid('That private session request is not valid.')

function serializeRequest(r: Awaited<ReturnType<typeof listClientPtRequests>>[number]) {
  return {
    id: r.id,
    class_type_id: r.classTypeId,
    class_name: r.className,
    location_id: r.locationId,
    location_name: r.locationName,
    session_type: r.sessionType,
    status: r.status,
    role: r.role,
    // Theirs to cancel, the PT window aside. An app without it goes by `role`.
    can_cancel: r.canCancel,
    host_name: r.requesterName,
    message: r.message,
    schedule_note: r.scheduleNote,
    cancel_note: r.cancelNote,
    co_client_name: r.coClientName,
    created_at: r.createdAt,
    expires_at: r.expiresAt,
    refund_outcome: r.refundOutcome,
    cancelled_at: r.cancellation?.cancelledAt?.toISOString() ?? null,
    cancelled_by: r.cancellation?.cancelledBy ?? null,
    expired: r.cancellation?.expired ?? false,
    // The shared summary's lines: the card renders them as sent.
    who_line: r.cancellation?.member.who ?? null,
    outcome_line: r.cancellation?.member.outcome ?? null,
    slots: r.slots.map(s => ({ proposed_date: s.proposedDate, start_time: s.startTime, end_time: s.endTime })),
    session: r.session
      ? {
          starts_at: r.session.startsAt.toISOString(),
          ends_at: r.session.endsAt.toISOString(),
          instructor_name: r.session.instructorName,
          room_name: r.session.roomName,
        }
      : null,
    booking: r.booking
      ? {
          id: r.booking.id,
          qr_token: r.booking.qrToken,
          code: r.booking.code,
          check_in_state: r.booking.checkInState,
          refund_outcome: r.booking.refundOutcome,
        }
      : null,
  }
}

const app = new Hono()
  .get('/', async c => {
    const rows = await listClientPtRequests(tenantId(c), c.get('clientId'))
    return c.json({ pt_requests: rows.map(serializeRequest) })
  })
  .get('/partner-lookup', zValidator('query', z.object({ email: z.string().email() })), async c => {
    const { email } = c.req.valid('query')
    const r = await lookupPartnerByEmail(tenantId(c), email, c.get('clientId'))
    return c.json({ found: r.found, client_id: r.clientId ?? null, name: r.name ?? null })
  })
  .post('/request', zValidator('json', requestSchema, explainRequest), async c => {
    const body = c.req.valid('json')
    const { ptRequestId } = await submitPtRequest(tenantId(c), {
      clientId: c.get('clientId'),
      ...body,
    })
    return c.json({ pt_request_id: ptRequestId }, 201)
  })
  .post('/:id/cancel', zValidator('param', requestIdParam, explainRequest), async c => {
    const result = await cancelPtRequest(tenantId(c), {
      ptRequestId: c.req.valid('param').id,
      source: 'client',
      clientId: c.get('clientId'),
    })
    return c.json({ ok: true, ...result })
  })

export default app
