// Kount integration entry points for routes, the scheduled handler and the
// admin UI. Order state lives in KountOrderCoordinator (one Durable Object
// per Checkout Session); this module resolves configuration and forwards.
import { resolveSetting } from './DeveloperSettingsService.js'
import { getKVNamespace } from '../utils/kv.js'
import { loadKountConfig, KountConfigError, describeKountConfig } from '../lib/kountConfig.js'
import { publicKeyFingerprint } from '../lib/kountWebhook.js'
import { KOUNT_DO_BINDING, KOUNT_KV, KOUNT_SETTING_DEFINITIONS } from '../config/kount.js'
import { KountClient } from './KountClient.js'

export const KOUNT_WEBHOOK_PATH = '/api/webhooks/kount'
export const STRIPE_WEBHOOK_PATH = '/api/webhooks/stripe'

export function settingResolver(env) {
  const kv = getKVNamespace(env)
  return (key) => resolveSetting(kv, env, key)
}

/**
 * Browser device-data-collection settings. Enabled only when new checkouts
 * are actually screened, so the collector never runs for orders Kount will
 * not evaluate. Never includes secrets.
 * @returns {Promise<{enabled: false} | {enabled: true, clientId: string, environment: 'TEST'|'PROD'}>}
 */
export async function getDeviceCollectionConfig(env) {
  try {
    const mode = await checkoutScreeningMode(env)
    if (!mode.screen || !mode.config?.clientId || !mode.config?.ddcEnvironment) return { enabled: false }
    return { enabled: true, clientId: mode.config.clientId, environment: mode.config.ddcEnvironment }
  } catch {
    return { enabled: false }
  }
}

/**
 * Effective runtime state.
 * @returns {Promise<{enabled: boolean, config?: object, error?: string, bindingPresent: boolean}>}
 */
export async function getKountRuntime(env) {
  const bindingPresent = Boolean(env?.[KOUNT_DO_BINDING]?.idFromName)
  try {
    const loaded = await loadKountConfig(settingResolver(env), env)
    return { enabled: loaded.enabled, config: loaded.config, bindingPresent }
  } catch (error) {
    if (error instanceof KountConfigError) {
      return { enabled: false, misconfigured: true, error: error.message, problems: error.problems, bindingPresent }
    }
    throw error
  }
}

/**
 * Whether new checkouts must be screened, or refused because screening is
 * configured but cannot run safely (fail closed).
 * @returns {Promise<{screen: boolean, refuse?: string}>}
 */
export async function checkoutScreeningMode(env) {
  const rt = await getKountRuntime(env)
  if (rt.misconfigured) return { screen: false, refuse: 'Fraud screening is misconfigured; checkout is unavailable.' }
  if (!rt.enabled) return { screen: false }
  if (!rt.bindingPresent) {
    return { screen: false, refuse: `Fraud screening requires the ${KOUNT_DO_BINDING} Durable Object binding; checkout is unavailable.` }
  }
  return { screen: true, config: rt.config }
}

function coordinatorStub(env, sessionId) {
  const ns = env?.[KOUNT_DO_BINDING]
  if (!ns?.idFromName) return null
  return ns.get(ns.idFromName(sessionId))
}

