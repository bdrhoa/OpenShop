import { getFraudSettings, resolveSetting } from './DeveloperSettingsService.js'
import { StripeService } from './StripeService.js'
import { kountOrderResult, kountRequest } from './KountClient.js'
import { buildEvaluationPayload, buildRefusedAttemptPayload, buildStatusUpdatePayload } from '../lib/kountOrderPayload.js'
import { getKVNamespace } from '../utils/kv.js'

const orderKey = id => `order:${id}`
const jobKey = id => `job:${id}`
const eventKey = id => `event:${id}`
const stripeId = value => typeof value === 'string' ? value : value?.id
const conflict = reason => Response.json({ error: reason }, { status: 409 })
const maxAttempts = 8

export function fraudOrders(env) {
  return env.FRAUD_ORDERS?.get(env.FRAUD_ORDERS.idFromName('orders'))
}

export async function fraudCommand(env, action, data = {}) {
  const orders = fraudOrders(env)
  if (!orders) throw new Error('FRAUD_ORDERS binding missing')
  return orders.fetch('https://fraud-orders.internal/', {
    method: 'POST',
    body: JSON.stringify({ action, ...data }),
  })
}

export async function readFraudOrder(env, id) {
  if (!fraudOrders(env)) return null
  const response = await fraudCommand(env, 'status', { id })
  if (!response.ok) throw new Error('Order status unavailable')
  return response.json()
}

export function fulfillmentEligibility(order, required, paid) {
  if (!required && !order) return { eligible: paid, reason: paid ? 'paid' : 'payment_unconfirmed' }
  if (order?.evaluationOutcome === 'unknown') return { eligible: false, reason: 'screening_unresolved' }
  if (!order?.decision) return { eligible: false, reason: 'screening_pending' }
  if (order.paymentState !== 'captured' || !paid) return { eligible: false, reason: order.paymentState }
  if (order.decision === 'DECLINE' || order.review === 'DECLINE') return { eligible: false, reason: 'declined' }
  const eligible = order.decision === 'APPROVE' || order.review === 'APPROVE'
  return { eligible, reason: eligible ? 'approved' : 'review' }
}

/**
 * One Durable Object per store is the authority for concurrent order updates.
 * Keep the pre-effect state and due job durable before provider I/O. KV still
 * holds store settings and legacy fulfillment markers.
 */
export class FraudOrders {
  constructor(state, env) {
    this.storage = state.storage
    this.env = env
    this.queue = Promise.resolve()
  }

  serialize(operation) {
    const result = this.queue.then(operation)
    this.queue = result.catch(() => {})
    return result
  }

  async fetch(request) {
    const input = await request.json()
    if (input.action === 'status') {
      return Response.json(await this.storage.get(orderKey(input.id)) ?? null)
    }
    return this.serialize(async () => {
      switch (input.action) {
        case 'stripe': return this.stripeEvent(input.event)
        case 'review': return this.reviewEvent(input.event)
        case 'fulfill': return this.fulfill(input.id, input.required, input.paid)
        case 'recover': return Response.json(await this.recover())
        default: return new Response(null, { status: 404 })
      }
    })
  }

  alarm() {
    return this.serialize(() => this.recover())
  }

  async save(order, due, extra = {}) {
    const key = jobKey(order.id)
    if (due !== undefined) {
      const alarm = await this.storage.getAlarm()
      if (alarm === null || alarm > due) await this.storage.setAlarm(due)
      extra[key] = due
    }
    await this.storage.put({ [orderKey(order.id)]: order, ...extra })
  }

