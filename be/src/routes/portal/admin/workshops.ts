import { Hono } from 'hono'
import { zValidator } from '@hono/zod-validator'
import { z } from 'zod'
import * as publish from '../../../services/workshops/publish'
import * as daysSvc from '../../../services/workshops/days'
import * as tiersSvc from '../../../services/workshops/tiers'
import * as scheduleSvc from '../../../services/workshops/schedule'
import * as cancelSvc from '../../../services/workshops/cancel'
import { getWorkshopAttendees, workshopAttendeesJson } from '../../../services/workshops/attendees'
import { listWorkshopPrices, PRICE_LIST_VIEWS, type PricedWorkshop } from '../../../services/workshops/price-list'
import { firstPay, payEdits } from '../../../services/payroll/history'
import { workshopDescription } from '../../../services/workshops/description'
import { tenantId } from '../../../middleware/tenant'
import { dateTime } from '../../../shared/date-time'
import { editedPriceField } from '../../../shared/sale-price'
import { paySgdSchema } from '../parse'
import {
  listManagedPromotionsFor,
  replacePromotionsForParent,
  serializePromotion,
} from '../../../services/packages/promotions'
import { explainInvalid } from '../../explain-invalid'
import { promotionsField, toPromotionWriteInput } from './package-fields'

const explainWorkshop = explainInvalid('That workshop is not valid.')

// ---------------------------------------------------------------------------
// Validation schemas
// ---------------------------------------------------------------------------

const idParam = z.object({ id: z.string().uuid() })
const idDayParam = z.object({ id: z.string().uuid(), day_id: z.string().uuid() })
const idTierParam = z.object({ id: z.string().uuid(), tier_id: z.string().uuid() })

const lifecycleEnum = z.enum(['active', 'cancelled'])

const startsAtField = dateTime('A start time')
const endsAtField = dateTime('An end time')
const earlyBirdCutoffField = dateTime('An early-bird cutoff')

const workshopInstructorSchema = z.object({
  instructor_id: z.string().uuid(),
  pay_sgd: paySgdSchema.optional(),
})

const createBasicsSchema = z.object({
  name: z.string().min(1).max(200),
  location_id: z.string().uuid(),
  description_html: z.string().max(20000).nullish(),
  cover_r2_key: z.string().max(500).nullish(),
  main_instructor_id: z.string().uuid(),
  // Optional: blank (omitted or null) leaves that instructor Unpriced, priced
  // later from Finance's "Needs pay" filter; an explicit 0 is a price
  // (be/docs/adr/0008-instructor-pay-is-optional-when-scheduling.md).
  main_instructor_pay_sgd: paySgdSchema.optional(),
  supporting_instructors: z.array(workshopInstructorSchema).default([]),
  image_r2_keys: z.array(z.string().max(500)).default([]),
})

const updateBasicsSchema = z.object({
  name: z.string().min(1).max(200).optional(),
  location_id: z.string().uuid().optional(),
  description_html: z.string().max(20000).nullish().optional(),
  cover_r2_key: z.string().max(500).nullish().optional(),
  main_instructor_id: z.string().uuid().optional(),
  main_instructor_pay_sgd: paySgdSchema.optional(),
  // New shape (per-instructor pay). `supporting_instructor_ids` (bare id array)
  // is kept for back-compat and means "these are the instructors, leave pay
  // alone" — send only one of the two; `supporting_instructors` wins.
  supporting_instructors: z.array(workshopInstructorSchema).optional(),
  supporting_instructor_ids: z.array(z.string().uuid()).optional(),
  image_r2_keys: z.array(z.string().max(500)).optional(),
})

const dayCreateSchema = z.object({
  ord: z.number().int().min(1),
  room_id: z.string().uuid(),
  starts_at: startsAtField,
  ends_at: endsAtField,
  // Per-day base_price_sgd stays at the DB level but is not
  // surfaced in the admin UI — pricing lives on workshop_tiers. Default to 0
  // so the column's NOT NULL constraint stays satisfied.
  base_price_sgd: editedPriceField.optional(),
  capacity_online: z.number().int().min(0),
  capacity_waitlist: z.number().int().min(0).optional(),
  capacity_buffer: z.number().int().min(0).optional(),
})
const dayUpdateSchema = dayCreateSchema.partial()

