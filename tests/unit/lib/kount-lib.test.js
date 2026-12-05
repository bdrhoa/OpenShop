import { describe, it, expect, beforeAll } from 'vitest'
import {
  checkFreshness,
  deriveEventId,
  importKountPublicKey,
  normalizePublicKey,
  parseEventTimestamp,
  parseReviewerEvent,
  publicKeyFingerprint,
  verifyKountWebhook,
} from '../../../src/lib/kountWebhook.js'
import {
  buildEvaluationPayload,
  buildStatusUpdatePayload,
  mapPaymentIdentity,
  parseEvaluationResponse,
} from '../../../src/lib/kountPayload.js'
import { loadKountConfig, KountConfigError, validateKountSetting } from '../../../src/lib/kountConfig.js'
import { createWebhookSigner } from '../../utils/kount-fakes.js'

const enc = (s) => new TextEncoder().encode(s)

describe('Kount webhook key formats', () => {
  let signer
  beforeAll(async () => {
    signer = await createWebhookSigner()
  })

  it('parses bare base64 SPKI, PEM and PEM with literal \\n escapes to the same fingerprint', async () => {
    const escaped = signer.pem.replace(/\n/g, '\\n')
    const a = await publicKeyFingerprint(signer.base64)
    const b = await publicKeyFingerprint(signer.pem)
    const c = await publicKeyFingerprint(`  ${escaped}  `)
    expect(a).toMatch(/^[0-9a-f]{64}$/)
    expect(b).toBe(a)
    expect(c).toBe(a)
    await expect(importKountPublicKey(escaped)).resolves.toBeTruthy()
  })

  it('rejects malformed and unsupported keys', async () => {
    expect(() => normalizePublicKey('not base64!!')).toThrow(expect.objectContaining({ reason: 'key_parse_failure' }))
    await expect(importKountPublicKey(btoa('garbage-der-bytes'))).rejects.toMatchObject({ reason: 'key_parse_failure' })
    expect(() => normalizePublicKey('-----BEGIN RSA PUBLIC KEY-----\nAAAA\n-----END RSA PUBLIC KEY-----')).toThrow()
    expect(() => normalizePublicKey('')).toThrow(expect.objectContaining({ reason: 'key_not_configured' }))
  })
})

describe('Kount webhook signature verification', () => {
  let signer
  let other
  beforeAll(async () => {
    signer = await createWebhookSigner()
    other = await createWebhookSigner()
  })

  const body = JSON.stringify({ id: 'evt-1', eventType: 'Order.StatusChange', fieldName: 'status', newValue: 'APPROVE' })

  it('verifies the correct key over timestamp + original bytes', async () => {
    const ts = new Date().toISOString()
    const signature = await signer.sign(ts, body)
    await expect(verifyKountWebhook({ publicKey: signer.base64, signature, timestamp: ts, body: enc(body), nowMs: Date.now() })).resolves.toBeTruthy()
  })

  it('rejects a wrong key with the same modulus size', async () => {
    const ts = new Date().toISOString()
    const signature = await signer.sign(ts, body)
    await expect(verifyKountWebhook({ publicKey: other.base64, signature, timestamp: ts, body: enc(body), nowMs: Date.now() }))
      .rejects.toMatchObject({ reason: 'signature_rejected' })
  })

  it('rejects altered body bytes', async () => {
    const ts = new Date().toISOString()
    const signature = await signer.sign(ts, body)
    await expect(verifyKountWebhook({ publicKey: signer.base64, signature, timestamp: ts, body: enc(body + ' '), nowMs: Date.now() }))
      .rejects.toMatchObject({ reason: 'signature_rejected' })
  })

  it('distinguishes invalid signature encoding and missing headers', async () => {
    const ts = new Date().toISOString()
    await expect(verifyKountWebhook({ publicKey: signer.base64, signature: '%%%', timestamp: ts, body: enc(body), nowMs: Date.now() }))
      .rejects.toMatchObject({ reason: 'signature_decode_failure' })
    await expect(verifyKountWebhook({ publicKey: signer.base64, signature: null, timestamp: ts, body: enc(body), nowMs: Date.now() }))
      .rejects.toMatchObject({ reason: 'signature_missing' })
    await expect(verifyKountWebhook({ publicKey: signer.base64, signature: 'AAAA', timestamp: null, body: enc(body), nowMs: Date.now() }))
      .rejects.toMatchObject({ reason: 'timestamp_missing' })
  })

  it('rejects a validly signed but expired delivery as timestamp_expired, not a signature failure', async () => {
    const now = Date.now()
    const ts = new Date(now - 46 * 60 * 1000).toISOString()
    const signature = await signer.sign(ts, body)
    await expect(verifyKountWebhook({ publicKey: signer.base64, signature, timestamp: ts, body: enc(body), nowMs: now }))
      .rejects.toMatchObject({ reason: 'timestamp_expired' })
  })
})