  async stripeEvent(event) {
    const marker = eventKey(`stripe:${event.id}`)
    if (await this.storage.get(marker)) return Response.json({ received: true, duplicate: true })
    const { object } = event
    if (event.type === 'payment_intent.payment_failed') {
      const chargeId = stripeId(object.last_payment_error?.charge)
      if (!chargeId) return Response.json({ received: true, outcome: 'no_failed_charge' })
      const id = `failed:${chargeId}`
      if (!await this.storage.get(orderKey(id))) {
        await this.save({
          id, paymentIntentId: object.id, chargeId, amount: object.amount, currency: object.currency,
          declineCode: object.last_payment_error?.decline_code, environment: object.metadata.kount_environment,
          deviceSessionId: object.metadata.kount_session_id, ddcStatus: object.metadata.kount_ddc_status,
          paymentState: 'refused', reporting: { REFUSED: { state: 'pending', attempts: 0 } },
        }, Date.now(), { [marker]: true })
      }
    } else if (event.type.startsWith('checkout.session.')) {
      const id = object.id
      const order = await this.storage.get(orderKey(id))
      if (!order?.decision && order?.evaluationOutcome !== 'unknown') {
        const pending = order ?? { id, paymentState: 'processing', ddcStatus: object.metadata?.kount_ddc_status ?? 'missing' }
        if (pending.recoveryError === 'capture_unconfirmed') pending.processingAttempts = 0
        await this.save(pending, Date.now(), { [marker]: true })
      }
    } else {
      const id = object.metadata?.openshop_order_id
      const order = id && await this.storage.get(orderKey(id))
      if (!order?.refund || !this.matchesRefund(order, object)) {
        return Response.json({ received: true, outcome: 'unrelated_refund' })
      }
      this.applyRefund(order, object)
      await this.save(order, Date.now(), { [marker]: true })
    }
    await this.storage.put(marker, true)
    return Response.json({ received: true })
  }

  async reviewEvent(event) {
    const marker = eventKey(`kount:${event.id}`)
    if (await this.storage.get(marker)) return Response.json({ received: true, duplicate: true })
    const index = `kount:${event.environment}:${event.kountOrderId}`
    const id = await this.storage.get(index)
    if (!id) {
      // Authenticated callback can arrive before the evaluation response.
      // Preserve only normalized fields until the provider ID is correlated.
      const key = `review:${index}`
      const existing = await this.storage.get(key)
      if (!existing || (!existing.merchantOrderId && event.merchantOrderId)) {
        await this.storage.put(key, event)
      }
      return Response.json({ received: true, outcome: 'awaiting_correlation' })
    }
    const order = await this.storage.get(orderKey(id))
    if (event.merchantOrderId && event.merchantOrderId !== id) return conflict('order_correlation')
    if (order.decision === 'REVIEW' && !order.review) {
      order.review = event.decision
      if (order.review === 'DECLINE') this.prepareRefund(order)
      await this.save(order, Date.now(), { [marker]: true })
    } else {
      await this.storage.put(marker, true)
    }
    return Response.json({ received: true })
  }

  async fulfill(id, required, paid) {
    const order = await this.storage.get(orderKey(id))
    const kv = getKVNamespace(this.env)
    const key = `order_fulfillment:${id}`
    const eligibility = fulfillmentEligibility(order, required, paid)
    if (!eligibility.eligible) return conflict(eligibility.reason)
    const existing = order?.fulfillment ?? await kv.get(key, 'json')
    if (existing?.fulfilled) return Response.json({ success: true, fulfillment: existing })
    const fulfillment = { fulfilled: true, fulfilledAt: new Date().toISOString(), fulfilledBy: 'admin' }
    if (order) {
      order.fulfillment = fulfillment
      await this.save(order)
    } else {
      await kv.put(key, JSON.stringify(fulfillment))
    }
    return Response.json({ success: true, fulfillment })
  }

  prepareRefund(order) {
    order.paymentState = 'refund_pending'
    order.refund = { key: `openshop-kount-decline:${order.id}`, attempts: 0 }
  }

  matchesRefund(order, refund) {
    return refund.metadata?.openshop_order_id === order.id
      && refund.metadata?.openshop_refund_key === order.refund.key
      && stripeId(refund.payment_intent) === order.paymentIntentId
      && (!order.refund.id || order.refund.id === refund.id)
  }

