// Kount Commerce v2 payload mapping (pure).
//
// Maps hosted Stripe Checkout data to the Evaluate Order / Update Order
// shapes. Only data Stripe actually exposes is sent: BIN is never available
// from Stripe and is never inferred. creationDateTime and other date-time
// fields are omitted because the published schema's pattern conflicts with
// its own RFC 3339 examples (MCP conflict "timestamp-pattern").
import { KOUNT_DECISIONS } from '../config/kount.js'

const CARD_BRANDS = { visa: 'visa', mastercard: 'mastercard', amex: 'americanexpress', discover: 'discover' }

function str(v) {
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : null
}

function amount(v) {
  return Number.isInteger(v) && v >= 0 ? String(v) : null
}

function compact(obj) {
  const out = {}
  for (const [k, v] of Object.entries(obj)) {
    if (v === null || v === undefined) continue
    if (typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 0) continue
    out[k] = v
  }
  return out
}

function splitName(full) {
  const name = str(full)
  if (!name) return null
  const parts = name.split(/\s+/)
  if (parts.length === 1) return { first: parts[0] }
  return { first: parts[0], family: parts.slice(1).join(' ') }
}

function mapAddress(a) {
  if (!a || typeof a !== 'object') return null
  const addr = compact({
    line1: str(a.line1),
    line2: str(a.line2),
    city: str(a.city),
    region: str(a.state),
    countryCode: str(a.country),
    postalCode: str(a.postal_code),
  })
  return Object.keys(addr).length ? addr : null
}

function mapPerson({ name, email, phone, address }) {
  const person = compact({
    name: splitName(name),
    emailAddress: str(email),
    phoneNumber: str(phone),
    address: mapAddress(address),
  })
  return Object.keys(person).length ? person : null
}

/**
 * Payment identity, following the maintainer payment policy:
 *  1. full PAN → KHASH (never available from hosted Stripe Checkout)
 *  2. persistent provider token → TOKEN (Stripe card.fingerprint: stable for
 *     the same card number within one Stripe account)
 *  3. BIN and/or last4 → CREDIT_CARD without a token
 *  4. otherwise NONE, no token. A per-payment pm_ id is never a token.
 * @returns {{payment: object, identity: string}}
 */
export function mapPaymentIdentity(paymentMethod) {
  const card = paymentMethod && typeof paymentMethod === 'object' && paymentMethod.type === 'card'
    ? paymentMethod.card
    : null
  if (!card) return { payment: { type: 'NONE' }, identity: 'none' }

  const last4 = str(card.last4) && /^\d{4}$/.test(card.last4) ? card.last4 : null
  const cardBrand = CARD_BRANDS[String(card.brand || '').toLowerCase()] || null
  const fingerprint = str(card.fingerprint)

  if (fingerprint) {
    return { payment: compact({ type: 'TOKEN', paymentToken: fingerprint, last4, cardBrand }), identity: 'persistent' }
  }
  if (last4) {
    return { payment: compact({ type: 'CREDIT_CARD', last4, cardBrand }), identity: 'partial' }
  }
  return { payment: { type: 'NONE' }, identity: 'none' }
}

/** Stripe card checks → Kount verification response (only unambiguous pairs). */
export function mapVerification(checks) {
  if (!checks || typeof checks !== 'object') return null
  const cvv = checks.cvc_check === 'pass' ? 'MATCH' : checks.cvc_check === 'fail' ? 'NO_MATCH' : (checks.cvc_check ? 'UNKNOWN' : null)
  const line = checks.address_line1_check
  const zip = checks.address_postal_code_check
  let avs = null
  if (line === 'pass' && zip === 'pass') avs = 'Y'
  else if (line === 'fail' && zip === 'fail') avs = 'N'
  else if (line === 'pass' && zip === 'fail') avs = 'A'
  else if (line === 'fail' && zip === 'pass') avs = 'Z'
  const v = compact({ cvvStatus: cvv, avsStatus: avs })
  return Object.keys(v).length ? v : null
}

/**
 * Build the post-authorization Evaluate Order body.
 * @param {object} p
 * @param {object} p.session Stripe Checkout Session
 * @param {Array} p.lineItems Stripe line items (with price expanded)
 * @param {object} p.paymentIntent Stripe PaymentIntent
 * @param {object|null} p.paymentMethod Stripe PaymentMethod
 * @param {object|null} p.charge Stripe Charge (latest)
 * @param {string|null} p.deviceSessionId
 * @param {string|null} p.userIp
 * @param {string|null} p.channel
 */
