// Kount webhook processor: POST /api/kount-webhook
//
// Kount-specific signature verification and event handling live here;
// order/payment/fulfillment effects go through FraudScreeningService.
//
// Verification (Kount guide + maintainer policy):
//   - RSA-PSS / SHA-256 / salt length 32
//   - signed message = X-Event-Timestamp text followed by the ORIGINAL body bytes
//   - X-Event-Signature is base64
//   - key = KOUNT_WEBHOOK_PUBLIC_KEY: PEM "PUBLIC KEY" armor or bare base64
//     DER SubjectPublicKeyInfo; literal "\n" escapes are normalized
//   - freshness: at most 45 minutes old, at most 5 minutes in the future
//     (both inclusive). Timestamp rejection is reported separately from
//     signature failure.
// An unconfigured key leaves the route registered and rejects business
// events (503). The unsigned portal ping "Webhook.TestPing" (exact match)
// is a no-op that proves reachability only.
//
// Diagnostics are summary-only: reason code, header presence, body length,
// body hash prefix and key fingerprint. Raw bodies/signatures are never logged.
import { Hono } from 'hono'
import { FraudScreeningService } from '../../services/FraudScreeningService.js'
import { StripeService } from '../../services/StripeService.js'
import { resolveSetting } from '../../services/DeveloperSettingsService.js'
import { getKVNamespace } from '../../utils/kv.js'
import {
  KOUNT_WEBHOOK_MAX_AGE_MS,
  KOUNT_WEBHOOK_MAX_FUTURE_SKEW_MS,
  KOUNT_WEBHOOK_PING_EVENT_TYPE,
} from '../../config/kount.js'

const router = new Hono()

export class KountWebhookError extends Error {
  constructor(reason, message) {
    super(message || reason)
    this.name = 'KountWebhookError'
    this.reason = reason
  }
}

