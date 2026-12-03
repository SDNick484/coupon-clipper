# End-to-end check

A numbered check you run once, by hand, after the server is deployed ([`deploy.md`](deploy.md))
and the extension is installed ([`extension-install.md`](extension-install.md)). It confirms the
whole path works: Safeway to the extension to the server to Claude, and that clips really land on
safeway.com.

It also settles five things that no earlier change could test, because none of the code was ever
run against the live site. Each is marked **Settles**. For each, the check says what a good
result looks like, what to capture if it is not, and where in the code the answer would change
something.

The five open questions:

1. The real field names in the receipt list and receipt detail responses. Settled by a capture
   on 2026-12-02 ([`safeway-api.md`](safeway-api.md) "Receipts"); step 7 now only confirms the
   sync, the purchase time zone, and the tax.
2. Whether the site headers are captured, and whether the session tab on the coupons page works
   (steps 8 and 11).
3. How Safeway reports an offer that is already clipped. Settled by a capture on 2026-12-02
   (`EMJOC4007E`, [`safeway-api.md`](safeway-api.md) "Clip"); step 4 now only confirms it.
4. What a bot challenge or a signed-out session looks like to the extension (steps 12 and 13).
5. Whether price-type offers (`PD` and `BASE`) tie to the product names on your receipts
   (step 14).

Plan on an hour: the first run clips every unclipped offer at a gentle pace and takes roughly 15
to 20 minutes on its own.

## 0. Ground rules for captures

Some steps ask you to look at real responses in Chrome's DevTools. They hold your Club Card
number, session token, receipts, and store. **None of it ever goes into this repo, an issue, a
pull request, or a chat.**

- **Where captures go.** A folder outside any git checkout, readable only by you.
  - Gentoo: `mkdir -m 700 ~/coupon-captures`
  - Windows 11: in File Explorer, click **This PC**, **Local Disk (C:)**, **Users**, then your
    user name, right-click an empty spot, **New**, **Folder**, name it `coupon-captures`.
  - Note that `.gitignore` covers only `*.csv`. A `.json` or `.txt` capture inside the checkout
    is **not** ignored. Run `git status` in the checkout at the end and expect it clean.
- **How to save a response.** DevTools, **Network** tab, right-click the request, **Copy**,
  **Copy response**, paste into a new file in the captures folder (Notepad on Windows: **File**,
  **Save as**, set **Save as type** to **All files**, name it `receipts-list.json`). Do not use
  **Copy as cURL** or **Copy as fetch**: those include your session token.
- **Share shapes, not values.** A shape is the same JSON with every value replaced by its type.
  It is enough to fix a field name. Make one with `jq` (the Gentoo box, or on Windows the
  Gentoo WSL2 terminal, where the folder is `/mnt/c/Users/<your user name>/coupon-captures/`):

  ```sh
  jq 'def shape: if type=="array" then (if length>0 then [.[0]|shape] else [] end)
        elif type=="object" then with_entries(.value|=shape) else type end; shape' \
    ~/coupon-captures/receipts-list.json
  ```

  Read the result before sharing it. If any key is itself an ID (an object keyed by receipt or
  offer IDs), replace those keys with `<id>`. Check a file you intend to share with
  `grep -nE '[0-9]{6,}' file`: it should print nothing.
- **Read the extension's secrets only by name.** The site headers are API credentials. Print the
  header names, never the values, as shown in step 8.
- **Never use real values in a bug report.** Write `9999` for a store, `1000001` for an offer,
  `aaaa00000000000000000101` for a receipt, `<club card>` for the loyalty number.

## 1. Prepare the server

On the app host:

1. Take a copy of the database so the first run can be undone ([`deploy.md`](deploy.md)
   section 5). Keep it until step 17.
