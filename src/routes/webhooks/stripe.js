import { Hono } from 'hono'
import Stripe from 'stripe'
import { fraudSiteOrigin } from '../../config/kount.js'
import { getFraudSettings, resolveSetting } from '../../services/DeveloperSettingsService.js'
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
  const kv = getKVNamespace(c.env)
  const config = await getFraudSettings(kv, c.env)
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
  } else {
    // Stripe destinations receive events for the account. Process only
    // screening-enabled checkouts belonging to this OpenShop site.
    const site = fraudSiteOrigin(await resolveSetting(kv, c.env, 'SITE_URL'))
    const markedSite = object.metadata?.openshop_fraud_site
    const sessionEvent = event.type.startsWith('checkout.session.')
    const checkoutSite = markedSite ?? (sessionEvent ? fraudSiteOrigin(object.success_url) : null)
    if (!site || object.metadata?.openshop_fraud !== 'kount' || checkoutSite !== site) {
      return c.json({ received: true, outcome: 'ignored_checkout_scope' })
    }
  }
  if (!object.id || !event.id) return c.json({ error: 'Missing Stripe event identifiers' }, 400)
  return fraudCommand(c.env, 'stripe', { event: { id: event.id, type: event.type, object } })
})

export default router