describe('Kount webhook freshness boundaries', () => {
  const maxAgeMs = 45 * 60 * 1000
  const maxFutureSkewMs = 5 * 60 * 1000
  const now = 1800000000000
  it('age exactly at the past boundary is fresh; 1 ms beyond is expired', () => {
    expect(checkFreshness(now - maxAgeMs, now, { maxAgeMs, maxFutureSkewMs }).fresh).toBe(true)
    expect(checkFreshness(now - maxAgeMs - 1, now, { maxAgeMs, maxFutureSkewMs })).toMatchObject({ fresh: false, reason: 'timestamp_expired' })
  })
  it('future skew at the boundary is fresh; beyond is rejected', () => {
    expect(checkFreshness(now + maxFutureSkewMs, now, { maxAgeMs, maxFutureSkewMs }).fresh).toBe(true)
    expect(checkFreshness(now + maxFutureSkewMs + 1, now, { maxAgeMs, maxFutureSkewMs })).toMatchObject({ fresh: false, reason: 'timestamp_in_future' })
  })
  it('parses ISO, epoch seconds and epoch ms timestamps', () => {
    expect(parseEventTimestamp('2026-12-04T10:00:00Z')).toBe(Date.parse('2026-12-04T10:00:00Z'))
    expect(parseEventTimestamp('1800000000')).toBe(1800000000000)
    expect(parseEventTimestamp('1800000000123')).toBe(1800000000123)
    expect(() => parseEventTimestamp('yesterday')).toThrow()
  })
})

describe('Kount reviewer event parsing', () => {
  it('accepts only APPROVE / DECLINE status values', () => {
    expect(parseReviewerEvent({ fieldName: 'status', newValue: 'DECLINE', kountOrderId: 'K1', merchantOrderId: 'cs_1' }))
      .toMatchObject({ kind: 'status', decision: 'DECLINE', kountOrderId: 'K1', merchantOrderId: 'cs_1' })
    expect(parseReviewerEvent({ fieldName: 'status', newValue: 'DECLINED' }).kind).toBe('unrecognized_value')
    expect(parseReviewerEvent({ fieldName: 'email', newValue: 'x' }).kind).toBe('ignored_field')
  })
  it('derives a stable id when the event has none', async () => {
    const a = await deriveEventId({}, 'ts', enc('{"a":1}'))
    const b = await deriveEventId({}, 'ts', enc('{"a":1}'))
    expect(a).toBe(b)
    expect(await deriveEventId({ id: 'evt-9' }, 'ts', enc('{}'))).toBe('evt-9')
  })
})

describe('Kount payment identity policy', () => {
  it('uses a persistent Stripe card fingerprint as TOKEN', () => {
    expect(mapPaymentIdentity({ type: 'card', card: { brand: 'visa', last4: '4242', fingerprint: 'fp_1' } }))
      .toEqual({ payment: { type: 'TOKEN', paymentToken: 'fp_1', last4: '4242', cardBrand: 'visa' }, identity: 'persistent' })
  })
  it('sends last4/brand as CREDIT_CARD with no token when no persistent identifier exists', () => {
    expect(mapPaymentIdentity({ type: 'card', card: { brand: 'amex', last4: '0005' } }))
      .toEqual({ payment: { type: 'CREDIT_CARD', last4: '0005', cardBrand: 'americanexpress' }, identity: 'partial' })
  })
  it('never uses a per-payment pm_ id or non-card method as a token', () => {
    expect(mapPaymentIdentity({ id: 'pm_123', type: 'link' })).toEqual({ payment: { type: 'NONE' }, identity: 'none' })
    expect(mapPaymentIdentity({ id: 'pm_123', type: 'card', card: {} })).toEqual({ payment: { type: 'NONE' }, identity: 'none' })
    expect(mapPaymentIdentity(null).payment).toEqual({ type: 'NONE' })
  })
  it('never invents a BIN', () => {
    const { payload } = buildEvaluationPayload({
      session: { id: 'cs_1', currency: 'usd', amount_total: 100, amount_subtotal: 100 },
      paymentIntent: { id: 'pi_1' },
      paymentMethod: { type: 'card', card: { brand: 'visa', last4: '4242' } },
    })
    expect(payload.transactions[0].payment.bin).toBeUndefined()
    expect(payload.transactions[0].authorizationStatus.authResult).toBe('APPROVED')
    expect(payload.creationDateTime).toBeUndefined()
  })
})

