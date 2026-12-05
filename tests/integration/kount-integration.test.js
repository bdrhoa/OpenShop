// Route-level tests for the Kount integration: webhook processor, fulfillment
// gate, configuration validation and checkout screening options. Synthetic
// data only; providers are doubles.
import { describe, it, expect, beforeEach, vi } from 'vitest'
import {
  createTestApp,
  createTestRequest,
  executeRequest,
  parseJsonResponse,
  createAdminToken,
  createAdminHeaders,
} from '../utils/test-helpers.js'
import { createMockEnv, createMockKV } from '../setup.js'
import {
  createFakeKount,
  createFakeNamespace,
  createFakeStripe,
  createMemoryStorage,
  createWebhookSigner,
} from '../utils/kount-fakes.js'
import { KountOrderCoordinator } from '../../src/services/KountOrderCoordinator.js'
import { ensureKountWorkerConfig } from '../../scripts/kount-toml.js'

const mockSessionsCreate = vi.fn()
vi.mock('stripe', () => ({
  default: vi.fn(() => ({
    checkout: { sessions: { create: mockSessionsCreate, retrieve: vi.fn() } },
    products: { create: vi.fn(), update: vi.fn(), retrieve: vi.fn() },
    prices: { create: vi.fn(), update: vi.fn() },
  })),
}))

const SESSION = 'cs_test_1'

async function setupEnv({ decision = 'REVIEW', withKey = true } = {}) {
  const env = createMockEnv()
  const kv = createMockKV()
  env.TEST_KV = kv
  env.KOUNT_CLIENT_ID = 'synthetic-client'
  env.KOUNT_API_KEY = 'synthetic-key'
  env.KOUNT_ENVIRONMENT = 'SANDBOX'
  const signer = await createWebhookSigner()
  if (withKey) env.KOUNT_WEBHOOK_PUBLIC_KEY = signer.base64
  const stripe = createFakeStripe()
  const kount = createFakeKount({ decision })
  env.KOUNT_ORDERS = createFakeNamespace(() =>
    new KountOrderCoordinator({ storage: createMemoryStorage() }, env, { stripe, kountClient: () => kount }))
  return { env, kv, signer, stripe, kount }
}

function kountEvent(overrides = {}) {
  return {
    id: 'evt-synthetic-1',
    eventType: 'Order.StatusChange',
    fieldName: 'status',
    kountOrderId: 'KOUNT-ORDER-1',
    merchantOrderId: SESSION,
    oldValue: 'REVIEW',
    newValue: 'APPROVE',
    ...overrides,
  }
}

async function postKount(app, env, { body, signer, timestamp = new Date().toISOString(), sign = true }) {
  const text = typeof body === 'string' ? body : JSON.stringify(body)
  const headers = { 'Content-Type': 'application/json' }
  if (sign) {
    headers['X-Event-Timestamp'] = timestamp
    headers['X-Event-Signature'] = await signer.sign(timestamp, text)
  }
  const res = await executeRequest(app, new Request('https://test.workers.dev/api/webhooks/kount', { method: 'POST', headers, body: text }), env)
  return { status: res.status, body: await res.json() }
}