2. If you have the purchase-history CSV export, import it now ([`deploy.md`](deploy.md)
   section 1). Then run:
   ```sh
   sqlite3 -readonly /var/lib/coupon-clipper/coupon-clipper.db \
     "select source, count(*), min(purchase_date), max(purchase_date) from receipts group by source;"
   ```
   If the command is missing, `apk add --no-cache sqlite`. Expected: one row, `csv`, with a count
   and date range matching your export. Write down the newest date: the first run should only
   add receipts newer than it. (If you have no export, skip this and expect every receipt from the
   last 12 months to arrive in the first run.)

The numbers here are what step 7 compares against.

## 2. The server answers on the LAN

From the machine that has Chrome, open `http://192.0.2.10:8790/` (your app host and port) in a
tab. You should see the status page: a freshness warning that there has been no run yet, and
empty or near-empty lists. If you get JSON with `401`, `403`, or a connection error, fix that
first ([`deploy.md`](deploy.md) section 1).

## 3. Configure the extension for a first run

Open the extension's **Options**. Fill in the server URL, a machine label, and the token if you
use the public address ([`extension-install.md`](extension-install.md) section 3). Click
**Save**, then **Allow** when Chrome asks to reach the server.

**Untick "Run automatically" for now.** The first automatic run fires about 5 minutes after the
extension is installed. You want the first run to happen when you are ready, with DevTools open.
You will tick it again in step 16. **Run now** works either way.

Click the extension icon. Expect: **Last good run: never**, **Safeway: unknown**, **Server: not
contacted yet**.

## 4. Prepare Safeway, and confirm the "already clipped" response

How Safeway answers a clip for an offer that is already clipped was captured on 2026-12-02:
HTTP 200, each item with `status` 0, `errorCd` and `faultCode.code` `EMJOC4007E`, and the message
`Duplicate, item already clipped` ([`safeway-api.md`](safeway-api.md) "Clip"). The extension
counts that as a success. This step is now a quick confirmation that it has not changed.

In the same Chrome:

1. Close every safeway.com tab. Open a new tab at
   `https://www.safeway.com/loyalty/coupons-deals` (the old `/foru/coupons-deals.html` redirects
   there) and sign in if asked. Wait for the offers to appear.
2. Press **F12** to open DevTools, click the **Network** tab, tick **Preserve log**, and type
   `clip` in the filter box. Press Ctrl+R to reload the page, so that the page's own traffic is
   made while the extension is already listening. This matters for step 8.
3. In the page, click **Clip** on one offer you would use anyway. A request named `clip` appears
   in the list (a `POST`, its URL contains `/abs/pub/web/j4u/api/offers/clip`). Its **Response**
   should be HTTP 200 with each entry in `items` having `status` of `1`.
4. Optional: right-click the same request and choose **Replay XHR** (newer Chrome calls it
   **Resend**). This clips the same offer a second time, one extra call, once. Do not use
   **Copy as fetch** instead: that copy carries your token. Open the new request's
   **Response** and check that `items[0].errorCd` is still `EMJOC4007E`. If it is something
   else, record the code and the message (not the IDs): that is a change to
   `ALREADY_CLIPPED_CODE` in `extension/vendors/safeway-normalize.js`. Until then the extension
   still accepts a message saying "already clipped", so a changed code with the same words is
   harmless.

Leave this tab open, on the coupons page. The run will use it.

## 5. Run now

1. Click the extension icon, then **Run now**. The popup shows **Running since** a time.
2. In the DevTools Network tab (clear the filter box, or type `/instore|companiongalleryoffer|clip/`),
   watch the calls the extension makes in this tab, in this order:
   1. `instore` once, the receipt list (a `POST`);
   2. `instore` again for each new receipt, 0.3 to 0.8 seconds apart (a `POST` each);
   3. `companiongalleryoffer` once, the offer gallery (a `GET`);
   4. `clip` for each unclipped offer, 0.3 to 0.8 seconds apart, with a pause of 15 to 25 seconds
      after every 12.
