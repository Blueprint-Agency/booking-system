import { currentEnv } from '../../env'

/**
 * May this deployment send mail the clock set off, rather than somebody's act:
 * a reminder, a nag, a request that lapsed?
 *
 * Every one but staging. Staging holds a copy of the real studios, so its
 * members and instructors are real people at real addresses, and such an email
 * would reach them beside production's own, out of old data.
 */
export const sendsScheduledMail = (): boolean => currentEnv('APP_ENV') !== 'staging'
