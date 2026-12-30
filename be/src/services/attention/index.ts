import { and, asc, eq, isNull } from 'drizzle-orm'
import { db } from '../../db'
import type { InstructorPermission, StaffRole } from '../../db/enums'
import { locations } from '../../db/schema/catalog'
import { now as clockNow } from '../../lib/clock'
import { NotFoundError } from '../../shared/errors'
import { tenantTimezone } from '../tenants/tenants'
import { byUrgency, fairShare, isDueToday } from './arrange'
import { badgeOnlyCounters, providers } from './registry'
import { listUpdates, unreadUpdateCount, type UpdateView } from './updates'
import {
  ATTENTION_GROUPS,
  type AttentionBadgeKey,
  type AttentionContext,
  type AttentionGroupKey,
  type AttentionProvider,
  type ProviderItem,
} from './types'

/** The signed-in staff member, as the route hands them over. */
export interface AttentionCaller {
  tenantId: string
  staffId: string
  role: StaffRole
  permissions: ReadonlySet<InstructorPermission>
}

const DEFAULT_LIMIT_PER_GROUP = 5

/**
 * How many rows each kind is asked for: enough that everything due today is
 * among them, whatever a group goes on to show. Also the longest list a row
 * opens into.
 */
const READ_PER_KIND = 50

export async function contextFor(caller: AttentionCaller): Promise<AttentionContext> {
  const [timezone, active] = await Promise.all([
    tenantTimezone(caller.tenantId),
    db
      .select({ id: locations.id, name: locations.name })
      .from(locations)
      .where(
        and(eq(locations.tenantId, caller.tenantId), isNull(locations.deletedAt), isNull(locations.archivedAt)),
      )
      .orderBy(asc(locations.name)),
  ])
  return { ...caller, locations: active, timezone, now: clockNow() }
}

export interface AttentionSummary {
  /** The rows of the To do tab. */
  needs_action: number
  /** The unread rows of the Updates tab: a dot on the bell, never part of its number. */
  unread_updates: number
  /** The bell's red number: work only, so `needs_action`. */
  total: number
  by_group: Partial<Record<AttentionBadgeKey, number>>
}

/**
 * The bubble and the sidebar badges: a handful of indexed counts.
 *
 * `needs_action` and `total` cover every location the caller can reach, so the
 * bubble does not change when they switch workspace. `by_group` is narrowed to
 * `locationId` for location-bound kinds, so a badge matches the page it points
 * at, which shows one workspace; and it counts every situation on that page,
 * where the bell counts a row that stands for several once.
 */
export async function attentionSummary(caller: AttentionCaller, locationId?: string): Promise<AttentionSummary> {
  const ctx = await contextFor(caller)
  const mine = providers.filter(p => p.appliesTo(ctx))
  const byGroup: Partial<Record<AttentionBadgeKey, number>> = {}
  let needsAction = 0
  await Promise.all(
    mine.map(async p => {
      const rows = await p.count(ctx, {})
      needsAction += rows
      if (!p.badge) return
      const onBadge = p.badgeCount
        ? await p.badgeCount(ctx, { locationId })
        : locationId
          ? await p.count(ctx, { locationId })
          : rows
      byGroup[p.badge] = (byGroup[p.badge] ?? 0) + onBadge
    }),
  )
  // Badge-only work: on its sidebar badge, never in the bubble.
  await Promise.all(
    badgeOnlyCounters
      .filter(c => c.appliesTo(ctx))
      .map(async c => {
        const n = await c.count(ctx, { locationId })
        byGroup[c.badge] = (byGroup[c.badge] ?? 0) + n
      }),
  )
  return {
    needs_action: needsAction,
    unread_updates: await unreadUpdateCount(caller),
    total: needsAction,
    by_group: byGroup,
  }
}

export interface AttentionItemView {
  id: string
  kind: string
  title: string
  detail: string
  /** Null on a row that opens a list in the panel (`lines`), and where no page can act. */
  href: string | null
  location: { id: string; name: string } | null
  occurred_at: string
  /** Whether the row says how long ago `occurred_at` was; if not, its detail carries the date that matters. */
  shows_age: boolean
  /** How many situations the row stands for, when it opens a list of them (`GET /attention/lines`). */
  lines: number | null
  dismissable: boolean
  /** What dismissing it means ("Keep class"): the button's words. */
  dismiss_label: string | null
}

/** A "See all {count}" link to one page that lists items the panel cut short. */
export interface SeeAllView {
  href: string
  label: string
  count: number
}

export interface AttentionGroupView {
  key: 'today' | AttentionGroupKey
  label: string
  count: number
  /** The one page that lists the group, when one kind makes it up; null when several do. */
  see_all_href: string | null
  /** Per page: the kinds whose items the panel cut short, summed by the page they link to. */
  see_all: SeeAllView[]
  items: AttentionItemView[]
}

/**
 * For each page the group's kinds link to, how many items are open there, when
 * the panel shows fewer of them than that. Kinds that share a page (the three
 * corporate ones) are one link.
 */
