import { and, eq, gt, isNotNull, ne, or, sql } from 'drizzle-orm'
import { db } from '../../db'
import { clientAuthUsers } from '../../db/schema/auth'
import { bookings } from '../../db/schema/bookings'
import { classes, ptRequests, ptSessions } from '../../db/schema/schedule'
import { now as clockNow } from '../../lib/clock'
import { ptSubject, recordPtSessionCancelled } from '../attention/session-updates'
import { cancelBooking } from '../bookings/cancel'
import { windowMinutes } from '../bookings/check-in'
import { markedEarly } from '../bookings/early-marks'
import { cancelPtRequest } from '../pt-sessions/cancel'
import { endClientSessionsAt } from '../auth/auth-users'
import { recordStaffAct } from '../auth/staff-acts'
import { forgetProviderCustomers } from '../billing/payment-customers'
import { forgetPicture } from '../profile-pictures/pictures'
import { openPurchasesForBareTickets } from './kept-workshop-ticket'
import { getClientById } from './manage'
import { MEMBER_TABLES, eraseSteps } from './member-tables'

/**
 * Cancel, by the ordinary cancel paths, what the member still had to come: rows
 * simply deleted would free a class seat without its waitlist being asked, and
 * leave a private session holding its coach and room with no request left to
 * cancel it by.
 *
 * - A class seat, before the class starts: the freed seat promotes the line.
 * - A private session, before it starts, that they asked for or hold a paid
 *   seat on: cancelled whole, as staff cancel one. The other member of a 2-on-1
 *   gets back what they paid and is told. One they only join as the partner on
 *   someone else's request stays: it is the requester's, who can still cancel it.
 *
 * What has started is kept as it is held to be: nothing comes back, and the
 * instructor's pay hangs off the session (PAYR-19).
 *
 * Returns the cancelled sessions whose Update to the instructor names the
 * member: the ones they were alone on.
 */
async function cancelWhatIsStillToCome(tenantId: string, clientId: string, actorStaffId: string): Promise<string[]> {
  const now = clockNow()

  const early = markedEarly(classes.startsAt, now, await windowMinutes(db, tenantId))
  const seats = await db
    .select({ id: bookings.id, markedEarly: early })
    .from(bookings)
    .innerJoin(classes, and(eq(classes.tenantId, bookings.tenantId), eq(classes.id, bookings.classId)))
    .where(
      and(
        eq(bookings.tenantId, tenantId),
        eq(bookings.clientId, clientId),
        // Checked in once the doors opened: in the room, and no seat to give away.
        or(and(eq(bookings.state, 'confirmed'), ne(bookings.checkInState, 'attended')), early),
        eq(classes.lifecycle, 'active'),
        gt(classes.startsAt, now),
      ),
    )
    .orderBy(classes.id)
  for (const { id, markedEarly: undoMark } of seats) {
    await cancelBooking(tenantId, { bookingId: id, source: 'system', actorStaffId, credit: 'return', undoMark })
  }

  const sessions = await db
    .select({ id: ptSessions.id, requestId: ptRequests.id })
    .from(ptSessions)
    .innerJoin(ptRequests, and(eq(ptRequests.tenantId, ptSessions.tenantId), eq(ptRequests.id, ptSessions.ptRequestId)))
    .where(
      and(
        eq(ptSessions.tenantId, tenantId),
        eq(ptSessions.lifecycle, 'active'),
        gt(ptSessions.startsAt, now),
        or(
          eq(ptRequests.clientId, clientId),
          and(eq(ptRequests.origin, 'portal'), eq(ptRequests.coClientId, clientId)),
        ),
      ),
    )
    .orderBy(ptRequests.id)
  const alone: string[] = []
  for (const { id, requestId } of sessions) {
    if ((await ptSubject(tenantId, id)).subjectClientId === clientId) alone.push(id)
    await cancelPtRequest(tenantId, { ptRequestId: requestId, source: 'admin', actorStaffId, leavingClientId: clientId })
  }

  // A manual session's request is as much the other member's: it passes to them,
  // as it does when a seat is left (pt-sessions/manual.ts: followRoster), so
  // their app still shows the session, held or cancelled.
  await db
    .update(ptRequests)
    .set({ clientId: sql`${ptRequests.coClientId}`, coClientId: null })
    .where(
      and(
        eq(ptRequests.tenantId, tenantId),
        eq(ptRequests.origin, 'portal'),
        eq(ptRequests.clientId, clientId),
        isNotNull(ptRequests.coClientId),
      ),
    )
  return alone
}

/**
 * Permanently delete a member at this studio, on their request. Beside
 * blocking (`softDeleteClient`), which stays the reversible option.
 *
 * Every row `MEMBER_TABLES` finds for them goes, except the rows each table's
 * `erase` says to keep — the studio's accounts, and the staff audit trail about
 * them, which is never deleted — which stay with the member's identity removed.
 * What is kept, and why, is `docs/md/member-data-retention.md`.
 *
 * **It reaches outside the database too.** A member is a Customer at
 * the payment provider, with cards kept against them, and neither is a row this
 * studio owns. Both go, first, for the reason given at the call below.
 *
 * **Their login here goes too.** A login is one studio's own, so this
 * studio's login for the member is theirs to delete, with its password and
 * sessions. The same person's login at another studio is another row, and is
 * never looked at.
 *
 * Runs inside the request's transaction, so a failure part-way deletes nothing.
 * Every statement names the Tenant as well as the member, as the export does:
 * Row-Level Security would scope it anyway, and a delete in the wrong studio is
 * not one to rest on the backstop alone.
 *
 * Logged as `member_deleted` with no subject: the act is on record, the member
 * it was about is not.
 */
