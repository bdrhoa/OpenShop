// Central validation for Kount settings. Pure: callers pass a resolver.
import {
  KOUNT_ENVIRONMENTS,
  KOUNT_LEGACY_OVERRIDE_KEYS,
  KOUNT_SETTING_DEFINITIONS,
} from '../config/kount.js'

export class KountConfigError extends Error {
  constructor(message, problems = []) {
    super(message)
    this.name = 'KountConfigError'
    this.problems = problems
  }
}

function blank(value) {
  return value === undefined || value === null || String(value).trim() === ''
}

function parseIntInRange(raw, { key, min, max, fallback }, problems) {
  if (blank(raw)) return fallback
  const text = String(raw).trim()
  if (!/^\d+$/.test(text)) {
    problems.push(`${key} must be an integer between ${min} and ${max}`)
    return fallback
  }
  const n = Number(text)
  if (n < min || n > max) {
    problems.push(`${key} must be between ${min} and ${max}`)
    return fallback
  }
  return n
}

/**
 * Validate one setting value the way the runtime will read it. Returns an
 * error message or null. Used by the Developer Settings save path so a value
 * the runtime would reject is refused at save time.
 */
export function validateKountSetting(key, value) {
  if (blank(value)) return null
  const problems = []
  const v = String(value).trim()
  switch (key) {
    case 'KOUNT_ENVIRONMENT':
      if (!Object.hasOwn(KOUNT_ENVIRONMENTS, v)) problems.push('KOUNT_ENVIRONMENT must be SANDBOX or PRODUCTION')
      break
    case 'KOUNT_MAX_RETRIES':
      parseIntInRange(v, { key, min: 0, max: 3, fallback: 2 }, problems)
      break
    case 'KOUNT_FALLBACK_DECISION':
      if (v !== 'APPROVE' && v !== 'DECLINE') problems.push('KOUNT_FALLBACK_DECISION must be APPROVE or DECLINE')
      break
    case 'KOUNT_DEADLINE_MS':
      parseIntInRange(v, { key, min: 1000, max: 60000, fallback: 30000 }, problems)
      break
    case 'KOUNT_ATTEMPT_TIMEOUT_MS':
      parseIntInRange(v, { key, min: 500, max: 30000, fallback: 8000 }, problems)
      break
    case 'KOUNT_CHANNEL':
      if (v.length > 64) problems.push('KOUNT_CHANNEL must be at most 64 characters')
      break
    case 'STRIPE_WEBHOOK_SECRET':
      if (!v.startsWith('whsec_')) problems.push('STRIPE_WEBHOOK_SECRET must start with whsec_')
      break
    default:
      break
  }
  return problems.length ? problems.join('; ') : null
}

/**
 * Build the effective Kount configuration.
 *
 * @param {(key: string) => Promise<string|undefined>} resolve setting resolver (KV then env)
 * @param {Record<string, unknown>} env raw Worker env, checked for legacy overrides
 * @returns {Promise<{enabled: boolean, config?: object, problems: string[]}>}
 *   enabled=false when credentials are absent (screening off).
 *   Throws KountConfigError when credentials are present but a setting is invalid.
 */
export async function loadKountConfig(resolve, env = {}) {
  const values = {}
  for (const def of KOUNT_SETTING_DEFINITIONS) {
    values[def.key] = await resolve(def.key)
  }

  const clientId = blank(values.KOUNT_CLIENT_ID) ? '' : String(values.KOUNT_CLIENT_ID).trim()
  let apiKey = blank(values.KOUNT_API_KEY) ? '' : String(values.KOUNT_API_KEY).trim()
  // The portal key is sent as-is after "Basic"; tolerate one pasted prefix.
  if (/^basic\s+/i.test(apiKey)) apiKey = apiKey.replace(/^basic\s+/i, '').trim()

  if (!clientId && !apiKey) {
    return { enabled: false, problems: [] }
  }

  const problems = []
  if (!clientId) problems.push('KOUNT_CLIENT_ID is required when KOUNT_API_KEY is set')
  if (!apiKey) problems.push('KOUNT_API_KEY is required when KOUNT_CLIENT_ID is set')

  for (const legacy of KOUNT_LEGACY_OVERRIDE_KEYS) {
    if (!blank(env?.[legacy])) {
      problems.push(`${legacy} conflicts with KOUNT_ENVIRONMENT; remove it (endpoints derive from KOUNT_ENVIRONMENT)`)
    }
  }

  for (const key of ['KOUNT_ENVIRONMENT', 'KOUNT_MAX_RETRIES', 'KOUNT_FALLBACK_DECISION', 'KOUNT_DEADLINE_MS', 'KOUNT_ATTEMPT_TIMEOUT_MS', 'KOUNT_CHANNEL']) {
    const err = validateKountSetting(key, values[key])
    if (err) problems.push(err)
  }

  if (problems.length) {
    throw new KountConfigError(`Invalid Kount configuration: ${problems.join('; ')}`, problems)
  }

  const environment = blank(values.KOUNT_ENVIRONMENT) ? 'SANDBOX' : String(values.KOUNT_ENVIRONMENT).trim()
  const endpoints = KOUNT_ENVIRONMENTS[environment]
  const ignore = []
  const config = {
    environment,
    ...endpoints,
    clientId,
    apiKey,
    channel: blank(values.KOUNT_CHANNEL) ? null : String(values.KOUNT_CHANNEL).trim(),
    maxRetries: parseIntInRange(values.KOUNT_MAX_RETRIES, { key: 'KOUNT_MAX_RETRIES', min: 0, max: 3, fallback: 2 }, ignore),
    fallbackDecision: blank(values.KOUNT_FALLBACK_DECISION) ? 'APPROVE' : String(values.KOUNT_FALLBACK_DECISION).trim(),
    deadlineMs: parseIntInRange(values.KOUNT_DEADLINE_MS, { key: 'KOUNT_DEADLINE_MS', min: 1000, max: 60000, fallback: 30000 }, ignore),
    attemptTimeoutMs: parseIntInRange(values.KOUNT_ATTEMPT_TIMEOUT_MS, { key: 'KOUNT_ATTEMPT_TIMEOUT_MS', min: 500, max: 30000, fallback: 8000 }, ignore),
    webhookPublicKey: blank(values.KOUNT_WEBHOOK_PUBLIC_KEY) ? null : String(values.KOUNT_WEBHOOK_PUBLIC_KEY),
    stripeWebhookSecret: blank(values.STRIPE_WEBHOOK_SECRET) ? null : String(values.STRIPE_WEBHOOK_SECRET).trim(),
  }
  return { enabled: true, config, problems: [] }
}

/** Non-secret summary safe for logs and admin views. */
export function describeKountConfig(config) {
  if (!config) return null
  return {
    environment: config.environment,
    ordersUrl: config.ordersUrl,
    ddcEnvironment: config.ddcEnvironment,
    clientId: config.clientId,
    channel: config.channel,
    maxRetries: config.maxRetries,
    fallbackDecision: config.fallbackDecision,
    deadlineMs: config.deadlineMs,
    attemptTimeoutMs: config.attemptTimeoutMs,
    webhookKeyConfigured: Boolean(config.webhookPublicKey),
    stripeWebhookSecretConfigured: Boolean(config.stripeWebhookSecret),
  }
}