/** Call one coordinator operation. Returns parsed JSON or throws. */
export async function callCoordinator(env, sessionId, op, args = {}) {
  const stub = coordinatorStub(env, sessionId)
  if (!stub) throw new Error(`${KOUNT_DO_BINDING} binding missing`)
  const res = await stub.fetch(`https://kount-coordinator/${op}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId, ...args }),
  })
  const body = await res.json().catch(() => null)
  if (!res.ok) {
    const err = new Error(`coordinator_${op}_failed`)
    err.status = res.status
    err.body = body
    throw err
  }
  return body
}

/** Snapshot for one session, or null when it was never screened. */
export async function getKountSnapshot(env, sessionId) {
  if (!coordinatorStub(env, sessionId)) return null
  try {
    return await callCoordinator(env, sessionId, 'snapshot')
  } catch (error) {
    console.error(JSON.stringify({ component: 'kount', event: 'snapshot_failed', message: error?.message }))
    // Unknown screening state must not open fulfillment.
    return { screened: true, fulfillmentAllowed: false, holdReason: 'fraud_state_unavailable' }
  }
}

/** Whether the admin may mark this order fulfilled. */
export async function fulfillmentGate(env, sessionId) {
  const snapshot = await getKountSnapshot(env, sessionId)
  if (!snapshot) return { allowed: true, snapshot: null }
  return { allowed: Boolean(snapshot.fulfillmentAllowed), holdReason: snapshot.holdReason, snapshot }
}

export async function processCheckout(env, sessionId, source) {
  return callCoordinator(env, sessionId, 'process', { source })
}

export async function registerCheckout(env, sessionId, { deviceSessionId, userIp }) {
  return callCoordinator(env, sessionId, 'register', { deviceSessionId, userIp })
}

/**
 * Recovery sweep (cron or admin): every session with outstanding work.
 * @returns {Promise<{checked: number, results: object[]}>}
 */
export async function runKountRecovery(env, { limit = 200 } = {}) {
  const kv = getKVNamespace(env)
  if (!kv || !env?.[KOUNT_DO_BINDING]) return { checked: 0, results: [] }
  const results = []
  let cursor
  do {
    const page = await kv.list({ prefix: KOUNT_KV.PENDING_PREFIX, cursor, limit: Math.min(limit, 1000) })
    for (const key of page.keys) {
      if (results.length >= limit) break
      const sessionId = key.name.slice(KOUNT_KV.PENDING_PREFIX.length)
      try {
        const r = await callCoordinator(env, sessionId, 'recover')
        results.push({ sessionId, outcome: r?.outcome })
        if (r?.outcome === 'nothing_to_recover') await kv.delete(key.name)
      } catch (error) {
        results.push({ sessionId, outcome: 'error', reason: error?.message })
      }
    }
    cursor = page.list_complete ? undefined : page.cursor
  } while (cursor && results.length < limit)
  console.log(JSON.stringify({ component: 'kount', event: 'recovery_run', checked: results.length }))
  return { checked: results.length, results }
}

/** Resolve the session that owns a PaymentIntent (KV map, then Stripe). */
export async function sessionForPaymentIntent(env, stripeService, paymentIntentId) {
  const kv = getKVNamespace(env)
  const mapped = kv ? await kv.get(`${KOUNT_KV.PAYMENT_INTENT_PREFIX}${paymentIntentId}`) : null
  if (mapped) return mapped
  try {
    return await stripeService.findCheckoutSessionIdByPaymentIntent(paymentIntentId)
  } catch {
    return null
  }
}

/** Resolve the session for a Kount order id (KV map written after evaluation). */
export async function sessionForKountOrder(env, kountOrderId) {
  const kv = getKVNamespace(env)
  if (!kv || !kountOrderId) return null
  return kv.get(`${KOUNT_KV.KOUNT_ORDER_PREFIX}${kountOrderId}`)
}

export function webhookUrls(siteUrl) {
  const base = typeof siteUrl === 'string' ? siteUrl.replace(/\/+$/, '') : ''
  return {
    kount: base ? `${base}${KOUNT_WEBHOOK_PATH}` : null,
    stripe: base ? `${base}${STRIPE_WEBHOOK_PATH}` : null,
    https: base.startsWith('https://'),
  }
}

/** Admin status view: effective non-secret settings, webhook URLs, health. */
export async function getKountStatus(env) {
  const resolve = settingResolver(env)
  const rt = await getKountRuntime(env)
  const siteUrl = await resolve('SITE_URL')
  let webhookKeyFingerprint = null
  let webhookKeyError = null
  const rawKey = await resolve('KOUNT_WEBHOOK_PUBLIC_KEY')
  if (rawKey) {
    try {
      webhookKeyFingerprint = await publicKeyFingerprint(rawKey)
    } catch (error) {
      webhookKeyError = error?.reason || 'key_parse_failure'
    }
  }
  const kv = getKVNamespace(env)
  let pendingCount = null
  if (kv) {
    const page = await kv.list({ prefix: KOUNT_KV.PENDING_PREFIX, limit: 1000 }).catch(() => null)
    pendingCount = page ? page.keys.length : null
  }
  const defaults = Object.fromEntries(KOUNT_SETTING_DEFINITIONS.filter((d) => d.default).map((d) => [d.key, d.default]))
  return {
    enabled: rt.enabled,
    misconfigured: Boolean(rt.misconfigured),
    problems: rt.problems || [],
    durableObjectBound: rt.bindingPresent,
    authorizationFlow: 'post',
    config: describeKountConfig(rt.config),
    defaults,
    webhookUrls: webhookUrls(siteUrl),
    webhookKeyFingerprint,
    webhookKeyError,
    pendingRecoveryCount: pendingCount,
  }
}

/** Admin token check (Sandbox/Production per KOUNT_ENVIRONMENT). */
export async function checkKountAuthentication(env) {
  const rt = await getKountRuntime(env)
  if (!rt.enabled) return { ok: false, reason: rt.misconfigured ? 'misconfigured' : 'not_configured' }
  return new KountClient(rt.config).checkAuthentication()
}

/** Admin read of the Kount order (by Kount order id, never merchantOrderId). */
export async function getKountProviderOrder(env, sessionId) {
  const rt = await getKountRuntime(env)
  if (!rt.enabled) return { ok: false, reason: 'not_configured' }
  const snapshot = await getKountSnapshot(env, sessionId)
  if (!snapshot?.kountOrderId) return { ok: false, reason: 'no_kount_order_id' }
  try {
    const order = await new KountClient(rt.config).getOrder(snapshot.kountOrderId)
    const ri = order?.order?.riskInquiry
    const first = Array.isArray(ri) ? ri[0] : ri
    // Summary only: no personal data from the provider record.
    return { ok: true, kountOrderId: snapshot.kountOrderId, decision: first?.decision ?? null, omniscore: first?.omniscore ?? null }
  } catch (error) {
    return { ok: false, reason: error?.reason || 'request_failed', status: error?.status ?? null }
  }
}
