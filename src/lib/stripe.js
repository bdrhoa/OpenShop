// Client-side checkout helpers.
//
// Stripe.js's redirectToCheckout() is deprecated. The server returns the
// hosted Checkout Session URL instead, and the browser simply navigates to it,
// so the storefront needs neither Stripe.js nor a publishable key.

import { getCheckoutDeviceFields } from './kountDdc.js'

export function goToCheckout(session) {
  if (!session?.url) {
    throw new Error('Checkout is unavailable. Please try again.')
  }
  window.location.assign(session.url)
}

export async function redirectToCheckout(priceId) {
  return requestCheckout('/api/create-checkout-session', { priceId })
}

export async function checkoutCart(items) {
  return requestCheckout('/api/create-cart-checkout-session', { items })
}

async function requestCheckout(route, data) {
  const response = await fetch(route, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...data, ...await getCheckoutDeviceFields() }),
  })
  const session = await response.json().catch(() => ({}))
  if (!response.ok || session.error) {
    throw new Error(session.error || 'Error starting checkout. Please try again.')
  }
  goToCheckout(session)
}
