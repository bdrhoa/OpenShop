// Scheduled (cron) entry point for fraud-screening recovery.
// Same recovery as POST /api/admin/fraud/recovery.
import { FraudScreeningService } from '../services/FraudScreeningService.js'
import { StripeService } from '../services/StripeService.js'
import { resolveSetting } from '../services/DeveloperSettingsService.js'
import { getKVNamespace } from '../utils/kv.js'

export async function runScheduledFraudRecovery(env, scheduledTime) {
  const kv = getKVNamespace(env)
  if (!kv) {
    console.error('[fraud-recovery] no KV namespace; recovery skipped')
    return null
  }
  const payments = new StripeService(
    await resolveSetting(kv, env, 'STRIPE_SECRET_KEY'),
    await resolveSetting(kv, env, 'SITE_URL'),
  )
  const screening = await FraudScreeningService.create({ kv, env, payments })
  const summary = await screening.runRecovery({ now: Date.now() })
  console.log('[fraud-recovery] run complete', {
    scheduledTime: scheduledTime ? new Date(scheduledTime).toISOString() : null,
    reports: Object.keys(summary.reports).length,
    orders: Object.keys(summary.orders).length,
    deferredKount: summary.deferredKount,
    deferredStripe: summary.deferredStripe,
  })
  return summary
}
