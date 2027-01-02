import { Hono } from 'hono'
import { zValidator } from '@hono/zod-validator'
import { z } from 'zod'
import { getOwnClassDetail, getOwnPtSessionDetail } from '../../../services/schedule/detail'
import { searchClients } from '../../../services/clients/manage'
import { getOwnWorkshopAttendees, workshopAttendeesJson } from '../../../services/workshops/attendees'
import { tenantId } from '../../../middleware/tenant'
import { requirePermission } from '../../../middleware/require-permission'
import { classDetailJson } from '../class-detail'
import { idParam } from '../parse'
import { ptSessionDetailJson } from '../pt-session-detail'

/**
 * The instructor's session page (spec-waitlist.md §10):
 *
 *   GET /sessions/class/:id/roster — a class the caller teaches: its seats and
 *                                    its roster, each row tagged with its seat.
 *                                    No pay figures. 403 `not_your_session` for
 *                                    anyone else's class.
 *   GET /sessions/pt/:id/roster    — a private session the caller runs: its
 *                                    members and the package paying each seat,
 *                                    whether it is manual. No pay
 *                                    figures. 403 `not_your_session` otherwise.
 *   GET /sessions/workshop/:id/roster — a workshop the caller teaches, leading or
 *                                    supporting: who is coming, their ticket
 *                                    and whether it is paid, no amounts. 403
 *                                    `not_your_session` otherwise.
 *   GET /clients?q=               — find a member to seat on a private session.
 *                                    A class's Add member has its own search
 *                                    (`../class-booking.ts`).
 *
 * The roster read is what an Instructor needs to teach and is ungated. The
 * member search reads the whole studio's members and serves only a private
 * session, so it is the **Manage PT sessions** Instructor Permission
 * (be/docs/adr/0019).
 */

const searchQuery = z.object({ q: z.string().trim().min(1).max(100) })

const app = new Hono()
  .get('/sessions/class/:id/roster', zValidator('param', idParam), async c => {
    const { id } = c.req.valid('param')
    const d = await getOwnClassDetail(tenantId(c), id, c.get('staffUserId'))
    return c.json(classDetailJson(d, { admin: false }))
  })
  .get('/sessions/pt/:id/roster', zValidator('param', idParam), async c => {
    const { id } = c.req.valid('param')
    const d = await getOwnPtSessionDetail(tenantId(c), id, c.get('staffUserId'))
    return c.json(ptSessionDetailJson(d, { admin: false }))
  })
  .get('/sessions/workshop/:id/roster', zValidator('param', idParam), async c => {
    const { id } = c.req.valid('param')
    return c.json(workshopAttendeesJson(await getOwnWorkshopAttendees(tenantId(c), id, c.get('staffUserId'))))
  })
  .get('/clients', requirePermission('take_pt_bookings'), zValidator('query', searchQuery), async c => {
    const rows = await searchClients(tenantId(c), c.req.valid('query').q)
    return c.json({ clients: rows.map(r => ({ id: r.id, name: r.name, email: r.email })) })
  })

export default app
