/**
 * Finance listing — every Money Event in a period, money in and money out.
 *
 * Deliberately thin: it fetches and maps, and does NO arithmetic. Every figure
 * comes out of `summarizeFinance`, so the tiles, the table and the CSV cannot
 * disagree. If you find yourself adding a `+` here, it belongs in ./totals.ts.
 *
 * Money OUT is not re-queried — it is `services/payroll`'s existing five-source
 * union, mapped into Money Events. Payroll stays the owner of what "a completed
 * session that owes pay" means; Finance does not get a second opinion on it.
 *
 * Money IN comes from these places, none of which are a ledger table:
 *   - client_packages                  → purchase (and the Cross-Location Add-On bought with it)
 *   - purchases (add-on)               → a Cross-Location Add-On sold on its own
 *   - bookings (kind = 'workshop')     → workshop_ticket
 *   - purchases (workshop, no member)  → workshop_ticket of a deleted member
 *   - stripe_payments (corporate)      → corporate (one sold at S$0: its purchases row)
 *   - merch_orders                     → merch
 *   - stripe_payments (refunded)       → refund
 *   - stripe_payments (part_refunds)   → refund of part of a payment
 *   - stripe_payments (refund_reversals) → a refund that came back, both ways
 *   - purchases (refunded, unpaid here) → refund of a migrated sale
 * There is no finance_events table and there should not be one: these rows ARE
 * the ledger, and a copy of them would be a second thing to keep true.
 */
import { and, asc, eq, gt, gte, inArray, isNotNull, isNull, like, lt, lte, ne, notExists, or, sql } from 'drizzle-orm'
import { db } from '../../db'
import { anyOf } from '../../db/any-of'
import { clientPackages, classPackages, ptPackages, promoCodes } from '../../db/schema/packages'
import { bookings } from '../../db/schema/bookings'
import { manualAdjustments, purchases, stripePayments } from '../../db/schema/ledger'
import { locations, merchOrders } from '../../db/schema/catalog'
import { workshops } from '../../db/schema/schedule'
import { clients } from '../../db/schema/identity'
import { toSgd } from '../../shared/money'
import { isGift } from '../billing/gift-sale'
import { remainingCents } from '../billing/part-refunds'
import {
  orderPayment,
  orderPurchaseId,
  orderStaffSale,
  processedByView,
  saleProcessors,
  saleRef,
  type SaleRef,
} from '../billing/sale-processor'
import { listPayroll, type PayrollRow } from '../payroll/list'
import { summarizeFinance, type FigureLine, type FinanceSummary } from './totals'
import { heldPackageEntityId } from '../catalog/entities'
import { ADD_ON_ATTACHED_REASON } from '../packages/add-on-sale'
import type { KeptWorkshopTicket } from '../clients/kept-workshop-ticket'
import { entityNames, NO_ENTITY, purchaseEntities } from './entity'
import type { MoneyEvent, MoneyEventType } from './events'
import { locationNames, planSoldAt, saleLocations } from './location'
import { GIFT, offlineMethod, providerMethod, type MethodCategory, type PaymentMethod } from './methods'
import { saleNames } from './names'
import { feeOf, inOneShare, NO_FEE, NOT_RECORDED, shareOut, type Paid, type StripeFee, type Tender } from './paid-through'

/**
 * The Location filter. A Location id narrows to that studio; the literal
 * 'unattributed' narrows to the rows that record no Location at all — see
 * be/CONTEXT.md §Money for why that is a value and not a null hole.
 */
// The portal stopped offering it in January 2027; a tab open from before still sends it.
export const UNATTRIBUTED = 'unattributed'

export interface FinanceFilter {
  from?: Date
  to?: Date
  /** A Location id, or UNATTRIBUTED. */
  location?: string
  /**
   * An Entity id (live or archived), or NO_ENTITY. Narrows every row to the ones
   * filed under it — see ./entity.ts. Not a teaching question, so unlike
   * `classTypeId` it never empties the money-in side.
   */
  entity?: string
  /** Narrows the money-OUT side only — money in names no instructor. */
  instructorId?: string
  /** Narrows the money-OUT side only. Excludes every money-in row. */
  classTypeId?: string
  /** Only sessions whose pay has not been set yet. */
  needsPayOnly?: boolean
  /** Narrow to these transaction types. Empty/absent means every type. */
  types?: readonly MoneyEventType[]
  /** Case-insensitive substring of the member's or the instructor's name. */
  q?: string
  /**
   * Narrow to events paid any of these ways. An event paid two ways matches
   * either; an event with no recorded method — every money-out row — matches none.
   */
  methods?: readonly MethodCategory[]
  /**
   * Narrow to what one person **Sold**: CUSTOMER, a staff id, or NOT_SET. A
   * Refund goes with its sale, and Instructor Pay with the instructor.
   */
  processedBy?: string
}

const base = {
  variant: null,
  party: null,
  locationId: null,
  locationName: null,
  entityId: null,
  entityName: null,
  listPriceSgd: null,
  paidSgd: null,
  promoCode: null,
  refunded: false,
  // Only a package purchase or a workshop ticket can be one, and only when its row or its sale says so.
  complimentary: false,
  instructorId: null,
  instructorName: null,
  paySgd: null,
  payKind: null,
  classTypeId: null,
  endsAt: null,
  sessionType: null,
} satisfies Omit<MoneyEvent, 'kind' | 'type' | 'id' | 'occurredAt'>

/** What a pay row is a payment *for*, in the type column's vocabulary. */
const PAYROLL_TYPE: Record<PayrollRow['kind'], MoneyEventType> = {
  class: 'class',
  pt: 'pt_session',
  workshop: 'workshop',
  manual: 'manual',
}

/** What a package purchase was, in the type column's vocabulary. */
const PACKAGE_TYPE: Record<'credit_bundle' | 'unlimited' | 'pt', MoneyEventType> = {
  credit_bundle: 'credit',
  unlimited: 'unlimited',
  pt: 'pt_package',
}

/**
 * A package purchase's type. A class trial (a Credit Bundle or Unlimited one)
 * is a Trial, filed under Classes as it always was. A PT trial stays a PT
 * Package: its Sale Category is Personal training, and Trial would file it
 * under Classes.
 */
export function packageType(kind: keyof typeof PACKAGE_TYPE, isTrial: boolean): MoneyEventType {
  return isTrial && kind !== 'pt' ? 'trial' : PACKAGE_TYPE[kind]
}

/** Payroll's row shape → a Money Event. Pay rows are the money-out side. */
function payrollToEvent(r: PayrollRow): MoneyEvent {
  return {
    ...base,
    kind: r.kind === 'manual' ? 'manual' : 'instructor_pay',
    type: PAYROLL_TYPE[r.kind],
    id: r.id,
    occurredAt: r.startsAt,
    endsAt: r.endsAt,
    // Payroll's label is the class type, the workshop's name or the entry's own
    // wording — the "which one" of the type, which is exactly the variant.
    variant: r.label,
    locationId: r.locationId,
    locationName: r.locationName,
    // Class pay by the Class Type, PT pay by the request or the paying package,
    // the rest none: decided where the rows are read (payroll/list.ts).
    entityId: r.entityId,
    instructorId: r.instructorId,
    instructorName: r.instructorName,
    paySgd: r.instructorPaySgd,
    payKind: r.kind,
    classTypeId: r.classTypeId,
    sessionType: r.sessionType,
  }
}

/** Bounds on the date a Money Event belongs to. */
const within = (col: Parameters<typeof gte>[0], f: FinanceFilter) => {
  const conds = []
  if (f.from) conds.push(gte(col, f.from))
  if (f.to) conds.push(lte(col, f.to))
  return conds
}

/** The same bounds as `within`, for a date already read. */
const inWindow = (at: Date, f: FinanceFilter) => (!f.from || at >= f.from) && (!f.to || at <= f.to)

