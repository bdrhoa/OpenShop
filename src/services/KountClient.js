// Kount Payments Fraud v2 HTTP client.
//
// Responsibilities:
//   - OAuth client_credentials token with cache reuse, early refresh and a
//     single in-flight refresh per (environment, token URL, credential).
//   - Bounded retries via p-retry: exponential backoff with jitter, a
//     per-attempt timeout and one total deadline shared by token fetches,
//     401 refreshes and sleeps (no nested retry multiplication).
//   - Retry-After (seconds or HTTP date) is honoured; a wait longer than the
//     remaining deadline or the cap stops the operation instead of retrying
//     early.
//   - Response classification only. Decisions about fallback, payment and
//     fulfillment belong to FraudScreeningService.
//
// Never log bearer tokens, API keys or raw bodies.
import pRetry, { AbortError } from 'p-retry'
import {
  KOUNT_TOKEN_SCOPE,
  KOUNT_ATTEMPT_TIMEOUT_MS,
  KOUNT_RETRY_AFTER_CAP_MS,
  KOUNT_DECISIONS,
} from '../config/kount.js'

const TOKEN_EARLY_REFRESH_MS = 60000

/** Token cache scoped by environment + token URL + credential identity. */
const tokenCache = new Map()

/** Test hook: drop every cached token. */
export function resetKountTokenCache() {
  tokenCache.clear()
}

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('')
}

async function cacheKeyFor(config) {
  // The API key is hashed so the secret never appears as a map key or log.
  const credential = (await sha256Hex(`${config.clientId}:${config.apiKey}`)).slice(0, 24)
  return `${config.environment}|${config.tokenUrl}|${credential}`
}

export class KountHttpError extends Error {
  constructor(message, { status, operation, retryAfterMs, correlationId, phase } = {}) {
    super(message)
    this.name = 'KountHttpError'
    this.status = status
    this.operation = operation
    this.retryAfterMs = retryAfterMs
    this.correlationId = correlationId
    this.phase = phase // 'token' | 'request'
  }
}

export class KountTimeoutError extends Error {
  constructor(operation, { afterSend } = {}) {
    super(`Kount ${operation} attempt timed out`)
    this.name = 'KountTimeoutError'
    this.operation = operation
    // A timeout after the request left may have been processed remotely.
    this.afterSend = afterSend !== false
  }
}

export class KountDeadlineError extends Error {
  constructor(operation, reason) {
    super(`Kount ${operation} stopped: ${reason}`)
    this.name = 'KountDeadlineError'
    this.operation = operation
    this.reason = reason
  }
}

/** Parse Retry-After: delta seconds or an HTTP date. Returns ms or undefined. */
export function parseRetryAfter(value, now = Date.now()) {
  if (value === null || value === undefined || value === '') return undefined
  const text = String(value).trim()
  if (/^\d+$/.test(text)) return Number(text) * 1000
  const date = Date.parse(text)
  if (Number.isNaN(date)) return undefined
  return Math.max(0, date - now)
}

function isRetryableStatus(status) {
  return status === 408 || status === 429 || (status >= 500 && status <= 599)
}

/**
 * Classify an Evaluate Order response body. The pinned schema describes
 * riskInquiry as an object; reference examples use an array. Both are
 * accepted and the shape conflict is reported, without assuming only
 * index zero exists.
 */
export function parseEvaluationResponse(body) {
  if (!body || typeof body !== 'object' || !body.order || typeof body.order !== 'object') {
    return { kind: 'malformed_response' }
  }
  const order = body.order
  let inquiries = []
  let shapeConflict = false
  if (Array.isArray(order.riskInquiry)) {
    inquiries = order.riskInquiry.filter((r) => r && typeof r === 'object')
    shapeConflict = true
  } else if (order.riskInquiry && typeof order.riskInquiry === 'object') {
    inquiries = [order.riskInquiry]
  }

  const decisions = [...new Set(inquiries.map((r) => r.decision).filter((d) => d !== undefined))]
  const transactions = Array.isArray(order.transactions) ? order.transactions : []
  const deviceIds = inquiries.map((r) => r.device?.id).filter(Boolean)

  const base = {
    kountOrderId: typeof order.orderId === 'string' ? order.orderId : undefined,
    transactionId: transactions.find((t) => t?.transactionId)?.transactionId,
    deviceId: deviceIds[0],
    deviceReturned: deviceIds.length > 0,
    omniscore: inquiries[0]?.omniscore,
    shapeConflict,
  }

  if (decisions.length === 0) return { kind: 'missing_decision', ...base }
  if (decisions.length > 1) return { kind: 'conflicting_decisions', decisions, ...base }
  const [decision] = decisions
  if (!KOUNT_DECISIONS.includes(decision)) return { kind: 'unknown_decision', rawDecision: String(decision).slice(0, 32), ...base }
  return { kind: 'usable_decision', decision, ...base }
}

