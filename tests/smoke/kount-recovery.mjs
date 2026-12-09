// Smoke-test the Wrangler bundle with persisted Workerd state and mock egress.
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import Stripe from 'stripe'
import { Miniflare, createFetchMock } from 'miniflare'

const bundle = process.argv[2]
if (!bundle) throw new Error('Pass the worker.js artifact from Wrangler dry-run')
const workerCode = await readFile(bundle, 'utf8')
const data = await mkdtemp(join(tmpdir(), 'openshop-kount-recovery-'))
const id = 'cs_alarm'
const metadata = { openshop_fraud: 'kount', openshop_fraud_site: 'https://openshop.test', kount_environment: 'SANDBOX', kount_ddc_status: 'missing' }
const session = {
  id, metadata, payment_status: 'paid', amount_total: 1000, currency: 'usd',
  payment_intent: { id: 'pi_alarm', status: 'succeeded', latest_charge: {
    id: 'ch_alarm', captured: true, amount_captured: 1000,
  } },
}
const secret = 'whsec_synthetic'
const site = 'https://openshop.test'
let worker

function start({ failReport }) {
  const fetchMock = createFetchMock()
  fetchMock.disableNetConnect()
  const stripe = fetchMock.get('https://api.stripe.com')
  stripe.intercept({ method: 'GET', path: /^\/v1\/checkout\/sessions\/cs_alarm\?/ }).reply(200, session).persist()
  stripe.intercept({ method: 'GET', path: /^\/v1\/checkout\/sessions\/cs_alarm\/line_items\?/ }).reply(200, { data: [] }).persist()
  const login = fetchMock.get('https://login-uat.equifax.com')
  login.intercept({ method: 'POST', path: /^\/as\/token\?/ }).reply(200, { access_token: 'synthetic_token', expires_in: 3600 }).persist()
  const api = fetchMock.get('https://api-sandbox.kount.com')
  if (failReport) {
    api.intercept({ method: 'POST', path: '/commerce/v2/orders?riskInquiry=true' }).reply(200, {
      order: { merchantOrderId: id, orderId: 'ko_alarm', riskInquiry: { decision: 'APPROVE' }, transactions: [{ transactionId: 'kt_alarm' }] },
    })
  }
  api.intercept({ method: 'PATCH', path: '/commerce/v2/orders/ko_alarm' }).reply(failReport ? 503 : 204, '').persist()
  return new Miniflare({
    modules: [
      { type: 'ESModule', path: 'test-worker.js', contents: `
        import worker from './worker.js'
        export { FraudOrders } from './worker.js'
        export default {
          fetch(request, env, ctx) {
            if (new URL(request.url).pathname === '/__test-scheduled') {
              return worker.scheduled({ cron: '* * * * *' }, env, ctx).then(() => new Response(null, { status: 204 }))
            }
            return worker.fetch(request, env, ctx)
          },
        }
      ` },
      { type: 'ESModule', path: 'worker.js', contents: workerCode },
    ],
    compatibilityDate: '2024-09-23',
    compatibilityFlags: ['nodejs_compat'],
    fetchMock,
    kvNamespaces: ['OPENSHOP_KV'],
    kvPersist: join(data, 'kv'),
    durableObjects: { FRAUD_ORDERS: { className: 'FraudOrders', useSQLite: true } },
    durableObjectsPersist: join(data, 'do'),
    bindings: { ADMIN_PASSWORD: 'synthetic-local-password', SITE_URL: site, STRIPE_SECRET_KEY: 'sk_test_synthetic',
      STRIPE_WEBHOOK_SECRET: secret, KOUNT_ENABLED: 'true', KOUNT_CLIENT_ID: 'synthetic_client',
      KOUNT_API_KEY: 'synthetic_key', KOUNT_MAX_RETRIES: '0' },
  })
}

async function waitFor(token, predicate, timeout) {
  const until = Date.now() + timeout
  let result
  do {
    const response = await worker.dispatchFetch(site + '/api/admin/analytics/fraud-orders/' + id, {
      headers: { 'X-Admin-Token': token },
    })
    result = await response.json()
    if (predicate(result)) return result
    await delay(500)
  } while (Date.now() < until)
  assert.fail(JSON.stringify(result))
}

try {
  worker = start({ failReport: true })
  const login = await worker.dispatchFetch(site + '/api/admin/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'synthetic-local-password' }),
  })
  assert.equal(login.status, 200)
  const { token } = await login.json()
  const payload = JSON.stringify({ id: 'evt_alarm', type: 'checkout.session.completed', data: { object: session } })
  const result = await worker.dispatchFetch(site + '/api/stripe-webhook', {
    method: 'POST', body: payload,
    headers: { 'Stripe-Signature': Stripe.webhooks.generateTestHeaderString({ payload, secret }) },
  })
  assert.equal(result.status, 200, await result.text())
  const pending = await waitFor(token, order => order.reporting?.CAPTURED?.state === 'pending'
    && order.reporting.CAPTURED.reason === 'http_503', 15_000)
  assert.equal(pending.decision, 'APPROVE')
  assert.equal(pending.paymentState, 'captured')
  console.log('Workerd alarm screened captured checkout and durably deferred reporting after HTTP 503')
  await worker.dispose()
  worker = start({ failReport: false })
  await delay(Math.max(0, pending.reporting.CAPTURED.nextAttemptAt - Date.now()) + 100)
  // Simulate a cron tick without sending another buyer or provider event.
  const tick = await worker.dispatchFetch(site + '/__test-scheduled')
  assert.equal(tick.status, 204, await tick.text())
  const recovered = await waitFor(token, order => order.reporting?.CAPTURED?.state === 'confirmed', 75_000)
  assert.equal(recovered.reporting.CAPTURED.attempts, 2)
  assert.equal(recovered.evaluationAttempts, 1)
  console.log('Restarted Workerd recovered CAPTURED reporting through the scheduled sweep without webhook replay')
} finally {
  await worker?.dispose()
  await rm(data, { recursive: true, force: true })
}
