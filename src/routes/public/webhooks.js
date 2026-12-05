// Provider webhook processors.
//
//   POST /api/webhooks/kount   Kount reviewer decisions (Order.StatusChange /
//                              Order.Update, fieldName "status").
//   POST /api/webhooks/stripe  Stripe Checkout / PaymentIntent / refund events.
//
// Both routes always exist. When their verification key is not configured
// they refuse business events (503) instead of disappearing. Logs carry
// reason codes, header presence and sizes only — never bodies or signatures.
import { Hono } from 'hono'
import { StripeService } from '../../services/StripeService.js'
import {
  callCoordinator,
  getKountRuntime,
  processCheckout,
  sessionForKountOrder,
  sessionForPaymentIntent,
  settingResolver,
} from '../../services/KountService.js'
import {
  KountWebhookError,
  deriveEventId,
  parseReviewerEvent,
  verifyKountWebhook,
} from '../../lib/kountWebhook.js'
import {
  KOUNT_DO_BINDING,
  KOUNT_KV,
  KOUNT_STATUS_EVENT_TYPES,
  KOUNT_STRIPE_METADATA_FLAG,
  KOUNT_TEST_PING_EVENT_TYPE,
  KOUNT_WEBHOOK_MAX_BODY_BYTES,
} from '../../config/kount.js'
import { getKVNamespace } from '../../utils/kv.js'

const router = new Hono()

function log(event) {
  console.log(JSON.stringify({ component: 'kount-webhook', ...event }))
}

async function readBody(c) {
  const declared = Number(c.req.header('Content-Length') || 0)
  if (declared > KOUNT_WEBHOOK_MAX_BODY_BYTES) return null
  const buf = new Uint8Array(await c.req.arrayBuffer())
  if (buf.length > KOUNT_WEBHOOK_MAX_BODY_BYTES) return null
  return buf
}

router.post('/kount', async (c) => {
  const body = await readBody(c)
  if (!body) return c.json({ outcome: 'rejected', reason: 'body_too_large' }, 413)

  const signature = c.req.header('X-Event-Signature') || null
  const timestamp = c.req.header('X-Event-Timestamp') || null
  const diag = { signaturePresent: Boolean(signature), timestampPresent: Boolean(timestamp), bytes: body.length }

  let event = null
  try {
    event = JSON.parse(new TextDecoder().decode(body))
  } catch {
    event = null
  }

  // Unsigned portal ping: exact event type only, isolated no-op.
  if (!signature && event && typeof event === 'object' && event.eventType === KOUNT_TEST_PING_EVENT_TYPE) {
    log({ ...diag, outcome: 'test_ping' })
    return c.json({ outcome: 'test_ping' })
  }

  const publicKey = await settingResolver(c.env)('KOUNT_WEBHOOK_PUBLIC_KEY')
  if (!publicKey) {
    log({ ...diag, outcome: 'rejected', reason: 'key_not_configured' })
    return c.json({ outcome: 'rejected', reason: 'key_not_configured' }, 503)
  }

  try {
    await verifyKountWebhook({ publicKey, signature, timestamp, body, nowMs: Date.now() })
  } catch (error) {
    const reason = error instanceof KountWebhookError ? error.reason : 'verification_error'
    const status = reason === 'key_parse_failure' ? 503 : 401
    log({ ...diag, outcome: 'signature_rejected', reason })
    return c.json({ outcome: 'rejected', reason }, status)
  }

  if (!event || typeof event !== 'object') {
    log({ ...diag, outcome: 'rejected', reason: 'malformed_body' })
    return c.json({ outcome: 'rejected', reason: 'malformed_body' }, 400)
  }

  if (event.eventType === KOUNT_TEST_PING_EVENT_TYPE) {
    log({ ...diag, outcome: 'test_ping', signed: true })
    return c.json({ outcome: 'test_ping' })
  }
  if (!KOUNT_STATUS_EVENT_TYPES.includes(event.eventType)) {
    log({ ...diag, outcome: 'ignored', reason: 'event_type_not_handled' })
    return c.json({ outcome: 'ignored', reason: 'event_type_not_handled' })
  }

  const parsed = parseReviewerEvent(event)
  if (parsed.kind !== 'status') {
    log({ ...diag, outcome: 'ignored', reason: parsed.kind })
    return c.json({ outcome: 'ignored', reason: parsed.kind })
  }

  const eventId = await deriveEventId(event, timestamp, body)
  let sessionId = parsed.merchantOrderId && parsed.merchantOrderId.startsWith('cs_') ? parsed.merchantOrderId : null
  if (!sessionId) sessionId = await sessionForKountOrder(c.env, parsed.kountOrderId)

  if (!sessionId || !c.env?.[KOUNT_DO_BINDING]) {
    // Durably keep the verified event so an operator or a later correlation
    // can act on it; it is not marked handled.
    const kv = getKVNamespace(c.env)
    if (kv) {
      await kv.put(`${KOUNT_KV.UNROUTED_EVENT_PREFIX}${eventId}`, JSON.stringify({
        eventId, decision: parsed.decision, kountOrderId: parsed.kountOrderId, receivedAt: Date.now(),
      }), { expirationTtl: 30 * 24 * 60 * 60 })
    }
    log({ ...diag, outcome: 'unknown_order' })
    return c.json({ outcome: 'unknown_order' }, 202)
  }

  try {
    const result = await callCoordinator(c.env, sessionId, 'reviewer-event', {
      eventId,
      decision: parsed.decision,
      kountOrderId: parsed.kountOrderId,
      receivedAt: Date.now(),
    })
    log({ ...diag, outcome: result?.outcome })
    return c.json({ outcome: result?.outcome })
  } catch (error) {
    // Not durably processed: a non-2xx lets Kount redeliver.
    log({ ...diag, outcome: 'failed', reason: error?.message })
    return c.json({ outcome: 'failed' }, 500)
  }
})

