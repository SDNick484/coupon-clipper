# Installing the Chrome extension

The extension is not in the Chrome Web Store. You load the `extension/` folder of this repo
straight into Chrome ("Load unpacked"), and Chrome keeps reading it from where it is. There is no
build step and nothing to install first.

Two things to know before you start:

- **Do not move or delete the folder afterwards.** Chrome does not copy it. If the folder goes,
  the extension breaks the next time Chrome starts.
- **Use a normal Chrome window, not Incognito.** Extensions do not run in Incognito unless you
  allow that, and the extension needs your normal signed-in sessions at each store.

The extension covers three stores: Safeway, Target, and Lunardi's (AppCard). Safeway is on from
the start. Target and Lunardi's start **off**, and you turn each one on after signing in to it
(sections 3 and 4). Nothing about a store is needed until you do.

You need Chrome 116 or newer (the manifest says so). Check at `chrome://version`. Chromium works
the same way.

Before you load it, deploy the server ([`deploy.md`](deploy.md)) so there is an address to put in
the options. The extension still loads without one, and its popup then says "Set the server URL
and machine label in options".

## 1. Get the folder

### Gentoo (Chrome or Chromium on Xorg)

Put a clone somewhere permanent, for example under `~/src`:

```sh
mkdir -p ~/src && cd ~/src
git clone https://github.com/SDNick484/coupon-clipper.git
```

The folder to load is `~/src/coupon-clipper/extension`. It is the one that contains
`manifest.json`.

To update later: `git -C ~/src/coupon-clipper pull`, then press the reload button on the
extension's card (step 2).

### Windows 11

You do not need git. In Chrome:

1. Go to `https://github.com/SDNick484/coupon-clipper`.
2. Click the green **Code** button, then **Download ZIP**. Chrome saves `coupon-clipper-main.zip`
   in your Downloads folder.
3. Open **File Explorer** (the folder icon on the taskbar), click **Downloads** in the left
   pane, and right-click `coupon-clipper-main.zip`, then choose **Extract All...**.
4. In the box that opens, click **Browse...**. In the left pane click **This PC**, then
   **Local Disk (C:)**. Click **New folder**, name it `CouponClipper`, select it, and click
   **Select Folder**. The path box now reads `C:\CouponClipper`. Click **Extract**.
5. The folder to load is now `C:\CouponClipper\coupon-clipper-main\extension`. Open it in File
   Explorer and check that you can see `manifest.json` in it. If you only see another folder
   called `extension`, go one level further in. Chrome needs the folder that holds
   `manifest.json` itself.

Why `C:\CouponClipper` and not Documents or Desktop: Windows 11 can silently move those into
OneDrive, and a folder that OneDrive syncs or offloads can disappear from under Chrome.

Do not load it from the Gentoo WSL2 filesystem (`\\wsl$\...`) either. Windows Chrome does not
read that reliably.

To update later: download the ZIP again, extract it to the same `C:\CouponClipper` location and
choose **Replace the files in the destination** when asked, then press the reload button on the
extension's card (step 2).

## 2. Load it into Chrome

The same on both systems.

1. Click the address bar, type `chrome://extensions`, and press Enter.
2. Turn on **Developer mode**: the toggle at the top right of the page.
3. A row of buttons appears at the top left. Click **Load unpacked**.
4. In the file picker, choose the folder from step 1 (the one that holds `manifest.json`):
   - Gentoo: `~/src/coupon-clipper/extension`. In a GTK picker, press Ctrl+L to type the path.
   - Windows: `C:\CouponClipper\coupon-clipper-main\extension`. Click the folder once so it is
     highlighted, then click **Select Folder**.
5. A card named **Coupon Clipper** (version 0.1.0) appears. Chrome lists its permissions as
   "read and change your data on" five sites and nothing else at this point: `www.safeway.com`,
   `www.target.com`, `api.target.com`, `redsky.target.com`, and `appcard.com`. They are the three
   stores' own hosts. The extension only uses a store's host once you turn that store on.

If the card has a red **Errors** button, click it and keep the text: it is the thing to report.
A card that says "Manifest file is missing or unreadable" means you picked the wrong folder:
go one level in or out until you are on the folder that holds `manifest.json`.

Pin the icon so you can find the popup: click the puzzle-piece icon at the top right of Chrome,
then the pin next to **Coupon Clipper**.

To reload after an update: on `chrome://extensions`, click the circular arrow on the card.

## 3. Set the options

Click the Coupon Clipper icon, then **Options** (or, on `chrome://extensions`, **Details** and
then **Extension options**). The options page opens in a tab.

