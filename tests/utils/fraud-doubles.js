// Synthetic provider doubles for Kount fraud-screening tests.
// No network: Kount is a fetch double; Stripe API calls are vi.fn doubles
// while Stripe's real webhook signing/verification code is used.
import { vi } from 'vitest'

export const KOUNT_TOKEN_URL = 'https://login-uat.equifax.com/as/token'
export const KOUNT_ORDERS_URL = 'https://api-sandbox.kount.com/commerce/v2/orders'

function jsonResponse(status, body, headers = {}) {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  })
}

/**
 * Kount API double. `evaluate` may be a decision string, a response body,
 * or a function (payload, call) => Response.
 */
export function createKountDouble({ evaluate = 'APPROVE', update, token, getOrder, dataOnly } = {}) {
  const calls = { token: 0, evaluate: [], update: [], dataOnly: [], get: [] }
  let orderSeq = 0

  const fetch = vi.fn(async (url, init = {}) => {
    const u = String(url)
    if (u === KOUNT_TOKEN_URL) {
      calls.token++
      if (token) return token(calls.token)
      return jsonResponse(200, { access_token: `token-${calls.token}`, expires_in: 1200 })
    }
    if (u.startsWith(`${KOUNT_ORDERS_URL}?riskInquiry=true`)) {
      const payload = JSON.parse(init.body)
      calls.evaluate.push(payload)
      if (typeof evaluate === 'function') return evaluate(payload, calls.evaluate.length)
      const orderId = `KORD${++orderSeq}`
      const body = typeof evaluate === 'string'
        ? { order: { orderId, merchantOrderId: payload.merchantOrderId, riskInquiry: { decision: evaluate, device: { id: 'device-1' } }, transactions: [{ transactionId: `${orderId}#0` }] } }
        : evaluate
      return jsonResponse(200, body, { 'X-Correlation-Id': '2438ac3c-37eb-4902-adef-ed16b4431030' })
    }
    if (u.startsWith(`${KOUNT_ORDERS_URL}?riskInquiry=false`)) {
      const payload = JSON.parse(init.body)
      calls.dataOnly.push(payload)
      if (dataOnly) return dataOnly(payload, calls.dataOnly.length)
      return jsonResponse(200, { order: { orderId: `KDATA${calls.dataOnly.length}` } })
    }
    if (u.startsWith(`${KOUNT_ORDERS_URL}/`) && init.method === 'PATCH') {
      const payload = JSON.parse(init.body)
      calls.update.push({ url: u, payload })
      if (update) return update(payload, calls.update.length)
      return jsonResponse(200, { order: {} })
    }
    if (u.startsWith(`${KOUNT_ORDERS_URL}/`) && (init.method || 'GET') === 'GET') {
      calls.get.push(u)
      if (getOrder) return getOrder(u, calls.get.length)
      return jsonResponse(404, { error: { code: 404, message: 'not found' } })
    }
    throw new Error(`Unexpected fetch in test: ${u}`)
  })

  return { fetch, calls, jsonResponse }
}

/** Generate an RSA-PSS key pair and helpers to sign Kount deliveries. */
export async function createKountWebhookSigner() {
  const pair = await crypto.subtle.generateKey(
    { name: 'RSA-PSS', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  )
  const spki = new Uint8Array(await crypto.subtle.exportKey('spki', pair.publicKey))
  const publicKeyBase64 = btoa(String.fromCharCode(...spki))
  const pem = `-----BEGIN PUBLIC KEY-----\n${publicKeyBase64.match(/.{1,64}/g).join('\n')}\n-----END PUBLIC KEY-----`

  async function sign(timestamp, bodyText, key = pair.privateKey) {
    const ts = new TextEncoder().encode(timestamp)
    const body = new TextEncoder().encode(bodyText)
    const message = new Uint8Array(ts.length + body.length)
    message.set(ts)
    message.set(body, ts.length)
    const sig = new Uint8Array(await crypto.subtle.sign({ name: 'RSA-PSS', saltLength: 32 }, key, message))
    return btoa(String.fromCharCode(...sig))
  }

  return { publicKeyBase64, pem, sign, privateKey: pair.privateKey }
}

/** Stripe Checkout Session fixture as the screening service retrieves it. */
export function checkoutSessionFixture(id, overrides = {}) {
  return {
    id,
    object: 'checkout.session',
    mode: 'payment',
    payment_status: 'paid',
    status: 'complete',
    amount_subtotal: 2500,
    amount_total: 2500,
    currency: 'usd',
    payment_intent: `pi_${id}`,
    metadata: {},
    customer_details: {
      name: 'Synthetic Buyer',
      email: 'buyer@example.test',
      address: { line1: '1 Test Way', city: 'Boise', state: 'ID', postal_code: '83702', country: 'US' },
    },
    shipping_details: {
      name: 'Synthetic Buyer',
      address: { line1: '1 Test Way', city: 'Boise', state: 'ID', postal_code: '83702', country: 'US' },
    },
    ...overrides,
  }
}

export function expandedSession(session) {
  return {
    ...session,
    payment_intent: {
      id: session.payment_intent,
      latest_charge: {
        id: `ch_${session.id}`,
        authorization_code: '123456',
        payment_method_details: {
          card: {
            brand: 'visa', last4: '4242', fingerprint: 'fpSyntheticCard01', exp_month: 12, exp_year: 2030,
            checks: { cvc_check: 'pass', address_line1_check: 'pass', address_postal_code_check: 'pass' },
          },
        },
      },
    },
  }
}

export const LINE_ITEMS = {
  data: [{ id: 'li_1', description: 'Synthetic Mug', quantity: 1, amount_total: 2500, price: { id: 'price_mug', unit_amount: 2500, nickname: 'Synthetic Mug' } }],
}
