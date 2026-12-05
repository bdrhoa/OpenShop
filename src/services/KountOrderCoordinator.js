// KountOrderCoordinator — one Durable Object per Stripe Checkout Session.
//
// Why a Durable Object: Workers KV is eventually consistent and has no
// compare-and-swap, so read-then-write flags cannot stop two checkout
// handlers from both evaluating, or a stale refund callback from overwriting
// a reviewer decline. One object per checkout is a single writer: every
// mutating operation runs through an in-memory serial queue, and state lives
// in the object's transactional storage, which survives restarts.
//
// Lifecycle (post-authorization, hosted Stripe Checkout, manual capture):
//   authorized → evaluate (riskInquiry=true) → persist decision + provenance
//   APPROVE → capture → report CAPTURED → fulfillment allowed
//   DECLINE → cancel authorization → report CANCELED
//   REVIEW  → capture → report CAPTURED → fulfillment blocked, review open
//     reviewer APPROVE → fulfillment allowed (no second capture)
//     reviewer DECLINE → durable refund intent → idempotent refund →
//       refunded / refund_pending / refund_failed → report outcome
//   No usable decision after the retry policy → KOUNT_FALLBACK_DECISION,
//   persisted as decisionSource=fallback with the reason, before effects.
//
// Recovery (cron scheduled() → recover) resumes unfinished payment effects,
// pending Kount reports, pending refunds and deferred reviewer events without
// another buyer request or webhook. It never repeats a capture/cancel/refund
// except through the same Stripe idempotency key.
import { StripeService } from './StripeService.js'
import { KountClient } from './KountClient.js'
import { resolveSetting } from './DeveloperSettingsService.js'
import { getKVNamespace } from '../utils/kv.js'
import { loadKountConfig, KountConfigError } from '../lib/kountConfig.js'
import {
  buildEvaluationPayload,
  buildRefusedAttemptPayload,
  buildStatusUpdatePayload,
  parseEvaluationResponse,
} from '../lib/kountPayload.js'
import {
  KOUNT_KV,
  KOUNT_REPORTING_MAX_RECOVERY_RUNS,
  KOUNT_STRIPE_METADATA_FLAG,
} from '../config/kount.js'

const ORDER_KEY = 'order'
const DEFERRED_PREFIX = 'deferred:'
const DEFERRED_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000

const UNSETTLED_PAYMENT_STATES = new Set(['capture_requested', 'cancel_requested', 'refund_requested', 'refund_pending'])

function newOrder(sessionId, now) {
  return {
    version: 1,
    sessionId,
    createdAt: now,
    updatedAt: now,
    deviceSessionId: null,
    userIp: null,
    paymentIntentId: null,
    amount: null,
    currency: null,
    attemptId: `${sessionId}:evaluation`,
    evaluation: {
      status: 'not_started', // not_started | in_flight | done | unknown | blocked_config
      attempts: 0,
      startedAt: null,
      finishedAt: null,
      reason: null,
      uncertainSend: false,
      duplicateRisk: false,
      paymentIdentity: null,
      correlationId: null,
      tokenRefreshes: 0,
    },
    decision: null,
    decisionSource: null, // kount | fallback
    fallbackReason: null,
    decisionAt: null,
    kountOrderId: null,
    kountTransactionId: null,
    payment: { state: 'unknown', updatedAt: now, lastError: null },
    review: 'none', // none | open | approved | declined
    reviewer: null,
    conflicts: [],
    refund: null,
    reporting: [],
    escalations: [],
    processedEvents: {},
    refusedAttempts: [],
  }
}

/** Why fulfillment is (not) allowed. Server-side gate used by every surface. */
export function deriveFulfillment(order) {
  if (!order) return { allowed: true, holdReason: null }
  if (order.conflicts?.length) return { allowed: false, holdReason: 'reviewer_conflict' }
  const ev = order.evaluation?.status
  if (ev === 'unknown') return { allowed: false, holdReason: 'evaluation_outcome_unknown' }
  if (ev === 'blocked_config') return { allowed: false, holdReason: 'fraud_screening_misconfigured' }
  if (ev !== 'done') return { allowed: false, holdReason: 'awaiting_fraud_decision' }
  if (order.decision === 'DECLINE') return { allowed: false, holdReason: 'declined' }
  if (order.decision === 'REVIEW') {
    if (order.review === 'declined') return { allowed: false, holdReason: 'review_declined' }
    if (order.review !== 'approved') return { allowed: false, holdReason: 'review_open' }
  }
  if (order.payment?.state !== 'captured') return { allowed: false, holdReason: `payment_${order.payment?.state || 'unknown'}` }
  if (order.decision === 'APPROVE' || order.decision === 'REVIEW') return { allowed: true, holdReason: null }
  return { allowed: false, holdReason: 'no_decision' }
}

