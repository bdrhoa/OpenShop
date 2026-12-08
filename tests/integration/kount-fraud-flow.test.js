// End-to-end Kount fraud screening through OpenShop's real HTTP routes.
// Synthetic data and provider doubles only: Stripe API calls are vi.fn
// doubles (Stripe's real webhook signing code is used), Kount is a fetch
// double. No network, no live payments.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import {
  createTestApp, createTestRequest, executeRequest, parseJsonResponse,
  createAdminToken, createAdminHeaders,
} from '../utils/test-helpers.js'
import { createMockEnv, createMockKV } from '../setup.js'
import {
  createKountDouble, createKountWebhookSigner, checkoutSessionFixture, expandedSession, LINE_ITEMS,
} from '../utils/fraud-doubles.js'
import { resetKountTokenCache } from '../../src/services/KountClient.js'

const stripeDoubles = vi.hoisted(() => ({
  sessions: { create: null, retrieve: null, list: null, listLineItems: null },
  refunds: { create: null, retrieve: null, list: null },
  charges: { retrieve: null },
}))

vi.mock('stripe', async (importOriginal) => {
  const actual = await importOriginal()
  const RealStripe = actual.default
  function MockStripe(key) {
    const real = new RealStripe(key)
    return {
      webhooks: real.webhooks,
      checkout: { sessions: stripeDoubles.sessions },
      refunds: stripeDoubles.refunds,
      charges: stripeDoubles.charges,
      products: { create: vi.fn(), update: vi.fn() },
      prices: { create: vi.fn(), update: vi.fn() },
      paymentIntents: { retrieve: vi.fn(), list: vi.fn() },
    }
  }
  MockStripe.createSubtleCryptoProvider = RealStripe.createSubtleCryptoProvider
  return { default: MockStripe }
})

const WHSEC = 'whsec_synthetic_test_secret'
const SESSION_ID = 'a1b2c3d4e5f60718293a4b5c6d7e8f90'

