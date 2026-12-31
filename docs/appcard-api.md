# AppCard (Lunardi's) web API notes

Captured 2026-12-02 from a signed-in Lunardi's Rewards session. Lunardi's loyalty program runs on
AppCard, a third-party platform, so these are AppCard's private web APIs and can change without
notice. Every value that identifies the account, including the session token, customer ID, phone
number, branch ID, and receipt IDs, is replaced with a placeholder. Never commit real values.

## Where the app lives

- lunardis.com/appcard embeds `https://appcard.com/offers/?merchantId=<merchant>&isFrame=...` in
  an iframe. Lunardi's merchant ID is in that iframe URL; read it from there at setup rather
  than hard-coding it.
- **The iframe's sign-in is partitioned to lunardis.com.** Chrome keeps third-party storage per
  top-level site, so a sign-in inside the lunardis.com embed does not carry over to a top-level
  appcard.com tab, and the reverse.
- Signing in on top-level `https://appcard.com/app/` (phone number plus a texted or called code)
  gives a session the extension can use from an appcard.com tab. That is what the capture used.
  That session lasts about two weeks (see "Measured since the capture").
- The extension never enters the phone number or the code. A signed-out run reports
  `signed_out` and stops, as with Safeway.

## Session and keys

- Calls go to `https://appcard.com/baseapi/1.0/...` from an appcard.com page with
  `credentials: "include"`.
- Coupon calls carry a session token **in the path**: `/baseapi/1.0/token/<session token>/...`.
  Treat it as a credential: read it in the page, use it there, and never log, store, or send it to
  the server.
- Some merchant calls carry an `api_key` or `api-key` query parameter, the same for every
  visitor. Read it at runtime; never commit it.
- `branch_id` is the shopper's home store. Read it from the session; never commit it.

Where an appcard.com page (main world) keeps each value, from the live capture:

| Value | Where |
|---|---|
| Merchant ID | The page's own request URLs, `/baseapi/1.0/merchant/<merchantId>/...`. |
| Path token | `localStorage.getItem(String(merchantId))`: the key is the merchant ID in decimal. Not `localStorage.at`. |
| API key | The `api_key` or `api-key` query value in the page's own requests. The receipt-list calls send it as an `api-key` header. |
| `authenticationToken` | A different 36-character token. It lives in IndexedDB, database `ac-cache`, object store `ac-kv`, key `ac:cache:appcard.com:<merchantId>:base`. The value is an object whose `.value` is a JSON string; its `.authenticationToken` is the token. It is sent as the header `x-authentication-token` on the list calls and as the query parameter `authenticationToken` on the detail call. |
| `branch_id` | The page's own request URLs. |
| Customer ID | The page's own request URLs, `/baseapi/1.0/customers/<customerId>/loyalty?branch_id=<b>`. Used only for the account fingerprint. |

## Offers

```
GET /baseapi/1.0/token/<t>/offers/unclipped_recommendation_flag
    ?include_upc=true&page_size=1000&page_number=0&branch_id=<b>&unclipped_only=False&source=web_desktop
GET /baseapi/1.0/token/<t>/offers/clipped?page_size=1000&page_number=0&branch_id=<b>&include_upc=true&source=web_desktop
```

- Response `{ offers: [...], categories: [...] }`. The capture saw 204 offers in one page.
- Offer fields seen:

| Field | Example | Notes |
|---|---|---|
| `offerId` | `"234611"` | Clip by this. |
| `activated` | `false` | Clipped. |
| `title` | `"SAVE $1.00"` | |
| `saveValue` | `"100"` | Cents, as a string. |
| `brand` | `"<Brand> Products"` | |
| `category`, `categories` | `"Deli"` | |
| `upcList` | `["0001234567890", ...]` | Qualifying UPCs. Use for matching. |
| `details` | free text | Lists qualifying items and sizes. |
| `offerType` | `"buy_x_get_y_at_z_dollars_off_trig_list"` | |
| `effectiveDate`, `clipStartDate`, `expireDate` | ISO local times | |
| `clipLimitPerScope`, `redemptionLimitPerTransaction` | `1`, `5` | Per offer. |
| `ageRestricted` | `false` | Alcohol offers exist (for example a liqueur). |
| `budgetBased` | `true` | "Limited coupons available." |

