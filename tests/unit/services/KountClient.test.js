import { describe, it, expect, beforeEach } from 'vitest'
import { KountClient, __resetKountTokenCacheForTests } from '../../../src/services/KountClient.js'

const TOKEN_URL = 'https://login-uat.equifax.com/as/token'
const ORDERS_URL = 'https://api-sandbox.kount.com/commerce/v2/orders'

function config(overrides = {}) {
  return {
    environment: 'SANDBOX',
    tokenUrl: TOKEN_URL,
    ordersUrl: ORDERS_URL,
    clientId: 'synthetic-client',
    apiKey: `synthetic-key-${Math.random()}`,
    maxRetries: 2,
    deadlineMs: 20000,
    attemptTimeoutMs: 5000,
    ...overrides,
  }
}

const decisionBody = (decision = 'APPROVE') => JSON.stringify({ order: { orderId: 'K1', transactions: [{ transactionId: 'T1' }], riskInquiry: { decision } } })

/** Scripted transport: order responses are consumed in order, last repeats. */
function transport(orderScript, { tokenStatus = 200 } = {}) {
  const calls = { token: 0, orders: [], times: [] }
  let i = 0
  const fetchImpl = async (url, init) => {
    if (url === TOKEN_URL) {
      calls.token++
      expect(init.headers.Authorization).toMatch(/^Basic synthetic-key/)
      expect(init.body).toContain('grant_type=client_credentials')
      expect(init.body).toContain('scope=k1_integration_api')
      if (tokenStatus !== 200) return new Response('{}', { status: tokenStatus })
      return Response.json({ access_token: `tok-${calls.token}`, expires_in: 1200 })
    }
    calls.orders.push({ url, auth: init.headers.Authorization, method: init.method })
    calls.times.push(Date.now())
    const step = orderScript[Math.min(i++, orderScript.length - 1)]
    if (step === 'hang') {
      return new Promise((_, reject) => {
        init.signal.addEventListener('abort', () => reject(Object.assign(new Error('timed out'), { name: 'TimeoutError' })))
      })
    }
    if (typeof step === 'number') return new Response('{"error":{"code":1}}', { status: step })
    if (step.status) return new Response(step.body ?? '{}', { status: step.status, headers: step.headers })
    return new Response(step.body, { status: 200 })
  }
  return { fetchImpl, calls }
}

const quietLog = () => {}

