import { Hono } from 'hono'
import { zValidator } from '@hono/zod-validator'
import { z } from 'zod'
import { bookingStatusEnum } from '../../db/enums'
import { changeBookingStatus } from '../../services/bookings/change-status'
import type { CheckInSource } from '../../services/bookings/check-in'
import { bookingHistory, statusChangeJson } from '../../services/bookings/status-history'
import { tenantId } from '../../middleware/tenant'
import { attendanceTableJson } from './attendance-view'
import { idParam } from './parse'

const status = z.enum(bookingStatusEnum.enumValues)
const statusBody = z.object({
  from: status,
  to: status,
  credit: z.enum(['kept', 'returned', 'taken', 'none']).optional(),
  overbook: z.boolean().optional(),
  allow_clash: z.boolean().optional(),
})

/**
 * A booking's Status, mounted under `/bookings` by both the admin and the
 * instructor portal. The role is the mount's, never the body's; what it may
 * change is decided in the service, so the two mounts cannot drift.
 *
 *   POST /:id/status   { from, to, credit?, overbook?, allow_clash? }
 *                         `from` is what the staff member saw, `credit` what they
 *                         were told becomes of it
 *   GET  /:id/history     every change, newest first
 */
export function bookingStatusRoutes(source: CheckInSource) {
  return new Hono()
    .post('/:id/status', zValidator('param', idParam), zValidator('json', statusBody), async c => {
      const { id } = c.req.valid('param')
      const { from, to, credit, overbook, allow_clash } = c.req.valid('json')
      const res = await changeBookingStatus(tenantId(c), {
        bookingId: id,
        from,
        to,
        staffId: c.get('staffUserId'),
        source,
        managesRosters: c.get('staffPermissions').has('manage_rosters'),
        credit,
        overbook,
        allowClash: allow_clash,
      })
      c.set('auditTarget', { table: 'bookings', id })
      c.set('auditDetail', { from, to, ...(overbook ? { overbook } : {}), ...(allow_clash ? { allow_clash } : {}) })
      return c.json({ status: res.status, attendance: attendanceTableJson(res.table) })
    })
    .get('/:id/history', zValidator('param', idParam), async c => {
      const { id } = c.req.valid('param')
      const h = await bookingHistory(tenantId(c), { bookingId: id, staffId: c.get('staffUserId'), source })
      return c.json({
        booking_id: h.bookingId,
        code: h.code,
        seat: h.seat,
        promoted_from_waitlist: h.promotedFromWaitlist,
        changes: h.changes.map(statusChangeJson),
      })
    })
}
