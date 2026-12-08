// Stripe webhook processor: POST /api/stripe-webhook
//
// Path preserved from docs/STRIPE.md. Stripe-specific signature verification
// and event handling live here; payment/fulfillment state changes go through
// FraudScreeningService.
//
// Required Stripe endpoint subscriptions (post_immediate_capture flow):
//   checkout.session.completed            captured → screen with Kount
//   checkout.session.async_payment_succeeded
//   checkout.session.async_payment_failed
//   checkout.session.expired
//   payment_intent.payment_failed         refused attempt → data-only report
//   refund.created / refund.updated / refund.failed / charge.refund.updated
//
// The signature is verified over the original request bytes with
// STRIPE_WEBHOOK_SECRET (Developer Settings or ENV). Without a secret the
// route stays registered and rejects every event with 503.
import { Hono } from 'hono'
import { StripeService } from '../../services/StripeService.js'
import { FraudScreeningService } from '../../services/FraudScreeningService.js'
import { resolveSetting } from '../../services/DeveloperSettingsService.js'
import { getKVNamespace } from '../../utils/kv.js'

const router = new Hono()

async function readRawBody(c) {
  // Original bytes, never a re-serialized JSON object.
  return new Uint8Array(await c.req.arrayBuffer())
}

router.post('/', async (c) => {
  const kv = getKVNamespace(c.env)
  const [secretKey, siteUrl, webhookSecret] = await Promise.all([
    resolveSetting(kv, c.env, 'STRIPE_SECRET_KEY'),
    resolveSetting(kv, c.env, 'SITE_URL'),
    resolveSetting(kv, c.env, 'STRIPE_WEBHOOK_SECRET'),
  ])

  if (!webhookSecret) {
    console.warn('[stripe-webhook] rejected: STRIPE_WEBHOOK_SECRET not configured')
    return c.json({ error: 'Stripe webhook not configured' }, 503)
  }
  const signature = c.req.header('Stripe-Signature')
  if (!signature) return c.json({ error: 'Missing Stripe-Signature header' }, 400)

  const stripeService = new StripeService(secretKey, siteUrl)
  const rawBody = await readRawBody(c)
  let event
  try {
    event = await stripeService.constructWebhookEvent(rawBody, signature, webhookSecret)
  } catch (error) {
    console.warn('[stripe-webhook] signature rejected', { reason: error?.type || error?.name, bytes: rawBody.byteLength })
    return c.json({ error: 'Invalid signature' }, 400)
  }

  if (!stripeService.isConfigured) {
    // Signed, but we cannot read or refund payments without the secret key.
    return c.json({ error: 'Stripe secret key not configured' }, 503)
  }

  const screening = await FraudScreeningService.create({ kv, env: c.env, payments: stripeService })
  const object = event.data?.object || {}
  let result

  try {
    switch (event.type) {
      case 'checkout.session.completed':
      case 'checkout.session.async_payment_succeeded':
        result = await screening.handleCheckoutCompleted(object, { eventId: event.id })
        break
      case 'checkout.session.async_payment_failed':
        result = await screening.handleCheckoutNotCaptured(object, { eventId: event.id, state: 'refused' })
        break
      case 'checkout.session.expired':
        result = await screening.handleCheckoutNotCaptured(object, { eventId: event.id, state: 'expired' })
        break
      case 'payment_intent.payment_failed':
        result = await screening.handlePaymentFailed(object, { eventId: event.id })
        break
      case 'refund.created':
      case 'refund.updated':
      case 'refund.failed':
      case 'charge.refund.updated':
        result = object.object === 'refund'
          ? await screening.handleRefundEvent(object, { eventId: event.id })
          : { outcome: 'ignored' }
        break
      default:
        result = { outcome: 'ignored' }
    }
  } catch (error) {
    // Not durably processed: let Stripe redeliver. Effects are idempotent.
    console.error('[stripe-webhook] processing failed', { type: event.type, id: event.id, error: error?.message })
    return c.json({ error: 'Processing failed' }, 500)
  }

  return c.json({ received: true, type: event.type, ...result })
})

export default router
