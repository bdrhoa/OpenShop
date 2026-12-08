// Registers this store's /api/stripe-webhook endpoint with Stripe from the
// admin UI ("Register Stripe webhook" in Developer settings).
//
// The Worker calls Stripe with the store's own STRIPE_SECRET_KEY and writes
// the returned signing secret straight into Developer settings
// (STRIPE_WEBHOOK_SECRET). The secret is never returned to the browser.
//
// Stripe reveals a signing secret only when an endpoint is created, so:
//   - An endpoint already at this URL + a stored secret → repair it in place
//     (subscribe the required events, re-enable). No new secret.
//   - Otherwise → create a new endpoint, store its secret, then delete any
//     older OpenShop-created endpoint at the same URL (its secret is unknown,
//     so its deliveries would only fail verification). Endpoints at this URL
//     that OpenShop did not create are left alone and reported.
//   - `rotate: true` forces the create path (new secret).
import {
  STRIPE_WEBHOOK_EVENTS,
  STRIPE_WEBHOOK_MANAGED_METADATA,
} from '../config/kount.js'
import { DeveloperSettingsService, resolveSetting } from './DeveloperSettingsService.js'
import { ValidationError } from '../utils/errors.js'

const DESCRIPTION = 'OpenShop: Kount fraud screening and refund confirmation'

function isManaged(endpoint) {
  return endpoint?.metadata?.openshop_managed === 'true'
}

/** Stripe can only deliver to a public HTTPS URL. */
export function assertDeliverableUrl(url) {
  let parsed
  try {
    parsed = new URL(url)
  } catch {
    throw new ValidationError('Set SITE_URL to the store\'s public https:// address first')
  }
  const host = parsed.hostname
  const local = host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host.endsWith('.localhost') || host.endsWith('.test')
  if (parsed.protocol !== 'https:' || local) {
    throw new ValidationError(`Stripe can only deliver to a public https:// URL (got ${parsed.origin}). Set SITE_URL to the deployed store address.`)
  }
}

export class StripeWebhookRegistrationService {
  /**
   * @param {object} deps
   * @param {import('./StripeService.js').StripeService} deps.stripeService
   * @param {KVNamespace} deps.kv
   * @param {object} deps.env
   */
  constructor({ stripeService, kv, env }) {
    this.stripe = stripeService
    this.kv = kv
    this.env = env
    this.settings = new DeveloperSettingsService(kv)
  }

  /**
   * @param {object} args
   * @param {string} args.url Public webhook URL
   * @param {boolean} [args.rotate]
   * @returns {Promise<{status:'created'|'updated', endpointId:string, url:string, events:string[], livemode:boolean, removedEndpointIds:string[], otherEndpointIds:string[]}>}
   */
  async register({ url, rotate = false }) {
    if (!this.stripe?.isConfigured || this.stripe.skipsRemoteSync) {
      throw new ValidationError('Set the Stripe secret key before registering the webhook')
    }
    assertDeliverableUrl(url)

    const sameUrl = (await this.stripe.listWebhookEndpoints()).filter((e) => e.url === url)
    const secretConfigured = Boolean(await resolveSetting(this.kv, this.env, 'STRIPE_WEBHOOK_SECRET'))
    const otherEndpointIds = sameUrl.filter((e) => !isManaged(e)).map((e) => e.id)

    // Repair in place: the stored secret stays valid.
    if (!rotate && secretConfigured && sameUrl.length > 0) {
      const target = sameUrl.find(isManaged) || sameUrl[0]
      const updated = await this.stripe.updateWebhookEndpoint(target.id, {
        events: STRIPE_WEBHOOK_EVENTS,
        description: isManaged(target) ? DESCRIPTION : undefined,
      })
      return {
        status: 'updated',
        endpointId: updated.id,
        url,
        events: [...STRIPE_WEBHOOK_EVENTS],
        livemode: Boolean(updated.livemode),
        removedEndpointIds: [],
        otherEndpointIds: otherEndpointIds.filter((id) => id !== updated.id),
      }
    }

    const created = await this.stripe.createWebhookEndpoint({
      url,
      events: STRIPE_WEBHOOK_EVENTS,
      description: DESCRIPTION,
      metadata: { ...STRIPE_WEBHOOK_MANAGED_METADATA },
    })
    if (!created?.secret) {
      await this.safeDelete(created?.id)
      throw new Error('Stripe did not return a signing secret for the new webhook endpoint')
    }

    try {
      await this.settings.update({ STRIPE_WEBHOOK_SECRET: created.secret })
    } catch (error) {
      // An endpoint whose secret we could not keep would only fail deliveries.
      await this.safeDelete(created.id)
      throw error
    }

    // Older OpenShop endpoints at this URL now have an unknown secret.
    const removedEndpointIds = []
    for (const old of sameUrl.filter(isManaged)) {
      if (await this.safeDelete(old.id)) removedEndpointIds.push(old.id)
    }

    return {
      status: 'created',
      endpointId: created.id,
      url,
      events: [...STRIPE_WEBHOOK_EVENTS],
      livemode: Boolean(created.livemode),
      removedEndpointIds,
      otherEndpointIds,
    }
  }

  async safeDelete(id) {
    if (!id) return false
    try {
      await this.stripe.deleteWebhookEndpoint(id)
      return true
    } catch (error) {
      console.error('[stripe-webhook-registration] delete failed', { id, error: error?.message })
      return false
    }
  }
}
