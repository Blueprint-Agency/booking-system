import { and, eq, exists, gt, or, sql } from 'drizzle-orm'
import { db } from '../../db'
import { classTypes } from '../../db/schema/catalog'
import {
  classes,
  classSupportingInstructors,
  corporateSessions,
  corporateSessionSupportingInstructors,
  ptSessions,
  ptSessionSupportingInstructors,
  workshopDays,
  workshopInstructors,
  workshops,
} from '../../db/schema/schedule'
import type { RosterEventKind } from './roster'

export interface SessionStillToTeach {
  kind: RosterEventKind
  id: string
  title: string
  /** A workshop's are those of its next day not yet over. */
  startsAt: Date
  endsAt: Date
}

const one = { one: sql`1` }

/**
 * Every session this instructor is on, leading or supporting, that is not over at
 * `now`: classes, private sessions, workshops with a day left, and corporate
 * sessions. Soonest first.
 */
export async function sessionsStillToTeach(
  tenantId: string,
  instructorId: string,
  now: Date,
): Promise<SessionStillToTeach[]> {
  const classRows = await db
    .select({ id: classes.id, title: classTypes.name, startsAt: classes.startsAt, endsAt: classes.endsAt })
    .from(classes)
    .innerJoin(classTypes, and(eq(classTypes.tenantId, classes.tenantId), eq(classTypes.id, classes.classTypeId)))
    .where(
      and(
        eq(classes.tenantId, tenantId),
        eq(classes.lifecycle, 'active'),
        gt(classes.endsAt, now),
        or(
          eq(classes.mainInstructorId, instructorId),
          exists(
            db
              .select(one)
              .from(classSupportingInstructors)
              .where(
                and(
                  eq(classSupportingInstructors.classId, classes.id),
                  eq(classSupportingInstructors.instructorId, instructorId),
                ),
              ),
          ),
        ),
      ),
    )

  const ptRows = await db
    .select({ id: ptSessions.id, startsAt: ptSessions.startsAt, endsAt: ptSessions.endsAt })
    .from(ptSessions)
    .where(
      and(
        eq(ptSessions.tenantId, tenantId),
        eq(ptSessions.lifecycle, 'active'),
        gt(ptSessions.endsAt, now),
        or(
          eq(ptSessions.instructorId, instructorId),
          exists(
            db
              .select(one)
              .from(ptSessionSupportingInstructors)
              .where(
                and(
                  eq(ptSessionSupportingInstructors.ptSessionId, ptSessions.id),
                  eq(ptSessionSupportingInstructors.instructorId, instructorId),
                ),
              ),
          ),
        ),
      ),
    )

  const dayRows = await db
    .select({ id: workshops.id, title: workshops.name, startsAt: workshopDays.startsAt, endsAt: workshopDays.endsAt })
    .from(workshopDays)
    .innerJoin(workshops, and(eq(workshops.tenantId, workshopDays.tenantId), eq(workshops.id, workshopDays.workshopId)))
    .where(
      and(
        eq(workshopDays.tenantId, tenantId),
        eq(workshops.lifecycle, 'active'),
        gt(workshopDays.endsAt, now),
        exists(
          db
            .select(one)
            .from(workshopInstructors)
            .where(and(eq(workshopInstructors.workshopId, workshops.id), eq(workshopInstructors.instructorId, instructorId))),
        ),
      ),
    )
    .orderBy(workshopDays.startsAt)
  const nextDays = [...new Map([...dayRows].reverse().map(d => [d.id, d])).values()]

  const corporateRows = await db
    .select({
      id: corporateSessions.id,
      title: corporateSessions.clientName,
      startsAt: corporateSessions.startsAt,
      endsAt: corporateSessions.endsAt,
    })
    .from(corporateSessions)
    .where(
      and(
        eq(corporateSessions.tenantId, tenantId),
        eq(corporateSessions.lifecycle, 'active'),
        gt(corporateSessions.endsAt, now),
        or(
          eq(corporateSessions.mainInstructorId, instructorId),
          exists(
            db
              .select(one)
              .from(corporateSessionSupportingInstructors)
              .where(
                and(
                  eq(corporateSessionSupportingInstructors.corporateSessionId, corporateSessions.id),
                  eq(corporateSessionSupportingInstructors.instructorId, instructorId),
                ),
              ),
          ),
        ),
      ),
    )

  return [
    ...classRows.map(r => ({ kind: 'class' as const, ...r })),
    ...ptRows.map(r => ({ kind: 'pt_session' as const, title: 'Private session', ...r })),
    ...nextDays.map(r => ({ kind: 'workshop' as const, ...r })),
    ...corporateRows.map(r => ({ kind: 'corporate_session' as const, ...r })),
  ].sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime())
}
