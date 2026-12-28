import type { IncomingMessage, Server } from 'node:http'
import type { Context, MiddlewareHandler } from 'hono'
import { clientNetwork } from '../lib/client-address'
import { MULTIPART_ENVELOPE_BYTES } from '../routes/uploaded-file'
import { MERCH_IMAGE_MAX_BYTES } from '../services/catalog/merch'
import { SUPPORTING_DOCUMENT_MAX_BYTES } from '../services/leave/rules'
import { PAYNOW_QR_MAX_BYTES, PAYNOW_QR_TOO_LARGE } from '../services/paynow/settings'
import { PICTURE_TOO_LARGE, PROFILE_PICTURE_MAX_BYTES } from '../services/profile-pictures/pictures'
import { LOGO_MAX_BYTES } from '../services/receipts/logo'
import { LOGO_TOO_LARGE } from '../services/tenants/logo'
import { ERROR_CODES, type ErrorCode } from '../shared/error-codes'

const KB = 1024
const MB = 1024 * KB

/**
 * How much of a body a request may send, and how long it has to send it.
 *
 * Every body but a studio archive is read whole by `readRequestBody`, before
 * the request takes a database connection: a request holds its connection to
 * its end (db/index.ts), so none may hold one while waiting for its caller.
 */
export const BODY_LIMITS = {
  /** JSON, and a payment or mail provider's webhook: tens of kilobytes at the very most. */
  ordinary: { maxBytes: 1 * MB, deadlineMs: 20_000 },
  /** A photo or a document, from a phone on a poor connection. The size is each route's own. */
  uploadDeadlineMs: 2 * 60_000,
  /** What every upload being received or handled may hold in memory between them. */
  uploadsHeldBytes: 96 * MB,
  /** One address's part of that: four of the largest at once, from a studio's wifi. */
  uploadsHeldPerAddress: 24 * MB,
  /** The same two for every other body. */
  ordinaryHeldBytes: 128 * MB,
  ordinaryHeldPerAddress: 8 * MB,
  /**
   * An ordinary body this small is let in however much the others hold, so
   * callers with large ones cannot shut out sign-ins, bookings and webhooks. It
   * still counts towards its own address's part.
   */
  alwaysRoomFor: 64 * KB,
}

interface UploadRoute {
  path: RegExp
  maxBytes: number
  code: ErrorCode
  message: string
}

const inMb = (bytes: number) => `${bytes / MB}MB`

/**
 * The routes that take a file, with the limit and the refusal each route's own
 * `bodyLimit` has. An upload route missing here is held to the ordinary limit.
 */
const UPLOAD_ROUTES: readonly UploadRoute[] = [
  {
    path: /^\/api\/v1\/(me|portal\/profile)\/photo$/,
    maxBytes: PROFILE_PICTURE_MAX_BYTES + MULTIPART_ENVELOPE_BYTES,
    code: ERROR_CODES.image_too_large,
    message: PICTURE_TOO_LARGE,
  },
  {
    path: /^\/api\/v1\/portal\/admin\/settings\/logo$/,
    maxBytes: LOGO_MAX_BYTES + MULTIPART_ENVELOPE_BYTES,
    code: ERROR_CODES.image_too_large,
    message: LOGO_TOO_LARGE,
  },
  {
    path: /^\/api\/v1\/portal\/admin\/paynow\/settings\/qr$/,
    maxBytes: PAYNOW_QR_MAX_BYTES + MULTIPART_ENVELOPE_BYTES,
    code: ERROR_CODES.image_too_large,
    message: PAYNOW_QR_TOO_LARGE,
  },
  {
    path: /^\/api\/v1\/portal\/admin\/merch\/[^/]+\/image$/,
    maxBytes: MERCH_IMAGE_MAX_BYTES,
    code: ERROR_CODES.image_too_large,
    message: `A merch photo can be at most ${inMb(MERCH_IMAGE_MAX_BYTES)}.`,
  },
  {
    path: /^\/api\/v1\/portal\/leave\/[^/]+\/document$/,
    maxBytes: SUPPORTING_DOCUMENT_MAX_BYTES + MULTIPART_ENVELOPE_BYTES,
    code: ERROR_CODES.document_too_large,
    message: `A Supporting Document can be at most ${inMb(SUPPORTING_DOCUMENT_MAX_BYTES)}.`,
  },
]