| Field | What to enter |
|---|---|
| Server URL | The address of the server. At home, the app host's LAN address and port, for example `http://192.0.2.10:8790`. Away from home, or if you want one setting that works everywhere, the public hostname, for example `https://app.example.com`. See [`deploy.md`](deploy.md) section 4 for which to use. No path, no trailing slash, no credentials in the URL. |
| Machine label | A short name for this browser, for example `laptop` or `desktop`. Use a different label on each machine you install on. Letters, digits, spaces, dots, dashes, and underscores. |
| Access service token client ID and secret | Leave empty on the LAN. Fill in both, or neither, for the public hostname. See [`deploy.md`](deploy.md) section 3. |
| Run automatically | Ticked for normal use. Unticked, only the popup's **Run now** button starts a run. [`end-to-end.md`](end-to-end.md) has you untick it for the first run and tick it again afterwards. |

Click **Save**. **Chrome then asks for permission to reach the server** ("Allow Coupon Clipper
to read and change your data on ..." for your server's address). Click **Allow**. The manifest
cannot name your server ahead of time, so this prompt is how the extension gets access to it,
and it only appears in response to the click on Save.

- The status line under the buttons then says **Saved.** If it says "Saved, but the browser did
  not grant access to the server, so runs cannot reach it", you dismissed the prompt: click
  **Save** again and click **Allow**.
- The secret is never shown again after saving. To keep the stored one, leave the field empty
  and Save. **Clear token** removes both halves.
- Settings live in this browser only (`chrome.storage.local`), never in Chrome Sync, so repeat
  the options on each machine.

### The Stores section

Below the fields above, the options page has one block per store, in run order: Safeway,
Target, and Lunardi's. Each block has:

| Field | What to enter |
|---|---|
| **Run at *store*** (the switch) | Safeway starts on. Target and Lunardi's start **off**. Turn a store on only after you have signed in to it (section 4), and **only in one browser**. The server remembers the first account it sees at a store (see "One machine per store" below). |
| Account label | A short note for which account this is. Optional. Up to 60 characters; the extension refuses an `@`, seven or more digits in a row, and control characters. |
| Reserve slots (Target only) | Whole number from 0 to 1000, default 5. See "Target's reserve slots" below. |

**Use a generic account label, such as `main account` or `Circle account`. Never a username, an
email address, a name, or a phone number.** The label is sent to your server with every run, and
the assistant reads it back: it names the account when it talks about a store's deals ("on the
main account"). Leave it empty if you do not need to tell accounts apart. A store you turn off
stops running and drops off the popup; its history on the server stays.

Click **Save** after changing the switches. Chrome does not ask for anything more: the store
hosts are already in the permissions from section 2.

### One machine per store

Turn each store on in **one** browser only. Two safeguards back this up:

- **The run lease.** One machine runs a given store at a time. If a second machine's run finds
  the first one's lease, that store is skipped, and the popup says which machine holds it.
- **An account fingerprint.** For Target and Lunardi's the extension reads the account's own
  stable ID inside the store's page, hashes it with a secret salt from your server (HMAC-SHA-256),
  and sends only the digest. The server pins the first digest per store. If a later run sees a
  different account, for example because someone signed in to a different Target account in
  that browser, the server refuses it, and the extension stops that store with nothing saved,
  clipped, or recorded. The popup shows **Needs you: a different account is signed in at
  Target**, and the toolbar icon shows `!`. The raw ID never leaves the page and is never stored.
  Safeway has no fingerprint.

If you changed accounts on purpose, clear the pin (section 6).

### Target's reserve slots

A Target account holds a limited number of saved "Coupons to apply" offers (75 on the first
account this was built for; the extension reads the real number from Target every run and never
assumes it). The extension picks which offers to save by what your household buys, using the
server's save plan, and it **keeps some slots free** so you can still save something by hand
in the Target app.

The slots kept free are the larger of **Reserve slots** and 10% of the account's total, rounded
up, so the 10% floor applies even with the setting at 0. With 75 slots and the default of 5,
that is 8. On the live account, one run saved 66 offers and stopped at 67 of 75 slots filled,
keeping the 8-slot reserve. Slots you filled by hand count toward the total, and the extension
never unsaves an offer you saved yourself. If your own saves eat into the reserve, the extension
stops adding and does not unsave anything to win the slots back. The popup's Target row shows
**Saved slots: N of M filled**.

With the server unreachable, or the save plan refused, the extension saves nothing at Target
that run.

## 4. Sign in to each store in the same Chrome

The extension never signs in, never types a password, phone number, or code, and never answers
a "verify you are human" page. You sign in by hand, in a normal tab, in the same Chrome. If a
session is gone, that store stops and the popup says **signed out: sign in on *site***, with a
`!` on the toolbar icon. The other stores still run.

Sign in to a store, then turn it on in the options (section 3). Do them one at a time so a
problem points at one store.

**Safeway.** Open `https://www.safeway.com` and sign in as you usually do. Safeway's access
token lasts about 45 minutes. When the coupons page loads with a stale one, the page refreshes
the session and reloads itself, so the session check waits up to 20 seconds for a live token
before it reports signed out. A signed-out Safeway therefore takes 20 seconds longer to report
than a signed-in one takes to pass.

**Target.** Open `https://www.target.com` and sign in to the Circle account whose offers should
be saved. Then pick your store on the site, so Target's pages know it: the run needs the store
and the visitor cookie the site sets, and it reports "no Target store is picked on target.com;
pick one there first" and lists and saves nothing if you never picked one. Open
`https://www.target.com/deals/all?facet=tap_to_apply` once to check that "Coupons to apply"
lists offers. Target's bot protection (PerimeterX) can answer a fast burst of requests
with HTTP 435 or a `px-captcha` page. The extension paces itself well under that, and on the
first sign of one it stops Target for that run and never retries or solves it. If you see it,
open target.com yourself, complete the check as a visitor would, and let the next run try.

**Lunardi's.** Sign in on the **top-level** `https://appcard.com/app/` (enter your phone number
and the texted or called code yourself). **Not** on lunardis.com: the Lunardi's page embeds
AppCard in a frame, and Chrome keeps that frame's sign-in separate from a top-level
`appcard.com` tab, so a sign-in on lunardis.com is invisible to the extension. After signing in,
open `https://appcard.com/app/available-coupons` and check that offers show.