- No account-wide clip cap was seen.

## Clip

```
PUT /baseapi/1.0/token/<t>/offers/<offerId>/activate?source=web_desktop&referrer=web_desktop&branchId=<b>&ac_medium=website&ac_device=desktop
```

- Returned 200 and the offer moved to the clipped list. One clip was made during the capture.
- The 200 carries no JSON and is labelled `text/html` (seen on the first live run, where the
  offer was clipped). So an HTML label alone is not a sign-in page: the adapter treats a 200 as a
  sign-in page only when the body is an HTML document. The body itself was not recorded.

## Receipts

Two list calls, then one detail call per receipt. Without the two headers the list calls answer
403 `{"errors":[{"title":"Invalid token passed","code":1001,...}]}`.

```
GET /baseapi/1.0/merchant/<m>/ordersCount
    headers: api-key, x-authentication-token
GET /baseapi/1.0/merchant/<m>/<yyyy>/<mm>/orders?branch_id=<b>        (mm zero-padded)
    headers: api-key, x-authentication-token
GET /baseapi/1.0/merchant/<m>/receipts/<id>?authenticationToken=<token>
    cookies only, no headers
```

- `ordersCount` returns `{ years: [ { year, months: [ { month, visits } ] } ] }`.
- A month's `orders` returns
  `{ year, month, receipts: [ { day, id, totalAmount, tax, currencySymbol, numberOfGifts, numberOfPoints } ] }`.
  `id` is a number, `totalAmount` and `tax` are dollars as floats.
- The extension walks the months with visits, newest first, one call each.
- The detail's top-level keys: `shoppingHistoryItems`, `shoppingHistory`, `branchDetails`,
  `deviceId`, `isMiniLoyalty`, `isTrackingReceipt`, `merchantId`, `showTax`, `tenders`,
  `totalCredit`, `totalCreditCash`, `offers`, `gifts`, `uberGifts`, `punched`,
  `punches_remaining`, `credit_processing`, `isManual`, `manuallyAssociated`, `rewards`,
  `balance`, `cashBalance`, `unusedCredits`.
- `shoppingHistoryItems[]`:
  - `itemAmount` is the integer quantity.
  - `itemName` and `name` are always equal.
  - `price` is the line total paid, in dollars. The lines' prices sum exactly to
    `subTotalAmount`. One line in the capture had a negative price (a return or a discount).
  - `itemPrice` and `originalPrice` are equal to each other and above `price` on almost every line,
    so probably a regular price. Unverified, so no regular price is sent.
  - `id` is an 11-digit number and is **not a UPC**: none of 56 items matched any of 9,191 offer
    UPCs, with or without a check digit. Receipt lines therefore carry no UPC.
  - `itemType` is 200 for an item and 209 for a deposit or bag charge. `additionalInfo` is null.
