import { describe, it, expect } from 'vitest'
import { createMockKV } from '../../setup.js'
import { createCoordinatorHarness, createFakeKount, createFakeStripe } from '../../utils/kount-fakes.js'

const SESSION = 'cs_test_1'

function setup({ decision = 'APPROVE', evaluate, update, card, env } = {}) {
  const stripe = createFakeStripe({ card })
  const kount = createFakeKount({ decision, evaluate, update })
  const kv = createMockKV()
  const h = createCoordinatorHarness({ stripe, kount, kv, env })
  return { stripe, kount, kv, h }
}

const process = (h) => h.coordinator.dispatch('process', { sessionId: SESSION })
const reviewer = (h, eventId, decision, kountOrderId = 'KOUNT-ORDER-1') =>
  h.coordinator.dispatch('reviewer-event', { sessionId: SESSION, eventId, decision, kountOrderId, receivedAt: Date.now() })

describe('KountOrderCoordinator — post-authorization decisions', () => {
  it('APPROVE: evaluates once, captures, reports CAPTURED, allows fulfillment', async () => {
    const { stripe, kount, h } = setup({ decision: 'APPROVE' })
    const snap = await process(h)
    expect(snap).toMatchObject({ decision: 'APPROVE', decisionSource: 'kount', paymentState: 'captured', fulfillmentAllowed: true, review: 'none', reporting: 'confirmed' })
    expect(kount.ledger.evaluations).toHaveLength(1)
    expect(kount.ledger.evaluations[0]).toMatchObject({ merchantOrderId: SESSION, transactions: [{ transactionStatus: 'AUTHORIZED', authorizationStatus: { authResult: 'APPROVED' } }] })
    expect(stripe.state.captures).toHaveLength(1)
    expect(kount.ledger.updates[0].body.transactions[0]).toMatchObject({ transactionId: 'KOUNT-TX-1', transactionStatus: 'CAPTURED' })

    // Redelivery resumes; no second evaluation or capture.
    await process(h)
    expect(kount.ledger.evaluations).toHaveLength(1)
    expect(stripe.state.captures).toHaveLength(1)
    expect(kount.ledger.updates).toHaveLength(1)
  })

  it('DECLINE: releases the authorization and reports CANCELED', async () => {
    const { stripe, kount, h } = setup({ decision: 'DECLINE' })
    const snap = await process(h)
    expect(snap).toMatchObject({ decision: 'DECLINE', paymentState: 'canceled', fulfillmentAllowed: false, buyerStatus: 'declined' })
    expect(stripe.state.captures).toHaveLength(0)
    expect(stripe.state.cancels).toHaveLength(1)
    expect(kount.ledger.updates[0].body.transactions[0].transactionStatus).toBe('CANCELED')
  })

  it('REVIEW: captures, reports CAPTURED, keeps fulfillment blocked with review open', async () => {
    const { stripe, h } = setup({ decision: 'REVIEW' })
    const snap = await process(h)
    expect(snap).toMatchObject({ decision: 'REVIEW', review: 'open', paymentState: 'captured', fulfillmentAllowed: false, holdReason: 'review_open', buyerStatus: 'review_pending' })
    expect(stripe.state.captures).toHaveLength(1)
  })

  it('REVIEW with capture failure stays unresolved and blocked', async () => {
    const { stripe, h } = setup({ decision: 'REVIEW' })
    stripe.state.captureFails = true
    const snap = await process(h)
    expect(snap).toMatchObject({ review: 'open', paymentState: 'capture_failed', fulfillmentAllowed: false })
    expect(snap.escalations.map((e) => e.code)).toContain('capture_failed')
    // Reviewer approval does not release fulfillment without a confirmed capture.
    const r = await reviewer(h, 'evt-a', 'APPROVE')
    expect(r.snapshot).toMatchObject({ review: 'approved', fulfillmentAllowed: false })
    expect(stripe.state.captures).toHaveLength(0)
  })

  it('sends the device session id, and payment identity per policy', async () => {
    const { kount, h } = setup({ card: 'none' })
    await h.coordinator.dispatch('register', { sessionId: SESSION, deviceSessionId: 'synthetic-device-1', userIp: '192.0.2.4' })
    await process(h)
    expect(kount.ledger.evaluations[0].deviceSessionId).toBe('synthetic-device-1')
    expect(kount.ledger.evaluations[0].transactions[0].payment).toEqual({ type: 'NONE' })
  })

  it('ignores sessions that were not created for screening', async () => {
    const { stripe, kount, h } = setup()
    stripe.state.pi.capture_method = 'automatic'
    stripe.state.pi.metadata = {}
    expect(await process(h)).toEqual({ screened: false })
    expect(kount.ledger.evaluations).toHaveLength(0)
    expect(await h.coordinator.dispatch('snapshot')).toBeNull()
  })

  it('fails closed when credentials disappear after checkout', async () => {
    const { stripe, kount, h } = setup({ env: { KOUNT_CLIENT_ID: '', KOUNT_API_KEY: '' } })
    const snap = await process(h)
    expect(snap).toMatchObject({ fulfillmentAllowed: false, holdReason: 'fraud_screening_misconfigured', paymentState: 'authorized' })
    expect(stripe.state.captures).toHaveLength(0)
    expect(kount.ledger.evaluations).toHaveLength(0)
  })
})

