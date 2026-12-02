# Server HTTP API

The routes the Flask server in `server/` serves. Every route added to the server gets an entry
here in the same change, with its tests.

## Auth (every route)

The server checks every request before routing, including requests for paths that don't exist:

- **From the LAN:** a request whose source address is in `COUPON_CLIPPER_TRUSTED_NETWORKS` and
  that carries no Cloudflare edge header is trusted. It needs no credentials.
- **Through the tunnel:** a request carrying `Cf-Ray`, `Cf-Connecting-Ip`, or
  `Cf-Access-Jwt-Assertion` came through Cloudflare, whatever its source address (cloudflared
  runs in host network mode, so it connects from loopback). It needs a valid Cloudflare Access
  JWT in `Cf-Access-Jwt-Assertion`: RS256, signed by a key from
  `https://<CF_ACCESS_TEAM_DOMAIN>/cdn-cgi/access/certs`, with `aud` containing
  `CF_ACCESS_AUD`, `iss` equal to `https://<CF_ACCESS_TEAM_DOMAIN>`, and unexpired. An email
  one-time PIN session (`email` claim) and a service token (`common_name` claim) both pass.
- **Anything else** (a direct request from outside the trusted ranges) also needs that JWT.

`X-Forwarded-For` and similar headers are ignored.

Refusals are JSON:

| Status | Body | When |
|---|---|---|
| 401 | `{"error": "Cloudflare Access identity required"}` | No `Cf-Access-Jwt-Assertion` header. |
| 403 | `{"error": "invalid Cloudflare Access identity"}` | Bad signature, wrong `aud` or `iss`, expired, unknown key, or the certs could not be fetched. |
| 403 | `{"error": "Access identity has neither an email nor a service token"}` | Valid token without either claim. |
| 403 | `{"error": "Access is not configured on this server"}` | `CF_ACCESS_TEAM_DOMAIN` or `CF_ACCESS_AUD` is unset. LAN requests still work. |

Request bodies over 4 MiB are refused with 413 (a global ceiling; a route may set a lower one).

## Routes

### `GET /healthz`

Liveness check. Opens the database.

```json
{"status": "ok", "schema_version": 1}
```

## Ingest

The routes the extension uses (design sections 5.4 and 6.5), in
`server/coupon_clipper/ingest.py`. All are under `/api/v1` and behind the auth rule above.

### Rules for every ingest route

- **Bodies** are `Content-Type: application/json` (otherwise 415), valid UTF-8 JSON with an
  object at the top, no repeated keys, and no `NaN` or `Infinity` (otherwise 400).
- **Fields** are checked strictly: types (`true` is not a number and `"5"` is not a number),
  required fields, enum values, string lengths and patterns, number ranges, and list lengths.
  **Unknown fields are refused**, at every level, and so are unknown query parameters. An
  optional field may be left out or sent as `null`. Strings refuse control characters, and
  only the free-text `description`, clip `error`, and run error `message` may hold newlines.
- **Every body and query names a `vendor`** (`safeway` for now). An unknown vendor is a 400.
- **Identifiers** (receipt, offer, and store IDs, UPCs, BPNs) are 1 to 64 characters from
  `A-Z a-z 0-9 . _ : -`. A machine label is 1 to 64 characters from `A-Z a-z 0-9 . _ -` and
  inner spaces. Program and type codes (`SC`, `ITEM_DISCOUNT`, `DELI CHICKEN`) are up to 64.
- **Money** is integer cents. **Timestamps** are UTC ISO 8601 ending in `Z`, as JavaScript's
  `toISOString()` writes them; fractional seconds are accepted and dropped. Receipt dates
  (`YYYY-MM-DD`) and times (24-hour `HH:MM`) are store-local.
- **All or nothing.** A request is validated in full before anything is written, and the
  write is one transaction.
- **Re-posting is safe.** Receipts and offers are de-duplicated by vendor ID, clip events by
  (offer, machine, time), prices by (product, store, time, source), and run records by
  (machine, start time).

Validation failures are 400 with the first 20 problems:

```json
{"error": "invalid request",
 "details": [{"field": "receipts[0].line_items[2].upc", "message": "required"}]}
```

