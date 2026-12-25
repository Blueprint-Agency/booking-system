import { Hono } from 'hono'
import { zValidator } from '@hono/zod-validator'
import { z } from 'zod'
import * as svc from '../../../services/classpass/settings'
import * as locationSvc from '../../../services/classpass/locations'
import * as reviewSvc from '../../../services/classpass/review'
import * as bookingSvc from '../../../services/classpass/bookings'
import { tenantId } from '../../../middleware/tenant'

/**
 * The ClassPass page, admins only (mounted under `requireRole('admin')`):
 * the studio's ClassPass address, its switch, Gmail's confirmation code, and
 * what has arrived at the address.
 */

const patchSchema = z.object({ enabled: z.boolean() })

const idParam = z.object({ id: z.string().uuid() })
const mappingSchema = z.object({
  location_name: z.string().trim().min(1).max(200),
  location_id: z.string().uuid(),
})
const mappingPatchSchema = mappingSchema.partial()
const bookSchema = z.object({ class_id: z.string().uuid() })
const locationSchema = z.object({ location_id: z.string().uuid() })
// The page follows the workspace switcher: with `location_id`, only what belongs to that location.
const locationQuery = z.object({ location_id: z.string().uuid().optional() })
const bookingsQuery = locationQuery.extend({ range: z.enum(['upcoming', 'past']).default('upcoming') })
const dismissedQuery = locationQuery.extend({
  page: z.coerce.number().int().min(1).default(1),
  page_size: z.coerce.number().int().min(1).max(100).default(25),
})
const confirmSchema = z.object({ booking_ids: z.array(z.string().uuid()).min(1).max(500) })

/** A booking row, or a ClassPass waiting entry's (`kind: 'waitlist'`: `id` is the entry's, a booking's fields null). */
function serializeBooking(row: bookingSvc.ClassPassBookingRow) {
  return {
    kind: row.kind,
    id: row.id,
    booking_id: row.bookingId,
    reservation_id: row.reservationId,
    client: row.client,
    class: {
      id: row.class.id,
      name: row.class.name,
      starts_at: row.class.startsAt,
      ends_at: row.class.endsAt,
      location_name: row.class.locationName,
    },
    state: row.state,
    check_in_state: row.checkInState,
    seat: row.seat,
    booked_at: row.bookedAt,
    confirmed_at: row.confirmedAt,
    confirmed_by: row.confirmedBy,
    waitlist: row.waitlist,
  }
}

function serializeReviewItem(item: reviewSvc.ClassPassReviewItem) {
  return {
    id: item.id,
    kind: item.kind,
    received_at: item.receivedAt,
    subject: item.subject,
    outcome: item.outcome,
    reason: item.reason,
    reservation_id: item.reservationId,
    class_name: item.className,
    location_name: item.locationName,
    starts_at: item.startsAt,
    member_name: item.memberName,
    member_email: item.memberEmail,
    text: item.text,
    html: item.html,
    booking_id: item.bookingId,
    resolved_at: item.resolvedAt,
    resolved_by_staff_id: item.resolvedByStaffId,
    // The studio Location its ClassPass location maps to; null when unmapped.
    mapped_location: item.mappedLocation,
  }
}

function serializeMapping(row: locationSvc.ClassPassLocationMapping) {
  return {
    id: row.id,
    location_name: row.locationName,
    location_id: row.locationId,
    location: { name: row.location.name, archived_at: row.location.archivedAt },
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  }
}

function serialize(status: svc.ClassPassStatus) {
  return {
    address: status.address,
    enabled: status.enabled,
    gmail_confirmation_code: status.gmailConfirmationCode,
    gmail_confirmation_link: status.gmailConfirmationLink,
    gmail_confirmation_at: status.gmailConfirmationAt,
    last_received_at: status.lastReceivedAt,
    counts: status.counts,
    overbooked: status.overbooked.map(o => ({
      booking_id: o.bookingId,
      class_id: o.classId,
      class_name: o.className,
      starts_at: o.startsAt,
      client_name: o.clientName,
    })),
    // The setup guide's facts, one per step.
    setup: {
      enabled: status.setup.enabled,
      gmail_confirmation_received: status.setup.gmailConfirmationReceived,
      gmail_confirmation_at: status.setup.gmailConfirmationAt,
      first_classpass_email_at: status.setup.firstClassPassEmailAt,
      location_mappings: status.setup.locationMappings,
      unmapped_location_reviews: status.setup.unmappedLocationReviews,
      first_classpass_booking_at: status.setup.firstClassPassBookingAt,
    },
  }
}

/** The page as read: the status, and the ClassPass Daily Roster check, worked out on a read only. */
function serializePage(page: svc.ClassPassPage) {
  return {
    ...serialize(page),
    // Every difference, and every roster that couldn't be checked.
    roster_check: {
      differences: page.rosterCheck.differences.map(d => ({
        difference: d.difference,
        location_id: d.locationId,
        class_id: d.classId,
        class_name: d.className,
        starts_at: d.startsAt,
        member_name: d.memberName,
        booking_id: d.bookingId,
        roster_received_at: d.rosterReceivedAt,
      })),
      unchecked: page.rosterCheck.unchecked.map(u => ({ location_name: u.locationName, received_at: u.receivedAt })),
    },
  }
}