export function summarizeReporting(order) {
  const items = order?.reporting || []
  if (!items.length) return 'none'
  const states = items.map((i) => i.state)
  if (states.includes('unknown')) return 'unknown'
  if (states.includes('rejected')) return 'rejected'
  if (states.includes('pending')) return 'pending'
  if (states.every((s) => s === 'confirmed')) return 'confirmed'
  if (states.includes('confirmed')) return 'confirmed'
  return 'none'
}

export function buyerStatus(order) {
  if (!order) return null
  const f = deriveFulfillment(order)
  if (order.decision === 'DECLINE' || order.review === 'declined') return 'declined'
  if (f.allowed) return 'confirmed'
  if (order.decision === 'REVIEW' && order.review === 'open' && order.payment.state === 'captured') return 'review_pending'
  return 'processing'
}

/** Browser/admin-safe view: no payloads, tokens, addresses or IPs. */
export function publicSnapshot(order) {
  if (!order) return null
  const f = deriveFulfillment(order)
  return {
    screened: true,
    sessionId: order.sessionId,
    paymentIntentId: order.paymentIntentId,
    decision: order.decision,
    decisionSource: order.decisionSource,
    fallbackReason: order.fallbackReason,
    review: order.review,
    paymentState: order.payment?.state,
    fulfillmentAllowed: f.allowed,
    holdReason: f.holdReason,
    buyerStatus: buyerStatus(order),
    kountOrderId: order.kountOrderId,
    evaluation: {
      status: order.evaluation.status,
      attempts: order.evaluation.attempts,
      reason: order.evaluation.reason,
      uncertainSend: order.evaluation.uncertainSend,
      duplicateRisk: order.evaluation.duplicateRisk,
      paymentIdentity: order.evaluation.paymentIdentity,
    },
    deviceSessionIdPresent: Boolean(order.deviceSessionId),
    reporting: summarizeReporting(order),
    reportingItems: order.reporting.map((i) => ({ id: i.id, op: i.op, state: i.state, attempts: i.attempts, lastReason: i.lastReason || null })),
    refund: order.refund ? { status: order.refund.status, refundId: order.refund.refundId } : null,
    conflicts: order.conflicts.map((c) => ({ decision: c.decision, at: c.at })),
    escalations: order.escalations,
    updatedAt: order.updatedAt,
  }
}

function stripeErrorIsDefinite(error) {
  const status = error?.statusCode ?? error?.raw?.statusCode
  return error?.type === 'StripeCardError' || status === 402 || status === 400 || status === 404
}

export class KountOrderCoordinator {
  /**
   * @param {DurableObjectState} state
   * @param {object} env
   * @param {object} [deps] test seams: { stripe, kountClient(config), now }
   */
  constructor(state, env, deps = {}) {
    this.state = state
    this.storage = state.storage
    this.env = env
    this.deps = deps
    this.chain = Promise.resolve()
    this.busy = 0
  }

  now() {
    return this.deps.now ? this.deps.now() : Date.now()
  }

  /** Run fn after every previously queued mutation (single writer). */
  serialize(fn) {
    const run = this.chain.then(async () => {
      this.busy++
      try {
        return await fn()
      } finally {
        this.busy--
      }
    })
    this.chain = run.catch(() => {})
    return run
  }

  async fetch(request) {
    const url = new URL(request.url)
    const op = url.pathname.replace(/^\/+/, '')
    let args = {}
    if (request.method === 'POST') {
      args = await request.json().catch(() => ({}))
    }
    try {
      const result = await this.dispatch(op, args)
      return Response.json(result ?? null)
    } catch (error) {
      console.error(JSON.stringify({ component: 'kount', event: 'coordinator_error', op, name: error?.name, message: error?.message }))
      return Response.json({ error: 'coordinator_error', reason: error?.name || 'error' }, { status: 500 })
    }
  }

  dispatch(op, args) {
    switch (op) {
      case 'register': return this.serialize(() => this.register(args))
      case 'process': return this.serialize(() => this.processCheckout(args))
      case 'reviewer-event': return this.receiveReviewerEvent(args)
      case 'refund-callback': return this.serialize(() => this.reconcileRefund('callback'))
      case 'payment-callback': return this.serialize(() => this.reconcilePayment('callback'))
      case 'refused-attempt': return this.serialize(() => this.recordRefusedAttempt(args))
      case 'recover': return this.serialize(() => this.recover())
      case 'snapshot': return this.snapshot()
      default: throw new Error(`unknown_op:${op}`)
    }
  }