export class KountClient {
  /**
   * @param {object} config Effective config from buildKountConfig()
   * @param {object} [options]
   * @param {typeof fetch} [options.fetch]
   * @param {(ms:number)=>Promise<void>} [options.sleep]
   * @param {() => number} [options.now]
   * @param {number} [options.minTimeout] Base backoff (ms)
   * @param {number} [options.attemptTimeoutMs]
   * @param {number} [options.retryAfterCapMs]
   */
  constructor(config, options = {}) {
    this.config = config
    this.fetch = options.fetch || ((...args) => globalThis.fetch(...args))
    this.sleep = options.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)))
    this.now = options.now || (() => Date.now())
    this.minTimeout = options.minTimeout ?? 250
    this.attemptTimeoutMs = options.attemptTimeoutMs ?? KOUNT_ATTEMPT_TIMEOUT_MS
    this.retryAfterCapMs = options.retryAfterCapMs ?? KOUNT_RETRY_AFTER_CAP_MS
  }

  get configured() {
    return Boolean(this.config?.credentialsConfigured)
  }

  async fetchWithTimeout(url, init, operation, deadlineAt) {
    const remaining = deadlineAt - this.now()
    if (remaining <= 0) throw new KountDeadlineError(operation, 'deadline_exceeded')
    const timeout = Math.min(this.attemptTimeoutMs, remaining)
    const controller = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, timeout)
    try {
      return await this.fetch(url, { ...init, signal: controller.signal })
    } catch (error) {
      if (timedOut) throw new KountTimeoutError(operation)
      // Network failure: rethrow as a plain Error so p-retry treats it as retryable.
      const networkError = new Error(`Kount ${operation} network failure: ${error?.message ?? 'unknown'}`)
      networkError.name = 'KountNetworkError'
      throw networkError
    } finally {
      clearTimeout(timer)
    }
  }

  /** Fetch or reuse a bearer token. Refreshes are single-flight per scope. */
  async getToken({ deadlineAt, forceRefresh = false } = {}) {
    if (!this.configured) {
      throw new AbortError(new KountHttpError('Kount credentials are not configured', { operation: 'token', phase: 'token' }))
    }
    const key = await cacheKeyFor(this.config)
    const cached = tokenCache.get(key)
    const now = this.now()
    if (!forceRefresh && cached?.token && cached.expiresAt - TOKEN_EARLY_REFRESH_MS > now) {
      return cached.token
    }
    if (cached?.inflight) return cached.inflight

    const inflight = (async () => {
      const response = await this.fetchWithTimeout(this.config.tokenUrl, {
        method: 'POST',
        headers: {
          Authorization: `Basic ${this.config.apiKey}`,
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body: new URLSearchParams({ grant_type: 'client_credentials', scope: KOUNT_TOKEN_SCOPE }).toString(),
      }, 'token', deadlineAt ?? now + this.attemptTimeoutMs)

      if (!response.ok) {
        const retryAfterMs = parseRetryAfter(response.headers.get('Retry-After'), this.now())
        const error = new KountHttpError(`Kount token request failed (${response.status})`, {
          status: response.status, operation: 'token', phase: 'token', retryAfterMs,
        })
        // Invalid credentials and other permanent 4xx are never retried.
        if (!isRetryableStatus(response.status)) throw new AbortError(error)
        throw error
      }
      const body = await response.json().catch(() => null)
      if (!body?.access_token) {
        throw new AbortError(new KountHttpError('Kount token response missing access_token', { status: response.status, operation: 'token', phase: 'token' }))
      }
      const expiresInMs = Math.max(0, Number(body.expires_in || 0) * 1000)
      tokenCache.set(key, { token: body.access_token, expiresAt: this.now() + expiresInMs })
      return body.access_token
    })()

    tokenCache.set(key, { ...(cached || {}), inflight })
    try {
      return await inflight
    } catch (error) {
      const current = tokenCache.get(key)
      if (current?.inflight === inflight) tokenCache.delete(key)
      throw error
    }
  }

  async invalidateToken() {
    tokenCache.delete(await cacheKeyFor(this.config))
  }

  /**
   * Run one Kount operation under the shared retry budget.
   *
   * @returns {Promise<{status:number, body:any, attempts:number, correlationId?:string, ambiguousAttempts:number}>}
   */
  async request(operation, { method, url, body, deadlineMs, isWrite }) {
    const startedAt = this.now()
    const deadlineAt = startedAt + deadlineMs
    let attempts = 0
    let ambiguousAttempts = 0
    let forceRefresh = false

    const run = async () => {
      attempts++
      const token = await this.getToken({ deadlineAt, forceRefresh })
      forceRefresh = false
      let response
      try {
        response = await this.fetchWithTimeout(url, {
          method,
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: body === undefined ? undefined : JSON.stringify(body),
        }, operation, deadlineAt)
      } catch (error) {
        if (error instanceof KountTimeoutError && isWrite) ambiguousAttempts++
        throw error
      }

      const correlationId = response.headers.get('X-Correlation-Id') || undefined
      if (response.status === 401) {
        // Expired or revoked token: invalidate and refresh within the budget.
        await this.invalidateToken()
        forceRefresh = true
        throw new KountHttpError(`Kount ${operation} unauthorized`, { status: 401, operation, correlationId, phase: 'request' })
      }
      if (!response.ok) {
        const retryAfterMs = parseRetryAfter(response.headers.get('Retry-After'), this.now())
        const error = new KountHttpError(`Kount ${operation} failed (${response.status})`, {
          status: response.status, operation, correlationId, retryAfterMs, phase: 'request',
        })
        if (!isRetryableStatus(response.status)) throw new AbortError(error)
        throw error
      }
      const parsed = await response.json().catch(() => null)
      return { status: response.status, body: parsed, correlationId }
    }

    const result = await pRetry(run, {
      retries: this.config.maxRetries,
      factor: 2,
      minTimeout: this.minTimeout,
      maxTimeout: 4000,
      randomize: true,
      maxRetryTime: deadlineMs,
      onFailedAttempt: async (context) => {
        const { error, retriesLeft, retryDelay } = context
        if (retriesLeft <= 0) return
        if (error instanceof KountDeadlineError) return
        const wanted = error?.retryAfterMs
        if (wanted === undefined) return
        const remaining = deadlineAt - this.now()
        if (wanted > this.retryAfterCapMs || wanted > remaining) {
          // Never shorten Retry-After: stop/defer instead.
          error.retryAfterExceedsBudget = true
          return
        }
        const extra = Math.max(0, wanted - retryDelay)
        if (extra > 0) await this.sleep(extra)
      },
      shouldRetry: ({ error }) => {
        if (error instanceof KountDeadlineError) return false
        if (error?.retryAfterExceedsBudget) return false
        return true
      },
    }).catch((error) => {
      error.attempts = attempts
      error.ambiguousAttempts = ambiguousAttempts
      throw error
    })

    return { ...result, attempts, ambiguousAttempts }
  }

  /** POST /commerce/v2/orders?riskInquiry=true */
  async evaluateOrder(payload, { deadlineMs }) {
    return this.request('evaluate_order', {
      method: 'POST',
      url: `${this.config.ordersUrl}?riskInquiry=true`,
      body: payload,
      deadlineMs,
      isWrite: true,
    })
  }

  /** POST /commerce/v2/orders?riskInquiry=false (data-only) */
  async submitDataOnlyOrder(payload, { deadlineMs }) {
    return this.request('data_only_order', {
      method: 'POST',
      url: `${this.config.ordersUrl}?riskInquiry=false`,
      body: payload,
      deadlineMs,
      isWrite: true,
    })
  }

  /** PATCH /commerce/v2/orders/{orderId} */
  async updateOrder(kountOrderId, payload, { deadlineMs }) {
    return this.request('update_order', {
      method: 'PATCH',
      url: `${this.config.ordersUrl}/${encodeURIComponent(kountOrderId)}`,
      body: payload,
      deadlineMs,
      isWrite: true,
    })
  }

  /** GET /commerce/v2/orders/{orderId} */
  async getOrder(kountOrderId, { deadlineMs }) {
    return this.request('get_order', {
      method: 'GET',
      url: `${this.config.ordersUrl}/${encodeURIComponent(kountOrderId)}`,
      deadlineMs,
      isWrite: false,
    })
  }
}
