import { KOUNT_DDC_MAX_WAIT_MS } from '../config/kount.js'

export const KOUNT_SESSION_STORAGE_KEY = 'openshop.kount.deviceSessionId'

let collection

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

function readCompletedId(key) {
  try {
    return window.sessionStorage.getItem(key)
  } catch {
    return null
  }
}

function rememberCompletedId(key, id) {
  try {
    window.sessionStorage.setItem(key, id)
  } catch {
    // Collection can still be handed off for this page without tab storage.
  }
}

async function collect(attempt) {
  let config
  try {
    const response = await fetch('/api/kount/ddc-config', {
      cache: 'no-store', signal: AbortSignal.timeout(2000),
    })
    if (response.ok) config = await response.json()
  } catch {
    return { kountDdcStatus: 'unavailable' }
  }
  if (!config) return { kountDdcStatus: 'unavailable' }
  if (!config.enabled) return { kountDdcStatus: 'disabled' }
  if (!config.clientId) return { kountDdcStatus: 'unavailable' }

  const id = deviceSessionId(config.environment)
  const completedKey = `${KOUNT_SESSION_STORAGE_KEY}.${config.environment}.${config.clientId}.completed`
  try {
    const { default: sdk } = await import('@kount/kount-web-client-sdk')
    return await new Promise(resolve => {
      const timer = setTimeout(() => resolve({ kountDdcStatus: 'failed' }), 7000)
      function finish(result) {
        clearTimeout(timer)
        resolve(result)
      }
      try {
        const previousFrame = document.getElementById('ibody')
        let skipped = false
        attempt.sdk = sdk({
          clientID: config.clientId,
          environment: config.environment,
          isSinglePageApp: true,
          callbacks: {
            'collect-begin': (event) => {
              if (event.SessionID !== id) return
              const frame = document.getElementById('ibody')
              if (frame && frame !== previousFrame) attempt.startedId = id
              else skipped = true
            },
            'collect-end': (event) => {
              if (attempt.startedId === id && event.SessionID === id) {
                rememberCompletedId(completedKey, id)
                finish({ kountSessionId: id, kountDdcStatus: 'collected' })
              } else if (skipped && event.SessionID === id) {
                // The SDK emits both callbacks without an iframe when the
                // collector configuration skips collection for this session.
                finish(readCompletedId(completedKey) === id
                  ? { kountSessionId: id, kountDdcStatus: 'reused' }
                  : { kountDdcStatus: 'skipped' })
              } else {
                finish({ kountDdcStatus: 'failed' })
              }
            },
          },
        }, id)
        if (!attempt.sdk) finish({ kountDdcStatus: 'failed' })
      } catch {
        finish({ kountDdcStatus: 'failed' })
      }
    })
  } catch {
    return { kountDdcStatus: 'failed' }
  }
}

function startCollectionAttempt() {
  const attempt = {}
  attempt.result = collect(attempt).then(result => {
    attempt.status = result.kountDdcStatus
    return result
  })
  return attempt
}

export function startKountDeviceCollection() {
  collection ??= startCollectionAttempt()
  return collection.result
}

export async function getCheckoutDeviceFields() {
  if (['disabled', 'unavailable', 'failed'].includes(collection?.status)) {
    // A tab can outlive a settings change or a transient collector failure.
    // Dispose of the old SDK's scheduled collection before starting again.
    clearTimeout(collection.sdk?.orchestrateTimeoutId)
    collection = startCollectionAttempt()
  }
  const result = startKountDeviceCollection()
  const attempt = collection
  let timer
  const deadline = new Promise(resolve => {
    timer = setTimeout(() => resolve({
      kountDdcStatus: 'timeout',
      ...(attempt.startedId ? { kountSessionId: attempt.startedId } : {}),
    }), KOUNT_DDC_MAX_WAIT_MS)
  })
  try {
    return await Promise.race([result, deadline])
  } finally {
    clearTimeout(timer)
  }
}
