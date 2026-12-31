# Safeway web API notes

Captured 2026-12-02 from a signed-in session on safeway.com (desktop Chrome). These are Safeway's
private site APIs, so they can change without notice. Every value that identifies the account,
including the customer UUID, loyalty number, tokens, store ID, ZIP, and offer and clip IDs, is
replaced with a placeholder. Never commit real values.

## Session and auth

- **Session refresh.** Each page load on safeway.com calls
  `POST https://ciam.albertsons.com/api/v1/sessions/me/lifecycle/refresh`, which refreshes the
  sign-in session from the browser's cookies. This is why a freshly opened safeway.com tab can
  run calls even when the last visit was hours ago, as long as the long-lived session hasn't
  expired.
- **The page reloads itself after a refresh** (seen 2026-12-03). The access token lasts about
  45 minutes. When the coupons page (`/loyalty/coupons-deals`) loads with a stale one, it
  refreshes the session, moves to `/loyalty/coupons-deals.html`, and reloads, so the tab reports
  "complete" once before the token is there. Loaded again with a fresh token, it does neither.
  The extension's session check therefore reads the page for up to 20 seconds before it says
  "signed out" (`SESSION_WAIT_MS` in `extension/vendors/safeway.js`).
- **Bot protection.** The site loads an Imperva-style challenge script. There's a `reese84` key
  in local storage, and the script lives at an obfuscated path on www.safeway.com. Calls made
  from inside a real page inherit whatever it sets. Calls made from outside the page do not.
- **Access token.** The offer and clip calls send the same access token twice, in the
  `SWY_SSO_TOKEN` and `X-swyConsumerDirectoryPro` headers (about 1,465 characters, a JWT with a
  numeric `exp` claim). The receipt calls send it in the body as `token`.
- **Where the page keeps the token** (second capture, 2026-12-02, on both the purchases page
  and the coupons page). It is **not** in `document.cookie`: no `SWY_SSO_TOKEN` cookie is
  readable there (it is HttpOnly or absent). The readable `SWY_` cookies
  (`SWY_SYND_USER_INFO`, `SWY_SHARED_PII_SESSION_INFO`, `SWY_SHARED_SESSION_INFO`) hold no JWT.
  The token is a JavaScript global, reachable only from the page's main world:
  - `window.AB.userInfo.SWY_SHOP_TOKEN`
  - the same value at `window.userInfoServiceRefAL.service._userSession.SWY_SHOP_TOKEN`

  The extension reads it there, in that order, and falls back to a `SWY_SSO_TOKEN` cookie in
  case one is ever readable. It reads `exp` from the JWT to tell an expired token. The token is
  used inside the page and never returned to the extension.
- **Fixed per-site headers on offer and clip calls:**
  - `X-SWY_VERSION: 1.0`
  - `X-SWY_BANNER: safeway`
  - `X-SWY_API_KEY: <5 chars>`
  - `X-IBM-Client-Id: <uuid>`
  - `X-IBM-Client-Secret: <50 chars>`
  - `x-swy-correlation-id: <random uuid per request>`

  The client ID, secret, and API key are the same for every visitor: they're shipped in the
  site's JavaScript. Read them at runtime from the page (or have the page make the call) rather
  than hard-coding them in this repo.
- **Store ID.** The preferred store appears in the query string of most calls (`storeId=<store>`).
  The page also calls `GET /abs/pub/xapi/preload/webpreload/storeflags/<store>?zipcode=<zip>`
  and `GET /abs/pub/cnc/ucaservice/api/uca/customers/<customer-uuid>/stores`.
- **Local storage holds useful copies:**
  - `abJ4uCoupons`: the page's cached offer gallery, with `storeId`, `updatedTime`, `objCoupons`
    (offers keyed by offer ID), and `arrClippedCoupons`.
    It was present on the coupons page and **absent** on the purchases page
    (`/order-account/orders`), so the store comes from the coupons page.
  - Session storage has Adobe data elements for the club card number, household ID, and
    customer ID. Don't read or forward these unless a call needs them. The club card number is
    under the key `com.adobe.reactor.dataElements.user: clubCardNumber`. The receipt calls need it.
- **The page writes that storage late.** Seen in live runs through 2026-12-30: a tab the extension
  had just loaded showed a live token while `abJ4uCoupons` and the Adobe data
  elements were still missing, so most scheduled runs failed with "could not find the store in
  the page" and "could not find the loyalty number in the page". The object that holds the
  token, `window.AB.userInfo`, also has the store as `branchId` and the club card number as
  `clubCard`, and on a settled page both equal the storage values. The extension reads storage
  first and falls back to these. `userInfo` also holds the name, email, and phone number: never
  read or forward those.
- **Coupons page path.** `/foru/coupons-deals.html` now redirects to `/loyalty/coupons-deals`.
  The extension opens the new path.

