// Stripe service - handles Stripe operations
import Stripe from 'stripe'
import { SHIPPING_COUNTRIES } from '../config/index.js'
import { APIError } from '../utils/errors.js'

// Reserved local-dev sentinel from scripts/dev/build-local-config.mjs (.dev.vars).
// Exact match only: skips remote Stripe sync offline; every other key behaves normally.
export const LOCAL_NO_NETWORK_STRIPE_KEY = 'sk_test_local_no_network'

/**
 * True when no Stripe secret key is configured.
 *
 * A store with no key runs in catalogue-only mode: products can be created
 * and edited (KV writes proceed, with placeholder Stripe ids), but checkout
 * is refused. This lets a store be built out before payment credentials
 * exist, which is the usual order of operations when setting one up.
 */
export function isStripeConfigured(secretKey) {
  return typeof secretKey === 'string' && secretKey.trim() !== ''
}

/** Placeholder ids written to KV while no Stripe account is connected. */
export const UNLINKED_PRODUCT_ID = 'prod_unlinked'
export const UNLINKED_PRICE_ID = 'price_unlinked'

let warnedNoNetworkOnce = false
function warnNoNetworkOnce() {
  if (!warnedNoNetworkOnce) {
    console.warn('[StripeService] STRIPE_SECRET_KEY is the local no-network sentinel; skipping remote Stripe sync (KV writes continue)')
    warnedNoNetworkOnce = true
  }
}

let warnedNotConfiguredOnce = false
function warnNotConfiguredOnce() {
  if (!warnedNotConfiguredOnce) {
    console.warn('[StripeService] No STRIPE_SECRET_KEY set; running in catalogue-only mode (products save to KV, checkout is disabled)')
    warnedNotConfiguredOnce = true
  }
}

/** Stripe session metadata allows at most 50 keys. */
export const STRIPE_METADATA_KEY_LIMIT = 50

/**
 * Per-item keys are item_N_name / variant1 / variant2 (up to 3).
 * Reserve 3 summary keys + 2 overflow keys + 2 fraud-screening keys
 * (kount_session_id, kount_ddc_status) so the worst case stays under 50:
 * 3 + 2 + 2 + (14 * 3) = 49.
 */
export const CART_METADATA_DETAILED_ITEM_LIMIT = 14

/**
 * Checkout Session metadata carrying the browser DDC handoff to the Stripe
 * webhook. Only a validated Kount session ID is ever written; a missing or
 * failed collection is recorded as a status, never as a placeholder ID.
 *
 * @param {{kountSessionId?: string|null, ddcStatus?: string|null}} [fraudContext]
 */
export function buildFraudMetadata(fraudContext) {
  if (!fraudContext) return {}
  const metadata = {}
  if (fraudContext.kountSessionId) metadata.kount_session_id = fraudContext.kountSessionId
  if (fraudContext.ddcStatus) metadata.kount_ddc_status = fraudContext.ddcStatus
  return metadata
}

function clipMeta(value) {
  return String(value || '').slice(0, 500)
}

/**
 * Cart checkout metadata that never exceeds Stripe's 50-key limit.
 * @param {Array<{name?: string, quantity?: number, selectedVariant?: {name?: string}, selectedVariant2?: {name?: string}}>} items
 */
export function buildCartCheckoutMetadata(items) {
  const list = Array.isArray(items) ? items : []
  const metadata = {
    order_type: 'cart_checkout',
    item_count: String(list.length),
    total_quantity: String(list.reduce((sum, item) => sum + (Number(item.quantity) || 1), 0)),
  }

  const detailed = list.slice(0, CART_METADATA_DETAILED_ITEM_LIMIT)
  detailed.forEach((item, index) => {
    metadata[`item_${index}_name`] = clipMeta(item.name || `Item ${index + 1}`)
    if (item.selectedVariant?.name) {
      metadata[`item_${index}_variant1`] = clipMeta(item.selectedVariant.name)
    }
    if (item.selectedVariant2?.name) {
      metadata[`item_${index}_variant2`] = clipMeta(item.selectedVariant2.name)
    }
  })

  if (list.length > CART_METADATA_DETAILED_ITEM_LIMIT) {
    metadata.metadata_truncated = 'true'
    metadata.overflow_item_count = String(list.length - CART_METADATA_DETAILED_ITEM_LIMIT)
  }

  return metadata
}

export class StripeService {
  constructor(secretKey, siteUrl) {
    this.secretKey = secretKey
    this.isConfigured = isStripeConfigured(secretKey)
    this.isLocalNoNetwork = secretKey === LOCAL_NO_NETWORK_STRIPE_KEY
    // Constructing Stripe with an empty key throws ("Neither apiKey nor
    // config.authenticator provided"), which previously surfaced as a 500 on
    // every product write. Skip the client entirely when unconfigured; the
    // methods below no-op and checkout refuses with a clear message.
    this.stripe = this.isConfigured ? new Stripe(secretKey) : null
    this.siteUrl = siteUrl
  }