describe('Kount evaluation response parsing (MCP response fixtures)', () => {
  it('object_review → usable', () => {
    expect(parseEvaluationResponse({ order: { orderId: 'o', riskInquiry: { decision: 'REVIEW' }, transactions: [{ transactionId: 't' }] } }))
      .toMatchObject({ usable: true, decision: 'REVIEW', kountOrderId: 'o', transactionId: 't', shapeConflict: false })
  })
  it('array_approve → usable with shape conflict', () => {
    expect(parseEvaluationResponse({ order: { orderId: 'o', riskInquiry: [{ decision: 'APPROVE' }] } }))
      .toMatchObject({ usable: true, decision: 'APPROVE', shapeConflict: true })
  })
  it('unknown_decision, missing_decision, malformed, conflicting array', () => {
    expect(parseEvaluationResponse({ order: { orderId: 'o', riskInquiry: { decision: 'DECLINED' } } }).reason).toBe('unrecognized_decision')
    expect(parseEvaluationResponse({ order: { orderId: 'o' } }).reason).toBe('missing_decision')
    expect(parseEvaluationResponse(null).reason).toBe('malformed_response')
    expect(parseEvaluationResponse({ order: { riskInquiry: [{ decision: 'APPROVE' }, { decision: 'DECLINE' }] } }).reason).toBe('conflicting_decisions')
  })
  it('status update payload carries the Kount transaction id and refund amount', () => {
    expect(buildStatusUpdatePayload({ merchantOrderId: 'cs_1', transactionId: 'T', transactionStatus: 'REFUNDED', refundAmount: 500 }))
      .toEqual({ merchantOrderId: 'cs_1', transactions: [{ transactionId: 'T', transactionStatus: 'REFUNDED', reversals: [{ refundAmount: '500' }] }] })
  })
})

describe('Kount configuration', () => {
  const resolver = (values) => async (k) => values[k]

  it('is disabled without credentials', async () => {
    expect(await loadKountConfig(resolver({}), {})).toEqual({ enabled: false, problems: [] })
  })

  it('derives endpoints from KOUNT_ENVIRONMENT with documented defaults', async () => {
    const { config } = await loadKountConfig(resolver({ KOUNT_CLIENT_ID: 'c', KOUNT_API_KEY: 'Basic k' }), {})
    expect(config).toMatchObject({
      environment: 'SANDBOX',
      tokenUrl: 'https://login-uat.equifax.com/as/token',
      ordersUrl: 'https://api-sandbox.kount.com/commerce/v2/orders',
      ddcEnvironment: 'TEST',
      apiKey: 'k',
      maxRetries: 2,
      fallbackDecision: 'APPROVE',
    })
    const prod = await loadKountConfig(resolver({ KOUNT_CLIENT_ID: 'c', KOUNT_API_KEY: 'k', KOUNT_ENVIRONMENT: 'PRODUCTION' }), {})
    expect(prod.config.tokenUrl).toBe('https://login.equifax.com/as/token')
    expect(prod.config.ddcEnvironment).toBe('PROD')
  })

  it('rejects invalid policy values instead of silently changing them', async () => {
    await expect(loadKountConfig(resolver({ KOUNT_CLIENT_ID: 'c', KOUNT_API_KEY: 'k', KOUNT_MAX_RETRIES: '4' }), {})).rejects.toBeInstanceOf(KountConfigError)
    await expect(loadKountConfig(resolver({ KOUNT_CLIENT_ID: 'c', KOUNT_API_KEY: 'k', KOUNT_FALLBACK_DECISION: 'REVIEW' }), {})).rejects.toThrow(/KOUNT_FALLBACK_DECISION/)
    await expect(loadKountConfig(resolver({ KOUNT_CLIENT_ID: 'c', KOUNT_API_KEY: 'k', KOUNT_ENVIRONMENT: 'UAT' }), {})).rejects.toThrow(/SANDBOX or PRODUCTION/)
    await expect(loadKountConfig(resolver({ KOUNT_CLIENT_ID: 'c', KOUNT_API_KEY: 'k' }), { KOUNT_TOKEN_URL: 'https://x' })).rejects.toThrow(/conflicts with KOUNT_ENVIRONMENT/)
    await expect(loadKountConfig(resolver({ KOUNT_CLIENT_ID: 'c' }), {})).rejects.toThrow(/KOUNT_API_KEY is required/)
  })

  it('accepts retry bounds 0 and 3', async () => {
    expect((await loadKountConfig(resolver({ KOUNT_CLIENT_ID: 'c', KOUNT_API_KEY: 'k', KOUNT_MAX_RETRIES: '0' }), {})).config.maxRetries).toBe(0)
    expect((await loadKountConfig(resolver({ KOUNT_CLIENT_ID: 'c', KOUNT_API_KEY: 'k', KOUNT_MAX_RETRIES: '3' }), {})).config.maxRetries).toBe(3)
    expect(validateKountSetting('KOUNT_MAX_RETRIES', '-1')).toMatch(/integer/)
    expect(validateKountSetting('STRIPE_WEBHOOK_SECRET', 'sk_live_x')).toMatch(/whsec_/)
  })
})