## Offer list

`GET /abs/pub/xapi/offers/companiongalleryoffer?storeId=<store>&rand=<n>&includeRedmBonusPathFPOffers=true`

The response key is `companionGalleryOffer`, an object keyed by offer ID. The page caches the
same objects in `abJ4uCoupons.objCoupons`. Fields seen:

| Field | Notes |
|---|---|
| `offerId`, `extlOfferId` | IDs. `offerId` is what clip uses as `itemId`. |
| `offerPgm` | `SC` store coupon, `MF` manufacturer, `PD` personalized deal. Only these three were seen. |
| `offerProgramType` / `offerProtoType` | `ITEM_DISCOUNT`, `CUSTOM`, `REWARDS_ACCUMULATION`, `CONTINUITY`, `MEAL_DEAL`, `BUYX_GETY`, `BUYX_GETX`, `DEPARTMENT`, `MUST_BUY`, `WOD_OR_POD`. |
| `programType`, `programSubType` | Present on some `PD` offers: `BASE`, `BU`, `CONTINUITY`, `STRETCH`, `PERSONALIZATION EXPERIMENT`. Subtypes include `WOD`, `PRODUCE`, `DELI CHICKEN`. |
| `offerSubPgm` | `02`, `08`, `09`, or absent. |
| `offerType` | `CC` or `PD`. |
| `status` | `U` unclipped, `C` clipped. |
| `name`, `brand`, `description`, `ecomDescription`, `disclaimer` | Free text. `brand` is often a phrase ("When You Spend $20 on Produce"), not a brand. |
| `offerPrice` | Free text: `$1.00 OFF`, `50% off`, `$7.89  Each`, `Buy 1, get 1 FREE`, `Earn 10X Points*`, `$6.00 REBATE via Venmo or PayPal`. |
| `regularPrice` | Present on some price-type offers, for example `9.99`. |
| `category`, `hierarchies.categories` | For example `Beverages`, `Deli`, `Special Offers`. |
| `startDate`, `endDate`, `offerTs` | Epoch milliseconds, as strings. `endDate` is a date, not a cutoff instant: it is carried as 19:00 UTC (11:00 AM Pacific) on the date the site shows as "Expires", for example `2026-12-02T19:00:00Z` for "Expires 12/2/2026" (captured 2026-12-02). The offer can still be clipped until the end of that day, so the extension turns it into 23:59:59.999 of that date in the browser's local time zone (see `endOfLocalDayIso`). |
| `limits`, `usageType` | `O` one-time or `U` unlimited use. |
| `purchaseInd` | `L` or `B`. Meaning not confirmed. |
| `continuity` | `{progressValue, targetValue, units}` on spend-over-time offers. |
| `image`, `imageId`, ranks, `etag`, `events`, `companionOfferIds`, `allocationId` | Display and bookkeeping. |

No qualifying-product list (UPCs) comes with an offer. Matching to purchase history has to go
by brand, name, description, and category. The offer details page may load a product list
through another call, but that wasn't captured.

Snapshot on capture day: 397 offers, all `U`, with 216 `MF`, 151 `SC`, and 30 `PD`.

### What the offer types mean for clipping

- **Spending points.** No offer in the gallery spends rewards points. `REWARDS_ACCUMULATION`
  offers ("Earn 10X Points") *earn* points, so clipping them is fine. Points redemption lives on
  the separate Rewards pages (`POST /abs/pub/xapi/ocrp/rewards/scorecard` loads the balance) and
  is never called.
- **Basket offers** (spend $X, get $Y):
  - `offerProgramType` `WOD_OR_POD` with `programSubType` `WOD` is an in-store whole-order
    discount, for example "$5 Off Your Purchase of $60 or More".
  - `CONTINUITY` is a spend-over-several-trips offer with progress, for example "$2 off when you
    spend $20 on produce".
  - Online-only `WOD_OR_POD` offers say so in the name ("next Online Order"). They're harmless
    to clip, but leave them out of the summary.
- **Price deals.** `PD` offers with `programType` `BASE` carry an `offerPrice` like
  `$7.89 Each` and a `regularPrice`. That's a sale price available without a product search.

## Clip

`POST /abs/pub/web/j4u/api/offers/clip?storeId=<store>`, with the headers above.

Request:

```json
{"items":[
  {"clipType":"C","itemId":"<offerId>","itemType":"<offerPgm>"},
  {"clipType":"L","itemId":"<offerId>","itemType":"<offerPgm>"}
]}
```

`C` clips the offer and `L` adds it to the shopping list. The site sends both, and so does the
extension: Safeway requires the pair. A request with the `C` item alone was tried in a live run
on 2026-12-02 and refused for every offer, with HTTP 200, `status` 0 on the `C` item, and the
message "Invalid clipType=C clip detected, missing clipType=L pair". So every clipped offer also
lands on the shopping list, as it does when clipping on the site.