  /** Whether remote Stripe calls should be skipped for this instance. */
  get skipsRemoteSync() {
    return !this.isConfigured || this.isLocalNoNetwork
  }

  /** Emit the one-time warning matching why sync is being skipped. */
  warnSkip() {
    if (!this.isConfigured) warnNotConfiguredOnce()
    else warnNoNetworkOnce()
  }

  /**
   * Refuse checkout when no Stripe account is connected.
   *
   * Product writes degrade gracefully in catalogue-only mode, but taking
   * money must not: without a key there is no account to charge, and the
   * placeholder price ids in KV do not exist in Stripe. Failing here with an
   * explicit message beats a TypeError on a null client.
   */
  assertCheckoutAvailable() {
    if (!this.isConfigured) {
      throw new APIError('This store is not accepting payments yet.', 503)
    }
  }

  /**
   * Create a Stripe product
   */
  async createProduct(productData) {
    if (this.skipsRemoteSync) {
      this.warnSkip()
      return {
        id: this.isConfigured ? 'prod_local_no_network' : UNLINKED_PRODUCT_ID,
        name: productData.name,
        active: true,
      }
    }

    const stripeImages = Array.isArray(productData.images)
      ? productData.images
      : (productData.imageUrl ? [productData.imageUrl] : [])

    const productParams = {
      name: productData.name,
      images: stripeImages.slice(0, 8),
      type: 'good',
      tax_code: 'txcd_99999999', // Physical goods tax code
    }

    if (productData.description && String(productData.description).trim() !== '') {
      productParams.description = String(productData.description)
    }

    return await this.stripe.products.create(productParams)
  }

  /**
   * Update a Stripe product
   */
  async updateProduct(productId, updates) {
    if (this.skipsRemoteSync) {
      this.warnSkip()
      return { id: productId }
    }

    const updateParams = {
      name: updates.name,
      images: updates.images?.slice(0, 8) || [],
    }
    
    if (typeof updates.description === 'string') {
      const trimmed = updates.description.trim()
      if (trimmed) {
        updateParams.description = trimmed
      }
    }
    
    return await this.stripe.products.update(productId, updateParams)
  }

  /**
   * Archive a Stripe product
   */
  async archiveProduct(productId) {
    if (this.skipsRemoteSync) {
      this.warnSkip()
      return { id: productId, active: false }
    }
    return await this.stripe.products.update(productId, { active: false })
  }

  /**
   * Create a Stripe price
   */
  async createPrice(params) {
    if (this.skipsRemoteSync) {
      this.warnSkip()
      return { id: this.isConfigured ? 'price_local_no_network' : UNLINKED_PRICE_ID }
    }
    return await this.stripe.prices.create({
      unit_amount: Math.round(params.amount * 100),
      currency: params.currency,
      product: params.productId,
      nickname: params.nickname,
      metadata: params.metadata || {},
    })
  }

  /**
   * Archive a Stripe price
   */
  async archivePrice(priceId) {
    if (this.skipsRemoteSync) {
      this.warnSkip()
      return { id: priceId, active: false }
    }
    return await this.stripe.prices.update(priceId, { active: false })
  }

  /**
   * Create checkout session for single item
   */
  async createCheckoutSession(priceId, fraudContext) {
    this.assertCheckoutAvailable()
    const fraudMetadata = buildFraudMetadata(fraudContext)
    // Capture behavior is unchanged: hosted Checkout in `payment` mode with
    // Stripe's default automatic capture (post_immediate_capture).
    return await this.stripe.checkout.sessions.create({
      ...(Object.keys(fraudMetadata).length ? { metadata: fraudMetadata } : {}),
      payment_method_types: ['card'],
      line_items: [{ price: priceId, quantity: 1 }],
      mode: 'payment',
      shipping_address_collection: {
        allowed_countries: SHIPPING_COUNTRIES,
      },
      billing_address_collection: 'required',
      success_url: `${this.siteUrl}/success?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${this.siteUrl}/`,
    })
  }

  /**
   * Create checkout session for cart
   */
  async createCartCheckoutSession(items, fraudContext) {
    this.assertCheckoutAvailable()
    const lineItems = items.map(item => {
      // When using price IDs, you cannot set description, name, images, etc. directly
      // These must come from the price object itself
      const lineItem = {
        price: item.stripePriceId,
        quantity: item.quantity || 1,
      }

      // Note: Description, name, and images are not allowed when using price IDs
      // If you need custom descriptions, you would need to use price_data instead
      // For now, we'll rely on the product information stored in Stripe

      return lineItem
    })

    return await this.stripe.checkout.sessions.create({
      payment_method_types: ['card'],
      line_items: lineItems,
      mode: 'payment',
      shipping_address_collection: {
        allowed_countries: SHIPPING_COUNTRIES,
      },
      billing_address_collection: 'required',
      success_url: `${this.siteUrl}/success?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${this.siteUrl}/`,
      metadata: { ...buildCartCheckoutMetadata(items), ...buildFraudMetadata(fraudContext) },
    })
  }

