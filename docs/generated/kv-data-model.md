# KV data model

**Source of truth in code:** `src/lib/kv.js` (`KVManager`). Update this doc when key patterns change.

## Index keys

| Pattern | Value |
|---------|--------|
| `products:all` | JSON array of product IDs |
| `collections:all` | JSON array of collection IDs |
| `media:all` | JSON array of media IDs |
| `storefront:pages:index` | JSON array of page index entries (`{ slug, createdAt, updatedAt }`) |

## Entity keys

| Pattern | Entity |
|---------|--------|
| `product:{id}` | Product document (includes `images[]`, optional `collectionId`, `archived`) |
| `collection:{id}` | Collection document |
| `collection:products:{collectionId}` | JSON array of product IDs in collection |
| `media:{id}` | Media metadata record |
| `storefront:page:{slug}` | Puck page-builder document (core slugs `home`/`about` plus admin-created dynamic pages; slugs match `[a-z0-9]+(-[a-z0-9]+)*`, reserved route words rejected — see `src/lib/pageContent.js`) |

## Product shape (typical)

```json
{
  "id": "uuid",
  "name": "string",
  "description": "string",
  "price": 0,
  "images": ["url"],
  "collectionId": "optional-uuid",
  "archived": false,
  "variants": []
}
```

## Collection shape (typical)

```json
{
  "id": "uuid",
  "name": "string",
  "description": "string",
  "heroImage": "url"
}
```

## Media shape

```json
{
  "id": "string",
  "url": "string",
  "source": "string",
  "filename": "string",
  "mimeType": "string",
  "driveFileId": "string",
  "createdAt": 0,
  "updatedAt": 0
}
```

## Storefront page shape

```json
{
  "slug": "home",
  "version": 1,
  "updatedAt": "2026-05-28T00:00:00.000Z",
  "data": {
    "content": [
      {
        "type": "HeroSection",
        "props": {
          "id": "home-hero",
          "title": "Welcome to OpenShop"
        }
      }
    ],
    "root": {
      "props": {
        "title": "optional SEO title (string, max 500 chars)",
        "description": "optional SEO description (string, max 500 chars)"
      }
    }
  }
}
```

Only known root props are kept; unknown keys are dropped during sanitization (`validatePageData`).

## Settings and auth

Store settings and admin tokens may use additional keys via `src/services/StoreSettingsService.js` and auth middleware—grep `namespace.put` in `src/` when extending this doc.

**Generated:** manually curated (not auto-synced). Flag drift in [tech-debt-tracker.md](../exec-plans/tech-debt-tracker.md).

## Fraud screening keys (Kount)

Source of truth: `src/services/ScreeningStore.js` (`SCREENING_KEYS`) and
`src/services/FraudScreeningService.js`. See [KOUNT.md](../KOUNT.md).

| Pattern | Value |
|---------|-------|
| `fraud:order:{cs_id}` | Screening record: `payment`, `device`, `screening`, `review`, `fulfillment`, `reporting`, `processedEvents`, `escalation` |
| `fraud:handoff:{cs_id}` | Checkout-time handoff `{ kountSessionId, ddcStatus, userIp }` |
| `fraud:kount-order:{kountOrderId}` | Checkout Session ID (webhook correlation) |
| `fraud:recovery:{cs_id}` | Recovery index `{ dueAt, reasons }` |
| `fraud:deferred:kount:{kountOrderId}:{eventKey}` | Verified Kount event for a not-yet-known order |
| `fraud:deferred-expired:kount:{kountOrderId}:{eventKey}` | Kount event still unmatched after 7 days; kept for manual review |
| `fraud:deferred:stripe:{refundId}` | Stripe refund event not yet correlated |
| `fraud:payment-failure:{pi_id}` | Data-only reporting state for a refused attempt |
| `fraud:report:{jobId}` / `fraud:report-done:{jobId}` | Open / completed Kount status-report job (done records expire after 30 days) |
| `order_fulfillment:{cs_id}` | Existing fulfillment record (written only when the gate allows) |