- `shoppingHistory`: `timestamp` (epoch seconds), `redeem`, `currencyId`, `currencySymbol`,
  `subTotalAmount`, `tax`, `totalAmount` (equal to the list's `totalAmount`),
  `merchantTransactionId` (a numeric string), `laneId`.
- **The timestamp is the store's local wall-clock time encoded as UTC.** Format it in UTC to get
  the local date and time (this matched the rendered receipt). Do not convert to a zone.
- `branchDetails` carries the store address and `tenders` carries payment details. Neither is
  ever sent. `branchDetails.branchId` names the store and is sent as `store_id`.

## What the extension does with this (`extension/vendors/lunardis.js`)

- **Session.** Signed in when the page holds a token, no sign-in modal is open, and the offer
  list answers 200 (a one-offer probe of the gallery call). A 401 is signed out. The extension
  never signs in.
- **Offers.** Two calls, both with `page_size=1000` and `include_upc=true`: the gallery
  (`unclipped_only=False`) and the clipped list. They are merged into one snapshot, because the
  server expires any stored offer a snapshot leaves out. If either list fills a whole page, the
  run notes that offers may be missing (no second page is requested).
- **Clip.** `PUT .../offers/<offerId>/activate`, only for an offer whose `offerType` is on the
  allowlist. The allowlist is one type, `buy_x_get_y_at_z_dollars_off_trig_list`, kept in step
  with `CLIP_ALLOWLIST_TYPES` in `server/coupon_clipper/ingest.py`. An offer of any other type,
  or with none, is recorded and never clipped. A 401 or an HTML page where JSON was expected
  stops Lunardi's for that run and nothing else.
- **Pacing.** A random 0.3 to 0.8 s before each clip, a random 15 to 25 s pause after every 12,
  and five failures in a row stop clipping.
- **Receipts.** `listReceipts()` walks `ordersCount` and the months' `orders` (a random 0.3 to
  0.8 s before each call, newest first); `getReceipt(id)` maps one detail: `receipt_id` is
  `String(id)`; `purchase_date` and `purchase_time` are the timestamp read in UTC;
  `final_total_cents` and `tax_cents` are `totalAmount` and `tax` times 100, rounded; `store_id` is
  `branchDetails.branchId`; each line is `name` (`itemName`), `quantity` (`itemAmount`, or its
  absolute value, or 1, so a return line is kept), `weight_item` false, and `reduced_total_cents`
  (`price` times 100). No UPC, regular price, or item `id` is sent, so the server keys each line by
  its normalized name (`name:` products). Type 209 lines are kept as lines; whether the server
  treats them as non-products depends on their names (`server/coupon_clipper/nonproduct.py`).
- **Where the page's values come from.** See the table under "Session and keys". They are used
  inside the page and never returned to the extension. The customer ID is returned for one use,
  the account fingerprint, which hashes it and drops it.
- **Offer mapping.** `program` `appcard`, `program_type` from `offerType`, `value_text` from
  `title` (the server reads the savings out of it; with no title it is built from `saveValue`),
  `brand` and `name` from `brand`, `description` from `details`, `category`, `starts_at` from
  `effectiveDate`, `ends_at` from `expireDate` (local times, a bare date expires at the end of
  its day), `redemption_limit` from `redemptionLimitPerTransaction`, and `upc_list` from `upcList`.

## Measured since the capture

- **The session lasts about two weeks.** Scheduled runs were clean from 2026-12-04 to
  2026-12-16, and every run from 2026-12-17 on reported `signed_out`. The sign-in time was not
  recorded, so the length is between 12 and 14 days. Nothing the extension does renews it: runs
  every six hours did not keep it alive.
- **What a signed-out page looks like** (seen 2026-12-30). `/app/available-coupons` rewrites its
  own URL to `/app/available-coupons(modal:login/phone)`, sets the title to `Phone - AppCard`,
  and opens a `role="dialog"` element with the class `modal show` and the text "Sign Up or Log In
  to your account". The page makes no `baseapi` call, so it shows no merchant, token, or branch.
- **The sign-in modal check matches the real modal**, through its "log in" text. The phone field
  half of the check did not match: the dialog has no `input[type="tel"]`.
- **A sign-in on lunardis.com does not help**, as the partitioning above predicts: the owner
  signed in inside the embed, and the next runs still reported `signed_out`. Using the embed's
  session is the fallback in v2 design 5.5, tracked in issue #73.

## Still to record

1. **The already-clipped answer** to a repeated activate (a failure whose message says "already
   clipped" or "activated" is treated as success), and whether an activate of an alcohol offer
   needs anything more.
2. **The names of type 209 lines** (deposits, bags), to see whether the non-product rule flags them.
