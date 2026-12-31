# coupon-clipper

Clips the digital coupons at the stores your household shops, keeps your purchase history past
each store's own window, and ranks this week's deals against what your household actually
buys. A Chrome extension works inside your own signed-in sessions and pushes what it sees to a
small Flask and SQLite server, and a read-only MCP sidecar lets Claude answer "anything good
this week?"

## Stores

| Store | What it does | Notes |
|---|---|---|
| Safeway | Clips every allowlisted offer, keeps receipts, records price-type offers as price observations. | On by default. [`docs/safeway-api.md`](docs/safeway-api.md). |
| Target | Imports in-store and online purchase history, and saves "Coupons to apply" offers chosen by the server's save plan, because the account holds a limited number (read from Target every run). | Off until you turn it on. Keeps a reserve of free slots for saving by hand, and never unsaves what a person saved. [`docs/target-api.md`](docs/target-api.md). |
| Lunardi's (AppCard) | Clips every AppCard offer of the one allowed type, and imports receipts. | Off until you turn it on. Sign in on top-level `appcard.com`, not the lunardis.com embed. **Not yet run live**: session length, the sign-in modal check, and the deposit and bag line names are unverified. [`docs/appcard-api.md`](docs/appcard-api.md). |

Each store runs under whichever account is signed in on its site in your Chrome, with its own
lease, session tab, run record, and stop: one store being signed out, challenged, or on the wrong
account stops only that store. The extension never signs in or answers a bot check. Each store's
account is fingerprinted so a second account can never land in the first one's records (see
"Changing a store's account" below).