3. Keep Chrome open and the computer awake. A run with about 400 offers takes roughly 15 to 20
   minutes, mostly in the long pauses. Do not click around in that tab, and do not start another
   run.

The extension does these calls inside the page, using the page's own cookies. It uses your open
tab and leaves it open, but it first **reloads** that tab (without bringing it to the front), so
you will see the page reload and the offers load again in the Network tab before the calls above
start. If the open tab is on another safeway.com page, it is sent to the coupons page instead.

A side effect to expect: the clip request sends both `C` (clip) and `L` (add to the shopping
list), as the site does, because Safeway refuses a clip without the `L` item. So the offers also
land on your Safeway shopping list ([`safeway-api.md`](safeway-api.md) "Clip").

If the run stops early, the next **Run now** continues: it only clips offers that are still
unclipped.

## 6. Read the result in the popup

You can open the popup during the run. While **Running since** shows, it updates live after each
step and each batch of 12 clips: **Server** and **Safeway** fill in, and **Offers seen**, **Clipped**,
and **Clip failures** show the run's counts so far. When the run ends, a good result:

| Field | Good |
|---|---|
| Last run | `ok`, or `clip_errors` if a few clips failed (both count as a good run, so **Last good run** is now) |
| Safeway | `signed in` |
| Server | `reachable` |
| New receipts | the number from step 1's date range (a handful if you imported the CSV) |
| Offers seen | the size of the gallery, around 400 (it was 397 when the API was captured) |
| Clipped | close to the number of offers seen, minus any you clipped yourself |
| Clip failures | absent or a small number |
| Last errors | empty |

The toolbar icon has no badge on `ok`, `!` when signed out, and `ERR` for `failed` or
`clip_errors`.

What each problem looks like:

| Popup shows | It means | Go to |
|---|---|---|
| `receipts: listing receipts failed: unrecognized receipt list response`, or `receipts: receipt list entry N: ...`, or `receipts: receipt <id>: ... unrecognized receipt detail response` or `... no line items ...`, or `... line N: missing or invalid id (UPC)` | The receipt response no longer has the captured shape | Step 7 |
| `receipts: listing receipts failed: could not find the loyalty number in the page` | The scan of the page's session storage for the Club Card number found nothing | Step 7, "no loyalty number" |
| `offers: listing offers failed: Safeway's site headers were not seen ...` | The header capture did not work | Step 8 |
| `offers: listing offers failed: could not find the store in the page` | `abJ4uCoupons` was not in local storage. It is missing on the purchases page. A reused tab on another page is now sent to the coupons page first, so this should not happen | Open the coupons page in that tab, wait for the offers to appear, **Run now** again. Record that it happened, because the tab handling in step 11 should have prevented it. |
| `clip: offer <id>: HTTP 4xx` repeated, then `stopped clipping after 5 failures in a row (possible cap or throttling)` | A clip cap or throttle, or a bad request | Record the HTTP status and message of the first failure, and how many clips succeeded first. That is the cap question the design left open. |
| `clip: ... possibly a challenge; not answered` | Safeway served a page instead of JSON | Step 13 |
| `session: signed out of safeway.com`, `!` badge | No `SWY_SHOP_TOKEN` in the page (or it has expired) | Step 12 |
| `Server: server unreachable` and `Queued` greater than 0 | The server is down or the address is wrong; clipping still happened and the events are queued | Fix the address ([`deploy.md`](deploy.md) section 4), **Run now** again |

## 7. Receipts synced (field names settled by capture)

The receipt response shapes were captured from the live site on 2026-12-02 and are recorded in
[`safeway-api.md`](safeway-api.md) "Receipts". The extension reads those names directly, so this
step only confirms the sync, and checks the two things the masked capture could not show: the
time zone of `posDateTime`, and the tax field.

**Did receipts sync?** Any of these:

