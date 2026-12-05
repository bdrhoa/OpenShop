// Public checkout routes
import { Hono } from 'hono'
import { StripeService } from '../../services/StripeService.js'
import { asyncHandler } from '../../middleware/errorHandler.js'
import { APIError, ValidationError } from '../../utils/errors.js'
import { getClientIp, parseJsonBody } from '../../utils/request.js'
import { resolveSetting } from '../../services/DeveloperSettingsService.js'
import { getKVNamespace } from '../../utils/kv.js'
import { CART_MAX_ITEMS, CART_MAX_ITEM_QUANTITY } from '../../config/index.js'
import { DEVICE_SESSION_ID_PATTERN, KOUNT_DO_BINDING, KOUNT_STRIPE_METADATA_FLAG } from '../../config/kount.js'
import {
  checkoutScreeningMode,
  processCheckout,
  registerCheckout,
} from '../../services/KountService.js'

const router = new Hono()

const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9_.:-]{8,200}$/

/**
 * Fraud-screening options for a new Checkout Session.
 * Device session id: body `deviceSessionId` or header `X-Kount-Session-Id`.
 * Attempt key: `Idempotency-Key` header, forwarded to Stripe so a repeated
 * checkout request returns the same session instead of a second one.
 */
async function checkoutOptions(c, body) {
  const rawDevice = body.deviceSessionId ?? c.req.header('X-Kount-Session-Id')
  let deviceSessionId = null
  if (rawDevice !== undefined && rawDevice !== null && rawDevice !== '') {
    if (typeof rawDevice !== 'string' || !DEVICE_SESSION_ID_PATTERN.test(rawDevice)) {
      throw new ValidationError('Invalid device session ID')
    }
    deviceSessionId = rawDevice
  }
  const rawKey = c.req.header('Idempotency-Key')
  let idempotencyKey = null
  if (rawKey) {
    if (!IDEMPOTENCY_KEY_PATTERN.test(rawKey)) throw new ValidationError('Invalid Idempotency-Key header')
    idempotencyKey = `openshop-checkout-${rawKey}`
  }

  const mode = await checkoutScreeningMode(c.env)
  if (mode.refuse) throw new APIError(mode.refuse, 503)
  return {
    fraudScreening: mode.screen,
    screeningFlagKey: KOUNT_STRIPE_METADATA_FLAG,
    deviceSessionId: mode.screen ? deviceSessionId : null,
    idempotencyKey,
  }
}

async function afterSessionCreated(c, session, options) {
  if (!options.fraudScreening) return
  const ip = getClientIp(c)
  await registerCheckout(c.env, session.id, {
    deviceSessionId: options.deviceSessionId,
    userIp: ip !== 'unknown' ? ip : null,
  })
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

  const stripeService = new StripeService(
    await resolveSetting(getKVNamespace(c.env), c.env, 'STRIPE_SECRET_KEY'),
    await resolveSetting(getKVNamespace(c.env), c.env, 'SITE_URL'),
  )
  const options = await checkoutOptions(c, body)
  const session = await stripeService.createCheckoutSession(trimmedPriceId, options)
  await afterSessionCreated(c, session, options)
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

  const stripeService = new StripeService(
    await resolveSetting(getKVNamespace(c.env), c.env, 'STRIPE_SECRET_KEY'),
    await resolveSetting(getKVNamespace(c.env), c.env, 'SITE_URL'),
  )
  const options = await checkoutOptions(c, body)
  const session = await stripeService.createCartCheckoutSession(normalizedItems, options)
  await afterSessionCreated(c, session, options)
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
  const session = await stripeService.getCheckoutSession(trimmedSessionId)

  // Post-authorization fraud screening: the buyer's return is one of the
  // triggers (with the Stripe webhook and cron recovery) that evaluates and
  // captures. Idempotent in the per-checkout Durable Object.
  if (session.status === 'complete' && c.env?.[KOUNT_DO_BINDING]) {
    try {
      const fraud = await processCheckout(c.env, trimmedSessionId, 'success_page')
      if (fraud && fraud.screened !== false) {
        session.order_status = fraud.buyerStatus || 'processing'
      }
    } catch (error) {
      console.error(JSON.stringify({ component: 'kount', event: 'success_processing_failed', message: error?.message }))
      session.order_status = 'processing'
    }
  }
  return c.json(session)
}))

export default router

