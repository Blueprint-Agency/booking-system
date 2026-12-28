import type { MiddlewareHandler } from 'hono'
import { randomUUID } from 'node:crypto'
import { runWithLogContext } from '../shared/logger'

declare module 'hono' {
  interface ContextVariableMap {
    requestId: string
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Names the request, and opens its log context: every line written from here
 * on — by middleware or by a service — carries `requestId`, and whatever the
 * later middlewares add (shared/logger.ts). Mounted first, so nothing runs
 * outside it.
 *
 * A caller may name its own request, so its logs and ours can be matched, but
 * only with a UUID: the name goes onto every log line and back in the answer.
 */
export const requestId: MiddlewareHandler = async (c, next) => {
  const named = c.req.header('x-request-id')
  const id = named && UUID.test(named) ? named : randomUUID()
  c.set('requestId', id)
  c.header('x-request-id', id)
  await runWithLogContext({ requestId: id }, () => next())
}
