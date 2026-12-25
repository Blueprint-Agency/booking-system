import { Hono } from 'hono'
import { zValidator } from '@hono/zod-validator'
import { markNoShow } from '../../services/bookings/no-show'
import type { CheckInSource } from '../../services/bookings/check-in'
import { tenantId } from '../../middleware/tenant'
import { idParam } from './parse'

/**
 * A staff member marks one booking a no-show, mounted under `/bookings` by both
 * the admin and the instructor portal. The role is the mount's; what it may
 * reach is decided in the service, so the two mounts cannot drift.
 *
 *   POST /:id/no-show
 */
export function bookingNoShowRoutes(source: CheckInSource) {
  return new Hono().post('/:id/no-show', zValidator('param', idParam), async c => {
    const { id } = c.req.valid('param')
    await markNoShow(tenantId(c), { bookingId: id, actorStaffId: c.get('staffUserId'), source })
    c.set('auditTarget', { table: 'bookings', id })
    return c.json({ ok: true })
  })
}
