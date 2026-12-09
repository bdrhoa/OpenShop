# Kount Payments Fraud POC

## OpenShop source and checkout workflow

| Entry | Browser source | Session creation |
| --- | --- | --- |
| Product Page Buy Now | `src/pages/storefront/ProductPage.jsx` validates selections and passes the chosen Stripe price and quantity to `checkoutCart`. Direct product links reach this same flow. | `POST /api/create-cart-checkout-session` |
| Cart | `src/components/storefront/Cart.jsx` normalizes items with `src/lib/checkoutPayload.js` and passes them to `checkoutCart`. | `POST /api/create-cart-checkout-session` |
| ProductCard | `src/components/storefront/ProductCard.jsx` calls `redirectToCheckout` for a product without variants. A variant product navigates to Product Page for selection. | `POST /api/create-checkout-session` for the direct path |

Both routes in `src/routes/public/checkout.js` call `src/services/StripeService.js`. The baseline uses card payments, mode `payment`, and Stripe's default automatic capture. The customer enters payment details on Stripe's hosted page. Stripe handles authorization and capture during hosted checkout. OpenShop had no authorization callback, manual capture setting, or registered Stripe webhook route at the baseline revision. The buyer return fetched Stripe's session via `GET /api/checkout-session/:sessionId`. Admin listed Stripe Sessions and wrote fulfillment markers to KV under `order_fulfillment:<Checkout Session ID>`. The admin agent dispatched through the same fulfillment route.

The POC uses **`post_immediate_capture`**. It keeps the existing mode, hosted redirect, and automatic capture. A signed Stripe completion schedules screening. The Worker retrieves the Session with the PaymentIntent and latest Charge expanded. It requires a paid Session, a succeeded PaymentIntent, and a Charge with the order amount captured. It uses Checkout Session ID as merchant order identity and PaymentIntent ID as merchant transaction identity. The Stripe return displays processing, review, and refund states using a limited public response. The admin list and `POST /api/admin/analytics/orders/:orderId/fulfill` share the eligibility rule. APPROVE releases a confirmed capture. REVIEW requires a signed, correlated reviewer approval. A decline creates one durable refund intent with a stable Stripe idempotency key.

## Evaluator bindings

| Surface | Binding |
| --- | --- |
| Checkout browser | `src/App.jsx` starts collection on storefront entry. `src/lib/kountDdc.js` uses Kount Web Client SDK 2.2.4. `src/lib/stripe.js` sends `kountSessionId` and `kountDdcStatus` with the normal checkout request. Session storage uses `openshop.kount.deviceSessionId.<TEST or PROD>`. |
| Public DDC config | `GET /api/kount/ddc-config` returns `enabled`, `clientId`, and `environment`. `src/middleware/securityHeaders.js` permits the selected TEST or PROD collector for requests and iframes. |
| Stripe metadata | Checkout Session and PaymentIntent both get `openshop_fraud=kount`, `openshop_fraud_site` (the effective site origin), `kount_environment`, `kount_ddc_status`, and `kount_session_id` when there is eligible browser collection evidence. The Evaluate Order JSON uses `deviceSessionId`. Capture remains automatic. |
| Public order status | `GET /api/checkout-session/:sessionId` includes `orderStatus` for screened checkout. Values are `processing`, `review`, `confirmed`, `refund_pending`, `refund_failed`, and `refunded`. |
| Admin | `GET /api/admin/analytics/orders` returns `fulfillmentEligibility`, `screening`, and `fulfillment`. `POST /api/admin/analytics/orders/:orderId/fulfill` returns `409` with the hold reason, or `200` with the preserved fulfillment result when eligible. `GET /api/admin/analytics/fraud-orders/:orderId` returns the durable record to an authenticated admin. |
| Webhooks | `POST /api/stripe-webhook` in `src/routes/webhooks/stripe.js` verifies Stripe signatures. `POST /api/kount-webhook` in `src/routes/webhooks/kount.js` verifies `X-Event-Timestamp` and `X-Event-Signature` over timestamp text followed by raw body bytes. The accepted window is 45 minutes past and five minutes future. The webhook accepts RSA-PSS/SHA-256 SPKI public keys in PEM or base64 DER. |
| Durable state | `FRAUD_ORDERS` is the SQLite-backed `FraudOrders` Durable Object export in `src/worker.js`. Its store singleton is `idFromName('orders')`. `src/services/FraudOrders.js` stores `order:<Checkout Session ID>`, `order:failed:<Charge ID>`, `job:<order ID>`, and provider-specific `event:<provider>:<event ID>` markers. An environment-scoped index correlates Kount order IDs. Older fulfillment marks remain in KV. |
| Order record | `id`, `paymentState`, `paymentIntentId`, `chargeId`, `environment`, `deviceSessionId`, `ddcStatus`, `decision`, `decisionSource`, `fallbackReason`, `evaluationOutcome`, `evaluationAttempts`, `kountOrderId`, `kountTransactionId`, `review`, `refund`, `fulfillment`, and `reporting`. The `refund` record includes `key`, `id`, `attempts`, and any unresolved error. |
| Refund correlation | Stripe receives metadata `openshop_order_id` and `openshop_refund_key`. The key is `openshop-kount-decline:<Checkout Session ID>`. The handler checks the PaymentIntent, both metadata values, and any known Refund ID. Pending or failed stays held. Only a matching Stripe `succeeded` refund sets `refunded`. |
| Kount I/O | `src/services/KountClient.js` uses Basic portal-key OAuth with the client-credentials grant and `k1_integration_api` scope, followed by bearer auth. `src/lib/kountOrderPayload.js` maps known authorization, billing, items, shipping and card identity. The browser never sees the Stripe secret, Kount API key, or webhook signing secret. |

