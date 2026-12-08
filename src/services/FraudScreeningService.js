// Kount Payments Fraud v2 screening for hosted Stripe Checkout.
//
// Workflow (established from source, see docs/KOUNT.md): post_immediate_capture.
// Stripe Checkout Sessions are created in `payment` mode with Stripe's
// default automatic capture, so authorization and capture cannot be
// separated. OpenShop learns the captured outcome from the signed
// `checkout.session.completed` webhook, then:
//
//   captured ──► screening pending (fulfillment blocked)
//            ──► Evaluate Order (riskInquiry=true, known APPROVED auth)
//                 APPROVE ──► fulfillment released; report CAPTURED
//                 REVIEW  ──► hold; report CAPTURED; wait for verified reviewer
//                              APPROVE ──► released (no second capture)
//                              DECLINE ──► idempotent refund; blocked
//                 DECLINE ──► idempotent refund; blocked
//            no usable decision after bounded retries ──► KOUNT_FALLBACK_DECISION
//                 (decisionSource=fallback, persisted before any payment effect)
//
// Every state change goes through ScreeningStore.update() as a monotonic
// transition. Payment effects use Stripe idempotency keys derived from the
// durable refund intent, so redelivery and recovery never move money twice.
import { KountClient, parseEvaluationResponse } from './KountClient.js'
import { ScreeningStore, SCREENING_KEYS, hasProcessedEvent, markEventProcessed } from './ScreeningStore.js'
import { resolveSetting } from './DeveloperSettingsService.js'
import {
  buildKountConfig,
  KountConfigError,
  KOUNT_SETTING_FIELDS,
  KOUNT_EVALUATION_DEADLINE_MS,
  KOUNT_REPORTING_DEADLINE_MS,
  KOUNT_SESSION_ID_PATTERN,
  KOUNT_DDC_STATUSES,
} from '../config/kount.js'
import {
  buildEvaluationPayload,
  buildRefusedAttemptPayload,
  buildStatusUpdatePayload,
} from '../lib/kountOrderPayload.js'

const EVALUATION_STALE_MS = 2 * 60 * 1000
const MAX_RECOVERY_EVALUATIONS = 3
const REPORT_MAX_ATTEMPTS = 12
const DEFERRED_EVENT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000
const HANDOFF_TTL_SECONDS = 7 * 24 * 60 * 60
const REPORT_DONE_TTL_SECONDS = 30 * 24 * 60 * 60

const REPORT_KEYS = {
  open: (id) => `fraud:report:${id}`,
  openPrefix: 'fraud:report:',
  done: (id) => `fraud:report-done:${id}`,
}

function newId() {
  return crypto.randomUUID()
}

function sanitizeError(error) {
  if (!error) return null
  return {
    name: String(error.name || 'Error').slice(0, 40),
    status: error.status ?? null,
    operation: error.operation ?? null,
    correlationId: error.correlationId ?? null,
    message: String(error.message || '').slice(0, 160),
  }
}

/** Backoff for durable jobs: 1, 2, 4 … minutes, capped at 1 hour. */
function nextAttemptDelayMs(attempts) {
  return Math.min(60 * 60 * 1000, 60 * 1000 * 2 ** Math.max(0, attempts - 1))
}

/** Validate the browser DDC handoff. Never invent or keep a malformed ID. */
export function normalizeDeviceHandoff({ kountSessionId, ddcStatus } = {}) {
  const status = KOUNT_DDC_STATUSES.includes(ddcStatus) ? ddcStatus : undefined
  if (kountSessionId === undefined || kountSessionId === null || kountSessionId === '') {
    return { kountSessionId: null, ddcStatus: status && status !== 'collected' ? status : 'missing' }
  }
  if (typeof kountSessionId !== 'string' || !KOUNT_SESSION_ID_PATTERN.test(kountSessionId)) {
    return { kountSessionId: null, ddcStatus: 'invalid' }
  }
  return { kountSessionId, ddcStatus: status || 'collected' }
}

/**
 * Fulfillment eligibility, derived only from durable state.
 * No record (never screened) is ineligible.
 */
export function fulfillmentEligibility(record) {
  if (!record) return { eligible: false, reason: 'screening_pending', label: 'Awaiting fraud screening' }
  if (record.review?.status === 'conflict' || record.escalation?.reason === 'review_conflict') {
    return { eligible: false, reason: 'review_conflict', label: 'Conflicting review decisions — operator action required' }
  }
  const payment = record.payment?.state
  if (payment === 'refund_pending') return { eligible: false, reason: 'refund_pending', label: 'Declined — refund pending' }
  if (payment === 'refunded') return { eligible: false, reason: 'refunded', label: 'Declined — refunded' }
  if (payment === 'refund_failed') return { eligible: false, reason: 'refund_failed', label: 'Declined — refund failed (unresolved)' }
  if (payment !== 'captured') return { eligible: false, reason: 'payment_not_captured', label: 'Payment capture not confirmed' }

  const screening = record.screening || {}
  if (screening.status === 'config_error') return { eligible: false, reason: 'screening_config_error', label: 'Screening blocked by invalid Kount configuration' }
  if (screening.status === 'unknown') return { eligible: false, reason: 'screening_unknown', label: 'Screening outcome unknown — recovery pending' }
  if (screening.status !== 'decided') return { eligible: false, reason: 'screening_pending', label: 'Awaiting fraud screening' }

  if (screening.decision === 'DECLINE' || record.review?.status === 'declined') {
    return { eligible: false, reason: 'declined', label: 'Declined' }
  }
  if (screening.decision === 'REVIEW') {
    if (record.review?.status === 'approved') return { eligible: true, reason: 'review_approved', label: 'Approved by reviewer' }
    return { eligible: false, reason: 'review_open', label: 'On hold — Kount review' }
  }
  if (screening.decision === 'APPROVE') {
    return {
      eligible: true,
      reason: screening.decisionSource === 'fallback' ? 'approved_fallback' : 'approved',
      label: screening.decisionSource === 'fallback' ? 'Approved (fallback — Kount unavailable)' : 'Approved',
    }
  }
  return { eligible: false, reason: 'screening_pending', label: 'Awaiting fraud screening' }
}