  /**
   * Get checkout session details
   */
  async getCheckoutSession(sessionId) {
    this.assertCheckoutAvailable()
    const session = await this.stripe.checkout.sessions.retrieve(sessionId)
    return {
      id: session.id,
      amount_total: session.amount_total,
      currency: session.currency,
      customer_email: session.customer_details?.email,
      payment_status: session.payment_status,
      created: session.created
    }
  }

  /**
   * List checkout sessions with pagination
   */
  async listCheckoutSessions(options = {}) {
    const params = {
      limit: Math.min(options.limit || 25, 50),
    }
    
    if (options.cursor) {
      if (options.direction === 'prev') {
        params.ending_before = options.cursor
      } else {
        params.starting_after = options.cursor
      }
    }
    
    return await this.stripe.checkout.sessions.list(params)
  }

  /**
   * Get line items for a checkout session
   */
  async getCheckoutSessionLineItems(sessionId) {
    return await this.stripe.checkout.sessions.listLineItems(sessionId, { 
      limit: 100, 
      expand: ['data.price'] 
    })
  }

  /**
   * Get payment intent with shipping details
   */
  async getPaymentIntent(paymentIntentId) {
    return await this.stripe.paymentIntents.retrieve(paymentIntentId, {
      expand: ['shipping']
    })
  }

  /**
   * Checkout Session with the PaymentIntent and its latest Charge expanded,
   * for fraud screening (payment identity, AVS/CVV, authorization code).
   */
  async retrieveCheckoutSessionForScreening(sessionId) {
    this.assertCheckoutAvailable()
    return await this.stripe.checkout.sessions.retrieve(sessionId, {
      expand: ['payment_intent', 'payment_intent.latest_charge'],
    })
  }

  /** Checkout Session that created a PaymentIntent, if any. */
  async findCheckoutSessionByPaymentIntent(paymentIntentId) {
    this.assertCheckoutAvailable()
    const list = await this.stripe.checkout.sessions.list({ payment_intent: paymentIntentId, limit: 1 })
    return list?.data?.[0] || null
  }

  async retrieveCharge(chargeId) {
    this.assertCheckoutAvailable()
    return await this.stripe.charges.retrieve(chargeId)
  }

  /**
   * Refund a captured PaymentIntent. The idempotency key makes a repeated
   * request (redelivery, recovery after a crash) return the same refund
   * instead of moving money twice.
   */
  async createRefund({ paymentIntentId, idempotencyKey, metadata }) {
    this.assertCheckoutAvailable()
    return await this.stripe.refunds.create(
      { payment_intent: paymentIntentId, metadata },
      { idempotencyKey },
    )
  }

  async retrieveRefund(refundId) {
    this.assertCheckoutAvailable()
    return await this.stripe.refunds.retrieve(refundId)
  }

  async listRefundsForPaymentIntent(paymentIntentId) {
    this.assertCheckoutAvailable()
    const list = await this.stripe.refunds.list({ payment_intent: paymentIntentId, limit: 100 })
    return list?.data || []
  }

  /**
   * Verify a Stripe webhook signature over the original request bytes and
   * return the parsed event. Throws on a bad signature or stale timestamp.
   */
  /** All webhook endpoints on the account (auto-paginated, capped). */
  async listWebhookEndpoints({ max = 200 } = {}) {
    return await this.stripe.webhookEndpoints.list({ limit: 100 }).autoPagingToArray({ limit: max })
  }

  /**
   * Create a webhook endpoint. Stripe returns the signing secret only in this
   * response; the caller must store it before anything else.
   */
  async createWebhookEndpoint({ url, events, description, metadata }) {
    return await this.stripe.webhookEndpoints.create({
      url,
      enabled_events: [...events],
      description,
      metadata,
      // Payloads in the version this SDK (and the handlers) were written for.
      api_version: Stripe.API_VERSION,
    })
  }

  async updateWebhookEndpoint(id, { events, description, metadata }) {
    return await this.stripe.webhookEndpoints.update(id, {
      enabled_events: [...events],
      disabled: false,
      ...(description ? { description } : {}),
      ...(metadata ? { metadata } : {}),
    })
  }

  async deleteWebhookEndpoint(id) {
    return await this.stripe.webhookEndpoints.del(id)
  }

  async constructWebhookEvent(rawBody, signatureHeader, webhookSecret) {
    const client = this.stripe || new Stripe('sk_webhook_verification_only')
    return await client.webhooks.constructEventAsync(
      rawBody,
      signatureHeader,
      webhookSecret,
      undefined,
      Stripe.createSubtleCryptoProvider(),
    )
  }

  /**
   * List payment intents for analytics
   */
  async listPaymentIntents(startDate) {
    return await this.stripe.paymentIntents.list({
      created: { gte: Math.floor(startDate.getTime() / 1000) },
      limit: 100,
    })
  }
}

