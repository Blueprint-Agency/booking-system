import { Hono } from 'hono'
import { zValidator } from '@hono/zod-validator'
import { z } from 'zod'
import * as classCatalog from '../../services/schedule/client-catalog'
import * as classSvc from '../../services/packages/class-packages'
import * as ptSvc from '../../services/packages/pt-packages'
import {
  bestPrice,
  listActivePromotionsFor,
  serializePromotion,
} from '../../services/packages/promotions'
import { getClientEntitlements, serializeUnlimitedPlan } from '../../services/packages/entitlements'
import { trialStandingsByEntity } from '../../services/packages/trial-standing'
import { memberPackagesForClass, serializeMemberPackageForClass } from '../../services/bookings/book'
import { NotFoundError } from '../../shared/errors'
import { tenantId } from '../../middleware/tenant'
import { entityQuery, explainEntityQuery } from '../entity-fields'
import { entityFieldsFor, type EntityFields } from '../../services/catalog/entities'
import * as workshopsSvc from '../../services/workshops/catalog'
import { listMyWorkshopBookings } from '../../services/workshops/my-bookings'
import { listCorporatePackages } from '../../services/packages/corporate-packages'
import {
  listCorporateRequestsForClient,
  type HydratedCorporateRequest,
} from '../../services/corporate/requests'

const idParam = z.object({ id: z.string().uuid() })

const unknownWorkshop = (result: { success: boolean }): void => {
  if (!result.success) throw new NotFoundError('workshop_not_found')
}

function serializeCorporateRequest(r: HydratedCorporateRequest) {
  return {
    id: r.id,
    status: r.status,
    package: r.package,
    created_at: r.createdAt.toISOString(),
    cancelled_at: r.cancelledAt?.toISOString() ?? null,
    who_line: r.cancellation?.who ?? null,
    outcome_line: r.cancellation?.outcome ?? null,
    session: r.session
      ? {
          starts_at: r.session.startsAt.toISOString(),
          ends_at: r.session.endsAt.toISOString(),
          location_name: r.session.locationName,
          instructor_name: r.session.instructorName,
        }
      : null,
  }
}

function serializeClassPackage(
  r: classSvc.ClassPackageRow,
  promos: ReturnType<typeof serializePromotion>[],
  effective: { effectivePriceSgd: string; appliedPromotionId: string | null },
  entity: EntityFields,
) {
  return {
    id: r.id,
    ...entity,
    name: r.name,
    description: r.description,
    kind: r.kind,
    is_trial: r.isTrial,
    credits: r.credits,
    validity_days: r.validityDays,
    duration_months: r.durationMonths,
    price_sgd: r.priceSgd,
    effective_price_sgd: effective.effectivePriceSgd,
    applied_promotion_id: effective.appliedPromotionId,
    promotions: promos,
  }
}

function serializePtPackage(
  r: ptSvc.PtPackageRow,
  promos: ReturnType<typeof serializePromotion>[],
  effective: { effectivePriceSgd: string; appliedPromotionId: string | null },
  entity: EntityFields,
) {
  return {
    id: r.id,
    ...entity,
    name: r.name,
    description: r.description,
    session_type: r.sessionType,
    num_sessions: r.numSessions,
    validity_days: r.validityDays,
    // Instructor-Bound — checkout asks for an instructor on a true, and
    // for nothing at all on a false.
    instructor_bound: r.instructorBound,
    is_trial: r.isTrial,
    price_sgd: r.priceSgd,
    effective_price_sgd: effective.effectivePriceSgd,
    applied_promotion_id: effective.appliedPromotionId,
    promotions: promos,
  }
}

