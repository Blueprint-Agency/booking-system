/**
 * Each imported package's **Credit history** (`credit_movements`, be/CONTEXT.md
 * § Credit movement), written from the visits that came across.
 *
 * Mindbody has no such ledger to read. What it has is a balance per package and
 * a visit per credit, so the history is the visits, and only where they account
 * for the balance exactly: the package's size, less one per visit, is what
 * Mindbody says is left. Then every visit is a `booked` movement with what was
 * left after it, and a Late cancel or a No-show adds its forfeit, as the credit
 * ledger (`src/services/packages/ledger.ts`) writes them, and one that ended
 * with something left closes with its `expired` row.
 *
 * Anything short of that (credits Mindbody adjusted by hand, a visit before the
 * history starts, several purchases it combined) and no
 * movement is invented: the package gets one `opening` row with its balance at
 * the download, as migration 0103 gave every package that was here before the
 * ledger, and its history reads "from" that day.
 *
 * An Unlimited Plan has no balance to move, so it has no rows.
 */
import { dayNumber, localDateOf } from './values'

type Row = Record<string, unknown>

export type MappedCreditHistory = { creditMovements: Row[]; notes: string[] }

export function mapCreditHistory(input: {
  /** Every package coming across, with its final balance: live and past. */
  clientPackages: Row[]
  /** The packages sold, which say how many credits or sessions one starts with. */
  classPackages: Row[]
  ptPackages: Row[]
  /** Every class and PT booking coming across, past and to come. */
  bookings: Row[]
  cancellations: Row[]
  tenantId: string
  timezone: string
  asOf: Date
  id: (kind: string, key: string) => string
}): MappedCreditHistory {
  const { tenantId, id } = input
  const sizeOf = new Map<unknown, number>([
    ...input.classPackages.flatMap(p => (p.credits == null ? [] : [[p.id, Number(p.credits)] as const])),
    ...input.ptPackages.map(p => [p.id, Number(p.num_sessions)] as const),
  ])
  const cancelOf = new Map(input.cancellations.map(c => [c.booking_id, c]))
  const paidFor = new Map<unknown, Row[]>()
  for (const b of input.bookings) {
    if (!b.client_package_id || Number(b.credits_or_sessions_used) < 1) continue
    paidFor.set(b.client_package_id, [...(paidFor.get(b.client_package_id) ?? []), b])
  }

  const creditMovements: Row[] = []
  const counts = { told: 0, opening: 0, lapsed: 0 }
  for (const pkg of input.clientPackages) {
    if (pkg.credits_or_sessions_remaining === null) continue
    const left = Number(pkg.credits_or_sessions_remaining)
    const size = sizeOf.get(pkg.source_class_package_id ?? pkg.source_pt_package_id)
    const visits = [...(paidFor.get(pkg.id) ?? [])].sort(
      (a, b) => String(a.booked_at).localeCompare(String(b.booked_at)) || String(a.id).localeCompare(String(b.id)),
    )
    const used = visits.reduce((sum, b) => sum + Number(b.credits_or_sessions_used), 0)

    const base = { tenant_id: tenantId, client_id: pkg.client_id, client_package_id: pkg.id, acted_by_staff_id: null, note: null }
    const day = (at: unknown) => dayNumber(localDateOf(new Date(String(at)), input.timezone))
    // A visit from before the package was sold was paid for by something else.
    const accounted = size !== undefined && size - used === left && (visits.length === 0 || day(visits[0]!.booked_at) >= day(pkg.purchased_at))
    if (!accounted) {
      counts.opening++
      creditMovements.push({
        ...base,
        id: id('credit-movement', `${pkg.id}/opening`),
        booking_id: null,
        cause: 'opening',
        delta: 0,
        balance_after: left,
        actor: 'system',
        created_at: input.asOf.toISOString(),
      })
      continue
    }
    if (visits.length > 0) counts.told++

    // The history reads newest first by time alone, and a booking and its forfeit,
    // or two bookings, can share a moment: each row is dated after the one before it.
    let last = -Infinity
    const at = (moment: unknown) => {
      last = Math.max(new Date(String(moment)).getTime(), last + 1)
      return new Date(last).toISOString()
    }
    type Step = { booking: Row | null; when: string; cause: 'booked' | 'kept' | 'no_show' | 'expired'; delta: number; actor: 'member' | 'staff' | 'system'; staffId: unknown }
    const steps = visits.flatMap((b): Step[] => {
      // Nobody is named for taking the seat.
      const booked: Step = { booking: b, when: String(b.booked_at), cause: 'booked', delta: -Number(b.credits_or_sessions_used), actor: 'system', staffId: null }
      const cancel = cancelOf.get(b.id)
      if (cancel) {
        // A recent late cancel is filed as the studio's to spare the member's cap (`./history.ts`),
        // so only one with a member of staff named was the studio's doing.
        const actor = cancel.cancelled_by_staff_id ? 'staff' : cancel.source === 'client' ? 'member' : 'system'
        return [booked, { booking: b, when: String(cancel.cancelled_at), cause: 'kept', delta: 0, actor, staffId: cancel.cancelled_by_staff_id ?? null }]
      }
      return b.check_in_state === 'no_show'
        ? [booked, { booking: b, when: String(b.booked_at), cause: 'no_show', delta: 0, actor: 'system', staffId: null }]
        : [booked]
    })
    // Stable: at one moment a booking stays before its own forfeit.
    steps.sort((a, b) => a.when.localeCompare(b.when))
    // It ended with something on it: `recordExpired` in the ledger, which moves nothing and says what lapsed.
    if (left > 0 && pkg.expires_at && new Date(String(pkg.expires_at)) <= input.asOf) {
      counts.lapsed++
      steps.push({ booking: null, when: String(pkg.expires_at), cause: 'expired', delta: 0, actor: 'system', staffId: null })
    }
    let balance = size
    for (const s of steps) {
      balance += s.delta
      creditMovements.push({
        ...base,
        id: id('credit-movement', `${s.booking?.id ?? pkg.id}/${s.cause}`),
        booking_id: s.booking?.id ?? null,
        cause: s.cause,
        delta: s.delta,
        balance_after: balance,
        actor: s.actor,
        acted_by_staff_id: s.staffId,
        created_at: at(s.when),
      })
    }
  }

  const notes =
    counts.told + counts.opening === 0
      ? []
      : [
          `credit history: ${counts.told} package(s) list every visit that used them; ${counts.lapsed} package(s) expired with something left, and say so; ${counts.opening} have visits that do not add up to Mindbody's balance, so their history starts at the download with the balance they came across with`,
        ]
  return { creditMovements, notes }
}