function strictBase64Decode(text, reason) {
  const clean = String(text || '').replace(/\s+/g, '')
  if (!clean || clean.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(clean)) {
    throw new KountWebhookError(reason)
  }
  const binary = atob(clean)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

async function sha256Hex(bytes) {
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('')
}

/**
 * Normalize a configured public key to SPKI DER bytes.
 * Accepts PEM PUBLIC KEY armor or bare base64 SPKI, with literal "\n" escapes.
 */
export function normalizePublicKey(configured) {
  if (!configured || !String(configured).trim()) throw new KountWebhookError('key_not_configured')
  let text = String(configured).replace(/\\n/g, '\n').replace(/\\r/g, '').trim()
  if (/-----BEGIN [A-Z ]+-----/.test(text)) {
    const match = text.match(/-----BEGIN PUBLIC KEY-----([\s\S]+?)-----END PUBLIC KEY-----/)
    if (!match) throw new KountWebhookError('key_unsupported_format')
    text = match[1]
  }
  return strictBase64Decode(text, 'key_parse_failure')
}

export async function importWebhookPublicKey(configured) {
  const der = normalizePublicKey(configured)
  let key
  try {
    key = await crypto.subtle.importKey('spki', der, { name: 'RSA-PSS', hash: 'SHA-256' }, false, ['verify'])
  } catch {
    throw new KountWebhookError('key_parse_failure')
  }
  return { key, fingerprint: await sha256Hex(der) }
}

/** Parse X-Event-Timestamp: RFC3339 text, or epoch seconds/milliseconds. */
export function parseEventTimestamp(value) {
  const text = String(value || '').trim()
  if (!text) return NaN
  if (/^\d+$/.test(text)) {
    const n = Number(text)
    return n < 1e12 ? n * 1000 : n
  }
  return Date.parse(text)
}

export function checkFreshness(timestampMs, now = Date.now()) {
  if (Number.isNaN(timestampMs)) return 'timestamp_invalid'
  if (now - timestampMs > KOUNT_WEBHOOK_MAX_AGE_MS) return 'timestamp_expired'
  if (timestampMs - now > KOUNT_WEBHOOK_MAX_FUTURE_SKEW_MS) return 'timestamp_future'
  return null
}

/**
 * Verify a Kount delivery. Returns { fingerprint } or throws
 * KountWebhookError with a specific reason code.
 */
export async function verifyKountSignature({ publicKey, timestamp, signature, body, now = Date.now() }) {
  if (!signature) throw new KountWebhookError('signature_missing')
  if (!timestamp) throw new KountWebhookError('timestamp_missing')
  const { key, fingerprint } = await importWebhookPublicKey(publicKey)
  const signatureBytes = strictBase64Decode(signature, 'signature_decode_failure')
  const tsBytes = new TextEncoder().encode(String(timestamp))
  const message = new Uint8Array(tsBytes.length + body.length)
  message.set(tsBytes, 0)
  message.set(body, tsBytes.length)
  const valid = await crypto.subtle.verify({ name: 'RSA-PSS', saltLength: 32 }, key, signatureBytes, message)
  if (!valid) throw new KountWebhookError('signature_mismatch')
  const stale = checkFreshness(parseEventTimestamp(timestamp), now)
  if (stale) throw new KountWebhookError(stale)
  return { fingerprint }
}

function parseJson(bytes) {
  try {
    return JSON.parse(new TextDecoder().decode(bytes))
  } catch {
    return null
  }
}

async function diagnostics(reason, { c, body, fingerprint }) {
  return {
    reason,
    hasSignature: Boolean(c.req.header('X-Event-Signature')),
    hasTimestamp: Boolean(c.req.header('X-Event-Timestamp')),
    bodyBytes: body?.length ?? 0,
    bodySha256Prefix: body ? (await sha256Hex(body)).slice(0, 12) : null,
    keyFingerprintPrefix: fingerprint ? fingerprint.slice(0, 16) : null,
  }
}

router.post('/', async (c) => {
  const body = new Uint8Array(await c.req.arrayBuffer())
  const kv = getKVNamespace(c.env)
  const publicKey = await resolveSetting(kv, c.env, 'KOUNT_WEBHOOK_PUBLIC_KEY')
  const signature = c.req.header('X-Event-Signature')
  const timestamp = c.req.header('X-Event-Timestamp')
  const payload = parseJson(body)

  // Isolated no-op path for the unsigned portal ping: exact event type only.
  if (!signature && payload && payload.eventType === KOUNT_WEBHOOK_PING_EVENT_TYPE) {
    return c.json({ received: true, outcome: 'test_ping' })
  }

  if (!publicKey) {
    console.warn('[kount-webhook] rejected', await diagnostics('key_not_configured', { c, body }))
    return c.json({ error: 'Kount webhook public key not configured', reason: 'key_not_configured' }, 503)
  }

  let fingerprint
  try {
    ;({ fingerprint } = await verifyKountSignature({ publicKey, timestamp, signature, body }))
  } catch (error) {
    const reason = error instanceof KountWebhookError ? error.reason : 'verification_error'
    console.warn('[kount-webhook] rejected', await diagnostics(reason, { c, body }))
    const status = reason.startsWith('key_') ? 503 : 401
    return c.json({ error: 'Webhook rejected', reason }, status)
  }

  if (!payload || typeof payload !== 'object') {
    return c.json({ error: 'Malformed payload', reason: 'malformed_payload' }, 400)
  }
  if (payload.eventType === KOUNT_WEBHOOK_PING_EVENT_TYPE) {
    return c.json({ received: true, outcome: 'test_ping' })
  }

  const kountOrderId = payload.kountOrderId || payload.orderId
  const isStatusEvent = String(payload.fieldName || '').toLowerCase() === 'status'
  if (!kountOrderId || !isStatusEvent) {
    return c.json({ received: true, outcome: 'ignored', eventType: String(payload.eventType || '').slice(0, 64) })
  }

  // Prefer a provider event ID; otherwise the hash of the signed delivery.
  const eventKey = String(
    payload.id || payload.eventId || (await sha256Hex(concat(new TextEncoder().encode(`${timestamp}|`), body))),
  ).slice(0, 64)

  const [secretKey, siteUrl] = await Promise.all([
    resolveSetting(kv, c.env, 'STRIPE_SECRET_KEY'),
    resolveSetting(kv, c.env, 'SITE_URL'),
  ])
  const screening = await FraudScreeningService.create({
    kv, env: c.env, payments: new StripeService(secretKey, siteUrl),
  })

  try {
    const result = await screening.handleKountStatusEvent({
      eventKey,
      eventType: String(payload.eventType || '').slice(0, 64),
      kountOrderId: String(kountOrderId),
      merchantOrderId: payload.merchantOrderId ? String(payload.merchantOrderId) : null,
      newValue: payload.newValue,
      oldValue: payload.oldValue,
    })
    const status = result.outcome === 'deferred' ? 202 : 200
    return c.json({ received: true, ...result, keyFingerprintPrefix: fingerprint.slice(0, 16) }, status)
  } catch (error) {
    console.error('[kount-webhook] processing failed', { kountOrderId, error: error?.message })
    return c.json({ error: 'Processing failed' }, 500)
  }
})

function concat(a, b) {
  const out = new Uint8Array(a.length + b.length)
  out.set(a, 0)
  out.set(b, a.length)
  return out
}

export default router
