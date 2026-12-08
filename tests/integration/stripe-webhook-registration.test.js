// "Register Stripe webhook" (Developer settings) through the real admin route.
// Stripe's webhook-endpoint API is a vi.fn double; Stripe's real signing code
// proves the stored secret verifies deliveries. No network.
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import {
  createTestApp, createTestRequest, executeRequest, parseJsonResponse, createAdminToken, createAdminHeaders,
} from '../utils/test-helpers.js'
import { createMockEnv, createMockKV } from '../setup.js'
import { STRIPE_WEBHOOK_EVENTS } from '../../src/config/kount.js'
import { KV_KEYS } from '../../src/config/index.js'

const endpoints = vi.hoisted(() => ({ store: [], seq: 0, failCreate: false }))
const webhookEndpointsDouble = vi.hoisted(() => ({
  list: null, create: null, update: null, del: null,
}))

vi.mock('stripe', async (importOriginal) => {
  const actual = await importOriginal()
  const RealStripe = actual.default
  function MockStripe(key) {
    const real = new RealStripe(key)
    return {
      webhooks: real.webhooks,
      webhookEndpoints: webhookEndpointsDouble,
      checkout: { sessions: { create: vi.fn(), retrieve: vi.fn(), list: vi.fn(async () => ({ data: [] })) } },
      products: { create: vi.fn(), update: vi.fn() },
      prices: { create: vi.fn(), update: vi.fn() },
      paymentIntents: { retrieve: vi.fn(), list: vi.fn() },
    }
  }
  MockStripe.createSubtleCryptoProvider = RealStripe.createSubtleCryptoProvider
  MockStripe.API_VERSION = RealStripe.API_VERSION
  return { default: MockStripe }
})

const SITE = 'https://shop.example.com'
const HOOK_URL = `${SITE}/api/stripe-webhook`