export function buildEvaluationPayload({ session, lineItems = [], paymentIntent, paymentMethod, charge, deviceSessionId, userIp, channel }) {
  const currency = str(session.currency || paymentIntent?.currency)?.toUpperCase() || 'USD'
  const items = lineItems.map((li, index) => {
    const id = str(li.price?.id) || str(li.id) || `item-${index + 1}`
    const unit = li.price?.unit_amount ?? (Number.isInteger(li.amount_total) && li.quantity ? Math.round(li.amount_total / li.quantity) : null)
    return compact({
      id,
      name: str(li.description) || str(li.price?.nickname) || 'Item',
      description: str(li.price?.nickname),
      price: amount(unit),
      quantity: Number.isInteger(li.quantity) ? li.quantity : 1,
      isDigital: false,
    })
  })

  const details = session.customer_details || {}
  const shippingDetails = session.shipping_details || session.collected_information?.shipping_details || paymentIntent?.shipping || null
  const { payment, identity } = mapPaymentIdentity(paymentMethod)
  const verificationResponse = mapVerification(charge?.payment_method_details?.card?.checks)

  const transaction = compact({
    processor: 'STRIPE',
    merchantTransactionId: str(paymentIntent?.id),
    payment,
    subtotal: amount(session.amount_subtotal),
    orderTotal: amount(session.amount_total ?? paymentIntent?.amount),
    currency,
    tax: amount(session.total_details?.amount_tax) && session.total_details.amount_tax > 0
      ? { isTaxable: true, taxAmount: amount(session.total_details.amount_tax) }
      : null,
    billedPerson: mapPerson({ name: details.name, email: details.email, phone: details.phone, address: details.address }),
    transactionStatus: 'AUTHORIZED',
    authorizationStatus: compact({
      authResult: 'APPROVED',
      verificationResponse,
      processorTransactionId: str(paymentIntent?.id),
    }),
    items: items.map((i) => ({ id: i.id, quantity: i.quantity })),
  })

  const fulfillment = compact({
    type: 'SHIPPED',
    shipping: amount(session.total_details?.amount_shipping) ? { amount: amount(session.total_details.amount_shipping) } : null,
    recipientPerson: shippingDetails ? mapPerson({ name: shippingDetails.name, phone: shippingDetails.phone, address: shippingDetails.address }) : null,
    items: items.map((i) => ({ id: i.id, quantity: i.quantity })),
  })

  const payload = compact({
    merchantOrderId: session.id,
    channel: str(channel),
    deviceSessionId: str(deviceSessionId),
    userIp: str(userIp) && /^\d{1,3}(\.\d{1,3}){3}$/.test(userIp) ? userIp : null,
    items,
    fulfillment: [fulfillment],
    transactions: [transaction],
  })
  return { payload, paymentIdentity: identity }
}

/**
 * Data-only body for a failed authorization attempt (riskInquiry=false).
 * Issuer decline → REFUSED / DECLINED; anything blocked before issuer
 * authorization (e.g. Radar) → REFUSED / UNKNOWN.
 */
export function buildRefusedAttemptPayload({ merchantOrderId, paymentIntent, paymentMethod, deviceSessionId, channel }) {
  const lastError = paymentIntent?.last_payment_error || {}
  const issuerDecline = lastError.type === 'card_error' && lastError.code === 'card_declined' && lastError.decline_code !== 'fraudulent'
    && !String(lastError.decline_code || '').startsWith('radar')
  const { payment } = mapPaymentIdentity(paymentMethod)
  return compact({
    merchantOrderId,
    channel: str(channel),
    deviceSessionId: str(deviceSessionId),
    transactions: [compact({
      processor: 'STRIPE',
      merchantTransactionId: str(paymentIntent?.id),
      payment,
      orderTotal: amount(paymentIntent?.amount),
      currency: str(paymentIntent?.currency)?.toUpperCase() || 'USD',
      transactionStatus: 'REFUSED',
      authorizationStatus: compact({
        authResult: issuerDecline ? 'DECLINED' : 'UNKNOWN',
        declineCode: issuerDecline ? str(lastError.decline_code) : null,
      }),
    })],
  })
}

/** Update Order (PATCH) body reporting a payment status for the Kount transaction. */
export function buildStatusUpdatePayload({ merchantOrderId, transactionId, transactionStatus, refundAmount }) {
  const tx = compact({
    transactionId: str(transactionId),
    transactionStatus,
    reversals: refundAmount != null && amount(refundAmount) ? [{ refundAmount: amount(refundAmount) }] : null,
  })
  return compact({ merchantOrderId, transactions: [tx] })
}

/**
 * Parse an Evaluate Order 200 response.
 * riskInquiry may be an object (pinned schema) or an array (reference
 * example). Every element of an array is inspected; disagreeing decisions are
 * treated as unusable rather than picking index zero.
 * @returns {{usable: boolean, decision?: string, reason?: string, kountOrderId: string|null, transactionId: string|null, shapeConflict: boolean}}
 */
export function parseEvaluationResponse(body) {
  if (!body || typeof body !== 'object') {
    return { usable: false, reason: 'malformed_response', kountOrderId: null, transactionId: null, shapeConflict: false }
  }
  const order = body.order && typeof body.order === 'object' ? body.order : null
  const kountOrderId = str(order?.orderId)
  const transactionId = str(order?.transactions?.[0]?.transactionId)
  const ri = order?.riskInquiry
  const shapeConflict = Array.isArray(ri)
  const inquiries = Array.isArray(ri) ? ri : (ri && typeof ri === 'object' ? [ri] : [])
  const decisions = [...new Set(inquiries.map((x) => x?.decision).filter((d) => d !== undefined && d !== null))]
  if (decisions.length === 0) {
    return { usable: false, reason: 'missing_decision', kountOrderId, transactionId, shapeConflict }
  }
  if (decisions.length > 1) {
    return { usable: false, reason: 'conflicting_decisions', kountOrderId, transactionId, shapeConflict }
  }
  const decision = decisions[0]
  if (!KOUNT_DECISIONS.includes(decision)) {
    return { usable: false, reason: 'unrecognized_decision', kountOrderId, transactionId, shapeConflict }
  }
  return { usable: true, decision, kountOrderId, transactionId, shapeConflict }
}
