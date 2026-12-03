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
