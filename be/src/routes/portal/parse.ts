import type { Context } from 'hono'
import { z } from 'zod'
import { MAX_PAY_SGD } from '../../services/payroll/list'
import type { RosterAssignment } from '../../services/schedule/classes'
import { BadRequestError } from '../../shared/errors'

/** A schema whose parsed result is `Body`, whatever it accepts: what a shared module asks of each surface's body. */
export type BodyOf<Body> = z.ZodType<Body, z.ZodTypeDef, unknown>

/** A session ends after it starts: the check every body that names both times makes (`.refine(endsAfterStart, endsAfterStartIssue)`). */
export const endsAfterStart = (v: { starts_at: string; ends_at: string }) => new Date(v.ends_at) > new Date(v.starts_at)
export const endsAfterStartIssue = { message: 'ends_at must be after starts_at', path: ['ends_at'] }

/** A path that names one row by its id. */
export const idParam = z.object({ id: z.string().uuid() })

/**
 * A body that may not be there at all, as on a cancel.
 *
 * Read here rather than through `zValidator('json')`, which answers 400 to a
 * JSON Content-Type with an empty body — and a cancel has always been a bare
 * POST, so every caller that sends the header without one would be refused
 * before the cancel ran. No body reads as `{}`; a body that is there must be
 * the right shape.
 */
export async function optionalBody<Schema extends z.ZodTypeAny>(c: Context, schema: Schema): Promise<z.infer<Schema>> {
  const text = (await c.req.text()).trim()
  if (!text) return schema.parse({})
  let body: unknown
  try {
    body = JSON.parse(text)
  } catch {
    throw new BadRequestError('invalid_request')
  }
  return schema.parse(body)
}

/**
 * Cancelling a started class people are checked in to: staff were told how many
 * (`checked_in`) and cancel anyway. The flag alone, as a portal from before the
 * number sends it, holds for however many there are.
 */
export const cancelAnywayFields = {
  allow_checked_in: z.boolean().optional(),
  checked_in: z.number().int().min(0).optional(),
}

/** `cancelAnywayFields`, as the service takes them. */
export const cancelAnyway = (body: { allow_checked_in?: boolean | undefined; checked_in?: number | undefined }) => ({
  allowCheckedIn: body.allow_checked_in === true,
  ...(body.checked_in !== undefined ? { checkedInShown: body.checked_in } : {}),
})

/**
 * One Instructor Pay figure in a body, wherever a session is scheduled or its
 * roster edited: zero or more (an explicit 0 is a price), `null` for Unpriced,
 * and never more than the `numeric(10,2)` pay columns hold — a larger figure is
 * refused here rather than overflowing the column as a 500.
 */
export const paySgdSchema = z.number().min(0).max(MAX_PAY_SGD).nullable()

/** One supporting instructor in a body: who, and what they are paid (omitted = leave as recorded, null = Unpriced). */
export const supportingInstructorSchema = z.object({
  instructor_id: z.string().uuid(),
  pay_sgd: paySgdSchema.optional(),
})

/**
 * snake_case → the roster module's shape, and nothing else. An OMITTED `pay_sgd`
 * stays omitted (the roster keeps whatever is recorded); an explicit `null`
 * stays null (unpriced). What either means is the roster module's business —
 * see services/schedule/roster-merge.ts.
 */
export function toAssignments(supporting: z.infer<typeof supportingInstructorSchema>[]): RosterAssignment[] {
  return supporting.map(s => ({
    instructorId: s.instructor_id,
    ...(s.pay_sgd !== undefined ? { paySgd: s.pay_sgd } : {}),
  }))
}
