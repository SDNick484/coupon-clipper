# Target web API notes

Captured 2026-12-02 from a signed-in Target Circle session on target.com (desktop Chrome). These
are Target's private site APIs, so they can change without notice. Every value that identifies the
account, including the guest ID, visitor ID, store ID, ZIP, receipt and order numbers, and offer
IDs, is replaced with a placeholder. Never commit real values.

The offer-list and save endpoints were first learned from
[CouponSweep](https://github.com/MrClumzy88/couponsweep) (MIT), `content/target.js`, and then
checked against a live account. See `NOTICE`.

## Session, keys, and bot protection

- **Calls run from a target.com page** with `credentials: "include"`. The signed-in session is
  cookies; no token is read or stored by the extension.
- **API keys are site keys, read at runtime from the page.** `window.__CONFIG__.services` holds
  them. They are the same for every visitor, but they rotate, so never commit them:
  - `redskyAggregations.apiKey` (or `redsky.apiKey`): the `key` query parameter for redsky calls.
  - `apiPlatform.apiKey`: the `x-api-key` header for order history calls.
  - `apiPlatform.circleOfferLoyaltyKeys.loyaltyApiKey` and `.loyaltyClientKey`: the `x-api-key`
    and `Authorization` headers for saved-offer calls.
  - `apiPlatform.apis.loyaltyGuestOfferLists.endpointPaths`: `postOfferV1`, `deleteOfferV1`, and
    `getSavedOffersV1` (all `loyalty_guest_offerlists/v1/external`) and `putOfferV1`
    (`loyalty_guest_offerlists/v1/guest_offers`). Read the paths from here too.
- **Store and visitor.** The pricing store is `DSI_<n>` inside the `fiatsCookie` cookie. The
  visitor ID is the `visitorId` cookie. Both are needed by the offer list. If either is missing,
  the owner has not picked a store; the run reports that and stops.
- **Bot protection** is PerimeterX. Per CouponSweep, a fast burst is answered with HTTP 435 and a
  page containing `px-captcha`. Treat either as "challenge": stop the run, never retry, never
  try to solve it. None was seen during the capture at 1.2 to 2.2 s between list pages.

## Offers ("Coupons to apply")

Most Target Circle deals apply at checkout on their own. Only the "Coupons to apply" grid needs
saving, and that grid is what this endpoint returns.

```
GET https://redsky.target.com/redsky_aggregations/v1/web/get_circle_noncircle_recommended_promotions_v1
    ?key=<redsky key>&visitor_id=<visitorId>&placement_id=deals_offer_grid_tap
    &pricing_store_id=<store>&purchasable_store_ids=<store>&page=/deals/all&channel=WEB
    [&page_token=<next_token>]
```

- `data.recommended_deals.deals[].circle_offer` is the offer. 20 per page.
- `data.recommended_deals.pagination.next_token` pages on; `estimated_total_rec_count` is the
  total. The capture saw 272 active offers over 14 pages.
- Offer fields seen:

| Field | Example | Notes |
|---|---|---|
| `id` | `"123456789"` | Save and unsave by this. |
| `added` | `false` | Saved to the account. |
| `auto_applied` | `false` | True ones need no save. |
| `offer_status` | `"active"` | |
| `value` | `"$3 off"`, `"30% off"` | Display text. |
| `offer_description` | `"$15 off when you spend $50 on Homecare items"` | Brand coupons read "Save $3.00 ONE <Brand> <product> ...". |
| `title`, `subtitle` | | Short forms. |
| `expiration_date` | `"2026-12-09"` | Plus `expiration_time` (epoch seconds). |
| `redemption_limit` | `1` | Uses per offer: 1 to 99 seen. |
| `eligible_items_url` | `https://www.target.com/pl/<id>` | Product list page for the offer. |
| `in_store`, `online` | `true` | |
| `personalized`, `tactic`, `membership_offer_type` | `false`, `"Segmented"`, `"base"` | |
| `message.short_description` | `"Bonus: $15 off"` | `"Bonus:"` marks category spend offers, `"Coupon:"` brand coupons. |

## Saved offers and the 75-slot cap

```
GET  https://api.target.com/loyalty_guest_offerlists/v1/external
POST https://api.target.com/loyalty_guest_offerlists/v1/external/<offerId>?location_id=<store>
DELETE (same path as POST)                       # from page config deleteOfferV1; not exercised
headers: Authorization: <loyaltyClientKey>, x-api-key: <loyaltyApiKey>
```

- The GET returns an array whose first element has `offers[]` (the saved offers, with `offer_id`,
  `added`, `expiry_date`, `redeemed_count`, `redemption_limit`, `is_storewide`, and more) and
  **`user_meta_data.total_earned_slots`** (75 on the captured account) and
  **`total_filled_slots`**. The cap is read from here; never hard-code 75.
- The POST saved one offer during the capture; the offer list then showed `added: true` and the
  GET showed 1 of 75 slots filled. The site's own Save button made the same change. The request
  itself was not visible in the network log (only the `firefly_events` analytics call was), so
  confirm the exact method and body on first build against a live account.
- DELETE is named in the page config but was not called. Confirm it on first build before the
  swap logic relies on it.

### Saving and unsaving: what the extension assumes

Neither request was seen in the capture. The extension (`extension/vendors/target.js`) sends:

| | Save (`clip`) | Unsave (`unclip`) |
|---|---|---|
| Method | `POST` | `DELETE` |
| Path | `apiPlatform.apis.loyaltyGuestOfferLists.endpointPaths.postOfferV1` + `/<offerId>` | `...endpointPaths.deleteOfferV1` + `/<offerId>` |
| Fallback path | `loyalty_guest_offerlists/v1/external/<offerId>` | the same |
| Query | `location_id=<store>` | `location_id=<store>` |
| Body | none | none |
| Headers | `Authorization: <loyaltyClientKey>`, `x-api-key: <loyaltyApiKey>` | the same |
| Success | any 2xx; the body is not read | any 2xx; the body is not read |

Where each part comes from:

- **Save.** The path names come from the page config (captured). The method, the
  `location_id` query, the empty body, and the two headers follow CouponSweep's
  `content/target.js` (MIT, see `NOTICE`), which saves this way and was confirmed live there.
  The capture confirmed only the effect (an offer showed `added: true` and the slot count went
  up), not the request.
- **Unsave.** Only the path name `deleteOfferV1` is known, from the page config. `DELETE` is
  inferred from that name. The `location_id` query, the empty body, and the headers are
  assumed to match the save. CouponSweep never unsaves, so nothing confirms this shape.
- **Errors.** A 2xx is success. 435 or a `px-captcha` page is a challenge: the run stops at
  once, with no retry. Any other status is a failed save or unsave, recorded as a clip event
  with its HTTP status; 5 failures in a row end saving for that run. Whether an
  already-saved or already-removed offer answers 2xx or an error is not known.

The owner confirms both on the live account before the saving PR merges (v2 design section 8,
step 6).

### How the extension saves (`extension/lib/steps.js`, v2 design 5.3)

1. **List.** The offer grid above, every page (1.2 to 2.2 s apart, at most 40 pages, stopping at
   the last page or a page with nothing new), needs the `visitorId` cookie and the redsky key,
   both added to the URL inside the page. Only `offer_status: "active"` offers are kept. Each
   becomes the `POST /api/v1/offers` shape: `program` is `circle_coupon` ("Coupon:" in
   `message.short_description`, else `title`) or `circle_bonus` ("Bonus:"), and anything else
   is `circle_other`, which is never saved. `value_text` is `value`, `name` is `title`,
   `description` is `offer_description`, `min_purchase_cents` comes from "spend $50" in the
   description (or value, title, or subtitle), `status` is `clipped` when `added`, and
   `is_storewide`, `auto_applied`, and `redemption_limit` are copied when present. `ends_at` is
   the last second of `expiration_date` in the browser's time zone (`expiration_time` only when
   there is no date), since Target shows that date as the last day.