function seeAllLinks(
  ctx: AttentionContext,
  inGroup: ReadonlyArray<{ provider: AttentionProvider; count: number }>,
  shown: ReadonlyMap<string, number>,
): SeeAllView[] {
  const pages = new Map<string, SeeAllView & { shown: number }>()
  for (const { provider, count } of inGroup) {
    const href = provider.seeAllHref(ctx)
    if (!href) continue
    const page = pages.get(href) ?? { href, label: provider.seeAllLabel ?? '', count: 0, shown: 0 }
    page.count += count
    page.shown += shown.get(provider.kind) ?? 0
    pages.set(href, page)
  }
  return [...pages.values()]
    .filter(p => p.count > p.shown)
    .map(({ href, label, count }) => ({ href, label, count }))
}

type Row = { provider: AttentionProvider; kind: string; item: ProviderItem }

/**
 * The To do tab's groups. Today first: every row whose deadline is inside the
 * next 24 hours, whatever kind it is, none of them cut. Then each group without
 * those rows, at most `limit` of them, shared out between its kinds.
 */
async function toDoGroups(ctx: AttentionContext, limit: number): Promise<AttentionGroupView[]> {
  const mine = providers.filter(p => p.appliesTo(ctx))
  const open = (
    await Promise.all(
      mine.map(async provider => {
        const count = await provider.count(ctx, {})
        if (count === 0) return null
        const items = await provider.list(ctx, READ_PER_KIND)
        const rows = items.map((item): Row => ({ provider, kind: provider.kind, item }))
        const due = rows.filter(r => isDueToday(r.item, ctx.now))
        return { provider, due, rest: rows.filter(r => !due.includes(r)), count: count - due.length }
      }),
    )
  ).filter(o => o !== null)

  const groups: AttentionGroupView[] = []
  const today = open.flatMap(o => o.due).sort(byUrgency(ctx.now))
  if (today.length > 0) {
    groups.push({
      key: 'today',
      label: 'Today',
      count: today.length,
      see_all_href: null,
      see_all: [],
      items: today.map(r => view(r.provider, r.item)),
    })
  }

  for (const group of ATTENTION_GROUPS) {
    const inGroup = open.filter(o => o.provider.group === group.key && o.count > 0)
    if (inGroup.length === 0) continue
    const shown = fairShare(
      inGroup.flatMap(o => o.rest),
      limit,
      ctx.now,
    )
    groups.push({
      key: group.key,
      label: group.label,
      count: inGroup.reduce((n, o) => n + o.count, 0),
      // One page lists a group's items only when one kind makes up the group.
      see_all_href: inGroup.length === 1 ? inGroup[0]!.provider.seeAllHref(ctx) : null,
      see_all: seeAllLinks(
        ctx,
        inGroup,
        new Map(inGroup.map(({ provider }) => [provider.kind, shown.filter(r => r.kind === provider.kind).length])),
      ),
      items: shown.map(r => view(r.provider, r.item)),
    })
  }
  return groups
}

/** What the bell opens: the To do tab's groups, most urgent first, and a page of Updates. */
export async function attentionPanel(
  caller: AttentionCaller,
  opts: { limitPerGroup?: number; updatesBefore?: string } = {},
): Promise<{
  needs_action: { groups: AttentionGroupView[] }
  updates: { items: UpdateView[]; next_cursor: string | null }
}> {
  const ctx = await contextFor(caller)
  return {
    needs_action: { groups: await toDoGroups(ctx, opts.limitPerGroup ?? DEFAULT_LIMIT_PER_GROUP) },
    updates: await listUpdates(caller, { before: opts.updatesBefore }),
  }
}

/**
 * The situations behind one row that stands for several, for the panel to list
 * in its place: the oldest or soonest first, `READ_PER_KIND` at most. `404`
 * when nothing is behind it for this caller: a kind they are not owed, a kind
 * whose rows each stand for one thing, or one already dealt with.
 */
export async function attentionLines(
  caller: AttentionCaller,
  input: { kind: string; subject: string },
): Promise<{ count: number; items: AttentionItemView[] }> {
  const ctx = await contextFor(caller)
  const provider = providers.find(p => p.kind === input.kind)
  if (!provider?.lines || !provider.appliesTo(ctx)) throw new NotFoundError('not_found')
  const { count, items } = await provider.lines(ctx, input.subject, READ_PER_KIND)
  if (items.length === 0) throw new NotFoundError('not_found')
  return { count, items: items.map(item => view(provider, { ...item, title: item.lineTitle ?? item.title })) }
}

function view(provider: AttentionProvider, item: ProviderItem): AttentionItemView {
  // A row that stands for several is dealt with one by one, so only what is behind it can be dismissed.
  const dismissLabel = item.lines || item.notDismissable ? null : (provider.dismissLabel ?? null)
  return {
    id: `${provider.kind}:${item.subjectId}`,
    kind: provider.kind,
    title: item.title,
    detail: item.detail,
    href: item.href,
    location: item.location,
    occurred_at: item.occurredAt.toISOString(),
    shows_age: provider.showsAge ?? false,
    lines: item.lines ?? null,
    dismissable: dismissLabel !== null,
    dismiss_label: dismissLabel,
  }
}