/**
 * Which refunded payments are a **Refund** of revenue: the Refund rows below,
 * and the "Refunded" tag on the sale they reverse, both read this.
 *
 * Every money-in row is read off what a sale *delivered*, so money given back
 * before the sale settled never reached Gross, and subtracting it from Net
 * would understate the period by that amount:
 *   - a Purchase still `open`, or closed `abandoned` (an Admin refunding an
 *     ungranted Purchase closes it so, precisely to keep it apart from a
 *     Refund), delivered nothing at all;
 *   - a payment returned *before* its Purchase settled — one card of a Part
 *     Payment given back from the provider's dashboard while the Purchase was
 *     still open, which then counts for nothing towards the Balance (PAY-62) —
 *     is not part of the sale the Purchase later closed at its full price.
 *
 * `settled_at` null is a Purchase from before the column, which settled at an
 * unknown time: its Refunds count, as they always did.
 */
const refundOfRevenue = (tenantId: string) =>
  and(
    eq(stripePayments.tenantId, tenantId),
    // Written into the statement, not sent with it: `stripe_payments_refund_idx`
    // holds only the refunded payments, and is used when the text says so.
    sql`${stripePayments.status} = 'refunded'`,
    // The settled statuses, not "neither `open` nor `abandoned`": behind Row-Level
    // Security Postgres guesses that the second form leaves one row, and plans
    // for it by looking up every Purchase the studio has.
    inArray(purchases.status, ['paid', 'refunded']),
    or(
      isNull(purchases.settledAt),
      isNull(stripePayments.refundedAt),
      gte(stripePayments.refundedAt, purchases.settledAt),
    ),
  )

/**
 * The payments of settled sales that some money went back from, in part or for a
 * while: what `partRefundRows` and `reversedRefundRows` are read off. Over the
 * whole history, in one read: the dates are inside the JSON, and these are few.
 */
const paymentsWithReturns = (tenantId: string) =>
  db
    .select({
      paymentId: stripePayments.id,
      partRefunds: stripePayments.partRefunds,
      reversals: stripePayments.refundReversals,
      /** False for a payment that had all gone back before its sale settled. */
      ofTheSale: sql<boolean>`${or(ne(stripePayments.status, 'refunded'), refundOfRevenue(tenantId))}`,
      clientId: clients.id,
      clientName: clients.name,
      purchaseId: stripePayments.purchaseId,
      clientPackageId: stripePayments.clientPackageId,
      settledAt: purchases.settledAt,
    })
    .from(stripePayments)
    .leftJoin(clients, eq(clients.id, stripePayments.clientId))
    .innerJoin(purchases, eq(purchases.id, stripePayments.purchaseId))
    .where(
      and(
        eq(stripePayments.tenantId, tenantId),
        or(ne(stripePayments.partRefunds, []), ne(stripePayments.refundReversals, [])),
        // Settled, as in `refundOfRevenue`.
        inArray(purchases.status, ['paid', 'refunded']),
      ),
    )
type PaymentWithReturns = Awaited<ReturnType<typeof paymentsWithReturns>>[number]

/**
 * Every **Part Refund** of revenue in the window, one row per time money went
 * back: made on the provider's dashboard, or lost to a Dispute for less than the
 * payment. Each stays on its own date when the rest is refunded later, and the
 * Refund row then carries only what was left.
 *
 * A Purchase still `open` or closed `abandoned` was never revenue, as in
 * `refundOfRevenue`, and nor was a payment that had all gone back before the sale
 * settled. A part of one that stayed does count, whenever it went: the member was
 * never asked for it again, so the sale closed short by it.
 */
const partRefundRows = (payments: readonly PaymentWithReturns[], filter: FinanceFilter) =>
  payments
    .filter(r => r.ofTheSale)
    .flatMap(({ partRefunds, ...r }) =>
      partRefunds.map((p, i) => ({ ...r, id: `${r.paymentId}:${i + 1}`, at: new Date(p.at), amountSgd: p.amount_sgd })),
    )
    .filter(r => inWindow(r.at, filter))

/**
 * Money that went back and then came back to the studio, two rows for each: a
 * Refund on the day it left, and the same amount against it on the day it was
 * the studio's again. A refund the provider could not complete, or a Dispute
 * lost and later won, weeks after: the month it left keeps the figure it closed
 * with, and Net counts the money again from the day it returned.
 *
 * Only of a sale that settled, as in `refundOfRevenue`. A return we never
 * recorded has no `refunded_at`, and undoing it is no money either way.
 */
const reversedRefundRows = (payments: readonly PaymentWithReturns[], filter: FinanceFilter) =>
  payments
    .flatMap(({ reversals, settledAt, ...r }) =>
      reversals.flatMap((v, i) => {
        if (v.refunded_at === null || (settledAt && new Date(v.refunded_at) < settledAt)) return []
        const id = `${r.paymentId}:undone-${i + 1}`
        return [
          { ...r, id, at: new Date(v.refunded_at), paidSgd: `-${v.amount_sgd}`, variant: null, gone: true },
          {
            ...r,
            id: `${id}-back`,
            at: new Date(v.reversed_at),
            paidSgd: v.amount_sgd,
            variant: v.reason === 'dispute_won' ? 'Dispute won' : 'Refund failed',
            gone: false,
          },
        ]
      }),
    )
    .filter(r => inWindow(r.at, filter))

/**
 * What Stripe kept of payments that went back before their sale settled: one
 * card of a part payment refunded, a Purchase abandoned. They are in no sale and
 * no Refund (`refundOfRevenue`), and Stripe keeps its fee all the same, so each
 * is a row of its own on the day it was paid: with its fee, or saying that it is
 * not recorded. One Stripe charged nothing for is no row.
 */
async function feesWithNoSale(tenantId: string, filter: FinanceFilter) {
  return db
    .select({
      id: stripePayments.id,
      purchaseId: stripePayments.purchaseId,
      createdAt: stripePayments.createdAt,
      feeSgd: stripePayments.feeSgd,
      clientId: clients.id,
      clientName: clients.name,
    })
    .from(stripePayments)
    .leftJoin(clients, eq(clients.id, stripePayments.clientId))
    .innerJoin(purchases, eq(purchases.id, stripePayments.purchaseId))
    .where(
      and(
        eq(stripePayments.tenantId, tenantId),
        eq(stripePayments.provider, 'stripe'),
        sql`${stripePayments.status} = 'refunded'`,
        or(isNull(stripePayments.feeSgd), gt(stripePayments.feeSgd, '0')),
        or(
          inArray(purchases.status, ['open', 'abandoned']),
          and(isNotNull(purchases.settledAt), lt(stripePayments.refundedAt, purchases.settledAt)),
        ),
        ...within(stripePayments.createdAt, filter),
      ),
    )
}

interface AddOnSale {
  purchaseId: string
  soldAt: Date
  totalSgd: string
  /** What staff corrected the amount to; null when they never did. */
  correctedSgd: string | null
  /** Where it was sold, once the plan has moved since; null while the plan still says it. */
  soldLocationId: string | null
  /** When the last of its money went back; null while the studio holds any of it. */
  refundedAt: Date | null
}

/**
 * The Cross-Location Add-Ons sold on their own, against a plan the member
 * already held (§5), whether the member bought it or staff recorded one they
 * took the money for: each is a sale of its own, on a Purchase of its own whose
 * payment names the plan, and it belongs to the day THAT sale settled — not to
 * the plan's, which may be months earlier and in a month already closed.
 *
 * Every settled one, by plan, oldest first. A plan carries one Add-On at a
 * time, but may have been sold several: one refunded and bought again, or two
 * checkouts paid at once, the second of which bought nothing and is money the
 * studio holds until it is refunded (PAY-102). Read over the whole history,
 * like the refund tags: the plan and the Add-On sit in different periods by
 * design. An Add-On bought with the plan has no sale of its own and is not here
 * (`addOnsOnThePlan`).
 */