Other refusals: 400 `{"error": "body is not valid JSON"}`, 415
`{"error": "Content-Type must be application/json"}`, and 413
`{"error": "request body too large", "limit_bytes": 2097152}`.

| Route | Body limit | List limit |
|---|---|---|
| `POST /api/v1/receipts` | 2 MiB | 100 receipts, 500 line items each, 20 discounts per item |
| `POST /api/v1/offers` | 2 MiB | 1 to 5,000 offers |
| `POST /api/v1/clip-events` | 1 MiB | 2,000 events |
| `POST /api/v1/prices` | 1 MiB | 2,000 observations |
| `POST /api/v1/runs` | 64 KiB | 100 errors |
| `POST /api/v1/runs/lease` | 4 KiB | |

### `GET /api/v1/known-receipts?vendor=safeway`

The receipt IDs already stored, so the extension fetches detail only for new ones.

```json
{"vendor": "safeway", "receipt_ids": ["900000000101", "900000000102"]}
```

### `POST /api/v1/receipts`

New receipts with their line items. A receipt already stored is skipped whole. Line items
keep their order (`line_no`); the same product on two lines is two units. Products are
created or matched by BPN, else UPC, and flagged by the non-product rule.

```json
{"vendor": "safeway",
 "receipts": [{
   "receipt_id": "900000000101",          "purchase_date": "2026-11-20",
   "purchase_time": "18:57",              "store_id": "9999",
   "item_count": 1,                       "regular_total_cents": 899,
   "discount_total_cents": 200,           "final_total_cents": 699,
   "tax_cents": 0,                        "basket_discount_cents": null,
   "line_items": [{
     "upc": "000000001001", "bpn": "100000001", "name": "Example Diet Cola 12 Pack",
     "department": "Beverages", "quantity": 1, "weight_item": false,
     "regular_price_cents": 899, "discount_cents": 200, "reduced_price_cents": 699,
     "regular_total_cents": 899, "discount_total_cents": 200, "reduced_total_cents": 699,
     "discounts": [{"type": "Savings", "amount_cents": 75},
                   {"type": "Sale Savings", "amount_cents": 125}]}]}]}
```

Required: `receipt_id`, `purchase_date`, `line_items`, and per line `upc`, `name`,
`quantity` (for weight items, the weight), and `weight_item`. A receipt ID repeated within
one request is a 400.

```json
{"receipts_new": 1, "receipts_skipped": 0, "line_items_new": 1}
```

### `POST /api/v1/offers`

The full offer gallery, as one snapshot. Each offer is new (inserted), changed (any field or
the status differs; updated), or unchanged; `last_seen` moves on all three. Stored offers of
that vendor **missing from the snapshot are marked `expired`**, and so is any offer whose
`ends_at` has passed. An empty snapshot is refused, so a failed listing cannot expire
everything. `clip_eligible` is set by the server from the program allowlist (`SC`, `MF`,
`PD` for Safeway); the extension does not send it.

```json
{"vendor": "safeway",
 "offers": [{
   "offer_id": "1000001",  "program": "MF",  "program_type": "ITEM_DISCOUNT",
   "promo_type": null,     "promo_subtype": null,
   "name": "Example Cola", "brand": "Example Cola",
   "description": "Save on any one Example Cola 12 pack.",
   "category": "Beverages", "value_text": "$1.00 OFF",
   "regular_price_cents": null, "min_purchase_cents": null, "usage_type": "O",
   "continuity": {"progress": 7.5, "target": 20, "units": "USD"},
   "starts_at": "2026-11-01T07:00:00.000Z", "ends_at": "2026-12-31T07:59:59.000Z",
   "status": "unclipped"}]}
```

Required: `offer_id`, `program`, and `status` (`unclipped` or `clipped`). The Safeway mapping
for each field is in the `offers` table's comments in `migrations/0001_initial.sql`.

```json
{"offers_seen": 1, "offers_new": 1, "offers_changed": 0, "offers_unchanged": 0,
 "offers_expired": 0}
```

### `POST /api/v1/clip-events`