  // ---- storage -------------------------------------------------------------

  async load() {
    return (await this.storage.get(ORDER_KEY)) || null
  }

  async save(order) {
    order.updatedAt = this.now()
    await this.storage.put(ORDER_KEY, order)
  }

  async snapshot() {
    return publicSnapshot(await this.load())
  }

  kv() {
    return getKVNamespace(this.env)
  }

  async context() {
    const kv = this.kv()
    const resolve = (key) => resolveSetting(kv, this.env, key)
    const stripe = this.deps.stripe || new StripeService(await resolve('STRIPE_SECRET_KEY'), await resolve('SITE_URL'))
    let loaded
    try {
      loaded = await loadKountConfig(resolve, this.env)
    } catch (error) {
      if (error instanceof KountConfigError) return { kv, stripe, enabled: false, configError: error }
      throw error
    }
    if (!loaded.enabled) return { kv, stripe, enabled: false, configError: null }
    const kount = this.deps.kountClient ? this.deps.kountClient(loaded.config) : new KountClient(loaded.config)
    return { kv, stripe, enabled: true, config: loaded.config, kount }
  }

  escalate(order, code, detail = null) {
    if (order.escalations.some((e) => e.code === code)) return
    order.escalations.push({ code, detail, at: this.now() })
    console.warn(JSON.stringify({ component: 'kount', event: 'escalation', code, sessionId: order.sessionId }))
  }

  setPayment(order, state, lastError = null) {
    order.payment = { state, updatedAt: this.now(), lastError }
  }

  async updatePendingMarker(order) {
    const kv = this.kv()
    if (!kv || !order) return
    const key = `${KOUNT_KV.PENDING_PREFIX}${order.sessionId}`
    const deferred = await this.storage.list({ prefix: DEFERRED_PREFIX })
    const settled = ['done', 'unknown'].includes(order.evaluation.status)
      && !UNSETTLED_PAYMENT_STATES.has(order.payment.state)
      && !order.reporting.some((i) => i.state === 'pending')
      && deferred.size === 0
    if (settled) await kv.delete(key)
    else await kv.put(key, String(this.now()))
  }

  // ---- checkout ------------------------------------------------------------

  /** Record browser context captured at checkout creation (before payment). */
  async register({ sessionId, deviceSessionId, userIp }) {
    const order = (await this.load()) || newOrder(sessionId, this.now())
    if (deviceSessionId && !order.deviceSessionId) order.deviceSessionId = deviceSessionId
    if (userIp && !order.userIp) order.userIp = userIp
    await this.save(order)
    return { ok: true }
  }

