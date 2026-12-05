// Kount webhook verification (pure, Web Crypto only).
//
// Signature: RSA-PSS / SHA-256, salt length 32, over the X-Event-Timestamp
// header text followed by the original request body bytes, verified with the
// configured portal public key. No alternate algorithm is ever tried.
//
// Diagnostics are summary-only: reason codes, header presence, body length,
// SHA-256 key fingerprint. Never bodies, signatures or keys.
import {
  KOUNT_WEBHOOK_MAX_AGE_MS,
  KOUNT_WEBHOOK_MAX_FUTURE_SKEW_MS,
} from '../config/kount.js'

export class KountWebhookError extends Error {
  /** @param {string} reason stable reason code */
  constructor(reason, message) {
    super(message || reason)
    this.name = 'KountWebhookError'
    this.reason = reason
  }
}

const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/

function strictBase64Decode(text, reason) {
  const compact = text.replace(/\s+/g, '')
  if (!compact || compact.length % 4 !== 0 || !BASE64_RE.test(compact)) {
    throw new KountWebhookError(reason)
  }
  let binary
  try {
    binary = atob(compact)
  } catch {
    throw new KountWebhookError(reason)
  }
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

/**
 * Normalize a pasted public key to SPKI DER bytes.
 * Accepts PEM "PUBLIC KEY" armor or bare base64 DER SPKI, tolerating literal
 * "\n" escapes and surrounding whitespace.
 */
export function normalizePublicKey(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new KountWebhookError('key_not_configured')
  }
  let text = raw.replace(/\\r\\n|\\n|\\r/g, '\n').trim()
  if (/^-----BEGIN /.test(text)) {
    const m = text.match(/^-----BEGIN PUBLIC KEY-----\s*([\s\S]*?)\s*-----END PUBLIC KEY-----$/)
    if (!m) throw new KountWebhookError('key_parse_failure', 'Only PEM PUBLIC KEY (SPKI) armor is supported')
    text = m[1]
  }
  return strictBase64Decode(text, 'key_parse_failure')
}

/** Hex SHA-256 of normalized SPKI DER bytes; equal keys match across encodings. */
export async function publicKeyFingerprint(raw) {
  const der = normalizePublicKey(raw)
  const digest = await crypto.subtle.digest('SHA-256', der)
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('')
}

/** Import and validate an RSA verification key. */
export async function importKountPublicKey(raw) {
  const der = normalizePublicKey(raw)
  try {
    return await crypto.subtle.importKey('spki', der, { name: 'RSA-PSS', hash: 'SHA-256' }, false, ['verify'])
  } catch {
    throw new KountWebhookError('key_parse_failure', 'Public key is not a supported RSA SubjectPublicKeyInfo key')
  }
}

/**
 * Parse X-Event-Timestamp. ISO-8601/RFC 3339 text, or epoch seconds/ms.
 * Returns epoch ms or throws timestamp_invalid.
 */
export function parseEventTimestamp(text) {
  if (typeof text !== 'string' || text.trim() === '') {
    throw new KountWebhookError('timestamp_missing')
  }
  const t = text.trim()
  if (/^\d{9,13}$/.test(t)) {
    const n = Number(t)
    return t.length <= 10 ? n * 1000 : n
  }
  const ms = Date.parse(t)
  if (Number.isNaN(ms)) throw new KountWebhookError('timestamp_invalid')
  return ms
}

/**
 * Freshness check. Past boundary is inclusive (age === maxAge is fresh);
 * one millisecond beyond is expired. Same for future skew.
 */
export function checkFreshness(eventMs, nowMs, { maxAgeMs = KOUNT_WEBHOOK_MAX_AGE_MS, maxFutureSkewMs = KOUNT_WEBHOOK_MAX_FUTURE_SKEW_MS } = {}) {
  const age = nowMs - eventMs
  if (age > maxAgeMs) return { fresh: false, reason: 'timestamp_expired', ageMs: age }
  if (-age > maxFutureSkewMs) return { fresh: false, reason: 'timestamp_in_future', ageMs: age }
  return { fresh: true, ageMs: age }
}

/**
 * Verify a Kount webhook delivery.
 *
 * @param {object} p
 * @param {string|null} p.publicKey configured key (PEM or base64 SPKI)
 * @param {string|null} p.signature X-Event-Signature header (base64)
 * @param {string|null} p.timestamp X-Event-Timestamp header text
 * @param {Uint8Array} p.body original request body bytes
 * @param {number} p.nowMs receiver clock
 * @returns {Promise<{eventMs: number, ageMs: number}>} or throws KountWebhookError
 */
export async function verifyKountWebhook({ publicKey, signature, timestamp, body, nowMs, freshness }) {
  if (!signature) throw new KountWebhookError('signature_missing')
  if (!timestamp) throw new KountWebhookError('timestamp_missing')
  const key = await importKountPublicKey(publicKey)
  const sigBytes = strictBase64Decode(signature.trim(), 'signature_decode_failure')

  const tsBytes = new TextEncoder().encode(timestamp)
  const message = new Uint8Array(tsBytes.length + body.length)
  message.set(tsBytes, 0)
  message.set(body, tsBytes.length)

  let ok = false
  try {
    ok = await crypto.subtle.verify({ name: 'RSA-PSS', saltLength: 32 }, key, sigBytes, message)
  } catch {
    ok = false
  }
  if (!ok) throw new KountWebhookError('signature_rejected')

  // Freshness is checked only after authenticity so a forged timestamp cannot
  // be used to probe the window, and so expiry is distinguishable from a bad
  // signature in diagnostics.
  const eventMs = parseEventTimestamp(timestamp)
  const f = checkFreshness(eventMs, nowMs, freshness)
  if (!f.fresh) throw new KountWebhookError(f.reason)
  return { eventMs, ageMs: f.ageMs }
}

/** Stable event id: provider id when present, else SHA-256(timestamp + body). */
export async function deriveEventId(event, timestamp, body) {
  const provided = event?.id ?? event?.eventId
  if (typeof provided === 'string' && provided.trim() && provided.length <= 200) return provided.trim()
  const tsBytes = new TextEncoder().encode(String(timestamp || ''))
  const message = new Uint8Array(tsBytes.length + body.length)
  message.set(tsBytes, 0)
  message.set(body, tsBytes.length)
  const digest = await crypto.subtle.digest('SHA-256', message)
  return 'sha256:' + Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('')
}

/**
 * Extract a reviewer status decision from a verified event body.
 * Only the schema vocabulary APPROVE / DECLINE is applied; anything else
 * (including the guide's prose spelling DECLINED) is reported as unrecognized.
 */
export function parseReviewerEvent(event) {
  if (!event || typeof event !== 'object') return { kind: 'malformed' }
  const fieldName = typeof event.fieldName === 'string' ? event.fieldName : null
  const newValue = typeof event.newValue === 'string' ? event.newValue.trim() : null
  const kountOrderId = typeof event.kountOrderId === 'string' ? event.kountOrderId
    : (typeof event.orderId === 'string' ? event.orderId : null)
  const merchantOrderId = typeof event.merchantOrderId === 'string' ? event.merchantOrderId : null
  if (fieldName !== null && fieldName.toLowerCase() !== 'status') {
    return { kind: 'ignored_field', fieldName, kountOrderId, merchantOrderId }
  }
  if (newValue !== 'APPROVE' && newValue !== 'DECLINE') {
    return { kind: 'unrecognized_value', kountOrderId, merchantOrderId }
  }
  return { kind: 'status', decision: newValue, kountOrderId, merchantOrderId }
}
