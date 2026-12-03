# coupon-clipper

Clips every Safeway digital coupon on your account ahead of a trip, keeps your purchase history
past Safeway's 12-month window, and ranks this week's deals against what your household
actually buys. A Chrome extension does the clipping inside your own signed-in Safeway session
and pushes what it sees to a small Flask and SQLite server, and a read-only MCP sidecar lets
Claude answer "anything good this week?"

The design is in
[`docs/superpowers/specs/2026-12-02-coupon-clipper-design.md`](docs/superpowers/specs/2026-12-02-coupon-clipper-design.md).
What's known about Safeway's private web API is in [`docs/safeway-api.md`](docs/safeway-api.md).

Status: v1 is built and not yet run against the live site. The server (schema, migrations, CSV
import, auth, ingest and read APIs, and scoring), the installer, the extension (session check,
receipt sync, offer sync, paced clipping of allowlisted offers, and price-type offers recorded as
price observations), and the MCP sidecar are here. A store price lookup is not: see
`docs/safeway-api.md`.

## Start here

1. [`docs/deploy.md`](docs/deploy.md): install on the app host, the Cloudflare tunnel route and
   Access application, and the extension's LAN and away-from-home settings.
2. [`docs/extension-install.md`](docs/extension-install.md): load the Chrome extension, step by
   step for Gentoo and for Windows 11.
3. [`docs/end-to-end.md`](docs/end-to-end.md): the check to run once. It also settles what the
   code could not test against the real Safeway site.
4. [`docs/mcp-setup.md`](docs/mcp-setup.md): let Claude read the data.

## Layout

```
server/                     Flask app, Python 3.12 or 3.14, package coupon_clipper
  coupon_clipper/
    app.py                  app factory; registers one blueprint per area
    auth.py                 LAN versus Cloudflare Access rule, applied to every request
    config.py               settings from the environment and /etc/conf.d/coupon-clipper
    db.py                   SQLite connections and PRAGMA user_version migrations
    migrations/NNNN_*.sql   the schema, one numbered file per change
    nonproduct.py           which receipt rows are fees, deposits, or donations
    csv_import.py           import of the purchase-history CSV export
    cli.py                  the coupon-clipper command
    health.py               GET /healthz
  tests/                    pytest; conftest.py holds the shared fixtures
extension/                  Chrome extension, Manifest V3, plain JavaScript modules, no build step
  manifest.json             permissions: alarms, storage, scripting, webRequest (observe only),
                            and safeway.com only
  background.js             service worker: alarms, start-up, "Run now"
  lib/                      run orchestration, server client, offline queue, settings, session tab
  vendors/safeway.js        the Safeway adapter (session, receipts, offers, clip; prices are a stub)
  popup/, options/          status popup and settings page
  test/                     node:test suites and synthetic fixtures
mcp/                        read-only MCP sidecar, Python 3.12 or 3.14, package coupon_clipper_mcp
  src/coupon_clipper_mcp/
    server.py               the four read tools and build_server
    client.py               GET-only JSON client for the server's HTTP API
    http.py                 the Streamable HTTP service (python -m coupon_clipper_mcp.http)
    remote.py, tools.py,    synced from mcp-server-shared; never edited here
    lookup.py, logsafe.py
  shared.lock               the mcp-server-shared commit those copies come from
  scripts/sync_shared.py    writes (--update) or checks (--check) the synced copies
  tests/                    pytest
deploy/                     installer, OpenRC scripts, and conf.d templates for both services
docs/api.md                 every HTTP route and the auth rule
docs/deploy.md              installing on the app host, tunnel and Access, the extension's address
docs/extension-install.md   loading the extension on Gentoo and Windows 11
docs/end-to-end.md          the one-time check, and the open questions it settles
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
| `CF_ACCESS_TEAM_DOMAIN` | unset | Cloudflare Access team domain, for example `team.cloudflareaccess.com`. |
| `CF_ACCESS_AUD` | unset | AUD tag of the Access application in front of the server. Comma-separated if there are several. |

With either Access setting unset, requests through the tunnel are refused and the LAN still
works.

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
[waitress](https://docs.pylonsproject.org/projects/waitress/) into it, creates
`/var/lib/coupon-clipper` and `/etc/conf.d/coupon-clipper`, installs
`/etc/init.d/coupon-clipper`, runs the migrations, enables the service, starts it, and checks
`/healthz`. Pass `--no-start` to stop short of enabling and starting the service.

waitress is the production WSGI server: pure Python, so it installs from a wheel on musl, with
no compiler and no worker processes, which suits a 2-core, 3 GB host. The installer installs it
itself; it is not a dependency of the package, so the test suite does not need it.

**Config.** `deploy/deploy.env` (git-ignored; the committed `deploy.env.example` shows the
shape) can hold the LAN range, the Cloudflare Access team domain and AUD tag, and a bind
address or port. A value there is used only when the matching key is missing from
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

**Upgrading.** `git pull`, then run `sh deploy/setup-coupon-clipper.sh` again. It reinstalls the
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

## The MCP sidecar

`coupon-clipper-mcp` gives Claude four read-only tools (`get_trip_summary`, `get_deals`,
`get_clip_activity`, and `get_purchase_history`) over the server's HTTP API, behind Cloudflare
Access. The same installer sets it up: its own `coupon-clipper-mcp` user that cannot read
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

The next run pins the account it sees. No HTTP route changes a pin.

## License

MIT. See [LICENSE](LICENSE).
