# Kount Payments Fraud screening

OpenShop screens every paid hosted-Checkout order with Kount Payments Fraud v2
and gates fulfillment on the outcome. Execution plan and verification:
[exec-plans/active/kount-payments-fraud.md](./exec-plans/active/kount-payments-fraud.md).

## Workflow decision: `post_immediate_capture`

Established from source at baseline `f65cf3c`:

| Question | Answer (source) |
|----------|-----------------|
| Checkout entry points | ProductCard **Buy Now** → `POST /api/create-checkout-session` (`src/components/storefront/ProductCard.jsx`); Product page **Buy Now** → `POST /api/create-cart-checkout-session` with one item (`src/pages/storefront/ProductPage.jsx`); Cart **Checkout** → `POST /api/create-cart-checkout-session` (`src/components/storefront/Cart.jsx`). All three redirect to Stripe hosted Checkout. |
| Authorization / capture | `StripeService.createCheckoutSession` / `createCartCheckoutSession` use `mode: 'payment'` with no `payment_intent_data.capture_method`, so Stripe authorizes **and captures** inside hosted Checkout. OpenShop never authorizes or captures itself. |
| When the app learns the outcome | Before this work: only from the Success page and the admin's Stripe session list. Now: `checkout.session.completed` / `async_payment_succeeded` on `POST /api/stripe-webhook`. |
| Order state | Order ID = Checkout Session ID (`cs_…`). Fulfillment state is KV `order_fulfillment:<cs>`; screening state is KV `fraud:order:<cs>`. |
| Fulfillment write path | `POST /api/admin/analytics/orders/:orderId/fulfill` is the only writer. The admin Fulfillment page and the store agent's `fulfill_order` tool both call it, so the gate lives there. |

Because capture has already happened when Kount is asked, Kount is evaluated
after capture, its decision controls **fulfillment** (not payment), and a
decline is unwound with a refund. Existing checkout and capture behavior is
unchanged.

## Decision handling

| Outcome | Payment | Fulfillment |
|---------|---------|-------------|
| Screening pending / unknown / config error | captured | **blocked** (409) |
| APPROVE (Kount) | captured | released once capture is confirmed |
| APPROVE fallback (Kount unusable, `KOUNT_FALLBACK_DECISION=APPROVE`) | captured | released, recorded `decisionSource=fallback` + `fallbackReason`, escalated |
| REVIEW | captured (kept) | **held**; a verified reviewer APPROVE releases it, with no second capture |
| DECLINE (Kount, reviewer, or `DECLINE` fallback) | idempotent refund started | **blocked**; `refund_pending` and `refund_failed` stay unresolved until Stripe confirms `succeeded` |
| Conflicting reviewer decisions | unchanged | blocked (`review_conflict`), escalated, no payment effects |

REVIEW is never a fallback. Refund idempotency key:
`openshop-kount-refund-<cs>-<intentId>`; refund metadata `openshop_order_id`,
`openshop_refund_intent_id`, `kount_decision_source`.

Eligibility `reason` codes returned by the gate: `screening_pending`,
`screening_unknown`, `screening_config_error`, `payment_not_captured`,
`review_open`, `review_conflict`, `declined`, `refund_pending`, `refunded`,
`refund_failed` (blocked) and `approved`, `approved_fallback`,
`review_approved` (eligible). Orders placed before the integration have no
screening record and are blocked as `screening_pending`.

## Configuration

All settings resolve **KV override (Developer Settings) → Worker ENV**, using
the existing `DeveloperSettingsService`. They appear under **Admin → Developer
settings → Fraud screening (Kount)** and are not agent-writable. Invalid
values are rejected on save; an invalid ENV value blocks screening
(`screening_config_error`) instead of silently using a default.