async function standaloneAddOnSales(tenantId: string): Promise<Map<string, AddOnSale[]>> {
  const rows = await db
    .select({
      planId: stripePayments.clientPackageId,
      purchaseId: purchases.id,
      status: purchases.status,
      totalSgd: purchases.totalSgd,
      correctedSgd: purchases.correctedSgd,
      soldLocationId: purchases.soldLocationId,
      settledAt: purchases.settledAt,
      createdAt: purchases.createdAt,
      refundedAt: stripePayments.refundedAt,
    })
    .from(stripePayments)
    .innerJoin(purchases, eq(purchases.id, stripePayments.purchaseId))
    .where(
      and(
        eq(stripePayments.tenantId, tenantId),
        isNotNull(stripePayments.clientPackageId),
        eq(purchases.kind, 'cross_location_add_on'),
        // Settled: an open one is no sale yet, and an abandoned one never will be.
        inArray(purchases.status, ['paid', 'refunded']),
      ),
    )
  const byPlan = new Map<string, AddOnSale[]>()
  for (const r of rows) {
    if (r.planId == null) continue
    const sales = byPlan.get(r.planId) ?? []
    byPlan.set(r.planId, sales)
    const refundedAt = r.status === 'refunded' ? r.refundedAt : null
    // One row per payment, so a Part Payment's cards are one sale.
    const seen = sales.find(s => s.purchaseId === r.purchaseId)
    if (!seen) {
      const { purchaseId, totalSgd, correctedSgd, soldLocationId } = r
      sales.push({ purchaseId, soldAt: r.settledAt ?? r.createdAt, totalSgd, correctedSgd, soldLocationId, refundedAt })
    } else if (refundedAt && (!seen.refundedAt || refundedAt > seen.refundedAt)) {
      seen.refundedAt = refundedAt
    }
  }
  for (const sales of byPlan.values()) sales.sort((a, b) => a.soldAt.getTime() - b.soldAt.getTime())
  return byPlan
}

/**
 * Whether a plan's Add-On column is a sale the plan itself carries: an Add-On
 * bought with it. On a plan whose Add-On was also sold on its own, the column
 * records that sale (or staff's correction of it), which is listed from its own
 * Purchase and must not be counted twice.
 *
 * Staff's own used to have no Purchase, and one still without (restored from an
 * older archive, or with no record of the day it was attached) reads as the
 * plan's: also where every sale of its own was refunded and staff attached
 * another afterwards.
 */
async function addOnsOnThePlan(
  tenantId: string,
  sales: ReadonlyMap<string, AddOnSale[]>,
): Promise<(planId: string) => boolean> {
  const allRefunded = [...sales].filter(([, own]) => own.every(s => s.refundedAt)).map(([planId]) => planId)
  const attached = allRefunded.length
    ? await db
        .select({ planId: manualAdjustments.clientPackageId, createdAt: manualAdjustments.createdAt })
        .from(manualAdjustments)
        .where(
          and(
            eq(manualAdjustments.tenantId, tenantId),
            inArray(manualAdjustments.clientPackageId, allRefunded),
            like(manualAdjustments.reason, `${ADD_ON_ATTACHED_REASON}%`),
          ),
        )
    : []
  return planId => {
    const own = sales.get(planId)
    if (!own) return true
    return attached.some(a => a.planId === planId && own.every(s => s.refundedAt && a.createdAt > s.refundedAt))
  }
}

/**
 * The workshop tickets of permanently deleted members. The booking that carried
 * the money went with the member, so the ticket is read off the Purchase the
 * studio keeps, which deletion left its figures on
 * (services/clients/kept-workshop-ticket.ts). Shaped as the bookings' own rows,
 * so a ticket reads the same before and after.
 *
 * Only deletion empties a Purchase of its member, so `client_id` null is what
 * finds them, and none of them still has a booking to be counted twice with. One
 * emptied before the figures were kept has only its own: the day it settled,
 * its lines, its total, and no Location.
 *
 * Filtered to the window here rather than in the query: the date is inside the
 * metadata, and these are a studio's few.
 */
async function ticketsOfDeletedMembers(tenantId: string, filter: FinanceFilter) {
  const kept = sql`${purchases.metadata}->'workshop_ticket'`
  const rows = await db
    .select({
      id: purchases.id,
      ticket: sql<KeptWorkshopTicket | null>`${kept}`,
      settledAt: purchases.settledAt,
      createdAt: purchases.createdAt,
      totalSgd: purchases.totalSgd,
      lines: purchases.lines,
      workshopId: workshops.id,
      workshopName: workshops.name,
      locationId: workshops.locationId,
      locationName: locations.name,
      promoCode: promoCodes.code,
    })
    .from(purchases)
    .leftJoin(workshops, and(eq(workshops.tenantId, tenantId), sql`${workshops.id}::text = ${kept}->>'workshop_id'`))
    .leftJoin(locations, eq(locations.id, workshops.locationId))
    .leftJoin(promoCodes, and(eq(promoCodes.tenantId, tenantId), sql`${promoCodes.id}::text = ${kept}->>'promo_code_id'`))
    .where(
      and(
        eq(purchases.tenantId, tenantId),
        eq(purchases.kind, 'workshop'),
        isNull(purchases.clientId),
        inArray(purchases.status, ['paid', 'refunded']),
      ),
    )
  return rows
    .map(r => ({
      id: r.id,
      bookedAt: r.ticket ? new Date(r.ticket.booked_at) : (r.settledAt ?? r.createdAt),
      // A workshop sale is one line, for one place (services/workshops/checkout.ts).
      listPriceSgd: r.ticket?.list_price_sgd ?? r.lines[0]?.listPriceSgd ?? r.totalSgd,
      amountPaidSgd: r.ticket?.amount_paid_sgd ?? r.totalSgd,
      gift: r.ticket?.gift ?? false,
      workshopId: r.workshopId,
      workshopName: r.workshopName ?? r.lines[0]?.description ?? null,
      locationId: r.locationId,
      locationName: r.locationName,
      promoCode: r.promoCode,
      clientId: null,
      clientName: null,
      purchaseId: r.id,
    }))
    .filter(r => inWindow(r.bookedAt, filter))
}

/**
 * What a plan's own sale charged for the Add-On in it, whatever the amount reads
 * since: the sale's total less the plan's price. Null where it charged for none.
 */
const chargedAddOnSgd = sql<string | null>`case
  when ${purchases.totalSgd} > ${clientPackages.amountPaidSgd}
  then (${purchases.totalSgd} - ${clientPackages.amountPaidSgd})::text end`