/** Browser/admin-safe summary of a screening record. */
export function screeningSummary(record) {
  const eligibility = fulfillmentEligibility(record)
  if (!record) return { ...eligibility, screened: false }
  return {
    ...eligibility,
    screened: true,
    paymentState: record.payment?.state,
    decision: record.screening?.decision ?? null,
    decisionSource: record.screening?.decisionSource ?? null,
    fallbackReason: record.screening?.fallbackReason ?? null,
    screeningStatus: record.screening?.status,
    reviewStatus: record.review?.status,
    kountOrderId: record.screening?.kountOrderId ?? null,
    ddcStatus: record.device?.ddcStatus ?? null,
    deviceSessionId: record.device?.sessionId ?? null,
    refundState: record.payment?.refund?.state ?? null,
    escalation: record.escalation?.reason ?? null,
  }
}

function ensureReportingEntry(record, transactionStatus) {
  const id = `${record.orderId}:${transactionStatus}`
  if (!record.reporting.some((r) => r.id === id)) {
    record.reporting.push({ id, operation: 'update_order', transactionStatus, state: 'pending', queuedAt: new Date().toISOString() })
  }
  return id
}

function refundStateFromStripe(status) {
  if (status === 'succeeded') return 'refunded'
  if (status === 'failed' || status === 'canceled') return 'refund_failed'
  return 'refund_pending'
}

export class FraudScreeningService {
  /**
   * @param {object} deps
   * @param {object} deps.kv KV namespace
   * @param {object} deps.payments StripeService (or a double with the same surface)
   * @param {object|null} deps.kountConfig Effective config (null when invalid)
   * @param {Error|null} [deps.configError]
   * @param {KountClient} [deps.kountClient]
   */
  constructor({ kv, payments, kountConfig, configError = null, kountClient }) {
    this.store = new ScreeningStore(kv)
    this.kv = kv
    this.payments = payments
    this.kountConfig = kountConfig
    this.configError = configError
    this.kount = kountClient || (kountConfig ? new KountClient(kountConfig) : null)
  }

  /** Resolve Kount settings (KV override → ENV) and validate centrally. */
  static async loadKountConfig(kv, env) {
    const raw = {}
    await Promise.all(KOUNT_SETTING_FIELDS.map(async (field) => {
      raw[field.key] = await resolveSetting(kv, env, field.key)
    }))
    try {
      return { config: buildKountConfig(raw), error: null }
    } catch (error) {
      if (error instanceof KountConfigError) return { config: null, error }
      throw error
    }
  }

  static async create({ kv, env, payments, kountClient }) {
    const { config, error } = await FraudScreeningService.loadKountConfig(kv, env)
    return new FraudScreeningService({ kv, payments, kountConfig: config, configError: error, kountClient })
  }

  // ── Checkout handoff ──────────────────────────────────────────────────

  /** Persist checkout-time context that is not safe to put in Stripe metadata. */
  async recordCheckoutHandoff(orderId, { userIp, kountSessionId, ddcStatus }) {
    await this.kv.put(SCREENING_KEYS.handoff(orderId), JSON.stringify({
      userIp: userIp || null,
      kountSessionId: kountSessionId || null,
      ddcStatus: ddcStatus || null,
      at: new Date().toISOString(),
    }), { expirationTtl: HANDOFF_TTL_SECONDS })
  }

  async getRecord(orderId) {
    return this.store.get(orderId)
  }

  async getEligibility(orderId) {
    return fulfillmentEligibility(await this.store.get(orderId))
  }

  // ── Stripe lifecycle ──────────────────────────────────────────────────

