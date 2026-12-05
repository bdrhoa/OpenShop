// Client-side checkout helpers.
//
// Stripe.js's redirectToCheckout() is deprecated. The server returns the
// hosted Checkout Session URL instead, and the browser simply navigates to it,
// so the storefront needs neither Stripe.js nor a publishable key.
import { getDeviceSessionId, waitForDeviceCollection } from './kountDevice.js'

export { getDeviceSessionId }

export async function goToCheckout(session) {
  if (!session?.url) {
    throw new Error('Checkout is unavailable. Please try again.')
  }
  // Give Kount device data collection a bounded chance to finish before the
  // browser leaves for hosted Checkout (never blocks beyond the bound).
  await waitForDeviceCollection()
  window.location.assign(session.url)
}

export async function redirectToCheckout(priceId) {
  const response = await fetch('/api/create-checkout-session', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ priceId, deviceSessionId: getDeviceSessionId() }),
  })
  const session = await response.json().catch(() => ({}))
  if (!response.ok || session.error) {
    throw new Error(session.error || 'Error starting checkout. Please try again.')
  }
  await goToCheckout(session)
}