  /**
   * Evaluate an authorized checkout exactly once and apply its effects.
   * Safe to call repeatedly (webhook redelivery, success page, recovery).
   */
  async processCheckout({ sessionId }) {
    let order = await this.load()

    if (order?.evaluation.status === 'in_flight') {
      // We hold the in-memory lock, so the owner of this persisted intent is a
      // process that ended before saving the response. Kount may have
      // received the POST. Do not resend (no merchantOrderId lookup exists)
      // and do not move money; escalate for an operator.
      order.evaluation.status = 'unknown'
      order.evaluation.reason = 'process_ended_before_response_saved'
      order.evaluation.uncertainSend = true
      order.evaluation.duplicateRisk = true
      order.evaluation.finishedAt = this.now()
      this.escalate(order, 'evaluation_outcome_unknown', 'Kount may have received the evaluation; payment left authorized for operator review')
      await this.save(order)
      await this.updatePendingMarker(order)
      return publicSnapshot(order)
    }

    if (order && (order.evaluation.status === 'done' || order.evaluation.status === 'unknown')) {
      const ctx = await this.context()
      await this.resumeEffects(order, ctx)
      return publicSnapshot(order)
    }

    const ctx = await this.context()
    const session = await ctx.stripe.retrieveCheckoutSessionRaw(sessionId)
    const piId = typeof session.payment_intent === 'string' ? session.payment_intent : session.payment_intent?.id
    if (!piId) return { screened: Boolean(order), status: 'awaiting_authorization' }

    const { paymentIntent, paymentMethod, charge } = await ctx.stripe.retrievePaymentIntentForScreening(piId)
    const screened = paymentIntent.capture_method === 'manual' && paymentIntent.metadata?.[KOUNT_STRIPE_METADATA_FLAG] === '1'
    if (!screened) return { screened: false }

    order = order || newOrder(sessionId, this.now())
    order.paymentIntentId = piId
    order.amount = paymentIntent.amount
    order.currency = paymentIntent.currency
    if (!order.deviceSessionId && session.metadata?.kount_device_session) {
      order.deviceSessionId = session.metadata.kount_device_session
    }

    switch (paymentIntent.status) {
      case 'requires_capture':
        break
      case 'canceled':
        this.setPayment(order, paymentIntent.cancellation_reason === 'automatic' ? 'expired' : 'canceled')
        await this.save(order)
        await this.updatePendingMarker(order)
        return publicSnapshot(order)
      case 'succeeded':
        // Captured outside this flow: never evaluate-then-capture twice.
        this.setPayment(order, 'captured')
        this.escalate(order, 'captured_before_evaluation')
        break
      default:
        await this.save(order)
        return { ...publicSnapshot(order), status: 'awaiting_authorization' }
    }

    if (!ctx.enabled) {
      // A screened checkout must not be released or captured without a
      // decision. Fail closed and let recovery retry after the fix.
      order.evaluation.status = 'blocked_config'
      order.evaluation.reason = ctx.configError ? 'invalid_configuration' : 'kount_not_configured'
      if (order.payment.state === 'unknown') this.setPayment(order, 'authorized')
      this.escalate(order, 'fraud_screening_misconfigured', ctx.configError?.message || 'Kount credentials are not configured')
      await this.save(order)
      await this.updatePendingMarker(order)
      return publicSnapshot(order)
    }

    // Persist the intent before sending (crash-after-send detection).
    if (order.payment.state === 'unknown') this.setPayment(order, 'authorized')
    order.evaluation.status = 'in_flight'
    order.evaluation.startedAt = this.now()
    await this.save(order)
    if (ctx.kv) {
      await ctx.kv.put(`${KOUNT_KV.PAYMENT_INTENT_PREFIX}${piId}`, sessionId)
      await ctx.kv.put(`${KOUNT_KV.PENDING_PREFIX}${sessionId}`, String(this.now()))
    }

    let lineItems = []
    try {
      lineItems = (await ctx.stripe.getCheckoutSessionLineItems(sessionId))?.data || []
    } catch {
      lineItems = []
    }
    const { payload, paymentIdentity } = buildEvaluationPayload({
      session,
      lineItems,
      paymentIntent,
      paymentMethod,
      charge,
      deviceSessionId: order.deviceSessionId,
      userIp: order.userIp,
      channel: ctx.config.channel,
    })
    order.evaluation.paymentIdentity = paymentIdentity

    let result
    try {
      result = await ctx.kount.evaluateOrder(payload)
    } catch (error) {
      result = { transport: 'failed', reason: `client_error:${error?.name || 'error'}`, attempts: 0, uncertainSend: true }
    }

    this.recordEvaluationResult(order, result, ctx.config.fallbackDecision)
    await this.save(order)
    if (ctx.kv && order.kountOrderId) {
      await ctx.kv.put(`${KOUNT_KV.KOUNT_ORDER_PREFIX}${order.kountOrderId}`, sessionId)
    }

    await this.resumeEffects(order, ctx)
    return publicSnapshot(order)
  }

  recordEvaluationResult(order, result, fallbackDecision) {
    const ev = order.evaluation
    ev.attempts = result.attempts || 0
    ev.uncertainSend = Boolean(result.uncertainSend)
    ev.duplicateRisk = Boolean(result.uncertainSend) && (result.attempts || 0) > 1
    ev.tokenRefreshes = result.tokenRefreshes || 0
    ev.correlationId = result.correlationId || null
    ev.finishedAt = this.now()
    ev.status = 'done'

    let parsed = null
    let reason = null
    if (result.transport === 'ok') {
      parsed = result.json ? parseEvaluationResponse(result.json) : null
      if (!parsed) reason = 'malformed_response'
      else if (!parsed.usable) reason = parsed.reason
      if (parsed?.kountOrderId) order.kountOrderId = parsed.kountOrderId
      if (parsed?.transactionId) order.kountTransactionId = parsed.transactionId
    } else {
      reason = result.reason || 'transport_failed'
    }

    if (parsed?.usable) {
      order.decision = parsed.decision
      order.decisionSource = 'kount'
      order.fallbackReason = null
      if (parsed.shapeConflict) this.escalate(order, 'risk_inquiry_shape_conflict')
    } else {
      // Never label a local fallback as a Kount decision.
      order.decision = fallbackDecision
      order.decisionSource = 'fallback'
      order.fallbackReason = reason
      ev.reason = reason
      if (result.uncertainSend) {
        this.escalate(order, 'evaluation_possible_duplicate', 'An evaluation POST may have reached Kount without a saved response')
      }
      console.warn(JSON.stringify({ component: 'kount', event: 'fallback_applied', decision: fallbackDecision, reason, attempts: ev.attempts, sessionId: order.sessionId }))
    }
    order.decisionAt = this.now()
    if (order.decision === 'REVIEW' && order.review === 'none') order.review = 'open'
  }

