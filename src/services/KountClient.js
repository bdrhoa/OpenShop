// Kount Commerce v2 HTTP client.
//
// Every call (token, evaluate, data-only, update, get) goes through one
// p-retry loop with exponential backoff + jitter, a per-attempt timeout and a
// total operation deadline that includes token refreshes and sleeps. Token
// fetches run inside the same attempt, so retries never nest.
//
// Retried: network errors, timeouts, 408, 429, 5xx, and Commerce 401 (after
// invalidating the cached token). Not retried: other 4xx and token-endpoint
// credential rejections. Retry-After is honored and never shortened; when it
// would exceed the remaining deadline the call stops instead.
//
// Logs are summary-only (operation, status, attempts, reason, correlation id).
import pRetry, { AbortError } from 'p-retry'
import {
  KOUNT_BACKOFF_FACTOR,
  KOUNT_BACKOFF_MAX_MS,
  KOUNT_BACKOFF_MIN_MS,
  KOUNT_TOKEN_SCOPE,
} from '../config/kount.js'

/** Module-level token cache, scoped by environment + endpoint + credential. */
const tokenCache = new Map()
const tokenInflight = new Map()

export function __resetKountTokenCacheForTests() {
  tokenCache.clear()
  tokenInflight.clear()
}

export class KountTransportError extends Error {
  constructor(kind, { status = null, retryAfterMs = null, correlationId = null } = {}) {
    super(`kount_${kind}${status ? `_${status}` : ''}`)
    this.name = 'KountTransportError'
    this.kind = kind
    this.status = status
    this.retryAfterMs = retryAfterMs
    this.correlationId = correlationId
  }
}

function parseRetryAfter(value, nowMs) {
  if (!value) return null
  const text = String(value).trim()
  if (/^\d+$/.test(text)) return Number(text) * 1000
  const at = Date.parse(text)
  if (Number.isNaN(at)) return null
  return Math.max(0, at - nowMs)
}

function isTransientStatus(status) {
  return status === 408 || status === 429 || status >= 500
}

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('')
}

function defaultLog(event) {
  console.log(JSON.stringify({ component: 'kount', ...event }))
}

export class KountClient {
  /**
   * @param {object} config effective config from loadKountConfig()
   * @param {object} [deps]
   */
  constructor(config, { fetchImpl, now, sleep, log, random } = {}) {
    this.config = config
    this.fetchImpl = fetchImpl || ((...args) => globalThis.fetch(...args))
    this.now = now || (() => Date.now())
    this.sleep = sleep || ((ms) => new Promise((r) => setTimeout(r, ms)))
    this.log = log || defaultLog
    this.random = random
    this._cacheKeyPromise = null
  }

  async _cacheKey() {
    if (!this._cacheKeyPromise) {
      const c = this.config
      this._cacheKeyPromise = sha256Hex(c.apiKey).then((h) => `${c.environment}|${c.tokenUrl}|${c.clientId}|${h.slice(0, 16)}`)
    }
    return this._cacheKeyPromise
  }

  async invalidateToken() {
    tokenCache.delete(await this._cacheKey())
  }

  /** One token acquisition attempt (no retry of its own). */
  async _getToken(timeoutMs) {
    const key = await this._cacheKey()
    const cached = tokenCache.get(key)
    if (cached && cached.expiresAt > this.now()) return cached.token
    if (tokenInflight.has(key)) return tokenInflight.get(key)

    const p = (async () => {
      let res
      try {
        res = await this.fetchImpl(this.config.tokenUrl, {
          method: 'POST',
          headers: {
            Authorization: `Basic ${this.config.apiKey}`,
            'Content-Type': 'application/x-www-form-urlencoded',
            Accept: 'application/json',
          },
          body: `grant_type=client_credentials&scope=${encodeURIComponent(KOUNT_TOKEN_SCOPE)}`,
          signal: AbortSignal.timeout(timeoutMs),
        })
      } catch (error) {
        throw new KountTransportError(error?.name === 'TimeoutError' ? 'token_timeout' : 'token_network')
      }
      if (res.status === 400 || res.status === 401 || res.status === 403) {
        // Invalid credentials: retrying cannot help.
        throw new AbortError(new KountTransportError('auth_failed', { status: res.status }))
      }
      if (!res.ok) {
        if (isTransientStatus(res.status)) {
          throw new KountTransportError('token_transient', { status: res.status, retryAfterMs: parseRetryAfter(res.headers.get('Retry-After'), this.now()) })
        }
        throw new AbortError(new KountTransportError('auth_failed', { status: res.status }))
      }
      let json
      try {
        json = await res.json()
      } catch {
        throw new KountTransportError('token_malformed')
      }
      if (!json || typeof json.access_token !== 'string' || !json.access_token) {
        throw new KountTransportError('token_malformed')
      }
      const ttlMs = Math.max(0, Number(json.expires_in) || 0) * 1000
      const skew = Math.min(60000, ttlMs * 0.1)
      tokenCache.set(key, { token: json.access_token, expiresAt: this.now() + ttlMs - skew })
      return json.access_token
    })()
    tokenInflight.set(key, p)
    try {
      return await p
    } finally {
      tokenInflight.delete(key)
    }
  }