A batch of clip results from one machine, including any queued while the server was
unreachable. An event may name an offer the server has not seen yet. A successful clip
marks a stored `unclipped` offer `clipped`.

```json
{"vendor": "safeway", "machine": "laptop",
 "events": [{"offer_id": "1000001", "clipped_at": "2026-12-02T18:01:02.345Z", "result": "ok"},
            {"offer_id": "1000002", "clipped_at": "2026-12-02T18:01:03Z", "result": "error",
             "http_status": 429, "error": "Too Many Requests"}]}
```

`result` is `ok` or `error`; `http_status` (100 to 599) and `error` (up to 500 characters) are
optional.

```json
{"events_new": 2, "events_duplicate": 0}
```

### `GET /api/v1/price-targets?vendor=safeway`

The products to price: those on a receipt dated in the last 12 months, leaving out
non-products, most often bought first.

```json
{"vendor": "safeway", "since": "2025-12-02",
 "products": [{"product_id": 12, "upc": "000000001001", "bpn": "100000001",
               "name": "Example Diet Cola 12 Pack", "department": "Beverages",
               "receipts": 2, "last_bought": "2026-11-20"}]}
```

### `POST /api/v1/prices`

Price observations at one store, naming products by the `product_id` from price targets. An
observation needs a regular price, a sale price, or both. `source` is `lookup` (a store price
lookup) or `offer` (a price-type offer, optionally naming its `offer_id`). An unknown
`product_id` is counted and skipped, not refused.

```json
{"vendor": "safeway", "store_id": "9999",
 "observations": [{"product_id": 12, "observed_at": "2026-12-02T18:10:00Z",
                   "source": "lookup", "regular_price_cents": 899,
                   "sale_price_cents": 599, "promo_text": "Member Price"}]}
```

```json
{"prices_new": 1, "prices_duplicate": 0, "unknown_products": 0}
```

### `POST /api/v1/runs/lease` and `DELETE /api/v1/runs/lease`

One machine runs at a time. A run claims the lease first and releases it when it finishes.

`POST` with `{"vendor": "safeway", "machine": "laptop"}` grants the lease for 30 minutes when
nobody holds it, the last holder's lease has expired, or this machine already holds it (which
extends it):

```json
{"lease": {"machine": "laptop", "acquired_at": "2026-12-02T18:00:00Z",
           "expires_at": "2026-12-02T18:30:00Z"}}
```

While another machine's lease is live, it is 409 and the run is skipped:

```json
{"error": "another machine holds the run lease",
 "lease": {"machine": "desktop", "acquired_at": "2026-12-02T17:50:00Z",
           "expires_at": "2026-12-02T18:20:00Z"}}
```

`DELETE /api/v1/runs/lease?vendor=safeway&machine=laptop` (no body) releases it:
`{"released": true}` when this machine held it, even if expired, and `{"released": false}`
when nobody did or another machine's lease has expired. Releasing another machine's live
lease is 409 with the same body as above, and the lease stays.

### `POST /api/v1/runs`

The run record, sent last. `status` is `ok`, `signed_out`, `clip_errors`, or `failed`. Counts
default to 0. Clip events from this machine timed between `started_at` and `ended_at` are
linked to the run.

```json
{"vendor": "safeway", "machine": "laptop", "extension_version": "0.1.0",
 "started_at": "2026-12-02T18:00:00.000Z", "ended_at": "2026-12-02T18:04:30.000Z",
 "status": "clip_errors", "receipts_new": 1, "offers_seen": 397, "offers_clipped": 12,
 "clip_failures": 5, "prices_observed": 0,
 "errors": [{"step": "clip", "message": "HTTP 429", "http_status": 429,
             "offer_id": "1000002", "at": "2026-12-02T18:03:00Z"}]}
```

Required: `vendor`, `machine`, `started_at`, and `status`. `ended_at` may not be before
`started_at`. Each error has a `step` (`session`, `receipts`, `offers`, `clip`, `prices`, or
`server`) and a `message`, and optionally `http_status`, `offer_id`, and `at`.

A new record is 201 `{"run_id": 7, "duplicate": false}`; the same machine and start time
again is 200 `{"run_id": 7, "duplicate": true}` and changes nothing.