  /** Bring payment effects, reporting and deferred events up to date. */
  async resumeEffects(order, ctx) {
    if (order.evaluation.status === 'done') {
      await this.applyDecisionEffects(order, ctx)
      if (order.refund && ['requested', 'pending'].includes(order.refund.status)) {
        await this.reconcileRefundInner(order, ctx)
      }
    }
    await this.flushReporting(order, ctx)
    await this.drainDeferredInner(order, ctx)
    await this.updatePendingMarker(order)
  }

  async applyDecisionEffects(order, ctx) {
    const pi = order.paymentIntentId
    if (!pi) return
    const state = order.payment.state
    if (order.decision === 'APPROVE' || order.decision === 'REVIEW') {
      if (state === 'authorized' || state === 'capture_requested') {
        this.setPayment(order, 'capture_requested')
        await this.save(order)
        try {
          const captured = await ctx.stripe.capturePaymentIntent(pi, `kount-capture-${pi}`)
          if (captured?.status === 'succeeded') {
            this.setPayment(order, 'captured')
            this.enqueueReport(order, 'CAPTURED')
          } else {
            this.setPayment(order, 'capture_failed', `unexpected_status_${captured?.status}`)
            this.escalate(order, 'capture_failed')
          }
        } catch (error) {
          if (stripeErrorIsDefinite(error)) {
            // Unresolved: never treated as payment success or fulfillment permission.
            this.setPayment(order, 'capture_failed', error?.code || error?.type || 'capture_error')
            this.escalate(order, 'capture_failed', error?.code || null)
          } else {
            this.setPayment(order, 'capture_requested', 'capture_outcome_unknown')
          }
        }
        await this.save(order)
      }
    } else if (order.decision === 'DECLINE') {
      if (state === 'authorized' || state === 'cancel_requested' || state === 'capture_failed') {
        await this.cancelAuthorization(order, ctx)
      } else if (state === 'captured' && order.decisionSource && !order.refund) {
        this.escalate(order, 'declined_after_capture')
        await this.save(order)
      }
    }
  }

  async cancelAuthorization(order, ctx) {
    const pi = order.paymentIntentId
    this.setPayment(order, 'cancel_requested')
    await this.save(order)
    try {
      const canceled = await ctx.stripe.cancelPaymentIntent(pi, `kount-cancel-${pi}`)
      if (canceled?.status === 'canceled') {
        this.setPayment(order, 'canceled')
        this.enqueueReport(order, 'CANCELED')
      } else {
        this.setPayment(order, 'cancel_requested', `unexpected_status_${canceled?.status}`)
      }
    } catch (error) {
      if (stripeErrorIsDefinite(error)) {
        // Already canceled/expired or otherwise final: read the truth.
        await this.reconcilePaymentInner(order, ctx)
      } else {
        this.setPayment(order, 'cancel_requested', 'cancel_outcome_unknown')
      }
    }
    await this.save(order)
  }

  // ---- reporting -------------------------------------------------------------

  enqueueReport(order, transactionStatus, extra = {}) {
    const id = `status:${transactionStatus}`
    if (order.reporting.some((i) => i.id === id)) return
    order.reporting.push({ id, op: 'update_order', transactionStatus, state: 'pending', attempts: 0, runs: 0, createdAt: this.now(), lastReason: null, ...extra })
  }