2. **Push** the whole list as one snapshot. An offer that the session check's saved-offers GET
   lists with a `redeemed_count` carries it, so the save plan can tell a used-up offer
   (`redeemed_count` >= `redemption_limit`) from one a person removed. Grid-only offers carry
   none.
3. **Capacity.** A fresh saved-offers GET: `total_earned_slots` is the cap (never a fixed 75),
   `total_filled_slots` the slots in use, and `offers[].offer_id` the IDs saved now, by anyone.
4. **Plan.** `POST /api/v1/save-plan` with `{vendor, slots, reserve, saved}`. The reserve is the
   owner's "Reserve slots" option (default 5) or 10% of the cap, whichever is larger.
5. **Unsave, then save.** Unsave only IDs in the plan's `unsave` that are saved now and that the
   plan does not also name in `save` or `keep`. Save only IDs in `save` that the grid lists as
   unsaved, current, `circle_coupon` or `circle_bonus`, and not `auto_applied`. Saves stop when
   `slots - reserve - filled` plus the slots unsaves freed are used, and never pass the cap.
   0.9 to 1.8 s before each call. Every save and unsave is a clip event (`action` `clip` or
   `unclip`).
6. **No server, no saves.** If the server is unreachable, the snapshot was not taken, or the
   plan is refused or malformed, nothing is saved or unsaved at Target that run.