| Name | Values / default | Secret |
|------|------------------|--------|
| `KOUNT_ENVIRONMENT` | `SANDBOX` (default) \| `PRODUCTION` | no |
| `KOUNT_CLIENT_ID` | Kount client ID (also used by browser DDC) | no |
| `KOUNT_API_KEY` | Kount API key (Basic credential for the token request) | yes |
| `KOUNT_MAX_RETRIES` | `0`–`3`, default `2` | no |
| `KOUNT_FALLBACK_DECISION` | `APPROVE` (default) \| `DECLINE` | no |
| `KOUNT_WEBHOOK_PUBLIC_KEY` | PEM or bare base64 SPKI (RSA); literal `\n` accepted | no |
| `KOUNT_CHANNEL` | optional Kount channel | no |
| `STRIPE_WEBHOOK_SECRET` | `whsec_…` for `/api/stripe-webhook` | yes |

Environments (`src/config/kount.js`):

| `KOUNT_ENVIRONMENT` | Token URL | Orders API | DDC mode |
|---------------------|-----------|------------|----------|
| `SANDBOX` | `https://login-uat.equifax.com/as/token` | `https://api-sandbox.kount.com/commerce/v2/orders` | `TEST` |
| `PRODUCTION` | `https://login.equifax.com/as/token` | `https://api.kount.com/commerce/v2/orders` | `PROD` |

Token: `client_credentials`, scope `k1_integration_api`, cached per
environment + token URL + hashed credential, single-flight refresh, refreshed
60 s before expiry and on any 401.

Retries (`src/services/KountClient.js`): `p-retry`, exponential backoff with
jitter, `KOUNT_MAX_RETRIES` retries, 4 s per attempt, one shared deadline
(8 s evaluation, 15 s reporting). Retried: 408, 429, 5xx, network errors, 401
(after token refresh). Never retried: other 4xx, invalid credentials.
`Retry-After` (seconds or HTTP date) is honoured; when it exceeds the remaining
deadline or the 10 s cap, the call stops (and falls back or stays pending for
recovery) rather than retrying early.

## Routes

| Route | Module | Purpose |
|-------|--------|---------|
| `POST /api/stripe-webhook` | `src/routes/webhooks/stripe.js` | Stripe events, verified over the raw body (`Stripe-Signature`, `STRIPE_WEBHOOK_SECRET`). Missing secret → 503, bad signature → 400. |
| `POST /api/kount-webhook` | `src/routes/webhooks/kount.js` | Kount events. RSA-PSS SHA-256 (salt 32) over `X-Event-Timestamp` text + raw body bytes, signature in `X-Event-Signature`. Timestamp ≤ 45 min old, ≤ 5 min ahead. Exact unsigned `Webhook.TestPing` → 200 no-op. Missing key → 503 for business events. |
| `GET /api/kount/ddc-config` | `src/routes/index.js` | Browser DDC config `{ enabled, clientId, environment }` (no secrets). |
| `POST /api/admin/analytics/orders/:orderId/fulfill` | `src/routes/admin/analytics.js` | **Gated** fulfillment; 409 `{ error, reason, fraud }` when ineligible. |
| `GET /api/admin/analytics/orders` | same | Each order carries `fraud` (status + eligibility). |
| `GET /api/admin/fraud/orders/:orderId` | `src/routes/admin/fraud.js` | Screening summary for one order. |
| `POST /api/admin/fraud/recovery` | same | Run recovery now (same work as the cron). |
| `POST /api/admin/developer-settings/stripe-webhook` | `src/routes/admin/developer-settings.js` → `src/services/StripeWebhookRegistrationService.js` | **Register Stripe webhook** button: creates (or repairs) the Stripe endpoint for `/api/stripe-webhook` with the store's own key and saves `STRIPE_WEBHOOK_SECRET` server-side. Body `{ rotate?: true }` forces a new endpoint + secret. |
| `GET/PUT /api/admin/developer-settings` | `src/routes/admin/developer-settings.js` | Includes `webhooks: { kount, stripe }` — the real URLs, shown read-only. |