/** The package purchases in the window, and the Add-Ons hanging off them. */
async function planSales(tenantId: string, filter: FinanceFilter) {
  const addOnSales = await standaloneAddOnSales(tenantId)
  // The plans with an Add-On sale of its own in the window, whatever the plan's own date.
  const addOnPlansInWindow = [...addOnSales]
    .filter(([, own]) => own.some(s => inWindow(s.soldAt, filter)))
    .map(([planId]) => planId)
  const purchasedInWindow = within(clientPackages.purchasedAt, filter)

  const packageRead = db
    .select({
      id: clientPackages.id,
      purchasedAt: clientPackages.purchasedAt,
      kind: clientPackages.kind,
      isTrial: clientPackages.isTrial,
      listPriceSgd: clientPackages.listPriceSgd,
      amountPaidSgd: clientPackages.amountPaidSgd,
      crossLocationPaidSgd: clientPackages.crossLocationPaidSgd,
      soldAddOnSgd: clientPackages.soldAddOnSgd,
      // Where it was sold; `homeLocationId` is where staff may have moved it since.
      locationId: planSoldAt,
      homeLocationId: clientPackages.locationId,
      promoCode: promoCodes.code,
      clientId: clients.id,
      clientName: clients.name,
      classPackageName: classPackages.name,
      ptPackageName: ptPackages.name,
      purchaseId: clientPackages.purchaseId,
      complimentary: clientPackages.complimentary,
      saleStatus: purchases.status,
      chargedAddOnSgd,
      // A plan names no Entity of its own: it reads its source package's, so
      // moving the package moves what was sold from it.
      entityId: heldPackageEntityId,
    })
    .from(clientPackages)
    .leftJoin(clients, eq(clients.id, clientPackages.clientId))
    .leftJoin(purchases, eq(purchases.id, clientPackages.purchaseId))
    .leftJoin(promoCodes, eq(promoCodes.id, clientPackages.appliedPromoCodeId))
    .leftJoin(classPackages, eq(classPackages.id, clientPackages.sourceClassPackageId))
    .leftJoin(ptPackages, eq(ptPackages.id, clientPackages.sourcePtPackageId))
    .where(
      and(
        eq(clientPackages.tenantId, tenantId),
        // Bought in the window, or carrying an Add-On whose own sale was. Each
        // row below is then emitted only for the line whose date is in it.
        purchasedInWindow.length === 0
          ? undefined
          : addOnPlansInWindow.length === 0
            ? and(...purchasedInWindow)
            : or(and(...purchasedInWindow), inArray(clientPackages.id, addOnPlansInWindow)),
      ),
    )
  const [packageRows, addOnIsThePlans] = await Promise.all([packageRead, addOnsOnThePlan(tenantId, addOnSales)])
  return { addOnSales, packageRows, addOnIsThePlans }
}

/**
 * Money in. `detail` off is for the sums alone (`getFinanceFigures`): what only
 * a listed row says is not read, and is null or false on every event: what a
 * Refund or a corporate sale was of, where a Refund's sale was, whether a sale
 * was refunded since and who sold it.
 */
