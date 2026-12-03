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
  How long that session lasts is unknown; the first live runs will tell.
- The extension never enters the phone number or the code. A signed-out run reports
  `signed_out` and stops, as with Safeway.

## Session and keys

- Calls go to `https://appcard.com/baseapi/1.0/...` from an appcard.com page with
  `credentials: "include"`.
- Coupon calls carry a session token **in the path**: `/baseapi/1.0/token/<session token>/...`.
  Treat it as a credential: read it in the page (from the web app's own requests or storage;
  builder to find where the app keeps it), use it there, and never log, store, or send it to the
  server.
- Some merchant calls carry an `api_key` or `api-key` query parameter, the same for every
  visitor. Read it at runtime; never commit it.
- `branch_id` is the shopper's home store. Read it from the session; never commit it.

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

## Receipts

- `https://appcard.com/app/receipts` lists visits by month. The list's own request was not
  captured (it loaded before the network log started). Builder: capture it on first build.
- Detail:

```
GET /baseapi/1.0/merchant/<merchant>/receipts/<receiptId>?authenticationToken=<token>
```

- The rendered receipt shows the store, date and time, and lines of quantity, description, and
  price, then subtotal, tax, total, and points earned. No UPCs were visible on the rendered
  receipt; check the JSON for them before deciding how lines map to products.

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
- **Where the page's values come from.** The adapter looks in the page's own request URLs
  first (`performance` resource entries for `/baseapi/` calls: the token in the path, `branch_id`,
  `api_key` or `api-key`, the merchant in `/merchant/<merchant>/`), then in the page's local and
  session storage. The values are used inside the page and never returned to the extension. The
  customer ID is returned for one use, the account fingerprint, which hashes it and drops it.
- **Offer mapping.** `program` `appcard`, `program_type` from `offerType`, `value_text` from
  `title` (the server reads the savings out of it; with no title it is built from `saveValue`),
  `brand` and `name` from `brand`, `description` from `details`, `category`, `starts_at` from
  `effectiveDate`, `ends_at` from `expireDate` (local times, a bare date expires at the end of
  its day), `redemption_limit` from `redemptionLimitPerTransaction`, and `upc_list` from `upcList`.

## Still to record (needs the owner, signed in on appcard.com)

None of this was visible in the capture. Until it is recorded, the code below is unverified.

1. **The receipt-list request.** `listReceipts()` reports no receipts and makes no call, so the
   receipts step skips cleanly. Capture the request behind `https://appcard.com/app/receipts`
   (URL, method, and response shape) and write `listReceipts()` from it.
2. **The receipt JSON.** `getReceipt` and `lunardis-normalize.js` read the shape the rendered
   receipt implies: an object (or `{ "receipt": {...} }`) with `id`, `dateTime`, `items` (each
   `quantity`, `description`, `price`, and `upc` if present), `total`, and `tax`, with money in
   dollars. Record the real field names and whether lines carry UPCs. With no UPC, lines go to
   the server by name (v2 design 6.2) and offers match them by brand and name words.
3. **Where the page keeps its values.** Confirm the token, `branch_id`, merchant, `api_key`, and
   customer ID are found by the lookup above, and where each really lives. If the customer ID
   is not found, a run saves and clips nothing for this store (it needs the fingerprint).
4. **How long the session lasts**, and whether the sign-in modal is detected (the check looks
   for a visible dialog with a phone field or "sign in" text; the real modal was not seen).
   If the session is short, the fallback is a content script in the lunardis.com iframe (v2
   design 5.5).
5. **The already-clipped answer** to a repeated activate (the code treats a failure whose
   message says "already clipped" or "activated" as success), and whether an activate of an
   alcohol offer needs anything more.

Record the findings here and finish the receipt code on this branch before merging.