  async flushReporting(order, ctx, { recovery = false } = {}) {
    if (!ctx.enabled) return
    for (const item of order.reporting) {
      if (item.state !== 'pending') continue
      if (recovery) item.runs = (item.runs || 0) + 1

      if (item.op === 'update_order') {
        if (!order.kountOrderId) {
          // Fallback without a Kount order: there is nothing to update.
          item.state = 'not_applicable'
          item.lastReason = 'no_kount_order_id'
          await this.save(order)
          continue
        }
        const body = buildStatusUpdatePayload({
          merchantOrderId: order.sessionId,
          transactionId: order.kountTransactionId,
          transactionStatus: item.transactionStatus,
          refundAmount: item.refundAmount,
        })
        const r = await ctx.kount.updateOrder(order.kountOrderId, body)
        item.attempts += r.attempts || 0
        item.lastAttemptAt = this.now()
        item.lastReason = r.reason || null
        item.state = r.state
        if (r.state === 'rejected') this.escalate(order, `reporting_rejected_${item.transactionStatus}`, r.reason)
      } else if (item.op === 'data_only_order') {
        const r = await ctx.kount.submitDataOnly(item.payload)
        item.attempts += r.attempts || 0
        item.lastAttemptAt = this.now()
        item.lastReason = r.reason || null
        item.state = r.state
        if (r.kountOrderId) item.kountOrderId = r.kountOrderId
        if (r.state === 'unknown') this.escalate(order, 'data_only_outcome_unknown', item.id)
        if (r.state === 'rejected') this.escalate(order, 'data_only_rejected', item.id)
      }
      if (item.state === 'pending' && (item.runs || 0) >= KOUNT_REPORTING_MAX_RECOVERY_RUNS) {
        this.escalate(order, `reporting_stalled_${item.id}`)
      }
      await this.save(order)
      // Preserve ordering (e.g. CAPTURED before REFUNDED): stop at the first
      // report that is still pending.
      if (item.state === 'pending') break
    }
  }

  // ---- reviewer events --------------------------------------------------------

  /**
   * Verified reviewer event from the webhook route.
   * While an evaluation is running, or before this order exists, the event is
   * durably deferred and applied once the decision is saved.
   */
  async receiveReviewerEvent(evt) {
    const order = await this.load()
    if (order?.processedEvents?.[evt.eventId]) {
      return { outcome: 'duplicate' }
    }
    const evaluating = this.busy > 0 || !order || ['not_started', 'in_flight', 'blocked_config'].includes(order.evaluation.status)
    if (evaluating) {
      await this.storage.put(`${DEFERRED_PREFIX}${evt.eventId}`, { ...evt, deferredAt: this.now() })
      const kv = this.kv()
      if (kv) await kv.put(`${KOUNT_KV.PENDING_PREFIX}${evt.sessionId}`, String(this.now()))
      this.serialize(() => this.drainDeferred()).catch(() => {})
      return { outcome: 'deferred' }
    }
    return this.serialize(async () => {
      const current = await this.load()
      const ctx = await this.context()
      const outcome = await this.applyReviewerEvent(current, evt, ctx)
      await this.flushReporting(current, ctx)
      await this.updatePendingMarker(current)
      return { outcome, snapshot: publicSnapshot(current) }
    })
  }

  async drainDeferred() {
    const order = await this.load()
    if (!order) return { drained: 0 }
    const ctx = await this.context()
    const n = await this.drainDeferredInner(order, ctx)
    await this.flushReporting(order, ctx)
    await this.updatePendingMarker(order)
    return { drained: n }
  }

  async drainDeferredInner(order, ctx) {
    if (!['done', 'unknown'].includes(order.evaluation.status)) return 0
    const deferred = await this.storage.list({ prefix: DEFERRED_PREFIX })
    const events = [...deferred.entries()].sort((a, b) => (a[1].receivedAt || 0) - (b[1].receivedAt || 0))
    let n = 0
    for (const [key, evt] of events) {
      if (order.evaluation.status === 'done') {
        await this.applyReviewerEvent(order, evt, ctx)
        await this.storage.delete(key)
        n++
      } else if (this.now() - (evt.deferredAt || 0) > DEFERRED_MAX_AGE_MS) {
        this.escalate(order, 'deferred_event_unapplied', evt.eventId)
        await this.storage.delete(key)
      }
    }
    if (n) await this.save(order)
    return n
  }

