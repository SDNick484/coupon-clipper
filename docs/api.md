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

**Price-type offers become price observations.** A current offer that states a sale price (a
`value_text` such as `$7.89 Each`, `2 for $5.00`, or `$2.99/lb`) and is either `program` `PD`
or `promo_type` `BASE` is tied to a product and recorded as a `prices` row with `source`
`offer`, the offer as its `offer_id`, the value text as `promo_text`, and `regular_price_cents`
from the offer when it has one. The extension sends no product for them, because an offer
names no UPC, so the server ties them in the same transaction (rules in
`server/coupon_clipper/offer_prices.py`):

- The offer is for a product when the deal matcher gives it the `product` tier (see Deals
  below), or when the offer's `name` and the product's name use exactly the same significant
  words (at least two; sizes and filler such as `12 oz` and `pack` are ignored). Anything looser
  is left to the brand and department tiers. When several products match, the most often bought
  wins.
- At most one row per product per UTC day for an offer, unless its price changed since the last
  row. The first snapshot of the day writes it, so a run every 6 hours writes one a day.
- When several price offers name one product, the lowest price is recorded.
- The rows carry no store (the snapshot has none). The deal scorer counts a row as a current
  sale price while its offer is current and the row is under 7 days old.

```json
{"offers_seen": 1, "offers_new": 1, "offers_changed": 0, "offers_unchanged": 0,
 "offers_expired": 0, "prices_observed": 0}
```

`prices_observed` is the number of price rows written by this snapshot.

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
lookup) or `offer` (a price-type offer, optionally naming its `offer_id`). The extension does not
post `offer` observations itself: `POST /api/v1/offers` records them from the snapshot (above). An unknown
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

## Read

Used by the MCP sidecar and the status page (design sections 6.5 and 7). All are `GET`, never
write, and follow the auth rule above. Every one takes `vendor` (default `safeway`); an
unknown vendor is refused with 400 `{"error": "unknown vendor"}`. Any other bad argument is a
400 with an `error` message.

Prices are integer cents per unit: per item, or per pound when `unit` is `lb`. Server
timestamps are UTC ISO 8601 ending in `Z`; `last_bought` is a store-local date.

### Freshness

`summary` and `deals` carry a `freshness` object. A good run is one with status `ok` or
`clip_errors`. Data is **stale** when there has been no good run, or the last one ended more
than 7 days ago. `warnings` lists the problems, most important first (stale, then signed out,
then 5 or more clip failures in a row), so a caller can lead with them. `ok` is true when there
are none.

```json
{
  "ok": false,
  "stale": true,
  "stale_after_days": 7,
  "last_good_run": {"machine": "laptop", "started_at": "2026-11-20T18:00:00Z",
                    "ended_at": "2026-11-20T18:04:00Z", "status": "ok"},
  "last_good_run_age_days": 9.1,
  "last_run": {"machine": "desktop", "started_at": "2026-11-29T08:00:00Z",
               "ended_at": "2026-11-29T08:00:05Z", "status": "signed_out"},
  "signed_out": true,
  "clip_failure_streak": 0,
  "last_clip_error": null,
  "warnings": [
    "Data is stale: the last good run was 9.1 days ago (2026-11-20, on laptop). Deals may have changed since.",
    "Safeway signed the account out (run at 2026-11-29T08:00:00Z on desktop). Sign in to safeway.com in Chrome so runs can resume."
  ]
}
```

### Deals