async function listMoneyIn(tenantId: string, filter: FinanceFilter, detail: boolean): Promise<MoneyEvent[]> {
  // A class-type or instructor filter is a question about teaching, and no
  // money-in row answers it. Returning nothing beats returning rows that
  // silently ignore the filter the admin set.
  if (filter.classTypeId || filter.instructorId || filter.needsPayOnly) return []

  // Every money-in query below LEFT joins the member: a member permanently
  // deleted leaves their sales, payments and orders behind with no client
  // (services/clients/member-tables.ts keeps them as the studio's accounts), and
  // an inner join would quietly delete that money from every closed month.
  //
  // A `…Read` is only written where it stands: none needs another's answer, so
  // they are all sent together, further down. Asked one after another, each
  // waited its turn behind whatever else the server was answering.

  // -- workshop tickets -------------------------------------------------------
  // Only bookings that actually carry money: class and PT bookings are paid for
  // by a package, and counting them would double-count that package's purchase.
  const workshopRead = db
    .select({
      id: bookings.id,
      bookedAt: bookings.bookedAt,
      listPriceSgd: bookings.listPriceSgd,
      amountPaidSgd: bookings.amountPaidSgd,
      workshopId: workshops.id,
      workshopName: workshops.name,
      locationId: workshops.locationId,
      locationName: locations.name,
      promoCode: promoCodes.code,
      clientId: clients.id,
      clientName: clients.name,
      purchaseId: bookings.purchaseId,
      gift: isGift,
    })
    .from(bookings)
    .leftJoin(clients, eq(clients.id, bookings.clientId))
    .leftJoin(purchases, eq(purchases.id, bookings.purchaseId))
    .innerJoin(workshops, eq(workshops.id, bookings.workshopId))
    .leftJoin(locations, eq(locations.id, workshops.locationId))
    .leftJoin(promoCodes, eq(promoCodes.id, bookings.appliedPromoCodeId))
    .where(
      and(
        eq(bookings.tenantId, tenantId),
        eq(bookings.kind, 'workshop'),
        isNotNull(bookings.listPriceSgd),
        ...within(bookings.bookedAt, filter),
      ),
    )

  // -- corporate package sales ------------------------------------------------
  // No client_packages row exists for these, so there is no List Price to
  // compare against and no Promo Code that could have applied — the price is
  // negotiated off-platform. List equals paid, and the discount is always zero.
  //
  // `succeeded` OR `refunded`, NOT `succeeded` alone: the refund webhook flips
  // the status, so filtering to succeeded would delete the sale from Gross while
  // leaving its negative Refund row standing — Net understated by twice the
  // amount, and a purchase that visibly happened missing from the month it
  // happened in. Every other money-in source reads its own table and is immune;
  // corporate is the only kind that reads the payment row itself.
  //
  // And only of a sale that settled, as for every other kind: a payment given
  // back before it was recorded closes its Purchase `abandoned`, and one given
  // back before the rest was paid was no part of the sale. Neither has a Refund
  // row (`refundOfRevenue`), so counting it here would be money nobody holds.
  const corporateRead = db
    .select({
      id: stripePayments.id,
      createdAt: stripePayments.createdAt,
      amountSgd: stripePayments.amountSgd,
      clientId: clients.id,
      clientName: clients.name,
      paymentIntentId: stripePayments.paymentIntentId,
      purchaseId: stripePayments.purchaseId,
    })
    .from(stripePayments)
    .leftJoin(clients, eq(clients.id, stripePayments.clientId))
    .innerJoin(purchases, eq(purchases.id, stripePayments.purchaseId))
    .where(
      and(
        eq(stripePayments.tenantId, tenantId),
        eq(stripePayments.kind, 'corporate_package'),
        inArray(purchases.status, ['paid', 'refunded']),
        or(eq(stripePayments.status, 'succeeded'), refundOfRevenue(tenantId)),
        ...within(stripePayments.createdAt, filter),
      ),
    )
  // One sold at S$0 reached no payment provider, so its Purchase is its row.
  const freeCorporateRead = db
    .select({
      id: purchases.id,
      createdAt: sql`coalesce(${purchases.settledAt}, ${purchases.createdAt})`.mapWith(purchases.createdAt),
      clientId: clients.id,
      clientName: clients.name,
    })
    .from(purchases)
    .leftJoin(clients, eq(clients.id, purchases.clientId))
    .where(
      and(
        eq(purchases.tenantId, tenantId),
        eq(purchases.kind, 'corporate_package'),
        eq(purchases.totalSgd, '0.00'),
        inArray(purchases.status, ['paid', 'refunded']),
      ),
    )

  // -- merch orders -----------------------------------------------------------
  // Read from `merch_orders`, NOT from `stripe_payments` where kind = 'merch'.
  // The order row is the purchase: it exists for a free item too (which never
  // reaches the payment provider and so has no payment row at all), and it keeps
  // its own frozen copy of the title and the amount, so renaming, repricing or
  // deleting the catalogue item never rewrites what the member bought.
  //
  // A Merch Order takes no Promo Code and has no Location — one shelf, both
  // studios hand it over — so its List Price is what was paid, its discount is
  // zero, and it reports as Unattributed. One staff sold is the exception: they
  // typed its price or gave it, so its Purchase, which has the order's own id
  // (`catalog/merch-staff-sale.ts`), says the List Price and whether it was a
  // gift. Read off the lines and the total, which outlive a deleted member.
  const merchRead = db
    .select({
      id: merchOrders.id,
      createdAt: merchOrders.createdAt,
      title: merchOrders.title,
      amountSgd: merchOrders.amountSgd,
      clientId: clients.id,
      clientName: clients.name,
      paymentIntentId: merchOrders.stripePaymentIntentId,
      staffSaleId: purchases.id,
      purchaseId: orderPurchaseId,
      listPriceSgd: sql<string>`coalesce(${purchases.lines}->0->>'listPriceSgd', ${merchOrders.amountSgd}::text)`,
      gift: sql<boolean>`coalesce(${purchases.totalSgd} = 0, false)`,
    })
    .from(merchOrders)
    .leftJoin(clients, eq(clients.id, merchOrders.clientId))
    .leftJoin(purchases, orderStaffSale)
    .leftJoin(stripePayments, orderPayment)
    .where(and(eq(merchOrders.tenantId, tenantId), ...within(merchOrders.createdAt, filter)))

  // -- refunds ----------------------------------------------------------------
  // A Refund is the whole purchase back. It lands on its OWN date so a closed
  // month never restates itself, and the purchase row it reverses stays in the
  // set, tagged — see be/docs/adr/0002-finance-replaces-payroll.md.
  const refundRead = db
    .select({
      id: stripePayments.id,
      paymentIntentId: stripePayments.paymentIntentId,
      refundedAt: stripePayments.refundedAt,
      amountSgd: stripePayments.amountSgd,
      partRefunds: stripePayments.partRefunds,
      kind: stripePayments.kind,
      clientId: clients.id,
      clientName: clients.name,
      purchaseId: stripePayments.purchaseId,
      clientPackageId: stripePayments.clientPackageId,
    })
    .from(stripePayments)
    .leftJoin(clients, eq(clients.id, stripePayments.clientId))
    // The Purchase the payment belongs to, for the settlement test.
    .innerJoin(purchases, eq(purchases.id, stripePayments.purchaseId))
    .where(
      and(
        // **Only money given back from a settled sale is a Refund** — see
        // `refundOfRevenue`. `abandoned` is named beside `open` so the answer
        // is the same whichever side of the status flip a query runs on.
        refundOfRevenue(tenantId),
        isNotNull(stripePayments.refundedAt),
        ...within(stripePayments.refundedAt, filter),
      ),
    )

  // A Refund of a sale that reached no payment provider: one made before the
  // studio came to the platform, migrated with its return or refunded here
  // since. There is no payment row to date it, so the Purchase carries the date itself. A
  // Purchase with a payment behind it is refunded through that payment and
  // read above — never here as well, or the month would lose it twice.
  const migratedRefunded = and(
    eq(purchases.tenantId, tenantId),
    eq(purchases.status, 'refunded'),
    isNotNull(purchases.refundedAt),
    notExists(
      db
        .select({ id: stripePayments.id })
        .from(stripePayments)
        .where(and(eq(stripePayments.tenantId, tenantId), eq(stripePayments.purchaseId, purchases.id))),
    ),
  )
  const migratedRefundRead = db
    .select({
      id: purchases.id,
      refundedAt: purchases.refundedAt,
      totalSgd: purchases.totalSgd,
      clientId: clients.id,
      clientName: clients.name,
    })
    .from(purchases)
    .leftJoin(clients, eq(clients.id, purchases.clientId))
    .where(and(migratedRefunded, ...within(purchases.refundedAt, filter)))
  // Over the whole history, for the tag, like the refunded payments below.
  const migratedRefundedRead = db.select({ id: purchases.id }).from(purchases).where(migratedRefunded)

  // Which purchases carry the "Refunded" tag. Read over the WHOLE history, not
  // the filtered window: a purchase in August refunded in September is still a
  // refunded purchase when you look at August. The same refunds the Refund rows
  // are (`refundOfRevenue`), so a sale is tagged exactly when a Refund of it
  // exists — not for a part payment returned before it settled.
  //
  // Two keys off one query, because the rows above are keyed two ways: a plan
  // and a workshop booking name the Purchase, while a corporate payment
  // and a Merch Order still name the intent. Both come off the same refunded
  // payment rows, so they cannot disagree.
  const refundedPaymentsRead = db
    .select({
      intent: stripePayments.paymentIntentId,
      purchaseId: stripePayments.purchaseId,
    })
    .from(stripePayments)
    .innerJoin(purchases, eq(purchases.id, stripePayments.purchaseId))
    .where(refundOfRevenue(tenantId))
  // A gift staff took back: no payment to read it off, and no Refund row,
  // because no money moved. The tag is all it gets.
  const giftsTakenBackRead = db
    .select({ id: purchases.id })
    .from(purchases)
    .where(and(eq(purchases.tenantId, tenantId), eq(purchases.status, 'refunded'), eq(purchases.totalSgd, '0.00')))

  const [
    { addOnSales, packageRows, addOnIsThePlans },
    workshopRows,
    keptTickets,
    corporateRows,
    freeCorporateRows,
    merchRows,
    refundRows,
    withReturns,
    loneFees,
    migratedRefundRows,
    refundedPayments,
    migratedRefundedIds,
    giftsTakenBack,
    nameOfLocation,
  ] = await Promise.all([
    planSales(tenantId, filter),
    workshopRead,
    ticketsOfDeletedMembers(tenantId, filter),
    corporateRead,
    freeCorporateRead,
    merchRead,
    refundRead,
    paymentsWithReturns(tenantId),
    feesWithNoSale(tenantId, filter),
    migratedRefundRead,
    // Read for the sums too: which payments paid for a sale depends on it (`countsToTheSale`).
    refundedPaymentsRead,
    detail ? migratedRefundedRead : [],
    detail ? giftsTakenBackRead : [],
    detail ? locationNames(tenantId) : new Map<string, string>(),
  ])
  const freeCorporate = freeCorporateRows.filter(r => inWindow(r.createdAt, filter))
  const partRows = partRefundRows(withReturns, filter)
  const reversedRows = reversedRefundRows(withReturns, filter)

  const refundedIntents = new Set(refundedPayments.map(r => r.intent))
  const refundedPurchases = new Set([
    ...refundedPayments.map(r => r.purchaseId),
    ...migratedRefundedIds.map(r => r.id),
    ...giftsTakenBack.map(r => r.id),
  ])
  const isRefunded = (intent: string | null) => intent != null && refundedIntents.has(intent)
  const purchaseRefunded = (purchaseId: string | null) =>
    purchaseId != null && refundedPurchases.has(purchaseId)

  const paidWithRead = paymentMethods(tenantId, {
    // Every Purchase an event below is read off: a row's own, and an Add-On's.
    purchaseIds: [
      ...packageRows.flatMap(r => [r.purchaseId, ...(addOnSales.get(r.id) ?? []).map(s => s.purchaseId)]),
      ...workshopRows.map(r => r.purchaseId),
      ...keptTickets.map(r => r.purchaseId),
      ...corporateRows.map(r => r.purchaseId),
      ...refundRows.map(r => r.purchaseId),
      ...partRows.map(r => r.purchaseId),
      ...reversedRows.map(r => r.purchaseId),
      ...migratedRefundRows.map(r => r.id),
      ...merchRows.map(r => r.purchaseId),
    ],
    // A Merch Order names its payment, and no Purchase.
    intents: merchRows.map(r => r.paymentIntentId),
    countsToTheSale: p => p.status !== 'refunded' || refundedIntents.has(p.intent),
  })
  /** A free package's, workshop place's or Merch's method: Gift where staff added it as a sale, none on one from before that, or imported. */
  const givenWith = (purchaseId: string | null) => (purchaseId == null ? [] : [GIFT])

  // Which Entity each corporate sale and each Refund belongs to: neither row has
  // a column for it, so it is read off what the Purchase bought.
  const returns = [...refundRows, ...partRows, ...reversedRows]
  const corporateAndReturns = [
    ...corporateRows.map(r => r.purchaseId),
    ...freeCorporate.map(r => r.id),
    ...returns.map(r => r.purchaseId),
    ...migratedRefundRows.map(r => r.id),
    ...loneFees.map(r => r.purchaseId),
  ]
  // The sums need it only to narrow to one Entity.
  const byEntity = detail || filter.entity
  const filedUnderRead = purchaseEntities(
    tenantId,
    byEntity ? corporateAndReturns : [],
    byEntity ? returns.flatMap(r => (r.clientPackageId ? [r.clientPackageId] : [])) : [],
  )
  // Each Refund sits under its sale's Location, so filtering to one shows both.
  const returned = [
    ...returns.map(r => ({ purchaseId: r.purchaseId, planId: r.clientPackageId })),
    ...migratedRefundRows.map(r => ({ purchaseId: r.id, planId: null })),
  ]

  // The row that says who processed each: its Purchase, or its own where it has none.
  type Sold = { id: string; purchaseId: string | null }
  const soldAs = {
    package: (r: Sold) => saleRef(r.purchaseId, { of: 'package', id: r.id }),
    place: (r: Sold) => saleRef(r.purchaseId, { of: 'booking', id: r.id }),
    order: (r: Sold) => saleRef(r.purchaseId, { of: 'order', id: r.id }),
    purchase: (id: string): SaleRef => ({ of: 'purchase', id }),
  }
  const everySale = () => [
    ...packageRows.flatMap(r => [soldAs.package(r), ...(addOnSales.get(r.id) ?? []).map(s => soldAs.purchase(s.purchaseId))]),
    ...[...workshopRows, ...keptTickets].map(soldAs.place),
    ...corporateAndReturns.map(soldAs.purchase),
    ...merchRows.map(soldAs.order),
  ]
  // Asked about no sale, a read answers for none and sends nothing.
  const [paidWith, filedUnder, nameOf, soldAt, processorOf] = await Promise.all([
    paidWithRead,
    filedUnderRead,
    saleNames(tenantId, detail ? corporateAndReturns : []),
    saleLocations(tenantId, detail ? returned : [], nameOfLocation),
    saleProcessors(tenantId, detail ? everySale() : []),
  ])
  const processedBy = (sale: SaleRef, customerName: string | null) =>
    detail ? processedByView(sale, processorOf(sale), customerName) : undefined

  const events: MoneyEvent[] = []
  const at = (locationId: string | null) => ({
    locationId,
    locationName: locationId == null ? null : (nameOfLocation.get(locationId) ?? null),
  })

  for (const r of packageRows) {
    const entityId = r.entityId ?? null
    // Bought with the plan, an Add-On is part of the plan's sale: its date, its
    // Refund, how it was paid. One given with a comped plan was given too, at $0.
    // Off the plan since, `soldAddOnSgd` says what it was sold at: staff removing
    // it changes what the plan covers, not what was sold. At what staff corrected
    // it to, until the plan is refunded: then what was charged, which went back.
    const onThePlan = r.crossLocationPaidSgd != null && addOnIsThePlans(r.id)
    const recorded = r.soldAddOnSgd ?? (onThePlan ? r.crossLocationPaidSgd : null)
    const withThePlan = recorded != null && r.saleStatus === 'refunded' ? (r.chargedAddOnSgd ?? recorded) : recorded
    // One sale, so one set of payments paid for both.
    const [paidForPlan, paidForAddOn] = paidWith.shareOf(r.purchaseId, [r.amountPaidSgd, ...(withThePlan == null ? [] : [withThePlan])])
    // Read for its Add-On alone when only that sale is in the window.
    if (inWindow(r.purchasedAt, filter)) events.push({
      ...base,
      kind: 'purchase',
      type: packageType(r.kind, r.isTrial),
      id: r.id,
      entityId,
      occurredAt: r.purchasedAt,
      // The catalogue item bought — "Bundle of 10". Null where the source
      // package has been deleted: the type still says what it was.
      variant: r.classPackageName ?? r.ptPackageName,
      party: r.clientName,
      partyId: r.clientId,
      ...at(r.locationId),
      listPriceSgd: r.listPriceSgd,
      paidSgd: r.amountPaidSgd,
      promoCode: r.promoCode,
      refunded: purchaseRefunded(r.purchaseId),
      complimentary: r.complimentary,
      methods: r.complimentary ? givenWith(r.purchaseId) : paidWith.forPurchase(r.purchaseId),
      paidThrough: paidForPlan!.shares,
      stripeFee: paidForPlan!.fee,
      processedBy: processedBy(soldAs.package(r), r.clientName),
    })
    // The Add-Ons' own lines. An Add-On is not part of the plan's List Price,
    // so each is its own Money Event with no discount — never a discount on the
    // plan.
    const addOns: {
      soldAt: Date
      amountSgd: string
      purchaseId: string | null
      locationId: string | null
      complimentary: boolean
      paid: Paid
    }[] = []
    if (withThePlan != null) {
      addOns.push({
        soldAt: r.purchasedAt,
        amountSgd: withThePlan,
        purchaseId: r.purchaseId,
        locationId: r.locationId,
        // Nobody paid for one given with a gift. One with a price on it was paid for.
        complimentary: r.complimentary && withThePlan === '0.00',
        paid: paidForAddOn!,
      })
    }
    // Sold on its own, it is a sale of its own: on that sale's date, and
    // refunded when THAT Purchase was — the plan's Refund does not return it.
    // At what staff corrected it to, unless it was refunded: then what was
    // charged, which is what went back. Corrected before the sale kept that
    // itself, the plan's column says it, as long as it was sold only once.
    const own = addOnSales.get(r.id) ?? []
    const onceCorrected = own.length === 1 && !onThePlan ? r.crossLocationPaidSgd : null
    for (const s of own) {
      const amountSgd = (s.refundedAt ? null : s.correctedSgd) ?? onceCorrected ?? s.totalSgd
      addOns.push({
        soldAt: s.soldAt,
        amountSgd,
        purchaseId: s.purchaseId,
        locationId: s.soldLocationId ?? r.homeLocationId,
        complimentary: false,
        paid: paidWith.shareOf(s.purchaseId, [amountSgd])[0]!,
      })
    }
    for (const [i, a] of addOns.entries()) {
      if (!inWindow(a.soldAt, filter)) continue
      events.push({
        ...base,
        kind: 'addon',
        type: 'addon',
        // The plan's first Add-On goes by the plan's id. Any other goes by its
        // own Purchase's, so no two rows share a key.
        id: i === 0 ? r.id : a.purchaseId!,
        entityId,
        occurredAt: a.soldAt,
        party: r.clientName,
        partyId: r.clientId,
        ...at(a.locationId),
        listPriceSgd: a.amountSgd,
        paidSgd: a.amountSgd,
        refunded: purchaseRefunded(a.purchaseId),
        complimentary: a.complimentary,
        methods: a.complimentary ? givenWith(a.purchaseId) : paidWith.forPurchase(a.purchaseId),
        paidThrough: a.paid.shares,
        stripeFee: a.paid.fee,
        processedBy: processedBy(soldAs.package({ id: r.id, purchaseId: a.purchaseId }), r.clientName),
      })
    }
  }

  for (const r of [...workshopRows, ...keptTickets]) {
    const [paid] = paidWith.shareOf(r.purchaseId, [r.amountPaidSgd ?? '0.00'])
    events.push({
      ...base,
      kind: 'workshop_ticket',
      type: 'workshop',
      id: r.id,
      occurredAt: r.bookedAt,
      variant: r.workshopName,
      workshopId: r.workshopId,
      party: r.clientName,
      partyId: r.clientId,
      locationId: r.locationId,
      locationName: r.locationName,
      listPriceSgd: r.listPriceSgd,
      paidSgd: r.amountPaidSgd,
      promoCode: r.promoCode,
      refunded: purchaseRefunded(r.purchaseId),
      complimentary: r.gift,
      methods: r.gift ? givenWith(r.purchaseId) : paidWith.forPurchase(r.purchaseId),
      paidThrough: paid!.shares,
      stripeFee: paid!.fee,
      processedBy: processedBy(soldAs.place(r), r.clientName),
    })
  }

  for (const r of corporateRows) {
    events.push({
      ...base,
      kind: 'corporate',
      type: 'corporate',
      id: r.id,
      entityId: filedUnder.ofPurchase(r.purchaseId),
      occurredAt: r.createdAt,
      variant: nameOf(r.purchaseId),
      party: r.clientName,
      partyId: r.clientId,
      listPriceSgd: r.amountSgd,
      paidSgd: r.amountSgd,
      refunded: isRefunded(r.paymentIntentId),
      methods: paidWith.forPayment(r.id),
      paidThrough: inOneShare(r.amountSgd, paidWith.tenderOf(r.id)),
      stripeFee: paidWith.feeOfPayment(r.id),
      processedBy: processedBy(soldAs.purchase(r.purchaseId), r.clientName),
    })
  }

  for (const r of freeCorporate) {
    events.push({
      ...base,
      kind: 'corporate',
      type: 'corporate',
      id: r.id,
      entityId: filedUnder.ofPurchase(r.id),
      occurredAt: r.createdAt,
      variant: nameOf(r.id),
      party: r.clientName,
      partyId: r.clientId,
      listPriceSgd: '0.00',
      paidSgd: '0.00',
      refunded: purchaseRefunded(r.id),
      processedBy: processedBy(soldAs.purchase(r.id), r.clientName),
    })
  }

  for (const r of merchRows) {
    const [paid] = paidWith.shareOf(r.purchaseId, [r.amountSgd])
    events.push({
      ...base,
      kind: 'merch',
      type: 'merch',
      id: r.id,
      occurredAt: r.createdAt,
      // The title frozen on the order, not the catalogue's current one.
      variant: r.title,
      party: r.clientName,
      partyId: r.clientId,
      listPriceSgd: r.listPriceSgd,
      paidSgd: r.amountSgd,
      // A gift taken back has no payment to read it off.
      refunded: isRefunded(r.paymentIntentId) || purchaseRefunded(r.staffSaleId),
      complimentary: r.gift,
      // A free item never reached the provider, and has no intent to look up.
      methods: r.gift ? givenWith(r.staffSaleId) : paidWith.forIntent(r.paymentIntentId),
      paidThrough: paid!.shares,
      stripeFee: paid!.fee,
      processedBy: processedBy(soldAs.order(r), r.clientName),
    })
  }

  for (const r of refundRows) {
    // What went back in parts is on rows of its own, below.
    const left = toSgd(remainingCents(r))
    if (left === '0.00') continue
    events.push({
      ...base,
      kind: 'refund',
      type: 'refund',
      id: r.id,
      // A Standalone Add-On's own Purchase bought no plan, so its payment's plan answers.
      entityId: filedUnder.ofPurchase(r.purchaseId, r.clientPackageId),
      ...soldAt(r.purchaseId, r.clientPackageId),
      // Guarded by isNotNull above; the cast is the query's shape, not a guess.
      occurredAt: r.refundedAt as Date,
      refundOf: nameOf(r.purchaseId),
      party: r.clientName,
      partyId: r.clientId,
      paidSgd: `-${left}`,
      refunded: true,
      // Where the money went back: the payment it returned.
      methods: paidWith.forPayment(r.id),
      paidThrough: inOneShare(`-${left}`, paidWith.tenderOf(r.id)),
      processedBy: processedBy(soldAs.purchase(r.purchaseId), r.clientName),
    })
  }

  for (const r of partRows) {
    events.push({
      ...base,
      kind: 'refund',
      type: 'refund',
      id: r.id,
      entityId: filedUnder.ofPurchase(r.purchaseId, r.clientPackageId),
      ...soldAt(r.purchaseId, r.clientPackageId),
      occurredAt: r.at,
      // Says what it is: without it, a smaller figure than the sale's reads as
      // a mistake.
      variant: 'Part refund',
      refundOf: nameOf(r.purchaseId),
      party: r.clientName,
      partyId: r.clientId,
      paidSgd: `-${r.amountSgd}`,
      refunded: true,
      methods: paidWith.forPayment(r.paymentId),
      paidThrough: inOneShare(`-${r.amountSgd}`, paidWith.tenderOf(r.paymentId)),
      processedBy: processedBy(soldAs.purchase(r.purchaseId), r.clientName),
    })
  }

  for (const r of reversedRows) {
    events.push({
      ...base,
      kind: 'refund',
      type: 'refund',
      id: r.id,
      entityId: filedUnder.ofPurchase(r.purchaseId, r.clientPackageId),
      ...soldAt(r.purchaseId, r.clientPackageId),
      occurredAt: r.at,
      variant: r.variant,
      refundOf: nameOf(r.purchaseId),
      party: r.clientName,
      partyId: r.clientId,
      paidSgd: r.paidSgd,
      refunded: r.gone,
      methods: paidWith.forPayment(r.paymentId),
      paidThrough: inOneShare(r.paidSgd, paidWith.tenderOf(r.paymentId)),
      processedBy: processedBy(soldAs.purchase(r.purchaseId), r.clientName),
    })
  }

  for (const r of loneFees) {
    events.push({
      ...base,
      kind: 'fee',
      type: 'stripe_fee',
      id: r.id,
      entityId: filedUnder.ofPurchase(r.purchaseId),
      occurredAt: r.createdAt,
      variant: nameOf(r.purchaseId),
      party: r.clientName,
      partyId: r.clientId,
      stripeFee: feeOf({ through: 'stripe', method: null, in_app: true, feeSgd: r.feeSgd }),
    })
  }

  for (const r of migratedRefundRows) {
    events.push({
      ...base,
      kind: 'refund',
      type: 'refund',
      id: r.id,
      entityId: filedUnder.ofPurchase(r.id),
      ...soldAt(r.id),
      occurredAt: r.refundedAt as Date,
      refundOf: nameOf(r.id),
      party: r.clientName,
      partyId: r.clientId,
      // The whole sale back. A refunded Purchase holds nothing, so its total is what went back.
      paidSgd: `-${r.totalSgd}`,
      refunded: true,
      methods: paidWith.forPurchase(r.id),
      paidThrough: inOneShare(`-${r.totalSgd}`, paidWith.offlineTenderOf(r.id)),
      processedBy: processedBy(soldAs.purchase(r.id), r.clientName),
    })
  }

  return events
}

