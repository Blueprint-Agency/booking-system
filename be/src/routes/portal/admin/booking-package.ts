import { Hono } from 'hono'
import { zValidator } from '@hono/zod-validator'
import { z } from 'zod'
import {
  bookingPackageOptions,
  changeBookingPackage,
  previewPackageChange,
  type BookingPackageOptions,
} from '../../../services/bookings/package-change'
import type { HeldPackage, PackageChangePlan, PackageOption } from '../../../services/bookings/package-change-rules'
import { tenantId } from '../../../middleware/tenant'
import { idParam } from '../parse'

/** `current_client_package_id` is the package staff were shown as paying now. */
const choiceSchema = z.object({
  current_client_package_id: z.string().uuid(),
  client_package_id: z.string().uuid(),
})
const changeSchema = choiceSchema.extend({ reason: z.string().trim().min(1).max(2000) })

const choiceOf = (bookingId: string, body: z.infer<typeof choiceSchema>) => ({
  bookingId,
  currentClientPackageId: body.current_client_package_id,
  clientPackageId: body.client_package_id,
})

const packageJson = (p: HeldPackage) => ({
  client_package_id: p.id,
  name: p.name,
  kind: p.kind,
  /** Null on an Unlimited Plan, as `total` is; `total` also where nothing in the catalogue is behind it. */
  remaining: p.kind === 'unlimited' ? null : p.creditsOrSessionsRemaining,
  total: p.total,
  /** Null while it has not started. */
  expires_at: p.expiresAt?.toISOString() ?? null,
  not_started: p.expiresAt === null,
  purchased_at: p.purchasedAt.toISOString(),
  amount_paid_sgd: p.amountPaidSgd,
})

const optionJson = (o: PackageOption) => ({
  ...packageJson(o.pkg),
  credits_charged: o.refusal ? null : o.creditsCharged,
  /** Not started: when it would end if it were chosen now. */
  starts_until: o.startsUntil?.toISOString() ?? null,
  reason: o.refusal?.reason ?? null,
  reason_text: o.refusal?.message ?? null,
})

const optionsJson = (o: BookingPackageOptions) => ({
  booking: {
    id: o.booking.id,
    client: { id: o.booking.clientId, name: o.booking.clientName },
    class: {
      id: o.cls.id,
      title: o.cls.title,
      starts_at: o.cls.startsAt.toISOString(),
      location: { id: o.cls.locationId, name: o.cls.locationName },
    },
    credits_used: o.booking.creditsUsed,
  },
  current: o.paying && packageJson(o.paying),
  blocked: o.blocked,
  can_pay: o.canPay.map(optionJson),
  cannot_pay: o.cannotPay.map(optionJson),
})

const planJson = ({ from, to, warnings }: PackageChangePlan) => ({
  from: { ...packageJson(from.pkg), credits_returned: from.creditsReturned, remaining_after: from.remainingAfter },
  to: {
    ...packageJson(to.pkg),
    credits_charged: to.creditsCharged,
    remaining_after: to.remainingAfter,
    expires_at_after: to.expiresAt.toISOString(),
  },
  warnings,
})

/**
 * A **Package change** (be/CONTEXT.md): an Admin changes which package pays for
 * one member's class booking. Mounted under `/bookings` on the Admin portal
 * only; an Instructor has no such route.
 *
 *   GET  /:id/package-options  — what pays now, and the member's other packages:
 *                                those that can pay for the class and those that
 *                                can't, each with why.
 *   GET  /:id/package-change   — what moving it to one of them would do.
 *   POST /:id/package-change   — move it. Answers as the preview does.
 */
export default new Hono()
  .get('/:id/package-options', zValidator('param', idParam), async c =>
    c.json(optionsJson(await bookingPackageOptions(tenantId(c), c.req.valid('param').id))),
  )
  .get('/:id/package-change', zValidator('param', idParam), zValidator('query', choiceSchema), async c =>
    c.json(planJson(await previewPackageChange(tenantId(c), choiceOf(c.req.valid('param').id, c.req.valid('query'))))),
  )
  .post('/:id/package-change', zValidator('param', idParam), zValidator('json', changeSchema), async c => {
    const body = c.req.valid('json')
    const plan = await changeBookingPackage(tenantId(c), {
      ...choiceOf(c.req.valid('param').id, body),
      reason: body.reason,
      actorStaffId: c.get('staffUserId'), // never from the body
    })
    // The service files the change itself, with both packages and the reason.
    c.set('auditFiled', true)
    return c.json(planJson(plan))
  })