const app = new Hono()
  .get('/classes', async c => {
    const clientId = c.get('clientId')
    const filters = classCatalog.parseClassFilters(c.req.query())
    const cards = await classCatalog.listClassCards(tenantId(c), filters, clientId)
    const [bookedIds, clashes] = await Promise.all([
      classCatalog.myBookedClassIds(
        tenantId(c),
        clientId,
        cards.map(card => card.id),
      ),
      // The member's own booking each class overlaps: one body, one class at a time.
      classCatalog.myClashes(tenantId(c), clientId, cards),
    ])
    return c.json({
      classes: cards.map(card => ({
        ...card,
        is_booked: bookedIds.has(card.id),
        clash: clashes.get(card.id) ?? null,
      })),
    })
  })
  // One class, signed in: the public detail plus the member's own class
  // packages, each Eligible to pay or with the reason it is not, in default
  // order (be/docs/adr/0010). What the Book sheet's package picker lists. The
  // list endpoint above stays cheap; packages are read for the class opened.
  .get('/classes/:id', zValidator('param', z.object({ id: z.string().uuid() })), async c => {
    const clientId = c.get('clientId')
    const { id } = c.req.valid('param')
    const detail = await classCatalog.getClassDetail(tenantId(c), id)
    const mine = await memberPackagesForClass(tenantId(c), clientId, id)
    if (!mine) throw new NotFoundError('class_not_found')
    const clashes = await classCatalog.myClashes(tenantId(c), clientId, [detail])
    return c.json({
      ...detail,
      clash: clashes.get(id) ?? null,
      default_client_package_id: mine.defaultPayerId,
      my_packages: mine.packages.map(serializeMemberPackageForClass),
    })
  })
  .get('/workshops', async c => {
    const cards = await workshopsSvc.listActiveWorkshopCards(tenantId(c))
    return c.json({ workshops: cards })
  })
  // A mistyped or truncated link names no workshop, as an unknown id does.
  .get('/workshops/:id', zValidator('param', idParam, unknownWorkshop), async c => {
    const { id } = c.req.valid('param')
    const detail = await workshopsSvc.getWorkshopDetailPayload(tenantId(c), id)
    return c.json(detail)
  })
  .get('/workshop-bookings', async c => {
    const clientId = c.get('clientId')
    const rows = await listMyWorkshopBookings(tenantId(c), clientId)
    return c.json({ workshop_bookings: rows })
  })
  // `?entity=<slug>` narrows the three package reads to one Entity; a slug
  // naming no live Entity of the studio lists no packages (the entitlements
  // below are the member's own, not the Entity's, so they are still returned).
  .get('/class-packages', zValidator('query', entityQuery, explainEntityQuery), async c => {
    const clientId = c.get('clientId')
    const rows = await classSvc.listClassPackages(tenantId(c), { status: 'active', entitySlug: c.req.valid('query').entity })
    const promos = await listActivePromotionsFor(
      tenantId(c),
      'class_package',
      rows.map(r => r.id),
    )
    const ent = await getClientEntitlements(tenantId(c), clientId)
    const trials = await trialStandingsByEntity(tenantId(c), clientId)
    const entities = await entityFieldsFor(tenantId(c), rows)
    return c.json({
      class_packages: rows.map((r, i) => {
        const ps = promos[r.id] ?? []
        return serializeClassPackage(r, ps.map(serializePromotion), bestPrice(r.priceSgd, ps), entities[i]!)
      }),
      entitlements: {
        // Across every Entity: any trial held, no package held. The trial rules
        // are per Entity, so a page for one Entity reads `trial_by_entity`.
        trial_used: ent.trialUsed,
        trial_eligible: ent.trialEligible,
        // By Entity id, for each live Entity: the group-class trial facts, as a
        // member app from before PT trials reads them.
        trial_by_entity: Object.fromEntries(
          Object.entries(trials).map(([id, t]) => [id, { trial_used: t.group.used, trial_eligible: t.group.eligible }]),
        ),
        // By Entity id and then Trial Type (`group`, `1on1`, `2on1`): whether the
        // member has held a trial of that type there, and whether they are new
        // to the type (a trial of it is for them). be/CONTEXT.md § Trial.
        trial_by_entity_type: Object.fromEntries(
          Object.entries(trials).map(([id, byType]) => [
            id,
            Object.fromEntries(
              Object.entries(byType).map(([type, t]) => [type, { trial_used: t.used, trial_eligible: t.eligible }]),
            ),
          ]),
        ),
        has_active_unlimited: ent.hasActiveUnlimited,
        unlimited_location: ent.unlimitedLocation,
        // The schedule's blocked-class nudge offers the Add-On on the plan that
        // would pay, at the current rate — and stays quiet once it Covers both.
        unlimited_plan_id: ent.unlimitedPlanId,
        unlimited_covers_both: ent.unlimitedCoversBoth,
        // Every live plan, so a row can tell whether ANY of them Covers it.
        unlimited_plans: ent.unlimitedPlans.map(serializeUnlimitedPlan),
        cross_location_rate_sgd: ent.crossLocationRateSgd,
        dormant: ent.dormant,
        class_family_running: ent.classFamilyRunning,
        has_active_bundle_credits: ent.hasActiveBundleCredits,
      },
    })
  })
  .get('/pt-packages', zValidator('query', entityQuery, explainEntityQuery), async c => {
    const rows = await ptSvc.listPtPackages(tenantId(c), { status: 'active', entitySlug: c.req.valid('query').entity })
    const promos = await listActivePromotionsFor(
      tenantId(c),
      'pt_package',
      rows.map(r => r.id),
    )
    const entities = await entityFieldsFor(tenantId(c), rows)
    return c.json({
      pt_packages: rows.map((r, i) => {
        const ps = promos[r.id] ?? []
        return serializePtPackage(r, ps.map(serializePromotion), bestPrice(r.priceSgd, ps), entities[i]!)
      }),
    })
  })
  // Corporate catalogue — surfaced to signed-in members (no promotions).
  .get('/corporate-packages', zValidator('query', entityQuery, explainEntityQuery), async c => {
    const rows = await listCorporatePackages(tenantId(c), { status: 'active', entitySlug: c.req.valid('query').entity })
    const entities = await entityFieldsFor(tenantId(c), rows)
    return c.json({
      corporate_packages: rows.map((r, i) => ({
        id: r.id,
        ...entities[i]!,
        name: r.name,
        description: r.description,
        price_sgd: r.priceSgd,
        status: r.status,
      })),
    })
  })
  // The signed-in member's corporate requests (pending / scheduled / attended / cancelled).
  .get('/corporate-requests', async c => {
    const clientId = c.get('clientId')
    const rows = await listCorporateRequestsForClient(tenantId(c), clientId)
    return c.json({ corporate_requests: rows.map(serializeCorporateRequest) })
  })
  // No route makes one: a Corporate Request is made by paying for the package
  // (`POST /checkout/package` with `package_kind: 'corporate'`), never for free.

export default app