- The popup shows **New receipts** greater than 0 and no `receipts:` lines under **Last errors**.
- On the app host or any LAN machine:
  ```sh
  curl -s 'http://192.0.2.10:8790/api/v1/known-receipts?vendor=safeway' | jq '.receipt_ids | length'
  ```
  Expect about 12 months of receipts. Each ID is 24 hex characters, like the `_id` in the
  purchases page's address (`/order-account/orders/instore/<_id>`).
- On the app host:
  ```sh
  sqlite3 -readonly /var/lib/coupon-clipper/coupon-clipper.db \
    "select source, count(*), max(purchase_date) from receipts group by source;"
  ```
  Expect an `extension` row, with a newest date close to your last shopping trip.

**What a good receipt looks like on the server.** Spot-check one against the same receipt on
the purchases page (`https://www.safeway.com/order-account/orders`):

```sh
sqlite3 -readonly /var/lib/coupon-clipper/coupon-clipper.db \
  "select r.purchase_date, r.purchase_time, r.store_id, r.item_count, r.final_total_cents,
          r.tax_cents, r.basket_discount_cents,
          (select count(*) from line_items l where l.receipt_id = r.id) as lines
   from receipts r where r.source = 'extension' order by r.purchase_date desc limit 3;"
```

- `purchase_date` and `purchase_time` should be the date and time the purchases page shows. The
  extension takes them from the page's own display strings (`dateString`, `timeString`). If they
  are off by some hours, or an evening trip shows the next day, record by how many hours.
- `tax_cents` should be the receipt's tax, in cents. It comes from `tax.amount`. If it is empty
  on every row, or 100 times too small or too large, record that: the other candidate is the
  integer `taxAmount`.
- `item_count` and `lines` should be about equal, and `final_total_cents` should match the
  receipt.
- `basket_discount_cents` is empty (NULL) on a receipt without a basket discount. That is
  expected.

**If it did not work**, the popup's **Last errors** names the problem, for example
`receipts: listing receipts failed: unrecognized receipt list response` or
`receipts: receipt <id>: line N: missing or invalid id (UPC)`. That means the site changed the
shape since the capture. Copy the error text, and make shapes (step 0) of one list response and
one detail response: in the tab's DevTools, Network, filter `instore`. The list's request payload
has `client-section` in it, the detail's has `id`. Do **not** copy the request payload: it holds
your Club Card number and token. Copy only the **Response**. The fix is a change to
`extension/vendors/safeway-normalize.js`, its fixtures, and `safeway-api.md`, in its own issue.

**No loyalty number.** The capture found the Club Card number in session storage under
`com.adobe.reactor.dataElements.user: clubCardNumber`, which the extension's scan (keys whose
name contains "club card" or "loyalty") finds. If the popup still says
`could not find the loyalty number in the page`, check in DevTools, **Application**, **Session
storage**, `https://www.safeway.com`, whether that key exists, and write down the **names** of
keys that look related. Do not copy their values.

**Receipt IDs against the CSV (only if you imported one).** The CSV export's `receipt_id` and the
site's `_id` have the same 24-hex form, so the import and the extension should name a receipt the
same way. Confirm it, because a mismatch stores every receipt twice and doubles your purchase
counts. On the app host:

```sh
sqlite3 -readonly /var/lib/coupon-clipper/coupon-clipper.db \
  "select e.vendor_receipt_id, c.vendor_receipt_id, e.purchase_date
   from receipts e join receipts c
     on c.source = 'csv' and e.source = 'extension'
    and c.purchase_date = e.purchase_date and c.purchase_time = e.purchase_time
    and c.final_total_cents = e.final_total_cents
   limit 5;"
```

Expect no rows. If there are rows, the two sources name the same receipt differently. **Do not
run again.** Stop the service and put back the copy from step 1 ([`deploy.md`](deploy.md)
section 5), and report the two ID formats (their length and whether they are digits or letters,
not the values).

## 8. Settles 2a: the site headers