describe('Kount fraud screening (hosted Stripe Checkout, post_immediate_capture)', () => {
  let app, env, kv, kount, signer, adminToken, RealStripe, eventSeq, sessions

  async function sendStripeEvent(type, object, id = `evt_${++eventSeq}`) {
    const payload = JSON.stringify({ id, object: 'event', type, created: Math.floor(Date.now() / 1000), data: { object } })
    const header = RealStripe.webhooks.generateTestHeaderString({ payload, secret: WHSEC })
    const res = await executeRequest(app, createTestRequest('/api/stripe-webhook', {
      method: 'POST', body: payload, headers: { 'Stripe-Signature': header, 'Content-Type': 'application/json' },
    }), env)
    return { res, body: await parseJsonResponse(res) }
  }

  async function sendKountEvent(payloadObj, { timestamp = new Date().toISOString(), sign = true, tamper } = {}) {
    const bodyText = JSON.stringify(payloadObj)
    const headers = { 'Content-Type': 'application/json' }
    if (sign) {
      headers['X-Event-Timestamp'] = timestamp
      headers['X-Event-Signature'] = await signer.sign(timestamp, bodyText)
    }
    const res = await executeRequest(app, createTestRequest('/api/kount-webhook', {
      method: 'POST', body: tamper ? tamper(bodyText) : bodyText, headers,
    }), env)
    return { res, body: await parseJsonResponse(res) }
  }

  async function fulfill(orderId) {
    const res = await executeRequest(app, createTestRequest(`/api/admin/analytics/orders/${orderId}/fulfill`, {
      method: 'POST', headers: createAdminHeaders(adminToken),
    }), env)
    return { res, body: await parseJsonResponse(res) }
  }

  async function screening(orderId) {
    const res = await executeRequest(app, createTestRequest(`/api/admin/fraud/orders/${orderId}`, {
      headers: createAdminHeaders(adminToken),
    }), env)
    return parseJsonResponse(res)
  }

  /** A paid checkout whose session carries the browser DDC handoff. */
  function registerSession(id, overrides = {}) {
    const s = checkoutSessionFixture(id, { metadata: { kount_session_id: SESSION_ID, kount_ddc_status: 'collected' }, ...overrides })
    sessions.set(id, s)
    return s
  }

  beforeEach(async () => {
    ;({ default: RealStripe } = await vi.importActual('stripe'))
    resetKountTokenCache()
    eventSeq = 0
    sessions = new Map()
    app = await createTestApp()
    kv = createMockKV()
    signer = await createKountWebhookSigner()
    env = {
      ...createMockEnv(),
      TEST_KV: kv,
      STRIPE_WEBHOOK_SECRET: WHSEC,
      KOUNT_CLIENT_ID: '900900',
      KOUNT_API_KEY: 'synthetic-api-key',
      KOUNT_MAX_RETRIES: '0',
      KOUNT_WEBHOOK_PUBLIC_KEY: signer.publicKeyBase64,
    }
    adminToken = await createAdminToken(env, kv)

    stripeDoubles.sessions.create = vi.fn(async (params) => ({ id: `cs_test_${Math.random().toString(36).slice(2, 10)}`, url: 'https://checkout.stripe.com/c/pay/test', params }))
    stripeDoubles.sessions.retrieve = vi.fn(async (id) => expandedSession(sessions.get(id)))
    stripeDoubles.sessions.list = vi.fn(async () => ({ data: [] }))
    stripeDoubles.sessions.listLineItems = vi.fn(async () => LINE_ITEMS)
    stripeDoubles.refunds.create = vi.fn(async (params) => ({ id: 're_synthetic_1', status: 'pending', payment_intent: params.payment_intent, metadata: params.metadata }))
    stripeDoubles.refunds.retrieve = vi.fn(async (id) => ({ id, status: 'pending' }))
    stripeDoubles.refunds.list = vi.fn(async () => ({ data: [] }))
    stripeDoubles.charges.retrieve = vi.fn()

    kount = createKountDouble({ evaluate: 'APPROVE' })
    vi.stubGlobal('fetch', kount.fetch)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  describe('checkout DDC handoff (both checkout endpoints)', () => {
    it('single-item checkout (ProductCard Buy Now) carries the browser session ID into Stripe metadata', async () => {
      const res = await executeRequest(app, createTestRequest('/api/create-checkout-session', {
        method: 'POST', body: { priceId: 'price_mug', kountSessionId: SESSION_ID, kountDdcStatus: 'collected' },
      }), env)
      expect(res.status).toBe(200)
      const params = stripeDoubles.sessions.create.mock.calls[0][0]
      expect(params.metadata).toEqual({ kount_session_id: SESSION_ID, kount_ddc_status: 'collected' })
      // Capture behavior unchanged: no manual capture requested.
      expect(params.payment_intent_data).toBeUndefined()
      expect(params.mode).toBe('payment')
    })

    it('cart checkout (Product page Buy Now and Cart) carries the session ID', async () => {
      const res = await executeRequest(app, createTestRequest('/api/create-cart-checkout-session', {
        method: 'POST', body: { items: [{ priceId: 'price_mug', quantity: 2 }], kountSessionId: SESSION_ID, kountDdcStatus: 'timeout' },
      }), env)
      expect(res.status).toBe(200)
      const { metadata } = stripeDoubles.sessions.create.mock.calls[0][0]
      expect(metadata.kount_session_id).toBe(SESSION_ID)
      expect(metadata.kount_ddc_status).toBe('timeout')
      expect(metadata.order_type).toBe('cart_checkout')
    })

    it('records failed or missing collection explicitly without inventing an ID', async () => {
      await executeRequest(app, createTestRequest('/api/create-checkout-session', {
        method: 'POST', body: { priceId: 'price_mug', kountDdcStatus: 'failed' },
      }), env)
      await executeRequest(app, createTestRequest('/api/create-checkout-session', {
        method: 'POST', body: { priceId: 'price_mug' },
      }), env)
      await executeRequest(app, createTestRequest('/api/create-checkout-session', {
        method: 'POST', body: { priceId: 'price_mug', kountSessionId: 'not valid!' },
      }), env)
      const metas = stripeDoubles.sessions.create.mock.calls.map((c) => c[0].metadata)
      expect(metas).toEqual([
        { kount_ddc_status: 'failed' },
        { kount_ddc_status: 'missing' },
        { kount_ddc_status: 'invalid' },
      ])
    })

    it('evaluates with the same deviceSessionId the browser collected, and omits it when missing', async () => {
      registerSession('cs_test_ddc')
      await sendStripeEvent('checkout.session.completed', sessions.get('cs_test_ddc'))
      registerSession('cs_test_noddc', { metadata: { kount_ddc_status: 'failed' } })
      await sendStripeEvent('checkout.session.completed', sessions.get('cs_test_noddc'))

      expect(kount.calls.evaluate[0].deviceSessionId).toBe(SESSION_ID)
      expect(kount.calls.evaluate[0].merchantOrderId).toBe('cs_test_ddc')
      expect(kount.calls.evaluate[1]).not.toHaveProperty('deviceSessionId')
      expect((await screening('cs_test_noddc')).ddcStatus).toBe('failed')
    })

    it('exposes DDC config (client ID + TEST mode) without secrets', async () => {
      const res = await executeRequest(app, createTestRequest('/api/kount/ddc-config'), env)
      const body = await parseJsonResponse(res)
      expect(body).toEqual({ enabled: true, clientId: '900900', environment: 'TEST' })
    })
  })

  describe('fulfillment gate on the real endpoint', () => {
    it('rejects unscreened and REVIEW-held orders, then succeeds after verified reviewer approval without a second capture', async () => {
      kount = createKountDouble({ evaluate: 'REVIEW' })
      vi.stubGlobal('fetch', kount.fetch)
      registerSession('cs_test_review')

      // Unscreened: no Stripe/Kount outcome yet.
      let f = await fulfill('cs_test_review')
      expect(f.res.status).toBe(409)
      expect(f.body.reason).toBe('screening_pending')

      const { res } = await sendStripeEvent('checkout.session.completed', sessions.get('cs_test_review'))
      expect(res.status).toBe(200)

      // Captured but held for review.
      f = await fulfill('cs_test_review')
      expect(f.res.status).toBe(409)
      expect(f.body.reason).toBe('review_open')
      expect(await kv.get('order_fulfillment:cs_test_review')).toBeNull()

      // Admin view shows the hold.
      expect((await screening('cs_test_review')).label).toMatch(/review/i)

      // Unsigned reviewer approval is rejected and changes nothing.
      const unsigned = await sendKountEvent({ eventType: 'Order.StatusChange', fieldName: 'status', kountOrderId: 'KORD1', merchantOrderId: 'cs_test_review', oldValue: 'REVIEW', newValue: 'APPROVE' }, { sign: false })
      expect(unsigned.res.status).toBe(401)
      expect((await fulfill('cs_test_review')).res.status).toBe(409)

      // Verified reviewer approval releases fulfillment.
      const approve = await sendKountEvent({ eventType: 'Order.StatusChange', fieldName: 'status', kountOrderId: 'KORD1', merchantOrderId: 'cs_test_review', oldValue: 'REVIEW', newValue: 'APPROVE' })
      expect(approve.res.status).toBe(200)
      expect(approve.body.outcome).toBe('review_approved')

      f = await fulfill('cs_test_review')
      expect(f.res.status).toBe(200)
      expect(f.body.success).toBe(true)

      // No second capture/refund; CAPTURED reported to Kount once.
      expect(stripeDoubles.refunds.create).not.toHaveBeenCalled()
      expect(kount.calls.evaluate).toHaveLength(1)
      expect(kount.calls.update.map((u) => u.payload.transactions[0].transactionStatus)).toEqual(['CAPTURED'])
    })

    it('releases an APPROVE order once capture is confirmed', async () => {
      registerSession('cs_test_ok')
      await sendStripeEvent('checkout.session.completed', sessions.get('cs_test_ok'))
      const f = await fulfill('cs_test_ok')
      expect(f.res.status).toBe(200)
      const s = await screening('cs_test_ok')
      expect(s).toMatchObject({ decision: 'APPROVE', decisionSource: 'kount', paymentState: 'captured', kountOrderId: 'KORD1' })
    })

    it('does not re-evaluate or repeat effects on duplicate Stripe delivery', async () => {
      registerSession('cs_test_dup')
      await sendStripeEvent('checkout.session.completed', sessions.get('cs_test_dup'), 'evt_same')
      const second = await sendStripeEvent('checkout.session.completed', sessions.get('cs_test_dup'), 'evt_same')
      expect(second.body.outcome).toBe('duplicate')
      expect(kount.calls.evaluate).toHaveLength(1)
      expect(kount.calls.update).toHaveLength(1)
    })
  })

  describe('decline and refund', () => {
    it('refunds an initial DECLINE idempotently and keeps it blocked until Stripe confirms', async () => {
      kount = createKountDouble({ evaluate: 'DECLINE' })
      vi.stubGlobal('fetch', kount.fetch)
      registerSession('cs_test_decl')
      await sendStripeEvent('checkout.session.completed', sessions.get('cs_test_decl'))

      expect(stripeDoubles.refunds.create).toHaveBeenCalledTimes(1)
      const [params, opts] = stripeDoubles.refunds.create.mock.calls[0]
      expect(params.payment_intent).toBe('pi_cs_test_decl')
      expect(params.reason).toBeUndefined() // not "fraudulent": avoids Radar side effects on test identities
      expect(opts.idempotencyKey).toMatch(/^openshop-kount-refund-cs_test_decl-/)

      let f = await fulfill('cs_test_decl')
      expect(f.res.status).toBe(409)
      expect(f.body.reason).toBe('refund_pending')

      // Redelivery does not create a second refund.
      await sendStripeEvent('checkout.session.completed', sessions.get('cs_test_decl'))
      expect(stripeDoubles.refunds.create).toHaveBeenCalledTimes(1)

      // Unrelated refund metadata cannot complete it.
      const unrelated = await sendStripeEvent('refund.updated', { id: 're_other', object: 'refund', status: 'succeeded', payment_intent: 'pi_cs_test_decl', metadata: { openshop_order_id: 'cs_test_decl', openshop_refund_intent_id: 'forged' } })
      expect(unrelated.body.outcome).toBe('uncorrelated')
      expect((await screening('cs_test_decl')).paymentState).toBe('refund_pending')

      // Matching signed refund success confirms.
      const intentId = params.metadata.openshop_refund_intent_id
      const ok = await sendStripeEvent('refund.updated', { id: 're_synthetic_1', object: 'refund', status: 'succeeded', payment_intent: 'pi_cs_test_decl', metadata: { openshop_order_id: 'cs_test_decl', openshop_refund_intent_id: intentId } })
      expect(ok.body.outcome).toBe('applied')
      const s = await screening('cs_test_decl')
      expect(s.paymentState).toBe('refunded')
      f = await fulfill('cs_test_decl')
      expect(f.res.status).toBe(409)
      expect(f.body.reason).toBe('refunded')
    })

    it('reviewer DECLINE on a captured REVIEW order refunds; a failed refund stays unresolved', async () => {
      kount = createKountDouble({ evaluate: 'REVIEW' })
      vi.stubGlobal('fetch', kount.fetch)
      stripeDoubles.refunds.create = vi.fn(async (p) => ({ id: 're_fail', status: 'failed', failure_reason: 'expired_or_canceled_card', payment_intent: p.payment_intent, metadata: p.metadata }))
      registerSession('cs_test_rdecl')
      await sendStripeEvent('checkout.session.completed', sessions.get('cs_test_rdecl'))
      const decline = await sendKountEvent({ eventType: 'Order.StatusChange', fieldName: 'status', kountOrderId: 'KORD1', merchantOrderId: 'cs_test_rdecl', oldValue: 'REVIEW', newValue: 'DECLINE' })
      expect(decline.body.outcome).toBe('review_declined')
      expect(stripeDoubles.refunds.create).toHaveBeenCalledTimes(1)
      const s = await screening('cs_test_rdecl')
      expect(s.paymentState).toBe('refund_failed')
      expect(s.escalation).toBe('refund_failed')
      expect((await fulfill('cs_test_rdecl')).body.reason).toBe('refund_failed')
    })

    it('retains conflicting reviewer decisions and blocks fulfillment without payment effects', async () => {
      kount = createKountDouble({ evaluate: 'REVIEW' })
      vi.stubGlobal('fetch', kount.fetch)
      registerSession('cs_test_conf')
      await sendStripeEvent('checkout.session.completed', sessions.get('cs_test_conf'))
      const base = { eventType: 'Order.StatusChange', fieldName: 'status', kountOrderId: 'KORD1', merchantOrderId: 'cs_test_conf', oldValue: 'REVIEW' }
      await sendKountEvent({ ...base, id: 'k-evt-1', newValue: 'APPROVE' })
      const conflict = await sendKountEvent({ ...base, id: 'k-evt-2', newValue: 'DECLINE' })
      expect(conflict.body.outcome).toBe('conflict')
      expect((await fulfill('cs_test_conf')).body.reason).toBe('review_conflict')
      expect(stripeDoubles.refunds.create).not.toHaveBeenCalled()
      // Duplicate delivery of the same event is a no-op.
      expect((await sendKountEvent({ ...base, id: 'k-evt-2', newValue: 'DECLINE' })).body.outcome).toBe('duplicate')
    })
  })

  describe('fallback provenance', () => {
    it('applies the configured APPROVE fallback when Kount is unavailable, attributed as fallback', async () => {
      kount = createKountDouble({ evaluate: () => new Response('{}', { status: 503 }) })
      vi.stubGlobal('fetch', kount.fetch)
      registerSession('cs_test_fb')
      await sendStripeEvent('checkout.session.completed', sessions.get('cs_test_fb'))
      const s = await screening('cs_test_fb')
      expect(s).toMatchObject({ decision: 'APPROVE', decisionSource: 'fallback', fallbackReason: 'http_503', escalation: 'fallback_decision' })
      expect((await fulfill('cs_test_fb')).res.status).toBe(200)
    })

    it('a DECLINE fallback set in Developer Settings takes effect on the next evaluation and refunds', async () => {
      const put = await executeRequest(app, createTestRequest('/api/admin/developer-settings', {
        method: 'PUT', headers: createAdminHeaders(adminToken), body: { KOUNT_FALLBACK_DECISION: 'DECLINE' },
      }), env)
      expect(put.status).toBe(200)
      kount = createKountDouble({ evaluate: { order: { orderId: 'KX' } } }) // missing decision
      vi.stubGlobal('fetch', kount.fetch)
      registerSession('cs_test_fbd')
      await sendStripeEvent('checkout.session.completed', sessions.get('cs_test_fbd'))
      const s = await screening('cs_test_fbd')
      expect(s).toMatchObject({ decision: 'DECLINE', decisionSource: 'fallback', fallbackReason: 'missing_decision' })
      expect(stripeDoubles.refunds.create).toHaveBeenCalledTimes(1)
    })

    it('REVIEW never triggers fallback', async () => {
      kount = createKountDouble({ evaluate: 'REVIEW' })
      vi.stubGlobal('fetch', kount.fetch)
      registerSession('cs_test_rv')
      await sendStripeEvent('checkout.session.completed', sessions.get('cs_test_rv'))
      expect(await screening('cs_test_rv')).toMatchObject({ decision: 'REVIEW', decisionSource: 'kount' })
    })
  })

  describe('webhook verification', () => {
    const statusEvent = { eventType: 'Order.StatusChange', fieldName: 'status', kountOrderId: 'KNOPE', newValue: 'APPROVE' }

    it('rejects a Stripe event with a bad signature and a missing secret', async () => {
      const bad = await executeRequest(app, createTestRequest('/api/stripe-webhook', {
        method: 'POST', body: '{"id":"evt_x"}', headers: { 'Stripe-Signature': 't=1,v1=deadbeef' },
      }), env)
      expect(bad.status).toBe(400)
      delete env.STRIPE_WEBHOOK_SECRET
      const missing = await executeRequest(app, createTestRequest('/api/stripe-webhook', {
        method: 'POST', body: '{}', headers: { 'Stripe-Signature': 't=1,v1=x' },
      }), env)
      expect(missing.status).toBe(503)
    })

    it('distinguishes altered bytes, wrong key, stale and future timestamps', async () => {
      const altered = await sendKountEvent(statusEvent, { tamper: (t) => t.replace('APPROVE', 'DECLINE') })
      expect(altered.body.reason).toBe('signature_mismatch')

      const other = await createKountWebhookSigner()
      env.KOUNT_WEBHOOK_PUBLIC_KEY = other.publicKeyBase64
      expect((await sendKountEvent(statusEvent)).body.reason).toBe('signature_mismatch')
      env.KOUNT_WEBHOOK_PUBLIC_KEY = signer.publicKeyBase64

      const stale = await sendKountEvent(statusEvent, { timestamp: new Date(Date.now() - 46 * 60 * 1000).toISOString() })
      expect(stale.res.status).toBe(401)
      expect(stale.body.reason).toBe('timestamp_expired')
      const future = await sendKountEvent(statusEvent, { timestamp: new Date(Date.now() + 6 * 60 * 1000).toISOString() })
      expect(future.body.reason).toBe('timestamp_future')
    })

    it('accepts PEM with literal \\n escapes', async () => {
      env.KOUNT_WEBHOOK_PUBLIC_KEY = signer.pem.replace(/\n/g, '\\n')
      const res = await sendKountEvent(statusEvent)
      expect(res.res.status).toBe(202) // verified; unknown order is durably deferred
      expect(res.body.outcome).toBe('deferred')
    })

    it('treats only the exact unsigned ping as a no-op and rejects business events without a key', async () => {
      const ping = await sendKountEvent({ eventType: 'Webhook.TestPing' }, { sign: false })
      expect(ping.res.status).toBe(200)
      expect(ping.body.outcome).toBe('test_ping')
      const injected = await sendKountEvent({ eventType: 'Order.TestPingInjected', fieldName: 'status', kountOrderId: 'K', newValue: 'APPROVE' }, { sign: false })
      expect(injected.res.status).toBe(401)
      delete env.KOUNT_WEBHOOK_PUBLIC_KEY
      const noKey = await sendKountEvent(statusEvent)
      expect(noKey.res.status).toBe(503)
    })
  })

  describe('durable reporting and independent recovery', () => {
    it('keeps a failed CAPTURED report pending and confirms it from the recovery entry point', async () => {
      let fail = true
      kount = createKountDouble({ evaluate: 'APPROVE', update: () => new Response('{}', { status: fail ? 500 : 200 }) })
      vi.stubGlobal('fetch', kount.fetch)
      registerSession('cs_test_rep')
      await sendStripeEvent('checkout.session.completed', sessions.get('cs_test_rep'))
      const open = JSON.parse(await kv.get('fraud:report:cs_test_rep:CAPTURED'))
      expect(open.state).toBe('pending')

      // Fulfillment is unaffected by reporting state.
      expect((await fulfill('cs_test_rep')).res.status).toBe(200)

      fail = false
      open.nextAttemptAt = 0
      await kv.put('fraud:report:cs_test_rep:CAPTURED', JSON.stringify(open))
      const run = await executeRequest(app, createTestRequest('/api/admin/fraud/recovery', {
        method: 'POST', headers: createAdminHeaders(adminToken),
      }), env)
      const body = await parseJsonResponse(run)
      expect(body.summary.reports['cs_test_rep:CAPTURED']).toBe('confirmed')
      expect(await kv.get('fraud:report:cs_test_rep:CAPTURED')).toBeNull()
      expect(JSON.parse(await kv.get('fraud:report-done:cs_test_rep:CAPTURED')).state).toBe('confirmed')
      expect(stripeDoubles.refunds.create).not.toHaveBeenCalled()
    })

    it('defers an early reviewer callback and applies it once the order is known', async () => {
      kount = createKountDouble({ evaluate: 'REVIEW' })
      vi.stubGlobal('fetch', kount.fetch)
      const early = await sendKountEvent({ id: 'k-early', eventType: 'Order.StatusChange', fieldName: 'status', kountOrderId: 'KORD1', merchantOrderId: 'cs_test_early', newValue: 'APPROVE' })
      expect(early.res.status).toBe(202)
      registerSession('cs_test_early')
      await sendStripeEvent('checkout.session.completed', sessions.get('cs_test_early'))
      const s = await screening('cs_test_early')
      expect(s.reviewStatus).toBe('approved')
      expect((await fulfill('cs_test_early')).res.status).toBe(200)
    })
  })

  describe('settings screen', () => {
    it('shows the actual webhook URLs and validates Kount settings with ENV parity', async () => {
      const res = await executeRequest(app, createTestRequest('/api/admin/developer-settings', {
        headers: createAdminHeaders(adminToken),
      }), env)
      const body = await parseJsonResponse(res)
      expect(body.webhooks).toEqual({
        kount: 'https://test.workers.dev/api/kount-webhook',
        stripe: 'https://test.workers.dev/api/stripe-webhook',
      })
      const keys = body.fields.map((f) => f.key)
      for (const k of ['KOUNT_ENVIRONMENT', 'KOUNT_CLIENT_ID', 'KOUNT_API_KEY', 'KOUNT_MAX_RETRIES', 'KOUNT_FALLBACK_DECISION', 'KOUNT_WEBHOOK_PUBLIC_KEY', 'KOUNT_CHANNEL', 'STRIPE_WEBHOOK_SECRET']) {
        expect(keys).toContain(k)
      }
      const apiKey = body.fields.find((f) => f.key === 'KOUNT_API_KEY')
      expect(apiKey.value).toBeUndefined()
      expect(apiKey.configured).toBe(true)

      const bad = await executeRequest(app, createTestRequest('/api/admin/developer-settings', {
        method: 'PUT', headers: createAdminHeaders(adminToken), body: { KOUNT_MAX_RETRIES: '7' },
      }), env)
      expect(bad.status).toBe(400)

      env.KOUNT_ENVIRONMENT = 'UAT'
      const view = await parseJsonResponse(await executeRequest(app, createTestRequest('/api/admin/developer-settings', {
        headers: createAdminHeaders(adminToken),
      }), env))
      expect(view.fields.find((f) => f.key === 'KOUNT_ENVIRONMENT').envError).toMatch(/SANDBOX/)
    })

    it('an invalid ENV policy blocks screening instead of silently changing it', async () => {
      env.KOUNT_FALLBACK_DECISION = 'MAYBE'
      registerSession('cs_test_cfg')
      await sendStripeEvent('checkout.session.completed', sessions.get('cs_test_cfg'))
      expect((await fulfill('cs_test_cfg')).body.reason).toBe('screening_config_error')
      expect(kount.calls.evaluate).toHaveLength(0)
    })
  })
})
