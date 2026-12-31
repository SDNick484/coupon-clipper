# Deploying on the app host

The server is a Flask and SQLite app served by waitress, run as an OpenRC service on an Alpine
host ("the app host"). One installer does the server and the read-only MCP sidecar. This page
covers the server, the public route in front of it, and the extension's address settings. The
sidecar's own tunnel route and Access application are in [`mcp-setup.md`](mcp-setup.md).

Every hostname below is a placeholder: `app.example.com` is the server's public name,
`192.0.2.0/24` stands for your LAN range, and `192.0.2.10` for the app host's LAN address. Real
values go in `deploy/deploy.env` (git-ignored) or `/etc/conf.d/coupon-clipper`, never in this
repo.

## 1. Install

As root on the app host:

```sh
apk add --no-cache git
git clone https://github.com/SDNick484/coupon-clipper.git
cd coupon-clipper
cp deploy/deploy.env.example deploy/deploy.env
vim deploy/deploy.env
sh deploy/setup-coupon-clipper.sh
```

`deploy.env` is optional, but filling it in saves editing conf.d afterwards. The values that
matter for the server:

| Key | Example | What it does |
|---|---|---|
| `COUPON_CLIPPER_LAN_RANGE` | `192.0.2.0/24` | Your LAN range. Requests from it, with no Cloudflare header, are trusted without credentials. The installer adds the loopback ranges itself. |
| `COUPON_CLIPPER_LAN_HOSTS` | `apphost.example.com` | The name(s) machines on the LAN use for the app host, comma-separated, without ports. Leave it out if they all use its IP address. |
| `CF_ACCESS_TEAM_DOMAIN` | `team.example.cloudflareaccess.com` | Your Access team domain. Needed for requests through the tunnel. |
| `CF_ACCESS_AUD` | the application's AUD tag | From section 3 below, so you may need to come back to this. |
| `COUPON_CLIPPER_PORT` | unset | Leave unset: the installer picks the first free port from 8790 up, after checking `ss -ltnp` and `docker ps`. |

The installer creates the `coupon-clipper` user, the virtualenv in `/opt/coupon-clipper/venv`,
`/var/lib/coupon-clipper` (the database), `/etc/conf.d/coupon-clipper`, and the OpenRC service,
runs the migrations, starts the service, and checks `/healthz`. Re-running it is the upgrade,
and it never overwrites a value already in conf.d. Details are in the README's "Install and
upgrade" section.

Find the port it chose, and check the server:

```sh
grep COUPON_CLIPPER_PORT /etc/conf.d/coupon-clipper
wget -qO- http://127.0.0.1:8790/healthz        # use your port; expect {"status": "ok", ...}
rc-service coupon-clipper status
tail -n 20 /var/log/coupon-clipper/coupon-clipper.log
```

If you left the LAN range out of `deploy.env`, add it now, keeping the loopback entries (the
sidecar calls the server on loopback):

```sh
vim /etc/conf.d/coupon-clipper
# COUPON_CLIPPER_TRUSTED_NETWORKS="127.0.0.0/8,::1/128,192.0.2.0/24"
rc-service coupon-clipper restart
```

Then, from the laptop or desktop on the same LAN, open `http://192.0.2.10:8790/` (your address
and port) in Chrome. You should see the status page. (`/healthz` is no test of this: it answers
anyone.) If the connection is refused or times out, the bind address is `127.0.0.1` in conf.d, or a
firewall on the app host is in the way. If you get JSON with a 401 error instead, your
machine's address is not inside `COUPON_CLIPPER_TRUSTED_NETWORKS`. If you get a 403 that says
`Host not allowed`, you opened the server by a name it does not know: use its IP address, or add
the name to `COUPON_CLIPPER_LAN_HOSTS` in conf.d and restart (README, "Settings").

### Import the existing CSV, if you have one

Do this before the first extension run, so the run only has to fetch receipts the export does
not hold. Copy the two export files to the app host, outside the checkout, in a folder the
service user can read (for example `/var/tmp/export/`, mode 0755 with files 0644), and run the
import as the service user, so the database and its `-wal` file stay owned by it:

```sh
su -s /bin/sh coupon-clipper -c '/opt/coupon-clipper/venv/bin/coupon-clipper import-csv \
  --receipts /var/tmp/export/receipts.csv --line-items /var/tmp/export/line_items.csv'
rm -r /var/tmp/export
```

On a host where ha-deploy deploys the server, the command is
`/opt/coupon-clipper/current/venv/bin/python -m coupon_clipper.cli import-csv ...` instead.

Real exports never go into the repo. `end-to-end.md` check 1 includes a test that the export's
receipt IDs and the live site's receipt IDs are the same kind, which the import relies on.

## 2. The tunnel route

The public route is a published application route on the existing `cloudflared` tunnel, the same
way your other apps are published. In the Cloudflare dashboard, open Zero Trust, then
**Networks**, **Tunnels**, choose the tunnel, and add a **Published application route**:

| Field | Value |
|---|---|
| Hostname | `app.example.com` |
| Path | empty |
| Service | `http://127.0.0.1:8790` (your `COUPON_CLIPPER_PORT`) |
| HTTP Host header override | unset |

