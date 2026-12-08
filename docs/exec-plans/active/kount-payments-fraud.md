# Kount Payments Fraud POC (post_immediate_capture)

## Goal

Screen every paid hosted-Checkout order with Kount Payments Fraud v2 and
enforce the outcome server-side at fulfillment, without changing how checkout
authorizes or captures. Reference: [KOUNT.md](../../KOUNT.md).

## Context

- Baseline `f65cf3c`, branch `poc/kount-run-120701`.
- Hosted Stripe Checkout captures immediately; order ID = Checkout Session ID.
- Only fulfillment writer: `POST /api/admin/analytics/orders/:orderId/fulfill`.
- Guidance: Kount Developer MCP (integration guides, schema, policy).

## Tasks

- [x] Establish workflow from source (entry points, capture timing, order state)
- [x] Config + Developer Settings fields, ENV parity, webhook URLs display-only
- [x] `KountClient`: token cache, p-retry, Retry-After, shared deadline
- [x] Payload mapping (payment identity = card fingerprint token)
- [x] `FraudScreeningService` + `ScreeningStore`: decisions, fallback provenance, refund, reporting jobs, recovery
- [x] Separate webhook modules: `webhooks/stripe.js`, `webhooks/kount.js`
- [x] Fulfillment gate on the real endpoint; admin UI hold/badge
- [x] Browser DDC on all storefront checkout paths; handoff via Stripe metadata
- [x] Cron + admin recovery entry points
- [x] Tests with provider doubles
- [x] Declare `p-retry` and `@kount/kount-web-client-sdk` in `package.json`
- [x] Live Sandbox DDC evidence (browser → `tst.kaptcha.com`) — 2026-12-08, below
- [ ] Real Kount reviewer webhook delivery — separate authorization
- [ ] Durable Object per order to replace KV read-modify-write
- [x] Add cron trigger to `template.toml.example` / `scripts/setup.js`

## Decisions

| Date | Decision | Rationale |
|------|----------|-----------|
| 2026-12-07 | Workflow `post_immediate_capture` | Checkout Sessions use default automatic capture; no app-side authorization step exists |
| 2026-12-07 | Gate at the fulfill endpoint, not only the UI | Admin UI and agent `fulfill_order` both call it |
| 2026-12-07 | Device ID via Stripe session metadata | Survives the hosted-Checkout redirect; matched to the evaluation by Checkout Session ID |
| 2026-12-07 | Card fingerprint as payment token | Persistent across charges; never send BIN or a non-persistent ID |
| 2026-12-07 | Settings via `DeveloperSettingsService` (KV → ENV) | Existing mechanism; invalid ENV blocks screening rather than defaulting |
| 2026-12-07 | Reporting as KV jobs + cron/admin recovery | Survives restarts independently of the triggering webhook |

## Verification

```bash
npx vitest --run tests/integration/kount-fraud-flow.test.js tests/unit/services/KountClient.test.js tests/unit/lib/kountDdc.test.js
npx vitest --run tests/integration/admin-analytics.test.js tests/integration/admin-agent.test.js
npm test -- --run
npm run harness:validate
npm run lint
npm run build
npm run build:worker
```

## Live Sandbox evidence (2026-12-08)

Deployed `kount-poc-run-120701` at `365dd31`, Stripe test mode, Kount Sandbox.

| Check | Observed |
|-------|----------|
| SDK + CSP in the served bundle | `tst.kaptcha.com` `/session/<id>`, `/cs/config`, `/cs/*cookie` → 200; collector iframe carries the same ID |
| Fresh ID per browser session | Home tab `855532d8…420e`; separate tab entering directly at `/products/:id` `05e02537…928f` |
| Handoff | Product page Buy Now → `cs_test_a0utJYaII27P6pVx5VKmPZqeYMwaXWyviweYGVcBI155TJrA0WZS1ved29`; `fraud:handoff` `kountSessionId=05e02537…928f`, `ddcStatus=collected` |
| Webhook → evaluation | `checkout.session.completed` processed once; Kount order `TW1WV141XJ51CR19`, 1 attempt, `decision=APPROVE`, `decisionSource=kount` |
| Same ID at Kount | Sandbox order `deviceSessionId=05e02537c2dd85bc610d8fc2ceea928f`; `riskInquiry.device.id` present (collected before the order) |
| Payment identity | `type=TOKEN` (fingerprint), last4/brand/expiry; `merchantTransactionId` = PaymentIntent |
| Durable reporting | `:CAPTURED` job confirmed; Sandbox transaction status `CAPTURED` |

Not covered by this run: the Cart and ProductCard paths live (covered by
tests), REVIEW/DECLINE live, and real Kount reviewer webhook delivery.