/** The most sales `paymentMethods` asks for by id. */
const MOST_SALES_NAMED = 3_000

/**
 * How the paid things a period lists were paid, keyed every way a Money Event
 * names its money: by Purchase, by payment, by intent.
 *
 * Asked for by the events' own Purchases and intents, not by date: a Money
 * Event's date and its payments' dates are not the same date (a Part Payment
 * finished a week later).
 */
async function paymentMethods(
  tenantId: string,
  paid: {
    purchaseIds: readonly (string | null)[]
    intents: readonly (string | null)[]
    /** False for a payment given back before its sale settled, which was no part of the sale. */
    countsToTheSale: (payment: { status: string; intent: string }) => boolean
  },
) {
  const known = (ids: readonly (string | null)[]) => [...new Set(ids.filter(id => id != null))]
  const purchaseIds = known(paid.purchaseIds)
  const intents = known(paid.intents)
  // A year or more names most of the studio's sales, and then reading them all
  // costs less than naming them.
  const few = purchaseIds.length + intents.length <= MOST_SALES_NAMED
  const paymentReads = db
    .select({
      id: stripePayments.id,
      purchaseId: stripePayments.purchaseId,
      intent: stripePayments.paymentIntentId,
      method: stripePayments.method,
      cardBrand: stripePayments.cardBrand,
      cardLast4: stripePayments.cardLast4,
      wallet: stripePayments.wallet,
      provider: stripePayments.provider,
      status: stripePayments.status,
      amountSgd: stripePayments.amountSgd,
      feeSgd: stripePayments.feeSgd,
    })
    .from(stripePayments)
    .where(
      and(
        eq(stripePayments.tenantId, tenantId),
        // Money that was taken; a refunded payment was taken first.
        inArray(stripePayments.status, ['succeeded', 'refunded']),
        few ? or(anyOf(stripePayments.purchaseId, purchaseIds), anyOf(stripePayments.paymentIntentId, intents)) : undefined,
      ),
    )
    // Oldest first, so a Part Payment lists its methods in the order they were paid.
    .orderBy(asc(stripePayments.createdAt))

  const offlineReads = db
    .select({ id: purchases.id, method: purchases.offlineMethod, label: purchases.offlineMethodLabel })
    .from(purchases)
    .where(
      and(
        eq(purchases.tenantId, tenantId),
        isNotNull(purchases.offlineMethod),
        few ? anyOf(purchases.id, purchaseIds) : undefined,
      ),
    )
  const [payments, offline] = await Promise.all([paymentReads, offlineReads])

  const byPurchase = new Map<string, PaymentMethod[]>()
  const byPayment = new Map<string, PaymentMethod>()
  const byIntent = new Map<string, PaymentMethod>()
  type Payment = Tender & { amountSgd: string; feeSgd: string | null }
  const tenders = new Map<string, Payment>()
  const saleTenders = new Map<string, Payment[]>()
  for (const p of payments) {
    const m = providerMethod(p)
    // Who took it, never what the method is called: Stripe takes PayNow too.
    const payment: Payment = {
      ...(p.provider === 'stripe'
        ? { through: 'stripe', method: p.method === 'card' ? 'card' : (m?.category ?? null), in_app: true }
        : // PayNow staff confirmed was paid in the app; what they typed in was not.
          { through: 'not_stripe', method: m?.category ?? (p.provider === 'paynow' ? 'paynow' : null), in_app: p.provider === 'paynow' }),
      amountSgd: p.amountSgd,
      feeSgd: p.feeSgd,
    }
    tenders.set(p.id, payment)
    if (paid.countsToTheSale(p)) {
      saleTenders.set(p.purchaseId, [...(saleTenders.get(p.purchaseId) ?? []), payment])
    }
    // A method never read is not one to show.
    if (!m) continue
    byPurchase.set(p.purchaseId, [...(byPurchase.get(p.purchaseId) ?? []), m])
    byPayment.set(p.id, m)
    byIntent.set(p.intent, m)
  }
  const offlineByPurchase = new Map<string, PaymentMethod>()
  for (const o of offline) {
    const m = offlineMethod(o.method, o.label)
    if (m) offlineByPurchase.set(o.id, m)
  }

  const one = (m: PaymentMethod | undefined) => (m ? [m] : [])
  /** A Purchase's payments' methods, or — for a sale no provider took — its offline method. */
  const forPurchase = (purchaseId: string | null): PaymentMethod[] =>
    purchaseId == null ? [] : (byPurchase.get(purchaseId) ?? one(offlineByPurchase.get(purchaseId)))

  const offlineTenderOf = (purchaseId: string | null): Tender => {
    const m = purchaseId == null ? undefined : offlineByPurchase.get(purchaseId)
    return m ? { through: 'not_stripe', method: m.category, in_app: false } : NOT_RECORDED
  }
  /** One sale's rows, each with its shares of what paid for it and of what Stripe kept. */
  const shareOf = (purchaseId: string | null, amounts: readonly string[]): Paid[] =>
    shareOut(amounts, (purchaseId == null ? undefined : saleTenders.get(purchaseId)) ?? [{ ...offlineTenderOf(purchaseId), amountSgd: '0.00' }])

  return {
    forPurchase,
    shareOf,
    offlineTenderOf,
    tenderOf: (paymentId: string): Tender => {
      const p = tenders.get(paymentId)
      return p ? { through: p.through, method: p.method, in_app: p.in_app } : NOT_RECORDED
    },
    feeOfPayment: (paymentId: string): StripeFee => {
      const p = tenders.get(paymentId)
      return p ? feeOf(p) : NO_FEE
    },
    forPayment: (id: string) => one(byPayment.get(id)),
    forIntent: (intent: string | null) => (intent == null ? [] : one(byIntent.get(intent))),
  }
}

