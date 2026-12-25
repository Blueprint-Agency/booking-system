import { and, asc, count, eq, isNull, ne, or, sql } from 'drizzle-orm'
import { db } from '../../db'
import { classpassInboundEmails } from '../../db/schema'
import { normaliseClassPassLocation } from '../classpass/location-name'
import { reviewLocations } from '../classpass/location-scope'
import { countOpenReview, isOpen } from '../classpass/review-items'
import { formatDay, formatStart, joinParts, withLocation } from './format'
import type { AttentionContext, AttentionProvider, ProviderItem } from './types'

/**
 * A ClassPass email the import could not place. It is exactly the ClassPass
 * page's open review list (`isOpen`: outcome `review` or `unparsed`, no
 * `resolved_at`), so it goes when an Admin books it, dismisses it or maps its
 * location (which closes it, or changes its reason, when the import re-runs).
 * Admins only. An item is at the location its ClassPass location is mapped to,
 * and its link opens the page there; one with no such location is at them all
 * (`location-scope.ts`).
 *
 * Emails waiting on one ClassPass location to be linked are one row: linking it
 * settles them all. The badge still counts each, as the page lists them.
 */
type Row = typeof classpassInboundEmails.$inferSelect

const REVIEW_PAGE = '/admin/classpass'

/** What went wrong, one phrase per reason. */
function titleFor(r: Row): string {
  switch (r.reviewReason) {
    case 'unmapped_location':
      return 'ClassPass: location not linked'
    case 'no_class':
      return 'ClassPass: no matching class'
    case 'ambiguous_class':
      return 'ClassPass: several classes match'
    case 'class_cancelled':
      return 'ClassPass: booked a cancelled class'
    case 'client_deleted':
      return 'ClassPass: booked by a deleted member'
    case 'already_booked':
      return 'ClassPass: member already booked'
    case 'import_off':
      return `ClassPass: ${r.kind === 'cancellation' ? 'cancellation' : 'booking'} while import was off`
    case 'import_error':
      return 'ClassPass: booking not imported'
    case 'unparsed':
    default:
      return 'ClassPass: email unreadable'
  }
}

/** Who booked which time; for an email that names neither, when it came. */
const detailFor = (ctx: AttentionContext, r: Row) =>
  joinParts(r.memberName, r.startsAt && formatStart(r.startsAt, ctx.timezone, ctx.now)) ||
  `Received ${formatDay(r.receivedAt, ctx.timezone)}`

const open = (ctx: AttentionContext) => and(eq(classpassInboundEmails.tenantId, ctx.tenantId), isOpen)
const unlinked = eq(classpassInboundEmails.reviewReason, 'unmapped_location')
const notUnlinked = or(isNull(classpassInboundEmails.reviewReason), ne(classpassInboundEmails.reviewReason, 'unmapped_location'))

const plural = (n: number) => `${n} ${n === 1 ? 'booking' : 'bookings'}`

/** The open emails per ClassPass location that isn't linked, oldest email first in each. */
async function unlinkedLocations(ctx: AttentionContext): Promise<Row[][]> {
  const rows = await db
    .select()
    .from(classpassInboundEmails)
    .where(and(open(ctx), unlinked))
    .orderBy(asc(classpassInboundEmails.receivedAt), asc(classpassInboundEmails.id))
  const byName = new Map<string, Row[]>()
  for (const r of rows) {
    const name = normaliseClassPassLocation(r.locationName ?? '')
    byName.set(name, [...(byName.get(name) ?? []), r])
  }
  return [...byName.values()]
}

/** The class still to come is the deadline: after it there is nothing left to get right in time. */
const deadlineOf = (ctx: AttentionContext, rows: Row[]) =>
  rows.flatMap(r => (r.startsAt && r.startsAt > ctx.now ? [r.startsAt] : [])).sort((a, b) => a.getTime() - b.getTime())[0] ?? null

export const classpassReview: AttentionProvider = {
  kind: 'classpass_review',
  group: 'classpass',
  badge: 'classpass',
  appliesTo: ctx => ctx.role === 'admin',
  count: async ctx => {
    const [[single], names] = await Promise.all([
      db.select({ n: count() }).from(classpassInboundEmails).where(and(open(ctx), notUnlinked)),
      db
        .selectDistinct({ name: classpassInboundEmails.locationName })
        .from(classpassInboundEmails)
        .where(and(open(ctx), unlinked)),
    ])
    return Number(single?.n ?? 0) + new Set(names.map(r => normaliseClassPassLocation(r.name ?? ''))).size
  },
  badgeCount: (ctx, scope) => countOpenReview(ctx.tenantId, scope.locationId),
  list: async (ctx, limit) => {
    const [rows, locationless, locationOf] = await Promise.all([
      db
        .select()
        .from(classpassInboundEmails)
        .where(and(open(ctx), notUnlinked))
        // Soonest class still to come first, so a booking for today is never cut off by older ones.
        .orderBy(
          sql`case when ${classpassInboundEmails.startsAt} > ${ctx.now.toISOString()}::timestamptz then ${classpassInboundEmails.startsAt} end`,
          asc(classpassInboundEmails.receivedAt),
          asc(classpassInboundEmails.id),
        )
        .limit(limit),
      unlinkedLocations(ctx),
      reviewLocations(ctx.tenantId),
    ])
    const single = rows.map((r): ProviderItem => {
      const at = locationOf(r.locationName)
      const href = `${REVIEW_PAGE}?review=${r.id}`
      return {
        subjectId: r.id,
        location: at,
        occurredAt: r.receivedAt,
        deadlineAt: deadlineOf(ctx, [r]),
        title: titleFor(r),
        detail: detailFor(ctx, r),
        href: at ? withLocation(href, at.id) : href,
      }
    })
    const merged = locationless.map((waiting): ProviderItem => {
      const first = waiting[0]!
      return {
        subjectId: first.id,
        location: null,
        occurredAt: first.receivedAt,
        deadlineAt: deadlineOf(ctx, waiting),
        title: titleFor(first),
        detail: joinParts(first.locationName && `“${first.locationName}”`, plural(waiting.length)),
        // Linking the location of any one of them settles the rest.
        href: `${REVIEW_PAGE}?review=${first.id}`,
      }
    })
    return [...merged, ...single]
  },
  seeAllHref: () => REVIEW_PAGE,
  seeAllLabel: 'ClassPass',
}