  /**
   * Run one Commerce API operation under the shared retry budget.
   * Resolves { status, json, parseFailed, correlationId, attempts, uncertainSend, tokenRefreshes }.
   * Rejects with KountRequestFailure.
   */
  async _call({ op, method, url, body }) {
    const { maxRetries, deadlineMs, attemptTimeoutMs } = this.config
    const deadline = this.now() + deadlineMs
    const stats = { attempts: 0, uncertainSend: false, tokenRefreshes: 0, lastStatus: null }

    const attempt = async (attemptNumber) => {
      stats.attempts = attemptNumber
      const remaining = deadline - this.now()
      if (remaining <= 0) throw new AbortError(new KountTransportError('deadline'))
      const timeoutMs = Math.max(1, Math.min(attemptTimeoutMs, remaining))
      const token = await this._getToken(timeoutMs)

      let res
      try {
        res = await this.fetchImpl(url, {
          method,
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: 'application/json',
            ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          },
          body: body !== undefined ? JSON.stringify(body) : undefined,
          signal: AbortSignal.timeout(timeoutMs),
        })
      } catch (error) {
        // The request may have reached Kount before the failure. A POST may
        // therefore have created an order; record the uncertainty.
        if (method !== 'GET') stats.uncertainSend = true
        throw new KountTransportError(error?.name === 'TimeoutError' || error?.name === 'AbortError' ? 'timeout' : 'network')
      }

      stats.lastStatus = res.status
      const correlationId = res.headers.get('X-Correlation-Id')
      if (res.status === 401) {
        await this.invalidateToken()
        stats.tokenRefreshes++
        throw new KountTransportError('unauthorized', { status: 401, correlationId })
      }
      if (isTransientStatus(res.status)) {
        throw new KountTransportError('transient', { status: res.status, correlationId, retryAfterMs: parseRetryAfter(res.headers.get('Retry-After'), this.now()) })
      }
      if (!res.ok) {
        throw new AbortError(new KountTransportError('permanent', { status: res.status, correlationId }))
      }

      let json = null
      let parseFailed = false
      const text = await res.text().catch(() => '')
      if (text) {
        try {
          json = JSON.parse(text)
        } catch {
          parseFailed = true
        }
      }
      return { status: res.status, json, parseFailed, correlationId }
    }

