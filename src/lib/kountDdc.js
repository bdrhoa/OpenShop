import { KOUNT_DDC_MAX_WAIT_MS } from '../config/kount.js'

export const KOUNT_SESSION_STORAGE_KEY = 'openshop.kount.deviceSessionId'

let collection
let startedId

function deviceSessionId(environment) {
  const fresh = crypto.randomUUID().replaceAll('-', '')
  const key = `${KOUNT_SESSION_STORAGE_KEY}.${environment}`
  try {
    const saved = window.sessionStorage.getItem(key)
    let copied = false
    try {
      copied = Boolean(saved && window.opener?.sessionStorage.getItem(key) === saved)
    } catch {
      // Cross-origin openers cannot share this session storage.
    }
    if (!copied && /^[a-f0-9]{32}$/.test(saved ?? '')) return saved
    window.sessionStorage.setItem(key, fresh)
  } catch {
    // A page-scoped random ID still works when storage access is blocked.
  }
  return fresh
}

async function collect() {
  let config
  try {
    const response = await fetch('/api/kount/ddc-config', { signal: AbortSignal.timeout(2000) })
    if (response.ok) config = await response.json()
  } catch {
    return { kountDdcStatus: 'unavailable' }
  }
  if (!config) return { kountDdcStatus: 'unavailable' }
  if (!config.enabled) return { kountDdcStatus: 'disabled' }
  if (!config.clientId) return { kountDdcStatus: 'unavailable' }

  const id = deviceSessionId(config.environment)
  try {
    const { default: sdk } = await import('@kount/kount-web-client-sdk')
    return await new Promise(resolve => {
      const timer = setTimeout(() => resolve({ kountDdcStatus: 'failed' }), 7000)
      function finish(result) {
        clearTimeout(timer)
        resolve(result)
      }
      try {
        const collector = sdk({
          clientID: config.clientId,
          environment: config.environment,
          isSinglePageApp: true,
          callbacks: {
            'collect-begin': (event) => {
              if (event.SessionID === id && document.getElementById('ibody')) startedId = id
            },
            'collect-end': (event) => {
              if (startedId === id && event.SessionID === id) {
                finish({ kountSessionId: id, kountDdcStatus: 'collected' })
              } else {
                finish({ kountDdcStatus: 'failed' })
              }
            },
          },
        }, id)
        if (!collector) finish({ kountDdcStatus: 'failed' })
      } catch {
        finish({ kountDdcStatus: 'failed' })
      }
    })
  } catch {
    return { kountDdcStatus: 'failed' }
  }
}

export function startKountDeviceCollection() {
  collection ??= collect()
  return collection
}

export async function getCheckoutDeviceFields() {
  let timer
  const deadline = new Promise(resolve => {
    timer = setTimeout(() => resolve({
      kountDdcStatus: 'timeout',
      ...(startedId ? { kountSessionId: startedId } : {}),
    }), KOUNT_DDC_MAX_WAIT_MS)
  })
  try {
    return await Promise.race([startKountDeviceCollection(), deadline])
  } finally {
    clearTimeout(timer)
  }
}