describe('KountClient retry policy', () => {
  beforeEach(() => __resetKountTokenCacheForTests())

  it('KOUNT_MAX_RETRIES=0 makes exactly one attempt', async () => {
    const t = transport([503])
    const r = await new KountClient(config({ maxRetries: 0 }), { fetchImpl: t.fetchImpl, log: quietLog }).evaluateOrder({ merchantOrderId: 'cs_1' })
    expect(r).toMatchObject({ transport: 'failed', attempts: 1, reason: 'transient_exhausted' })
    expect(t.calls.orders).toHaveLength(1)
    expect(t.calls.orders[0].url).toBe(`${ORDERS_URL}?riskInquiry=true`)
  })

  it('KOUNT_MAX_RETRIES=3 recovers from transient failures (initial + 3)', async () => {
    const t = transport([503, 500, 408, { body: decisionBody('REVIEW') }])
    const r = await new KountClient(config({ maxRetries: 3 }), { fetchImpl: t.fetchImpl, log: quietLog }).evaluateOrder({})
    expect(r).toMatchObject({ transport: 'ok', attempts: 4 })
    expect(JSON.parse(JSON.stringify(r.json)).order.riskInquiry.decision).toBe('REVIEW')
    // Backoff is exponential with jitter: gaps grow.
    const gaps = t.calls.times.slice(1).map((v, k) => v - t.calls.times[k])
    expect(gaps[0]).toBeGreaterThanOrEqual(240)
    expect(gaps[2]).toBeGreaterThan(gaps[0])
  }, 15000)

  it('stops after KOUNT_MAX_RETRIES=3 on persistent transient failure', async () => {
    const t = transport([503])
    const r = await new KountClient(config({ maxRetries: 3 }), { fetchImpl: t.fetchImpl, log: quietLog }).evaluateOrder({})
    expect(r).toMatchObject({ transport: 'failed', attempts: 4, reason: 'transient_exhausted', uncertainSend: false })
  }, 15000)

  it('does not retry permanent 4xx rejections', async () => {
    const t = transport([400])
    const r = await new KountClient(config({ maxRetries: 3 }), { fetchImpl: t.fetchImpl, log: quietLog }).evaluateOrder({})
    expect(r).toMatchObject({ transport: 'failed', attempts: 1, reason: 'rejected_400' })
  })

  it('invalidates and refreshes the token on Commerce 401 within the same budget', async () => {
    const t = transport([401, { body: decisionBody() }])
    const r = await new KountClient(config(), { fetchImpl: t.fetchImpl, log: quietLog }).evaluateOrder({})
    expect(r).toMatchObject({ transport: 'ok', attempts: 2, tokenRefreshes: 1 })
    expect(t.calls.token).toBe(2)
    expect(t.calls.orders[0].auth).toBe('Bearer tok-1')
    expect(t.calls.orders[1].auth).toBe('Bearer tok-2')
  })

  it('does not retry rejected token credentials', async () => {
    const t = transport([{ body: decisionBody() }], { tokenStatus: 401 })
    const r = await new KountClient(config({ maxRetries: 3 }), { fetchImpl: t.fetchImpl, log: quietLog }).evaluateOrder({})
    expect(r).toMatchObject({ transport: 'failed', reason: 'authentication_failed', attempts: 1 })
    expect(t.calls.token).toBe(1)
    expect(t.calls.orders).toHaveLength(0)
  })

  it('caches the token across calls', async () => {
    const t = transport([{ body: decisionBody() }])
    const c = new KountClient(config(), { fetchImpl: t.fetchImpl, log: quietLog })
    await c.evaluateOrder({})
    await c.evaluateOrder({})
    expect(t.calls.token).toBe(1)
  })

  it('honors Retry-After and never retries early', async () => {
    const t = transport([{ status: 429, headers: { 'Retry-After': '1' } }, { body: decisionBody() }])
    const r = await new KountClient(config(), { fetchImpl: t.fetchImpl, log: quietLog }).evaluateOrder({})
    expect(r.transport).toBe('ok')
    expect(t.calls.times[1] - t.calls.times[0]).toBeGreaterThanOrEqual(990)
  })

  it('stops instead of waiting past the total deadline for Retry-After', async () => {
    const t = transport([{ status: 503, headers: { 'Retry-After': '30' } }, { body: decisionBody() }])
    const r = await new KountClient(config({ deadlineMs: 3000 }), { fetchImpl: t.fetchImpl, log: quietLog }).evaluateOrder({})
    expect(r).toMatchObject({ transport: 'failed', reason: 'retry_after_exceeds_deadline', attempts: 1 })
  })

  it('bounds each attempt with a timeout and records a possibly-sent POST', async () => {
    const t = transport(['hang'])
    const r = await new KountClient(config({ maxRetries: 1, attemptTimeoutMs: 150 }), { fetchImpl: t.fetchImpl, log: quietLog }).evaluateOrder({})
    expect(r).toMatchObject({ transport: 'failed', attempts: 2, uncertainSend: true, reason: 'no_response_outcome_unknown' })
  })

  it('enforces the total operation deadline across attempts', async () => {
    const t = transport(['hang'])
    const started = Date.now()
    const r = await new KountClient(config({ maxRetries: 3, attemptTimeoutMs: 400, deadlineMs: 1000 }), { fetchImpl: t.fetchImpl, log: quietLog }).evaluateOrder({})
    expect(r.transport).toBe('failed')
    expect(Date.now() - started).toBeLessThan(2500)
  })

  it('maps update/data-only outcomes to reporting states', async () => {
    const ok = transport([{ body: '{}' }])
    expect(await new KountClient(config(), { fetchImpl: ok.fetchImpl, log: quietLog }).updateOrder('K1', {})).toMatchObject({ state: 'confirmed' })
    expect(ok.calls.orders[0]).toMatchObject({ method: 'PATCH', url: `${ORDERS_URL}/K1` })

    const rejected = transport([404])
    expect(await new KountClient(config(), { fetchImpl: rejected.fetchImpl, log: quietLog }).updateOrder('K1', {})).toMatchObject({ state: 'rejected' })

    const down = transport([503])
    expect(await new KountClient(config({ maxRetries: 0 }), { fetchImpl: down.fetchImpl, log: quietLog }).updateOrder('K1', {})).toMatchObject({ state: 'pending' })

    const lost = transport(['hang'])
    const dataOnly = await new KountClient(config({ maxRetries: 0, attemptTimeoutMs: 100 }), { fetchImpl: lost.fetchImpl, log: quietLog }).submitDataOnly({})
    expect(dataOnly.state).toBe('unknown')
    expect(lost.calls.orders[0].url).toBe(`${ORDERS_URL}?riskInquiry=false`)
  })
})