The run record carries `capacity_slots` and `capacity_filled` (after the run's saves and
unsaves), and the popup's Target row shows them.

## Purchase history

```
GET https://api.target.com/guest_order_aggregations/v1/order_history
    ?page_number=1&page_size=10&order_purchase_type=STORE|ONLINE&pending_order=true&shipt_status=true
headers: x-api-key: <apiPlatform.apiKey>
```

- Returns `total_orders`, `total_pages`, and `orders[]` with `store_receipt_id` (store) or the
  order number (online), `placed_date`, `store_id`, `summary.grand_total`, and `order_lines[]`
  (`item.tcin`, `item.description`, `original_quantity`). No per-line prices here.
- The captured account had 112 store orders (12 pages) and 52 online orders (6 pages).

```
GET https://api.target.com/post_orders/v1/orders/<store_receipt_id>/store
headers: x-api-key: <apiPlatform.apiKey>
```

- `packages[].order_lines[]`: `quantity`, `line_type` (`REGULARITEM`), and `item` with `tcin`,
  `dpci` (`"086-03-9018"` form), `description`, `unit_price` and `list_price` (decimal strings),
  and `product_classification` (`product_type_name` such as `TOYS`, `product_subtype_name`,
  `merchandise_type_name`).
- `summary`: `total_product_price`, `total_adjustments`, `total_taxes`, `grand_total`,
  `saved_cartwheel_discount` (Circle savings), `saved_redcard_discount`, and `adjustments[]`
  (`promo_description`, `promo_group`, `promo_id`, `promo_value`).
- `addresses` and `payments` are present in the response. Drop them in the adapter; they never
  leave the page.
- Online order detail was not captured. The extension does not call for it: an online order is
  built from its order list entry (`order_lines`: `item.tcin`, `item.description`,
  `original_quantity`), so its lines have a TCIN, a name, and a quantity but no prices, no
  DPCI, no department, and no store. Orders with every line at quantity 0 are skipped. Its
  receipt ID is `online-<order number>`, which keeps it clear of store receipt IDs. The online
  list is requested with `pending_order=false`, so an order still being placed is not stored
  half-formed (a receipt already stored is skipped whole). If the online list fails, the store
  receipts still import and the run records the failure.

### How the extension reads it (`extension/vendors/target.js`, `target-normalize.js`)

- **Keys never leave the page.** The in-page function reads `window.__CONFIG__.services` and sets
  `x-api-key` (and `Authorization` for the saved-offers call) there. They are not returned,
  passed as arguments, logged, or stored. A failed call returns a status, never a body.
- **Session.** Signed in when the saved-offers GET answers 200; 401 or 403 is signed out. The
  store is `DSI_<n>` in `fiatsCookie`, and nothing else is read from that cookie.
- **Account ID.** `guest_id`, found anywhere in the first order history page (page size 1). The
  core hashes it for the account fingerprint and drops it.
- **Challenge.** HTTP 435, a body containing `px-captcha`, or an HTML page where JSON was
  expected. The adapter throws, then refuses every further call that run, so there is no retry
  and no second request. The core stops the store and shows "needs you".
- **Backfill.** The list is paged (10 per page, 1.2 to 2.2 s between calls) and stops once 40
  new orders are found; at most 40 receipt details are fetched per run, newest first, with 0.9
  to 1.8 s between them. Store and online orders are merged by date. Once caught up, each run
  pages the whole history (about 18 list calls on the captured account) and fetches only new
  receipts.
- **Mapping.** `list_price` is the regular price and `unit_price` the reduced price; a
  discount is recorded when they differ. `summary.total_product_price`, `total_taxes`, and
  `grand_total` are the receipt's regular total, tax, and final total. `total_adjustments` is
  kept as the discount total by magnitude, since its sign was not captured. Lines whose
  `line_type` is not `REGULARITEM` (fees, for example) are left out. Descriptions are
  HTML-decoded.
- **Dates.** `placed_date` is read as written when it has no zone or an offset, and converted to
  the owner's machine time zone when it ends in `Z`, since the server wants store-local dates.

Not yet confirmed on a live account (the first backfill checks these): where `guest_id` sits in
the order history response, the online order number's field name (`order_number` is assumed),
the zone of `placed_date`, the sign of `total_adjustments`, and whether `pending_order=false` is
accepted for online orders.