/**
 * The one Finance read. Admin passes whatever the screen has set.
 *
 * ponytail: the Location filter is applied in memory, after the union, rather
 * than as a WHERE on each of the ten queries — one predicate instead of ten,
 * for a studio with two Locations and a few thousand rows a month. If a period
 * ever returns enough rows to feel it, push it into each query's conditions.
 */
export const getFinance = (tenantId: string, filter: FinanceFilter): Promise<FinanceSummary> => readFinance(tenantId, filter, true)

/**
 * The same read, rows and arithmetic for a caller that only adds them up, over a
 * period and an Entity. What no sum needs is not read, and is not in the type:
 * a row here cannot be listed.
 */
export const getFinanceFigures = (
  tenantId: string,
  { from, to, entity }: Pick<FinanceFilter, 'from' | 'to' | 'entity'>,
): Promise<Omit<FinanceSummary, 'rows'> & { rows: FigureLine[] }> => readFinance(tenantId, { from, to, entity }, false)

async function readFinance(tenantId: string, filter: FinanceFilter, detail: boolean): Promise<FinanceSummary> {
  const [payrollRows, moneyIn, nameOfEntity] = await Promise.all([
    listPayroll(tenantId, {
      instructorId: filter.instructorId,
      classTypeId: filter.classTypeId,
      from: filter.from,
      to: filter.to,
    }),
    listMoneyIn(tenantId, filter, detail),
    detail ? entityNames(tenantId) : new Map<string, string>(),
  ])

  let events = [...payrollRows.map(payrollToEvent), ...moneyIn]
  for (const e of events) if (e.entityId != null) e.entityName = nameOfEntity.get(e.entityId) ?? null

  if (filter.location) {
    events =
      filter.location === UNATTRIBUTED
        ? events.filter(e => e.locationId == null)
        : events.filter(e => e.locationId === filter.location)
  }

  // An Entity id from another studio matches nothing: every row above is
  // already this Tenant's, and none of them is filed under a foreign id.
  if (filter.entity) {
    events =
      filter.entity === NO_ENTITY
        ? events.filter(e => e.entityId == null)
        : events.filter(e => e.entityId === filter.entity)
  }

  if (filter.types?.length) {
    const wanted = new Set<string>(filter.types)
    events = events.filter(e => wanted.has(e.type))
  }

  // One search box over both sides of the ledger: a member on a purchase, an
  // instructor on a pay row. Which of the two a name is doesn't have to be known
  // before typing it, which is the point of not having an Instructor picker.
  if (filter.q?.trim()) {
    const needle = filter.q.trim().toLowerCase()
    events = events.filter(e =>
      `${e.party ?? ''} ${e.instructorName ?? ''}`.toLowerCase().includes(needle),
    )
  }

  if (filter.methods?.length) {
    const wanted = new Set<string>(filter.methods)
    events = events.filter(e => (e.methods ?? []).some(m => wanted.has(m.category)))
  }

  if (filter.processedBy) {
    events = events.filter(({ processedBy: p, instructorId }) => (p ? (p.by === 'staff' ? p.staff_id : p.by) : instructorId) === filter.processedBy)
  }

  // "Needs pay" is the backlog of sessions priced before pay was required.
  // A Manual Entry is never unpriced — it IS its amount — so it never appears.
  if (filter.needsPayOnly) {
    events = events.filter(e => e.kind === 'instructor_pay' && e.paySgd == null)
  }

  return summarizeFinance(events)
}