  applyRefund(order, refund) {
    order.refund.id = refund.id
    if (order.paymentState === 'refunded') return
    if (refund.status === 'succeeded') {
      order.paymentState = 'refunded'
      order.reporting.REFUNDED ??= { state: 'pending', attempts: 0 }
    } else if (['failed', 'canceled'].includes(refund.status)) {
      order.paymentState = 'refund_failed'
      order.reporting.REFUND_FAILED ??= { state: 'pending', attempts: 0 }
    }
  }

  async resolveRefund(order, stripe) {
    const refund = order.refund
    if (!refund || order.paymentState === 'refunded' || refund.attempts >= maxAttempts) return false
    refund.attempts++
    const firstAttempt = !refund.startedAt
    refund.startedAt ??= Date.now()
    await this.save(order)
    try {
      let result
      if (refund.id) {
        result = await stripe.refunds.retrieve(refund.id)
      } else {
        if (!firstAttempt) {
          const prior = await stripe.refunds.list({ payment_intent: order.paymentIntentId, limit: 100 })
          result = prior.data.find(item => this.matchesRefund(order, item))
          if (!result && (prior.has_more || Date.now() - refund.startedAt >= 23 * 3_600_000)) {
            refund.error = 'refund_reconciliation_required'
            refund.attempts = maxAttempts
            await this.save(order)
            return false
          }
        }
        result ??= await stripe.refunds.create({
          payment_intent: order.paymentIntentId,
          metadata: { openshop_order_id: order.id, openshop_refund_key: refund.key },
        }, { idempotencyKey: refund.key })
      }
      if (this.matchesRefund(order, result)) this.applyRefund(order, result)
      delete refund.error
    } catch {
      refund.error = 'stripe_refund_unresolved'
    }
    await this.save(order)
    return order.paymentState !== 'refunded' && refund.attempts < maxAttempts
  }

  async evaluate(order, config, stripe) {
    const session = await stripe.checkout.sessions.retrieve(order.id, { expand: ['payment_intent.latest_charge'] })
    const payment = session.payment_intent
    const charge = payment?.latest_charge
    if (session.payment_status !== 'paid' || payment?.status !== 'succeeded' || !charge?.captured
      || !session.amount_total || !(charge.amount_captured >= session.amount_total)) {
      return false
    }
    order.paymentState = 'captured'
    order.paymentIntentId = payment.id
    order.chargeId = charge.id
    order.environment = session.metadata?.kount_environment || config.environment
    order.deviceSessionId = session.metadata?.kount_session_id
    order.ddcStatus = session.metadata?.kount_ddc_status ?? 'missing'
    if (order.environment !== config.environment) throw new Error('screening_environment_mismatch')
    const lineItems = await stripe.checkout.sessions.listLineItems(order.id, { limit: 100 })
    const payload = buildEvaluationPayload({
      session, lineItems: lineItems.data, device: { sessionId: order.deviceSessionId }, channel: config.channel,
    })
    const interrupted = order.evaluationStarted
    order.evaluationStarted = true
    await this.save(order)
    const result = interrupted ? { reason: 'interrupted_evaluation', ambiguous: true, attempts: null }
      : await kountRequest(config, 'POST', '?riskInquiry=true', payload)
    const parsed = kountOrderResult(result.data, order.id, payment.id)
    order.evaluationAttempts = result.attempts
    order.evaluationOutcome = result.ambiguous || (result.data !== undefined && !parsed.kountOrderId)
      ? 'unknown' : (parsed.kountOrderId ? 'confirmed' : 'rejected')
    if (order.evaluationOutcome !== 'unknown') {
      order.decision = parsed.decision ?? config.fallback
      order.decisionSource = parsed.decision ? 'kount' : 'fallback'
    }
    if (!parsed.decision) order.fallbackReason = result.reason ?? 'no_usable_decision'
    order.kountOrderId = parsed.kountOrderId
    order.kountTransactionId = parsed.kountTransactionId
    if (order.evaluationOutcome === 'unknown') {
      console.warn('Kount evaluation unresolved', { orderId: order.id, reason: order.fallbackReason })
    } else if (order.decisionSource === 'fallback') {
      console.warn('Kount evaluation fallback', { orderId: order.id, reason: order.fallbackReason })
    }
    order.reporting = {
      CAPTURED: {
        state: order.evaluationOutcome === 'unknown' && !parsed.kountOrderId ? 'unknown' : 'pending',
        attempts: 0,
        ...(result.retryAt > Date.now() ? { nextAttemptAt: result.retryAt } : {}),
      },
    }
    const extras = {}
    if (order.kountOrderId) {
      const index = `kount:${config.environment}:${order.kountOrderId}`
      extras[index] = order.id
      const early = await this.storage.get(`review:${index}`)
      if (early && order.decision === 'REVIEW' && (!early.merchantOrderId || early.merchantOrderId === order.id)) {
        order.review = early.decision
        extras[eventKey(`kount:${early.id}`)] = true
      }
    }
    if (order.decision === 'DECLINE' || order.review === 'DECLINE') this.prepareRefund(order)
    await this.save(order, undefined, extras)
    return true
  }