  /**
   * checkout.session.completed / async_payment_succeeded.
   * payment_status=paid means Stripe has captured the payment (automatic capture).
   */
  async handleCheckoutCompleted(session, { eventId } = {}) {
    if (session.mode && session.mode !== 'payment') return { outcome: 'ignored', reason: 'not_payment_mode' }
    if (session.payment_status !== 'paid') {
      // Delayed-notification methods: wait for async_payment_succeeded.
      await this.store.update(session.id, (record) => {
        if (record.payment.state === 'unknown') record.payment.state = 'pending'
        markEventProcessed(record, 'stripe', eventId)
      }, { create: true })
      return { outcome: 'awaiting_payment' }
    }

    const device = normalizeDeviceHandoff({
      kountSessionId: session.metadata?.kount_session_id,
      ddcStatus: session.metadata?.kount_ddc_status,
    })

    let duplicate = false
    await this.store.update(session.id, (record) => {
      if (hasProcessedEvent(record, 'stripe', eventId)) {
        duplicate = true
        return false
      }
      if (['unknown', 'pending'].includes(record.payment.state)) {
        record.payment.state = 'captured'
        record.payment.capturedAt = new Date().toISOString()
      }
      record.payment.paymentIntentId = typeof session.payment_intent === 'string'
        ? session.payment_intent
        : session.payment_intent?.id || record.payment.paymentIntentId
      record.payment.amount = session.amount_total ?? record.payment.amount
      record.payment.currency = session.currency ?? record.payment.currency
      if (!record.device.sessionId && !record.device.ddcStatus) {
        record.device.sessionId = device.kountSessionId
        record.device.ddcStatus = device.ddcStatus
      }
      markEventProcessed(record, 'stripe', eventId)
    }, { create: true })

    // Recovery owns the order until screening and its effects are durable,
    // so a crash between here and the decision cannot strand it.
    await this.store.scheduleRecovery(session.id, 'screening_open', Date.now() + EVALUATION_STALE_MS)

    // A duplicate delivery resumes any unfinished work but never repeats effects.
    const result = await this.screen(session.id)
    return { outcome: duplicate ? 'duplicate' : 'processed', screening: result }
  }

  /** checkout.session.async_payment_failed / expired: nothing captured. */
  async handleCheckoutNotCaptured(session, { eventId, state }) {
    await this.store.update(session.id, (record) => {
      if (hasProcessedEvent(record, 'stripe', eventId)) return false
      if (['unknown', 'pending'].includes(record.payment.state)) record.payment.state = state
      markEventProcessed(record, 'stripe', eventId)
    }, { create: true })
    return { outcome: 'recorded', state }
  }

  /**
   * payment_intent.payment_failed: report the refused attempt as a data-only
   * order (no risk decision). One report per failed charge.
   */
  async handlePaymentFailed(paymentIntent, { eventId }) {
    const chargeId = paymentIntent.last_payment_error?.charge || paymentIntent.latest_charge
    const attemptKey = typeof chargeId === 'string' ? chargeId : `${paymentIntent.id}:${eventId}`
    const jobId = `refused:${attemptKey}`
    if (await this.reportJobExists(jobId)) return { outcome: 'duplicate' }

    let charge = null
    let session = null
    try {
      if (typeof chargeId === 'string') charge = await this.payments.retrieveCharge(chargeId)
    } catch (error) {
      console.warn('[FraudScreening] charge lookup failed for refused attempt', sanitizeError(error))
    }
    try {
      session = await this.payments.findCheckoutSessionByPaymentIntent(paymentIntent.id)
    } catch (error) {
      console.warn('[FraudScreening] session lookup failed for refused attempt', sanitizeError(error))
    }
    const device = normalizeDeviceHandoff({
      kountSessionId: session?.metadata?.kount_session_id,
      ddcStatus: session?.metadata?.kount_ddc_status,
    })
    const payload = buildRefusedAttemptPayload({
      merchantOrderId: session?.id || paymentIntent.id,
      paymentIntent,
      charge,
      deviceSessionId: device.kountSessionId,
      channel: this.kountConfig?.channel,
    })
    await this.enqueueReportJob({
      id: jobId,
      operation: 'data_only_order',
      orderId: session?.id || null,
      payload,
      radarBlocked: charge?.outcome?.type === 'blocked',
    })
    await this.processReportJob(jobId)
    return { outcome: 'reported_refused_attempt', radarBlocked: charge?.outcome?.type === 'blocked' }
  }

  /**
   * refund.created / refund.updated / refund.failed / charge.refund.updated.
   * A refund only counts toward a Kount decline when it correlates to this
   * order's durable refund intent, which itself carries decline provenance.
   */
  async handleRefundEvent(refund, { eventId }) {
    const orderId = refund.metadata?.openshop_order_id
    const intentId = refund.metadata?.openshop_refund_intent_id
    const record = orderId ? await this.store.get(orderId) : null
    if (!record) {
      if (orderId && intentId) {
        // Possibly delivered before the order/refund intent is readable: defer.
        await this.store.putJson(SCREENING_KEYS.deferredStripe(refund.id), {
          refundId: refund.id, orderId, intentId, eventId, receivedAt: Date.now(),
        })
        await this.store.scheduleRecovery(orderId, 'deferred_refund_event')
        return { outcome: 'deferred' }
      }
      return { outcome: 'unrelated' }
    }

    let outcome = 'unrelated'
    await this.store.update(orderId, (rec) => {
      if (hasProcessedEvent(rec, 'stripe', eventId)) {
        outcome = 'duplicate'
        return false
      }
      const intent = rec.payment.refund
      const correlated = intent
        && intent.intentId === intentId
        && intent.provenance?.source
        && refund.payment_intent === rec.payment.paymentIntentId
        && (!intent.refundId || intent.refundId === refund.id)
      if (!correlated) {
        outcome = intent ? 'uncorrelated' : 'unrelated'
        markEventProcessed(rec, 'stripe', eventId)
        return
      }
      intent.refundId = intent.refundId || refund.id
      this.applyRefundStatus(rec, refund.status, refund.failure_reason)
      markEventProcessed(rec, 'stripe', eventId)
      outcome = 'applied'
    })
    if (outcome === 'applied') await this.processOrderReporting(orderId)
    return { outcome }
  }