const tierCreateSchema = z.object({
  name: z.string().min(1).max(160),
  description: z.string().max(2000).nullish(),
  regular_price_sgd: editedPriceField,
  early_bird_price_sgd: editedPriceField.nullish(),
  early_bird_quota: z.number().int().min(1).nullish(),
  early_bird_cutoff_at: earlyBirdCutoffField.nullish(),
  ord: z.number().int().min(1),
  day_ids: z.array(z.string().uuid()).min(1),
})

const tierUpdateSchema = z.object({
  name: z.string().min(1).max(160).optional(),
  description: z.string().max(2000).nullish().optional(),
  regular_price_sgd: editedPriceField.optional(),
  early_bird_price_sgd: editedPriceField.nullish().optional(),
  early_bird_quota: z.number().int().min(1).nullish().optional(),
  early_bird_cutoff_at: earlyBirdCutoffField.nullish().optional(),
  ord: z.number().int().min(1).optional(),
  day_ids: z.array(z.string().uuid()).min(1).optional(),
})

const dayRef = z.string().min(1).max(100)

const scheduleSchema = z.object({
  days: z.array(
    dayCreateSchema
      .omit({ ord: true, base_price_sgd: true })
      .extend({ id: z.string().uuid().optional(), ref: dayRef }),
  ),
  tiers: z.array(
    tierCreateSchema
      .omit({ ord: true, day_ids: true })
      .extend({ id: z.string().uuid().optional(), day_refs: z.array(dayRef).min(1) }),
  ),
})

const listQuery = z.object({ lifecycle: lifecycleEnum.optional() })

const priceListQuery = z.object({
  view: z.enum(PRICE_LIST_VIEWS).default('upcoming'),
  // A customer being sold a place: each workshop then says whether they already hold one.
  client_id: z.string().uuid().optional(),
  page: z.coerce.number().int().min(1).max(100000).default(1),
  page_size: z.coerce.number().int().min(1).max(100).default(25),
})

const replacePromotionsSchema = z.object({ promotions: promotionsField })

function toScheduleInput(body: z.infer<typeof scheduleSchema>) {
  return {
    days: body.days.map(d => ({
      id: d.id,
      ref: d.ref,
      roomId: d.room_id,
      startsAt: new Date(d.starts_at),
      endsAt: new Date(d.ends_at),
      capacityOnline: d.capacity_online,
      capacityWaitlist: d.capacity_waitlist,
      capacityBuffer: d.capacity_buffer,
    })),
    tiers: body.tiers.map(t => ({
      id: t.id,
      name: t.name,
      description: t.description ?? null,
      regularPriceSgd: t.regular_price_sgd,
      earlyBirdPriceSgd: t.early_bird_price_sgd ?? null,
      earlyBirdQuota: t.early_bird_quota ?? null,
      earlyBirdCutoffAt: t.early_bird_cutoff_at ? new Date(t.early_bird_cutoff_at) : null,
      dayRefs: t.day_refs,
    })),
  }
}

const createSchema = createBasicsSchema.extend({
  days: scheduleSchema.shape.days.default([]),
  tiers: scheduleSchema.shape.tiers.default([]),
  promotions: promotionsField.default([]),
})

// The editor's one save: the basics, plus the schedule and promotions
// when sent. A half schedule never reaches the schedule rules.
const saveWorkshopSchema = updateBasicsSchema
  .extend({
    days: scheduleSchema.shape.days.optional(),
    tiers: scheduleSchema.shape.tiers.optional(),
    promotions: promotionsField.optional(),
  })
  .refine(b => (b.days === undefined) === (b.tiers === undefined), {
    message: 'days and tiers are saved together: send both or neither',
  })

