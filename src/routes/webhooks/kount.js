import { Hono } from 'hono'
import { getFraudSettings } from '../../services/DeveloperSettingsService.js'
import { fraudCommand } from '../../services/FraudOrders.js'
import { deriveEventId, verifyKountWebhook } from '../../lib/kountWebhook.js'
import { getKVNamespace } from '../../utils/kv.js'

const router = new Hono()

router.post('/', async (c) => {
  const config = await getFraudSettings(getKVNamespace(c.env), c.env)
  if (!config.webhookKey) return c.json({ error: 'Kount public key unavailable' }, 503)
  const body = new Uint8Array(await c.req.arrayBuffer())
  const timestamp = c.req.header('X-Event-Timestamp')
  try {
    await verifyKountWebhook({
      publicKey: config.webhookKey, timestamp, signature: c.req.header('X-Event-Signature'), body, nowMs: Date.now(),
    })
  } catch (error) {
    const reason = error.reason ?? 'verification_failed'
    return c.json({ error: reason }, reason.startsWith('key_') ? 503 : 401)
  }
  let payload
  try {
    payload = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body))
  } catch {
    return c.json({ error: 'Invalid webhook JSON' }, 400)
  }
  if (!payload || typeof payload !== 'object') return c.json({ error: 'Invalid webhook event' }, 400)
  if (!['Order.Update', 'Order.StatusChange'].includes(payload.eventType) || payload.fieldName !== 'status') {
    return c.json({ received: true, outcome: 'ignored' })
  }
  const value = String(payload.newValue).trim().toUpperCase()
  const decision = ['APPROVE', 'APPROVED'].includes(value) ? 'APPROVE'
    : ['DECLINE', 'DECLINED'].includes(value) ? 'DECLINE' : null
  if (!decision || (payload.oldValue && String(payload.oldValue).trim().toUpperCase() !== 'REVIEW')) {
    return c.json({ received: true, outcome: 'ignored' })
  }
  if (typeof payload.kountOrderId !== 'string' || !payload.kountOrderId || payload.kountOrderId.length > 255) {
    return c.json({ error: 'Missing Kount order ID' }, 400)
  }
  return fraudCommand(c.env, 'review', { event: {
    id: await deriveEventId(payload, timestamp, body),
    merchantOrderId: typeof payload.merchantOrderId === 'string' ? payload.merchantOrderId : null,
    kountOrderId: payload.kountOrderId,
    environment: config.environment,
    decision,
  } })
})

export default router