Safeway's offer and clip calls need an API key, a client ID, and a client secret that are the
same for everyone and ship in the site's JavaScript. They are not in the repo. The extension
sees them by observing the page's own requests (`chrome.webRequest`, observe only) and keeps them
in memory.

**Did the capture work?** The run's `companiongalleryoffer` and `clip` calls succeeded (the
popup showed offers and clips). That is sufficient. To look directly:

1. Open `chrome://extensions`, find **Coupon Clipper**, and click **service worker** (under
   "Inspect views"). A DevTools window opens on the extension's background page.
2. In its **Console**, run:
   ```js
   Object.keys((await chrome.storage.session.get('safewaySiteHeaders')).safewaySiteHeaders ?? {})
   ```
   Expect at least `X-SWY_API_KEY`, `X-IBM-Client-Id`, and `X-IBM-Client-Secret`, and usually
   `X-SWY_VERSION` and `X-SWY_BANNER`. An empty list means nothing was captured. **Do not print
   the values**, and do not paste this window's contents anywhere.

**If it did not work** (the popup says the site headers were not seen, and the empty list agrees):

1. Remember the cause that was most likely before the extension started reloading a reused tab:
   the coupons page was loaded **before** the extension was listening. The run now reloads an
   open safeway.com tab itself, so if this still happens, record it. Reload the page by hand, then
   **Run now**.
2. If it still fails: in the tab's DevTools, Network, find the page's own `companiongalleryoffer`
   request, click it, and under **Request Headers** read the **names** of the headers (not
   the values). Record whether `X-SWY_API_KEY`, `X-IBM-Client-Id`, and `X-IBM-Client-Secret`
   are there, in what spelling, and the full URL path (without the query string) of the
   request. The extension only listens to `https://www.safeway.com/abs/pub/*`. A different path
   or different header names means a change in `extension/lib/site-headers.js`.

## 9. Confirm the clips on safeway.com

This is the real test.

1. In the tab, press Ctrl+R to reload the coupons page. Wait for the offers to appear.
2. Offers that were unclipped now show as clipped. Spot-check five or more, including at least
   one of each kind if you can tell them apart: a manufacturer coupon, a store coupon, and a
   personalized deal.
3. Find your Safeway shopping list on the site (it is under your account, as "My List" or the
   list icon). The clipped offers are on it too, because Safeway requires the `L` item with every clip.
4. Compare the counts. The popup's **Clipped** should be close to the number the site now shows
   as clipped, and the server agrees:
   ```sh
   curl -s 'http://192.0.2.10:8790/api/v1/clips?days=1' | jq '.counts, .runs[0]'
   ```
   `counts.clipped` is the number of offers the server recorded as clipped, and `runs[0]`
   repeats the run's counts (`offers_seen`, `offers_clipped`, `clip_failures`, `prices_observed`).

If the site shows fewer clipped than the popup, record the difference. The extension counts a
clip as done when every item in the response has `status` 1, so a gap would mean the response
means something other than what is documented.

## 10. The second run is quiet

Run again with **no** Safeway tab open, which also checks step 11. First close the
`safeway.com` tab (and DevTools with it), then click the extension icon and **Run now**.

Expected, since everything is already done:

- **New receipts: 0** this run.
- **Offers seen** about the same as before. **Clipped: 0**: the gallery now says every offer
  is clipped, so there is nothing to try.
- **Last run: `ok`**, and **Last good run** is now.
- No `clip` lines under **Last errors**. If there are some, copy the **exact** message: those are
  offers the site still lists as unclipped, and what it said when the extension tried. An
  `EMJOC4007E` answer is counted as already clipped, not listed here, so anything listed is a
  different refusal.
- The receipts table has the same number of rows as before the second run:
  ```sh
  sqlite3 -readonly /var/lib/coupon-clipper/coupon-clipper.db "select count(*) from receipts;"
  ```

## 11. Settles 2b: the session tab

During step 10 the extension had no tab to use, so it had to open one. While the run is going:

