import { isIP } from 'node:net'
import type { Context } from 'hono'
import { currentEnv } from '../env'

/** The key of a request that reached the app with no socket at all: one made inside this process. */
const IN_PROCESS = 'in-process'

/**
 * The network a client address belongs to, for counting: an IPv4 address is
 * itself, an IPv6 one is its /64, which is what one subscriber is given.
 */
export function networkOf(address: string): string {
  if (isIP(address) !== 6) return address
  // The URL parser writes every spelling of an address one way, IPv4 tails included.
  const canonical = new URL(`http://[${address.split('%')[0]}]/`).hostname.slice(1, -1)
  const [head = '', tail] = canonical.split('::')
  const before = head ? head.split(':') : []
  const after = tail ? tail.split(':') : []
  const groups = [...before, ...Array<string>(8 - before.length - after.length).fill('0'), ...after].map(g => parseInt(g, 16))
  // IPv4 written as IPv6 (`::ffff:192.0.2.1`), as a dual-stack socket reports it.
  if (groups.slice(0, 5).every(g => g === 0) && groups[5] === 0xffff) {
    return [groups[6]! >> 8, groups[6]! & 255, groups[7]! >> 8, groups[7]! & 255].join('.')
  }
  return `${groups.slice(0, 4).map(g => g.toString(16)).join(':')}::/64`
}

/**
 * The address the proxies in front of us vouch for, or null when none does.
 * **The one place that decides which header to believe.** Every limiter keys on
 * its answer.
 *
 * The **last** entry of `X-Forwarded-For`: the one our own proxy added, naming
 * the address that connected to it. Anything before it is what the caller wrote.
 *
 * With `TRUST_CF_CONNECTING_IP` on, `CF-Connecting-IP` instead: behind
 * Cloudflare the last entry is Cloudflare's own address, the same for everybody.
 * Off unless switched on, because a caller who can reach the server directly can
 * write that header too: switch it on only where nothing but Cloudflare can.
 */
export function vouchedAddress(headers: Headers): string | null {
  if (currentEnv('TRUST_CF_CONNECTING_IP') === 'true') {
    const connecting = headers.get('cf-connecting-ip')?.trim() ?? ''
    if (isIP(connecting)) return connecting
  }
  const forwarded = headers.get('x-forwarded-for')?.split(',').at(-1)?.trim() ?? ''
  return isIP(forwarded) ? forwarded : null
}

/**
 * Whose network a request came from, for counting. With no address vouched for,
 * the request did not come through a proxy, so it is the other end of the socket.
 */
export function clientNetwork(c: Context): string {
  const vouched = vouchedAddress(c.req.raw.headers)
  if (vouched) return networkOf(vouched)
  const peer = (c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)?.incoming?.socket?.remoteAddress
  return peer && isIP(peer) ? networkOf(peer) : IN_PROCESS
}
