import { Hono, type MiddlewareHandler } from 'hono'
import { zValidator } from '@hono/zod-validator'
import { z } from 'zod'
import { clients } from '../../db/schema/identity'
import { clientFontSizeEnum, clientGenderEnum, clientThemeEnum } from '../../db/enums'
import { editOwnProfile } from '../../services/clients/edit-profile'
import { setDisplayPrefs } from '../../services/clients/display-prefs'
import { liveBookingBan } from '../../services/clients/booking-ban'
import { now } from '../../lib/clock'
import {
  getClientEntitlements,
  serializeUnlimitedPlan,
  listClientPackages,
} from '../../services/packages/entitlements'
import {
  listSavedCards,
  removeSavedCard,
  type SavedCard,
} from '../../services/billing/payment-customers'
import { tenantId } from '../../middleware/tenant'
import { creditHistory, serializeCreditHistory } from '../../services/packages/credit-history'
import { publicObjectUrl } from '../../lib/r2'
import { callCounter } from '../../middleware/rate-limit'
import { ERROR_CODES } from '../../shared/error-codes'
import { ForbiddenError } from '../../shared/errors'
import { profilePictureRoutes } from '../profile-picture'

/**
 * A payment method id as the provider writes it (`pm_…`). Not a uuid, so it is
 * length-bounded and character-bounded instead — enough that a path segment
 * cannot become a wild string on its way to a provider call, while the real
 * check of whether it is *this member's* card stays in the service, where the
 * Customer it must belong to is known.
 */
const cardParam = z.object({ id: z.string().min(3).max(255).regex(/^[A-Za-z0-9_]+$/) })

/**
 * Saved cards are read from the provider and removed there, so they have a
 * budget of their own per member, a minute. Looser than checkout's ten, which
 * they must not spend: the profile and the checkout page each read them once a
 * visit, and a member removing every card reads and removes in turn.
 */
const CARD_CALLS_PER_MINUTE = 30
const cardCalls = callCounter({ limit: CARD_CALLS_PER_MINUTE })

const cardRateLimit: MiddlewareHandler = async (c, next) => {
  const wait = cardCalls.spend(`${tenantId(c)}:${c.get('clientId')}`)
  if (wait !== null) {
    c.header('Retry-After', String(wait))
    return c.json({ error: ERROR_CODES.rate_limited }, 429)
  }
  await next()
}

/** What a member may be told about a card of theirs. Never a number. */
const serializeCard = (card: SavedCard) => ({
  id: card.id,
  brand: card.brand,
  last4: card.last4,
  exp_month: card.expMonth,
  exp_year: card.expYear,
})

function serializeProfile(row: typeof clients.$inferSelect) {
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    phone: row.phone,
    gender: row.gender,
    photo_url: publicObjectUrl(row.photoR2Key),
    joined_at: row.joinedAt,
    // While a Booking ban runs, when it ends. The reason stays with staff.
    booking_banned_until: liveBookingBan(row, now()),
    // General settings. A null field is one the member has not chosen: the
    // app's default stands.
    display_prefs: { theme: row.theme, font_size: row.fontSize },
  }
}

function serializeClientPackage(r: Awaited<ReturnType<typeof listClientPackages>>[number]) {
  return {
    id: r.id,
    kind: r.kind,
    // Sold as a trial, whatever its kind (be/CONTEXT.md § Trial). A Credit
    // Bundle trial still says kind `trial` too, until the contract migration.
    is_trial: r.isTrial,
    source_package_id: r.sourcePackageId,
    package_name: r.packageName,
    credits_or_sessions_remaining: r.creditsOrSessionsRemaining,
    expires_at: r.expiresAt,
    purchased_at: r.purchasedAt,
    amount_paid_sgd: r.amountPaidSgd,
    list_price_sgd: r.listPriceSgd,
    active: r.active,
    dormant: r.dormant,
    unlimited_location: r.location,
    duration_months: r.durationMonths,
    // How long a Dormant package will run once its first booking starts it —
    // the member surface prints the promise, the backend keeps the number.
    validity_days: r.validityDays,
    // What this plan paid for the Cross-Location Add-On (§5). Null means it
    // Covers its Home Location only — the member surface reads the null, never
    // re-derives coverage.
    cross_location_paid_sgd: r.crossLocationPaidSgd,
    session_type: r.sessionType,
    // The Entity the package was sold under: the private-session request narrows
    // its Class Types to it. Null on a package with none.
    entity_id: r.entityId,
    // Who this PT package's sessions are with. Null means open to any
    // instructor — the member surface reads the null and never re-derives it.
    bound_instructor: r.boundInstructor,
    // The studio is refunding it: still live, but it can't pay for anything new.
    refund_in_progress: r.refundInProgress,
    // Nor can one whose payment their bank is disputing, until that is decided.
    payment_disputed: r.paymentDisputed,
    // Its Purchase was refunded: ended for that reason, not used up.
    voided: r.voided,
  }
}

