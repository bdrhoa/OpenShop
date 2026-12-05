# Kount Payments Fraud

OpenShop screens Stripe Checkout orders with **Kount Commerce v2** using the
**post-authorization** flow. Checkout authorizes the card. Kount evaluates the
authorized order. OpenShop then captures, cancels or holds the payment.

Execution plan and handoff: [exec-plans/active/kount-payments-fraud.md](./exec-plans/active/kount-payments-fraud.md).

## Flow

1. `POST /api/create-checkout-session` (or the cart variant), when Kount is configured:
   - Stripe Checkout uses `capture_method: manual` and sets PaymentIntent metadata `openshop_kount=1`.
   - The browser's device session id (`deviceSessionId` in the body, or the `X-Kount-Session-Id` header) is registered with the order's coordinator.
   - An `Idempotency-Key` header is forwarded to Stripe as `openshop-checkout-<key>`.
2. Stripe calls `checkout.session.completed` on `/api/webhooks/stripe`. The success page also triggers the same step. Then:
   - The coordinator posts the order to Kount with `?riskInquiry=true`, `transactionStatus: AUTHORIZED`.
   - It persists the decision and its provenance before doing anything else.
3. What happens next depends on the decision:

   | Decision | Payment | Fulfillment | Reported to Kount |
   |----------|---------|-------------|-------------------|
   | APPROVE | capture | allowed | `CAPTURED` |
   | REVIEW | capture | **blocked** until the reviewer decides | `CAPTURED` |
   | DECLINE | cancel the authorization | blocked | `CANCELED` |

4. Reviewer decisions arrive on `/api/webhooks/kount` as signed `Order.StatusChange` events:
   - APPROVE releases fulfillment.
   - DECLINE issues one idempotent Stripe refund. The order is marked refunded only after Stripe confirms the refund, and then `REFUNDED` is reported (`REFUND_FAILED` if the refund fails).
5. Every 5 minutes a cron job (`scheduled()`) resumes pending status reports, deferred webhooks and unfinished captures or refunds. `POST /api/admin/kount/recover` does the same on demand.

The pre-authorization flow (Kount before the card is authorized) is **not**
supported. Hosted Stripe Checkout gives the merchant no step before authorization.

## Device data collection

The storefront runs Kount's Web Client SDK (`@kount/kount-web-client-sdk`, pinned to 2.2.4) so that Kount receives device data for each evaluated order.

- **Where it runs:** on every storefront entry (`src/main.jsx`), deep links included, but not on `/admin`. Buyers can reach hosted Stripe Checkout from any product link, so collection cannot wait for a checkout page.
- **Settings:** `GET /api/kount/device-config` returns `{ enabled, clientId, environment }`.
  - `environment` is `TEST` for `KOUNT_ENVIRONMENT=SANDBOX` and `PROD` for `PRODUCTION`.
  - Collection is enabled only when new checkouts are actually screened.
  - No secrets are returned.
- **Session id:** one id per browser session (`sessionStorage`). The collector uses it, and every checkout request sends the same id as `deviceSessionId`, so the coordinator attaches it to the Kount evaluation.
- **Before the redirect:** `goToCheckout()` waits up to 2 s for the SDK's `collect-end`, then redirects to Stripe whatever happened.
- **Failures never block checkout.** Each one is logged as a distinct outcome: `config_unavailable`, `sdk_load_failed`, `start_failed` or `timeout`.
- **CSP:** `connect-src` and `frame-src` allow `https://tst.kaptcha.com` and `https://ssl.kaptcha.com`, the SDK's collector hosts.
- **The SDK is fetched lazily** into its own chunk, `dist/assets/kount/kount-ddc-<hash>.js`.

### Licensing: the SDK is never committed or released

The SDK's license grants use for calls to Kount's Risk Inquiry Service, but it forbids distributing the SDK "in any products" or "in object code form". OpenShop commits `dist/` and publishes built assets as GitHub Release files, so the chunk is excluded from both:

- `.gitignore` lists `dist/assets/kount/`.
- `.github/workflows/build.yml` runs `git rm --cached` on that directory after `git add -f dist/`.
- `scripts/generate-asset-manifest.js` skips it, so it is never a release asset.
- All of these share `scripts/kount-ddc-assets.js`, which `vite.config.js` also uses to place the chunk.

**Consequence:** a shop deployed with `npm run build` and `wrangler deploy` (including `scripts/deploy.js`) serves the chunk normally. A shop deployed only from committed or released assets has no chunk: the collector logs `sdk_load_failed`, and checkout proceeds without device data. `src/main.jsx` does not reload the page for this missing chunk.

## Components

| File | Role |
|------|------|
| `src/config/kount.js` | Endpoint selector, setting definitions, KV prefixes, constants |
| `src/lib/kountConfig.js` | Setting validation and loading (fail closed on bad values) |
| `src/lib/kountPayload.js` | Evaluation, data-only and PATCH payload builders, response parsing |
| `src/lib/kountWebhook.js` | RSA-PSS verification, freshness, event id, reviewer event parsing |
| `src/services/KountClient.js` | OAuth token cache plus `p-retry` HTTP client (backoff, jitter, Retry-After, timeouts, deadline) |
| `src/services/KountOrderCoordinator.js` | Durable Object: one serialized writer per checkout session |
| `src/services/KountService.js` | Worker-side facade: runtime config, coordinator calls, recovery, status |
| `src/routes/public/webhooks.js` | Kount and Stripe webhook processors |
| `src/lib/kountDevice.js` | Browser collector: session id, lazy SDK load, bounded wait |
| `src/routes/public/kount.js` | `GET /api/kount/device-config` |
| `scripts/kount-ddc-assets.js` | SDK chunk placement and its exclusion from git and releases |
| `src/routes/admin/kount.js` | Admin status, recovery, auth check, per-order snapshot |