  async report(order, config, stripe) {
    for (const [status, job] of Object.entries(order.reporting)) {
      if (job.state !== 'pending') {
        if (job.state === 'unknown' && !order.kountOrderId) {
          for (const other of Object.values(order.reporting)) {
            if (other.state === 'pending') {
              other.state = 'unknown'
              other.reason = 'kount_order_id_unavailable'
            }
          }
          await this.save(order)
          return
        }
        continue
      }
      if (job.nextAttemptAt > Date.now()) return job.nextAttemptAt
      if (job.attempts >= maxAttempts) {
        job.state = 'rejected'
        await this.save(order)
        continue
      }
      const creating = !order.kountOrderId
      if (creating && job.inFlight) {
        job.state = 'unknown'
        await this.save(order)
        break
      }
      let suffix
      let payload
      if (creating) {
        suffix = '?riskInquiry=false'
        if (status === 'REFUSED') {
          const charge = await stripe.charges.retrieve(order.chargeId)
          payload = buildRefusedAttemptPayload({
            merchantOrderId: order.id, charge, deviceSessionId: order.deviceSessionId, channel: config.channel,
            paymentIntent: { id: order.paymentIntentId, amount: order.amount, currency: order.currency, last_payment_error: { decline_code: order.declineCode } },
          })
        } else {
          const session = await stripe.checkout.sessions.retrieve(order.id, { expand: ['payment_intent.latest_charge'] })
          const lineItems = await stripe.checkout.sessions.listLineItems(order.id, { limit: 100 })
          payload = buildEvaluationPayload({
            session, lineItems: lineItems.data, device: { sessionId: order.deviceSessionId }, channel: config.channel,
          })
          payload.transactions[0].transactionStatus = status
        }
      } else {
        suffix = `/${encodeURIComponent(order.kountOrderId)}`
        if (!order.kountTransactionId) {
          const lookup = await kountRequest(config, 'GET', suffix)
          order.kountTransactionId = kountOrderResult(lookup.data, order.id, order.paymentIntentId).kountTransactionId
          if (!order.kountTransactionId) {
            job.attempts++
            await this.deferReport(order, job, lookup, 'transaction_id_unavailable')
            return job.state === 'pending' ? job.nextAttemptAt : undefined
          }
        }
        payload = buildStatusUpdatePayload({
          merchantOrderId: order.id, kountTransactionId: order.kountTransactionId, transactionStatus: status,
        })
      }
      job.attempts++
      job.inFlight = true
      await this.save(order)
      const result = await kountRequest(config, creating ? 'POST' : 'PATCH', suffix, payload)
      const parsed = creating ? kountOrderResult(result.data, order.id, order.paymentIntentId) : null
      const acknowledgment = result.data?.order ?? result.data
      const acknowledged = creating ? Boolean(parsed?.kountOrderId) : !result.reason
        && (acknowledgment?.orderId === undefined || acknowledgment.orderId === order.kountOrderId)
        && (acknowledgment?.merchantOrderId === undefined || acknowledgment.merchantOrderId === order.id)
      if (acknowledged) {
        order.kountOrderId ??= parsed?.kountOrderId
        order.kountTransactionId ??= parsed?.kountTransactionId
        job.state = 'confirmed'
        job.confirmedAt = Date.now()
        delete job.inFlight
        delete job.reason
        await this.save(order)
      } else {
        await this.deferReport(order, job, result, 'unconfirmed_acknowledgment', creating)
        if (job.state === 'pending') return job.nextAttemptAt
        if (!order.kountOrderId) {
          for (const other of Object.values(order.reporting)) {
            if (other.state === 'pending') {
              other.state = job.state
              other.reason = 'kount_order_id_unavailable'
            }
          }
          await this.save(order)
          break
        }
      }
    }
  }