The designs are in
[`docs/superpowers/specs/2026-12-02-coupon-clipper-design.md`](docs/superpowers/specs/2026-12-02-coupon-clipper-design.md)
(v1, Safeway) and
[`docs/superpowers/specs/2026-12-02-coupon-clipper-v2-design.md`](docs/superpowers/specs/2026-12-02-coupon-clipper-v2-design.md)
(v2, Target and Lunardi's).

Status: Safeway and Target run live. Lunardi's is built and merged but has had no live extension
run yet. The server (schema, migrations, CSV import, auth, ingest and read APIs, scoring, and the
Target save plan), the installer, the extension (all three stores), and the MCP sidecar are here.
A store price lookup is not: see `docs/safeway-api.md`. Stores with nothing to clip, and CVS,
Walmart, and Walgreens, are out of scope for now (v2 design sections 2 and 9).

## Start here

1. [`docs/deploy.md`](docs/deploy.md): install on the app host, the Cloudflare tunnel route and
   Access application, and the extension's LAN and away-from-home settings.
2. [`docs/extension-install.md`](docs/extension-install.md): load the Chrome extension, step by
   step for Gentoo and for Windows 11, then sign in to each store, turn it on, and set account
   labels and Target's reserve slots.
3. [`docs/end-to-end.md`](docs/end-to-end.md): the checks to run by hand. Part 1 is Safeway.
   Part 2 is Target, Lunardi's, and the three stores together, and marks what is still
   unverified.
4. [`docs/mcp-setup.md`](docs/mcp-setup.md): let Claude read the data.

## Layout

```
server/                     Flask app, Python 3.12 or 3.14, package coupon_clipper
  coupon_clipper/
    app.py                  app factory; registers one blueprint per area
    auth.py                 LAN versus Cloudflare Access rule, for every route but /healthz
    config.py               settings from the environment and /etc/conf.d/coupon-clipper
    db.py                   SQLite connections and PRAGMA user_version migrations
    migrations/NNNN_*.sql   the schema, one numbered file per change
    nonproduct.py           which receipt rows are fees, deposits, or donations
    csv_import.py           import of the purchase-history CSV export
    cli.py                  the coupon-clipper command (migrate, import-csv, repin)
    fingerprint.py          per-store account salt and pinned digest
    save_plan.py            POST /api/v1/save-plan: which Target offers to save
    scoring.py              deal and bonus scores
    read.py                 the read API and the status page
    health.py               GET /healthz (no login: status and commit) and the schema version
  tests/                    pytest; conftest.py holds the shared fixtures
extension/                  Chrome extension, Manifest V3, plain JavaScript modules, no build step
  manifest.json             permissions: alarms, storage, scripting, webRequest (observe only),
                            and the three stores' own hosts (safeway.com, target.com with its
                            api and redsky hosts, appcard.com)
  background.js             service worker: alarms, start-up, "Run now", the badge
  lib/                      run orchestration and the per-store loop, server client, account
                            fingerprint, offline queue, settings, session tab
  vendors/index.js          the registry: one line per store, Safeway first
  vendors/safeway.js        the Safeway adapter (session, receipts, offers, clip; prices are a stub)
  vendors/target.js         the Target adapter (history, offer grid, capacity, save, unsave)
  vendors/lunardis.js       the Lunardi's adapter (AppCard offers, activate, receipts)
  vendors/*-normalize.js    each store's responses turned into the server's shapes
  popup/, options/          status popup (one row per store) and settings page
  test/                     node:test suites and synthetic fixtures
mcp/                        read-only MCP sidecar, Python 3.12 or 3.14, package coupon_clipper_mcp
  src/coupon_clipper_mcp/
    server.py               the four read tools (each takes a store) and build_server
    client.py               GET-only JSON client for the server's HTTP API
    http.py                 the Streamable HTTP service (python -m coupon_clipper_mcp.http)
    remote.py, tools.py,    synced from mcp-server-shared; never edited here
    lookup.py, logsafe.py
  shared.lock               the mcp-server-shared commit those copies come from
  scripts/sync_shared.py    writes (--update) or checks (--check) the synced copies
  tests/                    pytest
deploy/                     installer, OpenRC scripts, and conf.d templates for both services
  app.toml                  the manifest ha-deploy's release mode reads (server only)
  release/build.sh          builds one release, without root
  release/rehearse.sh       a real adopt, deploy, and rollback in a container (CI job `release`)
docs/api.md                 every HTTP route and the auth rule
docs/deploy.md              installing on the app host, tunnel and Access, the extension's address
docs/extension-install.md   loading the extension on Gentoo and Windows 11, per-store sign-in
docs/end-to-end.md          the hand checks (Safeway, then Target and Lunardi's) and open questions
docs/target-api.md          what is known of Target's private API, and what the extension does
docs/appcard-api.md         the same for AppCard (Lunardi's)
docs/mcp-setup.md           the sidecar: tools, settings, tunnel route, Access, rollback
```

## Running the gate

Both Python 3.12 and 3.14 are supported, and CI runs the server and MCP sidecar gates on each.
From the repo root, with Python 3.12 (use `python3.14` for 3.14, with its own `.venv`):

```sh
python3.12 -m venv .venv
.venv/bin/pip install -e "server[dev]" -e "mcp[dev]"
.venv/bin/python -m ruff check server mcp
.venv/bin/python -m ruff format --check server mcp
.venv/bin/python -m pytest server
.venv/bin/python -m pytest mcp
.venv/bin/python mcp/scripts/sync_shared.py --check
sh deploy/test-installer.sh
node --test 'extension/**/*.test.js'
```

The last line needs Node 22 or newer and installs nothing: the extension uses only Node's built-in
test runner.

CI runs the same commands on every pull request and on every push to `main`.

## Settings

The server reads these from the environment, falling back to `/etc/conf.d/coupon-clipper`
(`COUPON_CLIPPER_CONF` names a different file). Real values never go in this repo.

| Key | Default | Meaning |
|---|---|---|
| `COUPON_CLIPPER_DB` | `/var/lib/coupon-clipper/coupon-clipper.db` | SQLite database file. |
| `COUPON_CLIPPER_TRUSTED_NETWORKS` | `127.0.0.0/8,::1/128` | Comma-separated CIDR ranges trusted without credentials: your LAN plus loopback. Keep loopback in the list, because the MCP sidecar calls the server on localhost. |
| `COUPON_CLIPPER_LAN_HOSTS` | unset | Comma-separated host names the server is reached by on the LAN, without ports, for example `apphost.example.com`. A trusted request must carry one of them, `localhost`, or an IP address as its `Host` header, or it gets a 403. Unset allows only `localhost` and IP addresses. |
| `CF_ACCESS_TEAM_DOMAIN` | unset | Cloudflare Access team domain, for example `team.cloudflareaccess.com`. |
| `CF_ACCESS_AUD` | unset | AUD tag of the Access application in front of the server. Comma-separated if there are several. |

With either Access setting unset, requests through the tunnel are refused and the LAN still
works. The v2 release added no server settings.

`COUPON_CLIPPER_LAN_HOSTS` closes a DNS rebinding hole: without the check, a hostile web page
open in a browser on the LAN could point its own hostname at the server and be trusted as the
LAN. An install from before the setting existed keeps working wherever the server is reached by
IP address (`http://192.0.2.10:8790`) or as `localhost`, which covers the MCP sidecar and the
installer. If any machine reaches it by name (`http://apphost.example.com:8790`), add that name
once on the app host, or that machine gets a 403 that names the setting, and the server's log
has one line per refused name (for the first 20 different names after a start):

```sh
vim /etc/conf.d/coupon-clipper
# COUPON_CLIPPER_LAN_HOSTS="apphost.example.com"
rc-service coupon-clipper restart
```

The installer adds the empty key to an existing conf.d file the next time it runs, and never
changes a value. Requests through the tunnel are not checked this way: they need an Access
identity whatever their Host.

### Extension settings

These live in the extension's options page (`chrome.storage.local`, per browser), not in conf.d.
They are in [`docs/extension-install.md`](docs/extension-install.md) section 3.

| Setting | Default | Meaning |
|---|---|---|
| Server URL, machine label, Access service token | none | Where the extension posts, the name of this browser, and the optional token for the public hostname. |
| Run automatically | on | Alarms and start-up runs. Off, only **Run now** starts one. |
| Run at *store* (per store) | Safeway on, Target and Lunardi's off | Turn each store on in **one** browser only, after signing in to it. |
| Account label (per store) | empty | A short generic note for which account this is, up to 60 characters. Sent with each run and shown to Claude, so never a name, username, email, or phone number. |
| Reserve slots (Target) | 5 | Saved-offer slots to keep free for saving by hand, 0 to 1000. The larger of this and 10% of the account's slots is kept free (8 of 75 by default). |

## Install and upgrade

The installer targets Alpine Linux with OpenRC and runs from a checkout of this repo on the app
host, as root:

```sh
git clone https://github.com/SDNick484/coupon-clipper.git
cd coupon-clipper
cp deploy/deploy.env.example deploy/deploy.env   # optional; edit with vim
sh deploy/setup-coupon-clipper.sh
```

It installs the system packages (Python, `iproute2-ss`, OpenRC), creates the `coupon-clipper`
system user, builds a virtualenv in `/opt/coupon-clipper/venv`, installs the server and
[waitress](https://docs.pylonsproject.org/projects/waitress/) into it, writes the installed commit
to `/opt/coupon-clipper/COMMIT` (when git is there to name it), creates
`/var/lib/coupon-clipper` and `/etc/conf.d/coupon-clipper`, installs
`/etc/init.d/coupon-clipper`, runs the migrations, enables the service, starts it, and checks
`/healthz`. Pass `--no-start` to stop short of enabling and starting the service.

waitress is the production WSGI server: pure Python, so it installs from a wheel on musl, with
no compiler and no worker processes, which suits a 2-core, 3 GB host. The installer installs it
itself; it is not a dependency of the package, so the test suite does not need it.

**Config.** `deploy/deploy.env` (git-ignored; the committed `deploy.env.example` shows the
shape) can hold the LAN range, the server's LAN host names, the Cloudflare Access team domain and AUD
tag, and a bind address or port. A value there is used only when the matching key is missing from
`/etc/conf.d/coupon-clipper`. Without it, the conf.d file gets safe defaults: loopback trusted,
Access settings empty. Add the LAN range afterwards with vim, following the comment in the file,
and keep the loopback entries because the MCP sidecar calls the server on localhost. Then
`rc-service coupon-clipper restart`.

**Port.** At first install the installer picks the first free port from 8790 upward, after
checking `ss -ltnp` and `docker ps`, and skipping the ports known to be taken on the app host
(8000, 8765, 8766, 9000, 8484, 8485). A port set in `deploy.env` that is taken is refused. The
chosen port is written to conf.d as `COUPON_CLIPPER_PORT`; the bind address and thread count are
`COUPON_CLIPPER_BIND` and `COUPON_CLIPPER_THREADS`. Those three are read by the init script,
not by the server, so they are not in the settings table above.

**Upgrading.** The v2 release runs two migrations on start-up: one rebuilds the `products` and
`line_items` tables (every row keeps its ID) and one adds a column, so take the database copy
below first. Deploy the server first, then reload the extension, then update the sidecar
([`docs/end-to-end.md`](docs/end-to-end.md) step 18). `git pull`, then run `sh deploy/setup-coupon-clipper.sh` again. It reinstalls the
code, refreshes the init script (code, not config), appends any conf.d keys a new release added,
runs new migrations, and restarts the service. It never rewrites an existing conf.d value and
never touches the data directory except through migrations, so take a copy of the database
first if you want a way back: stop the service, copy `/var/lib/coupon-clipper/coupon-clipper.db`
(and any `-wal` file beside it), and start it again. If a Python upgrade breaks the
virtualenv, the installer recreates it; the data is outside it.

The log is `/var/log/coupon-clipper/coupon-clipper.log`. `sh deploy/test-installer.sh` runs the
installer's syntax, shellcheck, and config-merge checks anywhere, and CI also installs twice in
an Alpine container (`deploy/rehearse-in-alpine.sh`) and checks the second run kept every value,
for the server and for the sidecar.

## Continuous deployment

The installer is how the server gets onto a host. After that,
[ha-deploy](https://github.com/SDNick484/ha-deploy)'s release mode can deploy every green merge to
`main` by itself, and roll it back. It reads the manifest `deploy/app.toml`, builds each commit
without root (`deploy/release/build.sh`) into `/opt/coupon-clipper/releases/<commit>`, copies
`/var/lib/coupon-clipper` to a snapshot, points `/opt/coupon-clipper/current` at the new release,
and restarts the service. If `/healthz` does not then report the new commit, it puts the previous
release and the snapshot back. The init script runs the code in `current` when that exists, and the
installer's virtualenv otherwise; settings stay in `/etc/conf.d/coupon-clipper` either way.

What it needs: Alpine with OpenRC, ha-deploy installed on the host, and one line in its
registry, `/etc/ha-deploy/projects.conf`. `<port>` is the host's own `COUPON_CLIPPER_PORT`:

```
coupon-clipper name="Coupon Clipper" mode=release repo=<owner>/coupon-clipper src=/srv/apps/coupon-clipper dest=/opt/coupon-clipper service=coupon-clipper user=coupon-clipper health=http://127.0.0.1:<port>/healthz checks="release,Installer in alpine:3.22,Installer in alpine:3.24"
```

`checks=` takes the names GitHub shows for the checks. A name CI does not have is waited for
forever, so change the line when a name in `.github/workflows/ci.yml` changes.

To hand a server that the installer set up to ha-deploy, once:

1. Merge the change that adds `deploy/app.toml`, and wait for CI on `main`.
2. As `deploy`: `git clone https://github.com/<owner>/coupon-clipper.git /srv/apps/coupon-clipper`.
3. As root: `vim /etc/ha-deploy/projects.conf` and add the line above, with this host's port.
4. Check the manifest against that line, then reload:
   ```sh
   su -s /bin/sh deploy -c 'ha-deploy manifest-check /srv/apps/coupon-clipper/deploy/app.toml --project coupon-clipper'
   rc-service ha-deploy reload
   ```
5. Run the installer once more, as root, from the checkout you install from, after a `git pull` to
   that `main`. The commit that is adopted has to contain `deploy/app.toml`, and the server now
   reports which one it is. Then adopt it, and watch each step:
   ```sh
   su -s /bin/sh deploy -c 'ha-deploy adopt coupon-clipper'
   ```
   If the server reports no commit (the installer had no git), add `--sha <the commit now installed>`.
   A step that fails stops there, undoes nothing, and prints what to put back.
6. Check that `wget -qO- http://127.0.0.1:<port>/healthz` shows the commit, and that
   `rc-update show default` still lists `coupon-clipper`.
7. Later, when it has run from `current` for a while, remove what the installer left beside
   `releases/` and `current`: `rm -r /opt/coupon-clipper/venv /opt/coupon-clipper/COMMIT`.

From then on:

- **The sidecar stays with the installer.** `coupon-clipper-mcp` has its own user and virtualenv and
  runs nothing from a release, so a deploy does not upgrade it. The server's init script restarts it
  with the server. After a change under `mcp/`, pull a checkout and run
  `sh deploy/setup-coupon-clipper.sh` as root: once `current` exists, the installer leaves the
  server's code, init script, database, and service alone, and only adds missing settings and
  upgrades the sidecar.
- **The `coupon-clipper` command** is
  `/opt/coupon-clipper/current/venv/bin/python -m coupon_clipper.cli`, run as the service user. The
  scripts in a release's `venv/bin` do not run, because they name the path it was built at.
- **The rehearsal** runs all of this with the real deployer in a container, from a full clone:
  `docker run --rm -v "$PWD:/src:ro" alpine:3.24 sh /src/deploy/release/rehearse.sh`.

## The MCP sidecar

`coupon-clipper-mcp` gives Claude four read-only tools (`get_trip_summary`, `get_deals`,
`get_clip_activity`, and `get_purchase_history`, each with an optional `vendor` of `safeway`,
`target`, or `lunardis`) over the server's HTTP API, behind Cloudflare Access. Without `vendor`
the answer covers every store. Deploy it after the server release that understands `vendor=all`. The same installer sets it up: its own `coupon-clipper-mcp` user that cannot read
`/var/lib/coupon-clipper`, a venv in `/opt/coupon-clipper-mcp`, `/etc/conf.d/coupon-clipper-mcp`,
and the OpenRC service `coupon-clipper-mcp` on a free port other than the server's. It stays off
until you set its public host and Access settings. See [`docs/mcp-setup.md`](docs/mcp-setup.md).

## Importing an existing CSV export

```sh
coupon-clipper import-csv --receipts receipts.csv --line-items line_items.csv
```

It creates or upgrades the database first, validates both files completely, and then imports
them in one transaction, so a bad file changes nothing. Running it again is safe: receipts
already in the database are skipped. Keep real exports out of the repo; `.gitignore` covers
`*.csv` at the root and under `data/`.

`coupon-clipper migrate` creates or upgrades the database on its own.

## Changing a store's account

Each store's account is fingerprinted (see the account fingerprint in
[`docs/api.md`](docs/api.md)): the first account the extension reports for a store is pinned,
and a different one is refused, so one store's coupons never land on the wrong account. After a
deliberate account change, clear the pin on the app host, as the service user:

```sh
su -s /bin/sh coupon-clipper -c '/opt/coupon-clipper/venv/bin/coupon-clipper repin --vendor target'
```

On a host where ha-deploy deploys the server, use
`/opt/coupon-clipper/current/venv/bin/python -m coupon_clipper.cli repin --vendor target` instead.
The next run pins the account it sees. No HTTP route changes a pin.

## License

MIT. See [LICENSE](LICENSE).
