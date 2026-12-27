import { promisify } from 'node:util'
import { constants, gzip } from 'node:zlib'
import type { MiddlewareHandler } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { AUTH_BASE_PATH } from '../services/auth/better-auth'

const compressed = promisify(gzip)

/** Below this a body already fits in the first few packets, and gzip saves no waiting. */
const SMALLEST_WORTH_IT = 4 * 1024

/** The text a list endpoint answers with. PDFs, images and studio archives are compressed as they are. */
const TEXT = /^(application\/json|text\/csv)\b/i

/** `gzip` named, or anything accepted, and not at `q=0`. */
export function acceptsGzip(header: string | undefined): boolean {
  const offers = new Map(
    (header ?? '').split(',').map(part => {
      const [name, ...params] = part.trim().toLowerCase().split(/\s*;\s*/)
      const q = params.find(p => p.startsWith('q='))
      return [name, q === undefined ? 1 : Number(q.slice(2))] as const
    }),
  )
  return (offers.get('gzip') ?? offers.get('*') ?? 0) > 0
}

const varies = (vary: string | null): string =>
  vary === null ? 'Accept-Encoding' : /(^|,)\s*(\*|accept-encoding)\s*(,|$)/i.test(vary) ? vary : `${vary}, Accept-Encoding`

/**
 * gzip for the big reads: a week's schedule is 130 KB of JSON, and 12 KB on the
 * wire.
 *
 * Not Hono's own `compress`. That reads the size off `Content-Length`, which a
 * JSON answer does not carry, so it compresses the hundred-byte ones too.
 *
 * Only `GET`, and never the auth pools. A size an attacker can watch while
 * choosing part of the text gives away a secret beside it, so an answer that
 * hands out a token is left alone: each of those is a `POST` or a pool's.
 *
 * The work is on zlib's own threads, at its fastest level: it gives nearly all
 * of the saving for half the time. An answer something else encoded, or marked
 * `no-transform`, passes through, and a proxy in front that also compresses
 * leaves this one alone for the same reason.
 *
 * The JSON is measured, and compressed, as `c.json` writes it. Reading it back
 * out of the finished response costs a small answer more than sending it does.
 */
export const compressLargeReads: MiddlewareHandler = async (c, next) => {
  if (c.req.method !== 'GET' || Object.values(AUTH_BASE_PATH).some(base => c.req.path.startsWith(`${base}/`))) {
    return next()
  }

  let written: string | undefined
  const json = (value: unknown, status?: ContentfulStatusCode, headers?: Record<string, string>) => {
    const text = JSON.stringify(value)
    written = text
    return c.body(text, status, { 'Content-Type': 'application/json', ...headers })
  }
  c.json = json as unknown as typeof c.json
  await next()

  const { status, headers } = c.res
  const type = headers.get('content-type') ?? ''
  if (status !== 200 || !TEXT.test(type)) return
  if (headers.has('content-encoding') || /\bno-transform\b/i.test(headers.get('cache-control') ?? '')) return
  // A CSV export is written with `c.body`, and is rarely small. As bytes: read
  // as text it would lose the byte-order mark Excel needs (`shared/csv.ts`).
  const body = type.startsWith('application/json') ? written : new Uint8Array(await c.res.clone().arrayBuffer())
  if (body === undefined || Buffer.byteLength(body) < SMALLEST_WORTH_IT) return

  headers.set('Vary', varies(headers.get('Vary')))
  if (!acceptsGzip(c.req.header('accept-encoding'))) return
  c.res = new Response(await compressed(body, { level: constants.Z_BEST_SPEED }), c.res)
  c.res.headers.delete('Content-Length')
  c.res.headers.set('Content-Encoding', 'gzip')
}
