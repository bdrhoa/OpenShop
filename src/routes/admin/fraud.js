// Admin fraud-screening routes (behind admin auth).
//
//   GET  /api/admin/fraud/orders/:orderId   screening summary + eligibility
//   POST /api/admin/fraud/recovery          run independent recovery now
//                                           (same entry point as the cron)
import { Hono } from 'hono'
import { FraudScreeningService, screeningSummary } from '../../services/FraudScreeningService.js'
import { StripeService } from '../../services/StripeService.js'
import { resolveSetting } from '../../services/DeveloperSettingsService.js'
import { getKVNamespace } from '../../utils/kv.js'
import { asyncHandler } from '../../middleware/errorHandler.js'

const router = new Hono()

async function createScreening(c) {
  const kv = getKVNamespace(c.env)
  const payments = new StripeService(
    await resolveSetting(kv, c.env, 'STRIPE_SECRET_KEY'),
    await resolveSetting(kv, c.env, 'SITE_URL'),
  )
  return FraudScreeningService.create({ kv, env: c.env, payments })
}

router.get('/orders/:orderId', asyncHandler(async (c) => {
  const screening = await createScreening(c)
  const record = await screening.getRecord(c.req.param('orderId'))
  if (!record) {
    return c.json({ orderId: c.req.param('orderId'), ...screeningSummary(null) })
  }
  return c.json({ orderId: record.orderId, ...screeningSummary(record) })
}))

router.post('/recovery', asyncHandler(async (c) => {
  const screening = await createScreening(c)
  const summary = await screening.runRecovery()
  return c.json({ ok: true, summary })
}))

export default router
