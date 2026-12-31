# Coupon Clipper: design

Date: 2026-12-02. Status: draft for owner review.

Conventions in this document: anything marked *owner's decision* was settled with the owner.
Anything marked *my call* is the designer's default and can be overridden. Anything marked
*builder's call* is left to whoever builds it.

## 1. Intent

The owner shops at Safeway about once a week. Today, coupon clipping happens at the last minute
in the Safeway app. A shelf sign mentions a digital coupon, or at checkout the owner checks Deals
for a few cart items. Deals on regular purchases that nobody happened to notice get missed, and
checkout involves fiddling with a phone.

Coupon Clipper does that work ahead of time:

1. It clips every Safeway digital coupon on the owner's account in the background, except offers
   that spend rewards points.
2. It keeps the owner's purchase history, which Safeway shows for only about 12 months, and
   learns from it what the household buys and what it usually pays.
3. Before a trip, the owner asks Claude Duet "anything good this week?" and gets a short answer
   that leads with the standouts. For example: "There's a great deal on Diet Coke and on organic
   whole chickens." It also mentions big basket offers ("$20 off $60, ends Sunday"), plus one line
   saying how many other coupons were clipped.

Success: the owner walks into Safeway with everything already clipped, never opens the Deals tab
in the store, and knows the two or three things worth buying this week.