const CHECKOUT_COMPLETED = new Set(['checkout.session.completed', 'checkout.session.async_payment_succeeded'])
const PAYMENT_STATE_EVENTS = new Set(['payment_intent.canceled', 'payment_intent.succeeded'])
const REFUND_EVENTS = new Set(['charge.refunded', 'charge.refund.updated', 'refund.created', 'refund.updated', 'refund.failed'])

router.post('/stripe', async (c) => {
  const resolve = settingResolver(c.env)
  const secret = await resolve('STRIPE_WEBHOOK_SECRET')
  if (!secret) {
    log({ provider: 'stripe', outcome: 'rejected', reason: 'secret_not_configured' })
    return c.json({ received: false, reason: 'secret_not_configured' }, 503)
  }
  const signature = c.req.header('Stripe-Signature')
  const raw = await c.req.text()
  const stripeService = new StripeService(await resolve('STRIPE_SECRET_KEY'), await resolve('SITE_URL'))

  let event
  try {
    event = await stripeService.constructWebhookEvent(raw, signature || '', secret)
  } catch {
    log({ provider: 'stripe', outcome: 'signature_rejected', signaturePresent: Boolean(signature), bytes: raw.length })
    return c.json({ received: false, reason: 'signature_rejected' }, 400)
  }

  if (!c.env?.[KOUNT_DO_BINDING]) {
    return c.json({ received: true, outcome: 'ignored_no_screening' })
  }

  const obj = event.data?.object || {}
  try {
    if (CHECKOUT_COMPLETED.has(event.type)) {
      if (obj.mode && obj.mode !== 'payment') return c.json({ received: true, outcome: 'ignored' })
      const rt = await getKountRuntime(c.env)
      const flagged = obj.metadata?.[KOUNT_STRIPE_METADATA_FLAG] === '1'
      if (!flagged && !rt.enabled) return c.json({ received: true, outcome: 'ignored_not_screened' })
      const snapshot = await processCheckout(c.env, obj.id, 'stripe_webhook')
      log({ provider: 'stripe', type: event.type, outcome: 'processed', screened: snapshot?.screened !== false })
      return c.json({ received: true, outcome: 'processed' })
    }

    if (event.type === 'payment_intent.payment_failed') {
      if (obj.metadata?.[KOUNT_STRIPE_METADATA_FLAG] !== '1') return c.json({ received: true, outcome: 'ignored_not_screened' })
      const sessionId = await sessionForPaymentIntent(c.env, stripeService, obj.id)
      if (!sessionId) return c.json({ received: true, outcome: 'ignored_unknown_session' })
      await callCoordinator(c.env, sessionId, 'refused-attempt', {
        paymentIntentId: obj.id,
        attemptKey: obj.last_payment_error?.charge || event.id,
      })
      return c.json({ received: true, outcome: 'recorded' })
    }

    if (PAYMENT_STATE_EVENTS.has(event.type) || REFUND_EVENTS.has(event.type)) {
      const pi = event.type.startsWith('payment_intent.') ? obj.id : obj.payment_intent
      if (!pi) return c.json({ received: true, outcome: 'ignored' })
      const sessionId = await sessionForPaymentIntent(c.env, stripeService, pi)
      if (!sessionId) return c.json({ received: true, outcome: 'ignored_unknown_session' })
      // The event only triggers reconciliation; Stripe is re-read as the
      // authority and only a matching refund intent can change state.
      const op = REFUND_EVENTS.has(event.type) ? 'refund-callback' : 'payment-callback'
      const result = await callCoordinator(c.env, sessionId, op)
      return c.json({ received: true, outcome: result?.outcome })
    }
  } catch (error) {
    log({ provider: 'stripe', type: event.type, outcome: 'failed', reason: error?.message })
    return c.json({ received: false, reason: 'processing_failed' }, 500)
  }

  return c.json({ received: true, outcome: 'ignored' })
})

export default router
