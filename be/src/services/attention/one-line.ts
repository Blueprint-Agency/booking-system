import type { AttentionContext, AttentionProvider, CountScope, ProviderItem } from './types'

/**
 * A kind that is one row however many situations are open: a backlog worked
 * through in one sitting (check-in, series running out) is one thing to do, not
 * one per session. A single situation is its own row, linking straight to it;
 * several are one row the panel opens into a list of them.
 */
export function oneLine(kind: {
  /** How many situations are open. */
  total(ctx: AttentionContext, scope: CountScope): Promise<number>
  /** The `limit` most pressing of them, each as its own row. */
  each(ctx: AttentionContext, limit: number): Promise<ProviderItem[]>
  /** The row that stands for `n` of them; `first` is the most pressing. */
  summary(n: number, first: ProviderItem, ctx: AttentionContext): { title: string; detail: string }
}): Pick<AttentionProvider, 'count' | 'badgeCount' | 'list' | 'lines'> {
  // One read of the bell asks for the same total twice: once for the row, once
  // for the badge or the row's own words. A context lives for that one read.
  const totals = new WeakMap<AttentionContext, Map<string | undefined, Promise<number>>>()
  const total = (ctx: AttentionContext, scope: CountScope): Promise<number> => {
    const known = totals.get(ctx) ?? new Map<string | undefined, Promise<number>>()
    totals.set(ctx, known)
    const n = known.get(scope.locationId) ?? kind.total(ctx, scope)
    known.set(scope.locationId, n)
    return n
  }
  return {
    count: async (ctx, scope) => Math.min(1, await total(ctx, scope)),
    badgeCount: total,
    list: async ctx => {
      const [n, [first]] = await Promise.all([total(ctx, {}), kind.each(ctx, 1)])
      if (!first) return []
      if (n <= 1) return [first]
      return [
        {
          subjectId: 'all',
          // They can be at several locations; each row in the list names its own.
          location: null,
          occurredAt: first.occurredAt,
          deadlineAt: first.deadlineAt ?? null,
          ...kind.summary(n, first, ctx),
          href: null,
          lines: n,
        },
      ]
    },
    lines: async (ctx, _subjectId, limit) => {
      const [count, items] = await Promise.all([kind.total(ctx, {}), kind.each(ctx, limit)])
      return { count, items }
    },
  }
}