A deal is a current offer or sale price matched to the household's purchase history, in tiers:
`product` (the offer names the product's brand and its words, the vendor lists it as
qualifying, or a price observation from the last 7 days exists), `brand` (the offer's brand or
name is a brand the household buys), and `department` (the offer's category is a department on
at least 20% of the household's trips in the last year). A coupon on a sale price for the same
product is one deal with the combined savings. Whole-order and spend-over-time offers are
**basket offers**, not deals.

```json
{
  "id": "product:bpn:100000001",
  "tier": "product",
  "product": {"id": 12, "name": "Example Diet Cola 12 Pack", "unit": "each"},
  "brand": "Example",
  "department": "Beverages",
  "deal_text": "sale $6.99 + $1.00 OFF",
  "sale_price_cents": 699,
  "current_price_cents": 599,
  "usual_price_cents": 899,
  "unit": "each",
  "savings_cents": 300,
  "savings_pct": 0.334,
  "times_bought": 3,
  "times_bought_all": 3,
  "last_bought": "2026-11-21",
  "expires": "2026-12-08T06:59:59Z",
  "clipped": false,
  "offers": [
    {"vendor_offer_id": "1000001", "program": "PD", "name": "Example Diet Cola 12 Pack",
     "value_text": "$6.99 Each", "status": "unclipped", "ends_at": "2026-12-08T06:59:59Z"},
    {"vendor_offer_id": "1000002", "program": "MF", "name": "Example Diet Cola",
     "value_text": "$1.00 OFF", "status": "clipped", "ends_at": null}
  ],
  "score": 93.5,
  "why": "On sale for $6.99, plus $1.00 off with the coupon: $5.99, against the $8.99 you usually pay (33% less). Bought 3 times in the last year, last on 2026-11-21."
}
```

- `times_bought` counts receipts in the last 365 days; `times_bought_all` counts every receipt.
- `savings_cents` is per typical purchase: one item, or the typical weight for items sold by
  the pound. `savings_cents`, `savings_pct`, and `current_price_cents` are null when the offer
  has no dollar value (for example "Earn 10X Points").
- `product` is null for `brand` and `department` deals, which are about one offer each, except
  that offers with identical terms under different ids are merged into one deal listing both in
  `offers` (only one is counted). Distinct offers that read the same carry a line in `why` that
  tells them apart.
- `savings_pct` is never above 1. A brand or department dollar coupon is measured against the
  larger of the brand's typical item price and the coupon's minimum purchase; when the coupon is
  worth at least that much, `savings_pct` and `usual_price_cents` are null and the deal is scored
  on its dollars alone.
- `clipped` is true when every offer in the deal is clipped.
- `score` is `100 * value * frequency * tier`: value is the larger of `savings_pct / 0.25` and
  `savings_cents / 300` (capped at 3), frequency is `0.4 + 0.6 * min(1, times_bought / 6)`, and
  tier is 1.0, 0.6, or 0.3. See `server/coupon_clipper/scoring.py`.

### Basket offers

```json
{
  "vendor_offer_id": "1000003",
  "kind": "whole_order",
  "name": "$10 Off Your Purchase of $75 or More",
  "value_text": "$10.00 OFF",
  "value_cents": 1000,
  "threshold_cents": 7500,
  "typical_trip_cents": 8000,
  "within_reach": true,
  "progress": null,
  "expires": "2026-12-08T06:59:59Z",
  "clipped": true,
  "score": 10.0,
  "why": "$10.00 off when you spend $75.00. Your typical trip is $80.00, so this is within reach."
}
```

`kind` is `whole_order` (Safeway `WOD_OR_POD` with subtype `WOD`) or `continuity` (spend over
several trips, with `progress` `{value, target, units}`). Online-only offers are left out. The
typical trip is the median receipt total over the last year. Basket offers rank by
`value * min(1, typical_trip / threshold)^2`; `within_reach` is null for continuity offers or
when either amount is unknown.

### `GET /api/v1/summary`

What `get_trip_summary` returns.

```json
{
  "vendor": "safeway",
  "generated_at": "2026-12-02T16:00:00Z",
  "as_of": "2026-12-02T14:04:00Z",
  "freshness": {"ok": true, "stale": false, "...": "..."},
  "top_deals": [{"...": "a deal"}],
  "basket_offers": [{"...": "a basket offer"}],
  "counts": {"clipped_this_week": 41, "clipped_total": 388, "offers_available": 397}
}
```

- `as_of` is when the last good run ended, or null if there has been none.
- `top_deals` holds 2 to 5 deals: every deal scoring 30 or more, up to 5, topped up to 2 with
  the next best if fewer qualify. It is empty only when there are no deals at all.
- `counts`: `clipped_this_week` is distinct offers clipped successfully in the last 7 days,
  `clipped_total` is current offers that are clipped, and `offers_available` is current offers
  (not expired, started, and not past their end).

### `GET /api/v1/deals`

Ranked deals, best first.

| Argument | Default | Meaning |
|---|---|---|
| `q` | none | Every word must appear in the product name, brand, department, or an offer's name or value (plurals match singulars). At most 100 characters. |
| `department` | none | Exact department name, any case. |
| `tier` | none | `product`, `brand`, or `department`. |
| `limit` | 20 | 1 to 100. |

```json
{"vendor": "safeway", "generated_at": "2026-12-02T16:00:00Z", "freshness": {"...": "..."},
 "total": 14, "deals": [{"...": "a deal"}]}
```

`total` counts the deals that matched before `limit`.

### `GET /api/v1/clips`

Clip activity in the last `days` days (1 to 90, default 7).

```json
{
  "vendor": "safeway",
  "days": 7,
  "since": "2026-11-25T16:00:00Z",
  "counts": {"clipped": 41, "failed": 1, "runs": 6},
  "failure_streak": 0,
  "clipped": [{"vendor_offer_id": "1000002", "name": "Example Diet Cola", "value_text": "$1.00 OFF",
               "clipped_at": "2026-12-02T14:02:11Z", "machine": "laptop"}],
  "failures": [{"vendor_offer_id": "1000009", "name": null, "value_text": null,
                "clipped_at": "2026-12-01T14:03:00Z", "machine": "laptop",
                "http_status": 429, "error": "too many requests"}],
  "runs": [{"machine": "laptop", "started_at": "2026-12-02T14:00:00Z", "ended_at": "2026-12-02T14:04:00Z",
            "status": "ok", "extension_version": "0.1.0", "receipts_new": 1, "offers_seen": 397,
            "offers_clipped": 12, "clip_failures": 0, "prices_observed": 0}],
  "truncated": false
}
```

Lists are newest first and hold at most 500 entries each; `truncated` is true when any was cut.
`name` and `value_text` are null when the event's offer is not stored. `failure_streak` is the
number of most recent clip events, at any time, that failed in a row.

### `GET /api/v1/products?q=`

"How often do I buy X". `q` is required (at most 100 characters, with at least one letter or
digit); every word must appear in the product's name, brand, or department. `limit` is 1 to
100, default 20. Fees, deposits, and donations are not products. Most often bought first.

```json
{
  "vendor": "safeway",
  "query": "cola",
  "total": 1,
  "products": [{"id": 12, "name": "Example Diet Cola 12 Pack", "brand": "Example",
                "department": "Beverages", "times_bought": 3, "times_bought_all": 5,
                "last_bought": "2026-11-21", "usual_price_cents": 749,
                "regular_price_cents": 899, "unit": "each", "units_bought": 6}]
}
```

`usual_price_cents` is the median price paid per unit after discounts (per pound for weight
items), and `regular_price_cents` the median before them. `units_bought` is a count, or pounds
for weight items.

### `GET /`

The read-only status page, as HTML: any freshness warnings, counts, the top 10 deals with their
reasons, basket offers, and the last 10 runs. It is the server's only page.