  applyRefundStatus(record, stripeStatus, failureReason) {
    const intent = record.payment.refund
    const next = refundStateFromStripe(stripeStatus)
    // Monotonic: never regress a confirmed refund back to pending.
    if (intent.state === 'refunded' && next === 'refund_pending') return
    if (intent.state === 'refund_failed' && next === 'refund_pending') return
    intent.state = next
    intent.stripeStatus = stripeStatus
    if (next === 'refunded') {
      intent.confirmedAt = intent.confirmedAt || new Date().toISOString()
      ensureReportingEntry(record, 'REFUNDED')
    }
    if (next === 'refund_failed') {
      intent.failureReason = failureReason || stripeStatus
      ensureReportingEntry(record, 'REFUND_FAILED')
      record.escalation = record.escalation || { reason: 'refund_failed', at: new Date().toISOString() }
    }
    record.payment.state = next
  }

  // ── Evaluation ────────────────────────────────────────────────────────

  /**
   * Screen one captured order. Safe to call repeatedly: a decided order only
   * resumes its effects; an in-flight evaluation is left to its owner; an
   * ambiguous one is left to recovery.
   */
  async screen(orderId, { recovery = false } = {}) {
    const attemptId = newId()
    let claim = 'none'
    await this.store.update(orderId, (record) => {
      const s = record.screening
      if (record.payment.state !== 'captured' && s.status !== 'decided') {
        claim = 'not_captured'
        return false
      }
      if (s.status === 'decided') {
        claim = 'decided'
        return false
      }
      if (s.status === 'evaluating') {
        const age = Date.now() - Date.parse(s.intentAt || 0)
        if (age < EVALUATION_STALE_MS) {
          claim = 'in_progress'
          return false
        }
        // Crashed after (maybe) sending: the remote outcome is unknown.
        s.status = 'unknown'
        s.lastError = { name: 'StaleEvaluation', message: 'evaluation intent was not completed' }
        claim = 'became_unknown'
        return
      }
      if (s.status === 'unknown' && !recovery) {
        claim = 'unknown'
        return false
      }
      if (s.status === 'unknown') {
        if (s.recoveryAttempts >= MAX_RECOVERY_EVALUATIONS) {
          record.escalation = { reason: 'screening_unresolved', at: new Date().toISOString() }
          claim = 'escalated'
          return
        }
        s.recoveryAttempts += 1
        s.duplicateRisk = true
      }
      s.status = 'evaluating'
      s.attemptId = attemptId
      s.intentAt = new Date().toISOString()
      claim = 'owner'
    })

    if (claim === 'decided') {
      await this.applyDecisionEffects(orderId)
      return { claim }
    }
    if (claim === 'became_unknown') {
      await this.store.scheduleRecovery(orderId, 'screening_unknown')
      return { claim }
    }
    if (claim !== 'owner') return { claim }

    if (this.configError) {
      await this.store.update(orderId, (record) => {
        if (record.screening.attemptId !== attemptId) return false
        record.screening.status = 'config_error'
        record.screening.lastError = { name: 'KountConfigError', message: this.configError.message, key: this.configError.key }
        record.escalation = { reason: 'kount_config_invalid', at: new Date().toISOString(), detail: this.configError.key }
      })
      await this.store.scheduleRecovery(orderId, 'config_error', Date.now() + 5 * 60 * 1000)
      return { claim, outcome: 'config_error' }
    }

    // Gather order data. Nothing has been sent yet, so a failure here can
    // safely return the claim to `pending`.
    let payload
    try {
      const [session, lineItems, handoff] = await Promise.all([
        this.payments.retrieveCheckoutSessionForScreening(orderId),
        this.payments.getCheckoutSessionLineItems(orderId),
        this.store.getJson(SCREENING_KEYS.handoff(orderId)),
      ])
      const record = await this.store.get(orderId)
      payload = buildEvaluationPayload({
        session,
        lineItems: lineItems?.data || [],
        device: { sessionId: record?.device?.sessionId },
        userIp: handoff?.userIp,
        channel: this.kountConfig.channel,
      })
      const charge = session?.payment_intent?.latest_charge
      await this.store.update(orderId, (rec) => {
        if (typeof charge === 'object' && charge?.id) rec.payment.chargeId = charge.id
      })
    } catch (error) {
      await this.store.update(orderId, (record) => {
        if (record.screening.attemptId !== attemptId) return false
        record.screening.status = 'pending'
        record.screening.lastError = sanitizeError(error)
      })
      await this.store.scheduleRecovery(orderId, 'screening_pending', Date.now() + 60 * 1000)
      return { claim, outcome: 'order_data_unavailable' }
    }

    const evaluation = await this.evaluate(payload)
    let persisted = false
    await this.store.update(orderId, (record) => {
      const s = record.screening
      if (s.attemptId !== attemptId || s.status !== 'evaluating') return false
      s.status = 'decided'
      s.decision = evaluation.decision
      s.decisionSource = evaluation.decisionSource
      s.fallbackReason = evaluation.fallbackReason || null
      s.attempts += evaluation.attempts || 0
      s.ambiguousAttempts += evaluation.ambiguousAttempts || 0
      if (evaluation.ambiguousAttempts) s.duplicateRisk = true
      s.kountOrderId = evaluation.kountOrderId || null
      s.kountTransactionId = evaluation.transactionId || null
      s.correlationId = evaluation.correlationId || null
      s.lastError = evaluation.error || null
      s.decidedAt = new Date().toISOString()
      record.device.kountDeviceReturned = evaluation.deviceReturned ?? null
      if (evaluation.decision === 'REVIEW' && record.review.status === 'none') record.review.status = 'open'
      if (evaluation.decisionSource === 'fallback') {
        record.escalation = record.escalation || { reason: 'fallback_decision', at: new Date().toISOString(), detail: evaluation.fallbackReason }
      }
      persisted = true
    })
    if (!persisted) return { claim: 'lost' }

    if (evaluation.decisionSource === 'fallback') {
      console.warn('[FraudScreening] fallback decision applied', {
        orderId, decision: evaluation.decision, reason: evaluation.fallbackReason, attempts: evaluation.attempts,
      })
    }
    if (evaluation.kountOrderId) await this.store.indexKountOrder(evaluation.kountOrderId, orderId)

    await this.applyDecisionEffects(orderId)
    // An early reviewer callback may have been deferred before the Kount
    // order ID was persisted; apply it now.
    if (evaluation.kountOrderId) await this.processDeferredKountEvents(evaluation.kountOrderId)
    return { claim, decision: evaluation.decision, decisionSource: evaluation.decisionSource }
  }

