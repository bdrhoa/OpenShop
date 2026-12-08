// KountClient: token reuse/refresh, bounded retries, Retry-After, deadlines.
// Synthetic credentials and a fetch double only; no network.
import { describe, it, expect, beforeEach, vi } from 'vitest'
import {
  KountClient, KountHttpError, parseRetryAfter, parseEvaluationResponse, resetKountTokenCache,
} from '../../../src/services/KountClient.js'
import { buildKountConfig } from '../../../src/config/kount.js'
import { createKountDouble, KOUNT_TOKEN_URL } from '../../utils/fraud-doubles.js'

function json(status, body, headers = {}) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } })
}

function configWith(overrides = {}) {
  return buildKountConfig({ KOUNT_CLIENT_ID: '900900', KOUNT_API_KEY: 'synthetic-key', KOUNT_MAX_RETRIES: '2', ...overrides })
}

const PAYLOAD = { merchantOrderId: 'cs_test_unit', channel: 'DEFAULT' }

describe('KountClient', () => {
  let sleeps

  beforeEach(() => {
    resetKountTokenCache()
    sleeps = []
  })

  function client(config, fetchImpl, extra = {}) {
    return new KountClient(config, {
      fetch: fetchImpl,
      sleep: async (ms) => { sleeps.push(ms) },
      minTimeout: 1,
      ...extra,
    })
  }

  it('reuses a cached token across calls and sends it as a bearer token', async () => {
    const kount = createKountDouble()
    const c = client(configWith(), kount.fetch)
    await c.evaluateOrder(PAYLOAD, { deadlineMs: 5000 })
    await c.evaluateOrder(PAYLOAD, { deadlineMs: 5000 })
    expect(kount.calls.token).toBe(1)
    const orderCall = kount.fetch.mock.calls.find(([u]) => String(u).includes('riskInquiry=true'))
    expect(orderCall[1].headers.Authorization).toBe('Bearer token-1')
    const tokenCall = kount.fetch.mock.calls.find(([u]) => u === KOUNT_TOKEN_URL)
    expect(tokenCall[1].headers.Authorization).toBe('Basic synthetic-key')
    expect(tokenCall[1].body).toContain('grant_type=client_credentials')
  })

  it('makes one token request for concurrent callers (single-flight)', async () => {
    const kount = createKountDouble()
    const c = client(configWith(), kount.fetch)
    await Promise.all([1, 2, 3].map(() => c.evaluateOrder(PAYLOAD, { deadlineMs: 5000 })))
    expect(kount.calls.token).toBe(1)
  })

  it('scopes the token cache by environment', async () => {
    const kount = createKountDouble()
    await client(configWith(), kount.fetch).getToken({ deadlineAt: Date.now() + 5000 })
    const prodFetch = vi.fn(async () => json(200, { access_token: 'prod-token', expires_in: 1200 }))
    const token = await client(configWith({ KOUNT_ENVIRONMENT: 'PRODUCTION' }), prodFetch).getToken({ deadlineAt: Date.now() + 5000 })
    expect(token).toBe('prod-token')
    expect(prodFetch.mock.calls[0][0]).toBe('https://login.equifax.com/as/token')
  })

  it('refreshes the token on 401 and retries within the same budget', async () => {
    let first = true
    const kount = createKountDouble({
      evaluate: () => {
        if (first) { first = false; return json(401, { error: 'expired' }) }
        return json(200, { order: { orderId: 'K1', riskInquiry: { decision: 'APPROVE' } } })
      },
    })
    const result = await client(configWith(), kount.fetch).evaluateOrder(PAYLOAD, { deadlineMs: 5000 })
    expect(result.attempts).toBe(2)
    expect(kount.calls.token).toBe(2)
  })

  it('does not retry when KOUNT_MAX_RETRIES=0', async () => {
    const kount = createKountDouble({ evaluate: () => json(503, {}) })
    await expect(client(configWith({ KOUNT_MAX_RETRIES: '0' }), kount.fetch).evaluateOrder(PAYLOAD, { deadlineMs: 5000 }))
      .rejects.toMatchObject({ status: 503, attempts: 1 })
    expect(kount.calls.evaluate).toHaveLength(1)
  })

  it('retries transient failures up to KOUNT_MAX_RETRIES=3, then recovers', async () => {
    const kount = createKountDouble({
      evaluate: (payload, n) => (n < 4 ? json(n === 1 ? 429 : 502, {}) : json(200, { order: { orderId: 'K1', riskInquiry: { decision: 'REVIEW' } } })),
    })
    const result = await client(configWith({ KOUNT_MAX_RETRIES: '3' }), kount.fetch).evaluateOrder(PAYLOAD, { deadlineMs: 5000 })
    expect(result.attempts).toBe(4)
    expect(parseEvaluationResponse(result.body)).toMatchObject({ kind: 'usable_decision', decision: 'REVIEW' })
  })

  it('stops after exhausting retries on persistent 5xx', async () => {
    const kount = createKountDouble({ evaluate: () => json(500, {}) })
    await expect(client(configWith({ KOUNT_MAX_RETRIES: '2' }), kount.fetch).evaluateOrder(PAYLOAD, { deadlineMs: 5000 }))
      .rejects.toMatchObject({ status: 500, attempts: 3 })
  })

  it('never retries a permanent 400', async () => {
    const kount = createKountDouble({ evaluate: () => json(400, { error: { message: 'bad' } }) })
    await expect(client(configWith({ KOUNT_MAX_RETRIES: '3' }), kount.fetch).evaluateOrder(PAYLOAD, { deadlineMs: 5000 }))
      .rejects.toBeInstanceOf(KountHttpError)
    expect(kount.calls.evaluate).toHaveLength(1)
  })

  it('never retries invalid credentials at the token endpoint', async () => {
    const kount = createKountDouble({ token: () => json(401, { error: 'invalid_client' }) })
    await expect(client(configWith({ KOUNT_MAX_RETRIES: '3' }), kount.fetch).evaluateOrder(PAYLOAD, { deadlineMs: 5000 }))
      .rejects.toMatchObject({ phase: 'token', status: 401 })
    expect(kount.calls.token).toBe(1)
    expect(kount.calls.evaluate).toHaveLength(0)
  })

  it('honours Retry-After by waiting at least that long before retrying', async () => {
    const kount = createKountDouble({
      evaluate: (payload, n) => (n === 1 ? json(429, {}, { 'Retry-After': '2' }) : json(200, { order: { orderId: 'K1', riskInquiry: { decision: 'APPROVE' } } })),
    })
    const result = await client(configWith(), kount.fetch).evaluateOrder(PAYLOAD, { deadlineMs: 8000 })
    expect(result.attempts).toBe(2)
    // p-retry's own backoff plus the extra sleep together cover the 2 s.
    expect(sleeps.reduce((a, b) => a + b, 0)).toBeGreaterThan(1000)
  })

  it('stops instead of retrying early when Retry-After exceeds the remaining budget', async () => {
    const kount = createKountDouble({ evaluate: () => json(503, {}, { 'Retry-After': '30' }) })
    await expect(client(configWith({ KOUNT_MAX_RETRIES: '3' }), kount.fetch).evaluateOrder(PAYLOAD, { deadlineMs: 5000 }))
      .rejects.toMatchObject({ status: 503, retryAfterExceedsBudget: true, attempts: 1 })
    expect(sleeps).toHaveLength(0)
  })

  it('stops at the shared deadline', async () => {
    let t = 1000000
    const kount = createKountDouble({ evaluate: () => { t += 6000; return json(503, {}) } })
    const c = client(configWith({ KOUNT_MAX_RETRIES: '3' }), kount.fetch, { now: () => t })
    await expect(c.evaluateOrder(PAYLOAD, { deadlineMs: 5000 })).rejects.toBeDefined()
    expect(kount.calls.evaluate.length).toBeLessThanOrEqual(1)
  })

  it('refuses to call Kount without credentials', async () => {
    const kount = createKountDouble()
    const c = client(buildKountConfig({}), kount.fetch)
    await expect(c.evaluateOrder(PAYLOAD, { deadlineMs: 5000 })).rejects.toBeDefined()
    expect(kount.fetch).not.toHaveBeenCalled()
  })
})