  async deferReport(order, job, result, reason, creating = false) {
    delete job.inFlight
    job.reason = result.reason ?? reason
    if (creating && (result.ambiguous || result.data !== undefined)) job.state = 'unknown'
    else if (result.reason === 'provider_rejected' ||
      (result.reason?.match(/^http_4(?!08|29)/) && !result.ambiguous)) job.state = 'rejected'
    else if (job.attempts >= maxAttempts) job.state = result.ambiguous ? 'unknown' : 'rejected'
    else job.nextAttemptAt = Math.max(Date.now() + 60_000, result.retryAt || 0)
    await this.save(order)
  }

  async recover() {
    const jobs = await this.storage.list({ prefix: 'job:' })
    if (!jobs.size) return { attempted: 0 }
    const now = Date.now()
    // Arm a safety alarm before processing in case the runtime stops mid-job.
    await this.storage.setAlarm(now + 60_000)
    let attempted = 0
    let next = Infinity
    for (const [key, due] of jobs) {
      if (due > now || attempted >= 2) {
        next = Math.min(next, due)
        continue
      }
      attempted++
      const order = await this.storage.get(orderKey(key.slice(4)))
      try {
        const kv = getKVNamespace(this.env)
        const config = await getFraudSettings(kv, this.env)
        const stripeKey = await resolveSetting(kv, this.env, 'STRIPE_SECRET_KEY')
        const payments = new StripeService(stripeKey, undefined, { timeout: 5000, maxNetworkRetries: 0 })
        if (payments.skipsRemoteSync) throw new Error('stripe_unavailable')
        if (!order.decision && order.evaluationOutcome !== 'unknown' && order.paymentState !== 'refused') {
          if (!await this.evaluate(order, config, payments.stripe)) {
            order.processingAttempts = (order.processingAttempts ?? 0) + 1
            if (order.processingAttempts < maxAttempts) next = Math.min(next, now + 60_000)
            else order.recoveryError = 'capture_unconfirmed'
            await this.save(order, order.processingAttempts < maxAttempts ? now + 60_000 : undefined)
            if (order.processingAttempts >= maxAttempts) await this.storage.delete(key)
            continue
          }
        }
        // Resolve persisted Stripe liabilities even if Kount reporting is unavailable.
        const refundPending = await this.resolveRefund(order, payments.stripe)
        if (config.environment !== order.environment) throw new Error('reporting_environment_mismatch')
        const reportingDue = await this.report(order, config, payments.stripe)
        const dueAgain = Math.min(refundPending ? now + 60_000 : Infinity, reportingDue ?? Infinity)
        delete order.recoveryError
        order.recoveryFailures = 0
        await this.save(order, Number.isFinite(dueAgain) ? dueAgain : undefined)
        if (!Number.isFinite(dueAgain)) await this.storage.delete(key)
        next = Math.min(next, dueAgain)
      } catch {
        order.recoveryFailures = (order.recoveryFailures ?? 0) + 1
        order.recoveryError = 'recovery_blocked'
        const retry = order.recoveryFailures < maxAttempts
        await this.save(order, retry ? now + 60_000 : undefined)
        if (retry) next = Math.min(next, now + 60_000)
        else await this.storage.delete(key)
      }
    }
    if (Number.isFinite(next)) await this.storage.setAlarm(Math.max(Date.now() + 1000, next))
    else await this.storage.deleteAlarm()
    return { attempted }
  }
}
