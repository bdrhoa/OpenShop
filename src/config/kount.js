// Kount Payments Fraud v2 configuration.
//
// One validated definition is shared by Worker ENV, Developer Settings (KV)
// and the admin UI, so every surface applies the same defaults, allowed
// values and precedence (KV override first, then ENV, then default).
//
// Environment mapping is maintainer-confirmed (Kount Developer MCP,
// 2026-11-23): KOUNT_ENVIRONMENT selects token URL, API base and browser DDC
// mode together. "UAT" and "Sandbox" are the same environment in
// conversation; the configuration value stays SANDBOX.

export const KOUNT_ENVIRONMENTS = {
  SANDBOX: {
    tokenUrl: 'https://login-uat.equifax.com/as/token',
    apiBaseUrl: 'https://api-sandbox.kount.com',
    ordersUrl: 'https://api-sandbox.kount.com/commerce/v2/orders',
    ddcEnvironment: 'TEST',
  },
  PRODUCTION: {
    tokenUrl: 'https://login.equifax.com/as/token',
    apiBaseUrl: 'https://api.kount.com',
    ordersUrl: 'https://api.kount.com/commerce/v2/orders',
    ddcEnvironment: 'PROD',
  },
}

export const KOUNT_TOKEN_SCOPE = 'k1_integration_api'

export const KOUNT_DEFAULTS = {
  KOUNT_ENVIRONMENT: 'SANDBOX',
  KOUNT_MAX_RETRIES: 2,
  KOUNT_FALLBACK_DECISION: 'APPROVE',
}

export const KOUNT_MAX_RETRIES_MIN = 0
export const KOUNT_MAX_RETRIES_MAX = 3
export const KOUNT_FALLBACK_DECISIONS = ['APPROVE', 'DECLINE']
export const KOUNT_DECISIONS = ['APPROVE', 'DECLINE', 'REVIEW']

/**
 * Webhook freshness policy. The Kount guide suggests 45 minutes to allow
 * for delivery retries; we accept up to 5 minutes of future clock skew.
 * Both boundaries are inclusive.
 */
export const KOUNT_WEBHOOK_MAX_AGE_MS = 45 * 60 * 1000
export const KOUNT_WEBHOOK_MAX_FUTURE_SKEW_MS = 5 * 60 * 1000

/** Unsigned portal test ping. Exact match only, never a substring. */
export const KOUNT_WEBHOOK_PING_EVENT_TYPE = 'Webhook.TestPing'

/** Request budgets (milliseconds). */
export const KOUNT_EVALUATION_DEADLINE_MS = 8000
export const KOUNT_REPORTING_DEADLINE_MS = 15000
export const KOUNT_ATTEMPT_TIMEOUT_MS = 4000
export const KOUNT_RETRY_AFTER_CAP_MS = 10000

/** Browser DDC: bounded wait before redirecting to hosted Stripe Checkout. */
export const KOUNT_DDC_MAX_WAIT_MS = 2500

/** Kount device session IDs: alphanumeric, at most 32 characters. */
export const KOUNT_SESSION_ID_PATTERN = /^[A-Za-z0-9]{1,32}$/

/** DDC outcomes the browser may report alongside (or instead of) an ID. */
export const KOUNT_DDC_STATUSES = ['collected', 'timeout', 'failed', 'disabled', 'unavailable']

/** Public webhook paths (relative to SITE_URL). */
export const KOUNT_WEBHOOK_PATH = '/api/kount-webhook'
export const STRIPE_WEBHOOK_PATH = '/api/stripe-webhook'

/**
 * Stripe events /api/stripe-webhook handles. The admin "Register Stripe
 * webhook" action subscribes exactly these; keep in step with the switch in
 * src/routes/webhooks/stripe.js (a test checks they match).
 */
export const STRIPE_WEBHOOK_EVENTS = Object.freeze([
  'checkout.session.completed',
  'checkout.session.async_payment_succeeded',
  'checkout.session.async_payment_failed',
  'checkout.session.expired',
  'payment_intent.payment_failed',
  'refund.created',
  'refund.updated',
  'refund.failed',
  'charge.refund.updated',
])

/** Metadata marking a Stripe webhook endpoint OpenShop created itself. */
export const STRIPE_WEBHOOK_MANAGED_METADATA = Object.freeze({ openshop_managed: 'true', openshop_purpose: 'kount_fraud_screening' })

/**
 * Developer-settings field definitions for the Kount integration and the
 * Stripe webhook it depends on. `options` renders as a select in the admin
 * UI; `agentWritable: false` keeps the store agent from changing fraud
 * policy or provider credentials.
 */