`cloudflared` must reach the server: it runs in host network mode on the app host, so loopback
works. The default `COUPON_CLIPPER_BIND` of `0.0.0.0` also serves the LAN. The server never
trusts a request by address when it carries a Cloudflare header (`Cf-Ray`, `Cf-Connecting-Ip`,
or `Cf-Access-Jwt-Assertion`), so loopback being trusted does not open the tunnel. See
[`api.md`](api.md) "Auth".

## 3. The Access application and a service token

Without Access settings the server refuses everything that arrives through the tunnel, which is
the safe default. To let the extension use the public name:

1. **Application.** In Zero Trust, **Access**, **Applications**, **Add an application**, choose
   **Self-hosted**. Name it `coupon-clipper`, set the hostname `app.example.com` with the path
   empty, and add an **Allow** policy that lets in your email (one-time PIN is fine). That policy
   is for you opening the status page in a browser.
2. **Copy the AUD tag** from the application's overview, and the team domain (the part before
   `.cloudflareaccess.com` in your Access login URL). Put them in conf.d, then restart:
   ```sh
   vim /etc/conf.d/coupon-clipper
   # CF_ACCESS_TEAM_DOMAIN="team.example.cloudflareaccess.com"
   # CF_ACCESS_AUD="the-aud-tag-from-the-application"
   rc-service coupon-clipper restart
   ```
   The AUD here is the server application's. The MCP sidecar has its own application and its
   own AUD ([`mcp-setup.md`](mcp-setup.md)); do not reuse one for the other.
3. **Service token** (for the extension away from home). In Zero Trust, **Access**,
   **Service Auth**, **Create Service Token**. Name it `coupon-clipper-extension` and choose a
   duration. Copy the **Client ID** and **Client Secret** now, because the secret is shown
   once. Then edit the application's policies and add a second policy: action **Service Auth**,
   with an **Include** rule of **Service Token** set to that token. A token that is not in a
   Service Auth policy is refused at the edge.
4. Test from any machine, with your own values in the two headers:
   ```sh
   curl -si https://app.example.com/api/v1/schema-version | head -3
   # expect: a 302 redirect to the Access sign-in, never the JSON
   curl -si https://app.example.com/api/v1/schema-version \
     -H "CF-Access-Client-Id: <client id>" -H "CF-Access-Client-Secret: <client secret>" | head -3
   # expect: HTTP 200 and {"schema_version": ...}
   ```
   Not `/healthz`: the server answers it without a login, so it would not show that the server
   accepts the token.

The token's client ID and secret go only in the extension's options on each machine (stored in
`chrome.storage.local`, never in Chrome Sync) and wherever you keep your own secrets. They do not
go in the repo, in `deploy.env`, or in conf.d: the server never sees the secret, only the signed
identity Access derives from it. To revoke a machine or a lost laptop, delete the token in Zero
Trust and create a new one.

## 4. The extension's address: at home and away

The options page holds one server URL. Pick one of these.

| Setup | Server URL | Token | Notes |
|---|---|---|---|
| **One address everywhere** (simplest) | `https://app.example.com` | Fill in both fields | Works on the LAN and away. Traffic goes through Cloudflare even at home. |
| **LAN only** | `http://192.0.2.10:8790` | Leave empty | Works only at home. Away, runs cannot reach the server: they still clip, queue the clip events and the run record in the browser (up to 2,000 items, oldest dropped first), and send them on the next run that reaches the server. Receipt sync waits for the server. |
| **Switch by hand** | change it when you travel | Keep the token saved | After changing the URL, click **Save** and **Allow** again for the new address. |

The queue is why a laptop that is away and has no token set is not a disaster. It is also why
the "one address everywhere" setup is the better default: nothing queues.

The LAN address needs the machine's address to fall inside `COUPON_CLIPPER_TRUSTED_NETWORKS`.
If the LAN URL uses a name instead of an IP address (`http://apphost.example.com:8790`), that
name must be in `COUPON_CLIPPER_LAN_HOSTS`.
The public address needs the Access settings in section 3. Whichever you use, Chrome asks for
permission to that origin when you click **Save**, as described in
[`extension-install.md`](extension-install.md).

## 5. Backups and upgrades

Before the first extension run, and before any upgrade, take a copy of the database:

```sh
rc-service coupon-clipper stop
cp -a /var/lib/coupon-clipper/coupon-clipper.db /root/coupon-clipper.db.before-first-run
ls /var/lib/coupon-clipper/    # copy any -wal file beside the database too
rc-service coupon-clipper start
```

This is your way back if the first run loads data you do not want, for example duplicate
receipts: stop the service, copy the file back over the database (and remove any leftover
`-wal` and `-shm` files beside it), and start the service.

Upgrade: `git pull` in the checkout, then `sh deploy/setup-coupon-clipper.sh` again. On a host
where ha-deploy deploys the server, that upgrades only the sidecar: see the README's "Continuous
deployment" section. Reload the
extension on each machine after pulling there (extension-install, "To update later").

To stop everything: `rc-service coupon-clipper stop` and `rc-update del coupon-clipper`. The
extension then clips on its own and queues what it cannot send.

## 6. The assistant

Once the server is up and has data, set up the sidecar with [`mcp-setup.md`](mcp-setup.md) so
Claude can answer "anything good this week?". It reads only; nothing in this repo gives Claude a
way to clip or change anything.
