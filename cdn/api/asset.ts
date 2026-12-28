export const config = { runtime: 'edge' }

/**
 * Asset edge proxy for `cdn.reservetoday.app`.
 *
 * The R2 bucket cannot be reached as a Cloudflare custom domain: R2 binds a
 * custom domain through the Cloudflare proxy, and that needs the zone on
 * Cloudflare nameservers. `reservetoday.app` is on Vercel nameservers, for
 * wildcard domains, so the bucket is fronted here instead. See `docs/adr/0001-reservetoday-app-on-vercel-nameservers.md`.
 *
 * `R2_ORIGIN` is the bucket's `https://pub-<hash>.r2.dev` URL and is never
 * exposed to callers — it is the private origin behind this cache. It is set
 * per Vercel environment so Production and Preview can address different
 * buckets from one codebase.
 */
const ORIGIN = process.env.R2_ORIGIN

// Assets are content-addressed by key: an object is replaced by writing a new
// key, never by mutating one, so a long immutable TTL is safe.
const CACHE_CONTROL = 'public, max-age=31536000, immutable'

// A Profile picture also gets a new key every upload, but a removed or erased
// one has to stop showing: a day, not a year.
const AVATAR = /^t\/[^/]+\/avatars\//
const AVATAR_CACHE_CONTROL = 'public, max-age=86400'

// Staff documents are not public: the portal reads them through signed URLs,
// never through here. Matched as a whole path segment, wherever it is.
const PRIVATE_FOLDERS = new Set(['supporting-documents', 'medical-certificates'])

// `searchParams` has decoded the key once. One that still holds a percent sign,
// a question mark, a hash, a backslash or a control character is a key the
// bucket's URL would read differently from the checks below, and none the
// backend writes has any.
const AMBIGUOUS = /[%?#\\\u0000-\u001f\u007f]/

/** On every answer: an asset is the type it says it is, and opened on its own it runs and loads nothing. */
function harden(res: Response): Response {
  res.headers.set('x-content-type-options', 'nosniff')
  res.headers.set('content-security-policy', "default-src 'none'; sandbox")
  return res
}

export default async function handler(req: Request): Promise<Response> {
  return harden(await serve(req))
}

async function serve(req: Request): Promise<Response> {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return new Response('Method Not Allowed', { status: 405, headers: { allow: 'GET, HEAD' } })
  }

  if (!ORIGIN) {
    // Matches how the backend degrades when R2_PUBLIC_URL is unset: the asset
    // is unavailable, but nothing 500s.
    return new Response('Asset origin not configured', { status: 503 })
  }

  const params = new URL(req.url).searchParams
  const key = params.get('key')
  if (!key) return new Response('Not Found', { status: 404 })

  // An asset has one address, so that one cached copy answers for it. `key` is
  // the rewrite's own (`vercel.json`); a query a caller adds would make another
  // address for the same object, each fetched from the bucket anew.
  let count = 0
  params.forEach(() => count++)
  if (count > 1) return new Response('Bad Request', { status: 400 })

  // The key lands in a URL path, so anything that could climb out of the
  // bucket prefix or re-target the origin is refused rather than normalised —
  // there is no legitimate key containing these.
  if (key.startsWith('/') || key.includes('..') || key.includes('//') || AMBIGUOUS.test(key)) {
    return new Response('Bad Request', { status: 400 })
  }
  // The same answer as a key that holds nothing.
  if (key.split('/').some(segment => PRIVATE_FOLDERS.has(segment.toLowerCase()))) {
    return new Response('Not Found', { status: 404, headers: { 'cache-control': 'no-store' } })
  }

  const upstream = await fetch(`${ORIGIN.replace(/\/$/, '')}/${key}`, {
    method: req.method,
    // Forward validators so a repeat view can still 304 against the origin.
    headers: pick(req.headers, ['if-none-match', 'if-modified-since', 'range']),
    redirect: 'follow',
  })

  if (!upstream.ok && upstream.status !== 304 && upstream.status !== 206) {
    // Don't cache a miss as if it were an asset, and don't leak the origin's
    // body — which names the r2.dev host in some error responses.
    return new Response(upstream.status === 404 ? 'Not Found' : 'Bad Gateway', {
      status: upstream.status === 404 ? 404 : 502,
      headers: { 'cache-control': 'no-store' },
    })
  }

  const headers = pick(upstream.headers, [
    'content-type',
    'content-length',
    'content-range',
    'etag',
    'last-modified',
    'accept-ranges',
  ])
  headers.set('cache-control', AVATAR.test(key) ? AVATAR_CACHE_CONTROL : CACHE_CONTROL)

  return new Response(req.method === 'HEAD' ? null : upstream.body, {
    status: upstream.status,
    headers,
  })
}

function pick(source: Headers, names: string[]): Headers {
  const out = new Headers()
  for (const name of names) {
    const value = source.get(name)
    if (value) out.set(name, value)
  }
  return out
}