Response (HTTP 200):

```json
{"items":[
  {"clipType":"C","itemId":"<offerId>","itemType":"PD","status":1,"clipId":"<n>","checked":false},
  {"clipType":"L","itemId":"<offerId>","itemType":"PD","status":1, ...}
]}
```

Success is the `C` item for the offer with `status` equal to 1. The `L` item's status does not
decide the result: the offer is clipped either way. One real clip was made during capture.

**Already clipped** (captured 2026-12-02 by resending the clip request for an offer that had just
been clipped). Still HTTP 200, but each item has `status` 0 and carries an error code and
message:

```json
{"items":[
  {"clipType":"C","itemId":"<offerId>","itemType":"PD","status":0,"clipId":"<n>",
   "faultCode":{"code":"EMJOC4007E","description":"Duplicate, item already clipped"},
   "checked":false,"errorMsg":"Duplicate, item already clipped","errorCd":"EMJOC4007E"},
  {"clipType":"L", ... the same ...}
]}
```

The extension counts an offer as already clipped (a success) when the `C` item's `errorCd` or
`faultCode.code` is `EMJOC4007E`. As a fallback, in case the code changes, it also accepts a
message saying "already clipped", "already been clipped", "already added", or "already loaded"
(any case). Any other `status` 0 is a clip failure.

## Receipts

Captured 2026-12-02 from the purchases page (`/order-account/orders`), read only. Every example
value below is made up; the capture kept masked formats only (`9` a digit, `a` a letter).

Both calls are `POST /order-account/api/instore` with no special headers (the page's own `fetch`
sends none), the page's cookies, and a JSON body:

- **List:** `{"params":{"clubcard":"<loyalty #>","client-section":"purchase"},"token":"<token>","banner":"safeway"}`.
  The page sends `banner` on the list call too.
- **Detail:** `{"params":{"clubcard":"<loyalty #>","id":"<_id>"},"token":"<token>","banner":"safeway"}`.
- `token` is the `SWY_SHOP_TOKEN` (see "Session and auth"). An **empty** `token` is refused with
  HTTP 422 `INVALID_REQUEST` ("Request is not well formed ... violates schema"). With the token
  it is 200.
- About 12 months of history is available. Trying other paging or
  date parameters was refused.

### List response

`{"receipts": [ ... ]}`. Every entry had every one of these fields.

| Field | Type | Example (made up) | Notes |
|---|---|---|---|
| `_id` | string, 24 hex | `aaaa00000000000000000101` | **The receipt ID.** The purchases page links to `/order-account/orders/instore/<_id>`, the detail call takes it as `params.id`, and the CSV export's `receipt_id` has the same 24-hex form. |
| `barCode` | string, 23 digits | `00000000000000000000101` | Not used. |
| `posDateTime` | string | `2026-11-20T18:57:00.000Z` | ISO with milliseconds and `Z` in the list. Whether the `Z` is true UTC is not confirmed. |
| `dateString` | string | `Nov 20, 2026` | Display date. |
| `timeString` | string | `06:57 PM` | Display time. |
| `banner` | string | `safeway` | |
| `firstThreeBpn` | array of strings | `["100000001"]` | Not used. |
| `itemCount` | integer | `3` | |
| `finalTotal` | string, dollars | `11.48` | |
| `source`, `storeName` | string | `Example Store 9999` | Not used. No `storeId` in the list. |
| `includesFuel`, `includesReturn` | boolean | `false` | Not used. |
| `paymentType` | string | `aaaaaa/aaaaa` | Not used. |

### Detail response

`{"receipts": [ one receipt ]}`. The capture did not list `_id` among the detail's fields, so
the receipt ID comes from the list (the extension still checks it when present).

| Field | Type | Example (made up) | Notes |
|---|---|---|---|
| `posDateTime` | string | `2026-11-20T18:57:00` | **No** milliseconds and **no** `Z` here, unlike the list. |
| `dateString`, `timeString` | string | `Nov 20, 2026`, `06:57 PM` | As in the list. |
| `storeId` | string | `9999` | |
| `storeName`, `banner` | string | | Not used. |
| `address` | object | `{line1, line2, city, state, zipcode, country}` | The store's address. Never forwarded. |
| `phone` | string | | The store's phone. Never forwarded. |
| `workStationId`, `operatorId` | string | | Not used. |
| `transactionCount` | integer | | Not used. |
| `transactionId` | string, 27 digits | | **Not** the receipt ID. Not used. |
| `regularPriceTotal`, `discountTotal`, `reducedPriceTotal`, `returnsTotal`, `finalTotal` | string, dollars | `13.48` | `returnsTotal` and `reducedPriceTotal` are not used. |
| `tax` | object | `{"taxableAmount":"4.50","amount":"0.42","percent":"9.25"}` | `tax.amount` is the tax. |
| `taxAmount` | integer | | Not used: the masked capture cannot tell cents from whole dollars. |
| `loyalty` | object | `{id, discountTotal, pointsAwarded, programId, accountId}` | Account data. Never forwarded. |
| `clubcard`, `hhid` | string | | Club Card number and household ID. Never forwarded. |
| `tenders`, `paymentType`, `last4CardNumber` | array, string, string | | Payment data. Never forwarded. |
| `basketDiscounts` | array | `[{"name":"Example Basket Offer","amount":"0.50","typeCode":"99","category":"Calculated"}]` | Often empty. Summed into `basket_discount_cents`. |
| `discountTotals` | array | `[{"category":"Savings","amount":"0.75"}]` | Not used. |
| `itemCount` | integer | `3` | |
| `barCode`, `firstThreeBpn`, `includesFuel`, `includesReturn`, `emailingEnabled`, `savedAt`, and support text fields | | | Not used. |
| `items` | array | | The line items, below. |

