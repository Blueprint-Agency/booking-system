import { AppError, BadRequestError } from '../../shared/errors'

/**
 * A private session is put, or moved, only to a time still to come. From one
 * already past there is no way back: neither staff nor the member can cancel it,
 * its sessions read as used and its instructor is owed the pay.
 */
export function startAlreadyPast(): BadRequestError {
  return new BadRequestError('starts_at_in_past', {
    message: 'That time has already passed. Pick a date and start time still to come.',
  })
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
