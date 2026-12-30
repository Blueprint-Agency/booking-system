import type { InstructorPermission, StaffRole } from '../../db/enums'

/**
 * The panel's groups, in the order they are shown: most time-sensitive first.
 * A group is fixed here; a kind picks which one it files under. Above them all
 * the service puts Today (`index.ts`), which no kind picks: a row is there
 * because its deadline is close.
 */
export const ATTENTION_GROUPS = [
  // First when present: only ReserveToday can act on it.
  { key: 'studio_account', label: 'Studio account' },
  { key: 'classes_sessions', label: 'Classes & sessions' },
  { key: 'requests', label: 'Requests' },
  { key: 'classpass', label: 'ClassPass' },
  { key: 'payments_refunds', label: 'Payments & refunds' },
  { key: 'people_email', label: 'People & email' },
] as const

export type AttentionGroupKey = (typeof ATTENTION_GROUPS)[number]['key']

/**
 * The keys of `/summary`'s `by_group`: what the sidebar badges read, one per
 * page a badge points at. Finer than the panel's groups, because one group
 * (Requests) is several pages.
 */
export type AttentionBadgeKey =
  | 'pt_requests'
  | 'corporate_requests'
  | 'leave'
  | 'check_in'
  | 'classpass'
  | 'paynow'
  | 'part_payments'

/** The Attention item kinds, each the `kind` of one provider. */
export type AttentionKind =
  | 'pt_request_pending'
  | 'corporate_request_pending'
  | 'corporate_session_unmarked'
  | 'corporate_refunded_still_scheduled'
  | 'leave_request_pending'
  | 'session_needs_substitute'
  | 'check_in_unfinished'
  | 'waitlist_seat_free'
  | 'series_ending'
  | 'series_ended_class_kept'
  | 'classpass_review'
  | 'classpass_overbooked'
  | 'paynow_pending'
  | 'part_payment_silent'
  | 'payment_disputed'
  | 'refund_incomplete'
  | 'refund_unconfirmed'
  | 'refund_returned_to_studio'
  | 'workshop_cancelled_unrefunded'
  | 'staff_invitation_expired'
  | 'email_bouncing'
  | 'studio_term_ending'

/** Who is asking, and everything a provider needs to decide what they are owed. */
export interface AttentionContext {
  tenantId: string
  staffId: string
  role: StaffRole
  /** Resolved on this request (ADR 0012): a switch an Admin turned off is already off. */
  permissions: ReadonlySet<InstructorPermission>
  /** Every active location of the studio: all staff work across all of them. */
  locations: ReadonlyArray<{ id: string; name: string }>
  /** The studio's IANA zone: every date in the copy is written in it. */
  timezone: string
  now: Date
}

export interface CountScope {
  /** Narrow a location-bound kind to one location. Studio-wide kinds ignore it. */
  locationId?: string | undefined
}

/** One row a provider lists, before the service gives it its id and its group. */
export interface ProviderItem {
  /** What the item is about: its identity is `kind` + `subjectId`. */
  subjectId: string
  location: { id: string; name: string } | null
  /** When the situation arose: rows with no deadline are worked oldest first. */
  occurredAt: Date
  /**
   * When it is too late (a request's expiry, a class's start). Rows with one
   * come first, soonest first, and one inside the next 24 hours goes under Today.
   */
  deadlineAt?: Date | null
  /** The object and what happened to it, in about six words and a name. No instruction: the link is the action. */
  title: string
  /** The one fact needed to decide (who, how much, when), on one line. */
  detail: string
  /** A portal path for the caller's role, or null where no page can act. */
  href: string | null
  /**
   * How many situations this one row stands for, when more than one and no
   * page lists them: opening the row lists them in the panel (`lines`).
   */
  lines?: number
  /** On a dismissable kind, a row that is not itself dismissable: `isOpen` refuses it too. */
  notDismissable?: boolean
  /** What to call the row inside that list, where the heading already says the situation: "Vinyasa". */
  lineTitle?: string
}

/** The situations behind one row, for the panel to list. */
export interface ProviderLines {
  count: number
  items: ProviderItem[]
}

/**
 * One kind of Attention item. Adding a kind is adding one of these to
 * `registry.ts`: the service, the endpoints, the groups and the badge keys all
 * read the registry, so nothing else changes.
 */
export interface AttentionProvider {
  kind: AttentionKind
  group: AttentionGroupKey
  /** The `by_group` key this kind counts toward, if a sidebar badge shows it. */
  badge?: AttentionBadgeKey
  /**
   * Set on a kind where doing nothing is a legitimate answer: an admin may
   * dismiss an item of it for the whole studio, and this is what the button
   * says ("Keep class").
   */
  dismissLabel?: string
  /**
   * Dismissable kinds only: whether the item for `subjectId` is open right now
   * (its predicate holds and it is not dismissed). A dismissal of one that is
   * not is a 404.
   */
  isOpen?(ctx: AttentionContext, subjectId: string): Promise<boolean>
  /**
   * Whether the panel prints how old a row is. Per kind, so every row of a kind
   * looks alike, and only where the detail carries no date: a row says one time.
   */
  showsAge?: boolean
  /** Whether this caller is owed this kind at all (their role, their permissions). */
  appliesTo(ctx: AttentionContext): boolean
  /** A cheap SQL count of the rows this caller is owed: a row that stands for several counts once. */
  count(ctx: AttentionContext, scope: CountScope): Promise<number>
  /** What the sidebar badge counts, where that is not the number of rows: every situation behind them. */
  badgeCount?(ctx: AttentionContext, scope: CountScope): Promise<number>
  /** The `limit` most pressing rows (soonest deadline, then oldest), with the copy already written. */
  list(ctx: AttentionContext, limit: number): Promise<ProviderItem[]>
  /** The situations behind the row for `subjectId`, for a kind whose rows can stand for several. */
  lines?(ctx: AttentionContext, subjectId: string, limit: number): Promise<ProviderLines>
  /** The page that lists every item of this kind, for the group's "See all". */
  seeAllHref(ctx: AttentionContext): string | null
  /** What that page is called ("Leave"), to tell two "See all" links in one group apart. */
  seeAllLabel?: string
}

/**
 * Work a sidebar badge counts that is too routine for the bell: it adds to
 * `by_group` only, never to `needs_action`, and the panel never lists it.
 * New ClassPass bookings are one: there can be many a day, and each is
 * already on its roster.
 */
export interface BadgeOnlyCounter {
  badge: AttentionBadgeKey
  appliesTo(ctx: AttentionContext): boolean
  count(ctx: AttentionContext, scope: CountScope): Promise<number>
}