// Editable profile fields. The row is the source of truth for a member's name at
// this studio; the email is the account's sign-in address and is read-only here.
// Gender is the member's to give or take back: null clears it. The
// trimmed length limits are the service's, shared with the admin's edit.
const patchSchema = z
  .object({
    name: z.string().optional(),
    phone: z.string().optional(),
    gender: z.enum(clientGenderEnum.enumValues).nullable().optional(),
  })
  .refine(b => b.name !== undefined || b.phone !== undefined || b.gender !== undefined, {
    message: 'at least one of name/phone/gender is required',
  })

// General settings: either or both; one left out keeps its stored value.
const displayPrefsSchema = z
  .object({
    theme: z.enum(clientThemeEnum.enumValues).optional(),
    font_size: z.enum(clientFontSizeEnum.enumValues).optional(),
  })
  .refine(b => b.theme !== undefined || b.font_size !== undefined, {
    message: 'at least one of theme/font_size is required',
  })

const app = new Hono()
  .get('/', c => {
    // clientRow is attached by clientAuth — middleware already loaded it.
    return c.json(serializeProfile(c.get('clientRow')))
  })
  .patch('/', zValidator('json', patchSchema), async c => {
    const body = c.req.valid('json')
    const updated = await editOwnProfile(tenantId(c), c.get('clientId'), body)
    return c.json(serializeProfile(updated))
  })
  // An admin acting as the member is refused: a picture is its owner's choice.
  .route(
    '/',
    profilePictureRoutes(c => {
      if (c.get('impersonatedBy')) {
        throw new ForbiddenError('forbidden', { message: 'Only the member can change their own picture.' })
      }
      return { tenantId: tenantId(c), kind: 'member', id: c.get('clientId') }
    }),
  )
  .patch('/display-prefs', zValidator('json', displayPrefsSchema), async c => {
    const { theme, font_size } = c.req.valid('json')
    const updated = await setDisplayPrefs(tenantId(c), c.get('clientId'), { theme, fontSize: font_size })
    return c.json(serializeProfile(updated))
  })
  .get('/packages', async c => {
    const clientId = c.get('clientId')
    const onlyActive = c.req.query('only_active') === '1'
    const [packages, ent] = await Promise.all([
      listClientPackages(tenantId(c), clientId, onlyActive),
      getClientEntitlements(tenantId(c), clientId),
    ])
    return c.json({
      client_packages: packages.map(serializeClientPackage),
      entitlements: {
        trial_used: ent.trialUsed,
        has_active_unlimited: ent.hasActiveUnlimited,
        unlimited_location: ent.unlimitedLocation,
        // The plan a Cross-Location Add-On would attach to, whether it already
        // carries one, and the rate it prices at (§5).
        unlimited_plan_id: ent.unlimitedPlanId,
        unlimited_covers_both: ent.unlimitedCoversBoth,
        unlimited_plans: ent.unlimitedPlans.map(serializeUnlimitedPlan),
        cross_location_rate_sgd: ent.crossLocationRateSgd,
        dormant: ent.dormant,
        // Several packages may run per Family (be/docs/adr/0010); these say
        // whether any is.
        class_family_running: ent.classFamilyRunning,
        pt_family_running: ent.ptFamilyRunning,
        has_active_bundle_credits: ent.hasActiveBundleCredits,
        pt_1on1_remaining: ent.pt1on1Remaining,
        pt_2on1_remaining: ent.pt2on1Remaining,
      },
    })
  })
  // One package's Credit history: the member's own package, or 404.
  .get('/packages/:id/credit-history', zValidator('param', z.object({ id: z.string().uuid() })), async c => {
    const history = await creditHistory(tenantId(c), c.get('clientId'), c.req.valid('param').id)
    return c.json(serializeCreditHistory(history, 'member'))
  })
  // ---- saved cards ----
  // The member's own cards, and only ever the brand, the last four digits and
  // the expiry — read live from the provider, because a local copy of a card is
  // a copy that goes stale in the exact way that makes a member pick one that
  // no longer works. A member who has saved none gets an empty list, which is
  // the honest answer and not an error.
  .get('/cards', cardRateLimit, async c => {
    const cards = await listSavedCards(tenantId(c), c.get('clientId'))
    return c.json({ cards: cards.map(serializeCard) })
  })
  // Remove one. The id in the path is a string the browser chose, so the
  // service checks it against *this* member's Customer at the provider before
  // detaching anything — without that, this route would let any signed-in
  // member detach any card at any studio. An admin acting as the member is
  // refused before the provider is asked: keeping or dropping a card is its
  // owner's choice, as a picture is.
  .delete('/cards/:id', cardRateLimit, zValidator('param', cardParam), async c => {
    if (c.get('impersonatedBy')) {
      throw new ForbiddenError('forbidden', { message: 'Only the member can remove their saved cards.' })
    }
    await removeSavedCard({
      tenantId: tenantId(c),
      clientId: c.get('clientId'),
      paymentMethodId: c.req.valid('param').id,
    })
    return c.json({ removed: true })
  })

export default app
