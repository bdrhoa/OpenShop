// Kount Payments Fraud (Commerce API v2) configuration.
//
// One validated selector, KOUNT_ENVIRONMENT, derives the token URL, API base
// and browser device-collection mode together (maintainer-confirmed mapping,
// Kount Developer MCP 2026-11-23). UAT and Sandbox are the same environment;
// there is deliberately no third value.
//
// Every setting here is read through resolveSetting() (Developer Settings in
// KV first, then the Worker env), so the admin UI and ENV share one
// definition, one default and one validator. See docs/KOUNT.md.

export const KOUNT_ENVIRONMENTS = Object.freeze({
  SANDBOX: Object.freeze({
    tokenUrl: 'https://login-uat.equifax.com/as/token',
    apiBaseUrl: 'https://api-sandbox.kount.com',
    ordersUrl: 'https://api-sandbox.kount.com/commerce/v2/orders',
    ddcEnvironment: 'TEST',
  }),
  PRODUCTION: Object.freeze({
    tokenUrl: 'https://login.equifax.com/as/token',
    apiBaseUrl: 'https://api.kount.com',
    ordersUrl: 'https://api.kount.com/commerce/v2/orders',
    ddcEnvironment: 'PROD',
  }),
})

export const KOUNT_TOKEN_SCOPE = 'k1_integration_api'

/** Decisions the Commerce v2 schema defines (PaymentsDecision enum). */
export const KOUNT_DECISIONS = Object.freeze(['APPROVE', 'DECLINE', 'REVIEW'])

/**
 * Setting definitions shared by ENV and the Developer Settings UI.
 * `secret` values are never returned to the browser.
 */
export const KOUNT_SETTING_DEFINITIONS = Object.freeze([
  { key: 'KOUNT_ENVIRONMENT', label: 'Kount environment (SANDBOX or PRODUCTION)', secret: false, default: 'SANDBOX' },
  { key: 'KOUNT_CLIENT_ID', label: 'Kount client ID', secret: false },
  { key: 'KOUNT_API_KEY', label: 'Kount API key', secret: true },
  { key: 'KOUNT_CHANNEL', label: 'Kount channel (optional)', secret: false },
  { key: 'KOUNT_MAX_RETRIES', label: 'Kount max retries (0-3)', secret: false, default: '2' },
  { key: 'KOUNT_FALLBACK_DECISION', label: 'Kount fallback decision (APPROVE or DECLINE)', secret: false, default: 'APPROVE' },
  { key: 'KOUNT_DEADLINE_MS', label: 'Kount total request deadline, ms (1000-60000)', secret: false, default: '30000' },
  { key: 'KOUNT_ATTEMPT_TIMEOUT_MS', label: 'Kount per-attempt timeout, ms (500-30000)', secret: false, default: '8000' },
  { key: 'KOUNT_WEBHOOK_PUBLIC_KEY', label: 'Kount webhook public key (PEM or base64 SPKI)', secret: false },
  { key: 'STRIPE_WEBHOOK_SECRET', label: 'Stripe webhook signing secret (whsec_…)', secret: true },
])

export const KOUNT_SETTING_KEYS = Object.freeze(KOUNT_SETTING_DEFINITIONS.map((d) => d.key))

/**
 * Endpoint overrides from earlier integrations. They conflict with the single
 * KOUNT_ENVIRONMENT selector and are rejected rather than silently ignored.
 */
export const KOUNT_LEGACY_OVERRIDE_KEYS = Object.freeze([
  'KOUNT_TOKEN_URL',
  'KOUNT_API_BASE_URL',
  'KOUNT_API_URL',
  'KOUNT_AUTH_URL',
])

// Webhook freshness. The Kount guide suggests 45 minutes to accommodate its
// delivery retries; future skew allows modest clock drift. Not widened by
// default — see docs/KOUNT.md "Webhook recovery".
export const KOUNT_WEBHOOK_MAX_AGE_MS = 45 * 60 * 1000
export const KOUNT_WEBHOOK_MAX_FUTURE_SKEW_MS = 5 * 60 * 1000
export const KOUNT_WEBHOOK_MAX_BODY_BYTES = 64 * 1024

/** The only unsigned event allowed, as an isolated no-op (exact match). */
export const KOUNT_TEST_PING_EVENT_TYPE = 'Webhook.TestPing'
/** Reviewer status events this integration applies. */
export const KOUNT_STATUS_EVENT_TYPES = Object.freeze(['Order.StatusChange', 'Order.Update'])

// Retry backoff shape (exponential with jitter via p-retry `randomize`).
export const KOUNT_BACKOFF_MIN_MS = 250
export const KOUNT_BACKOFF_FACTOR = 2
export const KOUNT_BACKOFF_MAX_MS = 4000

/** Recovery runs before a pending report is escalated (5-minute cron ≈ 24 h). */
export const KOUNT_REPORTING_MAX_RECOVERY_RUNS = 288

/** KV prefixes used by the integration (the Durable Object holds order state). */
export const KOUNT_KV = Object.freeze({
  PENDING_PREFIX: 'kount:pending:',
  PAYMENT_INTENT_PREFIX: 'kount:pi:',
  KOUNT_ORDER_PREFIX: 'kount:order:',
  UNROUTED_EVENT_PREFIX: 'kount:unrouted:',
})

/** Durable Object binding that serializes every write for one checkout. */
export const KOUNT_DO_BINDING = 'KOUNT_ORDERS'

/** Stripe metadata marker on sessions/PaymentIntents screened by Kount. */
export const KOUNT_STRIPE_METADATA_FLAG = 'openshop_kount'

export const DEVICE_SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/