    try {
      const result = await pRetry(attempt, {
        retries: maxRetries,
        factor: KOUNT_BACKOFF_FACTOR,
        minTimeout: KOUNT_BACKOFF_MIN_MS,
        maxTimeout: KOUNT_BACKOFF_MAX_MS,
        randomize: true,
        maxRetryTime: deadlineMs,
        onFailedAttempt: async ({ error, retriesLeft, retryDelay }) => {
          const kind = error?.kind || 'error'
          this.log({ op, event: 'attempt_failed', attempt: stats.attempts, kind, status: error?.status ?? null, retriesLeft })
          const retryAfterMs = error?.retryAfterMs
          if (retriesLeft > 0 && typeof retryAfterMs === 'number' && retryAfterMs > retryDelay) {
            const remaining = deadline - this.now()
            if (retryAfterMs > remaining) {
              // Never retry early; stop instead and let the caller defer.
              throw new KountTransportError('retry_after_exceeds_deadline', { status: error.status })
            }
            await this.sleep(retryAfterMs - retryDelay)
          }
        },
      })
      this.log({ op, event: 'ok', status: result.status, attempts: stats.attempts, correlationId: result.correlationId })
      return { ...result, ...stats }
    } catch (error) {
      const failure = new KountRequestFailure(error, stats)
      this.log({ op, event: 'failed', reason: failure.reason, status: failure.status, attempts: stats.attempts, uncertainSend: stats.uncertainSend })
      throw failure
    }
  }

  /**
   * Evaluate Order (riskInquiry=true). Never throws for transport problems:
   * returns { usable:false, reason } so the caller can apply the fallback.
   */
  async evaluateOrder(payload) {
    const url = `${this.config.ordersUrl}?riskInquiry=true`
    try {
      const r = await this._call({ op: 'evaluate_order', method: 'POST', url, body: payload })
      return { transport: 'ok', status: r.status, json: r.parseFailed ? null : r.json, correlationId: r.correlationId, attempts: r.attempts, uncertainSend: r.uncertainSend, tokenRefreshes: r.tokenRefreshes }
    } catch (failure) {
      return { transport: 'failed', reason: failure.reason, status: failure.status, attempts: failure.attempts, uncertainSend: failure.uncertainSend, tokenRefreshes: failure.tokenRefreshes }
    }
  }

  /** Data-only order (riskInquiry=false). Returns a reporting state. */
  async submitDataOnly(payload) {
    const url = `${this.config.ordersUrl}?riskInquiry=false`
    try {
      const r = await this._call({ op: 'data_only_order', method: 'POST', url, body: payload })
      const orderId = r.json?.order?.orderId
      if (!orderId) return { state: 'unknown', reason: 'unusable_acknowledgment', attempts: r.attempts }
      return { state: 'confirmed', kountOrderId: orderId, attempts: r.attempts }
    } catch (failure) {
      return { state: failure.permanent ? 'rejected' : (failure.uncertainSend ? 'unknown' : 'pending'), reason: failure.reason, status: failure.status, attempts: failure.attempts }
    }
  }

  /** Update Order (PATCH). PATCH sets state, so a replay after timeout is safe. */
  async updateOrder(kountOrderId, payload) {
    const url = `${this.config.ordersUrl}/${encodeURIComponent(kountOrderId)}`
    try {
      const r = await this._call({ op: 'update_order', method: 'PATCH', url, body: payload })
      return { state: 'confirmed', attempts: r.attempts, status: r.status }
    } catch (failure) {
      return { state: failure.permanent ? 'rejected' : 'pending', reason: failure.reason, status: failure.status, attempts: failure.attempts }
    }
  }

  /** Get Order by Kount order ID (never by merchantOrderId). */
  async getOrder(kountOrderId) {
    const url = `${this.config.ordersUrl}/${encodeURIComponent(kountOrderId)}`
    const r = await this._call({ op: 'get_order', method: 'GET', url })
    return r.json
  }

  /** Acquire a token under the retry policy (admin connectivity check). */
  async checkAuthentication() {
    const deadline = this.now() + this.config.deadlineMs
    let attempts = 0
    try {
      await pRetry(async (n) => {
        attempts = n
        const remaining = deadline - this.now()
        if (remaining <= 0) throw new AbortError(new KountTransportError('deadline'))
        await this.invalidateToken()
        return this._getToken(Math.min(this.config.attemptTimeoutMs, remaining))
      }, {
        retries: this.config.maxRetries,
        factor: KOUNT_BACKOFF_FACTOR,
        minTimeout: KOUNT_BACKOFF_MIN_MS,
        maxTimeout: KOUNT_BACKOFF_MAX_MS,
        randomize: true,
        maxRetryTime: this.config.deadlineMs,
      })
      return { ok: true, attempts }
    } catch (error) {
      const f = new KountRequestFailure(error, { attempts })
      return { ok: false, reason: f.reason, status: f.status, attempts }
    }
  }
}

export class KountRequestFailure extends Error {
  constructor(error, stats) {
    const base = error instanceof AbortError ? error.originalError : error
    const kind = base?.kind || 'error'
    super(`kount_request_failed:${kind}`)
    this.name = 'KountRequestFailure'
    this.kind = kind
    this.status = base?.status ?? stats?.lastStatus ?? null
    this.permanent = kind === 'permanent' || kind === 'auth_failed'
    this.attempts = stats?.attempts ?? 0
    this.uncertainSend = Boolean(stats?.uncertainSend)
    this.tokenRefreshes = stats?.tokenRefreshes ?? 0
    this.reason = kind === 'permanent' ? `rejected_${this.status}`
      : kind === 'auth_failed' ? 'authentication_failed'
        : kind === 'unauthorized' ? 'unauthorized_after_refresh'
          : kind === 'retry_after_exceeds_deadline' ? 'retry_after_exceeds_deadline'
            : kind === 'deadline' ? 'deadline_exceeded'
              : this.uncertainSend ? 'no_response_outcome_unknown'
                : 'transient_exhausted'
  }
}
