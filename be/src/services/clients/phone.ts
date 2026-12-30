import { or, sql, type SQL } from 'drizzle-orm'
import { clients } from '../../db/schema/identity'
import { BadRequestError } from '../../shared/errors'

/**
 * Members whose phone is the number typed, compared by its digits alone: a
 * number is stored as the person wrote it (`clientPhone`), so its spaces,
 * hyphens and brackets say nothing. Either side may lack the country code, or
 * carry the local leading 0 instead of one. Undefined for a search that is not
 * a number.
 */
export function phoneMatches(term: string): SQL | undefined {
  const typed = term.replace(/\D/g, '')
  if (!typed || !/^[+\d\s().-]+$/.test(term)) return undefined
  const stored = sql`regexp_replace(${clients.phone}, '[^0-9]', '', 'g')`
  const contains = sql`${stored} like ${`%${typed}%`}`
  // Fewer digits than a whole number is part of one, wherever it falls in it.
  if (typed.length < 7) return contains
  const national = typed.replace(/^0+/, '')
  return or(
    contains,
    national.length < typed.length && national.length >= 7 ? sql`${stored} like ${`%${national}%`}` : undefined,
    sql`(length(ltrim(${stored}, '0')) >= 7 and ${typed}::text like '%' || ltrim(${stored}, '0'))`,
  )
}

const PHONE_MAX = 40
const PHONE_SHAPE = /^\+?[0-9()\- ]+$/

/**
 * A member's phone, as every path that writes one takes it: sign-up, Add
 * customer and both profile edits. Trimmed, required, at most 40 characters,
 * and written as people write one: an optional leading +, then digits grouped
 * by spaces, hyphens or brackets, 7 to 15 digits in all (E.164's most).
 * Looser than the country-aware check the sign-up and Add customer forms run in
 * the browser, so a number already on file in a local format still saves, but
 * text that is not a number at all is refused.
 */
export function clientPhone(value: string): string {
  const phone = value.trim()
  if (!phone) throw new BadRequestError('phone_required', { message: 'A phone number is required.' })
  if (phone.length > PHONE_MAX) {
    throw new BadRequestError('invalid_request', { message: `A phone number is at most ${PHONE_MAX} characters.` })
  }
  const digits = phone.replace(/\D/g, '').length
  if (!PHONE_SHAPE.test(phone) || digits < 7 || digits > 15) {
    throw new BadRequestError('invalid_request', {
      message: 'A phone number is 7 to 15 digits, optionally starting with +.',
    })
  }
  return phone
}