Safeway comes first. The design leaves room for other vendors (Target next, probably) in the same
repo, but v1 builds only Safeway (*owner's decision*).

## 2. Goals, non-goals, anti-goals

### Goals (v1)

- **Clip everything.** Clip every clippable Safeway offer whose program type is on the allowlist
  (section 5.4) at least once a week, without the owner doing anything beyond having Chrome open
  at some point.
- **Keep the history.** Sync in-store receipts and line items into a database that keeps them
  indefinitely, past Safeway's 12-month window. Import the existing CSV export (section 6.6) so
  nothing already gathered is lost.
- **Know current prices.** Look up current prices at the owner's store for items in the history,
  so weekly-ad and member sale prices count as deals too, not only clipped coupons
  (*owner's decision: both*).
  - If no workable price lookup is found, v1 ships with coupons only and sale prices follow as
    their own issue (*owner's decision*). Nothing else in v1 waits on prices.
- **Rank the deals.** Score them against the owner's own history: discount compared with what
  the household usually pays, weighted by how often it buys the item.
- **Answer Duet.** Expose read-only MCP tools that give Duet structured data to write the
  pre-trip summary from.

### Non-goals

- Vendors other than Safeway in v1. Section 9 covers how they fit later.
- Choosing which coupons to clip. Clipping is free and has no known cap (section 5.4), so
  everything allowed gets clipped. History decides what gets *highlighted*, not what gets
  *clipped*.
- Shopping lists, cart building, online orders, or delivery.
- A rich web UI. Duet is the main interface (section 6.5 describes the one small status page).
- RAG, embeddings, or an LLM inside the server. The data is small and structured. Duet writes
  the sentences.
- Running Safeway sign-in headless on the app host (section 4 explains why).

### Anti-goals (failures even if everything else works)

- **It spends rewards points or redeems a points-based reward.** Points are real value. Nothing
  automated may touch them.
- **It changes the account beyond clipping.** That means no cart changes, orders, profile edits,
  store changes, or unclipping.
- **It gets the account locked or flagged** by clipping too fast or retrying too hard.
- **It goes stale silently.** If the extension hasn't run in a week, or Safeway signed the owner
  out, the Duet summary must say so first. It must never present stale deals as current.
- **Household data reaches the public repo.** That includes receipts, store IDs or addresses,
  the loyalty (Club Card) number, tokens, real hostnames, and IPs. The repo is public.
- **Duet, or anyone holding the MCP endpoint, can change anything.**

## 3. Constraints

- **Repo.** `SDNick484/coupon-clipper` is public. It starts with no commits. License MIT, matching
  Woodshed, Dinner Log, and Tally (*my call*).
- **Privacy.** Follow the owner's global privacy rules. Fixtures and examples use synthetic data
  (fake UPCs are fine, `store_id` 9999, addresses on example.com). Instance values go in
  git-ignored `deploy/deploy.env` (with a committed `deploy/deploy.env.example`) or in
  `/etc/conf.d/coupon-clipper`. The owner's CSV export never enters the repo.
  - `.gitignore` covers `*.csv` at the root and under `data/`.
- **Host.** The app host: an Alpine LXC, OpenRC, 2 cores, 3 GB RAM. Keep it lean, with no headless
  browser on the host.
- **App shape.** Flask plus SQLite, with a self-contained installer that sets up OpenRC services.
  - Data lives in `/var/lib/coupon-clipper` and config in `/etc/conf.d/coupon-clipper`.
  - The installer never overwrites existing data or config.
- **Public exposure.** A Cloudflare tunnel (the `cloudflared` container in host network mode) plus
  Cloudflare Access with email one-time PIN. LAN requests are trusted.
- **Ports.** Pick free ports after checking `ss -ltnp` and `docker ps` on the app host. Known taken:
  8000, 8765, 8766, 9000, 8484, 8485.
- **Browsers.** Chrome on the Gentoo laptop and Chrome on the Windows 11 desktop. Neither
  is always on.
- **Prior art (reference only).** [smkent/safeway-coupons](https://github.com/smkent/safeway-coupons)
  is GPL-3.0-or-later. Read it to learn endpoints and behavior, but do not copy code into this
  MIT repo.

## 4. Architecture

*Owner's decision:* a Chrome extension running inside the owner's signed-in Safeway session,
pushing to a small server on the app host, with Duet reading from that server.

Why the extension and not headless sign-in on the app host:

- Safeway's sign-in token lasts about 45 minutes.
- Sign-in sits behind a web application firewall that can serve captchas or block by IP
  reputation (per safeway-coupons' README).
- Safeway has started prompting about "signing in from a new device"
  ([safeway-coupons#139](https://github.com/smkent/safeway-coupons/issues/139)).
- A headless Chromium is also heavy for the app host.

An extension uses a session the owner already has. It needs no stored Safeway password, and it
runs often enough because the owner shops weekly.

```
 Chrome (Gentoo laptop or Windows desktop)       App host
 ┌──────────────────────────────┐   HTTPS/LAN   ┌──────────────────────────┐
 │ extension/                   │ ────────────▶ │ coupon-clipper (Flask)   │
 │  vendors/safeway.js adapter  │  ingest API   │  SQLite in /var/lib/...  │
 │  runs on chrome.alarms       │               │  profile + deal scoring  │
 │  uses safeway.com session    │               │  tiny status page        │
 └──────────────────────────────┘               └────────────┬─────────────┘
                                                             │ HTTP (localhost)
                                                ┌────────────▼─────────────┐
                                  Claude Duet ◀─│ coupon-clipper-mcp       │
                                  (via Access)  │  read-only tools         │
                                                └──────────────────────────┘
```

Responsibilities are split cleanly:

- **The extension** only talks to the vendor and forwards raw-ish facts. It does no scoring.
- **The server** owns storage, the purchase profile, and scoring.
- **The MCP sidecar** only reads from the server.

## 5. Chrome extension (`extension/`)

### 5.1 Shape

- Manifest V3, plain JavaScript (ES modules), with no build step unless the builder finds one is
  needed (*my call*).
- A service worker, `background.js`, runs everything. A popup shows status, and an options page
  holds settings.
- Host permissions: `https://www.safeway.com/*` plus the configured server origin. Nothing else.
- Distribution: load unpacked from the repo's `extension/` folder (*my call*). No Chrome Web Store
  listing.
  - `docs/extension-install.md` gives exact steps for Gentoo and for Windows 11.
  - The Windows steps say where to clone or copy the folder, then to open `chrome://extensions`,
    turn on Developer mode (top right), click "Load unpacked", and pick the folder.

### 5.2 Vendor adapter interface

Each vendor is one module under `extension/vendors/`. v1 has only `safeway.js`. The core calls:

| Method | Returns |
|---|---|
| `id`, `banner` | `"safeway"`. `banner` is the Albertsons banner value that the Safeway API takes in request bodies. |
| `checkSession()` | `{ signedIn, storeId, loyaltyId }`, or `signedIn: false`. |
| `listReceipts()` | Receipt headers (id, date, store, totals). |
| `getReceipt(id)` | Line items with UPC, BPN, name, department, quantity, weight flag, prices, and discount types. |
| `listOffers()` | All offers with id, program type, status (clipped or unclipped), description, value, minimum purchase, dates, category, and qualifying products if present. |
| `clip(offer)` | `{ ok, error? }` |
| `getPrices(productIds, storeId)` | Current regular and sale price, plus promo text, per product. |

Everything the adapter returns is normalized to the shapes in section 6.2 before it's pushed,
and the vendor's raw payload is dropped. Raw payloads may contain account details, so they're
never stored or forwarded.

### 5.3 What's known about Safeway's endpoints

Full details, redacted, are in [`docs/safeway-api.md`](../../safeway-api.md), captured
2026-12-02. In summary:

| Purpose | Endpoint | Status |
|---|---|---|
| Receipt list and detail | `POST /order-account/api/instore` | Captured |
| Offer list | `GET /abs/pub/xapi/offers/companiongalleryoffer?storeId=<store>` | Captured. The page also caches it in local storage `abJ4uCoupons`. |
| Clip | `POST /abs/pub/web/j4u/api/offers/clip?storeId=<store>` | Captured, with one real clip |
| Preferred store | `storeId` in the page's own calls | Captured |
| Store price lookup | `GET /abs/pub/xapi/pgmsearch/v1/search/products` | Found, but it **never completed** during capture, even for the site's own search page. Not usable yet. |

Things that shape the adapter:

- **Run inside the page.** The offer and clip calls need an access token (from a cookie) plus
  fixed site headers whose values are shipped in the site's JavaScript. The site also runs bot
  protection. The adapter therefore makes its calls from the safeway.com page context. It reads
  the fixed header values at runtime and never commits them.
- **No qualifying UPCs.** Offers come without a list of qualifying products. Matching goes by
  brand, name, description, and category (section 6.4).
- **Price deals in the offer data.** Some `PD` offers (`programType` `BASE`) carry a sale price
  and a regular price, which gives some sale-price data without product search.

### 5.4 A run

A run fires from `chrome.alarms`:

- every 6 hours while Chrome is open (*my call*)
- on browser start-up, if the last good run was more than 6 hours ago
- from a "Run now" button in the popup

**Session tab** (*owner's decision*). The page token lasts about 45 minutes, so a run doesn't
rely on a tab the owner happens to have open.

- When a run is due, the extension opens an inactive safeway.com tab, lets the page refresh its
  session from the owner's cookies, and does the run's Safeway calls in that page's context (via
  a content script or `chrome.scripting`).
- It then closes the tab. If the owner already has a safeway.com tab open, it uses that one
  instead and leaves it open.
- The tab must never take focus or steal it from the owner.

Each run:

1. **Session.** Call `checkSession()`.
   - If the owner is signed out: report `signed_out` to the server, set the badge to "!", stop.
   - The extension never tries to sign in, enter credentials, or answer a sign-in challenge.
2. **Receipts.** List receipts, then fetch detail only for receipt IDs the server doesn't
   already have. The server answers a `known receipt ids` query for this. Push new ones.
3. **Offers.** List all offers and push the full snapshot. The server records new, changed, and
   expired offers.
4. **Clip.** Clip each unclipped offer whose `offerPgm` is on the allowlist, `SC`, `MF`, and
   `PD` (*my call*, following safeway-coupons). The request sends both `clipType` `C` and `L`,
   as the site does.
   - Every other program type is recorded, never clipped. This is how points-spending offers are
     kept out: by allowlist, not by trying to recognize them.
   - The capture found no offer in the gallery that spends points. Points redemption lives on
     separate Rewards pages, which the extension never calls. `REWARDS_ACCUMULATION` offers
     ("Earn 10X Points") *earn* points and are clipped.
   - **Pacing.** Wait a random 0.3 to 0.8 s between clips, plus a random 15 to 25 s pause after
     every 12 clips.
   - **Stop rule.** Stop clipping after 5 consecutive failures, and record them with HTTP status
     and response message. Repeated failures may mean a hidden cap or throttling. The server
     surfaces them (section 7).
   - No research turned up a clip cap. Safeway publishes none, and the maintained safeway-coupons
     tool clips everything with no cap logic. Do not add a budget unless failures show one exists.
5. **Prices.** Ask the server for the product list to price, then call
   `getPrices(products, storeId)` in small batches with the same kind of pacing, and push results.
   - The list is history items bought in the last 12 months, excluding non-products
     (section 6.3).
   - **Not in v1.** No working price lookup has been found yet (section 5.3). Until one is,
     `getPrices` is not implemented and this step is skipped. Sale prices come from price-type
     offers in the offer list instead.
6. **Finish.** Push a run record: start and end time, counts, errors, extension version, and a
   machine label from options (for example "laptop" or "desktop").

**One machine at a time** (*my call*, to keep the request rate on the account down).

- A run starts by claiming a lease from the server (`POST /api/v1/runs/lease`, with a 30-minute
  expiry). It releases the lease when it finishes.
- If another machine holds the lease, the run is skipped.
- Data stays safe if two runs ever overlap anyway: the server de-duplicates receipts and offers
  by vendor ID, and clipping an already-clipped offer counts as success.

**Server unreachable** (*my call*). Clipping needs only Safeway, so it still happens.

- With the server down, the run skips receipt sync and pricing, clips as normal, and queues
  clip events and the run record in `chrome.storage.local`.
- The queue is capped at 2,000 events, oldest dropped first. The next run that reaches the
  server sends it.
- No lease can be claimed while the server is down. That's accepted: two machines both away
  from the server at the same moment is rare.
- The popup shows "server unreachable" and the queued count.

**Price-check frequency** (*my call*). Step 5 runs at most once a day (the first successful run
after midnight local time), not on every run. Weekly-ad prices change weekly, so daily is fresh
enough and keeps traffic down.

### 5.5 Popup and options

- **Popup:** last good run (time and machine), signed-in state, counts (new receipts, offers
  seen, clipped this run, total clipped), last errors, and a "Run now" button.
- **Options:**
  - server URL
  - Access service token client ID and secret (optional, for runs away from the LAN)
  - machine label
  - an "enabled" toggle
- Settings live in `chrome.storage.local`. Nothing secret goes into `chrome.storage.sync`.

### 5.6 Tests

- Use Node's built-in test runner on the adapter's normalizers and the run orchestration.
- Fake the vendor with a stub that returns synthetic fixtures recorded in the shape found by the
  spike. All fixture values are made up.
- Test cases: allowlist filtering, the stop rule, pacing (with a fake clock), skipping known
  receipts, and normalization of the discount-type strings (`Savings:0.58|Sale Savings:0.99`).

## 6. Server (`server/`)

### 6.1 Shape

- Flask plus SQLite, Python 3.12, following the owner's usual app layout.
- OpenRC service `coupon-clipper` and user `coupon-clipper`.
- Data in `/var/lib/coupon-clipper/coupon-clipper.db` and config in
  `/etc/conf.d/coupon-clipper`.
- Installer `deploy/setup-coupon-clipper.sh`, which never overwrites data or config and only adds
  missing keys.
- Migrations via `PRAGMA user_version`.

### 6.2 Data model (outline; builder finalizes columns)

- **`vendors`:** `safeway` for now. Every table below carries `vendor`, so Target can share the
  schema later.
- **`stores`:** vendor store ID, plus a `preferred` flag. Address text is stored, but it's
  instance data and never appears in fixtures.
- **`receipts`:** vendor receipt ID (unique per vendor), date and time, store, item count, and
  regular, discount, final, and tax totals.
- **`line_items`:** receipt, UPC, BPN, name, department, quantity, weight flag, regular price,
  discount, reduced price, and totals.
- **`line_item_discounts`:** one row per discount, parsed from the discount string into type
  (`Savings`, `Sale Savings`, and so on) and amount.
- **`products`:** one row per vendor product, keyed by BPN when present, otherwise by UPC.
  - Holds name, department, and derived brand (section 6.4).
  - Holds an `is_non_product` flag (section 6.3).
- **`offers`:** vendor offer ID, program type, description, value text, minimum purchase, start
  and end, category, first seen, last seen, current status, and clip-eligible flag.
  - Qualifying products go in a join table, when the vendor provides them.
- **`clip_events`:** offer, time, result, error text, and machine.
- **`prices`:** product, store, observed at, regular price, sale price, and promo text, with one
  row per observation.
- **`runs`:** machine, extension version, start, end, status (`ok`, `signed_out`, `clip_errors`,
  or `failed`), counts, and errors.

### 6.3 Non-products

Some receipt rows aren't things anyone buys on purpose, so they're flagged and left out of the
profile and pricing:

- bag charges (`22147`)
- deposit and CRV lines (`94xx`, `98xx`, `9751`)
- donations (`22986`)
- "instant savings" placeholder lines (for example `5958`)

The rule matches these codes plus names containing `DEPOSIT`, `CRV`, `FEE`, `BAG CHARGE`,
`DONATION`, or `INSTANT SAVINGS`. Keep the rule in one place with tests.

Rows named "Item name not found" are kept, by UPC.

### 6.4 Purchase profile and deal scoring

**Profile.** For each product, compute:

- the number of receipts it appears on
- when it was last bought
- typical price paid per unit (median of reduced price per unit; per pound for weight items)
- typical regular price

The same is rolled up by brand and by department.

Brand is derived heuristically from the product name, using a leading-token match against a
small maintained list plus brands seen in offer descriptions (*builder's call* on the details).
No LLM.

**Deals.** A deal is a coupon offer or a current price that applies to one of the household's
products, brands, or departments. They're matched in this order:

1. **Exact product.** A current price observation exists for a history product. This only
   applies once price lookup exists. Offers carry no qualifying UPCs, so for now, a strong
   name match counts here: the offer's `name` and `description` match a product the household
   has bought (brand plus product words, such as "Rosie" plus "whole chicken").
2. **Brand.** The offer's `brand` or `name` names a brand the household has bought.
3. **Department.** The offer's `category` maps to a department the household buys in often.

Basket offers are identified by `offerProgramType`:

- `WOD_OR_POD` with `programSubType` `WOD`: an in-store whole-order discount
- `CONTINUITY`: spend over several trips, with progress

Online-only ones are left out of the summary.

A coupon that stacks on a sale price for the same product is one deal, with combined savings.

**Score.** The score combines:

- savings against the household's usual price for that item, using the larger of percent and a
  dollar threshold, so a $14 olive-oil discount and a 50% yogurt discount can both rank
- purchase frequency, so frequent items outrank one-offs, though a deep enough discount on a
  one-off still ranks (Diet Coke appears once in the export and the owner named it)
- the match tier from the list above

*Builder's call:* the exact formula, as long as every deal carries a plain-language "why" that
Duet can repeat. For example: "you usually pay $8.99 and bought it 3 times this year."

**Basket offers.** Offers with a minimum purchase and no product, such as "$20 off $60", are a
separate list ranked by value against the household's typical trip total (median receipt final
total).

### 6.5 HTTP API

Ingest, used by the extension:

- `GET  /api/v1/known-receipts?vendor=safeway` returns receipt IDs already stored.
- `POST /api/v1/receipts` sends new receipts with line items.
- `POST /api/v1/offers` sends an offers snapshot.
- `POST /api/v1/clip-events` sends a batch of clip results.
- `GET  /api/v1/price-targets?vendor=safeway` returns the products to price.
- `POST /api/v1/prices` sends price observations.
- `POST /api/v1/runs/lease` claims a run lease for a machine. `DELETE` on the same path
  releases it (section 5.4).
- `POST /api/v1/runs` sends the run record.

Read, used by the MCP sidecar and the status page:

- `GET /api/v1/summary` serves `get_trip_summary` (section 7).
- `GET /api/v1/deals`, `GET /api/v1/clips`, `GET /api/v1/products?q=` serve the other tools.

Status page `/`: last runs, any staleness warning, the current top deals, and basket offers.
It's read-only, and it's the only page (*my call*, for debugging and trust).

**Auth.** This follows the owner's pattern: LAN requests are trusted, and anything arriving
through the tunnel needs a Cloudflare Access identity (an email one-time PIN session or a
service token). The server reads the identity from the Access JWT. A LAN request is trusted only
when its `Host` header is `localhost`, an IP address, or a name the owner listed
(`COUPON_CLIPPER_LAN_HOSTS`), so a web page on another site cannot reach the server through a
LAN browser by DNS rebinding.

The extension uses the LAN URL at home. Away from home it uses the public hostname with an
Access service token, set in options. That token's Access policy should cover this app only.

Request bodies are validated strictly, with size limits. This is an ingest surface reachable
through the tunnel.

### 6.6 CSV import

`coupon-clipper import-csv --receipts <file> --line-items <file>` loads the owner's existing
export. It's idempotent, keyed by receipt ID. The columns are the ones in the 2026-12 export:

- **Receipts:** `receipt_id`, `date`, `time`, `store_id`, `store_address`, `city`,
  `item_count`, `regular_total`, `discount_total`, `final_total`, `tax`, `basket_discounts`
- **Line items:** `receipt_id`, `date`, `store_id`, `upc`, `bpn`, `name`, `department`,
  `quantity`, `weight_item`, `regular_price`, `discount`, `reduced_price`, `regular_total`,
  `discount_total`, `reduced_total`, `discount_types`

Value formats, as seen in the real export:

- **Dates and times:** `date` is ISO `YYYY-MM-DD`. `time` is 12-hour `hh:mm AM/PM`, for example
  `06:57 PM`.
- **Money:** plain decimals with no currency symbol (`5.99`, `0.00`). `tax` may be an integer
  (`0`) or have one decimal place (`0.6`).
- **`weight_item`:** `true` or `false`. For weight items, `quantity` is the weight, for example
  `1.45`.
- **`bpn`:** may be blank (produce PLUs, fees, some products). `upc` is always present and may be
  a short PLU (`4048`) or a code (`22147`).
- **`name`:** may be the literal `Item name not found`.
- **`discount_types`:** empty, or `|`-separated `Type:amount` pairs. Types repeat, as in
  `Savings:0.68|Savings:0.07|Sale Savings:0.22`.
- **`basket_discounts`:** empty, or `Calculated:<amount>`.
- **Repeated rows:** the same product can appear on several rows of one receipt with different
  discounts. These are separate units, not duplicates.

The test fixture is a synthetic CSV with the same columns and formats.

### 6.7 Tests

- `pytest` against a temp database for:
  - schema and migrations
  - CSV import idempotence
  - non-product rules
  - profile maths, including weight items and multi-discount rows
  - matching tiers
  - scoring order on a hand-built scenario (frequent item with a small discount against a one-off
    with a deep discount)
  - stacking
  - basket offers
  - staleness
  - each route's validation
  - the LAN versus Access auth rule

## 7. MCP sidecar (`mcp/`, service `coupon-clipper-mcp`)

This follows the Woodshed and Stubs pattern (*my call*). It's a Python package under `mcp/` using
the shared Access JWT code from `SDNick484/mcp-server-shared`, synced by `scripts/sync_shared.py`
and pinned in `mcp/shared.lock` to shared `main` at build time (`ab70864` as of this writing).
Never hand-edit the synced copies.

The tools are all `read` tier. No write tools exist (*owner's decision*: Duet can't change
anything).

| Tool | Returns |
|---|---|
| `get_trip_summary()` | See below. |
| `get_deals(query?, department?, limit=20)` | Ranked deals filtered by text or department. |
| `get_clip_activity(days=7)` | Clipped offers, failures, and runs in the window. |
| `get_purchase_history(query)` | "How often do I buy X": matching products with purchase count, last bought, and usual price. |

`get_trip_summary()` returns:

- **`freshness`:** last good run time and machine, signed-out state, and whether data is stale
  (more than 7 days, *my call*). It also includes any clip-failure streak.
- **`top_deals`:** 2 to 5 items, each with product, deal text, current price, usual price, times
  bought, expiry, and "why".
- **`basket_offers`:** each with threshold, value, and expiry.
- **`counts`:** clipped this week, total clipped, and offers available.

The tool description tells Duet to lead with any freshness problem. Duet writes the prose. The
server returns only data.

Settings, added by the installer without overwriting:

- `MCP_HTTP_BIND` (127.0.0.1)
- `MCP_HTTP_PORT` (a free port, checked at install)
- `MCP_HTTP_PATH` (`/coupon-clipper/mcp`)
- `MCP_PUBLIC_HOSTS`, `CF_ACCESS_TEAM_DOMAIN`, `CF_ACCESS_AUD`, `MCP_ALLOWED_EMAILS`,
  `MCP_ALLOWED_SERVICE_TOKENS`, `MCP_AUTOMATION_TIERS`
- `COUPON_CLIPPER_URL`

The sidecar runs as its own system user, with no read access to `/var/lib/coupon-clipper`. It
reads only through the server's HTTP API.

`docs/mcp-setup.md` follows Woodshed's: tools, settings, tunnel route on `mcp.example.com`,
Access application, anonymous-call check, adding the connector in Claude, and rollback.

## 8. Build order (for Prompt: issues)

1. **Endpoint capture.** Done 2026-12-02. See `docs/safeway-api.md`. Price lookup is still open
   and is issue 9.
2. **Server skeleton:** schema, migrations, CSV import, non-product rule, installer, OpenRC,
   conf.d, MIT license, README, `.gitignore`, and CI (pytest).
2b. **Ingest API:** the section 6.5 ingest routes, including the run lease, with validation,
   size limits, and the LAN versus Access auth rule.
3. **Profile and scoring,** with the read endpoints and status page.
4. **Extension shell:** manifest, options, popup, alarms, server client, and Safeway session
   check, plus receipt sync.
5. **Offers and clipping:** allowlist, pacing, stop rule, and clip events.
6. **Price-type offers.** Parse `PD`/`BASE` offers that carry `offerPrice` and `regularPrice`
   into price observations.
7. **MCP sidecar.**
8. **Docs:** extension install on Gentoo and Windows 11, deploy on the app host, and an end-to-end
   check (run once, confirm clips on safeway.com, ask Duet).

9. **After v1: store price lookup.** Investigate why product search hung. Try it from a normal
   browsing session at a gentle pace. If it works, implement `getPrices` and step 5. This needs
   the owner's signed-in Chrome, so it's an owner-plus-Claude-in-Chrome task, not a pure builder
   task.

Server work (2, 2b, 3) and extension work (4, 5) can start in parallel. Issue 4 needs 2b. Issue 6
needs 3 and 5. Issue 7 needs 3.

## 9. Later vendors

- **Other Albertsons stores** (Vons, Pavilions, and others) are the same platform. They're
  probably a `banner` value and origin per store in the Safeway adapter.
- **Target** gets its own adapter under `extension/vendors/target.js`, against the same
  interface. The schema already carries `vendor`. Expect differences in:
  - offer model (Target Circle)
  - whether clipping has a cap
  - how receipt history is exposed

  Nothing in v1 should assume Safeway in shared code paths beyond the adapter.

## 10. Left to the builder

- The exact scoring formula and brand heuristic, within section 6.4's rules.
- The Flask app's module layout and the extension's internal file layout.
- Whether the extension needs a build step (default: no).
- Ports, chosen after checking the app host.
- Batch sizes for price lookups, within the pacing rule.