describe('Register Stripe webhook (Developer settings)', () => {
  let app, env, kv, token, RealStripe

  async function register(body = {}) {
    const res = await executeRequest(app, createTestRequest('/api/admin/developer-settings/stripe-webhook', {
      method: 'POST', headers: createAdminHeaders(token), body,
    }), env)
    return { res, body: await parseJsonResponse(res) }
  }

  async function storedSettings() {
    return JSON.parse((await kv.get(KV_KEYS.DEVELOPER_SETTINGS)) || '{}')
  }

  async function deliver(secret) {
    const payload = JSON.stringify({ id: 'evt_reg_1', object: 'event', type: 'customer.created', data: { object: {} } })
    const header = RealStripe.webhooks.generateTestHeaderString({ payload, secret })
    return executeRequest(app, createTestRequest('/api/stripe-webhook', {
      method: 'POST', body: payload, headers: { 'Stripe-Signature': header, 'Content-Type': 'application/json' },
    }), env)
  }

  beforeEach(async () => {
    ;({ default: RealStripe } = await vi.importActual('stripe'))
    endpoints.store = []
    endpoints.seq = 0
    webhookEndpointsDouble.list = vi.fn(() => ({ autoPagingToArray: async () => endpoints.store.map((e) => ({ ...e })) }))
    webhookEndpointsDouble.create = vi.fn(async (params) => {
      const ep = { id: `we_${++endpoints.seq}`, livemode: false, status: 'enabled', ...params, secret: `whsec_synthetic_${endpoints.seq}` }
      endpoints.store.push({ ...ep, secret: undefined })
      return ep
    })
    webhookEndpointsDouble.update = vi.fn(async (id, params) => {
      const ep = endpoints.store.find((e) => e.id === id)
      Object.assign(ep, params)
      return { ...ep }
    })
    webhookEndpointsDouble.del = vi.fn(async (id) => {
      endpoints.store = endpoints.store.filter((e) => e.id !== id)
      return { id, deleted: true }
    })

    app = await createTestApp()
    kv = createMockKV()
    env = { ...createMockEnv(), TEST_KV: kv, SITE_URL: SITE, STRIPE_SECRET_KEY: 'sk_test_synthetic_registration' }
    token = await createAdminToken(env, kv)
  })

  it('creates the endpoint with the handled events and stores the secret server-side only', async () => {
    const { res, body } = await register()
    expect(res.status).toBe(200)
    expect(body.registration).toMatchObject({ status: 'created', endpointId: 'we_1', url: HOOK_URL, livemode: false })
    expect(JSON.stringify(body)).not.toContain('whsec_')

    const params = webhookEndpointsDouble.create.mock.calls[0][0]
    expect(params.url).toBe(HOOK_URL)
    expect(params.enabled_events).toEqual([...STRIPE_WEBHOOK_EVENTS])
    expect(params.metadata).toMatchObject({ openshop_managed: 'true' })
    expect(params.api_version).toBe(RealStripe.API_VERSION)

    expect((await storedSettings()).STRIPE_WEBHOOK_SECRET).toBe('whsec_synthetic_1')
    expect(body.fields.find((f) => f.key === 'STRIPE_WEBHOOK_SECRET')).toMatchObject({ configured: true, source: 'settings' })
  })

  it('makes /api/stripe-webhook accept deliveries signed with the stored secret', async () => {
    expect((await deliver('whsec_synthetic_1')).status).toBe(503) // not configured yet
    await register()
    expect((await deliver('whsec_synthetic_1')).status).toBe(200)
    expect((await deliver('whsec_wrong')).status).toBe(400)
  })

  it('a second click repairs the existing endpoint instead of creating another', async () => {
    await register()
    endpoints.store[0].enabled_events = ['checkout.session.completed']
    endpoints.store[0].disabled = true
    const { body } = await register()
    expect(body.registration.status).toBe('updated')
    expect(webhookEndpointsDouble.create).toHaveBeenCalledTimes(1)
    expect(endpoints.store).toHaveLength(1)
    expect(endpoints.store[0]).toMatchObject({ enabled_events: [...STRIPE_WEBHOOK_EVENTS], disabled: false })
    expect((await storedSettings()).STRIPE_WEBHOOK_SECRET).toBe('whsec_synthetic_1')
  })

  it('replaces an OpenShop endpoint whose secret was lost, and reports endpoints it did not create', async () => {
    endpoints.store.push(
      { id: 'we_old', url: HOOK_URL, metadata: { openshop_managed: 'true' } },
      { id: 'we_manual', url: HOOK_URL, metadata: {} },
      { id: 'we_elsewhere', url: 'https://other.example.com/hook', metadata: { openshop_managed: 'true' } },
    )
    const { body } = await register()
    expect(body.registration).toMatchObject({ status: 'created', removedEndpointIds: ['we_old'], otherEndpointIds: ['we_manual'] })
    expect(endpoints.store.map((e) => e.id).sort()).toEqual(['we_1', 'we_elsewhere', 'we_manual'])
  })

  it('rotate creates a new endpoint and secret and removes the old OpenShop one', async () => {
    await register()
    const { body } = await register({ rotate: true })
    expect(body.registration).toMatchObject({ status: 'created', endpointId: 'we_2', removedEndpointIds: ['we_1'] })
    expect((await storedSettings()).STRIPE_WEBHOOK_SECRET).toBe('whsec_synthetic_2')
  })

  it('refuses without a Stripe key or a public https URL, creating nothing', async () => {
    env.STRIPE_SECRET_KEY = ''
    expect((await register()).res.status).toBe(400)
    env.STRIPE_SECRET_KEY = 'sk_test_synthetic_registration'
    env.SITE_URL = 'http://localhost:8787'
    const { res, body } = await register()
    expect(res.status).toBe(400)
    expect(body.error).toMatch(/public https/)
    expect(webhookEndpointsDouble.create).not.toHaveBeenCalled()
  })

  it('deletes the new endpoint if its secret cannot be saved', async () => {
    const put = kv.put
    kv.put = vi.fn(async (key, value, opts) => {
      if (key === KV_KEYS.DEVELOPER_SETTINGS) throw new Error('KV unavailable')
      return put(key, value, opts)
    })
    const { res } = await register()
    expect(res.status).toBe(500)
    expect(webhookEndpointsDouble.del).toHaveBeenCalledWith('we_1')
    expect(endpoints.store).toHaveLength(0)
  })

  it('requires admin authentication', async () => {
    const res = await executeRequest(app, createTestRequest('/api/admin/developer-settings/stripe-webhook', { method: 'POST' }), env)
    expect(res.status).toBe(401)
    expect(webhookEndpointsDouble.create).not.toHaveBeenCalled()
  })

  it('subscribes exactly the events the Stripe webhook handler processes', () => {
    const src = readFileSync(new URL('../../src/routes/webhooks/stripe.js', import.meta.url), 'utf8')
    const handled = [...src.matchAll(/case '([a-z_.]+)':/g)].map((m) => m[1]).sort()
    expect(handled).toEqual([...STRIPE_WEBHOOK_EVENTS].sort())
  })
})
