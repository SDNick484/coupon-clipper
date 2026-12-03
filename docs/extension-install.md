# Installing the Chrome extension

The extension is not in the Chrome Web Store. You load the `extension/` folder of this repo
straight into Chrome ("Load unpacked"), and Chrome keeps reading it from where it is. There is no
build step and nothing to install first.

Two things to know before you start:

- **Do not move or delete the folder afterwards.** Chrome does not copy it. If the folder goes,
  the extension breaks the next time Chrome starts.
- **Use a normal Chrome window, not Incognito.** Extensions do not run in Incognito unless you
  allow that, and the extension needs your normal signed-in Safeway session.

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
   "read and change your data on www.safeway.com" and nothing else at this point.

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

## 4. Sign in to Safeway in the same Chrome

Open `https://www.safeway.com` in a normal tab and sign in as you usually do. The extension never
signs in, never types a password, and never answers a "verify you are human" page: if the
session is gone, it stops and the popup says **signed out: sign in on safeway.com**, with a `!`
on the toolbar icon.

## 5. What happens next

- The first automatic run is about 5 minutes after the extension is installed. After that, a run
  is attempted every 6 hours while Chrome is open, and one minute after Chrome starts if the last
  good run was more than 6 hours ago. **Run now** in the popup always starts one.
- Each run opens an inactive tab on Safeway's coupons page (it does not take focus), does its
  calls inside that page, and closes the tab. If you already have a safeway.com tab open, it uses
  that one and leaves it open.
- Only one machine runs at a time. If a second machine's run finds the first one's lease, it is
  skipped, and the popup says which machine holds it.

The first run is worth watching rather than leaving to the alarm. Follow
[`end-to-end.md`](end-to-end.md).

## Removing it

On `chrome://extensions`, click **Remove** on the card. That deletes the extension's stored
settings, token, and offline queue from this browser. Nothing on the server changes. On Windows
you can then delete `C:\CouponClipper`.
