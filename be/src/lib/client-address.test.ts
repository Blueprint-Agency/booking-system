import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { Hono } from 'hono'
import { withEnv } from '../test/with-env'
import { clientNetwork, networkOf, vouchedAddress } from './client-address'

/** The network a request with these headers, over a socket from `peer`, is counted under. */
async function networkFor(forwarded: string | undefined, peer?: string): Promise<string> {
  const app = new Hono().get('/', c => c.text(clientNetwork(c)))
  const env = peer ? { incoming: { socket: { remoteAddress: peer } } } : undefined
  const res = await app.request('/', { headers: forwarded ? { 'X-Forwarded-For': forwarded } : {} }, env)
  return res.text()
}

const throughCloudflare = (connecting: string) =>
  vouchedAddress(new Headers({ 'CF-Connecting-IP': connecting, 'X-Forwarded-For': '203.0.113.9' }))

describe('a request that says Cloudflare vouches for it', () => {
  test('is not believed: anyone who connects directly can say so', () => {
    assert.equal(throughCloudflare('198.51.100.4'), '203.0.113.9')
  })

  describe('where the API is only reached through Cloudflare, and says so', () => {
    withEnv({ TRUST_CF_CONNECTING_IP: 'true' })

    test('is', () => {
      assert.equal(throughCloudflare('198.51.100.4'), '198.51.100.4')
      assert.equal(throughCloudflare('nonsense'), '203.0.113.9')
    })
  })
})

describe('whose network a request came from', () => {
  test('the address our proxy added, never what the caller wrote before it', async () => {
    assert.equal(await networkFor('203.0.113.9', '172.18.0.2'), '203.0.113.9')
    assert.equal(await networkFor('1.1.1.1, 203.0.113.9', '172.18.0.2'), '203.0.113.9')
    assert.equal(await networkFor('anything at all, 203.0.113.9', '172.18.0.2'), '203.0.113.9')
  })

  test('with none, or one that is no address, the other end of the socket', async () => {
    assert.equal(await networkFor(undefined, '198.51.100.4'), '198.51.100.4')
    assert.equal(await networkFor('not-an-address', '198.51.100.4'), '198.51.100.4')
    assert.equal(await networkFor('203.0.113.9, ', '198.51.100.4'), '198.51.100.4')
    assert.notEqual(await networkFor(undefined, '198.51.100.4'), await networkFor(undefined, '198.51.100.5'))
  })

  test('a request made inside the process has a key no caller can have', async () => {
    assert.equal(await networkFor(undefined), 'in-process')
  })

  test('an IPv6 subscriber is one caller, whichever of their addresses they use', () => {
    assert.equal(networkOf('2001:db8:1:2::1'), networkOf('2001:0DB8:0001:0002:ffff:ffff:ffff:ffff'))
    assert.notEqual(networkOf('2001:db8:1:2::1'), networkOf('2001:db8:1:3::1'))
    assert.equal(networkOf('::1'), '0:0:0:0::/64')
  })

  test('an IPv4 address written as IPv6 is the same caller', () => {
    assert.equal(networkOf('::ffff:203.0.113.9'), '203.0.113.9')
    assert.equal(networkOf('::ffff:cb00:7109'), '203.0.113.9')
  })
})