describe('Kount webhook processor', () => {
  let app
  beforeEach(async () => {
    app = await createTestApp()
  })

  it('accepts the exact unsigned test ping as a no-op', async () => {
    const { env, signer, kount } = await setupEnv()
    const r = await postKount(app, env, { body: { eventType: 'Webhook.TestPing' }, signer, sign: false })
    expect(r).toEqual({ status: 200, body: { outcome: 'test_ping' } })
    expect(kount.ledger.evaluations).toHaveLength(0)
  })

  it('rejects unsigned business events', async () => {
    const { env, signer } = await setupEnv()
    const r = await postKount(app, env, { body: kountEvent(), signer, sign: false })
    expect(r.status).toBe(401)
    expect(r.body.reason).toBe('signature_missing')
  })

  it('refuses business events with 503 when no public key is configured', async () => {
    const { env, signer } = await setupEnv({ withKey: false })
    const r = await postKount(app, env, { body: kountEvent(), signer })
    expect(r.status).toBe(503)
  })

  it('rejects stale and tampered events', async () => {
    const { env, signer } = await setupEnv()
    const stale = await postKount(app, env, { body: kountEvent(), signer, timestamp: new Date(Date.now() - 60 * 60 * 1000).toISOString() })
    expect(stale.status).toBe(401)

    const ts = new Date().toISOString()
    const sig = await signer.sign(ts, JSON.stringify(kountEvent()))
    const res = await executeRequest(app, new Request('https://test.workers.dev/api/webhooks/kount', {
      method: 'POST',
      headers: { 'X-Event-Timestamp': ts, 'X-Event-Signature': sig },
      body: JSON.stringify(kountEvent({ newValue: 'DECLINE' })),
    }), env)
    expect(res.status).toBe(401)
  })

  it('routes a verified reviewer approval to the order and releases fulfillment', async () => {
    const { env, signer, stripe } = await setupEnv({ decision: 'REVIEW' })
    // Evaluate the order first (REVIEW → captured, held).
    await env.KOUNT_ORDERS.get(env.KOUNT_ORDERS.idFromName(SESSION)).fetch('https://kount-coordinator/process', {
      method: 'POST', body: JSON.stringify({ sessionId: SESSION }),
    })
    const r = await postKount(app, env, { body: kountEvent(), signer })
    expect(r).toEqual({ status: 200, body: { outcome: 'applied' } })
    const again = await postKount(app, env, { body: kountEvent(), signer })
    expect(again.body.outcome).toBe('duplicate')
    expect(stripe.state.captures).toHaveLength(1)

    // PEM form of the same key also verifies.
    env.KOUNT_WEBHOOK_PUBLIC_KEY = signer.pem
    const pem = await postKount(app, env, { body: kountEvent({ id: 'evt-2' }), signer })
    expect(pem.status).toBe(200)
  })

  it('keeps verified events for unknown orders without acting on them', async () => {
    const { env, kv, signer } = await setupEnv()
    const r = await postKount(app, env, { body: kountEvent({ merchantOrderId: 'not-a-session', kountOrderId: 'UNKNOWN' }), signer })
    expect(r.status).toBe(202)
    expect((await kv.list({ prefix: 'kount:unrouted:' })).keys).toHaveLength(1)
  })

  it('ignores verified events for other fields', async () => {
    const { env, signer } = await setupEnv()
    const r = await postKount(app, env, { body: kountEvent({ fieldName: 'riskScore', newValue: '42' }), signer })
    expect(r).toMatchObject({ status: 200, body: { outcome: 'ignored' } })
  })
})

describe('Fulfillment gate', () => {
  it('returns 409 for a held order and allows it after reviewer approval', async () => {
    const app = await createTestApp()
    const { env, kv, signer } = await setupEnv({ decision: 'REVIEW' })
    const token = await createAdminToken(env, kv)
    await env.KOUNT_ORDERS.get(env.KOUNT_ORDERS.idFromName(SESSION)).fetch('https://kount-coordinator/process', {
      method: 'POST', body: JSON.stringify({ sessionId: SESSION }),
    })
    const fulfill = () => executeRequest(app, createTestRequest(`/api/admin/analytics/orders/${SESSION}/fulfill`, {
      method: 'POST', headers: createAdminHeaders(token),
    }), env)

    const held = await fulfill()
    expect(held.status).toBe(409)
    expect(await kv.get(`order_fulfillment:${SESSION}`)).toBeNull()

    await postKount(app, env, { body: kountEvent(), signer })
    const ok = await fulfill()
    expect(ok.status).toBe(200)

    const status = await executeRequest(app, createTestRequest(`/api/admin/kount/orders/${SESSION}`, { headers: createAdminHeaders(token) }), env)
    expect((await parseJsonResponse(status)).kount).toMatchObject({ review: 'approved', decisionSource: 'kount', fulfillmentAllowed: true })
  })
})

describe('Kount configuration', () => {
  it('validates Kount settings and shows the webhook URL read-only', async () => {
    const app = await createTestApp()
    const { env, kv } = await setupEnv()
    const token = await createAdminToken(env, kv)
    const put = (body) => executeRequest(app, createTestRequest('/api/admin/developer-settings', {
      method: 'PUT', headers: createAdminHeaders(token), body,
    }), env)

    expect((await put({ KOUNT_MAX_RETRIES: '4' })).status).toBe(400)
    expect((await put({ KOUNT_FALLBACK_DECISION: 'REVIEW' })).status).toBe(400)
    expect((await put({ KOUNT_WEBHOOK_PUBLIC_KEY: 'not-a-key' })).status).toBe(400)
    expect((await put({ KOUNT_MAX_RETRIES: '3', KOUNT_FALLBACK_DECISION: 'DECLINE' })).status).toBe(200)

    const res = await executeRequest(app, createTestRequest('/api/admin/developer-settings', { headers: createAdminHeaders(token) }), env)
    const body = await parseJsonResponse(res)
    expect(body.kount.webhookUrls.kount).toBe('https://test.workers.dev/api/webhooks/kount')
    const keys = body.fields.map((f) => f.key)
    expect(keys).toEqual(expect.arrayContaining(['KOUNT_MAX_RETRIES', 'KOUNT_FALLBACK_DECISION', 'KOUNT_WEBHOOK_PUBLIC_KEY', 'KOUNT_ENVIRONMENT']))
    expect(body.fields.find((f) => f.key === 'KOUNT_API_KEY').value).toBeUndefined()
  })

  it('adds the coordinator binding, migration and recovery cron to worker config', () => {
    const toml = 'name = "shop"\nmain = "src/worker.js"\n'
    const { toml: out, changes } = ensureKountWorkerConfig(toml)
    expect(changes).toEqual(['durable_object_binding', 'cron_trigger'])
    expect(out).toContain('name = "KOUNT_ORDERS"')
    expect(out).toContain('class_name = "KountOrderCoordinator"')
    expect(out).toContain('new_sqlite_classes = ["KountOrderCoordinator"]')
    expect(out).toContain('*/5 * * * *')
    expect(ensureKountWorkerConfig(out)).toEqual({ toml: out, changes: [] })
  })
})

