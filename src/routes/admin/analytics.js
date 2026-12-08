// Admin analytics routes
import { Hono } from 'hono'
import { AnalyticsService } from '../../services/AnalyticsService.js'
import { StripeService } from '../../services/StripeService.js'
import { getKVNamespace } from '../../utils/kv.js'
import { asyncHandler } from '../../middleware/errorHandler.js'
import { resolveSetting } from '../../services/DeveloperSettingsService.js'
import { fulfillmentEligibility, screeningSummary } from '../../services/FraudScreeningService.js'
import { ScreeningStore } from '../../services/ScreeningStore.js'

const router = new Hono()

// Get analytics
router.get('/', asyncHandler(async (c) => {
  const period = c.req.query('period') || '30d'
  const stripeService = new StripeService(
    await resolveSetting(getKVNamespace(c.env), c.env, 'STRIPE_SECRET_KEY'),
    await resolveSetting(getKVNamespace(c.env), c.env, 'SITE_URL'),
  )
  const kvNamespace = getKVNamespace(c.env)
  const analyticsService = new AnalyticsService(stripeService, kvNamespace)
  const analytics = await analyticsService.getAnalytics(period)
  return c.json(analytics)
}))

// Get orders
router.get('/orders', asyncHandler(async (c) => {
  const limit = Math.min(parseInt(c.req.query('limit') || '25', 10), 50)
  const direction = c.req.query('direction') || 'next'
  const cursor = c.req.query('cursor') || undefined
  const showFulfilled = c.req.query('showFulfilled') === 'true'
  const fulfillmentStatus = c.req.query('status') || (showFulfilled ? 'fulfilled' : 'open')

  const stripeService = new StripeService(
    await resolveSetting(getKVNamespace(c.env), c.env, 'STRIPE_SECRET_KEY'),
    await resolveSetting(getKVNamespace(c.env), c.env, 'SITE_URL'),
  )
  const analyticsService = new AnalyticsService(stripeService)
  const kvNamespace = getKVNamespace(c.env)

  const orders = await analyticsService.getOrders({
    limit,
    direction,
    cursor,
    showFulfilled,
    fulfillmentStatus,
    kvNamespace
  })

  // Fraud screening status and server-computed fulfillment eligibility.
  if (kvNamespace && Array.isArray(orders.orders)) {
    const store = new ScreeningStore(kvNamespace)
    await Promise.all(orders.orders.map(async (order) => {
      order.fraud = screeningSummary(await store.get(order.id))
    }))
  }

  return c.json(orders)
}))

// Mark order as fulfilled
router.post('/orders/:orderId/fulfill', asyncHandler(async (c) => {
  const orderId = c.req.param('orderId')
  const kvNamespace = getKVNamespace(c.env)
  
  if (!kvNamespace) {
    throw new Error('KV namespace not available')
  }

  // Server-side fraud gate. This endpoint is the only fulfillment write path
  // (the admin UI and the store agent's fulfill_order tool both call it), so
  // unscreened, held, declined and refund-unresolved orders cannot ship.
  const store = new ScreeningStore(kvNamespace)
  const record = await store.get(orderId)
  const eligibility = fulfillmentEligibility(record)
  if (!eligibility.eligible) {
    return c.json({
      error: `Order is not eligible for fulfillment: ${eligibility.label}`,
      reason: eligibility.reason,
      fraud: screeningSummary(record),
      status: 409,
    }, 409)
  }

  const fulfillmentKey = `order_fulfillment:${orderId}`
  const fulfillmentData = {
    fulfilled: true,
    fulfilledAt: new Date().toISOString(),
    fulfilledBy: 'admin'
  }

  await kvNamespace.put(fulfillmentKey, JSON.stringify(fulfillmentData))
  await store.update(orderId, (rec) => {
    if (rec.fulfillment.released) return false
    rec.fulfillment = { released: true, releasedAt: fulfillmentData.fulfilledAt, releasedBy: 'admin' }
  })
  return c.json({ success: true, fulfillment: fulfillmentData })
}))

export default router