1. A new tab appears at the end of the tab strip, in the background. It does **not** take focus
   and no window comes to the front. If it does either, that is a defect: record it.
2. Check which page it opened. Open the service worker DevTools as in step 8, and in the Console:
   ```js
   (await chrome.tabs.query({url: 'https://www.safeway.com/*'})).map(t => t.url)
   ```
   Expect `https://www.safeway.com/loyalty/coupons-deals`.
3. The tab closes itself when the run ends. A tab the run opened is always closed afterwards.

Then test the other half, a tab you already have open. Open
`https://www.safeway.com/loyalty/coupons-deals` in a tab, switch to a different tab, and click
**Run now**. Expect:

1. The safeway.com tab reloads in the background (watch its spinner or its tab title), and
   it does **not** take focus. Your current tab stays in front. If it comes to the front, that is a
   defect: record it.
2. The run uses it after the reload and **leaves it open** when it ends.
3. Repeat with that tab on another safeway.com page (for example the purchases page, under
   your account). Expect it to be sent to the coupons page instead of just reloaded, again
   without taking focus, and the run should not report that it could not find the store.

This second run is also the test of whether a fresh tab, given about 4 seconds to settle, has what
the run needs: the session token global, the store in local storage, and (for the headers) a first
offer call from the page. If the run reports **signed out**, the site headers were not seen, or
no store, although you are signed in, record which, and how long the page took to show offers
(the settle time is `SESSION_SETTLE_MS` and the header wait is `SITE_HEADERS_WAIT_MS`, both in
`extension/lib/constants.js`).

## 12. Settles 4a: what a signed-out session looks like

Do this only after the earlier steps passed. It signs you out of Safeway and back in.

1. Open `https://www.safeway.com`, and sign out using the site's own menu.
2. The capture already settled where the token lives: it is not a readable cookie, but the
   page's global `window.AB.userInfo.SWY_SHOP_TOKEN` (see [`safeway-api.md`](safeway-api.md)
   "Session and auth"), which the extension reads from inside the page. What is still unknown is
   what a **signed-out** page has there. In DevTools on that tab, **Console**, run this, which
   prints only whether a token is there and when it expires, never the token:
   ```js
   (() => { const t = window.AB?.userInfo?.SWY_SHOP_TOKEN;
     if (!t) return 'no token';
     try { return 'token, exp ' + new Date(JSON.parse(atob(t.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))).exp * 1000).toISOString(); }
     catch { return 'token, not a JWT'; } })()
   ```
   Record the result. `no token` is what the extension needs. If it prints a token with a
   future expiry while signed out (a guest token), the extension would think it is signed in, and
   the receipt calls would fail instead: record it, because that is a code change.
3. Sign in again, and run the same line. Expect `token, exp ...` with a time in the future.
4. Sign out again, close that tab, and click **Run now**.

Expected, because the session step is the first thing a run does and a signed-out result ends
the run before any Safeway data call:

- The popup shows **Safeway: signed out: sign in on safeway.com**, the toolbar icon shows `!`,
  and **Last errors** lists `session: signed out of safeway.com`.
- **Last run** is `signed_out`, and the server was told: the run appears in
  `curl -s 'http://192.0.2.10:8790/api/v1/clips?days=1' | jq '.runs[0].status'` as
  `"signed_out"`, and the status page's freshness warnings mention it.
- The extension did not sign in, type anything, or click anything. If it opened a tab, that
  tab shows Safeway's sign-in page and nothing else happened in it.

Then sign in to Safeway again yourself, and click **Run now** once more: expect `ok`.

A second thing to record: the extension reloads an existing safeway.com tab before using it, so a
stale token in an old tab should not matter. Leave a safeway.com tab open for over an hour (the
access token lasts about 45 minutes), then click **Run now**. If the popup still says signed out
while you are still signed in, the reload did not refresh the token. Record that, and how long
the tab had been open.

