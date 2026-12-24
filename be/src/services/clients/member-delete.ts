import { and, eq, sql } from 'drizzle-orm'
import { db } from '../../db'
import { clientAuthUsers } from '../../db/schema/auth'
import { endClientSessionsAt } from '../auth/auth-users'
import { recordStaffAct } from '../auth/staff-acts'
import { forgetProviderCustomers } from '../billing/payment-customers'
import { forgetPicture } from '../profile-pictures/pictures'
import { openPurchasesForBareTickets } from './kept-workshop-ticket'
import { getClientById } from './manage'
import { MEMBER_TABLES, eraseSteps } from './member-tables'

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

  await endClientSessionsAt(db, tenantId, member.authUserId)

  // Their record at the payment provider, and the cards kept against it.
  //
  // **Before the rows go, because the rows are how it is found.** Once
  // `payment_customers` is deleted there is nothing left that knows the member
  // was ever a Customer, and their cards would sit at the provider forever with
  // no way to reach them.
  //
  // What that ordering costs: a transaction that rolls back after this point
  // restores rows that now point at Customers the provider has deleted. That is
  // survivable rather than fatal — `createSessionSurvivingStaleCustomer` drops
  // a dead pointer on the next checkout and makes a fresh Customer — so the
  // member loses their saved cards and nothing else. Against that, the other
  // ordering risks a deleted member's cards being left at a third party with
  // nothing pointing at them, which no later run could find or clean up.
  //
  // It never throws, including on its own read: a provider that is down, or a
  // query that fails, must not block a deletion the member asked for. Failures
  // are logged with the ids needed to finish by hand.
  await forgetProviderCustomers(tenantId, member.id)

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

  await recordStaffAct({
    tenantId,
    actorStaffId: input.actorStaffId,
    kind: 'member_deleted',
    subjectUserId: null,
    from: input.from,
  })
}