export const KOUNT_SETTING_FIELDS = [
  {
    key: 'KOUNT_ENVIRONMENT',
    label: 'Kount environment',
    secret: false,
    options: Object.keys(KOUNT_ENVIRONMENTS),
    default: KOUNT_DEFAULTS.KOUNT_ENVIRONMENT,
    agentWritable: false,
  },
  { key: 'KOUNT_CLIENT_ID', label: 'Kount client ID', secret: false, agentWritable: false },
  { key: 'KOUNT_API_KEY', label: 'Kount API key', secret: true, agentWritable: false },
  {
    key: 'KOUNT_MAX_RETRIES',
    label: 'Kount max retries (0–3)',
    secret: false,
    options: ['0', '1', '2', '3'],
    default: String(KOUNT_DEFAULTS.KOUNT_MAX_RETRIES),
    agentWritable: false,
  },
  {
    key: 'KOUNT_FALLBACK_DECISION',
    label: 'Kount fallback decision',
    secret: false,
    options: KOUNT_FALLBACK_DECISIONS,
    default: KOUNT_DEFAULTS.KOUNT_FALLBACK_DECISION,
    agentWritable: false,
  },
  {
    key: 'KOUNT_WEBHOOK_PUBLIC_KEY',
    label: 'Kount webhook public key (PEM or base64 SPKI)',
    secret: false,
    multiline: true,
    agentWritable: false,
  },
  { key: 'KOUNT_CHANNEL', label: 'Kount channel', secret: false, agentWritable: false },
  { key: 'STRIPE_WEBHOOK_SECRET', label: 'Stripe webhook signing secret', secret: true, agentWritable: false },
]

export class KountConfigError extends Error {
  constructor(message, key) {
    super(message)
    this.name = 'KountConfigError'
    this.key = key
  }
}

/**
 * Validate one Kount setting value. Returns an error message or null.
 * Empty values are valid (they mean "fall back").
 */
export function validateKountSetting(key, value) {
  if (value === undefined || value === null || value === '') return null
  const text = String(value).trim()
  switch (key) {
    case 'KOUNT_ENVIRONMENT':
      return KOUNT_ENVIRONMENTS[text]
        ? null
        : `KOUNT_ENVIRONMENT must be one of ${Object.keys(KOUNT_ENVIRONMENTS).join(', ')} (UAT is SANDBOX)`
    case 'KOUNT_MAX_RETRIES': {
      if (!/^\d+$/.test(text)) return 'KOUNT_MAX_RETRIES must be a whole number from 0 to 3'
      const n = Number(text)
      return n >= KOUNT_MAX_RETRIES_MIN && n <= KOUNT_MAX_RETRIES_MAX
        ? null
        : 'KOUNT_MAX_RETRIES must be a whole number from 0 to 3'
    }
    case 'KOUNT_FALLBACK_DECISION':
      return KOUNT_FALLBACK_DECISIONS.includes(text)
        ? null
        : 'KOUNT_FALLBACK_DECISION must be APPROVE or DECLINE'
    case 'KOUNT_CLIENT_ID':
      return /^[A-Za-z0-9_-]{1,64}$/.test(text) ? null : 'KOUNT_CLIENT_ID has an unexpected format'
    case 'KOUNT_CHANNEL':
      return text.length <= 64 ? null : 'KOUNT_CHANNEL must be at most 64 characters'
    default:
      return null
  }
}

/**
 * Build the effective Kount configuration from already-resolved raw values
 * (KV override → ENV). Throws KountConfigError on any invalid value rather
 * than silently substituting a default.
 *
 * @param {Record<string, string|undefined>} raw
 */
export function buildKountConfig(raw = {}) {
  const pick = (key) => {
    const v = raw[key]
    return v === undefined || v === null || String(v).trim() === '' ? undefined : String(v).trim()
  }

  for (const field of KOUNT_SETTING_FIELDS) {
    const message = validateKountSetting(field.key, pick(field.key))
    if (message) throw new KountConfigError(message, field.key)
  }

  const environment = pick('KOUNT_ENVIRONMENT') ?? KOUNT_DEFAULTS.KOUNT_ENVIRONMENT
  const endpoints = KOUNT_ENVIRONMENTS[environment]
  const clientId = pick('KOUNT_CLIENT_ID')
  const apiKey = pick('KOUNT_API_KEY')

  return {
    environment,
    ...endpoints,
    clientId,
    apiKey,
    channel: pick('KOUNT_CHANNEL'),
    maxRetries: Number(pick('KOUNT_MAX_RETRIES') ?? KOUNT_DEFAULTS.KOUNT_MAX_RETRIES),
    fallbackDecision: pick('KOUNT_FALLBACK_DECISION') ?? KOUNT_DEFAULTS.KOUNT_FALLBACK_DECISION,
    webhookPublicKey: raw.KOUNT_WEBHOOK_PUBLIC_KEY ? String(raw.KOUNT_WEBHOOK_PUBLIC_KEY) : undefined,
    credentialsConfigured: Boolean(clientId && apiKey),
    ddcConfigured: Boolean(clientId),
  }
}

/** Join SITE_URL with a webhook path, tolerating a trailing slash. */
export function webhookUrl(siteUrl, path) {
  if (!siteUrl) return null
  return `${String(siteUrl).replace(/\/+$/, '')}${path}`
}
