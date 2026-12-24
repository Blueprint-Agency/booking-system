/**
 * Tell a workshop's ticket holders when a save moved it.
 *
 * Every way an admin edits a workshop's days or Location runs through here once
 * per save, so a save that moves three days is one email, not three.
 */
import { and, eq } from 'drizzle-orm'
import { afterCommit, db } from '../../db'
import { workshops } from '../../db/schema/schedule'
import { sendWorkshopChangedEmails, workshopTimes } from '../notifications/send-notices'

/**
 * Run `save` under the workshop row's lock, so two saves at once each compare
 * against what the other left, then email whoever it moved once it has
 * committed. A save that moved nothing, or was refused, emails nobody.
 *
 * `no key update`: two saves take turns, while a member buying a place, whose
 * booking only references the workshop, does not wait for either.
 */
export async function tellingAttendees<T>(tenantId: string, workshopId: string, save: () => Promise<T>): Promise<T> {
  const { result, before } = await db.transaction(async tx => {
    await tx
      .select({ id: workshops.id })
      .from(workshops)
      .where(and(eq(workshops.tenantId, tenantId), eq(workshops.id, workshopId)))
      .for('no key update')
    const before = await workshopTimes(tenantId, workshopId)
    return { before, result: await save() }
  })
  if (before) afterCommit(() => sendWorkshopChangedEmails(tenantId, workshopId, before))
  return result
}