  /**
   * Call Evaluate Order and classify. Applies KOUNT_FALLBACK_DECISION only
   * when the POST ends without a usable decision. REVIEW is a valid decision
   * and never triggers fallback.
   */
  async evaluate(payload) {
    const fallback = (reason, extra = {}) => ({
      decision: this.kountConfig.fallbackDecision,
      decisionSource: 'fallback',
      fallbackReason: reason,
      ...extra,
    })

    if (!this.kountConfig.credentialsConfigured || !this.kount) {
      return fallback('kount_not_configured', { attempts: 0 })
    }

    try {
      const response = await this.kount.evaluateOrder(payload, { deadlineMs: KOUNT_EVALUATION_DEADLINE_MS })
      const parsed = parseEvaluationResponse(response.body)
      const meta = {
        attempts: response.attempts,
        ambiguousAttempts: response.ambiguousAttempts,
        correlationId: response.correlationId,
        kountOrderId: parsed.kountOrderId,
        transactionId: parsed.transactionId,
        deviceReturned: parsed.deviceReturned,
      }
      if (parsed.kind === 'usable_decision') {
        return { decision: parsed.decision, decisionSource: 'kount', shapeConflict: parsed.shapeConflict, ...meta }
      }
      return fallback(parsed.kind, meta)
    } catch (error) {
      let reason = 'request_failed'
      if (error?.name === 'KountTimeoutError') reason = 'timeout'
      else if (error?.name === 'KountDeadlineError') reason = 'deadline_exceeded'
      else if (error?.retryAfterExceedsBudget) reason = 'retry_after_exceeds_budget'
      else if (error?.phase === 'token') reason = error.status ? `token_rejected_${error.status}` : 'token_unavailable'
      else if (error?.status) reason = `http_${error.status}`
      else if (error?.name === 'KountNetworkError') reason = 'network'
      return fallback(reason, {
        attempts: error?.attempts ?? 1,
        ambiguousAttempts: error?.ambiguousAttempts ?? 0,
        correlationId: error?.correlationId,
        error: sanitizeError(error),
      })
    }
  }

  /**
   * Idempotent decision effects. Reads durable state and performs only the
   * work that is still outstanding.
   */
  async applyDecisionEffects(orderId) {
    let needsRefund = false
    await this.store.update(orderId, (record) => {
      const s = record.screening
      if (s.status !== 'decided') return false
      let changed = false
      if (record.payment.state === 'captured' || record.payment.capturedAt) {
        if (s.decision === 'APPROVE' || s.decision === 'REVIEW') {
          const before = record.reporting.length
          ensureReportingEntry(record, 'CAPTURED')
          changed = changed || record.reporting.length !== before
        }
      }
      if (s.decision === 'DECLINE' && !record.payment.refund && record.payment.state === 'captured') {
        record.payment.refund = {
          intentId: newId(),
          provenance: {
            source: s.decisionSource === 'fallback' ? 'fallback_decline' : 'kount_initial_decline',
            kountOrderId: s.kountOrderId,
            decidedAt: s.decidedAt,
            fallbackReason: s.fallbackReason,
          },
          state: 'requested',
          requestedAt: new Date().toISOString(),
        }
        changed = true
      }
      if (record.payment.refund && ['requested', 'refund_pending'].includes(record.payment.refund.state)) needsRefund = true
      return changed ? undefined : false
    })
    if (needsRefund) await this.executeRefund(orderId)
    await this.processOrderReporting(orderId)
  }