  async applyReviewerEvent(order, evt, ctx) {
    if (order.processedEvents[evt.eventId]) return 'duplicate'
    const record = async (outcome) => {
      order.processedEvents[evt.eventId] = outcome
      await this.save(order)
      console.log(JSON.stringify({ component: 'kount', event: 'reviewer_event', outcome, decision: evt.decision, sessionId: order.sessionId }))
      return outcome
    }

    if (evt.kountOrderId && order.kountOrderId && evt.kountOrderId !== order.kountOrderId) {
      return record('order_mismatch')
    }
    if (!order.kountOrderId) {
      // A fallback order was never created in Kount; a reviewer event for it
      // cannot be correlated.
      return record('unknown_order')
    }

    const final = order.review === 'approved' ? 'APPROVE' : order.review === 'declined' ? 'DECLINE' : null
    if (order.decision !== 'REVIEW' || final) {
      const settled = final || order.decision
      if (settled === evt.decision) return record('duplicate')
      // Conflicting terminal decision: keep the first, block fulfillment,
      // escalate. No new payment effect.
      order.conflicts.push({ eventId: evt.eventId, decision: evt.decision, at: this.now() })
      this.escalate(order, 'reviewer_conflict', `${settled} then ${evt.decision}`)
      return record('conflict')
    }

    order.reviewer = { eventId: evt.eventId, decision: evt.decision, appliedAt: this.now() }
    if (evt.decision === 'APPROVE') {
      order.review = 'approved'
      if (order.payment.state === 'capture_requested') {
        await this.reconcilePaymentInner(order, ctx)
      }
      if (order.payment.state !== 'captured') this.escalate(order, 'approved_without_confirmed_capture')
      return record('applied')
    }

    // DECLINE: persist verified provenance + refund intent before any money moves.
    order.review = 'declined'
    order.refund = { intentEventId: evt.eventId, requestedAt: this.now(), refundId: null, status: 'requested' }
    order.processedEvents[evt.eventId] = 'applied'
    await this.save(order)
    await this.executeReviewerDecline(order, ctx)
    return record('applied')
  }

  async executeReviewerDecline(order, ctx) {
    const state = order.payment.state
    if (state === 'captured' || state === 'refund_requested' || state === 'refund_pending') {
      await this.reconcileRefundInner(order, ctx)
    } else if (state === 'authorized' || state === 'capture_failed' || state === 'cancel_requested') {
      // Never captured: release the authorization instead of refunding.
      order.refund.status = 'not_needed'
      await this.cancelAuthorization(order, ctx)
    } else if (state === 'capture_requested') {
      await this.reconcilePaymentInner(order, ctx)
      if (order.payment.state === 'captured') await this.reconcileRefundInner(order, ctx)
      else if (order.payment.state === 'authorized') {
        order.refund.status = 'not_needed'
        await this.cancelAuthorization(order, ctx)
      }
    }
  }

  // ---- refunds ------------------------------------------------------------------

  /**
   * Create-or-read the reviewer-decline refund. The Stripe idempotency key is
   * derived from the PaymentIntent, so a retry before the refund id was saved
   * returns the original refund rather than creating another.
   */
  async reconcileRefundInner(order, ctx) {
    if (!order.refund || order.refund.status === 'not_needed') return
    if (order.payment.state === 'refunded') return
    const pi = order.paymentIntentId
    let refund
    try {
      if (order.refund.refundId) {
        refund = await ctx.stripe.retrieveRefund(order.refund.refundId)
      } else {
        if (order.payment.state === 'captured') this.setPayment(order, 'refund_requested')
        await this.save(order)
        refund = await ctx.stripe.createRefund({
          payment_intent: pi,
          metadata: {
            openshop_session_id: order.sessionId,
            kount_order_id: order.kountOrderId || '',
            kount_review_event: order.refund.intentEventId,
          },
        }, `kount-refund-${pi}`)
      }
    } catch (error) {
      order.refund.lastError = error?.code || error?.type || 'refund_error'
      if (stripeErrorIsDefinite(error)) this.escalate(order, 'refund_request_failed', order.refund.lastError)
      await this.save(order)
      return
    }
    this.applyRefundObject(order, refund)
    await this.save(order)
  }

  applyRefundObject(order, refund) {
    if (!refund || refund.payment_intent && refund.payment_intent !== order.paymentIntentId) return
    order.refund.refundId = refund.id
    const status = refund.status
    if (status === 'succeeded') {
      order.refund.status = 'succeeded'
      this.setPayment(order, 'refunded')
      this.enqueueReport(order, 'REFUNDED', { refundAmount: refund.amount })
    } else if (status === 'failed' || status === 'canceled') {
      order.refund.status = 'failed'
      this.setPayment(order, 'refund_failed', refund.failure_reason || status)
      this.enqueueReport(order, 'REFUND_FAILED')
      this.escalate(order, 'refund_failed')
    } else {
      order.refund.status = 'pending'
      this.setPayment(order, 'refund_pending')
    }
  }

