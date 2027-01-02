import type { Context } from 'hono'
import { z } from 'zod'
import { optionalBody } from './parse'

const cancelBody = z.object({
  note: z.string().max(500).nullable().optional(),
  // An Admin taking back a session already started. Ignored for an Instructor.
  allow_started: z.boolean().optional(),
})

/**
 * A PT cancel's body, which may not be there at all: no body, or no `note`, is
 * no reason. One copy for the admin and instructor routes.
 */
export async function ptCancelBody(c: Context): Promise<{ note: string | null; allowStarted: boolean }> {
  const body = await optionalBody(c, cancelBody)
  return { note: body.note ?? null, allowStarted: body.allow_started === true }
}