  /**
   * Execute (or confirm) the order's durable refund intent. The Stripe
   * idempotency key is derived from the intent, so a retry after a crash
   * returns the same refund rather than creating a second one.
   */
  async executeRefund(orderId) {
    const record = await this.store.get(orderId)
    const intent = record?.payment?.refund
    if (!intent || intent.state === 'refunded' || intent.state === 'refund_failed') return intent?.state
    if (!intent.provenance?.source) return 'missing_provenance'

    let refund
    try {
      if (intent.refundId) {
        refund = await this.payments.retrieveRefund(intent.refundId)
      } else {
        // Recover a refund created before its ID was saved.
        const existing = await this.payments.listRefundsForPaymentIntent(record.payment.paymentIntentId)
          .catch(() => [])
        refund = existing.find((r) => r.metadata?.openshop_refund_intent_id === intent.intentId)
        if (!refund) {
          refund = await this.payments.createRefund({
            paymentIntentId: record.payment.paymentIntentId,
            idempotencyKey: `openshop-kount-refund-${orderId}-${intent.intentId}`,
            metadata: {
              openshop_order_id: orderId,
              openshop_refund_intent_id: intent.intentId,
              kount_decision_source: intent.provenance.source,
            },
          })
        }
      }
    } catch (error) {
      await this.store.update(orderId, (rec) => {
        if (!rec.payment.refund || rec.payment.refund.intentId !== intent.intentId) return false
        rec.payment.refund.lastError = sanitizeError(error)
        // Blocked and unresolved until Stripe confirms the refund.
        if (rec.payment.state === 'captured') rec.payment.state = 'refund_pending'
      })
      await this.store.scheduleRecovery(orderId, 'refund_unconfirmed', Date.now() + 60 * 1000)
      return 'refund_request_failed'
    }

    let state
    await this.store.update(orderId, (rec) => {
      const current = rec.payment.refund
      if (!current || current.intentId !== intent.intentId) return false
      current.refundId = current.refundId || refund.id
      if (current.refundId !== refund.id) return false
      if (current.state === 'requested') current.state = 'refund_pending'
      if (rec.payment.state === 'captured') rec.payment.state = 'refund_pending'
      this.applyRefundStatus(rec, refund.status, refund.failure_reason)
      state = current.state
    })
    if (state === 'refund_pending') await this.store.scheduleRecovery(orderId, 'refund_unconfirmed', Date.now() + 5 * 60 * 1000)
    return state
  }

  // ── Kount reviewer webhooks ───────────────────────────────────────────

  /**
   * Apply a signature-verified Kount status event. Only an open REVIEW
   * transitions; anything contradicting a terminal decision is retained as
   * a conflict and blocks fulfillment for operator resolution.
   *
   * @param {object} event { eventKey, eventType, kountOrderId, merchantOrderId, newValue, oldValue }
   */
  async handleKountStatusEvent(event, { fromRecovery = false } = {}) {
    const newValue = String(event.newValue || '').toUpperCase()
    let orderId = await this.store.orderIdForKountOrder(event.kountOrderId)
    if (!orderId && event.merchantOrderId) {
      const candidate = await this.store.get(event.merchantOrderId)
      if (candidate?.screening?.kountOrderId === event.kountOrderId) orderId = candidate.orderId
    }
    if (!orderId) {
      if (!fromRecovery) {
        await this.store.putJson(SCREENING_KEYS.deferredKount(`${event.kountOrderId}:${event.eventKey}`), {
          ...event, receivedAt: Date.now(),
        })
      }
      return { outcome: 'deferred' }
    }

    let outcome = 'ignored'
    let refundNeeded = false
    await this.store.update(orderId, (record) => {
      if (hasProcessedEvent(record, 'kount', event.eventKey)) {
        outcome = 'duplicate'
        return false
      }
      markEventProcessed(record, 'kount', event.eventKey)
      if (!['APPROVE', 'DECLINE'].includes(newValue)) {
        outcome = 'ignored'
        return
      }
      const review = record.review
      const now = new Date().toISOString()
      const conflict = () => {
        review.conflicts = [...(review.conflicts || []), { eventKey: event.eventKey, newValue, at: now }].slice(-10)
        review.status = 'conflict'
        record.escalation = { reason: 'review_conflict', at: now, detail: `${review.decision || record.screening.decision} vs ${newValue}` }
        outcome = 'conflict'
      }

      if (review.status === 'conflict') {
        review.conflicts = [...(review.conflicts || []), { eventKey: event.eventKey, newValue, at: now }].slice(-10)
        outcome = 'conflict'
        return
      }
      if (review.status === 'open') {
        if (newValue === 'APPROVE') {
          review.status = 'approved'
          review.decision = 'APPROVE'
          review.eventId = event.eventKey
          review.decidedAt = now
          outcome = 'review_approved'
          return
        }
        review.status = 'declined'
        review.decision = 'DECLINE'
        review.eventId = event.eventKey
        review.decidedAt = now
        if (!record.payment.refund && (record.payment.state === 'captured')) {
          record.payment.refund = {
            intentId: newId(),
            provenance: { source: 'kount_reviewer_decline', eventKey: event.eventKey, kountOrderId: event.kountOrderId, decidedAt: now },
            state: 'requested',
            requestedAt: now,
          }
          refundNeeded = true
        }
        outcome = 'review_declined'
        return
      }

      const effective = review.decision || record.screening.decision
      if (record.screening.status !== 'decided') {
        // Reviewer event before our own decision is durable: defer.
        outcome = 'deferred'
        return false
      }
      if (effective === newValue) {
        outcome = 'no_change'
        return
      }
      conflict()
    })

    if (outcome === 'deferred' && !fromRecovery) {
      await this.store.putJson(SCREENING_KEYS.deferredKount(`${event.kountOrderId}:${event.eventKey}`), {
        ...event, receivedAt: Date.now(),
      })
    }
    if (refundNeeded) await this.executeRefund(orderId)
    return { outcome, orderId }
  }

