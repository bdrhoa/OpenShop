// Map hosted Stripe Checkout data to Kount Payments Fraud v2 order payloads.
//
// Pure functions only. Payment identity follows the maintainer payment
// policy from the Kount Developer MCP:
//   1. Full PAN is never available to OpenShop (hosted Checkout), so no KHASH.
//   2. Stripe's card `fingerprint` identifies the same card across charges
//      within one Stripe account (test and live fingerprints differ). It is
//      the persistent provider token: payment.type=TOKEN, paymentToken=fp.
//   3. Without a fingerprint but with last4: type=CREDIT_CARD, last4 only.
//   4. Otherwise type=NONE with no paymentToken.
// BIN is not exposed by Stripe Checkout and is never inferred.
// PaymentMethod/Charge IDs are per-transaction (nonpersistent) and are
// never sent as paymentToken.
//
// Timestamp fields are omitted: the published schema pattern conflicts with
// its own RFC3339 examples (MCP conflict "timestamp-pattern").

const KOUNT_CARD_BRANDS = {
  visa: 'visa',
  mastercard: 'mastercard',
  amex: 'americanexpress',
  discover: 'discover',
}

const IPV4 = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/

function str(value, max = 255) {
  if (value === undefined || value === null) return undefined
  const text = String(value).trim()
  return text ? text.slice(0, max) : undefined
}

function compact(obj) {
  if (Array.isArray(obj)) return obj.map(compact)
  if (!obj || typeof obj !== 'object') return obj
  const out = {}
  for (const [key, value] of Object.entries(obj)) {
    if (value === undefined || value === null) continue
    if (typeof value === 'object' && !Array.isArray(value)) {
      const inner = compact(value)
      if (Object.keys(inner).length === 0) continue
      out[key] = inner
    } else if (Array.isArray(value)) {
      if (value.length === 0) continue
      out[key] = compact(value)
    } else {
      out[key] = value
    }
  }
  return out
}

export function splitName(fullName) {
  const text = str(fullName)
  if (!text) return undefined
  const parts = text.split(/\s+/)
  if (parts.length === 1) return { first: parts[0] }
  return { first: parts.slice(0, -1).join(' '), family: parts[parts.length - 1] }
}

export function mapAddress(address) {
  if (!address) return undefined
  return compact({
    line1: str(address.line1),
    line2: str(address.line2),
    city: str(address.city),
    region: str(address.state),
    postalCode: str(address.postal_code),
    countryCode: str(address.country, 2),
  })
}

/** Stripe cvc_check → Kount cvvStatus. */
export function mapCvv(check) {
  if (check === 'pass') return 'MATCH'
  if (check === 'fail') return 'NO_MATCH'
  return check ? 'UNKNOWN' : undefined
}

/**
 * Stripe address checks → single AVS letter. Only unambiguous combinations
 * are mapped; partial or unchecked results are omitted rather than guessed.
 */
export function mapAvs(line1Check, postalCheck) {
  const known = (v) => v === 'pass' || v === 'fail'
  if (known(line1Check) && known(postalCheck)) {
    if (line1Check === 'pass' && postalCheck === 'pass') return 'Y'
    if (line1Check === 'pass') return 'A'
    if (postalCheck === 'pass') return 'Z'
    return 'N'
  }
  if (line1Check === 'unavailable' && postalCheck === 'unavailable') return 'U'
  return undefined
}

/** Payment identity per the maintainer payment policy (see header). */
export function mapPayment(card) {
  if (!card) return { type: 'NONE' }
  const last4 = /^\d{4}$/.test(card.last4 || '') ? card.last4 : undefined
  const common = compact({
    last4,
    cardBrand: KOUNT_CARD_BRANDS[card.brand],
    expirationMonth: Number.isInteger(card.exp_month) ? card.exp_month : undefined,
    expirationYear: Number.isInteger(card.exp_year) ? card.exp_year : undefined,
  })
  if (card.fingerprint && !card.wallet) {
    return { type: 'TOKEN', paymentToken: card.fingerprint, ...common }
  }
  if (last4) return { type: 'CREDIT_CARD', ...common }
  return { type: 'NONE' }
}

/** Shipping details across Stripe API versions. */
export function sessionShipping(session) {
  return session?.collected_information?.shipping_details || session?.shipping_details || null
}

function itemId(lineItem, index) {
  return str(lineItem?.price?.id) || str(lineItem?.id) || `item_${index}`
}

