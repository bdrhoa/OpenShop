// Synthetic provider doubles for Kount integration tests. No network.
import { KountOrderCoordinator } from '../../src/services/KountOrderCoordinator.js'

/** Durable Object storage double (Map-backed, structured-clone semantics). */
export function createMemoryStorage() {
  const map = new Map()
  return {
    map,
    async get(key) {
      return map.has(key) ? structuredClone(map.get(key)) : undefined
    },
    async put(key, value) {
      map.set(key, structuredClone(value))
    },
    async delete(key) {
      return map.delete(key)
    },
    async list({ prefix = '' } = {}) {
      const out = new Map()
      for (const [k, v] of [...map.entries()].sort()) {
        if (k.startsWith(prefix)) out.set(k, structuredClone(v))
      }
      return out
    },
  }
}

/**
 * Stripe double with a payment ledger. Captures, cancels and refunds are
 * idempotent per idempotency key, like the real API.
 */
export function createFakeStripe({ sessionId = 'cs_test_1', piId = 'pi_test_1', amount = 2500, card = 'persistent' } = {}) {
  const paymentMethods = {
    persistent: { type: 'card', card: { brand: 'visa', last4: '4242', fingerprint: 'fp_synthetic' } },
    partial: { type: 'card', card: { brand: 'visa', last4: '4242' } },
    none: { type: 'link' },
  }
  const state = {
    session: {
      id: sessionId, status: 'complete', mode: 'payment', payment_intent: piId, currency: 'usd',
      amount_subtotal: amount, amount_total: amount, metadata: { openshop_kount: '1' },
      customer_details: { name: 'Synthetic Buyer', email: 'buyer@example.com', address: { country: 'US', postal_code: '83702' } },
    },
    pi: { id: piId, status: 'requires_capture', capture_method: 'manual', amount, currency: 'usd', metadata: { openshop_kount: '1' } },
    paymentMethod: paymentMethods[card],
    captures: [],
    cancels: [],
    refunds: [],
    refundByKey: new Map(),
    refundStatus: 'succeeded',
    captureFails: false,
    calls: [],
  }
  const service = {
    state,
    async retrieveCheckoutSessionRaw(id) {
      state.calls.push(['session', id])
      return structuredClone(state.session)
    },
    async retrievePaymentIntentForScreening() {
      return { paymentIntent: structuredClone(state.pi), paymentMethod: state.paymentMethod, charge: null }
    },
    async getCheckoutSessionLineItems() {
      return { data: [{ id: 'li_1', description: 'Synthetic Tee', quantity: 1, amount_total: amount, price: { id: 'price_1', unit_amount: amount } }] }
    },
    async capturePaymentIntent(id, key) {
      if (state.captures.some((c) => c.key === key)) return structuredClone(state.pi)
      if (state.captureFails) {
        const err = new Error('Your card was declined.')
        err.type = 'StripeCardError'
        err.statusCode = 402
        err.code = 'card_declined'
        throw err
      }
      state.captures.push({ id, key })
      state.pi.status = 'succeeded'
      return structuredClone(state.pi)
    },
    async cancelPaymentIntent(id, key) {
      if (!state.cancels.some((c) => c.key === key)) state.cancels.push({ id, key })
      state.pi.status = 'canceled'
      state.pi.cancellation_reason = 'requested_by_customer'
      return structuredClone(state.pi)
    },
    async createRefund(params, key) {
      if (state.refundByKey.has(key)) return structuredClone(state.refundByKey.get(key))
      const refund = { id: `re_${state.refunds.length + 1}`, payment_intent: params.payment_intent, amount, status: state.refundStatus, metadata: params.metadata }
      state.refunds.push(refund)
      state.refundByKey.set(key, refund)
      return structuredClone(refund)
    },
    async retrieveRefund(id) {
      return structuredClone(state.refunds.find((r) => r.id === id))
    },
  }
  return service
}

/** Kount client double. `script` is a list of evaluation outcomes. */
export function createFakeKount({ decision = 'APPROVE', evaluate, update } = {}) {
  const ledger = { evaluations: [], updates: [], dataOnly: [] }
  const client = {
    ledger,
    async evaluateOrder(payload) {
      ledger.evaluations.push(payload)
      if (evaluate) return evaluate(payload, ledger)
      return {
        transport: 'ok', status: 200, attempts: 1, uncertainSend: false,
        json: { order: { orderId: 'KOUNT-ORDER-1', transactions: [{ transactionId: 'KOUNT-TX-1' }], riskInquiry: { decision } } },
      }
    },
    async updateOrder(orderId, body) {
      ledger.updates.push({ orderId, body })
      if (update) return update(orderId, body, ledger)
      return { state: 'confirmed', attempts: 1 }
    },
    async submitDataOnly(payload) {
      ledger.dataOnly.push(payload)
      return { state: 'confirmed', kountOrderId: 'KOUNT-DATA-1', attempts: 1 }
    },
  }
  return client
}

export const KOUNT_TEST_ENV = {
  KOUNT_CLIENT_ID: 'synthetic-client',
  KOUNT_API_KEY: 'synthetic-key',
  KOUNT_ENVIRONMENT: 'SANDBOX',
  SITE_URL: 'https://shop.example.test',
  STRIPE_SECRET_KEY: 'sk_test_synthetic',
}

/**
 * A coordinator over persistent storage. `restart()` drops the instance (and
 * its in-memory queue) and builds a new one over the same storage.
 */
export function createCoordinatorHarness({ stripe, kount, env = {}, kv } = {}) {
  const storage = createMemoryStorage()
  const fullEnv = { ...KOUNT_TEST_ENV, ...env }
  if (kv) fullEnv.TEST_KV = kv
  const deps = { stripe, kountClient: () => kount }
  const h = {
    storage,
    env: fullEnv,
    coordinator: new KountOrderCoordinator({ storage }, fullEnv, deps),
    restart() {
      h.coordinator = new KountOrderCoordinator({ storage }, fullEnv, deps)
      return h.coordinator
    },
  }
  return h
}

/** Durable Object namespace double for route tests (one coordinator per name). */
export function createFakeNamespace(makeCoordinator) {
  const instances = new Map()
  return {
    instances,
    idFromName(name) {
      return { name }
    },
    get(id) {
      if (!instances.has(id.name)) instances.set(id.name, makeCoordinator(id.name))
      const coordinator = instances.get(id.name)
      return { fetch: (url, init) => coordinator.fetch(new Request(url, init)) }
    },
  }
}

/** RSA-PSS key pair + signer matching the Kount webhook scheme. */
export async function createWebhookSigner() {
  const pair = await crypto.subtle.generateKey(
    { name: 'RSA-PSS', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  )
  const spki = new Uint8Array(await crypto.subtle.exportKey('spki', pair.publicKey))
  const base64 = btoa(String.fromCharCode(...spki))
  const pem = `-----BEGIN PUBLIC KEY-----\n${base64.match(/.{1,64}/g).join('\n')}\n-----END PUBLIC KEY-----`
  async function sign(timestamp, bodyText) {
    const msg = new TextEncoder().encode(timestamp + bodyText)
    const sig = new Uint8Array(await crypto.subtle.sign({ name: 'RSA-PSS', saltLength: 32 }, pair.privateKey, msg))
    return btoa(String.fromCharCode(...sig))
  }
  return { base64, pem, sign }
}
