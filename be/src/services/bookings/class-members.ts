/**
 * Add member's search: members matching a term, each read against the class
 * staff would add them to. Whether one could be added is never worked out here:
 * the packages come from the booking's own classification (`./book`), and the
 * booking decides again when staff press Add.
 *
 * Read-only, and a fixed number of queries however many members it finds.
 */
import { and, eq, inArray } from 'drizzle-orm'
import { db } from '../../db'
import { bookings } from '../../db/schema/bookings'
import { NotFoundError } from '../../shared/errors'
import { findMembers, type FoundMember } from '../clients/manage'
import type { SelectionRefusal } from '../packages/selection'
import {
  assertStaffReaches,
  classifyMembersForClass,
  readBookableClass,
  type MemberPackageForClass,
  type StaffBookClassInput,
} from './book'

export interface ClassMemberMatch extends FoundMember {
  /** What they already hold on the class: either refuses a second booking. */
  onClass: 'booked' | 'no_show' | null
  /** The Default payer; null when nothing can pay. */
  package: MemberPackageForClass | null
  /** How many packages could pay, the Default payer included. */
  eligibleCount: number
  /**
   * Why nothing can pay; null when something can. A booking answers
   * `insufficient_credits` for a member with no package to read: here that is
   * `no_package`, or `no_package_for_class` when they hold one that pays for
   * something else (a PT package, another Entity's).
   */
  reason: SelectionRefusal | 'no_package' | 'no_package_for_class' | null
}

/**
 * The members matching `q`, likeliest first (`findMembers`). Refused as booking
 * is: `class_not_found` unless the class is running, `not_your_session` for an
 * instructor who does not lead it.
 */
export async function searchMembersForClass(
  tenantId: string,
  input: Pick<StaffBookClassInput, 'classId' | 'role' | 'actorStaffId'> & { q: string },
): Promise<{ members: ClassMemberMatch[]; more: boolean }> {
  const cls = await readBookableClass(tenantId, input.classId)
  if (!cls) throw new NotFoundError('class_not_found')
  assertStaffReaches(cls, input.role, input.actorStaffId)

  const { members, more } = await findMembers(tenantId, input.q)
  if (members.length === 0) return { members: [], more }
  const ids = members.map(m => m.id)
  const seats = await db
    .select({ clientId: bookings.clientId, state: bookings.state })
    .from(bookings)
    .where(
      and(
        eq(bookings.tenantId, tenantId),
        eq(bookings.classId, cls.id),
        inArray(bookings.clientId, ids),
        inArray(bookings.state, ['confirmed', 'no_show']),
      ),
    )
  const held = await classifyMembersForClass(tenantId, ids, cls)

  return {
    members: members.map(m => {
      const states = seats.filter(s => s.clientId === m.id).map(s => s.state)
      const { packages, defaultPayerId, refusal, holdsAny } = held.get(m.id)!
      return {
        ...m,
        // Tested in the order a booking tests them.
        onClass: states.includes('confirmed') ? 'booked' : states.includes('no_show') ? 'no_show' : null,
        package: packages.find(p => p.id === defaultPayerId) ?? null,
        eligibleCount: packages.filter(p => p.eligible).length,
        reason: packages.length > 0 ? refusal : holdsAny ? 'no_package_for_class' : 'no_package',
      }
    }),
    more,
  }
}
