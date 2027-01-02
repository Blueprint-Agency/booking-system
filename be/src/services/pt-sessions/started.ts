import { AppError, BadRequestError } from '../../shared/errors'

/**
 * Staff may record a private session whose start has passed: add one manually,
 * schedule a member's request, or add a member to a manual one. The call has to
 * say so (`allow_past: true`), which the portal sends once staff have confirmed,
 * so an old open tab or a mistyped date records nothing. An upcoming session is
 * never moved to a time already past, flag or not.
 *
 * Because its sessions read as used and its instructor is owed the pay, an Admin
 * can take a mistake back (`cancelPtRequest`, `allowStarted`).
 */
export function startAlreadyPast(): BadRequestError {
  return new BadRequestError('starts_at_in_past', {
    message: 'That time has already passed. Pick a date and start time still to come.',
  })
}

/**
 * Whether staff put the session on, so an Admin may cancel it after its start: a
 * manual one, or a member's request scheduled when its start had already passed.
 */
export function mayBeCancelledAfterStart(origin: string | null, scheduledAt: Date | null, startsAt: Date): boolean {
  return origin === 'portal' || (scheduledAt !== null && scheduledAt >= startsAt)
}

/**
 * Staff give a private session back only before it starts (pt-session-lifecycle
 * §3.2): one that has begun is being held, and one that ended
 * unticked was held or no-showed, so its sessions were used and its instructor
 * is owed the pay.
 */
export function refuseOnceStarted(startsAt: Date, now: Date): void {
  if (now >= startsAt) throw new AppError(422, 'session_already_started')
}

/**
 * The same rule for changing a 2on1 session to 1on1, which gives a session back
 * to a package as a cancel does. It names the type change, so the portal
 * does not answer a refused change with its cancel wording.
 */
export function refuseTypeChangeOnceStarted(startsAt: Date, now: Date): void {
  if (now >= startsAt) {
    throw new AppError(422, 'session_already_started', {
      message: 'This session has already started, so its type can no longer change.',
    })
  }
}