const ARCHIVE_ROUTES: ReadonlyArray<{ method: string; path: RegExp }> = [
  { method: 'POST', path: /^\/api\/v1\/platform\/tenants\/[^/]+\/import$/ },
  { method: 'PUT', path: /^\/api\/v1\/platform\/tenants\/[^/]+\/imports\/[^/]+\/archive$/ },
]

/**
 * A studio archive on its way in: up to a gigabyte, read by its own route, which
 * is behind the super portal's gate and holds no database connection meanwhile.
 */
export const isArchiveUpload = (method: string, path: string): boolean =>
  ARCHIVE_ROUTES.some(r => r.method === method && r.path.test(path))

const uploadRoute = (method: string, path: string) =>
  method === 'POST' ? UPLOAD_ROUTES.find(r => r.path.test(path)) : undefined

/** A photo or a document sent to one of the upload routes. */
export const isFileUpload = (method: string, path: string): boolean => uploadRoute(method, path) !== undefined

type Received =
  | { outcome: 'whole'; chunks: Uint8Array[] }
  | { outcome: 'too_large' | 'too_slow' | 'cut_off' | 'no_room' }

/** A chunk this long is kept as it came; shorter ones are gathered into blocks. */
const WORTH_A_CHUNK = 1 * KB
const BLOCK = 4 * KB

/** The body so far, in few pieces however finely it was cut on the wire. */
function gathered() {
  const chunks: Uint8Array[] = []
  let block: Buffer | null = null
  let used = 0
  return {
    chunks,
    add(chunk: Uint8Array): void {
      if (chunk.byteLength >= WORTH_A_CHUNK) {
        chunks.push(chunk)
        block = null
        return
      }
      if (!block || used + chunk.byteLength > BLOCK) {
        block = Buffer.allocUnsafeSlow(BLOCK)
        used = 0
        chunks.push(block)
      }
      block.set(chunk, used)
      used += chunk.byteLength
      chunks[chunks.length - 1] = block.subarray(0, used)
    },
  }
}

/** Read `body` to its end, or say why not. `hold` is asked before each chunk is kept. */
async function receive(
  body: ReadableStream<Uint8Array>,
  limits: { maxBytes: number; deadlineMs: number; hold: (bytes: number) => boolean },
): Promise<Received> {
  const reader = body.getReader()
  let timer: NodeJS.Timeout | undefined
  const deadline = new Promise<'too_slow'>(resolve => {
    timer = setTimeout(() => resolve('too_slow'), limits.deadlineMs)
  })
  const stop = (outcome: Exclude<Received['outcome'], 'whole'>): Received => {
    void reader.cancel().catch(() => {})
    return { outcome }
  }

  const kept = gathered()
  let size = 0
  try {
    for (;;) {
      const read = await Promise.race([reader.read(), deadline])
      if (read === 'too_slow') return stop('too_slow')
      if (read.done) return { outcome: 'whole', chunks: kept.chunks }
      size += read.value.byteLength
      if (size > limits.maxBytes) return stop('too_large')
      if (!limits.hold(read.value.byteLength)) return stop('no_room')
      kept.add(read.value)
    }
  } catch {
    // The caller went away part-way through.
    return stop('cut_off')
  } finally {
    clearTimeout(timer)
  }
}

/** The chunks as a body again, each let go as it is read, so the file is not held twice. */
function replay(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    pull(controller) {
      const next = chunks.shift()
      if (next) controller.enqueue(next)
      else controller.close()
    },
  })
}

/** Bytes in memory: all of them, and each address's. */
const heldBytes = () => ({ total: 0, byAddress: new Map<string, number>() })
const held = { uploads: heldBytes(), ordinary: heldBytes() }

/** One request's part of `store`: `take` says whether there is room for more of its body, `letGo` gives it all back. */
function holding(
  store: ReturnType<typeof heldBytes>,
  address: string,
  most: { together: number; perAddress: number; always: number },
) {
  let mine = 0
  return {
    take(bytes: number): boolean {
      const theirs = store.byAddress.get(address) ?? 0
      if (theirs + bytes > most.perAddress) return false
      if (store.total + bytes > most.together && mine + bytes > most.always) return false
      store.byAddress.set(address, theirs + bytes)
      store.total += bytes
      mine += bytes
      return true
    },
    letGo(): void {
      const left = (store.byAddress.get(address) ?? 0) - mine
      if (left > 0) store.byAddress.set(address, left)
      else store.byAddress.delete(address)
      store.total -= mine
      mine = 0
    },
  }
}

