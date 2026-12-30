import type { Context } from 'hono'
import { z } from 'zod'
import { optionalBody } from './parse'

const cancelBody = z.object({
  note: z.string().max(500).nullable().optional(),
})

/**
 * The staff reason on a PT cancel, from a body that may not be there at all: no
 * body, or no `note`, is no reason. One copy for the admin and instructor routes.
 */
export async function ptCancelNote(c: Context): Promise<string | null> {
  return (await optionalBody(c, cancelBody)).note ?? null
}