const app = new Hono()
  .get('/', async c => c.json(serializePage(await svc.readClassPassPage(tenantId(c)))))
  .patch('/', zValidator('json', patchSchema), async c =>
    c.json(serialize(await svc.setClassPassEnabled(tenantId(c), c.req.valid('json').enabled))),
  )
  .post('/address/regenerate', async c => c.json(serialize(await svc.regenerateClassPassAddress(tenantId(c)))))
  // ClassPass location mappings: ClassPass's name for a location -> one of the studio's Locations.
  .get('/locations', async c =>
    c.json({ mappings: (await locationSvc.listClassPassLocationMappings(tenantId(c))).map(serializeMapping) }),
  )
  .post('/locations', zValidator('json', mappingSchema), async c => {
    const body = c.req.valid('json')
    const row = await locationSvc.addClassPassLocationMapping(
      tenantId(c),
      { locationName: body.location_name, locationId: body.location_id },
      c.get('staffUserId'),
    )
    c.set('auditTarget', { table: 'classpass_location_mappings', id: row.id })
    return c.json(serializeMapping(row), 201)
  })
  .patch('/locations/:id', zValidator('param', idParam), zValidator('json', mappingPatchSchema), async c => {
    const { id } = c.req.valid('param')
    const body = c.req.valid('json')
    const row = await locationSvc.changeClassPassLocationMapping(
      tenantId(c),
      id,
      { locationName: body.location_name, locationId: body.location_id },
      c.get('staffUserId'),
    )
    c.set('auditTarget', { table: 'classpass_location_mappings', id })
    return c.json(serializeMapping(row))
  })
  .delete('/locations/:id', zValidator('param', idParam), async c => {
    const { id } = c.req.valid('param')
    await locationSvc.removeClassPassLocationMapping(tenantId(c), id)
    c.set('auditTarget', { table: 'classpass_location_mappings', id })
    return c.body(null, 204)
  })
  // ClassPass review: the booking emails the importer could not place, and closing each one.
  .get('/review', zValidator('query', locationQuery), async c =>
    c.json({
      items: (await reviewSvc.listClassPassReview(tenantId(c), c.req.valid('query').location_id)).map(serializeReviewItem),
    }),
  )
  .get('/review/dismissed', zValidator('query', dismissedQuery), async c => {
    const q = c.req.valid('query')
    const { rows, total } = await reviewSvc.listDismissedClassPassReview(tenantId(c), {
      locationId: q.location_id,
      page: q.page,
      pageSize: q.page_size,
    })
    return c.json({
      items: rows.map(r => ({
        ...serializeReviewItem(r),
        dismissed_by: r.dismissedBy,
        cancelled_on_classpass: r.cancelledOnClassPass,
      })),
      total,
      page: q.page,
      page_size: q.page_size,
    })
  })
  .post('/review/:id/book', zValidator('param', idParam), zValidator('json', bookSchema), async c => {
    const { id } = c.req.valid('param')
    const item = await reviewSvc.bookClassPassReviewItem(tenantId(c), id, c.req.valid('json').class_id, c.get('staffUserId'))
    c.set('auditTarget', { table: 'classpass_inbound_emails', id })
    return c.json(serializeReviewItem(item))
  })
  .post('/review/:id/dismiss', zValidator('param', idParam), async c => {
    const { id } = c.req.valid('param')
    const item = await reviewSvc.dismissClassPassReviewItem(tenantId(c), id, c.get('staffUserId'))
    c.set('auditTarget', { table: 'classpass_inbound_emails', id })
    return c.json(serializeReviewItem(item))
  })
  .post('/review/:id/restore', zValidator('param', idParam), async c => {
    const { id } = c.req.valid('param')
    const item = await reviewSvc.restoreClassPassReviewItem(tenantId(c), id, c.get('staffUserId'))
    c.set('auditTarget', { table: 'classpass_inbound_emails', id })
    return c.json(serializeReviewItem(item))
  })
  .post('/review/:id/location', zValidator('param', idParam), zValidator('json', locationSchema), async c => {
    const { id } = c.req.valid('param')
    const result = await reviewSvc.mapClassPassReviewLocation(tenantId(c), id, c.req.valid('json').location_id, c.get('staffUserId'))
    c.set('auditTarget', { table: 'classpass_location_mappings', id: result.mapping.id })
    return c.json({ mapping: serializeMapping(result.mapping), items: result.items.map(serializeReviewItem) })
  })
  // The ClassPass bookings themselves: upcoming or the last week's, and confirming the New ones.
  .get('/bookings', zValidator('query', bookingsQuery), async c => {
    const { range, location_id } = c.req.valid('query')
    return c.json({ bookings: (await bookingSvc.listClassPassBookings(tenantId(c), range, location_id)).map(serializeBooking) })
  })
  .post('/bookings/confirm', zValidator('json', confirmSchema), async c => {
    const confirmed = await bookingSvc.confirmClassPassBookings(
      tenantId(c),
      c.req.valid('json').booking_ids,
      c.get('staffUserId'),
    )
    return c.json({ confirmed })
  })

export default app
