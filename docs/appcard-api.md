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