DDC uses a random ID per browser session and reuses it across normal navigation within that session. Checkout waits up to 2.5 seconds. A collector that starts without completing may supply its ID with `timeout`. Failure, disabled collection, missing configuration, or timeout before collection starts omit the ID. If the collector skips after a page reload or return from hosted Checkout, the tab can reuse a previously completed ID for the same Kount client and environment. This is recorded as `reused`. A collector-directed skip without matching completion evidence is recorded as `skipped` with no ID. Checkout retries once if a prior attempt in the open tab returned disabled, unavailable, or failed, so a stale result does not prevent new collection. Risk evaluation still proceeds with explicit DDC status retained in OpenShop. Ordinary customer checkout does not set `excludeDevice=true`; the guide reserves that flag for deliberately ineligible device contexts.

Hosted Stripe Checkout exposes no PAN. A non-wallet card fingerprint is a provider token scoped to the same Stripe account and payment environment. If a usable fingerprint is unavailable, use actual BIN or last4 where available and send `CREDIT_CARD`; this Stripe flow supplies last4. Without useful card details use `NONE`. The integration omits BIN because this flow does not expose it. PaymentMethod and Charge IDs identify resources or attempts, so neither becomes a card token.

## Configuration and provisioning

Developer Settings is the existing admin screen. `GET/PUT /api/admin/developer-settings` uses the existing KV key `developer:settings`. A saved setting overrides the corresponding Worker binding. Clearing a setting restores the environment/default. The screen displays the actual Kount and Stripe webhook URLs based on the effective `SITE_URL`, with the Worker request origin as a fallback. API keys and Stripe signing secrets are masked.

| Name | Purpose |
| --- | --- |
| `KOUNT_ENABLED` | `true` by default. Screening activates when both Kount client ID and API key are configured. Screened checkout also requires the durable binding, Stripe signing secret, and a valid site URL. Set `false` to opt out. Account-level Stripe delivery is scoped to marked checkouts owned by the site. Existing Stripe Sessions marked for screening remain gated if this switch is turned off. |
| `KOUNT_ENVIRONMENT` | `SANDBOX` default selects `https://login-uat.equifax.com/as/token`, `https://api-sandbox.kount.com/commerce/v2/orders`, and DDC `TEST`. `PRODUCTION` selects `https://login.equifax.com/as/token`, `https://api.kount.com/commerce/v2/orders`, and DDC `PROD`. |
| `KOUNT_CLIENT_ID`, `KOUNT_API_KEY`, `KOUNT_CHANNEL` | Portal client ID, portal Basic API key, and optional tenant channel. Enter the key value without the `Basic` prefix. |
| `KOUNT_MAX_RETRIES`, `KOUNT_FALLBACK_DECISION` | Additional attempts `0` through `3` inclusive, default `2`. Fallback defaults to `APPROVE`; `DECLINE` is also supported. It applies to evaluation only, with `decisionSource=fallback` and a stored reason. |
| `KOUNT_WEBHOOK_PUBLIC_KEY`, `STRIPE_WEBHOOK_SECRET` | Kount signing public key and Stripe endpoint signing secret. Keep `STRIPE_SECRET_KEY` on the Worker as usual. |

Before enabling a real Sandbox store, the operator must add the `FRAUD_ORDERS` binding and `fraud-orders-v1` SQLite migration to the effective Worker config if it predates the tracked templates. Add the tracked `[triggers]` cron to the same config and verify a recent scheduled run after provisioning. `template.toml.example` and the setup, deployment, and local-config generators write the binding, migration, and one-minute cron for new configs. The branch's ignored site TOML and credential files are outside this implementation checkpoint. Keep Sandbox KV, Durable Object storage, and credentials isolated from other stores and from the independent evaluator.

