import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Stripe from 'stripe'
import app, { FraudOrders } from '../../src/worker.js'
import { createMockEnv } from '../setup.js'
import { createAdminToken } from '../utils/test-helpers.js'

const stripe = vi.hoisted(() => ({
  checkout: { sessions: { create: vi.fn(), retrieve: vi.fn(), list: vi.fn(), listLineItems: vi.fn() } },
  refunds: { create: vi.fn(), retrieve: vi.fn(), list: vi.fn() },
  charges: { retrieve: vi.fn() },
}))

vi.mock('stripe', async importOriginal => {
  const { default: Stripe } = await importOriginal()
  return { default: Object.assign(vi.fn(() => stripe), {
    webhooks: Stripe.webhooks,
    createSubtleCryptoProvider: Stripe.createSubtleCryptoProvider,
  }) }
})

function durableStorage() {
  const entries = new Map()
  let alarm = null
  return {
    getAlarm: async () => alarm,
    setAlarm: async value => { alarm = value },
    deleteAlarm: async () => { alarm = null },
    get: async key => structuredClone(entries.get(key)),
    put: async (key, value) => {
      for (const [name, data] of typeof key === 'string' ? [[key, value]] : Object.entries(key)) {
        entries.set(name, structuredClone(data))
      }
    },
    delete: async key => entries.delete(key),
    list: async ({ prefix }) => new Map([...entries].filter(([key]) => key.startsWith(prefix))),
  }
}

let env, adminToken, object, state, keys, session, evaluateAs, requests, evaluationFailure, patchFailure, patchReply
const stripeSecret = 'whsec_synthetic'
const checkout = '/api/create-checkout-session'
const cart = '/api/create-cart-checkout-session'
const orders = '/api/admin/analytics/orders'
const id = 'cs_synthetic'
const deviceId = '89abcdef0123456789abcdef01234567'
const intent = 'pi_synthetic'
const refundKey = `openshop-kount-decline:${id}`

function call(path, method = 'GET', body, headers = {}) {
  return app.request(path, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  }, env)
}

function admin(path, method = 'GET', body) {
  return call(path, method, body, { 'X-Admin-Token': adminToken })
}

function fulfill() {
  return admin(`${orders}/${id}/fulfill`, 'POST')
}

function stripeEvent(type, data, eventId = 'evt_synthetic', tamper = false) {
  const payload = JSON.stringify({ id: eventId, type, data: { object: data } })
  const signature = Stripe.webhooks.generateTestHeaderString({ payload, secret: stripeSecret })
  return call('/api/stripe-webhook', 'POST', payload + (tamper ? ' ' : ''), { 'Stripe-Signature': signature })
}

async function reviewer(decision, { tamper = false, age = 0, merchantOrderId = id } = {}) {
  const timestamp = new Date(Date.now() - age).toISOString()
  const payload = JSON.stringify({
    eventId: `synthetic-review-${decision}-${merchantOrderId}`, eventType: 'Order.Update', fieldName: 'status',
    oldValue: 'REVIEW', newValue: decision, kountOrderId: 'ko_synthetic', merchantOrderId,
  })
  const signature = await crypto.subtle.sign(
    { name: 'RSA-PSS', saltLength: 32 }, keys.privateKey, new TextEncoder().encode(timestamp + payload),
  )
  return call('/api/kount-webhook', 'POST', payload + (tamper ? ' ' : ''), {
    'X-Event-Signature': Buffer.from(signature).toString('base64'),
    'X-Event-Timestamp': timestamp,
  })
}

function payment(status) {
  return {
    id: 're_synthetic', payment_intent: intent, status,
    metadata: { openshop_order_id: id, openshop_refund_key: refundKey },
  }
}

