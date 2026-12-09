import { Hono } from 'hono'
import Stripe from 'stripe'
import { getFraudSettings } from '../../services/DeveloperSettingsService.js'
import { fraudCommand } from '../../services/FraudOrders.js'
import { getKVNamespace } from '../../utils/kv.js'

const router = new Hono()

export const stripeEvents = [
  'checkout.session.completed',
  'checkout.session.async_payment_succeeded',
  'payment_intent.payment_failed',
  'refund.created',
  'refund.updated',
  'refund.failed',
  'charge.refund.updated',
]

router.post('/', async (c) => {
  const config = await getFraudSettings(getKVNamespace(c.env), c.env)
  if (!config.stripeWebhookSecret) return c.json({ error: 'Stripe signing secret unavailable' }, 503)
  const signature = c.req.header('stripe-signature')
  if (!signature) return c.json({ error: 'Missing Stripe signature' }, 400)
  let event
  try {
    const body = new Uint8Array(await c.req.arrayBuffer())
    event = await Stripe.webhooks.constructEventAsync(
      body, signature, config.stripeWebhookSecret, 300, Stripe.createSubtleCryptoProvider(),
    )
  } catch {
    return c.json({ error: 'Invalid Stripe signature or event' }, 400)
  }
  if (!stripeEvents.includes(event.type)) return c.json({ received: true })
  const object = event.data.object
  if (event.type.startsWith('refund.') || event.type === 'charge.refund.updated') {
    if (!object.metadata?.openshop_refund_key) return c.json({ received: true })
  } else if (event.type === 'payment_intent.payment_failed') {
    if (object.metadata?.openshop_fraud !== 'kount') return c.json({ received: true })
  } else if (!config.enabled && object.metadata?.openshop_fraud !== 'kount') {
    return c.json({ received: true })
  }
  if (!object.id || !event.id) return c.json({ error: 'Missing Stripe event identifiers' }, 400)
  return fraudCommand(c.env, 'stripe', { event: { id: event.id, type: event.type, object } })
})

export default router