## 13. Settles 4b: what a challenge looks like

You cannot make a bot challenge happen, and you should not try. If one ever appears, this is what
the extension does, so you can tell it apart from a real failure.

A challenge reaches the extension as a response that is HTML where JSON was expected. The
extension reports it, never answers it, and never retries it:

- In the popup, **Last errors** shows lines like
  `receipts: receipt aaaa00000000000000000101: HTTP 200 (not JSON, possibly a challenge; not answered)`, or
  `offers: listing offers failed: HTTP 403 (not JSON, possibly a challenge; not answered)`,
  or `clip: offer 1000001: HTTP 200 (not JSON, ...)`. The status after the words HTTP may be 200
  or an error.
- **Clipping stops at once** on the first challenge, followed by
  `clip: stopped clipping: the page needs attention (see the error before this one)`. So does a
  `401`.
- **Receipt sync stops the whole run at once** too. A challenge on the receipt list, or on any
  receipt detail call, ends the run after that one call, followed by
  `receipts: ...: stopping the run, the page needs attention (a challenge is never answered)`.
  Receipts fetched before it are still sent to the server. The offers and clip steps do not run.
  The run's status is `failed`.
- An ordinary failure on a receipt detail call (a 429 or 500, say) is not a challenge: those
  still count, and 5 in a row end the receipt step. The later steps are still tried.
- A challenge on the offer listing fails the offers step once, and that skips clipping because
  there is no offer list.
- The tab shows the challenge page. Nothing in the extension clicks, types, or solves it.

If this happens: **do not click Run now again.** In that tab, deal with the page yourself, the way
you would as a visitor. If it asks you to prove you are human, do that by hand, or wait a few
hours, and let the next run try. Record the date and time, which call it was, the HTTP status, and
what the page said (a title or a sentence, no account details). If it recurs, the pacing
(`extension/lib/constants.js`) is the thing to slow down.

Every step now stops on the first challenge, as the design says. Record whether you ever see
this, and the count of challenged calls (it should be one).

## 14. Settles 5: do price offers tie to receipt products?

Price-type offers (Safeway `PD` programs, usually `BASE`) say a price like `$7.89 Each` and name
no UPC. The server decides which product on your receipts such an offer is for, and records it as
a price observation, only when it can be sure ([`api.md`](api.md) "Price-type offers become price
observations"): the offer's name and a product's name must use the same significant words (at
least two), or the offer must name a product's brand and two of its words. A looser match is
left out on purpose.

**How to see the result.** The run record carries the count:

```sh
curl -s 'http://192.0.2.10:8790/api/v1/clips?days=1' | jq '[.runs[] | {started_at, status, prices_observed}]'
```

`prices_observed` is the number of price rows the first run's snapshot wrote. The popup does not
show it. Then see which products they were:

```sh
sqlite3 -readonly /var/lib/coupon-clipper/coupon-clipper.db \
  "select o.name as offer, o.value_text, p.name as product, pr.sale_price_cents
   from prices pr join offers o on o.id = pr.offer_id join products p on p.id = pr.product_id
   where pr.source = 'offer' order by pr.observed_at desc limit 20;"
```

**What to conclude.**

- **Greater than 0, and each offer and product named are the same item**: it works. Done.
- **Greater than 0, but some pairs are not the same item** (the wrong size or flavor): record the
  pairs by describing them. That is a worse outcome than 0, because it hangs a sale price on the
  wrong item.
