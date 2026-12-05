// Kount device data collection (DDC) for the storefront.
//
// Hosted Stripe Checkout is reachable by direct links, so collection starts on
// every storefront entry (main.jsx), not only on a checkout page. One device
// session id per browser session (sessionStorage) is shared by the collector
// and every checkout request, so the server attaches the same id to the
// Kount evaluation. Before redirecting to Stripe the storefront waits, for a
// bounded time, for the collector's `collect-end`.
//
// The SDK (@kount/kount-web-client-sdk) is loaded lazily into its own chunk;
// see scripts/kount-ddc-assets.js for why that chunk is never committed or
// released. Every failure is contained: checkout never breaks because
// collection did not run. Outcomes are distinct so they can be diagnosed:
//   disabled | config_unavailable | sdk_load_failed | start_failed |
//   collected | timeout (from waitForDeviceCollection only)

const DEVICE_SESSION_STORAGE_KEY = 'openshop.kount.deviceSessionId'
const DEVICE_SESSION_ID_RE = /^[A-Za-z0-9_-]{1,64}$/
export const DEVICE_COLLECTION_WAIT_MS = 2000

/** One fresh id per browser session, kept across navigation and the Checkout handoff. */
export function getDeviceSessionId() {
  try {
    const existing = window.sessionStorage.getItem(DEVICE_SESSION_STORAGE_KEY)
    if (existing && DEVICE_SESSION_ID_RE.test(existing)) return existing
    const bytes = new Uint8Array(16)
    window.crypto.getRandomValues(bytes)
    const id = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
    window.sessionStorage.setItem(DEVICE_SESSION_STORAGE_KEY, id)
    return id
  } catch {
    return undefined
  }
}

function log(outcome, detail) {
  // Outcome codes only; never ids beyond what the page already shows.
  console.info(`[kount-ddc] ${outcome}${detail ? `: ${detail}` : ''}`)
}

let collection = null

const defaultLoadSdk = () => import('@kount/kount-web-client-sdk').then((m) => m.default)

const defaultFetchConfig = async () => {
  const res = await fetch('/api/kount/device-config', { headers: { Accept: 'application/json' } })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return res.json()
}

/**
 * Start collection once per page load. Returns a promise of the outcome that
 * never rejects. Safe to call repeatedly (later calls share the first run).
 */
export function startDeviceCollection({ fetchConfig = defaultFetchConfig, loadSdk = defaultLoadSdk } = {}) {
  if (collection) return collection
  collection = (async () => {
    let config
    try {
      config = await fetchConfig()
    } catch (error) {
      log('config_unavailable', error?.message)
      return 'config_unavailable'
    }
    if (!config?.enabled) return 'disabled'

    const sessionId = getDeviceSessionId()
    if (!sessionId) {
      log('start_failed', 'no session storage')
      return 'start_failed'
    }

    let kountSDK
    try {
      kountSDK = await loadSdk()
    } catch (error) {
      log('sdk_load_failed', error?.message)
      return 'sdk_load_failed'
    }
    if (typeof kountSDK !== 'function') {
      log('sdk_load_failed', 'missing export')
      return 'sdk_load_failed'
    }

    return new Promise((resolve) => {
      try {
        const sdk = kountSDK({
          clientID: config.clientId,
          environment: config.environment,
          isSinglePageApp: true,
          isDebugEnabled: false,
          callbacks: {
            'collect-end': () => {
              log('collected')
              resolve('collected')
            },
          },
        }, sessionId)
        // The SDK returns its instance, or false when it refuses to start.
        if (!sdk) {
          log('start_failed', 'sdk refused config')
          resolve('start_failed')
        }
      } catch (error) {
        log('start_failed', error?.message)
        resolve('start_failed')
      }
    })
  })()
  return collection
}

/**
 * Wait for collection to finish, at most `timeoutMs`. Never rejects and never
 * blocks checkout for longer than the bound.
 */
export async function waitForDeviceCollection(timeoutMs = DEVICE_COLLECTION_WAIT_MS) {
  const run = collection || startDeviceCollection()
  let timer
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve('timeout'), timeoutMs)
  })
  try {
    return await Promise.race([run, timeout])
  } finally {
    clearTimeout(timer)
  }
}

/** Test hook. */
export function __resetDeviceCollectionForTests() {
  collection = null
}
