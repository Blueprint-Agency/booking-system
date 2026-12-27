// Stripe stand-in for a load test: answers the calls a checkout makes, after a
// delay like a real one. A session reads back as paid as soon as it is retrieved.
// Stripe asks for this instead of load on its sandbox.
import { randomBytes } from 'node:crypto'
import http from 'node:http'

const LATENCY = Number(process.env.STUB_LATENCY_MS ?? 400)
const sessions = new Map()
const id = prefix => `${prefix}_stub_${randomBytes(12).toString('hex')}`

/** `line_items[0][quantity]=1` → `{ line_items: { 0: { quantity: '1' } } }` */
function nested(params) {
  const out = {}
  for (const [key, value] of params) {
    const parts = key.replace(/\]/g, '').split('[')
    const last = parts.pop()
    let node = out
    for (const part of parts) node = node[part] ??= {}
    node[last] = value
  }
  return out
}

function openSession(form) {
  const session = {
    id: id('cs_test'), object: 'checkout.session', mode: 'payment', status: 'open', payment_status: 'unpaid',
    amount_total: Object.values(form.line_items ?? {}).reduce((sum, l) => sum + Number(l.price_data?.unit_amount ?? 0) * Number(l.quantity ?? 1), 0),
    currency: 'sgd', customer: form.customer ?? null, customer_email: form.customer_email ?? null,
    metadata: form.metadata ?? {}, payment_intent: null, success_url: form.success_url, cancel_url: form.cancel_url,
    expires_at: Math.floor(Date.now() / 1000) + 86400,
  }
  session.url = `https://checkout.stripe.com/c/pay/${session.id}`
  sessions.set(session.id, session)
  return session
}

function answer(route, form) {
  const list = url => ({ object: 'list', data: [], has_more: false, url })
  if (route === 'GET /v1/account') return { id: 'acct_stripe_stub', object: 'account' }
  if (route === 'GET /v1/webhook_endpoints') return list('/v1/webhook_endpoints')
  if (route === 'POST /v1/webhook_endpoints')
    return { id: id('we'), object: 'webhook_endpoint', url: form.url, enabled_events: Object.values(form.enabled_events ?? {}), metadata: form.metadata ?? {}, secret: id('whsec') }
  if (route === 'GET /v1/payment_methods') return list('/v1/payment_methods')
  if (route === 'POST /v1/customers') return { id: id('cus'), object: 'customer', email: form.email ?? null, metadata: form.metadata ?? {} }
  if (route === 'POST /v1/checkout/sessions') return openSession(form)

  const customer = route.match(/^POST \/v1\/customers\/([^/]+)$/)
  if (customer) return { id: customer[1], object: 'customer' }

  const paid = sessions.get(route.match(/^GET \/v1\/checkout\/sessions\/([^/]+)$/)?.[1])
  if (paid) return Object.assign(paid, { status: 'complete', payment_status: 'paid', payment_intent: paid.payment_intent ?? id('pi') })

  const expired = sessions.get(route.match(/^POST \/v1\/checkout\/sessions\/([^/]+)\/expire$/)?.[1])
  if (expired) return Object.assign(expired, { status: 'expired' })

  const intent = route.match(/^GET \/v1\/payment_intents\/([^/]+)$/)?.[1]
  const of = intent && [...sessions.values()].find(s => s.payment_intent === intent)
  if (of)
    return {
      id: intent, object: 'payment_intent', amount: of.amount_total, currency: of.currency, status: 'succeeded',
      metadata: of.metadata, latest_charge: { id: id('ch'), object: 'charge', receipt_url: null },
    }
  return null
}

http
  .createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    const route = `${req.method} ${new URL(req.url, 'http://stub').pathname}`
    const found = answer(route, nested(new URLSearchParams(body)))
    if (!found) console.error(`not played: ${route}`)
    const text = JSON.stringify(found ?? { error: { type: 'invalid_request_error', message: `stub does not play ${route}` } })
    setTimeout(() => {
      res.writeHead(found ? 200 : 404, { 'Content-Type': 'application/json' })
      res.end(text)
    }, LATENCY * (0.75 + Math.random() * 0.5))
  })
  .listen(12111, '0.0.0.0', () => console.log(`stub up, latency ~${LATENCY}ms`))