export async function deleteMemberPermanently(input: {
  tenantId: string
  clientId: string
  actorStaffId: string
  from?: Headers
}): Promise<void> {
  const { tenantId } = input
  const member = await getClientById(tenantId, input.clientId)
  const key = { clientId: member.id, authUserId: member.authUserId, email: member.email }
  const erased = { ...key, name: member.name, phone: member.phone }

  // Their record at the payment provider, and the cards kept against it.
  //
  // **Before anything is locked.** The cancels below hold every class and
  // private session the member was on until the request commits, and a provider
  // slow to answer would hold everyone else booking them up with it.
  //
  // **Before the rows go, because the rows are how it is found.** Once
  // `payment_customers` is deleted there is nothing left that knows the member
  // was ever a Customer, and their cards would sit at the provider forever with
  // no way to reach them.
  //
  // What that ordering costs: a transaction that rolls back after this point,
  // a cancel below refused included, keeps rows that now point at Customers the
  // provider has deleted. That is
  // survivable rather than fatal — `createSessionSurvivingStaleCustomer` drops
  // a dead pointer on the next checkout and makes a fresh Customer — so the
  // member loses their saved cards and nothing else. Against that, forgetting
  // them after the commit risks a deleted member's cards being left at a third
  // party with nothing pointing at them, should the server stop in between,
  // which no later run could find or clean up.
  //
  // It never throws, including on its own read: a provider that is down, or a
  // query that fails, must not block a deletion the member asked for. Failures
  // are logged with the ids needed to finish by hand.
  await forgetProviderCustomers(tenantId, member.id)

  await endClientSessionsAt(db, tenantId, member.authUserId)
  const unnamedCancels = await cancelWhatIsStillToCome(tenantId, member.id, input.actorStaffId)

  // Before the loop takes the bookings: a workshop ticket with no Purchase gets
  // one, so its money has an accounts row to be kept on.
  await db.execute(openPurchasesForBareTickets(tenantId, member.id))

  // Backwards, so a row is dealt with before the row it references.
  for (const entry of [...MEMBER_TABLES].reverse()) {
    const table = sql.identifier(entry.table)
    for (const step of eraseSteps(entry)) {
      if ('delete' in step) {
        // The member's own row hands back its Profile picture as it goes, so a
        // picture changed since the read above is the one deleted.
        const picture = entry.table === 'clients' ? sql` RETURNING photo_r2_key` : sql``
        const gone = await db.execute<{ photo_r2_key?: string | null }>(
          sql`DELETE FROM ${table} WHERE tenant_id = ${tenantId} AND ${step.delete(key)}${picture}`,
        )
        for (const row of gone) forgetPicture(tenantId, row.photo_r2_key ?? null)
      } else if ('anonymise' in step) {
        // Each row is rewritten from its own contents, so it is read whole and
        // rewritten here — then every row goes back in one statement, however
        // many there are, rather than one round trip per row.
        const rows = await db.execute<Record<string, unknown>>(
          sql`SELECT * FROM ${table} WHERE tenant_id = ${tenantId} AND ${step.where(key)}`,
        )
        if (rows.length === 0) continue
        const rewritten = rows.map(row => ({ ...step.anonymise(row, erased), id: row.id }))
        const columns = Object.entries(step.rewrites)
        const set = sql.join(
          columns.map(([c]) => sql`${sql.identifier(c)} = v.${sql.identifier(c)}`),
          sql`, `,
        )
        const shape = sql.join(
          [sql`id uuid`, ...columns.map(([c, type]) => sql`${sql.identifier(c)} ${sql.raw(type)}`)],
          sql`, `,
        )
        await db.execute(
          sql`UPDATE ${table} AS t SET ${set}
              FROM jsonb_to_recordset(${JSON.stringify(rewritten)}::jsonb) AS v(${shape})
              WHERE t.tenant_id = ${tenantId} AND t.id = v.id`,
        )
      } else {
        await db.execute(sql`UPDATE ${table} SET ${step.set} WHERE tenant_id = ${tenantId} AND ${step.where(key)}`)
      }
    }
  }

  // Their credentials and sessions here cascade with it.
  await db
    .delete(clientAuthUsers)
    .where(and(eq(clientAuthUsers.tenantId, tenantId), eq(clientAuthUsers.id, member.authUserId)))

  // The Update the cancel wrote named them, so it went with them. The instructor
  // is still told their session is off, with nobody named.
  for (const ptSessionId of unnamedCancels) {
    await recordPtSessionCancelled(tenantId, { ptSessionId, source: 'admin', actorStaffId: input.actorStaffId })
  }

  await recordStaffAct({
    tenantId,
    actorStaffId: input.actorStaffId,
    kind: 'member_deleted',
    subjectUserId: null,
    from: input.from,
  })
}
