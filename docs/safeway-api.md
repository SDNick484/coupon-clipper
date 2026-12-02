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
- **Bot protection.** The site loads an Imperva-style challenge script. There's a `reese84` key
  in local storage, and the script lives at an obfuscated path on www.safeway.com. Calls made
  from inside a real page inherit whatever it sets. Calls made from outside the page do not.
- **Access token.** The offer and clip calls send the same access token twice, in the
  `SWY_SSO_TOKEN` and `X-swyConsumerDirectoryPro` headers (about 1,465 characters, a JWT). The
  page's JavaScript reads it from a cookie of the same name, so the extension can read it with
  `chrome.cookies` or from the page.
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
  - Session storage has Adobe data elements for the club card number, household ID, and
    customer ID. Don't read or forward these unless a call needs them.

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
| `startDate`, `endDate`, `offerTs` | Epoch milliseconds, as strings. |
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

`C` clips the offer and `L` adds it to the shopping list. The site sends both.

Response (HTTP 200):

```json
{"items":[
  {"clipType":"C","itemId":"<offerId>","itemType":"PD","status":1,"clipId":"<n>","checked":false},
  {"clipType":"L","itemId":"<offerId>","itemType":"PD","status":1, ...}
]}
```

Success means every item has `status` equal to 1. One real clip was made during capture.

## Receipts

From the earlier history capture:

- `POST /order-account/api/instore`, body
  `{"params":{"clubcard":"<loyalty #>","client-section":"purchase"},"token":"<token>"}`, lists
  receipts.
- The same endpoint with body
  `{"params":{"clubcard":"<loyalty #>","id":"<receipt_id>"},"token":"<token>","banner":"safeway"}`
  returns one receipt.
- About 12 months of history is available. Trying other paging or date parameters was refused.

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