async function createAndCapture(path = checkout, body = { priceId: 'price_1' }) {
  const response = await call(path, 'POST', { ...body, kountSessionId: deviceId, kountDdcStatus: 'collected' })
  expect(response.status).toBe(200)
  session.metadata = stripe.checkout.sessions.create.mock.lastCall[0].metadata
  const webhook = await stripeEvent('checkout.session.completed', session)
  expect(webhook.status).toBe(200)
}

beforeEach(async () => {
  vi.clearAllMocks()
  env = {
    ...createMockEnv(),
    KOUNT_ENABLED: 'true', KOUNT_API_KEY: 'synthetic_key', KOUNT_CLIENT_ID: 'synthetic_client',
    KOUNT_MAX_RETRIES: '0', STRIPE_WEBHOOK_SECRET: stripeSecret,
  }
  if (!keys) keys = await crypto.subtle.generateKey({
    name: 'RSA-PSS', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256',
  }, true, ['sign', 'verify'])
  env.KOUNT_WEBHOOK_PUBLIC_KEY = Buffer.from(await crypto.subtle.exportKey('spki', keys.publicKey)).toString('base64')
  state = { storage: durableStorage() }
  object = new FraudOrders(state, env)
  env.FRAUD_ORDERS = {
    idFromName: name => name,
    get: () => ({ fetch: (url, init) => object.fetch(new Request(url, init)) }),
  }
  adminToken = await createAdminToken(env, env.TEST_KV)
  session = {
    id, payment_status: 'paid', status: 'complete', amount_total: 1000, currency: 'usd',
    metadata: { openshop_fraud: 'kount', openshop_fraud_site: new URL(env.SITE_URL).origin }, shipping_details: { name: 'Synthetic Buyer' },
    payment_intent: {
      id: intent, status: 'succeeded',
      latest_charge: { id: 'ch_synthetic', captured: true, amount_captured: 1000, payment_method_details: { card: { last4: '4321' } } },
    },
  }
  stripe.checkout.sessions.retrieve.mockImplementation(async () => session)
  stripe.checkout.sessions.create.mockResolvedValue({ id, url: 'https://checkout.example.test/synthetic' })
  stripe.checkout.sessions.list.mockResolvedValue({ data: [session] })
  stripe.checkout.sessions.listLineItems.mockResolvedValue({ data: [] })
  stripe.refunds.create.mockImplementation(async () => payment('pending'))
  stripe.refunds.retrieve.mockImplementation(async () => payment('pending'))
  evaluateAs = 'REVIEW'
  evaluationFailure = null
  patchFailure = null
  patchReply = () => new Response(null, { status: 200 })
  requests = []
  vi.stubGlobal('fetch', vi.fn(async (url, options) => {
    const parsed = new URL(url)
    expect(['login-uat.equifax.com', 'api-sandbox.kount.com']).toContain(parsed.hostname)
    const payload = options.body ? JSON.parse(options.body) : undefined
    requests.push({ url: parsed, method: options.method, payload, authorization: options.headers.Authorization })
    if (parsed.pathname === '/as/token') {
      return Response.json({ access_token: 'synthetic_token', expires_in: 3600 })
    }
    if (parsed.searchParams.get('riskInquiry') === 'true' && evaluationFailure) {
      if (evaluationFailure === 'response_lost') throw new TypeError('Evaluation response lost')
      return Response.json({}, { status: evaluationFailure })
    }
    if (options.method === 'PATCH' && patchFailure) return Response.json({}, { status: patchFailure })
    if (options.method === 'PATCH') return patchReply(payload)
    return Response.json({ order: {
      orderId: 'ko_synthetic', merchantOrderId: payload.merchantOrderId,
      riskInquiry: [{ decision: evaluateAs }], transactions: [{ transactionId: 'kt_synthetic', merchantTransactionId: intent }],
    } })
  }))
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('Hosted Checkout fraud integration', () => {
  it('rejects an unscreened order and REVIEW at the real fulfillment endpoint, then fulfills after verified approval', async () => {
    expect(await (await fulfill()).json()).toMatchObject({ error: 'screening_pending' })
    expect((await stripeEvent('checkout.session.completed', session, 'evt_bad', true)).status).toBe(400)
    await createAndCapture()
    expect((await fulfill()).status).toBe(409)
    await object.alarm()
    const [order] = (await (await admin(orders)).json()).orders
    expect(order).toMatchObject({
      fulfillmentEligibility: { eligible: false, reason: 'review' },
      screening: { paymentState: 'captured', decision: 'REVIEW', reporting: { CAPTURED: 'confirmed' } },
    })
    expect((await fulfill()).status).toBe(409)
    expect((await reviewer('APPROVE', { tamper: true })).status).toBe(401)
    expect((await reviewer('APPROVE', { age: 46 * 60000 })).status).toBe(401)
    expect((await reviewer('APPROVE', { merchantOrderId: 'cs_other' })).status).toBe(409)
    expect((await reviewer('APPROVE')).status).toBe(200)
    expect(await (await reviewer('APPROVE')).json()).toMatchObject({ duplicate: true })
    const response = await fulfill()
    expect(response.status).toBe(200)
    const first = await response.json()
    expect(first.fulfillment.fulfilled).toBe(true)
    expect(await (await fulfill()).json()).toEqual(first)
    expect(stripe.refunds.create).not.toHaveBeenCalled()
    const evaluation = requests.find(request => request.url.searchParams.get('riskInquiry') === 'true')
    expect(evaluation.payload).toMatchObject({
      merchantOrderId: id, deviceSessionId: deviceId,
      transactions: [{ merchantTransactionId: intent, payment: { type: 'CREDIT_CARD', last4: '4321' }, authorizationStatus: { authResult: 'APPROVED' } }],
    })
    expect(evaluation.payload.transactions[0].payment).not.toHaveProperty('paymentToken')
    expect(await (await stripeEvent('checkout.session.completed', session)).json()).toMatchObject({ duplicate: true })
  })

  it('acknowledges an unsigned Portal Test Ping without a public key', async () => {
    delete env.KOUNT_WEBHOOK_PUBLIC_KEY
    const response = await call('/api/kount-webhook', 'POST', { eventType: 'Webhook.TestPing' })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ received: true, outcome: 'test_ping' })
    expect(requests).toHaveLength(0)
  })

  it('keeps Portal Test Ping separate from signed order changes', async () => {
    await createAndCapture()
    await object.alarm()
    const webhook = '/api/kount-webhook'
    const ping = { eventType: 'Webhook.TestPing', eventId: 'synthetic-review-APPROVE-' + id }
    const change = { eventType: 'Order.StatusChange', fieldName: 'status', newValue: 'APPROVE',
      kountOrderId: 'ko_synthetic', merchantOrderId: id }
    expect((await call(webhook, 'POST', ping)).status).toBe(200)
    for (const spoof of [change, { ...change, eventType: 'Order.TestPingInjected' },
      { ...change, eventType: 'Webhook.TestPing' }]) {
      expect((await call(webhook, 'POST', spoof)).status).toBe(401)
    }
    expect((await call(webhook, 'POST', ping, { 'X-Event-Signature': 'invalid' })).status).toBe(401)
    expect((await fulfill()).status).toBe(409)
    expect((await reviewer('APPROVE')).status).toBe(200)
    expect((await fulfill()).status).toBe(200)
    expect(stripe.refunds.create).not.toHaveBeenCalled()
  })

  it('screens only marked checkout sessions owned by this storefront in a shared Stripe account', async () => {
    const starts = await call(checkout, 'POST', { priceId: 'price_1' })
    expect(starts.status).toBe(200)
    const checkoutRequest = stripe.checkout.sessions.create.mock.lastCall[0]
    const site = new URL(env.SITE_URL).origin
    expect(checkoutRequest.metadata.openshop_fraud_site).toBe(site)
    expect(checkoutRequest.payment_intent_data.metadata.openshop_fraud_site).toBe(site)

    const unrelated = [
      { ...session, id: 'cs_legacy', metadata: {}, success_url: site + '/success' },
      { ...session, id: 'cs_foreign', metadata: { ...checkoutRequest.metadata, openshop_fraud_site: 'https://other.example.test' } },
    ]
    for (const item of unrelated) {
      const response = await stripeEvent('checkout.session.completed', item, 'evt_' + item.id)
      expect(response.status).toBe(200)
    }
    await object.alarm()
    expect(requests).toHaveLength(0)
    expect(await (await admin('/api/admin/analytics/fraud-orders/cs_legacy')).status).toBe(404)
    expect(await (await admin('/api/admin/analytics/fraud-orders/cs_foreign')).status).toBe(404)

    session.metadata = checkoutRequest.metadata
    expect((await stripeEvent('checkout.session.completed', session, 'evt_owned')).status).toBe(200)
    await object.alarm()
    expect(requests.filter(r => r.url.searchParams.get('riskInquiry') === 'true')).toHaveLength(1)
  })

  it('holds a captured order with an ambiguous Kount POST, even with APPROVE fallback configured', async () => {
    evaluationFailure = 'response_lost'
    await createAndCapture()
    await object.alarm()
    expect((await fulfill()).status).toBe(409)
    const order = await (await admin('/api/admin/analytics/fraud-orders/' + id)).json()
    expect(order).toMatchObject({ evaluationOutcome: 'unknown', paymentState: 'captured' })
    expect(stripe.refunds.create).not.toHaveBeenCalled()
    expect(requests.filter(r => r.url.searchParams.get('riskInquiry') === 'true')).toHaveLength(1)
  })

  it.each([
    [undefined, 'APPROVE', 'captured', 200, 0],
    ['DECLINE', 'DECLINE', 'refund_pending', 409, 1],
  ])('applies the configured fallback after a returned 503 and zero retries (%s)', async (fallback, decision, paymentState, http, refunds) => {
    if (fallback) env.KOUNT_FALLBACK_DECISION = fallback
    evaluationFailure = 503
    await createAndCapture()
    await object.alarm()
    expect((await fulfill()).status).toBe(http)
    const order = await (await admin('/api/admin/analytics/fraud-orders/' + id)).json()
    expect(order).toMatchObject({
      decision, decisionSource: 'fallback', fallbackReason: 'http_503', evaluationAttempts: 1, paymentState,
    })
    expect(stripe.refunds.create).toHaveBeenCalledTimes(refunds)
  })

  it('releases an initial APPROVE after capture and retains the cart checkout mode and metadata', async () => {
    evaluateAs = 'APPROVE'
    await createAndCapture(cart, { items: [{ stripePriceId: 'price_1', quantity: 2 }] })
    expect(stripe.checkout.sessions.create.mock.lastCall[0]).toMatchObject({
      mode: 'payment', payment_method_types: ['card'], line_items: [{ price: 'price_1', quantity: 2 }],
      metadata: { order_type: 'cart_checkout', kount_session_id: deviceId },
      payment_intent_data: { metadata: { kount_session_id: deviceId } },
    })
    expect((await fulfill()).status).toBe(409)
    await object.alarm()
    expect((await fulfill()).status).toBe(200)
  })

  it.each(['initial', 'reviewer'])('keeps a %s decline held through pending and failed refunds and reports only confirmed outcomes', async (path) => {
    evaluateAs = path === 'initial' ? 'DECLINE' : 'REVIEW'
    await createAndCapture()
    await object.alarm()
    if (path === 'reviewer') {
      await reviewer('DECLINED')
      await reviewer('DECLINED')
      await object.alarm()
    }
    expect(stripe.refunds.create).toHaveBeenCalledTimes(1)
    expect(stripe.refunds.create.mock.lastCall[1]).toEqual({ idempotencyKey: refundKey })
    expect(await (await fulfill()).json()).toMatchObject({ error: 'refund_pending' })
    expect(requests.some(r => r.payload?.transactions?.[0]?.transactionStatus === 'REFUNDED')).toBe(false)
    await stripeEvent('refund.failed', payment('failed'), 'evt_failed')
    await object.alarm()
    expect(await (await fulfill()).json()).toMatchObject({ error: 'refund_failed' })
    await stripeEvent('refund.updated', payment('succeeded'), 'evt_succeeded')
    await object.alarm()
    await stripeEvent('refund.updated', payment('pending'), 'evt_old')
    await object.alarm()
    expect(await (await fulfill()).json()).toMatchObject({ error: 'refunded' })
    expect(stripe.refunds.create).toHaveBeenCalledTimes(1)
    expect(requests.filter(r => r.method === 'PATCH').map(r => r.payload.transactions[0].transactionStatus))
      .toEqual(['CAPTURED', 'REFUND_FAILED', 'REFUNDED'])
  })

  it.each([
    ['empty 200', () => new Response(null, { status: 200 }), 'confirmed', null],
    ['200 with optional order IDs', payload => Response.json({ orderId: 'ko_synthetic', merchantOrderId: payload.merchantOrderId }), 'confirmed', null],
    ['200 with an empty errors object', () => Response.json({ errors: {} }), 'confirmed', null],
    ['200 with a rejection', () => Response.json({ errors: { update: 'synthetic rejection' } }), 'rejected', 'provider_rejected'],
    ['200 with malformed JSON', () => new Response('{'), 'pending', 'invalid_response'],
    ['200 with an unrelated order ID', () => Response.json({ orderId: 'other_order' }), 'pending', 'unconfirmed_acknowledgment'],
  ])('tracks PATCH acknowledgment for %s', async (_label, reply, expected, reason) => {
    evaluateAs = 'APPROVE'
    patchReply = reply
    await createAndCapture()
    await object.alarm()
    const order = await (await admin('/api/admin/analytics/fraud-orders/' + id)).json()
    expect(order.reporting.CAPTURED.state).toBe(expected)
    expect(order.reporting.CAPTURED.reason ?? null).toBe(reason)
    expect(requests.filter(r => r.method === 'PATCH')).toHaveLength(1)
    expect(stripe.refunds.create).not.toHaveBeenCalled()
  })

  it('recovers reporting from a persisted alarm after recreating the processing instance', async () => {
    evaluateAs = 'APPROVE'
    patchFailure = 503
    await createAndCapture()
    await object.alarm()
    expect((await fulfill()).status).toBe(200)
    const scheduled = await state.storage.getAlarm()
    expect(scheduled).toBeGreaterThan(Date.now())
    vi.setSystemTime(scheduled + 1000)
    object = new FraudOrders(state, env)
    patchFailure = null
    await object.alarm()
    expect(requests.filter(r => r.url.search === '?riskInquiry=true')).toHaveLength(1)
    expect(requests.filter(r => r.method === 'PATCH')).toHaveLength(2)
    expect(await state.storage.getAlarm()).toBe(null)
    const order = await (await admin('/api/admin/analytics/fraud-orders/' + id)).json()
    expect(order.reporting.CAPTURED.state).toBe('confirmed')
  })

  it('uses attributed evaluation fallback and records missing collection without inventing an ID', async () => {
    evaluationFailure = 422
    env.KOUNT_FALLBACK_DECISION = 'DECLINE'
    const response = await call(checkout, 'POST', { priceId: 'price_1', kountDdcStatus: 'failed', kountSessionId: deviceId })
    expect(response.status).toBe(200)
    session.metadata = stripe.checkout.sessions.create.mock.lastCall[0].metadata
    await stripeEvent('checkout.session.completed', session)
    await object.alarm()
    const [evaluation, dataOnly] = requests.filter(r => r.url.pathname === '/commerce/v2/orders')
    expect(evaluation.payload).not.toHaveProperty('deviceSessionId')
    expect(dataOnly.url.search).toBe('?riskInquiry=false')
    const [order] = (await (await admin(orders)).json()).orders
    expect(order.screening).toMatchObject({
      decision: 'DECLINE', decisionSource: 'fallback', fallbackReason: 'http_422', ddcStatus: 'failed',
    })
  })

  it('keeps an SDK collection skip distinguishable from failure in Stripe metadata', async () => {
    const response = await call(checkout, 'POST', {
      priceId: 'price_1', kountDdcStatus: 'skipped', kountSessionId: deviceId,
    })
    expect(response.status).toBe(200)
    const request = stripe.checkout.sessions.create.mock.lastCall[0]
    expect(request.metadata.kount_ddc_status).toBe('skipped')
    expect(request.metadata).not.toHaveProperty('kount_session_id')
    expect(request.payment_intent_data.metadata.kount_ddc_status).toBe('skipped')
  })

  it('passes a previously collected session ID through Cart, Stripe, and evaluation', async () => {
    const response = await call(cart, 'POST', {
      items: [{ stripePriceId: 'price_1', quantity: 1 }],
      kountDdcStatus: 'reused', kountSessionId: deviceId,
    })
    expect(response.status).toBe(200)
    const request = stripe.checkout.sessions.create.mock.lastCall[0]
    expect(request.metadata).toMatchObject({ kount_ddc_status: 'reused', kount_session_id: deviceId })
    expect(request.payment_intent_data.metadata.kount_session_id).toBe(deviceId)
    session.metadata = request.metadata
    expect((await stripeEvent('checkout.session.completed', session)).status).toBe(200)
    await object.alarm()
    const evaluation = requests.find(item => item.url.searchParams.get('riskInquiry') === 'true')
    expect(evaluation.payload.deviceSessionId).toBe(deviceId)
  })

  it('defaults to screening for a store with Kount credentials', async () => {
    delete env.KOUNT_ENABLED
    const config = await (await call('/api/kount/ddc-config')).json()
    expect(config).toMatchObject({ enabled: true, clientId: env.KOUNT_CLIENT_ID })
    const settings = await (await admin('/api/admin/developer-settings')).json()
    expect(settings.fields.find(field => field.key === 'KOUNT_ENABLED')).toMatchObject({ value: 'true', source: 'default' })
    await createAndCapture()
    await object.alarm()
    expect(requests.filter(r => r.url.searchParams.get('riskInquiry') === 'true')).toHaveLength(1)
  })

  it('preserves checkout in a store without Kount credentials', async () => {
    delete env.KOUNT_ENABLED
    delete env.KOUNT_API_KEY
    delete env.KOUNT_CLIENT_ID
    delete env.STRIPE_WEBHOOK_SECRET
    const config = await (await call('/api/kount/ddc-config')).json()
    expect(config).toMatchObject({ enabled: false, clientId: '' })
    expect((await call(checkout, 'POST', { priceId: 'price_1' })).status).toBe(200)
    expect(stripe.checkout.sessions.create.mock.lastCall[0]).not.toHaveProperty('payment_intent_data')
  })

  it('preserves ordinary checkout and requires a paid Stripe session for fulfillment when disabled', async () => {
    env.KOUNT_ENABLED = 'false'
    session.metadata = {}
    const response = await call(checkout, 'POST', { priceId: 'price_1' })
    expect(await response.json()).toEqual({ sessionId: id, url: 'https://checkout.example.test/synthetic' })
    expect(stripe.checkout.sessions.create.mock.lastCall[0]).not.toHaveProperty('payment_intent_data')
    session.payment_status = 'unpaid'
    expect((await fulfill()).status).toBe(409)
    session.payment_status = 'paid'
    expect((await fulfill()).status).toBe(200)
    expect(requests).toEqual([])
  })
})
