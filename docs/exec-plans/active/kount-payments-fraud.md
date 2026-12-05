# Kount Payments Fraud (post-authorization) — plan and handoff

## Goal

Screen OpenShop Stripe Checkout orders with Kount Commerce v2:
- capture, cancel or hold each order according to the Kount decision;
- apply verified reviewer decisions;
- report payment lifecycle changes back to Kount;
- stay correct under retries, crashes and duplicate or out-of-order deliveries.

Reference: [docs/KOUNT.md](../../KOUNT.md).

## Context

- Baseline: `f65cf3c` on branch `poc/kount-run-120401`.
- Guidance: the Kount Developer MCP (maintainer integration policy), `get_integration_guide` topics overview, policy, order_evaluation, authorization_updates, authentication, webhooks and device_data_collection.
- MCP guidance for hosted Stripe Checkout is **post-authorization with manual capture**. Pre-authorization is not possible with hosted Checkout and is not implemented.
- The independent evaluator (`../openshop-kount-evaluator`) was not modified. I read only its manifest, baseline profile and README to learn the interface it drives; I did not read its scenarios.

## Tasks

- [x] Config and validation (`src/config/kount.js`, `src/lib/kountConfig.js`). `KOUNT_ENVIRONMENT` is the single endpoint selector; legacy URL overrides are rejected.
- [x] p-retry Kount client: token cache, 401 refresh, Retry-After, attempt timeout, total deadline.
- [x] Payload builders. All three shapes were validated with the MCP `validate_order_payload`: evaluation, PATCH status update and data-only refused attempt.
- [x] Durable Object coordinator per checkout: decisions, fallback provenance, capture/cancel/refund, ordered status reporting, deferred reviewer events, recovery.
- [x] Webhook processors (`/api/webhooks/kount`, `/api/webhooks/stripe`), RSA-PSS verification, exact unsigned ping.
- [x] Checkout changes: manual capture, screening flag, device session id, Idempotency-Key. Fail closed when misconfigured.
- [x] Browser device data collection: Kount Web Client SDK loaded lazily on storefront entry, `GET /api/kount/device-config`, bounded wait before the Stripe redirect, CSP. The SDK chunk is excluded from git and releases because of its license.
- [x] Admin side:
  - Developer Settings: every Kount setting, the webhook URLs shown read-only, the key fingerprint and status.
  - Fulfillment hold (409 gate, "On hold" filter).
  - `/api/admin/kount/*` routes.
- [x] Cron recovery (`scheduled()`), deploy/template config for the DO binding, migration and cron.
- [x] Tests: 89 new (lib 24, device collection 8, client 12, coordinator 27, routes 18). Full suite 452/452.
- [x] Docs: KOUNT.md, API, CONFIGURATION, KV data model, AGENTS index.
- [x] Declare the `p-retry` dependency (`p-retry@^9.0.0` in package.json and the lockfile; `is-network-error` comes with it).
- [ ] Sandbox verification with real Sandbox credentials and a deployed HTTPS URL (not done; out of scope for this run).

## Decisions

| Date | Decision | Rationale |
|------|----------|-----------|
| 2026-12-04 | Post-auth, manual capture | Only flow available with hosted Checkout; MCP guidance for OpenShop |
| 2026-12-04 | One Durable Object per Checkout Session | Single writer gives atomic ownership and serialized webhooks; KV only indexes |
| 2026-12-04 | `merchantOrderId` = Checkout Session id | Stable before payment; Kount reviewer events route on it without a lookup |
| 2026-12-04 | Crash after send → `unknown`, hold, escalate, no resend | MCP: do not assume merchantOrderId lookup or server-side idempotency; a resend can create a duplicate order |
| 2026-12-04 | Conflicting reviewer events: first applied wins, later ones recorded + escalated, fulfillment blocked | Never reverse a terminal payment effect automatically |
| 2026-12-04 | Payment identity: Stripe card fingerprint → TOKEN; else last4/brand → CREDIT_CARD; else NONE | MCP payment priority; never a `pm_` id, never an invented BIN |
| 2026-12-04 | Fallback orders have no Kount order → reporting `not_applicable` | PATCH needs a Kount order id; a data-only POST would be a second order |

## Verification

```bash
npm run harness:validate     # passed
npm run lint                 # 0 errors, 13 warnings (all pre-existing react-hooks warnings)
npm test -- --run            # 38 files, 452 tests passed
npm run build                # passed
npm run build:worker         # passed
npx wrangler deploy --dry-run -c <scratch toml from ensureKountWorkerConfig>   # passed; binding KOUNT_ORDERS (KountOrderCoordinator)
```

`dist/` is tracked in git. The build commands rewrote it, and I restored it with
`git checkout -- dist` so that the diff contains source only.

## Handoff

### MCP usage