/**
 * Build the Evaluate Order body for a captured hosted-checkout order.
 *
 * @param {object} input
 * @param {object} input.session Checkout Session (payment_intent expanded with latest_charge)
 * @param {Array}  input.lineItems Checkout line items
 * @param {object} input.device { sessionId }
 * @param {string} [input.userIp]
 * @param {string} [input.channel]
 */
export function buildEvaluationPayload({ session, lineItems = [], device = {}, userIp, channel }) {
  const paymentIntent = typeof session.payment_intent === 'object' ? session.payment_intent : null
  const charge = paymentIntent && typeof paymentIntent.latest_charge === 'object' ? paymentIntent.latest_charge : null
  const card = charge?.payment_method_details?.card
  const checks = card?.checks || {}
  const customer = session.customer_details || {}
  const shipping = sessionShipping(session)

  const items = lineItems.map((li, index) => compact({
    id: itemId(li, index),
    name: str(li.description) || str(li.price?.nickname) || `Item ${index + 1}`,
    description: str(li.price?.nickname),
    price: String(
      Number.isInteger(li.price?.unit_amount)
        ? li.price.unit_amount
        : Math.round((li.amount_subtotal ?? li.amount_total ?? 0) / Math.max(1, li.quantity || 1)),
    ),
    quantity: Number.isInteger(li.quantity) ? li.quantity : 1,
    isDigital: false,
  }))
  const itemQuantities = items.map((i) => ({ id: i.id, quantity: i.quantity }))

  const billedPerson = compact({
    name: splitName(customer.name),
    emailAddress: str(customer.email),
    phoneNumber: str(customer.phone),
    address: mapAddress(customer.address),
  })

  const transaction = compact({
    processor: 'STRIPE',
    payment: mapPayment(card),
    subtotal: String(session.amount_subtotal ?? session.amount_total ?? 0),
    orderTotal: String(session.amount_total ?? 0),
    currency: str(session.currency, 3)?.toUpperCase(),
    tax: session.total_details?.amount_tax
      ? { isTaxable: true, taxAmount: String(session.total_details.amount_tax) }
      : undefined,
    billedPerson,
    // Post-authorization flow: the authorization outcome is known.
    authorizationStatus: {
      authResult: 'APPROVED',
      verificationResponse: {
        cvvStatus: mapCvv(checks.cvc_check),
        avsStatus: mapAvs(checks.address_line1_check, checks.address_postal_code_check),
      },
      processorAuthCode: str(charge?.authorization_code),
      processorTransactionId: str(charge?.id),
    },
    merchantTransactionId: str(paymentIntent?.id || session.payment_intent),
    items: itemQuantities,
  })

  const fulfillment = shipping
    ? [compact({
        type: 'SHIPPED',
        recipientPerson: {
          name: splitName(shipping.name),
          address: mapAddress(shipping.address),
        },
        items: itemQuantities,
      })]
    : undefined

  return compact({
    merchantOrderId: session.id,
    channel: str(channel),
    deviceSessionId: str(device.sessionId, 32),
    userIp: userIp && IPV4.test(userIp) ? userIp : undefined,
    items,
    fulfillment,
    transactions: [transaction],
  })
}

/**
 * Data-only body for a refused hosted-checkout attempt.
 * Issuer decline → REFUSED / DECLINED (+declineCode).
 * Radar block (never sent to the issuer) → REFUSED / UNKNOWN.
 */
export function buildRefusedAttemptPayload({ merchantOrderId, paymentIntent, charge, deviceSessionId, channel }) {
  const error = paymentIntent?.last_payment_error || {}
  const radarBlocked = charge?.outcome?.type === 'blocked'
  const card = charge?.payment_method_details?.card
  return compact({
    merchantOrderId,
    channel: str(channel),
    deviceSessionId: str(deviceSessionId, 32),
    transactions: [compact({
      processor: 'STRIPE',
      payment: mapPayment(card),
      orderTotal: String(paymentIntent?.amount ?? 0),
      currency: str(paymentIntent?.currency, 3)?.toUpperCase(),
      transactionStatus: 'REFUSED',
      authorizationStatus: {
        authResult: radarBlocked ? 'UNKNOWN' : 'DECLINED',
        declineCode: radarBlocked ? undefined : str(error.decline_code || charge?.outcome?.reason, 32),
        processorTransactionId: str(charge?.id),
      },
      merchantTransactionId: str(paymentIntent?.id),
    })],
  })
}

/** PATCH body reporting a transaction status for an existing Kount order. */
export function buildStatusUpdatePayload({ merchantOrderId, kountTransactionId, transactionStatus }) {
  return {
    merchantOrderId,
    transactions: [{ transactionId: kountTransactionId, transactionStatus }],
  }
}