Stripe events handled: `checkout.session.completed`,
`checkout.session.async_payment_succeeded`,
`checkout.session.async_payment_failed`, `checkout.session.expired`,
`payment_intent.payment_failed`, `refund.created`, `refund.updated`,
`refund.failed`, `charge.refund.updated` (`STRIPE_WEBHOOK_EVENTS` in
`src/config/kount.js`). Register the endpoint with **Admin → Developer
settings → Register Stripe webhook**: it subscribes exactly these events
(pinned to the SDK's API version), stores the signing secret without
returning it, repairs an existing endpoint on a second click, and replaces
older OpenShop-created endpoints (metadata `openshop_managed=true`) whose
secret is unknown. Endpoints at the same URL that OpenShop did not create are
left alone and reported.

Kount events: only status changes are acted on — `fieldName: "status"` with
`newValue` `APPROVE` or `DECLINE`, correlated by `kountOrderId` (or `orderId`)
via `fraud:kount-order:<id>`. Duplicate key: `id` / `eventId`, else SHA-256 of
timestamp + body. An event for an unknown order is stored verified
(`fraud:deferred:kount:*`, 202) and applied once the order is screened.

## Order fields sent to Kount

Built by `src/lib/kountOrderPayload.js` from the expanded Checkout Session
(`payment_intent.latest_charge`) and its line items:

- `merchantOrderId` = Checkout Session ID; `channel` = `KOUNT_CHANNEL`
- `deviceSessionId` = browser DDC session ID (omitted when none was collected)
- `userIp` = `CF-Connecting-IP` at checkout-session creation (IPv4 only)
- `items[]` (`id`, `name`, `description`, `price` minor units, `quantity`)
- `fulfillment[]` (`SHIPPED`, recipient from shipping details)
- `transactions[0]`: `processor: STRIPE`, `payment` (`type: TOKEN`,
  `paymentToken` = Stripe card **fingerprint** as the persistent token
  (`CREDIT_CARD` when Stripe gives no fingerprint),
  `last4`, `cardBrand`, expiry; no BIN, never a non-persistent ID),
  `subtotal`, `orderTotal`, `currency`, `tax`, `billedPerson`,
  `authorizationStatus` (`APPROVED`, CVV/AVS from card checks, auth code,
  charge ID), `merchantTransactionId` = PaymentIntent ID.

Refused attempts (`payment_intent.payment_failed`) are reported data-only
(`riskInquiry=false`) with `authResult: DECLINED` (issuer decline) or
`UNKNOWN` (Radar block).

## Durable payment reporting and recovery

Captured/refunded/refund-failed status updates (`PATCH /orders/{kountOrderId}`)
are KV jobs (`fraud:report:<id>` open, `fraud:report-done:<id>` done; ids
`<cs>:CAPTURED`, `<cs>:REFUNDED`, `<cs>:REFUND_FAILED`, `refused:<chargeId>`).
A job is written before the call and only closed on Kount success, so a
restart cannot lose it.

Recovery entry points (independent of the webhook that started the work):

1. **Cron** — `scheduled()` in `src/worker.js` → `runScheduledFraudRecovery`
   (`src/routes/scheduled.js`). Needs `[triggers] crons = ["*/5 * * * *"]` in
   the site's wrangler config; `template.toml.example` and `scripts/setup.js`
   include it. Sites created before that need it added by hand.
2. **Admin** — `POST /api/admin/fraud/recovery`.

Recovery re-screens orders left pending/unknown, re-checks pending refunds
with Stripe, retries open report jobs and applies deferred Kount/Stripe
events (`fraud:recovery:<cs>` index).

### What a recovery run does

`FraudScreeningService.runRecovery()` (`src/services/FraudScreeningService.js`)
works through four KV queues in order, at most 50 entries from each per run.
It needs no buyer request or webhook, and never repeats a payment effect:
report retries resend only the status message, and refunds go through the
same idempotent refund step as the live path.

1. **Kount status-report jobs** (`fraud:report:<id>`). Jobs not yet due
   (`nextAttemptAt` in the future) are skipped. Each attempt has a 15 s
   deadline (`KOUNT_REPORTING_DEADLINE_MS`).

   | Result | Job state | Next attempt |
   |--------|-----------|--------------|
   | Kount accepted it | `confirmed`, moved to `fraud:report-done:<id>` (kept 30 days); the order's `reporting` entry is marked `confirmed` | — |
   | Permanent 4xx (not 401/408/429), or the token request was refused | `rejected`, escalated | 1 h |
   | Timeout, or the request may have reached Kount | `unknown` | backoff |
   | Failed before sending | `pending` | backoff |
   | Kount credentials not configured | `pending` (attempt not counted) | 15 min |

   Backoff is 1 min, doubling per attempt, capped at 1 h. A job is
   escalated after 12 attempts but stays open and keeps retrying.

2. **Orders without a final result** (`fraud:recovery:<cs>`). Entries not yet
   due (`dueAt`) are skipped; an entry whose order is gone is removed.
   - Screening `unknown` with a known Kount order ID: the order is fetched
     with `GET` and its decision applied, instead of sending a second
     evaluation.
   - Still `pending`, `evaluating`, `unknown` or `config_error`: screening
     runs again. A `config_error` order is retried only once the Kount
     settings are valid.
   - `decided`: the decision's effects are finished: a `CAPTURED` report
     for APPROVE/REVIEW, the refund for DECLINE.
   - Afterwards the entry is removed, unless a refund is still unconfirmed
     or screening is still open; then it is due again in 5 minutes
     (reason `refund_unconfirmed` or `screening_open`).

3. **Early Kount webhooks** (`fraud:deferred:kount:<kountOrderId>:<eventKey>`).
   Each is applied once its order is known, then deleted. One still unmatched
   after 7 days is moved to `fraud:deferred-expired:kount:<kountOrderId>:<eventKey>`
   and logged as an error, for a person to look at.

4. **Early Stripe refund events** (`fraud:deferred:stripe:<refundId>`). Once
   the order has recorded a refund for the same PaymentIntent, the refund is
   fetched from Stripe and applied (this is what confirms a DECLINE refund),
   then the entry is deleted. One still unmatched after 7 days is deleted.

The cron logs `[fraud-recovery] run complete` with counts of report jobs,
orders and early events handled. Without a KV binding it logs an error and
does nothing. The admin endpoint returns the same summary as JSON.

## Browser device data collection (DDC)

`src/lib/kountDdc.js`, started by `KountDeviceCollector` in `src/App.jsx` on
every storefront route (not `/admin`, not `/success`), using
`@kount/kount-web-client-sdk`.

- Session ID: 32 hex chars from `crypto.getRandomValues`, stored in
  `sessionStorage['openshop.kount.deviceSessionId']` — fresh per browser
  session, reused across navigation in that session.
- Checkout waits at most 2.5 s for collection, never blocks checkout.
- Request body fields on both checkout endpoints: `kountSessionId`
  (`^[A-Za-z0-9]{1,32}$`) and `kountDdcStatus` (`collected` | `timeout` |
  `failed` | `disabled` | `unavailable`). `failed`/`disabled`/`unavailable`
  send no ID. The server records `missing` when nothing was sent and
  `invalid` when an ID fails validation (the ID is then dropped).
- Carried to the evaluation through Stripe session metadata
  `kount_session_id` / `kount_ddc_status` and `fraud:handoff:<cs>`.
- CSP allows `tst.kaptcha.com` and `ssl.kaptcha.com` (connect + frame).

## Known gaps

- **KV has no compare-and-swap.** Writes are serialized per key within one
  isolate and transitions are monotonic, but concurrent isolates can race.
  Recommended: a Durable Object per order.
- Live Sandbox DDC was verified on 2026-12-08 (see the exec plan). Real
  Kount reviewer webhook delivery is **not yet verified**.
- Kount webhook event names/payload shape are inferred; only status changes
  are processed.
- Fallback-decided orders have no Kount order, so their status reporting is
  `not_applicable`.
- Refund `reason` is omitted to avoid Stripe Radar side effects.