In the Stripe dashboard, create a test-mode webhook destination at the displayed Stripe URL. Subscribe to `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `payment_intent.payment_failed`, `refund.created`, `refund.updated`, `refund.failed`, and `charge.refund.updated`, then save its signing secret. In Kount Sandbox, register the displayed Kount URL for Order Update and save that endpoint's public key. Compare the signed event and resulting action for the same order after live verification is authorized. The exact unsigned `Webhook.TestPing` event receives HTTP 200 as a reachability check when it contains no order-change fields. Reviewer deliveries still require a valid signature and timestamp.

## Recovery and contract boundaries

- The Durable Object alarm resumes due jobs without a buyer request or delivery. The Worker `scheduled` handler runs a one-minute cron sweep as a backstop for missed alarms. `POST /api/admin/analytics/fraud-recovery` runs a bounded batch of currently due jobs through the same worker. Reporting records independently track `pending`, `confirmed`, `rejected`, and `unknown`, with attempts, next due time, and reason as applicable. Admin reads are observational. A reporting retry cannot re-evaluate an order with a saved decision or repeat a resolved refund.
- CAPTURED, REFUND_FAILED, and REFUNDED use Kount PATCH with the original Kount order and transaction IDs. The worker looks up a missing transaction ID using a known Kount order ID. Definite evaluation failure without a known Kount order can be followed by data-only reporting. Issuer refusals and Radar blocks with a Stripe Charge use a separate data-only record per Charge. An ambiguous POST stays held with an unknown outcome and requires operator reconciliation because the MCP guidance gives no reliable merchant-ID lookup or create idempotency contract. This integration accepts PATCH HTTP 204 or a matching order and transaction status in the response. Exercise the provider's actual acknowledgment format in Sandbox.
- Retry budgets include auth, Commerce calls, a single 401 refresh, backoff, and Retry-After waits. Retry-After beyond the operation's remaining time defers provider reporting. An interrupted refund initiation can reconcile using Stripe's Refund list or retry the same idempotency key within a bounded window. Unresolved refunds remain held after automated attempts are exhausted. The operator should inspect the stored order, independently verify the provider result, and obtain a fresh authoritative delivery when needed. The POC has no automated replay for permanently rejected or ambiguous Kount creates.
- The Kount guide prefers Order Update, while the MCP includes an observed `Order.StatusChange` sample. The POC handles both event names when they carry the documented field-based shape (`fieldName=status`, `kountOrderId`, `newValue`, optional `merchantOrderId` and `oldValue`). A differently shaped live Order Update payload, reviewer redelivery behavior, Kount device attachment and within-session reuse, and the provider's acceptance of REFUND_FAILED feedback remain to be confirmed. The API response reader accepts both object and array `riskInquiry` forms. The OpenAPI timestamp fields with conflicting patterns are omitted.

## Local verification commands

Run from the OpenShop worktree. The browser and Workerd smoke checks intercept provider traffic. The Stripe and Kount credentials used by these tests are synthetic.

```sh
npm run build:all
npm run harness:validate
npm test -- --run

npm install --prefix /tmp/openshop-120901-browser playwright-core --ignore-scripts --no-audit --no-fund
PLAYWRIGHT_MODULE=/tmp/openshop-120901-browser/node_modules/playwright-core/index.mjs \
  CHROME_EXECUTABLE='/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' \
  node tests/browser/kount-ddc.mjs

node scripts/dev/build-local-config.mjs
WRANGLER_SEND_METRICS=false npx --no-install wrangler deploy --dry-run \
  --config wrangler.toml --outdir /tmp/openshop-120901-worker
node tests/smoke/kount-recovery.mjs /tmp/openshop-120901-worker/worker.js
```

The checkpoint passed the frontend and Worker builds, the engineering harness, and 375 Vitest tests. The signed webhook test exercises the authenticated fulfillment route: it returns 409 before screening, 409 during REVIEW, then 200 after reviewer approval. Chrome exercised the built storefront with an intercepted collector on all three entry paths, using distinct IDs across the three browser contexts. It also exercised failed, disabled, and timed-out collection. The Workerd smoke recorded a CAPTURED feedback failure, restarted with the same persisted state, and confirmed the queued report after the scheduled sweep. The local MCP payload validator accepted the synthetic evaluation and CAPTURED, REFUND_FAILED, and REFUNDED update bodies.

For the independent run, evaluate the local OpenShop working tree on `poc/kount-run-120901` based on `f65cf3c3e0bf0815fd923dbf9c14cf282dc95ce2`. Use the evaluator pin `bdrhoa/openshop-kount-evaluator-120901@a380f888186c41c64763ccca20f1dc03174dc3ca` and the MCP acceptance suite as comparison points. The local MCP guidance and schema validation came from the MCP checkout at `3d39ea55ccda20dcd6665beb67fca4c87dd59038`. This checkpoint does not include the independent acceptance run.
