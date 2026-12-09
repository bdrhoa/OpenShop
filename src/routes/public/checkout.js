// Public checkout routes
import { Hono } from 'hono'
import { StripeService } from '../../services/StripeService.js'
import { asyncHandler } from '../../middleware/errorHandler.js'
import { APIError, ValidationError } from '../../utils/errors.js'
import { parseJsonBody } from '../../utils/request.js'
import { fraudCheckoutMetadata, fraudSiteOrigin } from '../../config/kount.js'
import { fraudOrders, readFraudOrder, fulfillmentEligibility } from '../../services/FraudOrders.js'
import { getFraudSettings, resolveSetting } from '../../services/DeveloperSettingsService.js'
import { getKVNamespace } from '../../utils/kv.js'
import { CART_MAX_ITEMS, CART_MAX_ITEM_QUANTITY } from '../../config/index.js'

const router = new Hono()

async function checkoutContext(env, body) {
  const kv = getKVNamespace(env)
  const [config, stripeKey, siteUrl] = await Promise.all([
    getFraudSettings(kv, env),
    resolveSetting(kv, env, 'STRIPE_SECRET_KEY'),
    resolveSetting(kv, env, 'SITE_URL'),
  ])
  const siteOrigin = fraudSiteOrigin(siteUrl)
  if (config.enabled && (!fraudOrders(env) || !config.stripeWebhookSecret || !siteOrigin)) {
    throw new APIError('Checkout screening is temporarily unavailable.', 503)
  }
  return {
    stripeService: new StripeService(stripeKey, siteUrl),
    metadata: fraudCheckoutMetadata(config, body, siteOrigin),
  }
}

// Create checkout session (single item)
router.post('/create-checkout-session', asyncHandler(async (c) => {
  const body = await parseJsonBody(c)
  const { priceId } = body
  
  // Validate and trim priceId
  if (!priceId || typeof priceId !== 'string') {
    throw new ValidationError('Valid price ID is required')
  }
  
  const trimmedPriceId = priceId.trim()
  
  if (trimmedPriceId.length === 0) {
    throw new ValidationError('Valid price ID is required')
  }
  
  // Validate priceId format (Stripe price IDs start with price_)
  if (!trimmedPriceId.startsWith('price_')) {
    throw new ValidationError('Invalid price ID format')
  }
  
  // Limit priceId length to prevent DoS
  if (trimmedPriceId.length > 255) {
    throw new ValidationError('Price ID is too long')
  }

  const { stripeService, metadata } = await checkoutContext(c.env, body)
  const session = await stripeService.createCheckoutSession(trimmedPriceId, metadata)
  return c.json({ sessionId: session.id, url: session.url })
}))

// Create cart checkout session
router.post('/create-cart-checkout-session', asyncHandler(async (c) => {
  const body = await parseJsonBody(c)
  const { items } = body
  
  // Validate items array
  if (!items || !Array.isArray(items) || items.length === 0) {
    throw new ValidationError('Cart items are required')
  }
  
  // Limit cart size to prevent DoS
  if (items.length > CART_MAX_ITEMS) {
    throw new ValidationError('Cart size exceeds maximum allowed items')
  }
  
  // Validate and normalize each item
  const normalizedItems = items.map((item, index) => {
    if (!item || typeof item !== 'object') {
      throw new ValidationError(`Invalid cart item format at index ${index}`)
    }
    
    // Support both priceId and stripePriceId (for backward compatibility)
    const priceId = item.stripePriceId || item.priceId
    if (!priceId || typeof priceId !== 'string' || !priceId.startsWith('price_')) {
      throw new ValidationError(`Invalid price ID in cart item at index ${index}`)
    }
    
    // Validate and normalize quantity
    let quantity = item.quantity
    if (quantity === undefined || quantity === null) {
      quantity = 1
    }
    
    // Convert to integer if it's a number string
    quantity = Number.parseInt(quantity, 10)
    
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > CART_MAX_ITEM_QUANTITY) {
      throw new ValidationError(`Invalid quantity in cart item at index ${index} (must be 1-${CART_MAX_ITEM_QUANTITY}, got ${quantity})`)
    }
    
    // Return normalized item
    return {
      ...item,
      stripePriceId: priceId.trim(),
      quantity: quantity
    }
  })

  const { stripeService, metadata } = await checkoutContext(c.env, body)
  const session = await stripeService.createCartCheckoutSession(normalizedItems, metadata)
  return c.json({ sessionId: session.id, url: session.url })
}))

// Get checkout session details
router.get('/checkout-session/:sessionId', asyncHandler(async (c) => {
  const sessionId = c.req.param('sessionId')
  
  // Validate and trim sessionId
  if (!sessionId || typeof sessionId !== 'string') {
    throw new ValidationError('Invalid session ID format')
  }
  
  const trimmedSessionId = sessionId.trim()
  
  // Validate sessionId format (Stripe session IDs start with cs_)
  if (!trimmedSessionId.startsWith('cs_')) {
    throw new ValidationError('Invalid session ID format')
  }
  
  // Limit sessionId length to prevent DoS
  if (trimmedSessionId.length > 255) {
    throw new ValidationError('Session ID is too long')
  }
  
  const stripeService = new StripeService(
    await resolveSetting(getKVNamespace(c.env), c.env, 'STRIPE_SECRET_KEY'),
    await resolveSetting(getKVNamespace(c.env), c.env, 'SITE_URL'),
  )
  const session = await stripeService.getCheckoutSession(trimmedSessionId, { includeScreening: true })
  const config = await getFraudSettings(getKVNamespace(c.env), c.env)
  const order = await readFraudOrder(c.env, trimmedSessionId)
  if (config.enabled || session.screeningRequired || order) {
    const gate = fulfillmentEligibility(order, true, session.payment_status === 'paid')
    session.orderStatus = gate.eligible ? 'confirmed'
      : (order?.review === 'DECLINE' || order?.decision === 'DECLINE') ? order.paymentState
        : gate.reason === 'review' ? 'review' : 'processing'
  }
  const { screeningRequired: _internal, ...publicSession } = session
  return c.json(publicSession)
}))

export default router