- **0**: that is not yet a failure. It needs receipts in the database (step 7) and price-type
  offers in the gallery. Check both:
  ```sh
  sqlite3 -readonly /var/lib/coupon-clipper/coupon-clipper.db \
    "select count(*) from offers where status != 'expired' and (program = 'PD' or promo_type = 'BASE');
     select name, value_text, regular_price_cents from offers
      where status != 'expired' and (program = 'PD' or promo_type = 'BASE') limit 15;"
  ```
  There were 30 `PD` offers when the API was captured. Read the 15 names beside your products
  (`select name from products where is_non_product = 0 and name like '%cola%';`, with a word of
  your own). If the same items appear in both lists with different wording (for example one is
  abbreviated on receipts, or lacks the brand), the tie rule is too strict for your receipts:
  record three examples of an offer name beside the receipt name for the same item. That tells
  the maintainer what to loosen, if anything. If the offers are for items you never bought,
  0 is the right answer.
- The rows are written at most once per product and offer per UTC day, so a second run today adds
  none. A change of day, or a change of price, adds one.

## 15. Server side: the status page

Open `http://192.0.2.10:8790/` again. Expect: no freshness warning (or only the ones you can
explain), the clipped and available counts, deals with reasons, basket offers if any, and the
last runs listed with their machine label. Deals depend on purchase history: with no CSV import
and one run of receipts, there may be few.

## 16. Ask Claude

Skip if you have not set up the sidecar ([`mcp-setup.md`](mcp-setup.md)).

In Claude, ask: **"Anything good at the store this week?"** Expect a short answer that:

- leads with any warning if data is stale or Safeway signed out (it should not, after step 12's
  last run), and
- names two to five deals with the price you usually pay and how often you buy the item, and any
  basket offers.

Then ask **"What did you clip this week?"** and **"How often do I buy <something from your
receipts>?"**. The first should match the popup's clipped count and the last runs; the second
should match the receipts on the server.

If a tool is missing or answers with an error, the sidecar's log is
`/var/log/coupon-clipper-mcp.log` on the app host.

Now tick **Run automatically** again in the extension's Options, **Save**, and **Allow** if asked.
From here, runs happen on their own, about every 6 hours while Chrome is open.

## 17. Clean up, and what to hand back

- In the captures folder, delete anything you will not need (the receipt files, any saved
  responses) once you have the shapes. They contain your data.
- In the checkout, `git status` should be clean.
- Delete the database copy from step 1 when you are satisfied, or keep it for a week.

Write the answers down in one place (a new `Prompt:` issue is fine), using this list, with shapes
and made-up values only:

| # | Question | Answer to record |
|---|---|---|
| 1 | Receipts | Did receipts sync? Do the purchase date and time match the purchases page? Is `tax_cents` right? Do the CSV and extension receipt IDs agree? If not synced, the popup error text and the shapes. |
| 2a | Site headers | Were the three header names seen? On which request path? Did a page loaded before the extension need a reload? |
| 2b | Session tab | Did the run open `/loyalty/coupons-deals` in the background without taking focus, and close it? Was the settle time enough? |
| 3 | Already clipped | Only if step 4's optional resend showed a code other than `EMJOC4007E`: the code and the message. |
| 4a | Signed out | Does a signed-out page have a `SWY_SHOP_TOKEN` (the step 12 console line)? Did the run report signed out? Did an hours-old tab read as signed out? |
| 4b | Challenge | Did one ever appear? Which call, what status, what the page said. |
| 5 | Price offers | `prices_observed`, and whether the pairs were right. Three offer and receipt name pairs if it was 0. |
| - | Clip cap or throttle | How many clips before the first failure, and the status and message. |
| - | Run time | How long the first run took. |

When the answers change the code or the notes, the places are: the receipt field names in
`extension/vendors/safeway-normalize.js` and the token lookup in `extension/vendors/safeway.js`;
`ALREADY_CLIPPED` in the same normalizer; `extension/lib/site-headers.js`; and
`docs/safeway-api.md`, which records the receipt response shapes (placeholders only).

## If you need to undo the first run

Stop the service, put the step 1 copy back over the database, and start it again
([`deploy.md`](deploy.md) section 5). The clips are on Safeway and stay: there is no un-clip in
this project. Remove the extension on `chrome://extensions` to stop further runs, and untick
**Run automatically** if you only want to pause them.