  async processDeferredKountEvents(kountOrderId) {
    const keys = await this.store.listKeys(`${SCREENING_KEYS.deferredKountPrefix}${kountOrderId}:`)
    for (const key of keys) {
      const event = await this.store.getJson(key)
      if (!event) continue
      const result = await this.handleKountStatusEvent(event, { fromRecovery: true })
      if (result.outcome !== 'deferred') await this.kv.delete(key)
    }
  }

  // ── Durable Kount reporting ───────────────────────────────────────────

  async reportJobExists(id) {
    const [open, done] = await Promise.all([
      this.kv.get(REPORT_KEYS.open(id)),
      this.kv.get(REPORT_KEYS.done(id)),
    ])
    return Boolean(open || done)
  }

  async enqueueReportJob(job) {
    if (await this.reportJobExists(job.id)) return false
    await this.store.putJson(REPORT_KEYS.open(job.id), {
      ...job,
      state: 'pending',
      attempts: 0,
      nextAttemptAt: Date.now(),
      createdAt: new Date().toISOString(),
    })
    return true
  }

  /** Convert an order's reporting entries into durable jobs and try them. */
  async processOrderReporting(orderId) {
    const record = await this.store.get(orderId)
    if (!record) return
    const kountOrderId = record.screening.kountOrderId
    const transactionId = record.screening.kountTransactionId
    for (const entry of record.reporting) {
      if (entry.state !== 'pending') continue
      if (!kountOrderId || !transactionId) {
        await this.store.update(orderId, (rec) => {
          const e = rec.reporting.find((r) => r.id === entry.id)
          if (!e || e.state !== 'pending') return false
          e.state = 'not_applicable'
          e.reason = 'no_kount_order' // fallback decision: no Kount order exists to update
        })
        continue
      }
      await this.enqueueReportJob({
        id: entry.id,
        operation: 'update_order',
        orderId,
        kountOrderId,
        payload: buildStatusUpdatePayload({
          merchantOrderId: orderId,
          kountTransactionId: transactionId,
          transactionStatus: entry.transactionStatus,
        }),
      })
      await this.store.update(orderId, (rec) => {
        const e = rec.reporting.find((r) => r.id === entry.id)
        if (!e || e.state !== 'pending') return false
        e.state = 'queued'
      })
      await this.processReportJob(entry.id)
    }
  }

  /**
   * Attempt one durable reporting job. States: pending → confirmed |
   * rejected (permanent 4xx, escalated) | unknown (write may have landed).
   * Payment effects are never repeated here.
   */
  async processReportJob(id, { now = Date.now() } = {}) {
    const key = REPORT_KEYS.open(id)
    const job = await this.store.getJson(key)
    if (!job) return null
    if (job.nextAttemptAt && job.nextAttemptAt > now) return job.state

    if (!this.kountConfig?.credentialsConfigured || !this.kount) {
      job.state = 'pending'
      job.lastOutcome = 'before_send_failure'
      job.lastError = { name: 'KountNotConfigured' }
      job.nextAttemptAt = now + 15 * 60 * 1000
      await this.store.putJson(key, job)
      return job.state
    }

    job.attempts += 1
    job.lastAttemptAt = new Date(now).toISOString()
    try {
      if (job.operation === 'update_order') {
        await this.kount.updateOrder(job.kountOrderId, job.payload, { deadlineMs: KOUNT_REPORTING_DEADLINE_MS })
      } else if (job.operation === 'data_only_order') {
        if (job.state === 'unknown') job.duplicateRisk = true
        const response = await this.kount.submitDataOnlyOrder(job.payload, { deadlineMs: KOUNT_REPORTING_DEADLINE_MS })
        job.kountOrderId = response.body?.order?.orderId || null
      } else {
        throw new Error(`unsupported reporting operation ${job.operation}`)
      }
      job.state = 'confirmed'
      job.lastOutcome = 'acknowledged'
      job.confirmedAt = new Date().toISOString()
      await this.store.putJson(REPORT_KEYS.done(id), job, { expirationTtl: REPORT_DONE_TTL_SECONDS })
      await this.kv.delete(key)
      if (job.orderId && job.operation === 'update_order') {
        await this.store.update(job.orderId, (rec) => {
          const e = rec.reporting.find((r) => r.id === id)
          if (!e) return false
          e.state = 'confirmed'
          e.confirmedAt = job.confirmedAt
        })
      }
      return 'confirmed'
    } catch (error) {
      job.lastError = sanitizeError(error)
      const permanent = error?.status && error.status >= 400 && error.status < 500 && ![401, 408, 429].includes(error.status)
      if (permanent || error?.phase === 'token' && error?.status && error.status < 500) {
        job.state = 'rejected'
        job.lastOutcome = 'rejected'
        job.escalated = true
        job.nextAttemptAt = now + 60 * 60 * 1000
      } else if (error?.ambiguousAttempts > 0 || error?.name === 'KountTimeoutError') {
        job.state = 'unknown'
        job.lastOutcome = 'awaiting_response_failure'
        job.nextAttemptAt = now + nextAttemptDelayMs(job.attempts)
      } else {
        job.state = 'pending'
        job.lastOutcome = 'before_send_failure'
        job.nextAttemptAt = now + nextAttemptDelayMs(job.attempts)
      }
      if (job.attempts >= REPORT_MAX_ATTEMPTS) job.escalated = true
      await this.store.putJson(key, job)
      return job.state
    }
  }

