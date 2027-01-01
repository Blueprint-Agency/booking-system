import { and, asc, count, eq, gt, lte, type SQL } from 'drizzle-orm'
import { db } from '../../db'
import { classTypes } from '../../db/schema/catalog'
import { classes, ptRequests, ptSessions } from '../../db/schema/schedule'
import { classRoster as classRosterOf, ptRoster as ptRosterOf, type RosterCheckIns } from '../bookings/check-in-nag'
import { classHasUndecidedRow, ptSessionHasUndecidedSeat } from '../bookings/session-check-in'
import { localDate } from '../tenants/term-dates'
import { formatDay, formatWhen, joinParts, withLocation } from './format'
import { oneLine } from './one-line'
import type { AttentionContext, AttentionProvider, CountScope, ProviderItem } from './types'

/**
 * Sessions that ended with people still not marked, as one row. The rule is the
 * check-in desk's own (`classHasUndecidedRow` / `ptSessionHasUndecidedSeat`), so
 * a session leaves it exactly when the desk's session turns `completed`:
 *
 *   - Admins: every such session in the studio.
 *   - Instructors: the classes they are main instructor of and the private
 *     sessions they teach, never a colleague's.
 *
 * A session counts from an hour after it ends, to give the room time to tick
 * people in, and drops off thirty days after: older than that is history, not
 * something to chase. The desk shows one day at a time, so the row for several
 * sessions opens a list of them, each linking to the desk on its day.
 */
const SHOW_AFTER_MS = 60 * 60 * 1000
const SHOW_FOR_MS = 30 * 24 * 60 * 60 * 1000

const desk = (ctx: AttentionContext) => `/${ctx.role}/check-in`

/** The `ends_at` window: ended at least an hour ago, and less than thirty days ago. */
function window(ctx: AttentionContext) {
  return {
    endedBy: new Date(ctx.now.getTime() - SHOW_AFTER_MS),
    endedAfter: new Date(ctx.now.getTime() - SHOW_FOR_MS),
  }
}

function classFilter(ctx: AttentionContext, scope: CountScope): SQL | undefined {
  const { endedBy, endedAfter } = window(ctx)
  return and(
    eq(classes.tenantId, ctx.tenantId),
    eq(classes.lifecycle, 'active'),
    lte(classes.endsAt, endedBy),
    gt(classes.endsAt, endedAfter),
    classHasUndecidedRow,
    ctx.role === 'admin' ? undefined : eq(classes.mainInstructorId, ctx.staffId),
    scope.locationId ? eq(classes.locationId, scope.locationId) : undefined,
  )
}

function ptFilter(ctx: AttentionContext, scope: CountScope): SQL | undefined {
  const { endedBy, endedAfter } = window(ctx)
  return and(
    eq(ptSessions.tenantId, ctx.tenantId),
    eq(ptSessions.lifecycle, 'active'),
    lte(ptSessions.endsAt, endedBy),
    gt(ptSessions.endsAt, endedAfter),
    ptSessionHasUndecidedSeat,
    ctx.role === 'admin' ? undefined : eq(ptSessions.instructorId, ctx.staffId),
    scope.locationId ? eq(ptSessions.locationId, scope.locationId) : undefined,
  )
}

async function unfinishedCount(ctx: AttentionContext, scope: CountScope): Promise<number> {
  const [[c], [p]] = await Promise.all([
    db.select({ n: count() }).from(classes).where(classFilter(ctx, scope)),
    db.select({ n: count() }).from(ptSessions).where(ptFilter(ctx, scope)),
  ])
  return (c?.n ?? 0) + (p?.n ?? 0)
}

/** The oldest `limit` unfinished sessions, one row each. */
async function unfinishedSessions(ctx: AttentionContext, limit: number): Promise<ProviderItem[]> {
  const [classRows, ptRows] = await Promise.all([
    db
      .select({
        id: classes.id,
        locationId: classes.locationId,
        startsAt: classes.startsAt,
        endsAt: classes.endsAt,
        label: classTypes.name,
      })
      .from(classes)
      .innerJoin(classTypes, eq(classTypes.id, classes.classTypeId))
      .where(classFilter(ctx, {}))
      .orderBy(asc(classes.endsAt))
      .limit(limit),
    db
      .select({
        id: ptSessions.id,
        locationId: ptSessions.locationId,
        startsAt: ptSessions.startsAt,
        endsAt: ptSessions.endsAt,
        // Named by its request's class type, as the PT request item names it; a request need not have one.
        label: classTypes.name,
      })
      .from(ptSessions)
      .leftJoin(ptRequests, and(eq(ptRequests.tenantId, ptSessions.tenantId), eq(ptRequests.id, ptSessions.ptRequestId)))
      .leftJoin(classTypes, eq(classTypes.id, ptRequests.classTypeId))
      .where(ptFilter(ctx, {}))
      .orderBy(asc(ptSessions.endsAt))
      .limit(limit),
  ])
  const [classRoster, ptRoster] = await Promise.all([
    classRosterOf(classRows.map(r => r.id)),
    ptRosterOf(ptRows.map(r => r.id)),
  ])

  const toItem = (
    key: string,
    r: { id: string; locationId: string; startsAt: Date; endsAt: Date },
    label: string,
    roster: RosterCheckIns | undefined,
  ): ProviderItem => ({
    subjectId: key,
    location: ctx.locations.find(l => l.id === r.locationId) ?? null,
    occurredAt: r.endsAt,
    title: `Attendance open: ${label}`,
    lineTitle: label,
    detail: joinParts(
      formatWhen(r.startsAt, ctx.timezone),
      `${roster?.pending ?? 0} of ${roster?.total ?? 0} not marked`,
    ),
    href: withLocation(`${desk(ctx)}?date=${localDate(ctx.timezone, r.startsAt)}&session=${key}`, r.locationId),
  })

  return [
    ...classRows.map(r => toItem(`class:${r.id}`, r, r.label, classRoster.get(r.id))),
    ...ptRows.map(r => toItem(`pt:${r.id}`, r, r.label ?? 'Private session', ptRoster.get(r.id))),
  ]
    .sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime())
    .slice(0, limit)
}

export const checkInUnfinished: AttentionProvider = {
  kind: 'check_in_unfinished',
  group: 'classes_sessions',
  badge: 'check_in',
  appliesTo: ctx => ctx.role === 'admin' || ctx.role === 'instructor',
  ...oneLine({
    total: unfinishedCount,
    each: unfinishedSessions,
    summary: (n, oldest, ctx) => ({
      title: `${n} sessions need attendance marked`,
      detail: `Oldest ${formatDay(oldest.occurredAt, ctx.timezone)}`,
    }),
  }),
  seeAllHref: desk,
  seeAllLabel: 'Attendance',
}
