// Durable fraud-screening state for an OpenShop order, kept in the store's
// existing KV namespace.
//
// Order identity: the Stripe Checkout Session ID (cs_...) is the OpenShop
// order ID everywhere (admin Fulfillment, /orders/:orderId/fulfill, the agent
// fulfill_order tool) and is sent to Kount as merchantOrderId.
//
// Keys
//   fraud:order:<cs_id>             screening record (see emptyRecord)
//   fraud:kount-order:<kountOrderId> -> cs_id (webhook correlation)
//   fraud:recovery:<cs_id>          recovery index entry {dueAt, reasons}
//   fraud:deferred:kount:<hash>     verified Kount event whose order was unknown
//   fraud:deferred:stripe:<refund>  Stripe refund event not yet correlated
//   fraud:payment-failure:<pi_id>   data-only reporting for refused attempts
//   fraud:handoff:<cs_id>           checkout-time browser handoff (IP, DDC)
//
// Consistency: Cloudflare KV has no compare-and-swap. update() serializes
// writers per key inside one isolate and every mutator is written as a
// monotonic transition (terminal states never regress, decisions are never
// overwritten, effects are keyed by stable idempotency keys). Cross-isolate
// races remain possible; see docs/KOUNT.md "Known gaps" (a Durable Object
// per order is the recommended upgrade).

export const SCREENING_KEYS = {
  order: (orderId) => `fraud:order:${orderId}`,
  kountOrder: (kountOrderId) => `fraud:kount-order:${kountOrderId}`,
  recovery: (orderId) => `fraud:recovery:${orderId}`,
  recoveryPrefix: 'fraud:recovery:',
  deferredKount: (id) => `fraud:deferred:kount:${id}`,
  deferredKountPrefix: 'fraud:deferred:kount:',
  deferredStripe: (id) => `fraud:deferred:stripe:${id}`,
  deferredStripePrefix: 'fraud:deferred:stripe:',
  paymentFailure: (paymentIntentId) => `fraud:payment-failure:${paymentIntentId}`,
  handoff: (orderId) => `fraud:handoff:${orderId}`,
}

const MAX_EVENT_IDS = 50

export function emptyRecord(orderId) {
  return {
    orderId,
    version: 0,
    createdAt: new Date().toISOString(),
    updatedAt: null,
    workflow: 'post_immediate_capture',
    payment: {
      provider: 'stripe',
      state: 'unknown', // captured | refund_pending | refunded | refund_failed | refused | expired
      paymentIntentId: null,
      chargeId: null,
      amount: null,
      currency: null,
      capturedAt: null,
      refund: null, // { intentId, provenance, state, refundId, requestedAt, confirmedAt, failureReason }
    },
    device: {
      sessionId: null,
      ddcStatus: null, // collected | timeout | failed | disabled | unavailable | missing | invalid
      kountDeviceReturned: null,
    },
    screening: {
      status: 'pending', // pending | evaluating | decided | unknown | config_error
      attemptId: null,
      intentAt: null,
      decision: null, // APPROVE | DECLINE | REVIEW
      decisionSource: null, // kount | fallback
      fallbackReason: null,
      attempts: 0,
      ambiguousAttempts: 0,
      duplicateRisk: false,
      kountOrderId: null,
      kountTransactionId: null,
      correlationId: null,
      decidedAt: null,
      recoveryAttempts: 0,
      lastError: null,
    },
    review: {
      status: 'none', // none | open | approved | declined | conflict
      decision: null,
      eventId: null,
      decidedAt: null,
      conflicts: [],
    },
    fulfillment: { released: false, releasedAt: null, releasedBy: null },
    reporting: [], // { id, operation, transactionStatus, state, attempts, nextAttemptAt, lastOutcome, confirmedAt }
    processedEvents: { stripe: [], kount: [] },
    escalation: null, // { reason, at, detail }
  }
}

function rememberEvent(list, id) {
  if (!id || list.includes(id)) return list
  const next = [...list, id]
  return next.length > MAX_EVENT_IDS ? next.slice(next.length - MAX_EVENT_IDS) : next
}

export function hasProcessedEvent(record, provider, eventId) {
  return Boolean(eventId && record?.processedEvents?.[provider]?.includes(eventId))
}

export function markEventProcessed(record, provider, eventId) {
  record.processedEvents[provider] = rememberEvent(record.processedEvents[provider] || [], eventId)
}

/** Per-isolate serialization of writers to the same key. */
const keyLocks = new Map()

async function withKeyLock(key, fn) {
  const previous = keyLocks.get(key) || Promise.resolve()
  let release
  const current = new Promise((resolve) => { release = resolve })
  const chained = previous.then(() => current)
  keyLocks.set(key, chained)
  await previous
  try {
    return await fn()
  } finally {
    release()
    if (keyLocks.get(key) === chained) keyLocks.delete(key)
  }
}

export class ScreeningStore {
  constructor(kv) {
    if (!kv) throw new Error('KV namespace not available for fraud screening')
    this.kv = kv
  }

  async getJson(key) {
    const raw = await this.kv.get(key)
    if (!raw) return null
    try {
      return JSON.parse(raw)
    } catch {
      console.error(`[ScreeningStore] ignoring corrupt JSON at ${key.split(':').slice(0, 2).join(':')}`)
      return null
    }
  }

  async putJson(key, value, options) {
    await this.kv.put(key, JSON.stringify(value), options)
  }

  async get(orderId) {
    return this.getJson(SCREENING_KEYS.order(orderId))
  }

  /**
   * Read-modify-write one order record under the per-key lock.
   * The mutator receives a mutable copy (or a fresh record when `create`) and
   * may return false to skip the write.
   */
  async update(orderId, mutator, { create = false } = {}) {
    const key = SCREENING_KEYS.order(orderId)
    return withKeyLock(key, async () => {
      const existing = await this.getJson(key)
      if (!existing && !create) return null
      const record = existing ? structuredClone(existing) : emptyRecord(orderId)
      const outcome = await mutator(record)
      if (outcome === false) return existing
      record.version = (existing?.version || 0) + 1
      record.updatedAt = new Date().toISOString()
      await this.putJson(key, record)
      return record
    })
  }

  async indexKountOrder(kountOrderId, orderId) {
    if (!kountOrderId) return
    await this.kv.put(SCREENING_KEYS.kountOrder(kountOrderId), orderId)
  }

  async orderIdForKountOrder(kountOrderId) {
    if (!kountOrderId) return null
    return this.kv.get(SCREENING_KEYS.kountOrder(kountOrderId))
  }

  async scheduleRecovery(orderId, reason, dueAt = Date.now()) {
    const key = SCREENING_KEYS.recovery(orderId)
    const existing = (await this.getJson(key)) || { orderId, reasons: [], dueAt }
    const reasons = existing.reasons.includes(reason) ? existing.reasons : [...existing.reasons, reason]
    await this.putJson(key, { orderId, reasons, dueAt: Math.min(existing.dueAt ?? dueAt, dueAt) })
  }

  async clearRecovery(orderId) {
    await this.kv.delete(SCREENING_KEYS.recovery(orderId))
  }

  async listKeys(prefix, limit = 100) {
    const listed = await this.kv.list({ prefix, limit })
    return (listed?.keys || []).map((k) => k.name)
  }
}
