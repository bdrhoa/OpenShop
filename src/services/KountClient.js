import pRetry from 'p-retry'

let tokenCache

class RequestError extends Error {
  constructor(reason, { retry = false, ambiguous = false, retryAt = 0, unauthorized = false } = {}) {
    super(reason)
    Object.assign(this, { retry, ambiguous, retryAt, unauthorized })
  }
}

function retryAt(value) {
  if (!value) return 0
  const time = /^\d+$/.test(value) ? Date.now() + Number(value) * 1000 : Date.parse(value)
  return Number.isFinite(time) ? time : 0
}

async function readPatchResponse(response) {
  if (response.status !== 200) {
    await response.body?.cancel().catch(() => {})
    throw new RequestError('unexpected_patch_status', { ambiguous: true })
  }

  const text = await response.text()
  if (!text.trim()) return null

  const data = JSON.parse(text)
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new RequestError('invalid_response', { ambiguous: true })
  }
  if (data.errors != null) {
    if (typeof data.errors !== 'object') {
      throw new RequestError('invalid_response', { ambiguous: true })
    }
    if (Object.keys(data.errors).length) throw new RequestError('provider_rejected')
  }
  return data
}

async function send(url, options, deadline, write = false) {
  const remaining = deadline - Date.now()
  if (remaining <= 0) throw new RequestError('deadline')
  const signal = AbortSignal.timeout(Math.min(4000, remaining))
  let response
  try {
    response = await fetch(url, { ...options, signal, redirect: 'manual' })
  } catch {
    throw new RequestError('transport', { retry: true, ambiguous: write })
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    const { status } = response
    throw new RequestError(`http_${status}`, {
      retry: status === 408 || status === 429 || status >= 500,
      unauthorized: status === 401,
      // Returned Kount Commerce 5xx responses come from the Equifax
      // upstream network before the request reaches Kount.
      ambiguous: write && status === 408,
      retryAt: retryAt(response.headers.get('Retry-After')),
    })
  }
  try {
    if (options.method === 'PATCH') return await readPatchResponse(response)
    if (response.status === 204) return null
    return await response.json()
  } catch (error) {
    if (error instanceof RequestError) throw error
    throw new RequestError('invalid_response', { ambiguous: write })
  }
}

async function getToken(config, deadline) {
  if (!config.apiKey || !config.clientId) throw new RequestError('credentials_missing')
  if (tokenCache?.apiKey !== config.apiKey || tokenCache?.url !== config.tokenUrl
    || tokenCache?.clientId !== config.clientId) {
    tokenCache = { apiKey: config.apiKey, url: config.tokenUrl, clientId: config.clientId }
  }
  const cache = tokenCache
  if (cache.token && cache.refreshAt > Date.now()) return cache.token
  if (!cache.refresh) {
    const url = new URL(cache.url)
    url.search = new URLSearchParams({ grant_type: 'client_credentials', scope: 'k1_integration_api' })
    cache.refresh = (async () => {
      const started = Date.now()
      const data = await send(url, {
        method: 'POST',
        headers: { Authorization: `Basic ${cache.apiKey}`, 'Content-Type': 'application/x-www-form-urlencoded' },
      }, deadline)
      const lifetime = Number(data?.expires_in) * 1000
      if (!/^[A-Za-z0-9._~+/=-]+$/.test(data?.access_token ?? '') || !Number.isFinite(lifetime) || lifetime <= 0) {
        throw new RequestError('invalid_token_response')
      }
      cache.token = data.access_token
      cache.refreshAt = started + lifetime - Math.min(60_000, lifetime / 5)
      return cache.token
    })().finally(() => { cache.refresh = null })
  }
  return cache.refresh
}

export async function kountRequest(config, method, suffix, payload) {
  const deadline = Date.now() + 12_000
  let attempts = 0
  let refreshed = false
  let possibleDuplicate = false
  let latestRetryAt = 0
  try {
    const data = await pRetry(async () => {
      attempts++
      const token = await getToken(config, deadline)
      try {
        return await send(config.ordersUrl + suffix, {
          method,
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: payload === undefined ? undefined : JSON.stringify(payload),
        }, deadline, method !== 'GET')
      } catch (error) {
        if (error.unauthorized && !refreshed) {
          refreshed = true
          if (tokenCache?.token === token) tokenCache.token = null
          error.retry = true
        }
        throw error
      }
    }, {
      retries: config.retries,
      minTimeout: 150,
      maxTimeout: 1500,
      randomize: true,
      maxRetryTime: 12_000,
      shouldRetry: async ({ error }) => {
        const wait = error.retryAt - Date.now()
        // An ambiguous create has no supported lookup by merchant ID.
        if (!error.retry || (method === 'POST' && error.ambiguous) || wait > 8000 || Date.now() + Math.max(wait, 0) >= deadline) return false
        if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait))
        return true
      },
      onFailedAttempt: ({ error }) => {
        possibleDuplicate ||= Boolean(error.ambiguous)
        latestRetryAt = Math.max(latestRetryAt, error.retryAt || 0)
      },
    })
    return { data, attempts }
  } catch (error) {
    return {
      attempts,
      reason: error instanceof RequestError ? error.message : 'unexpected_error',
      ambiguous: possibleDuplicate,
      retry: Boolean(error.retry),
      retryAt: latestRetryAt,
    }
  }
}

const identifier = value => typeof value === 'string' && value.length > 0 && value.length <= 255

export function kountOrderResult(data, merchantOrderId, merchantTransactionId) {
  const order = data?.order ?? data
  if (!order || (order.merchantOrderId && order.merchantOrderId !== merchantOrderId)) {
    return { reason: 'unrecognized_order' }
  }
  const inquiries = [order.riskInquiry].flat().filter(Boolean)
  const decisions = [...new Set(inquiries.map(item => item.decision).filter(Boolean))]
  const transaction = order.transactions?.find?.(item => item.merchantTransactionId === merchantTransactionId)
    ?? (order.transactions?.length === 1 && !order.transactions[0]?.merchantTransactionId ? order.transactions[0] : undefined)
  return {
    decision: decisions.length === 1 && ['APPROVE', 'DECLINE', 'REVIEW'].includes(decisions[0]) ? decisions[0] : undefined,
    kountOrderId: identifier(order.orderId) ? order.orderId : undefined,
    kountTransactionId: identifier(transaction?.transactionId) ? transaction.transactionId : undefined,
  }
}