const refuse = (c: Context, status: 400 | 408 | 413 | 429, code: ErrorCode, message: string) =>
  c.json({ error: code, message }, status)

/**
 * Receive the request's body whole, within its limits, before anything after
 * this takes a database connection. The route then reads it as usual.
 *
 * The bytes are counted as they arrive: a `Content-Length` is only a claim, and
 * says nothing about how slowly the body comes.
 */
export const readRequestBody: MiddlewareHandler = async (c, next) => {
  const { method, path } = c.req
  if (method === 'GET' || method === 'HEAD' || isArchiveUpload(method, path)) return next()
  const { body } = c.req.raw
  if (!body) return next()

  const upload = uploadRoute(method, path)
  const { maxBytes } = upload ?? BODY_LIMITS.ordinary
  const tooLarge = () =>
    upload
      ? refuse(c, 413, upload.code, upload.message)
      : refuse(c, 413, ERROR_CODES.invalid_request, 'That request is too large.')
  if (Number(c.req.header('content-length') ?? 0) > maxBytes) return tooLarge()

  const room = upload
    ? holding(held.uploads, clientNetwork(c), {
        together: BODY_LIMITS.uploadsHeldBytes,
        perAddress: BODY_LIMITS.uploadsHeldPerAddress,
        always: 0,
      })
    : holding(held.ordinary, clientNetwork(c), {
        together: BODY_LIMITS.ordinaryHeldBytes,
        perAddress: BODY_LIMITS.ordinaryHeldPerAddress,
        always: BODY_LIMITS.alwaysRoomFor,
      })
  try {
    const received = await receive(body, {
      maxBytes,
      deadlineMs: upload ? BODY_LIMITS.uploadDeadlineMs : BODY_LIMITS.ordinary.deadlineMs,
      hold: room.take,
    })
    switch (received.outcome) {
      case 'too_large':
        return tooLarge()
      case 'too_slow':
        return refuse(c, 408, ERROR_CODES.invalid_request, 'The request took too long to arrive. Try again.')
      case 'cut_off':
        return refuse(c, 400, ERROR_CODES.invalid_request, 'The request did not arrive whole.')
      case 'no_room':
        return refuse(
          c,
          429,
          ERROR_CODES.too_many_requests,
          upload
            ? 'Too many files are being uploaded at once. Try again in a minute.'
            : 'Too much is being sent at once. Try again in a minute.',
        )
    }
    // `duplex` is what the Fetch standard asks of a streamed body; TypeScript's
    // `RequestInit` does not know it.
    c.req.raw = new Request(c.req.raw, { body: replay(received.chunks), duplex: 'half' } as RequestInit)
    await next()
  } finally {
    room.letGo()
  }
}

/** How long any request but a studio archive may take to arrive: Node's own default. */
const REQUEST_ARRIVAL_MS = 5 * 60_000

/** How long a studio archive may take to arrive: a gigabyte on an ordinary connection. */
export const ARCHIVE_ARRIVAL_MS = 60 * 60_000

/**
 * Close the connection of a request that has not arrived whole within `ms`,
 * unless it is a studio archive.
 *
 * Node's `requestTimeout` is one figure for the whole server, and the archive
 * needs an hour of it (`ARCHIVE_ARRIVAL_MS`). This keeps that hour the
 * archive's alone, whatever the app did with the request: a `GET` with a body
 * is answered without anyone reading it.
 */
export function endSlowRequests(server: Pick<Server, 'on'>, ms: number = REQUEST_ARRIVAL_MS): void {
  server.on('request', (incoming: IncomingMessage) => {
    if (isArchiveUpload(incoming.method ?? '', (incoming.url ?? '').split('?')[0]!)) return
    const timer = setTimeout(() => {
      if (!incoming.complete) incoming.socket.destroy()
    }, ms)
    timer.unref()
    incoming.once('close', () => clearTimeout(timer))
  })
}