// ---------------------------------------------------------------------------
// Serializers
// ---------------------------------------------------------------------------

export function workshopRow(w: publish.WorkshopRow) {
  return {
    id: w.id,
    name: w.name,
    location_id: w.locationId,
    cover_r2_key: w.coverR2Key,
    description_html: workshopDescription(w.descriptionHtml),
    lifecycle: w.lifecycle,
    cancelled_at: w.cancelledAt,
    cancelled_by_staff_id: w.cancelledByStaffId,
    created_at: w.createdAt,
    created_by_staff_id: w.createdByStaffId,
  }
}

function dayRow(d: daysSvc.WorkshopDayRow) {
  return {
    id: d.id,
    workshop_id: d.workshopId,
    ord: d.ord,
    room_id: d.roomId,
    starts_at: d.startsAt,
    ends_at: d.endsAt,
    base_price_sgd: d.basePriceSgd,
    capacity_online: d.capacityOnline,
    capacity_waitlist: d.capacityWaitlist,
    capacity_buffer: d.capacityBuffer,
  }
}

function tierRow(t: tiersSvc.TierWithDays) {
  return {
    id: t.id,
    workshop_id: t.workshopId,
    name: t.name,
    description: t.description,
    regular_price_sgd: t.regularPriceSgd,
    early_bird_price_sgd: t.earlyBirdPriceSgd,
    early_bird_quota: t.earlyBirdQuota,
    early_bird_cutoff_at: t.earlyBirdCutoffAt,
    ord: t.ord,
    day_ids: t.dayIds,
  }
}

function pricedWorkshopRow(w: PricedWorkshop) {
  return {
    id: w.id,
    name: w.name,
    location_name: w.locationName,
    starts_at: w.startsAt,
    ends_at: w.endsAt,
    days_count: w.daysCount,
    already_booked: w.alreadyBooked,
    tiers: w.tiers.map(t => ({
      id: t.id,
      name: t.name,
      regular_price_sgd: t.regularPriceSgd,
      price_sgd: t.priceSgd,
      reduction: t.reduction,
      places_left: t.placesLeft,
      starts_at: t.startsAt,
      ends_at: t.endsAt,
      days_count: t.daysCount,
    })),
  }
}

// ---------------------------------------------------------------------------
// Route table
// ---------------------------------------------------------------------------

