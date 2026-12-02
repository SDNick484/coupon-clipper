# coupon-clipper

Clips every Safeway digital coupon on your account ahead of a trip, keeps your purchase history
past Safeway's 12-month window, and ranks this week's deals against what your household
actually buys. A Chrome extension does the clipping inside your own signed-in Safeway session
and pushes what it sees to a small Flask and SQLite server, and a read-only MCP sidecar lets
Claude answer "anything good this week?"

The design is in
[`docs/superpowers/specs/2026-12-02-coupon-clipper-design.md`](docs/superpowers/specs/2026-12-02-coupon-clipper-design.md).
What's known about Safeway's private web API is in [`docs/safeway-api.md`](docs/safeway-api.md).

Status: early. The server scaffold (schema, migrations, CSV import, and auth) is here. The
ingest and read APIs, the installer, the extension, and the MCP sidecar are still to come.

## Layout

```
server/                     Flask app, Python 3.12, package coupon_clipper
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
docs/api.md                 every HTTP route and the auth rule
```

## Running the gate

From the repo root, with Python 3.12:

```sh
python3.12 -m venv .venv
.venv/bin/pip install -e "server[dev]"
.venv/bin/python -m ruff check server
.venv/bin/python -m ruff format --check server
.venv/bin/python -m pytest server
```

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

## Importing an existing CSV export

```sh
coupon-clipper import-csv --receipts receipts.csv --line-items line_items.csv
```

It creates or upgrades the database first, validates both files completely, and then imports
them in one transaction, so a bad file changes nothing. Running it again is safe: receipts
already in the database are skipped. Keep real exports out of the repo; `.gitignore` covers
`*.csv` at the root and under `data/`.

`coupon-clipper migrate` creates or upgrades the database on its own.

## License

MIT. See [LICENSE](LICENSE).