## Configuration

These settings come from env vars, or can be edited in **Admin → Developer Settings → Kount**. A value saved in the UI takes precedence over the env var.

| Setting | Default | Notes |
|---------|---------|-------|
| `KOUNT_ENVIRONMENT` | `SANDBOX` | `SANDBOX` or `PRODUCTION`. This one setting selects both the token URL and the API URL. Separate URL overrides are rejected. |
| `KOUNT_CLIENT_ID` | none | Required to enable screening |
| `KOUNT_API_KEY` | none | Secret. Never returned to the browser |
| `KOUNT_CHANNEL` | none | Optional; sent as `channel` when set |
| `KOUNT_MAX_RETRIES` | `2` | 0–3 retries after the first attempt |
| `KOUNT_FALLBACK_DECISION` | `APPROVE` | `APPROVE` or `DECLINE`. Used only when the evaluation POST ends without a usable decision |
| `KOUNT_ATTEMPT_TIMEOUT_MS` | `8000` | Time limit for each attempt |
| `KOUNT_DEADLINE_MS` | `30000` | Total time limit for an operation, retries included |
| `KOUNT_WEBHOOK_PUBLIC_KEY` | none | PEM or bare base64 SPKI. Required to accept reviewer events |
| `STRIPE_WEBHOOK_SECRET` | none | Required by `/api/webhooks/stripe` |

The Developer Settings page also shows, read-only:
- both webhook URLs, built from `SITE_URL`
- configuration problems
- the public key's fingerprint

Screening **fails closed** when:
- **Settings are invalid:** checkout returns 503.
- **Screening is configured but the `KOUNT_ORDERS` binding is missing:** checkout returns 503.
- **Credentials disappear after checkout:** the order is held and the payment is left authorized.

### Worker bindings

`scripts/deploy.js` adds these automatically via `scripts/kount-toml.js`. See also `template.toml.example`.

```toml
[[durable_objects.bindings]]
name = "KOUNT_ORDERS"
class_name = "KountOrderCoordinator"

[[migrations]]
tag = "kount-v1"
new_sqlite_classes = ["KountOrderCoordinator"]

[triggers]
crons = ["*/5 * * * *"]
```

## Reliability rules

- **Retries:** done with `p-retry`.
  - Backoff is exponential with jitter (250 ms, ×2, capped at 4 s).
  - `Retry-After` is honored. If waiting for it would pass the deadline, the client stops instead of retrying early.
  - Retried: 408, 429 and 5xx.
  - A Commerce 401 discards the cached token, fetches a new one and retries within the same budget.
  - Other 4xx responses are permanent and are not retried.
- **Fallback:** applied only when the evaluation POST ends without a usable decision. The order is marked `decisionSource: "fallback"`, with a `fallbackReason` and the attempt count.
  - REVIEW is never replaced by the fallback.
  - A fallback order has no Kount order id, so its status reports are `not_applicable`.
- **Crash after send:** if a restart finds an evaluation still `in_flight`, the evaluation becomes `unknown`:
  - The order is held and escalated.
  - Nothing is resent and no money moves.
  - An operator resolves it (see the handoff for why).
- **Payment effects:**
  - Every Stripe call uses a deterministic idempotency key: `kount-capture-<pi>`, `kount-cancel-<pi>` or `kount-refund-<pi>`.
  - Each intent is persisted before the call is made.
- **Webhooks:**
  - Signatures are RSA-PSS / SHA-256 with salt length 32, computed over `X-Event-Timestamp + raw body`.
  - Events older than 45 minutes, or more than 5 minutes in the future, are rejected.
  - Verification happens before the event is parsed.
  - Duplicates are recognized by event id.
  - When two reviewer decisions conflict, the first one applied stands. The second is recorded and escalated, and fulfillment stays blocked.
  - Events that arrive before the order is evaluated are stored durably and applied afterwards.
- **Status reports:** sent in order. A failed report stays `pending` (tracked in KV under `kount:pending:`) until recovery confirms it. Stripe calls are not repeated.

## Order state (`GET /api/admin/kount/orders/:sessionId`)

`{ kount: { decision, decisionSource, fallbackReason, kountOrderId, review: none|open|approved|declined, paymentState, fulfillmentAllowed, holdReason, buyerStatus, reporting, escalations, conflicts, ... } }`

Admin order lists (`/api/admin/analytics/orders`) include `kount` and
`fulfillmentAllowed` for each order:
- `status=open` hides held orders.
- `status=held` lists only the held orders.

`POST .../orders/:id/fulfill` returns **409** while an order is held.

## Testing

- `tests/unit/lib/kount-lib.test.js`: config, payloads, webhook crypto
- `tests/unit/services/KountClient.test.js`: retry policy against a scripted transport
- `tests/unit/services/KountOrderCoordinator.test.js`: decisions, fallback, reviewer events, and the reliability schedules (simultaneous checkout, crash after send, early callback, refund before save, conflicting reviewers, reporting outage, expiry)
- `tests/unit/lib/kountDevice.test.js`: collector outcomes, bounded wait, chunk isolation helpers
- `tests/integration/kount-integration.test.js`: webhook routes, fulfillment gate, settings validation, checkout options, device config, CSP

All provider doubles are in `tests/utils/kount-fakes.js`. Tests never contact Kount or Stripe.