  async reconcileRefund(source) {
    const order = await this.load()
    if (!order) return { outcome: 'unknown_order' }
    if (!order.refund) return { outcome: 'ignored_no_refund_intent', source }
    const ctx = await this.context()
    await this.reconcileRefundInner(order, ctx)
    await this.flushReporting(order, ctx)
    await this.updatePendingMarker(order)
    return { outcome: 'reconciled', snapshot: publicSnapshot(order) }
  }

  // ---- payment state reconciliation -----------------------------------------

  async reconcilePaymentInner(order, ctx) {
    if (!order.paymentIntentId) return
    const { paymentIntent } = await ctx.stripe.retrievePaymentIntentForScreening(order.paymentIntentId)
    const state = order.payment.state
    if (paymentIntent.status === 'succeeded' && (state === 'capture_requested' || state === 'authorized')) {
      this.setPayment(order, 'captured')
      this.enqueueReport(order, 'CAPTURED')
    } else if (paymentIntent.status === 'requires_capture' && state === 'capture_requested') {
      // Capture never happened; the same idempotency key retries safely.
      this.setPayment(order, 'authorized')
    } else if (paymentIntent.status === 'canceled' && ['authorized', 'capture_requested', 'cancel_requested', 'capture_failed'].includes(state)) {
      if (paymentIntent.cancellation_reason === 'automatic') {
        this.setPayment(order, 'expired')
        this.enqueueReport(order, 'EXPIRED')
      } else {
        this.setPayment(order, 'canceled')
        this.enqueueReport(order, 'CANCELED')
      }
    }
    await this.save(order)
  }

  async reconcilePayment(source) {
    const order = await this.load()
    if (!order) return { outcome: 'unknown_order' }
    const ctx = await this.context()
    await this.reconcilePaymentInner(order, ctx)
    await this.resumeEffects(order, ctx)
    return { outcome: 'reconciled', source, snapshot: publicSnapshot(order) }
  }

  /** A hosted-checkout authorization attempt failed: data-only report. */
  async recordRefusedAttempt({ sessionId, paymentIntentId, attemptKey }) {
    const order = (await this.load()) || newOrder(sessionId, this.now())
    const ctx = await this.context()
    if (!ctx.enabled) return { outcome: 'skipped_not_configured' }
    const id = `refused:${attemptKey || paymentIntentId}`
    if (order.reporting.some((i) => i.id === id)) return { outcome: 'duplicate' }
    const { paymentIntent, paymentMethod } = await ctx.stripe.retrievePaymentIntentForScreening(paymentIntentId)
    if (paymentIntent.metadata?.[KOUNT_STRIPE_METADATA_FLAG] !== '1') return { outcome: 'not_screened' }
    const payload = buildRefusedAttemptPayload({
      merchantOrderId: sessionId,
      paymentIntent,
      paymentMethod,
      deviceSessionId: order.deviceSessionId,
      channel: ctx.config.channel,
    })
    order.refusedAttempts.push({ id, at: this.now() })
    order.reporting.push({ id, op: 'data_only_order', payload, state: 'pending', attempts: 0, runs: 0, createdAt: this.now(), lastReason: null })
    await this.save(order)
    await this.flushReporting(order, ctx)
    await this.updatePendingMarker(order)
    return { outcome: 'recorded' }
  }

  // ---- recovery -------------------------------------------------------------------

  async recover() {
    const order = await this.load()
    if (!order) {
      const kv = this.kv()
      const deferred = await this.storage.list({ prefix: DEFERRED_PREFIX })
      if (!deferred.size && kv) {
        // Nothing to own here; the marker came from an event for a session
        // this object never saw.
        return { outcome: 'nothing_to_recover' }
      }
      return { outcome: 'waiting_for_order', deferred: deferred.size }
    }

    if (['not_started', 'in_flight', 'blocked_config'].includes(order.evaluation.status)) {
      return { outcome: 'resumed_checkout', snapshot: await this.processCheckout({ sessionId: order.sessionId }) }
    }

    const ctx = await this.context()
    if (['capture_requested', 'cancel_requested'].includes(order.payment.state)) {
      await this.reconcilePaymentInner(order, ctx)
    }
    if (order.evaluation.status === 'done') {
      await this.applyDecisionEffects(order, ctx)
      if (order.refund && ['requested', 'pending'].includes(order.refund.status)) {
        await this.reconcileRefundInner(order, ctx)
      }
    }
    await this.flushReporting(order, ctx, { recovery: true })
    await this.drainDeferredInner(order, ctx)
    await this.updatePendingMarker(order)
    return { outcome: 'recovered', snapshot: publicSnapshot(order) }
  }
}