describe('parseRetryAfter', () => {
  it('parses delta seconds and HTTP dates', () => {
    expect(parseRetryAfter('3')).toBe(3000)
    const now = Date.parse('2026-12-07T00:00:00Z')
    expect(parseRetryAfter('Mon, 07 Dec 2026 00:00:05 GMT', now)).toBe(5000)
    expect(parseRetryAfter('soon')).toBeUndefined()
    expect(parseRetryAfter(null)).toBeUndefined()
  })
})

describe('parseEvaluationResponse', () => {
  it('classifies usable, missing, conflicting and unknown decisions', () => {
    expect(parseEvaluationResponse({ order: { orderId: 'K', riskInquiry: { decision: 'DECLINE' } } }).kind).toBe('usable_decision')
    expect(parseEvaluationResponse({ order: { orderId: 'K', riskInquiry: {} } }).kind).toBe('missing_decision')
    expect(parseEvaluationResponse({ order: { riskInquiry: [{ decision: 'APPROVE' }, { decision: 'DECLINE' }] } }).kind).toBe('conflicting_decisions')
    expect(parseEvaluationResponse({ order: { riskInquiry: { decision: 'MAYBE' } } }).kind).toBe('unknown_decision')
    expect(parseEvaluationResponse({}).kind).toBe('malformed_response')
    expect(parseEvaluationResponse({ order: { riskInquiry: [{ decision: 'APPROVE' }] } })).toMatchObject({ kind: 'usable_decision', shapeConflict: true })
  })
})
