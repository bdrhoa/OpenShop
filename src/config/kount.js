export const KOUNT_WEBHOOK_PATH = '/api/kount-webhook'
export const STRIPE_WEBHOOK_PATH = '/api/stripe-webhook'
export const KOUNT_WEBHOOK_MAX_AGE_MS = 45 * 60_000
export const KOUNT_WEBHOOK_MAX_FUTURE_SKEW_MS = 5 * 60_000

const environments = {
  SANDBOX: { tokenUrl: 'https://login-uat.equifax.com/as/token', ordersUrl: 'https://api-sandbox.kount.com/commerce/v2/orders', ddcEnvironment: 'TEST' },
  PRODUCTION: { tokenUrl: 'https://login.equifax.com/as/token', ordersUrl: 'https://api.kount.com/commerce/v2/orders', ddcEnvironment: 'PROD' },
}

export const fraudSettings = [
  { key: 'KOUNT_ENABLED', label: 'Enable Kount screening', defaultValue: 'true', choices: ['false', 'true'] },
  { key: 'KOUNT_ENVIRONMENT', label: 'Kount environment', defaultValue: 'SANDBOX', choices: Object.keys(environments) },
  { key: 'KOUNT_CLIENT_ID', label: 'Kount client ID' },
  { key: 'KOUNT_API_KEY', label: 'Kount API key', secret: true },
  { key: 'KOUNT_CHANNEL', label: 'Kount channel' },
  { key: 'KOUNT_MAX_RETRIES', label: 'Kount additional attempts', defaultValue: '2', choices: ['0', '1', '2', '3'] },
  { key: 'KOUNT_FALLBACK_DECISION', label: 'Kount fallback decision', defaultValue: 'APPROVE', choices: ['APPROVE', 'DECLINE'] },
  { key: 'KOUNT_WEBHOOK_PUBLIC_KEY', label: 'Kount webhook public key (SPKI)' },
  { key: 'STRIPE_WEBHOOK_SECRET', label: 'Stripe webhook signing secret', secret: true },
]

export function validFraudSetting(field, value) {
  if (field.choices && !field.choices.includes(value)) return false
  return field.key !== 'KOUNT_API_KEY' || !/\s/.test(value)
}

export function parseFraudSettings(stored, env) {
  const settings = {}
  for (const field of fraudSettings) {
    const value = String(stored[field.key] ?? env[field.key] ?? field.defaultValue ?? '').trim()
    if (!validFraudSetting(field, value)) throw new Error(`Invalid ${field.key}`)
    settings[field.key] = value
  }
  return {
    ...environments[settings.KOUNT_ENVIRONMENT],
    enabled: settings.KOUNT_ENABLED === 'true' && Boolean(settings.KOUNT_CLIENT_ID && settings.KOUNT_API_KEY),
    environment: settings.KOUNT_ENVIRONMENT,
    clientId: settings.KOUNT_CLIENT_ID,
    apiKey: settings.KOUNT_API_KEY,
    channel: settings.KOUNT_CHANNEL,
    retries: Number(settings.KOUNT_MAX_RETRIES),
    fallback: settings.KOUNT_FALLBACK_DECISION,
    webhookKey: settings.KOUNT_WEBHOOK_PUBLIC_KEY,
    stripeWebhookSecret: settings.STRIPE_WEBHOOK_SECRET,
  }
}

const deviceStatuses = ['collected', 'reused', 'timeout', 'failed', 'unavailable', 'disabled', 'skipped']

export function fraudSiteOrigin(url) {
  try {
    const parsed = new URL(url)
    return ['http:', 'https:'].includes(parsed.protocol) ? parsed.origin : null
  } catch {
    return null
  }
}

export function fraudCheckoutMetadata(config, body, siteOrigin) {
  if (!config.enabled) return {}
  const status = deviceStatuses.includes(body.kountDdcStatus) ? body.kountDdcStatus : 'missing'
  const completed = status === 'collected' || status === 'reused'
  const hasId = (completed || status === 'timeout')
    && typeof body.kountSessionId === 'string' && /^[a-f0-9]{32}$/.test(body.kountSessionId)
  return {
    openshop_fraud: 'kount',
    openshop_fraud_site: siteOrigin,
    kount_environment: config.environment,
    kount_ddc_status: !hasId && completed ? 'missing' : status,
    ...(hasId ? { kount_session_id: body.kountSessionId } : {}),
  }
}

export const KOUNT_DDC_MAX_WAIT_MS = 2500