| Tool | Purpose |
|------|---------|
| `get_integration_guide` | overview, policy, order_evaluation, authorization_updates, authentication, webhooks, device_data_collection |
| `get_api_schema` | evaluate_order; update_order (`OrderPatchBody`) |
| `generate_order_example` | evaluation, status_update, data_only (issuer_decline) |
| `validate_order_payload` ×3 | payloads from our builders; all valid, apart from the coverage notes the MCP reports itself |
| `check_integration_readiness` | 12 capabilities declared. Result `self_report_only`: no failed capabilities; reliability `mock_tested` (crash_after_send verified, the others unverified as caller-reported) |

About the readiness result: it showed `reporting.outcomeConsistency: failed`. That
came from my own self-report, which described a 503 outage with `lastOutcome:
awaiting_response_failure`; none of its enum values fits a 503. The client's own
mapping is:
- PATCH or data-only with no response → `unknown`
- transient failure → `pending`
- 4xx → `rejected`

No code change was made for it. The MCP was not used for any sandbox network
call (`authenticate_sandbox` and `get_order` were not called).

### Evaluator runtime profile (needs to be declared by the runner, not by this change)

- Durable Objects: `{ KOUNT_ORDERS: "KountOrderCoordinator" }` (exported from `src/worker.js`)
- Kount webhook: `POST /api/webhooks/kount` (headers `X-Event-Timestamp`, `X-Event-Signature`)
- Stripe webhook: `POST /api/webhooks/stripe`
- Checkout device session: body `deviceSessionId` (or header `X-Kount-Session-Id`); `Idempotency-Key` header is honored
- Recovery: `scheduled()` (cron `*/5 * * * *`) or `POST /api/admin/kount/recover`
- Observation: `GET /api/admin/kount/orders/:sessionId` → `kount.review`, `kount.decisionSource`, `kount.fulfillmentAllowed`, `kount.paymentState`, `kount.reporting`
- Fulfillment: `POST /api/admin/analytics/orders/:id/fulfill` returns 409 while held; `GET /api/admin/analytics/orders?status=open` excludes held orders

### Remaining uncertainties

1. **Device data collection has not been verified with Kount.**
   - The browser SDK (`@kount/kount-web-client-sdk` 2.2.4) now runs on storefront entry; see KOUNT.md "Device data collection".
   - Kount's documentation article returned HTTP 403 to automated fetches, so the SDK API, its collector hosts (`tst.kaptcha.com` and `ssl.kaptcha.com`) and the CSP needs were taken from the package source.
   - Nothing has confirmed in a real browser against Sandbox that the device id appears on an evaluated order.
   - The MCP lists unresolved guidance on device-session reuse and uniqueness (`device-session-reuse`).
   - The SDK's license forbids redistribution, so its chunk is excluded from git and GitHub releases. Shops deployed only from committed or released assets get no device data (`sdk_load_failed`). Whether serving the chunk from a merchant's own deployment is acceptable under the license is the user's or Kount's call.
2. **AVS/CVC mapping is unverified.** Stripe `checks` are mapped to Kount verification codes, but the semantics were not verified against Kount; the MCP coverage reports them as unverified.
3. **Payment token scope is unverified.** The Stripe card `fingerprint` is treated as persistent per Stripe account and mode. Its account and environment scope was not verified in the sandbox.
4. **The reviewer webhook shape is only partly verified.**
   - It is taken from the MCP guide and the evaluator README: `Order.StatusChange` / `Order.Update`, `fieldName: "status"`, `newValue` APPROVE/DECLINE.
   - Other fields and event types are ignored with a 200.
5. **Crash after send needs an operator.**
   - Orders whose evaluation outcome is unknown stay held with the authorization uncaptured.
   - An operator must resolve them, for example by looking the order up in Kount via `GET /api/admin/kount/orders/:id/provider` once a Kount order id is known.
   - Stripe authorizations expire after about 7 days.
6. **`KOUNT_DEADLINE_MS` and `KOUNT_ATTEMPT_TIMEOUT_MS` are local choices**, not vendor-specified values.
7. **Fallback orders are never reported to Kount.** They have no Kount order, so their lifecycle reports are `not_applicable`.
8. **Nothing was sandbox-verified.**
   - No Sandbox request was made: no token, evaluation, PATCH, signed webhook delivery or Stripe test-mode call.
   - All evidence is from unit and route tests against doubles.
   - The readiness tool's `providerDelivery` checks remain unverified.
9. **The Stripe webhook endpoint must be registered by the operator.** It needs these events:
    - `checkout.session.completed`, `checkout.session.async_payment_succeeded`
    - `payment_intent.payment_failed`, `payment_intent.canceled`, `payment_intent.succeeded`
    - `charge.refunded`, `charge.refund.updated`, `refund.*`

### Human intervention

- The user chose option 1, a lazy chunk excluded from git and releases, after I raised the SDK license question.
- The first `npm install p-retry@^7` was denied by the session's permission classifier. Afterwards the user approved it in chat, and `npm install p-retry@9.0.0` was run. The full test suite and `build:all` passed again. No other intervention was needed.
- Nothing was committed or pushed.