Each entry of `items` (a 19-line receipt was checked):

| Field | Type | Example (made up) | Notes |
|---|---|---|---|
| `lineItemType` | string | `Sale` | Not used. |
| `id` | string | `00000001001`, `4999` | **The UPC or PLU.** Lengths 4, 5, 10, and 11 were seen. There is no `upc` key. |
| `bpn` | string | `100000001` | **Optional**: on 13 of 19 lines. |
| `name` | string | `Example Diet Cola 12 Pack` | The site sends the literal `Item name not found` for some lines. |
| `department` | string | `Beverages` | |
| `quantity` | number | `1`, `1.45` | An integer, or a decimal weight for a weight item. |
| `weightItem` | boolean | `true` | |
| `isFuel` | boolean | `false` | Not used. |
| `regularPrice`, `discount`, `reducedPrice` | string, dollars | `8.99`, `2.00`, `6.99` | Per unit. |
| `regularPriceTotal`, `discountTotal`, `reducedPriceTotal` | string, dollars | `8.99`, `2.00`, `6.99` | For the line. |
| `discounts` | array, 0 to 2 entries | `[{"code":"9001","amount":"0.75","category":"Savings"}]` | `code` a numeric string, `amount` dollars, `category` `Savings` or `Sale Savings` (the same names as the CSV export's `discount_types`). |
| `discountTotals` | array | `[{"category":"Savings","amount":"0.75"}]` | Not used. |

### How the extension maps it

`extension/vendors/safeway-normalize.js` builds the `POST /api/v1/receipts` payload
([`api.md`](api.md) "Ingest") from named fields only, so nothing else in the response reaches the
server:

| Server field | From |
|---|---|
| `receipt_id` | `_id` |
| `purchase_date`, `purchase_time` | `dateString` and `timeString` when both parse (the store-local display values), else the digits of `posDateTime` as written |
| `store_id` | `storeId` (detail only) |
| `item_count` | `itemCount` |
| `regular_total_cents`, `discount_total_cents`, `final_total_cents` | `regularPriceTotal`, `discountTotal`, `finalTotal` |
| `tax_cents` | `tax.amount` |
| `basket_discount_cents` | the sum of `basketDiscounts[].amount`; left out when the list is empty |
| line `upc`, `bpn`, `name`, `department`, `quantity`, `weight_item` | `id`, `bpn`, `name`, `department`, `quantity`, `weightItem` |
| line prices | `regularPrice`, `discount`, `reducedPrice`, `regularPriceTotal`, `discountTotal`, `reducedPriceTotal` |
| line `discounts[]` | `{type: category, amount_cents: amount}` per `discounts[]` entry |

## Product search and prices: not working yet

The site's search calls:

`GET /abs/pub/xapi/pgmsearch/v1/search/products?request-id=<n>&rows=30&start=0&search-type=keyword&storeid=<store>&q=<text>&channel=pickup&includeOffer=true&banner=safeway&uuid=<customer-uuid>&...`

During capture, this call never completed. That was true for the site's own search page as well
as a direct call, and the page sat on a spinner. The cause wasn't established. It may be stricter
bot protection on search, or a reaction to the direct call made just before. Don't hammer it.

Status for v1: no confirmed store price lookup. Per the design, v1 ships coupons first. Sale
prices come from `PD`/`BASE` price offers and from receipts in the meantime. A later issue
investigates search, ideally from a normal browsing session, at a gentle pace.

## Other calls seen (not needed)

`/abs/pub/dce/mycard/J4UProgram1/services/mycard/savings` (lifetime savings),
`/abs/int/xapi/osdy-xapi-web-inapp-msg/inappmsg/getMessages`, `/abs/int/ocat/serversidetag/event/`
(analytics), and `/bin/safeway/unified/userinfo?banner=safeway`.