describe('KountOrderCoordinator — fallback', () => {
  const failing = (reason, extra = {}) => () => ({ transport: 'failed', reason, attempts: 3, uncertainSend: false, ...extra })

  it('APPROVE fallback is persisted with provenance and captures', async () => {
    const { stripe, h } = setup({ evaluate: failing('transient_exhausted') })
    const snap = await process(h)
    expect(snap).toMatchObject({ decision: 'APPROVE', decisionSource: 'fallback', fallbackReason: 'transient_exhausted', paymentState: 'captured', fulfillmentAllowed: true })
    expect(snap.evaluation.attempts).toBe(3)
    expect(stripe.state.captures).toHaveLength(1)
    // No Kount order exists, so there is nothing to PATCH.
    expect(snap.reportingItems[0]).toMatchObject({ state: 'not_applicable' })
  })

  it('DECLINE fallback cancels the authorization', async () => {
    const { stripe, h } = setup({ evaluate: failing('rejected_400'), env: { KOUNT_FALLBACK_DECISION: 'DECLINE' } })
    const snap = await process(h)
    expect(snap).toMatchObject({ decision: 'DECLINE', decisionSource: 'fallback', fallbackReason: 'rejected_400', paymentState: 'canceled' })
    expect(stripe.state.cancels).toHaveLength(1)
  })

  it('missing or unrecognized decisions use the fallback; REVIEW never does', async () => {
    const missing = setup({ evaluate: () => ({ transport: 'ok', attempts: 1, json: { order: { orderId: 'K9' } } }) })
    expect(await process(missing.h)).toMatchObject({ decisionSource: 'fallback', fallbackReason: 'missing_decision', kountOrderId: 'K9' })
    const odd = setup({ evaluate: () => ({ transport: 'ok', attempts: 1, json: { order: { orderId: 'K9', riskInquiry: { decision: 'DECLINED' } } } }) })
    expect(await process(odd.h)).toMatchObject({ decisionSource: 'fallback', fallbackReason: 'unrecognized_decision' })
    const malformed = setup({ evaluate: () => ({ transport: 'ok', attempts: 1, json: null }) })
    expect(await process(malformed.h)).toMatchObject({ decisionSource: 'fallback', fallbackReason: 'malformed_response' })
    const review = setup({ decision: 'REVIEW' })
    expect(await process(review.h)).toMatchObject({ decisionSource: 'kount', decision: 'REVIEW' })
  })

  it('duplicate deliveries resume rather than change a fallback decision', async () => {
    let calls = 0
    const { kount, h } = setup({ evaluate: () => (++calls === 1 ? failing('transient_exhausted')() : { transport: 'ok', attempts: 1, json: { order: { orderId: 'K', riskInquiry: { decision: 'DECLINE' } } } }) })
    await process(h)
    const again = await process(h)
    expect(again).toMatchObject({ decision: 'APPROVE', decisionSource: 'fallback' })
    expect(kount.ledger.evaluations).toHaveLength(1)
  })

  it('records possible duplicate evaluation when the response was lost', async () => {
    const { h } = setup({ evaluate: failing('no_response_outcome_unknown', { uncertainSend: true }) })
    const snap = await process(h)
    expect(snap.evaluation).toMatchObject({ uncertainSend: true, duplicateRisk: true })
    expect(snap.escalations.map((e) => e.code)).toContain('evaluation_possible_duplicate')
  })
})

