// Client-side checkout helpers.
//
// Stripe.js's redirectToCheckout() is deprecated. The server returns the
// hosted Checkout Session URL instead, and the browser simply navigates to it,
// so the storefront needs neither Stripe.js nor a publishable key.
//
// Every storefront checkout entry path goes through these helpers so the
// Kount device-collection handoff (kountSessionId / kountDdcStatus) is
// attached consistently:
//   - ProductCard "Buy Now"     → redirectToCheckout(priceId)
//   - Product page "Buy Now"    → startCartCheckout([item])
//   - Cart "Checkout"           → startCartCheckout(items)
import { getCheckoutDeviceFields } from './kountDdc.js'

export function goToCheckout(session) {
  if (!session?.url) {
    throw new Error('Checkout is unavailable. Please try again.')
  }
  window.location.assign(session.url)
}

async function postCheckout(url, body, { fetchImpl = (...args) => globalThis.fetch(...args), deviceFields } = {}) {
  const device = deviceFields || await getCheckoutDeviceFields()
  const response = await fetchImpl(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...body, ...device }),
  })
  const session = await response.json().catch(() => ({}))
  if (!response.ok || session.error) {
    throw new Error(session.error || 'Error starting checkout. Please try again.')
  }
  return session
}

/** Single-item checkout (ProductCard Buy Now). */
export async function createSingleItemCheckout(priceId, options) {
  return postCheckout('/api/create-checkout-session', { priceId }, options)
}

/** Cart-style checkout (Product page Buy Now and Cart). */
export async function createCartCheckout(items, options) {
  return postCheckout('/api/create-cart-checkout-session', { items }, options)
}

export async function redirectToCheckout(priceId) {
  goToCheckout(await createSingleItemCheckout(priceId))
}

export async function startCartCheckout(items) {
  goToCheckout(await createCartCheckout(items))
}