  // ── Independent recovery (cron + admin entry point) ───────────────────

  /**
   * Resume everything that is not yet durably resolved, without needing
   * another buyer request or webhook: open reporting jobs, unresolved
   * screening, unconfirmed refunds and deferred provider events.
   */
  async runRecovery({ now = Date.now(), limit = 50 } = {}) {
    const summary = { reports: {}, orders: {}, deferredKount: 0, deferredStripe: 0 }

    for (const key of await this.store.listKeys(REPORT_KEYS.openPrefix, limit)) {
      const id = key.slice(REPORT_KEYS.openPrefix.length)
      const state = await this.processReportJob(id, { now })
      summary.reports[id] = state
    }

    for (const key of await this.store.listKeys(SCREENING_KEYS.recoveryPrefix, limit)) {
      const entry = await this.store.getJson(key)
      if (!entry?.orderId) {
        await this.kv.delete(key)
        continue
      }
      if (entry.dueAt && entry.dueAt > now) continue
      summary.orders[entry.orderId] = await this.recoverOrder(entry.orderId)
    }

    for (const key of await this.store.listKeys(SCREENING_KEYS.deferredKountPrefix, limit)) {
      const event = await this.store.getJson(key)
      if (!event) continue
      const result = await this.handleKountStatusEvent(event, { fromRecovery: true })
      if (result.outcome !== 'deferred') {
        await this.kv.delete(key)
        summary.deferredKount++
      } else if (now - (event.receivedAt || now) > DEFERRED_EVENT_MAX_AGE_MS) {
        console.error('[FraudScreening] deferred Kount event expired without a matching order', { kountOrderId: event.kountOrderId })
        await this.store.putJson(`fraud:deferred-expired:kount:${event.kountOrderId}:${event.eventKey}`, event)
        await this.kv.delete(key)
      }
    }

    for (const key of await this.store.listKeys(SCREENING_KEYS.deferredStripePrefix, limit)) {
      const deferred = await this.store.getJson(key)
      if (!deferred) continue
      const record = await this.store.get(deferred.orderId)
      if (record?.payment?.refund?.intentId === deferred.intentId) {
        try {
          const refund = await this.payments.retrieveRefund(deferred.refundId)
          await this.handleRefundEvent(refund, { eventId: `recovery:${deferred.eventId}` })
          await this.kv.delete(key)
          summary.deferredStripe++
        } catch (error) {
          console.warn('[FraudScreening] deferred refund reconciliation failed', sanitizeError(error))
        }
      } else if (now - (deferred.receivedAt || now) > DEFERRED_EVENT_MAX_AGE_MS) {
        await this.kv.delete(key)
      }
    }

    return summary
  }

  async recoverOrder(orderId) {
    const record = await this.store.get(orderId)
    if (!record) {
      await this.store.clearRecovery(orderId)
      return 'missing'
    }
    const s = record.screening
    let action = 'none'

    if (s.status === 'unknown' && s.kountOrderId && this.kount && this.kountConfig?.credentialsConfigured) {
      // Reconcile by the known Kount order ID instead of re-sending.
      try {
        const response = await this.kount.getOrder(s.kountOrderId, { deadlineMs: KOUNT_REPORTING_DEADLINE_MS })
        const parsed = parseEvaluationResponse(response.body)
        if (parsed.kind === 'usable_decision') {
          await this.store.update(orderId, (rec) => {
            if (rec.screening.status !== 'unknown') return false
            rec.screening.status = 'decided'
            rec.screening.decision = parsed.decision
            rec.screening.decisionSource = 'kount'
            rec.screening.decidedAt = new Date().toISOString()
            if (parsed.decision === 'REVIEW' && rec.review.status === 'none') rec.review.status = 'open'
          })
          action = 'reconciled'
        }
      } catch (error) {
        console.warn('[FraudScreening] reconciliation GET failed', sanitizeError(error))
      }
    }

    const current = await this.store.get(orderId)
    if (['pending', 'unknown', 'evaluating', 'config_error'].includes(current.screening.status)) {
      if (current.screening.status === 'config_error' && !this.configError) {
        await this.store.update(orderId, (rec) => {
          if (rec.screening.status !== 'config_error') return false
          rec.screening.status = 'pending'
          if (rec.escalation?.reason === 'kount_config_invalid') rec.escalation = null
        })
      }
      const result = await this.screen(orderId, { recovery: true })
      action = action === 'none' ? `screen:${result.claim}` : action
    } else if (current.screening.status === 'decided') {
      await this.applyDecisionEffects(orderId)
      action = action === 'none' ? 'effects_resumed' : action
    }

    const after = await this.store.get(orderId)
    const refundOpen = after.payment.refund && ['requested', 'refund_pending'].includes(after.payment.refund.state)
    const screeningOpen = after.screening.status !== 'decided' && !after.escalation?.reason?.startsWith('screening_unresolved')
    if (!refundOpen && !screeningOpen) await this.store.clearRecovery(orderId)
    else await this.store.scheduleRecovery(orderId, refundOpen ? 'refund_unconfirmed' : 'screening_open', Date.now() + 5 * 60 * 1000)
    return action
  }
}