const app = new Hono()
  // ---- workshop basics ----
  .get('/', zValidator('query', listQuery), async c => {
    const q = c.req.valid('query')
    const rows = await publish.listWorkshops(tenantId(c), { lifecycle: q.lifecycle })
    const instructorMap = await publish.listInstructorsByWorkshop(
      tenantId(c),
      rows.map(r => r.id),
    )
    return c.json({
      workshops: rows.map(r => {
        const m = instructorMap.get(r.id) ?? {
          mainInstructorId: null,
          supportingInstructorIds: [],
          instructorIds: [],
        }
        const instructor_ids = m.instructorIds
        return {
          ...workshopRow(r),
          main_instructor_id: m.mainInstructorId,
          supporting_instructor_ids: m.supportingInstructorIds,
          instructor_ids,
        }
      }),
    })
  })
  // The Workshops & Retreats page. Ahead of `/:id`, which would take its name for an id.
  .get('/price-list', zValidator('query', priceListQuery), async c => {
    const q = c.req.valid('query')
    const { workshops, counts } = await listWorkshopPrices(tenantId(c), {
      view: q.view,
      page: q.page,
      pageSize: q.page_size,
      clientId: q.client_id,
    })
    return c.json({
      workshops: workshops.map(pricedWorkshopRow),
      counts,
      total: counts[q.view],
      page: q.page,
      page_size: q.page_size,
    })
  })
  .get('/:id', zValidator('param', idParam), async c => {
    const { id } = c.req.valid('param')
    const detail = await publish.getWorkshopDetail(tenantId(c), id)
    const promosMap = await listManagedPromotionsFor(tenantId(c), 'workshop', [id])
    return c.json({
      ...workshopRow(detail.workshop),
      days: detail.days.map(dayRow),
      tiers: detail.tiers.map(t => tierRow(t as tiersSvc.TierWithDays)),
      images: detail.images.map(im => ({ id: im.id, r2_key: im.r2Key, ord: im.ord })),
      main_instructor_id: detail.mainInstructorId,
      main_instructor_pay_sgd: detail.mainInstructorPaySgd,
      supporting_instructor_ids: detail.supportingInstructorIds,
      supporting_instructors: detail.supportingInstructors.map(s => ({
        instructor_id: s.instructorId,
        pay_sgd: s.paySgd,
      })),
      instructor_ids: detail.instructorIds,
      promotions: (promosMap[id] ?? []).map(serializePromotion),
    })
  })
  .post('/', zValidator('json', createSchema, explainWorkshop), async c => {
    const body = c.req.valid('json')
    const staffId = c.get('staffUserId')
    const row = await scheduleSvc.createWorkshopWithSchedule(tenantId(c), {
      ...toScheduleInput(body),
      promotions: body.promotions.map(toPromotionWriteInput),
      name: body.name,
      locationId: body.location_id,
      descriptionHtml: body.description_html ?? null,
      coverR2Key: body.cover_r2_key ?? null,
      mainInstructorId: body.main_instructor_id,
      mainInstructorPaySgd: body.main_instructor_pay_sgd ?? null,
      supportingInstructors: body.supporting_instructors.map(s => ({
        instructorId: s.instructor_id,
        paySgd: s.pay_sgd ?? null,
      })),
      imageR2Keys: body.image_r2_keys,
      createdByStaffId: staffId,
    })
    c.set('auditTarget', { table: 'workshops', id: row.id })
    c.set('auditAlso', await firstPay(tenantId(c), 'workshop', [row.id]))
    return c.json(workshopRow(row), 201)
  })
  .patch('/:id', zValidator('param', idParam), zValidator('json', saveWorkshopSchema, explainWorkshop), async c => {
    const { id } = c.req.valid('param')
    const body = c.req.valid('json')
    // snake_case → the roster module's shape, and nothing else. An OMITTED
    // `pay_sgd` stays omitted (the roster keeps whatever is recorded); an
    // explicit `null` stays null (unpriced). See services/schedule/roster-merge.ts.
    const supportingInstructors: publish.WorkshopInstructorInput[] | undefined =
      body.supporting_instructors?.map(s => ({
        instructorId: s.instructor_id,
        ...(s.pay_sgd !== undefined ? { paySgd: s.pay_sgd } : {}),
      }))
    const basics: publish.UpdateWorkshopInput = {
      ...(body.name !== undefined ? { name: body.name } : {}),
      ...(body.location_id !== undefined ? { locationId: body.location_id } : {}),
      ...(body.description_html !== undefined ? { descriptionHtml: body.description_html ?? null } : {}),
      ...(body.cover_r2_key !== undefined ? { coverR2Key: body.cover_r2_key ?? null } : {}),
      ...(body.main_instructor_id !== undefined
        ? { mainInstructorId: body.main_instructor_id }
        : {}),
      ...(body.main_instructor_pay_sgd !== undefined
        ? { mainInstructorPaySgd: body.main_instructor_pay_sgd }
        : {}),
      ...(supportingInstructors !== undefined ? { supportingInstructors } : {}),
      ...(body.supporting_instructor_ids !== undefined
        ? { supportingInstructorIds: body.supporting_instructor_ids }
        : {}),
      ...(body.image_r2_keys !== undefined ? { imageR2Keys: body.image_r2_keys } : {}),
      onPay: moves => c.set('auditAlso', payEdits('workshop', id, moves)),
    }
    const staffId = c.get('staffUserId')
    // A basics-only save stays what it was; one carrying a schedule or promotions is the one save.
    const row =
      body.days === undefined && body.promotions === undefined
        ? await publish.updateWorkshop(tenantId(c), id, { ...basics, actorStaffId: staffId })
        : await scheduleSvc.updateWorkshopWithSchedule(tenantId(c), id, {
            basics,
            ...(body.days !== undefined && body.tiers !== undefined
              ? { schedule: toScheduleInput({ days: body.days, tiers: body.tiers }) }
              : {}),
            ...(body.promotions !== undefined ? { promotions: body.promotions.map(toPromotionWriteInput) } : {}),
            actorStaffId: staffId,
          })
    c.set('auditTarget', { table: 'workshops', id })
    return c.json(workshopRow(row))
  })
  .get('/:id/attendees', zValidator('param', idParam), async c =>
    c.json(workshopAttendeesJson(await getWorkshopAttendees(tenantId(c), c.req.valid('param').id))),
  )
  .post('/:id/cancel', zValidator('param', idParam), async c => {
    const { id } = c.req.valid('param')
    const staffId = c.get('staffUserId')
    const row = await cancelSvc.cancelWorkshop(tenantId(c), id, staffId, c.get('staffRow').role)
    c.set('auditTarget', { table: 'workshops', id })
    return c.json(workshopRow(row))
  })

  .put('/:id/schedule', zValidator('param', idParam), zValidator('json', scheduleSchema), async c => {
    const { id } = c.req.valid('param')
    const body = c.req.valid('json')
    const saved = await scheduleSvc.saveWorkshopSchedule(tenantId(c), id, toScheduleInput(body), c.get('staffUserId'))
    c.set('auditTarget', { table: 'workshops', id })
    return c.json({ days: saved.days.map(dayRow), tiers: saved.tiers.map(tierRow) })
  })

  // ---- workshop_days ----
  .get('/:id/days', zValidator('param', idParam), async c => {
    const { id } = c.req.valid('param')
    const rows = await daysSvc.listDays(tenantId(c), id)
    return c.json({ days: rows.map(dayRow) })
  })
  .post('/:id/days', zValidator('param', idParam), zValidator('json', dayCreateSchema), async c => {
    const { id } = c.req.valid('param')
    const body = c.req.valid('json')
    const row = await daysSvc.addDay(tenantId(c), id, {
      ord: body.ord,
      roomId: body.room_id,
      startsAt: new Date(body.starts_at),
      endsAt: new Date(body.ends_at),
      basePriceSgd: body.base_price_sgd ?? '0.00',
      capacityOnline: body.capacity_online,
      capacityWaitlist: body.capacity_waitlist,
      capacityBuffer: body.capacity_buffer,
    })
    c.set('auditTarget', { table: 'workshop_days', id: row.id })
    return c.json(dayRow(row), 201)
  })
  .patch(
    '/:id/days/:day_id',
    zValidator('param', idDayParam),
    zValidator('json', dayUpdateSchema),
    async c => {
      const { id, day_id } = c.req.valid('param')
      const body = c.req.valid('json')
      const row = await daysSvc.editDay(tenantId(c), id, day_id, {
        ...(body.ord !== undefined ? { ord: body.ord } : {}),
        ...(body.room_id !== undefined ? { roomId: body.room_id } : {}),
        ...(body.starts_at !== undefined ? { startsAt: new Date(body.starts_at) } : {}),
        ...(body.ends_at !== undefined ? { endsAt: new Date(body.ends_at) } : {}),
        ...(body.base_price_sgd !== undefined ? { basePriceSgd: body.base_price_sgd } : {}),
        ...(body.capacity_online !== undefined ? { capacityOnline: body.capacity_online } : {}),
        ...(body.capacity_waitlist !== undefined ? { capacityWaitlist: body.capacity_waitlist } : {}),
        ...(body.capacity_buffer !== undefined ? { capacityBuffer: body.capacity_buffer } : {}),
      }, c.get('staffUserId'))
      c.set('auditTarget', { table: 'workshop_days', id: day_id })
      return c.json(dayRow(row))
    },
  )
  .delete('/:id/days/:day_id', zValidator('param', idDayParam), async c => {
    const { id, day_id } = c.req.valid('param')
    await daysSvc.deleteDay(tenantId(c), id, day_id)
    c.set('auditTarget', { table: 'workshop_days', id: day_id })
    return c.json({ deleted: true })
  })

  // ---- workshop_tiers ----
  .get('/:id/tiers', zValidator('param', idParam), async c => {
    const { id } = c.req.valid('param')
    const rows = await tiersSvc.listTiers(tenantId(c), id)
    return c.json({ tiers: rows.map(tierRow) })
  })
  .post('/:id/tiers', zValidator('param', idParam), zValidator('json', tierCreateSchema), async c => {
    const { id } = c.req.valid('param')
    const body = c.req.valid('json')
    const row = await tiersSvc.createTier(tenantId(c), id, {
      name: body.name,
      description: body.description ?? null,
      regularPriceSgd: body.regular_price_sgd,
      earlyBirdPriceSgd: body.early_bird_price_sgd ?? null,
      earlyBirdQuota: body.early_bird_quota ?? null,
      earlyBirdCutoffAt: body.early_bird_cutoff_at ? new Date(body.early_bird_cutoff_at) : null,
      ord: body.ord,
      dayIds: body.day_ids,
    })
    c.set('auditTarget', { table: 'workshop_tiers', id: row.id })
    return c.json(tierRow(row), 201)
  })
  .patch(
    '/:id/tiers/:tier_id',
    zValidator('param', idTierParam),
    zValidator('json', tierUpdateSchema),
    async c => {
      const { id, tier_id } = c.req.valid('param')
      const body = c.req.valid('json')
      const row = await tiersSvc.updateTier(tenantId(c), id, tier_id, {
        ...(body.name !== undefined ? { name: body.name } : {}),
        ...(body.description !== undefined ? { description: body.description ?? null } : {}),
        ...(body.regular_price_sgd !== undefined ? { regularPriceSgd: body.regular_price_sgd } : {}),
        ...(body.early_bird_price_sgd !== undefined
          ? { earlyBirdPriceSgd: body.early_bird_price_sgd ?? null }
          : {}),
        ...(body.early_bird_quota !== undefined ? { earlyBirdQuota: body.early_bird_quota ?? null } : {}),
        ...(body.early_bird_cutoff_at !== undefined
          ? {
              earlyBirdCutoffAt: body.early_bird_cutoff_at
                ? new Date(body.early_bird_cutoff_at)
                : null,
            }
          : {}),
        ...(body.ord !== undefined ? { ord: body.ord } : {}),
        ...(body.day_ids !== undefined ? { dayIds: body.day_ids } : {}),
      })
      c.set('auditTarget', { table: 'workshop_tiers', id: tier_id })
      return c.json(tierRow(row))
    },
  )
  .delete('/:id/tiers/:tier_id', zValidator('param', idTierParam), async c => {
    const { id, tier_id } = c.req.valid('param')
    await tiersSvc.deleteTier(tenantId(c), id, tier_id)
    c.set('auditTarget', { table: 'workshop_tiers', id: tier_id })
    return c.json({ deleted: true })
  })

  // ---- workshop promotions (applied to all tiers of the workshop) ----
  .get('/:id/promotions', zValidator('param', idParam), async c => {
    const { id } = c.req.valid('param')
    const map = await listManagedPromotionsFor(tenantId(c), 'workshop', [id])
    return c.json({ promotions: (map[id] ?? []).map(serializePromotion) })
  })
  .put(
    '/:id/promotions',
    zValidator('param', idParam),
    zValidator('json', replacePromotionsSchema, explainWorkshop),
    async c => {
      const { id } = c.req.valid('param')
      const body = c.req.valid('json')
      const staffId = c.get('staffUserId')
      const rows = await replacePromotionsForParent(
        tenantId(c),
        'workshop',
        id,
        body.promotions.map(toPromotionWriteInput),
        staffId,
      )
      c.set('auditTarget', { table: 'promotions', id })
      return c.json({ promotions: rows.map(serializePromotion) })
    },
  )

export default app
