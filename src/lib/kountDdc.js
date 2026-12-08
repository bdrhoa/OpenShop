// Kount browser device data collection (DDC) for the storefront.
//
// - One fresh session ID per browser session (sessionStorage), generated
//   with crypto.getRandomValues: 32 hex characters, within Kount's limit.
//   A new tab/browser session gets a new ID; navigation within the session
//   keeps it, so the ID collected on any storefront page (including a deep
//   link) is the one handed to checkout.
// - Collection starts on every storefront entry (App mount), not only at
//   checkout, because hosted Stripe Checkout can be reached directly from
//   product cards, product pages and the cart.
// - Checkout waits for collection at most KOUNT_DDC_MAX_WAIT_MS before
//   redirecting. Outcomes sent to the server:
//     collected → kountSessionId + kountDdcStatus=collected
//     timeout   → kountSessionId + kountDdcStatus=timeout (the SDK started
//                 collecting for this ID; the device may or may not attach)
//     failed | disabled | unavailable → kountDdcStatus only, no ID
//   A constant, stale or fabricated ID is never sent.
import { KOUNT_DDC_MAX_WAIT_MS } from '../config/kount.js'

export const KOUNT_SESSION_STORAGE_KEY = 'openshop.kount.deviceSessionId'

let state = { status: 'idle', sessionId: null, promise: null }

function randomSessionId(cryptoObj = globalThis.crypto) {
  const bytes = new Uint8Array(16)
  cryptoObj.getRandomValues(bytes)
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}

/** Fresh per browser session; reused across navigation within it. */
export function getOrCreateKountSessionId(storage = globalThis.sessionStorage) {
  try {
    const existing = storage?.getItem(KOUNT_SESSION_STORAGE_KEY)
    if (existing && /^[a-f0-9]{32}$/.test(existing)) return existing
    const fresh = randomSessionId()
    storage?.setItem(KOUNT_SESSION_STORAGE_KEY, fresh)
    return fresh
  } catch {
    // Storage blocked: still unique for this page load, never a constant.
    return randomSessionId()
  }
}

async function defaultLoadSdk() {
  const mod = await import('@kount/kount-web-client-sdk')
  return mod.default
}

/**
 * Start DDC once per page load. Resolves to { status, sessionId }.
 *
 * @param {object} [deps]
 * @param {typeof fetch} [deps.fetchImpl]
 * @param {() => Promise<Function>} [deps.loadSdk]
 * @param {Storage} [deps.storage]
 */
export function startKountDeviceCollection(deps = {}) {
  if (state.promise) return state.promise
  const fetchImpl = deps.fetchImpl || ((...args) => globalThis.fetch(...args))
  const loadSdk = deps.loadSdk || defaultLoadSdk

  state.status = 'starting'
  state.promise = (async () => {
    let config
    try {
      const res = await fetchImpl('/api/kount/ddc-config')
      config = res.ok ? await res.json() : null
    } catch {
      config = null
    }
    if (!config) {
      state.status = 'unavailable'
      return { status: state.status, sessionId: null }
    }
    if (!config.enabled) {
      state.status = 'disabled'
      return { status: state.status, sessionId: null }
    }

    const sessionId = getOrCreateKountSessionId(deps.storage)
    try {
      const kountSDK = await loadSdk()
      const collected = new Promise((resolve) => {
        const sdk = kountSDK({
          clientID: config.clientId,
          environment: config.environment,
          isSinglePageApp: true,
          callbacks: {
            'collect-end': () => resolve(true),
          },
        }, sessionId)
        if (!sdk) resolve(false)
      })
      state.sessionId = sessionId
      state.status = 'collecting'
      const ok = await collected
      state.status = ok ? 'collected' : 'failed'
      if (!ok) state.sessionId = null
    } catch {
      state.status = 'failed'
      state.sessionId = null
    }
    return { status: state.status, sessionId: state.sessionId }
  })()
  return state.promise
}

/**
 * Fields to include in a checkout-session request. Waits for collection at
 * most `maxWaitMs`; never blocks checkout on DDC.
 */
export async function getCheckoutDeviceFields({ maxWaitMs = KOUNT_DDC_MAX_WAIT_MS, deps } = {}) {
  const pending = startKountDeviceCollection(deps)
  let timer
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(null), maxWaitMs)
  })
  const result = await Promise.race([pending, timeout])
  clearTimeout(timer)

  if (!result) {
    // Still collecting: the SDK was started for this ID.
    return state.sessionId
      ? { kountSessionId: state.sessionId, kountDdcStatus: 'timeout' }
      : { kountDdcStatus: state.status === 'starting' ? 'unavailable' : 'timeout' }
  }
  if (result.status === 'collected' && result.sessionId) {
    return { kountSessionId: result.sessionId, kountDdcStatus: 'collected' }
  }
  return { kountDdcStatus: result.status }
}

/** Test hook. */
export function resetKountDeviceCollection() {
  state = { status: 'idle', sessionId: null, promise: null }
}
