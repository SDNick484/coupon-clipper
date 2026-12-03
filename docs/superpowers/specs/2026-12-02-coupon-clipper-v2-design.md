# Coupon Clipper v2: Target and Lunardi's

Date: 2026-12-02. Status: draft for owner review.

This extends the v1 design (`2026-12-02-coupon-clipper-design.md`, "v1" below). Everything v1
says still holds unless this document changes it. Conventions are the same: *owner's decision*
was settled with the owner, *my call* is the designer's default and can be overridden, and
*builder's call* is left to whoever builds it.

Endpoint notes: `docs/target-api.md` and `docs/appcard-api.md`, both from a live capture on
2026-12-02.

## 1. Intent

v1 clips every Safeway coupon, keeps the purchase history, and lets Claude Duet say what's worth
buying. It is live: the first run clipped 393 of 398 offers, and the Duet connector answers.

The household also shops at Target and Lunardi's. At Target, coupons get checked at random in the
app and rarely in the store. Lunardi's has its own clippable coupons that nobody clips today. v2
does for both what v1 does for Safeway: clip in the background, keep the history, and fold both
stores into the Duet summary.

Success: before a Target or Lunardi's trip, the right coupons are already on the right account,
and "anything good at Target this week?" gets a short answer that names things the household
actually buys.

## 2. Goals, non-goals, anti-goals

### Goals

- **Target** (*owner's decision*): a vendor adapter that
  - imports in-store and online purchase history from the Target Circle account
  - saves "Coupons to apply" offers, choosing which ones by purchase history, because the account
    holds only a limited number (75 on the captured account)
- **Lunardi's** (*owner's decision*): a vendor adapter for its AppCard rewards that
  - clips every available coupon, as v1 does at Safeway
  - imports purchase history from AppCard receipts
- **One summary across stores.** Duet can answer for one store ("at Target") or all of them.
- **Accounts per store.** Each store runs under whichever account is signed in on that site in
  the owner's Chrome. The Target account is the spouse's Circle account; Safeway and Lunardi's
  are separate accounts with their own phone numbers.

### Non-goals

- **Stores with nothing to clip** (*owner's decision*): Ace Hardware (offers are already on the
  account), Whole Foods (Prime prices apply automatically), Costco (automatic member savings),
  Michaels (coupons are scanned, not added), Hobby Lobby (no loyalty program), and TJ Maxx and
  HomeGoods (rewards are credit card certificates typed in at checkout). Not even history import
  for these.