describe('KountOrderCoordinator — reviewer decisions', () => {
  it('reviewer APPROVE releases fulfillment without a second capture', async () => {
    const { stripe, h } = setup({ decision: 'REVIEW' })
    await process(h)
    const r = await reviewer(h, 'evt-1', 'APPROVE')
    expect(r.outcome).toBe('applied')
    expect(r.snapshot).toMatchObject({ review: 'approved', fulfillmentAllowed: true, paymentState: 'captured' })
    expect(stripe.state.captures).toHaveLength(1)
    expect((await reviewer(h, 'evt-1', 'APPROVE')).outcome).toBe('duplicate')
  })

  it('reviewer DECLINE refunds idempotently and reports REFUNDED', async () => {
    const { stripe, kount, h } = setup({ decision: 'REVIEW' })
    await process(h)
    const r = await reviewer(h, 'evt-2', 'DECLINE')
    expect(r.snapshot).toMatchObject({ review: 'declined', paymentState: 'refunded', fulfillmentAllowed: false, buyerStatus: 'declined' })
    expect(stripe.state.refunds).toHaveLength(1)
    expect(stripe.state.refunds[0].metadata.kount_review_event).toBe('evt-2')
    const statuses = kount.ledger.updates.map((u) => u.body.transactions[0].transactionStatus)
    expect(statuses).toEqual(['CAPTURED', 'REFUNDED'])
    // Redelivery and recovery never refund again.
    await reviewer(h, 'evt-2', 'DECLINE')
    await h.coordinator.dispatch('recover')
    expect(stripe.state.refunds).toHaveLength(1)
  })

  it('pending refund stays unresolved until the provider confirms it', async () => {
    const { stripe, h } = setup({ decision: 'REVIEW' })
    stripe.state.refundStatus = 'pending'
    await process(h)
    const r = await reviewer(h, 'evt-3', 'DECLINE')
    expect(r.snapshot).toMatchObject({ paymentState: 'refund_pending', fulfillmentAllowed: false })
    stripe.state.refunds[0].status = 'succeeded'
    const cb = await h.coordinator.dispatch('refund-callback', { sessionId: SESSION })
    expect(cb.snapshot).toMatchObject({ paymentState: 'refunded' })
  })

  it('failed refund is reported and escalated, fulfillment stays blocked', async () => {
    const { stripe, kount, h } = setup({ decision: 'REVIEW' })
    stripe.state.refundStatus = 'failed'
    await process(h)
    const r = await reviewer(h, 'evt-4', 'DECLINE')
    expect(r.snapshot).toMatchObject({ paymentState: 'refund_failed', fulfillmentAllowed: false })
    expect(kount.ledger.updates.map((u) => u.body.transactions[0].transactionStatus)).toContain('REFUND_FAILED')
  })

  it('conflicting reviewer decisions are serialized, retained and escalated without new payment effects', async () => {
    const { stripe, h } = setup({ decision: 'REVIEW' })
    await process(h)
    const [a, b] = await Promise.all([reviewer(h, 'evt-a', 'APPROVE'), reviewer(h, 'evt-d', 'DECLINE')])
    // Serialized by the coordinator: one applies, the other is recorded as a conflict.
    expect([a.outcome, b.outcome].sort()).toEqual(['applied', 'conflict'])
    const snap = await h.coordinator.dispatch('snapshot')
    expect(snap).toMatchObject({ review: 'approved', fulfillmentAllowed: false, holdReason: 'reviewer_conflict' })
    expect(snap.conflicts).toEqual([expect.objectContaining({ decision: 'DECLINE' })])
    expect(stripe.state.refunds).toHaveLength(0)
    // Repeat both after restart: still no reversal of the final state or new effects.
    h.restart()
    await reviewer(h, 'evt-a', 'APPROVE')
    await reviewer(h, 'evt-d', 'DECLINE')
    const after = await h.coordinator.dispatch('snapshot')
    expect(after).toMatchObject({ review: 'approved', fulfillmentAllowed: false })
    expect(stripe.state.refunds).toHaveLength(0)
    expect(stripe.state.captures).toHaveLength(1)
  })

  it('rejects a reviewer event for a different Kount order', async () => {
    const { h } = setup({ decision: 'REVIEW' })
    await process(h)
    expect((await reviewer(h, 'evt-x', 'APPROVE', 'OTHER-ORDER')).outcome).toBe('order_mismatch')
    expect(await h.coordinator.dispatch('snapshot')).toMatchObject({ review: 'open' })
  })
})

