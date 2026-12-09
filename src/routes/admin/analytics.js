// Admin analytics routes
import { Hono } from 'hono'
import { AnalyticsService } from '../../services/AnalyticsService.js'
import { StripeService } from '../../services/StripeService.js'
import { getKVNamespace } from '../../utils/kv.js'
import { asyncHandler } from '../../middleware/errorHandler.js'
import { fraudOrders, fraudCommand, readFraudOrder, fulfillmentEligibility } from '../../services/FraudOrders.js'
import { getFraudSettings, resolveSetting } from '../../services/DeveloperSettingsService.js'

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

  const config = await getFraudSettings(kvNamespace, c.env)
  const orders = await analyticsService.getOrders({
    limit,
    direction,
    cursor,
    showFulfilled,
    fulfillmentStatus,
    kvNamespace,
    getFraud: async (session) => {
      const order = await readFraudOrder(c.env, session.id)
      const required = config.enabled || session.metadata?.openshop_fraud === 'kount'
      return {
        fulfillment: order?.fulfillment,
        fulfillmentEligibility: fulfillmentEligibility(order, required, session.payment_status === 'paid'),
        screening: order ? {
          paymentState: order.paymentState,
          decision: order.decision,
          decisionSource: order.decisionSource,
          fallbackReason: order.fallbackReason,
          review: order.review,
          ddcStatus: order.ddcStatus,
          reporting: Object.fromEntries(Object.entries(order.reporting ?? {}).map(([key, job]) => [key, job.state])),
        } : undefined,
      }
    },
  })

  return c.json(orders)
}))

// Mark order as fulfilled
router.post('/orders/:orderId/fulfill', asyncHandler(async (c) => {
  const orderId = c.req.param('orderId')
  const kvNamespace = getKVNamespace(c.env)
  
  if (!kvNamespace) {
    throw new Error('KV namespace not available')
  }

  if (!/^cs_[A-Za-z0-9_]{1,250}$/.test(orderId)) return c.json({ error: 'Invalid checkout order ID' }, 400)
  const config = await getFraudSettings(kvNamespace, c.env)
  const stripe = new StripeService(await resolveSetting(kvNamespace, c.env, 'STRIPE_SECRET_KEY'))
  const session = await stripe.getCheckoutSession(orderId, { includeScreening: true })
  const paid = session.payment_status === 'paid'
  const required = config.enabled || session.screeningRequired
  if (fraudOrders(c.env)) return fraudCommand(c.env, 'fulfill', { id: orderId, required, paid })
  const gate = fulfillmentEligibility(null, required, paid)
  if (!gate.eligible) return c.json({ error: gate.reason }, 409)

  const fulfillmentKey = `order_fulfillment:${orderId}`
  const existing = await kvNamespace.get(fulfillmentKey, 'json')
  if (existing?.fulfilled) return c.json({ success: true, fulfillment: existing })
  const fulfillmentData = {
    fulfilled: true,
    fulfilledAt: new Date().toISOString(),
    fulfilledBy: 'admin'
  }

  await kvNamespace.put(fulfillmentKey, JSON.stringify(fulfillmentData))
  return c.json({ success: true, fulfillment: fulfillmentData })
}))

router.get('/fraud-orders/:orderId', asyncHandler(async (c) => {
  const order = await readFraudOrder(c.env, c.req.param('orderId'))
  return order ? c.json(order) : c.json({ error: 'Screening record not found' }, 404)
}))

router.post('/fraud-recovery', asyncHandler(c => fraudCommand(c.env, 'recover')))

export default router