- **CVS** is deferred (*owner's decision*). It is clippable and the household shops there, but
  its site only accepts its own page's clicks. Section 9 records what's known.
- **Other Albertsons banners** (Vons and others): still a later add, as in v1.
- **Store price lookup** for any store (v1 issue #12 stays separate).

### Anti-goals

- **Touching a sign-in or a bot check.** The extension never enters a password, phone number, or
  code, and stops at the first challenge (Target's HTTP 435 or `px-captcha` page, AppCard's
  sign-in modal). Amazon's "I am human" check during the capture is why Whole Foods is out.
- **Unsaving what a person saved.** At Target the extension only ever unsaves offers it saved
  itself. Anything saved in the Target app or site by hand stays.
- **One account's data leaking into another's records or into the repo.** Names, phone numbers,
  member IDs, addresses, and tokens never reach the server, the logs, or git.
- **Breaking Safeway.** v1 keeps working unchanged through every step of this build.

## 3. Constraints

v1's constraints all apply, plus:

- **Prior art.** [CouponSweep](https://github.com/MrClumzy88/couponsweep) is MIT and clips at
  Target and many other stores. Its Target endpoints were confirmed live. Borrowing from it is
  allowed (*owner's decision*): add a `NOTICE` file crediting it with its copyright line, and keep
  its MIT notice on any file that copies code from it. smkent/safeway-coupons stays reference
  only (GPL).
- **Keys and tokens.** Target's site keys and AppCard's `api_key` are the same for every visitor,
  but they're read at runtime from the page and never committed, like Safeway's. AppCard's
  session token rides in the URL path. It never leaves the page and is never logged.
- **Bot protection.**
  - **Target** uses PerimeterX: a burst gets HTTP 435. Pace as in section 5.4 and stop on the
    first 435.
  - **AppCard:** none seen.
- **Synthetic fixtures.** Captured response shapes become fixtures with made-up IDs, TCINs, DPCIs,
  UPCs, and `store_id` 9999.

## 4. Architecture changes

The shape is the same: one extension, one server, and one MCP sidecar. Each store is one adapter
under `extension/vendors/`.

- **Extension.** v1 is Safeway-shaped in a few shared places:
  - `constants.js` (origin and allowlist)
  - `site-headers.js`
  - `session-tab.js`
  - `steps.js`
  - `background.js` (notification text)

  Step 1 of the build order makes those vendor-driven. A run then loops over the enabled
  vendors, each with its own lease, session tab, and stop state.
- **Server.** The schema already carries `vendor` everywhere. It needs:
  - new vendor rows
  - product keys beyond `bpn:` and `upc:`
  - nullable UPC on line items
  - a record of who saved an offer
  - a new route that turns Target's offers into a save plan

  Section 6 has the details.
- **MCP sidecar.** The read tools gain an optional `vendor` filter, and each result is tagged by
  store.

## 5. Extension

### 5.1 Adapter interface (extends v1 section 5.2)

Each adapter keeps v1's methods and adds what the core needs to be vendor-neutral:

| Member | Meaning |
|---|---|
| `id`, `name` | `"target"`, `"Target"`; `"lunardis"`, `"Lunardi's"`. |
| `origin`, `sessionUrl` | Where a session tab opens: `https://www.target.com` and `/deals/all?facet=tap_to_apply`; `https://appcard.com` and `/app/available-coupons`. |
| `accountId()` | The account's own stable ID, read in the page and used only to compute the fingerprint (5.2). Never sent as is. |
| `checkSession()` | `{ signedIn, storeId }` as in v1. Target: signed in when the saved-offers GET answers 200. AppCard: signed in when a token is present and the offer list answers 200. |
| `listReceipts()`, `getReceipt(id)` | As in v1, normalized to the server's shapes. |
| `listOffers()` | As in v1. |
| `capacity()` | Target only: `{ slots, filled }` from `user_meta_data`. Absent means no cap. |
| `clip(offer)` | Target: save. AppCard: activate. |
| `unclip(offer)` | Target only. Unsave. Used only on offers the extension saved (section 5.3). |
| `pacing` | Per-vendor delays and the stop rule (section 5.4). |
| `isChallenge(response)` | Recognizes a bot check, so the core stops instead of counting a failure. |

The core's allowlist (v1 `CLIP_ALLOWLIST`) becomes per adapter:

- **Target:** every active offer in the "Coupons to apply" grid with `added` false and
  `auto_applied` false. No Target offer spends points.
- **Lunardi's:** an allowlist of `offerType` values, as v1 does with Safeway programs (*my
  call*). The list starts with the types seen in the capture. An offer of any other type is
  recorded with `clip_eligible` 0 and never clipped, so a new points-spending type fails safe.
  The popup and the status page count offers skipped this way, so the list can be widened by
  hand. The capture saw no points-spending coupons.

### 5.2 A run (changes to v1 section 5.4)

- The alarm, start-up, and "Run now" triggers are unchanged. A run goes through the enabled
  vendors one after another, Safeway first. Order within a run is *my call*.
- **Each vendor:**
  - claims its own lease, as v1's `run_leases` table already allows
  - opens its own inactive session tab, or reuses one the owner has open
  - records its own run row
- A signed-out or challenged vendor stops only that vendor, and the others still run.
- **Badge and notifications.** The badge shows "!" if any vendor needs the owner, and the
  notification names the store ("Coupon Clipper: signed out of Target").
- **Options.** Each vendor has an enable switch and a short account label, for example "Target
  (Circle account)". The label is kept in `chrome.storage.local` and sent with run records, so
  the server and Duet can say which account a store's coupons are on. It never holds a name or
  phone number; the options page says so.
- **New vendors start disabled** (*my call*). The owner turns each one on after signing in.
- **One machine per store, and an account fingerprint** (*owner's decision*: both).
  - The owner enables Target and Lunardi's on one machine only. Options say so next to each
    switch.
  - As a backstop, each store's account is fingerprinted:
    1. The adapter reads the account's own stable ID inside the page: Target's `guest_id` from
       order history, or AppCard's customer ID.
    2. It hashes the ID with HMAC-SHA-256 under a per-vendor salt the server hands out once,
       and sends only the hex digest.
    3. The server pins the first digest per vendor. On any later run with a different digest,
       it refuses ingest for that vendor and answers the lease with `account_mismatch`.
    4. The extension then stops that vendor, shows "different Target account signed in" with
       the "!" badge, and saves and clips nothing.
  - Re-pinning (after a deliberate account change) is a server CLI command, not an API route.
  - The salt lives in the database; the raw ID never leaves the page.
  - Safeway gets the same check for free once the core supports it. It's not required for v2.

### 5.3 Target: choosing what to save

The cap is the account's own number, read from `capacity()` on every run and never hard-coded.

1. List all offers and push the snapshot. Read `capacity()`.
2. Ask the server for a **save plan**: `POST /api/v1/save-plan` with the vendor, the capacity,
   and the offer IDs that are currently saved. The server ranks (section 6.3) and returns:
   - `save`: offer IDs to save, best first
   - `unsave`: extension-saved offer IDs to drop to make room
   - `keep`: everything else
3. Unsave first, then save, with the pacing below. Stop saving when the account is full.
4. **Reserve** (*my call*). Keep 5 slots free so the spouse can still save something by hand in
   the app, or 10% of the cap if that's larger. It's a setting.
5. **Never unsave a hand-saved offer.** The server knows which saves the extension made, from
   clip events. Any offer marked saved that the extension didn't save is treated as the
   person's own and never appears in `unsave`.
6. **Server unreachable.** Without the server there's no ranking, so the extension saves nothing
   at Target that run. It still pushes nothing and queues the run record. Saving by value alone
   offline could fill the slots with the wrong things (*my call*).

### 5.4 Pacing and stop rules

| Vendor | Between list pages | Between clips | Stop |
|---|---|---|---|
| Target | random 1.2 to 2.2 s | random 0.9 to 1.8 s (CouponSweep's numbers) | first 435 or `px-captcha`; or 5 failures in a row |
| Lunardi's | one page (page size 1000) | random 0.3 to 0.8 s, plus a 15 to 25 s pause every 12 | 5 failures in a row; sign-in modal or 401 |

Receipt detail calls get the "between clips" delay. **Target's first history backfill** is
112 store and 52 online orders on the captured account. It's spread over runs: at most 40
receipt details per run (*my call*), newest first, until it catches up.

### 5.5 Lunardi's session

The Lunardi's sign-in inside the lunardis.com embed doesn't carry over to appcard.com. The
adapter works on a top-level `appcard.com` tab, where the owner signs in once (phone and texted
code, by hand). `docs/extension-install.md` says so.

The capture did not show how long that session lasts. The first issue's acceptance includes
recording it. If it turns out to be short, the fallback is a content script inside the
lunardis.com iframe (`all_frames`, matching `appcard.com`). That's a *builder's call* after
measuring.

### 5.6 Popup and options

- **Popup:** one row per enabled vendor with its last run, counts, and any "needs you" state.
  Target's row also shows slots filled and slots total.
- **Options:** per-vendor enable switches and account labels (section 5.2), and Target's reserve
  slots. The rest of v1's options are unchanged.

### 5.7 Tests

These follow v1's pattern: `node:test`, synthetic fixtures built from the captured shapes, and
no network. Cover the following:

- **Each normalizer.**
  - Target receipt detail, including dropped `addresses` and `payments`
  - Target offer and saved list
  - AppCard offer and receipt
- **The vendor loop.** One vendor signed out or challenged doesn't stop the others.
- **The Target save plan.** Apply order (unsave then save), stopping when full, and the reserve.
- **Challenge detection.** HTTP 435 and a `px-captcha` body stop the run and aren't retried.
- **No sensitive values.** Tokens, member and loyalty IDs, phone numbers, names, addresses,
  and payment details from the vendors' responses never appear in anything sent to the server.
  The account label is the one piece of account wording that is sent, and it's the owner's own
  text.

## 6. Server

### 6.1 Data model (one new migration; builder finalizes)

- **`vendors`:** add `target` ("Target") and `lunardis` ("Lunardi's").
- **`products.product_key`:** allow `tcin:<tcin>` (Target) and `name:<normalized name>` (a store
  that gives no product ID on receipts, possibly Lunardi's). Add nullable `tcin` and `dpci`
  columns.
  - SQLite can't alter a CHECK constraint, so this is a table rebuild inside the migration. Keep
    IDs stable.
- **`line_items.upc`:** becomes nullable (Target and Lunardi's lines may have none). A rebuild,
  as above.
- **`offers`:** add `saved_by` (`extension`, `person`, or NULL for unclipped), `is_storewide`,
  and `redemption_limit`.
  - **Target's mapping.**
    - `program` is `circle_coupon` for "Coupon:" offers and `circle_bonus` for "Bonus:" offers.
    - `value_text` is `value`.
    - `min_purchase_cents` is parsed from "when you spend $50".
  - **AppCard's mapping.**
    - `program` is `appcard`.
    - `value_text` is `title`.
    - Savings come from `saveValue` in cents.
    - `upcList` fills `offer_products`, creating `upc:` products as needed.
- **`clip_events`:** add `action` (`clip` or `unclip`, default `clip`).
- **`runs`:** add nullable `account_label`, `capacity_slots`, and `capacity_filled`.

### 6.2 Matching purchases to offers

v1's tiers stand: exact product, then brand, then department. New per store:

- **Target:**
  - **Product IDs.** Products are keyed by TCIN. DPCI is kept too.
  - **Department.** It comes from `product_classification`, using `product_type_name` first,
    then `merchandise_type_name`.
  - **Matching.** Offers carry no product list in the grid, so they match by brand and product
    words from `offer_description`, as v1 matches Safeway offers.
  - **Eligible items.** Fetching `eligible_items_url` to get exact TCINs would sharpen matching,
    but it costs one request per offer. It's left out of v2 (*my call*). Revisit if matching is
    poor.
- **Lunardi's:**
  - **Offers.** They carry `upcList`, so a receipt line with a UPC matches exactly.
  - **Receipts without UPCs.** If receipt JSON has none, receipt lines key by normalized name,
    and offers match those by brand and name words. The first Lunardi's issue checks the JSON
    and records which case holds.
- **Cross-store** (*my call*). Each store's deals score against that store's own history first.
  A brand the household buys at any store counts at the brand tier everywhere. Buying Cascade
  at Safeway is a reason to save a Cascade coupon at Target. Product-level matches stay within
  a store, since product IDs differ.

### 6.3 Target save plan

`POST /api/v1/save-plan` takes `{ vendor, slots, reserve, saved: [offer ids] }` and returns
`{ save, unsave, keep }` (section 5.3).

1. **Score** each candidate with v1's deal score (savings, purchase frequency, match tier).
   - **Brand coupons** ("Coupon:"): savings are `value` against the usual price paid for
     matched items.
   - **Category bonuses** ("Bonus: $15 off $50 Homecare") are scored like v1 basket offers,
     against how often Target trips reach the threshold in that department. An offer the
     household would never reach scores zero.
2. **No history.** Offers with no history match at all rank by value alone, after every matched
   offer.
3. **Ties** go to the larger saving, then the sooner expiry.
4. **Fill** `slots - filled_by_person - reserve` with the top of the list.
5. **Swap.** An extension-saved offer outside the top N goes in `unsave` if a better unsaved
   offer is waiting. To stop churn, swap only when the new offer outscores the old by a margin,
   which is the *builder's call*.
   - **Unsaves happen only as swaps** (*my call*). If the spouse's own saves eat into the
     reserve, the extension stops adding but doesn't unsave anything to win slots back.
   - **A removal is respected** (*my call*). Suppose the extension saved an offer, and a later
     run finds it gone from the saved list, not expired and not used up
     (`redeemed_count` < `redemption_limit`). Then a person removed it. The server marks it
     do-not-resave until the offer ends, so the extension never fights the spouse over it.
6. **Logging.** Every unsave is a clip event with `action: unclip`, so the summary can say what
   changed.

The route is part of the ingest surface: v1's auth rule, strict validation, and size limits
apply.

### 6.4 Read API

- `vendor` becomes an optional filter on:
  - `/api/v1/summary`
  - `/api/v1/deals`
  - `/api/v1/clips`
  - `/api/v1/products`

  Every deal, offer, and product in a response carries `vendor`.
- **No filter, and the live connector** (*my call*). Today a missing `vendor` means Safeway,
  and the live sidecar refuses any answer without a top-level `freshness` block.
  - Step 1 adds `vendor=all` and keeps the missing-`vendor` answer exactly as v1 returns it.
  - Step 8 moves the sidecar to `vendor=all`, or a named store. Only after that ships does a
    missing `vendor` change to mean all stores.
  - An all-stores answer carries a top-level `freshness` built from every enabled store. It's
    `ok` only when every store is fresh, and its `warnings` name the store each one is about.
  - Each store's block keeps its own `freshness` too.
- **Summary.**
  - **Per store.** `/api/v1/summary` returns one block per store:
    - `vendor`
    - `account_label`
    - `freshness`
    - `top_deals`
    - `basket_offers`
    - `counts`
    - for Target, `slots` (`filled` and `total`)
  - **All stores.** Without a filter it also returns an overall `top_deals` across stores, each
    tagged by store.
- **Freshness** is per store. One stale store doesn't mark the others stale.
- **Status page.** `/` shows a section per store.

### 6.5 Tests

These go in `server/tests/` with the shared fixtures. Cover the following:

- **The migration.**
  - Existing Safeway rows survive the rebuild with the same IDs.
  - New product keys are accepted.
  - Bad ones are rejected.
- **Ingest.** Each new vendor's shapes are accepted.
- **Save plan.**
  - fill
  - reserve
  - never unsaving a person's save
  - swap margin
  - no-history ordering
  - bonus thresholds
- **Cross-store brand tier.**
- **Read routes.** With and without `vendor`.

## 7. MCP sidecar

- **`vendor` filter.** `get_trip_summary`, `get_deals`, `get_clip_activity`, and
  `get_purchase_history` gain an optional `vendor` (`safeway`, `target`, `lunardis`).
- **Answers name the store and account.** The tool descriptions tell Duet to name the store and
  the account label, for example "on the Target Circle account". At Target, Duet should also say
  that Circle deals beyond the saved coupons apply automatically.
- **Unchanged.**
  - The tools stay read-only.
  - The client can only GET.
  - The tool descriptions still say to lead with freshness, now per store.

## 8. Build order (for Prompt: issues)

Each step is one issue and one PR with CI green. Steps marked *owner* need the owner at a
signed-in Chrome; their issues carry a **Needs the owner:** line.

1. **Multi-vendor groundwork, server.**
   - the migration in 6.1
   - ingest accepting `target` and `lunardis`
   - `vendor` filters and per-store summary blocks in the read API (6.4)
   - the account fingerprint: salt per vendor, digest pinned on first run, `account_mismatch`
     on the lease and ingest, and a re-pin CLI command (5.2)
   - Safeway output unchanged
2. **Multi-vendor groundwork, extension** (in parallel with 1).
   - the adapter interface additions in 5.1
   - the vendor loop, per-vendor lease, tab, and stop
   - per-vendor popup rows and options
   - an `accountId()` adapter method and the HMAC digest in the core; a mismatch stops that
     vendor (5.2)

   Pure refactor: Safeway behaves exactly as before, and its tests pass untouched.
3. **`NOTICE`.** Add it crediting CouponSweep (MIT), and record the attribution rule in
   `CLAUDE.md`. Small; can ride with step 4.
4. **Target history** (after 1 and 2).
   - adapter `checkSession`, `listReceipts`, and `getReceipt`
   - normalizer and fixtures
   - backfill pacing (5.4)

   *Owner:* confirm the first live backfill.
5. **Target save plan, server** (after 1). Section 6.3, with tests.
6. **Target saving, extension** (after 4 and 5).
   - `listOffers`, `capacity`, `clip`, and `unclip`
   - applying the plan (5.3) and the reserve setting

   *Owner:* confirm the save and the unsave on the live account. The capture didn't see the
   save request itself, and DELETE was never called.
7. **Lunardi's** (after 1 and 2).
   - adapter for offers, clipping, and receipts, plus normalizers and fixtures
   - *Owner:* sign in on appcard.com at first run. Record:
     - the receipt-list request
     - whether receipt JSON carries UPCs
     - how long the session lasts
8. **MCP sidecar** (after 1). `vendor` on every tool, per-store descriptions, and tests.
9. **Docs and end-to-end** (last).
   - `docs/extension-install.md` (per-store sign-in, labels)
   - `docs/end-to-end.md` (a v2 pass)
   - `docs/api.md` and `docs/mcp-setup.md`
   - `README.md`

## 9. Later stores

- **CVS** (*owner's decision*: later). It has clippable "Send to card" ExtraCare coupons with no
  known cap, and in-store history once the card is linked to a cvs.com account. The site accepts
  only its own page's requests, so the adapter would press its buttons (as CouponSweep does).
  That's slower and more fragile than Target or AppCard. Capture first, as v1 and v2 did.
- **Walmart.** The household orders delivery and curbside pickup through a Walmart+ account
  about monthly. Walmart has no clip-to-card coupons, but it does have "Walmart Cash" offers,
  which CouponSweep adds by pressing the site's buttons. A full run there takes about half an
  hour. Same caveats as CVS; capture first.
- **Walgreens** works the same way as CVS, with a reported 200-coupon cap. Not planned.
- **Other Albertsons banners:** unchanged from v1.
- **Considered and dropped** (section 2): Ace, Whole Foods, Costco, Michaels, Hobby Lobby, TJ
  Maxx, and HomeGoods.

## 10. Left to the builder

- the exact match heuristics for Target brand coupons and AppCard name-only lines
- the swap margin
- the order of vendors within a run
- whether Target's online orders get line prices (their detail call wasn't captured)
- the Lunardi's session approach after measuring it (5.5)
- column names and the shape of the table rebuild in the migration