describe('KountOrderCoordinator — reliability schedules', () => {
  it('simultaneous_checkout: one evaluation owner, no duplicate effects', async () => {
    let release
    const gate = new Promise((r) => { release = r })
    const { stripe, kount, h } = setup({
      evaluate: async () => {
        await gate
        return { transport: 'ok', attempts: 1, json: { order: { orderId: 'KOUNT-ORDER-1', riskInquiry: { decision: 'APPROVE' } } } }
      },
    })
    const p1 = process(h)
    const p2 = process(h)
    await new Promise((r) => setTimeout(r, 10))
    release()
    const [s1, s2] = await Promise.all([p1, p2])
    expect(kount.ledger.evaluations).toHaveLength(1)
    expect(stripe.state.captures).toHaveLength(1)
    expect(s1.decision).toBe('APPROVE')
    expect(s2.decision).toBe('APPROVE')
    expect(kount.ledger.updates).toHaveLength(1)
  })

  it('crash_after_send: unknown outcome preserved, no resend, no payment effects', async () => {
    const { stripe, kount, h } = setup({ evaluate: () => new Promise(() => {}) })
    process(h) // provider accepted; response never saved
    await new Promise((r) => setTimeout(r, 10))
    expect((await h.storage.get('order')).evaluation.status).toBe('in_flight')

    h.restart()
    const snap = await process(h)
    expect(snap).toMatchObject({ fulfillmentAllowed: false, holdReason: 'evaluation_outcome_unknown', paymentState: 'authorized' })
    expect(snap.evaluation).toMatchObject({ status: 'unknown', uncertainSend: true })
    expect(snap.escalations.map((e) => e.code)).toContain('evaluation_outcome_unknown')
    expect(kount.ledger.evaluations).toHaveLength(1)
    expect(stripe.state.captures).toHaveLength(0)
    expect(stripe.state.cancels).toHaveLength(0)
    // Recovery keeps it that way.
    await h.coordinator.dispatch('recover')
    expect(kount.ledger.evaluations).toHaveLength(1)
  })

  it('early_callback: reviewer event during evaluation is deferred, then applied once', async () => {
    let release
    const gate = new Promise((r) => { release = r })
    const { stripe, h } = setup({
      evaluate: async () => {
        await gate
        return { transport: 'ok', attempts: 1, json: { order: { orderId: 'KOUNT-ORDER-1', riskInquiry: { decision: 'REVIEW' } } } }
      },
    })
    const p = process(h)
    await new Promise((r) => setTimeout(r, 10))
    expect((await reviewer(h, 'evt-early', 'APPROVE')).outcome).toBe('deferred')
    release()
    await p
    await h.coordinator.chain
    const snap = await h.coordinator.dispatch('snapshot')
    expect(snap).toMatchObject({ review: 'approved', fulfillmentAllowed: true })
    expect((await reviewer(h, 'evt-early', 'APPROVE')).outcome).toBe('duplicate')
    expect(stripe.state.captures).toHaveLength(1)
  })

  it('early_callback before any local order: deferred durably, recovered after restart', async () => {
    const { h } = setup({ decision: 'REVIEW' })
    expect((await reviewer(h, 'evt-0', 'DECLINE')).outcome).toBe('deferred')
    h.restart()
    await process(h)
    await h.coordinator.chain
    const snap = await h.coordinator.dispatch('snapshot')
    expect(snap).toMatchObject({ review: 'declined', paymentState: 'refunded' })
  })

  it('refund_before_save: recovery re-requests with the same idempotency key and confirms one refund', async () => {
    const { stripe, h } = setup({ decision: 'REVIEW' })
    await process(h)
    // Simulate the refund being created but the process ending before the id was saved.
    const orig = stripe.createRefund
    stripe.createRefund = async (params, key) => {
      await orig(params, key)
      throw Object.assign(new Error('connection reset'), { type: 'StripeConnectionError' })
    }
    const r = await reviewer(h, 'evt-r', 'DECLINE')
    expect(r.snapshot.paymentState).toBe('refund_requested')
    expect(r.snapshot.fulfillmentAllowed).toBe(false)
    stripe.createRefund = orig
    h.restart()
    const rec = await h.coordinator.dispatch('recover')
    expect(rec.snapshot).toMatchObject({ paymentState: 'refunded' })
    expect(stripe.state.refunds).toHaveLength(1)
  })

  it('refund callback with a stale or unrelated refund cannot reopen review or release fulfillment', async () => {
    const { stripe, h } = setup({ decision: 'REVIEW' })
    await process(h)
    // Callback before any decline: no verified intent → ignored.
    expect((await h.coordinator.dispatch('refund-callback', { sessionId: SESSION })).outcome).toBe('ignored_no_refund_intent')
    await reviewer(h, 'evt-dec', 'DECLINE')
    stripe.state.refunds.push({ id: 're_other', payment_intent: 'pi_other', status: 'succeeded' })
    await h.coordinator.dispatch('refund-callback', { sessionId: SESSION })
    h.restart()
    await h.coordinator.dispatch('refund-callback', { sessionId: SESSION })
    const snap = await h.coordinator.dispatch('snapshot')
    expect(snap).toMatchObject({ review: 'declined', paymentState: 'refunded', fulfillmentAllowed: false })
  })

  it('reporting outage: pending until recovery confirms, without repeating payment effects', async () => {
    let up = false
    const { stripe, kount, kv, h } = setup({ decision: 'APPROVE', update: () => (up ? { state: 'confirmed', attempts: 1 } : { state: 'pending', attempts: 3, reason: 'transient_exhausted' }) })
    const snap = await process(h)
    expect(snap).toMatchObject({ reporting: 'pending', paymentState: 'captured', fulfillmentAllowed: true })
    expect(await kv.get(`kount:pending:${SESSION}`)).toBeTruthy()
    h.restart()
    up = true
    const rec = await h.coordinator.dispatch('recover')
    expect(rec.snapshot.reporting).toBe('confirmed')
    expect(stripe.state.captures).toHaveLength(1)
    expect(kount.ledger.updates.filter((u) => u.body.transactions[0].transactionStatus === 'CAPTURED')).toHaveLength(2)
    expect(await kv.get(`kount:pending:${SESSION}`)).toBeNull()
  })

  it('permanent reporting rejection is recorded and escalated, not retried forever', async () => {
    const { h } = setup({ update: () => ({ state: 'rejected', attempts: 1, reason: 'rejected_400' }) })
    const snap = await process(h)
    expect(snap.reporting).toBe('rejected')
    expect(snap.escalations.map((e) => e.code)).toContain('reporting_rejected_CAPTURED')
  })

  it('authorization expiry is reported and cannot be restored by a late approval', async () => {
    const { stripe, kount, h } = setup({ decision: 'REVIEW' })
    stripe.state.captureFails = true
    await process(h)
    stripe.state.pi.status = 'canceled'
    stripe.state.pi.cancellation_reason = 'automatic'
    const r = await h.coordinator.dispatch('payment-callback', { sessionId: SESSION })
    expect(r.snapshot).toMatchObject({ paymentState: 'expired', fulfillmentAllowed: false })
    expect(kount.ledger.updates.map((u) => u.body.transactions[0].transactionStatus)).toContain('EXPIRED')
    const late = await reviewer(h, 'evt-late', 'APPROVE')
    expect(late.snapshot.fulfillmentAllowed).toBe(false)
  })
})
