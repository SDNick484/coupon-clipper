# The Coupon Clipper MCP sidecar

`coupon-clipper-mcp` (the Python package in `mcp/`) lets Claude answer "anything good this week?"
and "how often do I buy oat milk?" from the data the server already holds, across every store it
tracks (Safeway, Target, and Lunardi's). It follows the Woodshed
and Stubs sidecars: the same shared `remote.py` from `mcp-server-shared`, the same Cloudflare Access
setup, and a tool list instead of an API key as the thing that limits Claude.

What it never does:

- **Change anything.** All four tools are `read` tier and there is no write tool. The sidecar's HTTP
  client can only send GET, so a future tool cannot write by accident either.
- **Open the database.** It reads the server over HTTP (`/api/v1/...` on loopback), as the
  `coupon-clipper-mcp` user, which has no access to `/var/lib/coupon-clipper`. The installer checks
  that and stops if it ever could.
- **Hold a credential.** The server's API has no keys on the LAN, and the sidecar refuses to start
  if `ANTHROPIC_API_KEY` or the server's `COUPON_CLIPPER_DB` is in its environment.

## 1. Tools

| Tool | Answers | Server route |
|------|---------|--------------|
| `get_trip_summary(vendor?)` | One call for a shopping trip: the combined `freshness`, 2 to 5 `top_deals` across stores (each tagged with its `vendor`), and one block per store in `stores` (`account_label`, its own `freshness`, `top_deals`, `basket_offers`, `counts`, and Target's `slots`). With `vendor`, just that store's block | `GET /api/v1/summary?vendor=` |
| `get_deals(query?, department?, limit=20, vendor?)` | Ranked deals filtered by words or department, with `freshness` and the `total` that matched | `GET /api/v1/deals?q=&department=&limit=&vendor=` |
| `get_clip_activity(days=7, vendor?)` | Offers clipped (or unsaved), clip failures, and extension runs in the window, with each store's failure streak | `GET /api/v1/clips?days=&vendor=` |
| `get_purchase_history(query, vendor?)` | Matching products with purchase count, last bought, and usual price, per store | `GET /api/v1/products?q=&vendor=` |

The routes and their fields are in [`api.md`](api.md). Prices are integer cents.

**The `vendor` argument.** Every tool takes an optional `vendor`: `safeway`, `target`, or `lunardis`.
Anything else is refused before a request is sent. Left out, the sidecar asks the server for
`vendor=all`, so the answer covers every store the server has data for; it never sends a request
without a `vendor`. That means **the sidecar must be deployed after the server that understands
`vendor=all`** (the multi-store server change): an older server would refuse it as an unknown vendor.
Deploy the server first, then restart the sidecar.

**Freshness comes first, store by store.** `get_trip_summary` and `get_deals` put `freshness` at the
top of the answer, and inside it `ok`, `stale`, and `warnings` ahead of the detail. For all stores
this is the combined block: it is `ok` only when every store is, and each warning starts with the
store it is about. In the all-stores summary each store block also leads with its own `freshness`
right after its name and account label, so one stale store does not hide the others' state. The tool
descriptions tell Claude to lead with any warning (data older than 7 days, a store signed the account
out, five or more clip failures in a row) before it names a deal. The server returns only data;
Claude writes the prose. An answer without a top-level `freshness` block is refused rather than
passed on.

**Naming the store.** The descriptions tell Claude to name the store and its account label for each
deal, for example "on the Target Circle account". At Target it also says that Circle deals beyond the
saved coupons apply automatically at checkout, so a deal that is not saved can still come off the
price; Target's `slots` (saved-coupon slots filled and total) is in the summary.

**Account labels are shown to the assistant.** Each store's `account_label` is the short text you
typed in the extension's options for that store, sent with the run record, and Claude reads it and
repeats it ("on the Circle account"). Use a generic label such as `main account`. Never put a
username, an email address, a name, or a phone number in it; the extension refuses an `@` and
seven or more digits, but it cannot tell a name from a word. A store with no label is named by
store only. Whatever the label says reaches Anthropic's servers as part of the conversation.

Arguments are checked before anything is sent: `vendor` is one of the three names, `limit` is 1 to
100, `days` 1 to 90, a query at most 100 characters, and `get_purchase_history` needs at least one
letter or digit in its query. A refusal from the server (for example a bad argument) is passed on
with its own message.

Every tool also carries the shared `read` tier. A person signed in through Access may call all of
them. An Access service token is refused unless its client ID is in `MCP_ALLOWED_SERVICE_TOKENS`, and
then it may call them under the default `MCP_AUTOMATION_TIERS`.

## 2. Remote access from the Claude app

```
Claude app -> Anthropic cloud -> https://mcp.example.com/coupon-clipper/mcp
  -> Cloudflare Access (sign-in, Managed OAuth) -> tunnel route ^/coupon-clipper/ -> http://127.0.0.1:<MCP_HTTP_PORT>
  -> checks the Access JWT again                -> http://127.0.0.1:<server port>/api/v1/...  (the server)
```

The installer (`deploy/setup-coupon-clipper.sh`, the same one that installs the server) does the
following for the sidecar:

- creates the `coupon-clipper-mcp` user in its own group, with no home and no shell, and not in the
  `coupon-clipper` group;
- builds a venv at `/opt/coupon-clipper-mcp/venv` with the package from `mcp/` (the `mcp` library is
  not an Alpine `py3-*` package, so it comes from PyPI), and stamps the installed commit in
  `/opt/coupon-clipper-mcp/COMMIT` when git is available, for `/healthz`;
- writes `/etc/conf.d/coupon-clipper-mcp` and `/etc/init.d/coupon-clipper-mcp`;
- stops if the sidecar's user could read the data directory or the database;
- starts the sidecar and adds it to the default runlevel only once `MCP_PUBLIC_HOSTS`,
  `CF_ACCESS_TEAM_DOMAIN`, and `CF_ACCESS_AUD` are set and its port is free.

A re-run reinstalls the code, refreshes the init script, appends any missing conf.d key, and restarts
the sidecar if it is running. It never rewrites a value you set. The log is
`/var/log/coupon-clipper-mcp.log`.

The server's init script restarts a running sidecar whenever the server starts. The installer is
also how the sidecar is upgraded on a host where ha-deploy deploys the server (README, "Continuous
deployment"): there a re-run touches the sidecar and leaves the server alone.

### 2.1 Settings (`/etc/conf.d/coupon-clipper-mcp`)

The file is `0640 root:root`. OpenRC reads it as root, and the init script passes only the settings
below to the service, which cannot read the file itself. The server's own settings stay in
`/etc/conf.d/coupon-clipper`.

| Setting | Default | Meaning |
|---------|---------|---------|
| `COUPON_CLIPPER_URL` | `http://127.0.0.1:<server port>` | Where the sidecar reaches the server. The server must trust loopback: keep `127.0.0.0/8` in `COUPON_CLIPPER_TRUSTED_NETWORKS`. Use an IP address or `localhost` here; any other name must be in the server's `COUPON_CLIPPER_LAN_HOSTS`. |
| `MCP_HTTP_BIND` | `127.0.0.1` | Where the sidecar listens. The tunnel route points here. Any other address is refused without the Access settings. |
| `MCP_HTTP_PORT` | a free port, picked at install | Never the server's port. The installer checks `ss`, `docker ps`, and the ports known to be taken, scanning up from 8830. |
| `MCP_HTTP_PATH` | `/coupon-clipper/mcp` | Endpoint path. The tunnel does not strip the prefix. |
| `MCP_PUBLIC_HOSTS` | *(required)* | `mcp.example.com`. Without it, requests through the tunnel get HTTP 421. |
| `CF_ACCESS_TEAM_DOMAIN` | *(required)* | Access team domain, for example `example.cloudflareaccess.com`. |
| `CF_ACCESS_AUD` | *(required)* | AUD tag of the Access application for `mcp.example.com`. This is not the tag the server uses: they are different applications. |
| `MCP_ALLOWED_EMAILS` | *(empty)* | Second gate: only these Access emails (comma-separated) may call tools. Set it. |
| `MCP_ALLOWED_SERVICE_TOKENS` | *(empty)* | Access service-token client IDs let in as automated callers. Empty admits none. |
| `MCP_AUTOMATION_TIERS` | *(absent)* | What an admitted service token may use. Absent means `read,power-off`; the installer does not add it. Every tool here is `read`. |

Instead of editing the file, the installer can fill the missing keys from `deploy/deploy.env` on
first install: `MCP_PUBLIC_HOSTS`, `MCP_ALLOWED_EMAILS`, `CF_ACCESS_TEAM_DOMAIN` (shared with the
server), `MCP_CF_ACCESS_AUD` (the sidecar's own AUD tag), and `MCP_HTTP_PORT` (a port that must be
free). See `deploy/deploy.env.example`.

### 2.2 Turn it on

```sh
ss -ltn | grep ':8830 '            # nothing: the port in MCP_HTTP_PORT is free
vim /etc/conf.d/coupon-clipper-mcp # MCP_PUBLIC_HOSTS, CF_ACCESS_TEAM_DOMAIN, CF_ACCESS_AUD, MCP_ALLOWED_EMAILS
sh deploy/setup-coupon-clipper.sh  # from the checkout: starts it and adds it to the default runlevel
tail -n 20 /var/log/coupon-clipper-mcp.log   # "coupon-clipper-mcp starting: /coupon-clipper/mcp on 127.0.0.1:... (read only)"
wget -qO- http://127.0.0.1:8830/healthz      # {"status": "ok", ...} while the server itself is healthy
```

Use the port in your `MCP_HTTP_PORT` for the last two lines. Or start it by hand:
`rc-service coupon-clipper-mcp start` and `rc-update add coupon-clipper-mcp default`.

### 2.3 Tunnel and Cloudflare Access

In the tunnel's published application routes add:

| Field | Value |
|-------|-------|
| Hostname | `mcp.example.com` |
| Path | `^/coupon-clipper/` |
| Service | `http://127.0.0.1:<MCP_HTTP_PORT>` |
| HTTP Host header override | unset |

The Cloudflare Access application for `mcp.example.com` is the one your other MCP services use
(Managed OAuth on, path empty). If there is none yet, create a self-hosted application on
`mcp.example.com` with Managed OAuth on and a policy that lets in your email. Check that no other
Access application or Bypass policy covers a path under `/coupon-clipper`, and copy the application's
AUD tag into `CF_ACCESS_AUD` in `/etc/conf.d/coupon-clipper-mcp`.

Check that the endpoint refuses anonymous calls (from any machine):

```sh
curl -si -X POST https://mcp.example.com/coupon-clipper/mcp \
  -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' | head -5
# expect: HTTP 401 with a www-authenticate header from Access. Any 200 is a failure.
```

Straight to the origin (no Access header) the sidecar answers `403 {"error": "forbidden"}`:

```sh
curl -si -X POST http://127.0.0.1:8830/coupon-clipper/mcp \
  -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' | head -1
# expect: HTTP/1.1 403 Forbidden
```

### 2.4 Connect Claude

In Claude, open **Customize > Connectors > Add custom connector**, enter
`https://mcp.example.com/coupon-clipper/mcp`, choose **Sign in now**, and sign in through Cloudflare
Access. The connector then calls as you, a person. For Claude Code:
`claude mcp add --transport http coupon-clipper https://mcp.example.com/coupon-clipper/mcp`.

Ask "Anything good this week?" and Claude calls `get_trip_summary` for every store. Ask "Anything
good at Target?" and it passes `vendor` `target`. If a store's data is stale or a store's account is
signed out, the answer should start with that warning and name the store. Each deal should name its
store and account label, and a Target answer should say that Circle deals beyond the saved coupons
apply at checkout on their own. [`end-to-end.md`](end-to-end.md) step 25 has the full check.

### 2.5 Upgrading to the multi-store release

Deploy in this order: **the server, then the extension, then the sidecar**
([`end-to-end.md`](end-to-end.md) step 18).

1. Back up the database, then run `sh deploy/setup-coupon-clipper.sh`, which migrates the server
   (schema version 3) and restarts both services.
2. Reload the extension and turn on the stores you want ([`extension-install.md`](extension-install.md)).
3. The sidecar picks up the new tool arguments when it restarts. The installer restarts it if it
   is running.

The sidecar always sends `vendor=all` or a named store, never a request without `vendor`. Against a
server from before the multi-store release, that is refused as an unknown vendor, and Claude sees
that refusal in place of an answer. If every tool fails that way after an upgrade, the server was
not upgraded first: run the installer on the app host. The server's answer to a request with no
`vendor` is unchanged from v1, which is why the sidecar could stay on an old server until this
release.

If an answer names a store you never turned on, it has data on the server (a run, a receipt, or
an offer was recorded). A store that was never set up has none and is left out of the all-stores
answer, so it does not make the data look stale.

### 2.6 A service token (optional)

A claude.ai connector signs in as a person and needs nothing here. Only if a client ever connects
with an Access service token:

```sh
vim /etc/conf.d/coupon-clipper-mcp   # MCP_ALLOWED_SERVICE_TOKENS=<client id>.access
rc-service coupon-clipper-mcp restart
```

### 2.7 Rollback

| Goal | Action |
|------|--------|
| Stop remote access now | `rc-service coupon-clipper-mcp stop` and `rc-update del coupon-clipper-mcp`. The server and the extension are unaffected. |
| Remove public exposure | Delete the `^/coupon-clipper/` tunnel route and the connector in Claude. |
| Shut a service token out | Empty `MCP_ALLOWED_SERVICE_TOKENS`, then `rc-service coupon-clipper-mcp restart`. |
| Remove the sidecar | Stop and `rc-update del` it, then `rm /etc/init.d/coupon-clipper-mcp /etc/conf.d/coupon-clipper-mcp /var/log/coupon-clipper-mcp.log`, `rm -r /opt/coupon-clipper-mcp`, and `deluser coupon-clipper-mcp`. The installer would put it back on its next run, so drop the sidecar lines from your copy of the installer first if that is not what you want. |

There is nothing to undo in the data: the sidecar never wrote any.

## 3. Trying it locally

With a development copy of the server running on its default port (see the README):

```sh
cd mcp
python3.12 -m venv .venv && .venv/bin/pip install -e '.[dev]'
COUPON_CLIPPER_URL=http://127.0.0.1:8790 .venv/bin/python -m coupon_clipper_mcp.http
claude mcp add --transport http coupon-clipper-dev http://127.0.0.1:8830/coupon-clipper/mcp
```

Without the Access settings it serves loopback only, refuses anything a proxy forwarded, and treats
every caller as a person on this machine.

## 4. Keeping it in step

A new route the assistant should see means a new or extended tool in
`mcp/src/coupon_clipper_mcp/server.py`, a test in `mcp/tests/test_server.py`, and an update to this
file. The shared modules (`remote.py`, `tools.py`, `lookup.py`, `logsafe.py`, their tests, and
`mcp/deploy/alpine/commit.sh`) are changed in `SDNick484/mcp-server-shared`, then brought in with
`python scripts/sync_shared.py --update` from `mcp/`, never by hand. `mcp/shared.lock` pins the commit
and excludes the modules this sidecar does not use (`tasks`, `ratelimit`, `registry`, and `feedback`,
which would add a tool that writes a local file).
