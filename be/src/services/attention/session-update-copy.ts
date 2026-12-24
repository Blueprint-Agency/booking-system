/**
 * The Updates that tell an instructor their session changed under them:
 * `session_changed`, `session_cancelled_by_admin` and
 * `pt_session_cancelled_by_member`. Payload shapes and wording only; the writes
 * are in ./session-updates, and this file imports only wording helpers so
 * `updates.ts` can take the composers without a cycle.
 */
import { joinParts } from './format'

export type SessionKind = 'class' | 'pt' | 'workshop'

interface SessionPayload {
  sessionKind: SessionKind
  sessionId: string
  /** What it was called when it happened: "Vinyasa", "the private session with Jo", "Sunday intensive". */
  subject: string
  /** The session's time, in the studio's zone: "Tue 28 Oct, 7:00 pm". */
  when: string
  /** The session's day in the studio's zone, "2026-10-28": where a link goes if there is no session page. */
  date: string
}

/** What about the session is new, for `changed`. */
export type ChangedPart = 'room' | 'location' | 'end time'

export interface SessionChangedPayload extends SessionPayload {
  actorName: string
  /**
   * moved: the start time changed. changed: only the end time, room or location did.
   * handed_over: the recipient was the main instructor and someone else now is.
   * removed: the recipient was taken off. instructor_changed: the main instructor
   * changed and the recipient stays on.
   */
  change: 'moved' | 'changed' | 'handed_over' | 'removed' | 'instructor_changed'
  /** The time it moved from, for `moved`. */
  from: string | null
  /** The main instructor's name now, for `handed_over` and `instructor_changed`. */
  otherInstructor: string | null
  /** Which of them changed, for `changed`. An Update written before this was recorded has none. */
  parts?: ChangedPart[]
}

export interface SessionCancelledByAdminPayload extends SessionPayload {
  actorName: string
}

export interface PtSessionCancelledByMemberPayload extends SessionPayload {
  memberName: string
}

/**
 * The role whose portal a link opens in: the reading staff member's own, so an
 * admin who also teaches is sent to `/admin/...`, never to the instructor portal
 * they may not be able to enter.
 */
export type PortalRole = 'admin' | 'instructor'

/** The session page, or for a workshop (which has none for an instructor) the schedule on its day. */
function sessionHref(p: SessionPayload, role: PortalRole): string {
  if (p.sessionKind === 'class') return `/${role}/schedule/class/${p.sessionId}`
  if (p.sessionKind === 'pt') return `/${role}/schedule/pt/${p.sessionId}`
  return `/${role}/schedule?date=${p.date}`
}

export interface UpdateCopy {
  /** What happened, the thing first: "Class moved: Vinyasa". */
  title: string
  /** When, and by whom: one line. */
  detail: string | null
  href: string | null
}

const KIND: Record<SessionKind, string> = { class: 'Class', pt: 'PT session', workshop: 'Workshop' }

/**
 * A private session has no name of its own: its title is the kind alone and the
 * member it is with (when the snapshot names one) leads the detail.
 */
function naming(p: SessionPayload): { named: string | null; member: string | null } {
  if (p.sessionKind !== 'pt') return { named: p.subject, member: null }
  return { named: null, member: /^the private session with (.+)$/.exec(p.subject)?.[1] ?? null }
}

/** "Class moved: Vinyasa", "PT session moved". */
const happened = (p: SessionPayload, what: string) => {
  const { named } = naming(p)
  return named ? `${KIND[p.sessionKind]} ${what}: ${named}` : `${KIND[p.sessionKind]} ${what}`
}

/** "Tue 28 Oct" of "Tue 28 Oct, 7:00 pm", or its time when the day has not changed. */
function movedFrom(from: string, to: string): string {
  const [day, time] = from.split(', ')
  return `${(day === to.split(', ')[0] ? time : day) ?? from}`
}

export function composeSessionChanged(p: SessionChangedPayload, role: PortalRole): UpdateCopy {
  const onDate = `/${role}/schedule?date=${p.date}`
  const { named, member } = naming(p)
  const by = `by ${p.actorName}`
  switch (p.change) {
    case 'moved':
      return {
        title: happened(p, 'moved'),
        detail: joinParts(member, `now ${p.when}${p.from ? ` (was ${movedFrom(p.from, p.when)})` : ''}`, by),
        href: sessionHref(p, role),
      }
    case 'changed':
      return {
        title: happened(p, 'details changed'),
        detail: joinParts(member, p.when, p.parts?.length ? `new ${p.parts.join(' and ')}` : 'room, location or end time', by),
        href: sessionHref(p, role),
      }
    case 'handed_over':
    case 'removed':
      return {
        title: `Removed from ${named ?? 'PT session'}`,
        detail: joinParts(member, p.when, p.otherInstructor && `now ${p.otherInstructor}`, by),
        href: onDate,
      }
    case 'instructor_changed':
      return {
        title: `New lead: ${named ?? 'PT session'}`,
        detail: joinParts(p.otherInstructor, member && `with ${member}`, p.when, by),
        href: sessionHref(p, role),
      }
  }
}

export function composeSessionCancelledByAdmin(p: SessionCancelledByAdminPayload, role: PortalRole): UpdateCopy {
  return {
    title: happened(p, 'cancelled'),
    detail: joinParts(naming(p).member, p.when, `by ${p.actorName}`),
    href: sessionHref(p, role),
  }
}

export function composePtSessionCancelledByMember(p: PtSessionCancelledByMemberPayload, role: PortalRole): UpdateCopy {
  return {
    title: 'PT session cancelled',
    detail: joinParts(p.when, `by ${p.memberName}`),
    href: `/${role}/schedule/pt/${p.sessionId}`,
  }
}