describe('Checkout screening options', () => {
  let app
  beforeEach(async () => {
    app = await createTestApp()
    mockSessionsCreate.mockReset()
    mockSessionsCreate.mockResolvedValue({ id: SESSION, url: 'https://checkout.stripe.com/test' })
  })

  const create = (env, body, headers = {}) => executeRequest(app, createTestRequest('/api/create-checkout-session', {
    method: 'POST', body: { priceId: 'price_synthetic', ...body }, headers,
  }), env)

  it('creates a manual-capture, flagged session and registers the device session id', async () => {
    const { env } = await setupEnv()
    const res = await create(env, { deviceSessionId: 'synthetic-device-1' }, { 'Idempotency-Key': 'attempt-1' })
    expect(res.status).toBe(200)
    const [params, opts] = mockSessionsCreate.mock.calls[0]
    expect(params.payment_intent_data).toMatchObject({ capture_method: 'manual', metadata: { openshop_kount: '1' } })
    expect(opts).toEqual({ idempotencyKey: 'openshop-checkout-attempt-1' })
    const snap = await env.KOUNT_ORDERS.instances.get(SESSION).dispatch('snapshot')
    expect(snap).toMatchObject({ fulfillmentAllowed: false }) // registered, not yet evaluated
    const storage = await env.KOUNT_ORDERS.instances.get(SESSION).state.storage.get('order')
    expect(storage.deviceSessionId).toBe('synthetic-device-1')
  })

  it('rejects an invalid device session id', async () => {
    const { env } = await setupEnv()
    const res = await create(env, { deviceSessionId: 'bad id with spaces!' })
    expect(res.status).toBe(400)
    expect(mockSessionsCreate).not.toHaveBeenCalled()
  })

  it('refuses checkout when screening is configured but the coordinator binding is missing', async () => {
    const { env } = await setupEnv()
    delete env.KOUNT_ORDERS
    const res = await create(env, {})
    expect(res.status).toBe(503)
    expect(mockSessionsCreate).not.toHaveBeenCalled()
  })

  it('leaves checkout unchanged when Kount is not configured', async () => {
    const env = createMockEnv()
    const res = await create(env, {})
    expect(res.status).toBe(200)
    const [params] = mockSessionsCreate.mock.calls[0]
    expect(params.payment_intent_data?.capture_method).toBeUndefined()
  })
})

describe('Device data collection config', () => {
  const get = async (app, env) => {
    const res = await executeRequest(app, createTestRequest('/api/kount/device-config'), env)
    return { res, body: await res.json() }
  }

  it('is disabled when Kount is not configured', async () => {
    const app = await createTestApp()
    const { res, body } = await get(app, createMockEnv())
    expect(res.status).toBe(200)
    expect(body).toEqual({ enabled: false })
  })

  it('returns only the client id and DDC mode derived from KOUNT_ENVIRONMENT', async () => {
    const app = await createTestApp()
    const { env } = await setupEnv()
    expect((await get(app, env)).body).toEqual({ enabled: true, clientId: 'synthetic-client', environment: 'TEST' })
    env.KOUNT_ENVIRONMENT = 'PRODUCTION'
    expect((await get(app, env)).body).toEqual({ enabled: true, clientId: 'synthetic-client', environment: 'PROD' })
  })

  it('is disabled when screening cannot run (missing binding)', async () => {
    const app = await createTestApp()
    const { env } = await setupEnv()
    delete env.KOUNT_ORDERS
    expect((await get(app, env)).body).toEqual({ enabled: false })
  })

  it('allows the collector hosts in the page CSP', async () => {
    const app = await createTestApp()
    const { res } = await get(app, createMockEnv())
    const csp = res.headers.get('Content-Security-Policy')
    expect(csp).toMatch(/connect-src [^;]*https:\/\/tst\.kaptcha\.com[^;]*https:\/\/ssl\.kaptcha\.com/)
    expect(csp).toMatch(/frame-src [^;]*https:\/\/tst\.kaptcha\.com/)
  })
})