*Unverified:* how long an AppCard session lasts, and whether the extension's check for a sign-in
modal matches the real one. Lunardi's has had no live extension run yet. Expect the first run to
need watching ([`end-to-end.md`](end-to-end.md) section 21), and expect to sign in again if the
session turns out to be short. If it is very short, the design's fallback is a different way of
reading the session, which is a code change.

## 5. What happens next

- The first automatic run is about 5 minutes after the extension is installed. After that, a run
  is attempted every 6 hours while Chrome is open, and one minute after Chrome starts if the last
  good run was more than 6 hours ago. **Run now** in the popup always starts one.
- A run goes through the stores you turned on, one after another, Safeway first. Each store has
  its own lease, its own tab, its own run record, and its own stop: a store that is signed out,
  shows a bot check, has the wrong account, or crashes stops only itself. A store is due by its
  own last good run. The popup has one row per turned-on store.
- The toolbar icon shows `!` when any store needs you (signed out, a bot check, or the wrong
  account), and hovering it names the store. It shows `ERR` when a store's last run had errors
  and nothing needs you.
- Each store's run opens an inactive tab on that store's page (it does not take focus), does its
  calls inside that page, and closes the tab. If you already have a tab open on that store's
  site, it uses that one and leaves it open, after reloading it or sending it to the store's
  page.
- **Leave the store's tab alone while a run is going.** A Target run lasts a minute or more:
  up to 40 receipt details, then the offer list, then saving. If the tab is closed, or Chrome
  replaces it, the run follows the replacement or opens its own background tab once, and notes it
  under a `session` step in the run's errors without failing the run. Closing it a second time
  stops that store's run with a message saying so, and the next run starts clean. So it is
  recoverable, but the first live Target run failed exactly this way when its tab was closed
  midway.
- Chrome refuses to open, move, or close any tab while you are dragging one (`Tabs cannot be
  edited right now (user may be dragging a tab)`). A run that starts or ends during a drag waits
  for it, asking again every half second for about 20 seconds, before it gives up with that
  message under a `session` step.
- **Target's first runs are a backfill.** The captured account had 112 store and 52 online
  orders. The extension fetches at most 40 receipt details per run, newest first, so the
  history arrives over several runs (**Run now** speeds it up). Saving starts in the same run
  as the first receipts.
- Lunardi's reads its whole receipt history month by month on every run, and clips every offer
  of the one allowed type at a gentle pace (0.3 to 0.8 seconds apart, with a 15 to 25 second
  pause every 12).

The first run is worth watching rather than leaving to the alarm. Follow
[`end-to-end.md`](end-to-end.md).

## 6. Re-pinning an account fingerprint

Only when the account changed on purpose, for example the Target Circle account was replaced.
If a store shows **a different account is signed in** and you did not expect that, sign out of
the wrong account in that browser instead. Do not re-pin to make the warning go away.

On the app host, as root, clear the store's pin as the service user (the same command is in the
[README](../README.md)):

```sh
su -s /bin/sh coupon-clipper -c '/opt/coupon-clipper/venv/bin/coupon-clipper repin --vendor target'
```

On a host where ha-deploy deploys the server, the program is
`/opt/coupon-clipper/current/venv/bin/python -m coupon_clipper.cli` instead of
`/opt/coupon-clipper/venv/bin/coupon-clipper`.

`--vendor` is `safeway`, `target`, or `lunardis`. It clears the pin and keeps the salt, so the
next run that sends a fingerprint pins whichever account is signed in then. Sign in to the right
account first, then click **Run now**. The store's `!` clears on its next run. No HTTP route can
change a pin: it takes this command on the host.

## Removing it

On `chrome://extensions`, click **Remove** on the card. That deletes the extension's stored
settings, token, and offline queue from this browser. Nothing on the server changes. On Windows
you can then delete `C:\CouponClipper`.
