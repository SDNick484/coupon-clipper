# coupon-clipper: rules for working in this repo

The design is `docs/superpowers/specs/2026-12-02-coupon-clipper-design.md`. Read the sections
your change touches before starting.

## Verification gate

Run from the repo root, in the foreground, and fix until all of it passes. CI
(`.github/workflows/ci.yml`) runs exactly these commands.

```sh
python3.12 -m venv .venv                       # once (CI also runs 3.14: python3.14 -m venv .venv314)
.venv/bin/pip install -e "server[dev]" -e "mcp[dev]"
.venv/bin/python -m ruff check server mcp
.venv/bin/python -m ruff format --check server mcp
.venv/bin/python -m pytest server
.venv/bin/python -m pytest mcp
.venv/bin/python mcp/scripts/sync_shared.py --check
sh deploy/test-installer.sh
node --test 'extension/**/*.test.js'           # Node 22 or newer, no npm install
```

- The extension has no dependencies and no build step: only Node's built-in `node:test` and
  `node:assert`. Quote the glob, because Node 22 treats a bare `extension/` argument as a file.
- Always use `.venv/bin/python -m ...`, never a bare `python`, `pytest`, or `ruff`: another
  interpreter may have a different checkout installed.
- Never skip, delete, or loosen a test to get green. A test skipped because a tool is missing
  is not a pass.
- Never commit with `--no-verify`. If a commit hook fails, fix what it reports.

## Privacy (the repo is public)

- Fixtures, examples, and docs use synthetic data only: made-up UPCs and BPNs, `store_id`
  `9999`, addresses and hosts on `example.com`, and RFC 5737 addresses (`192.0.2.0/24`,
  `198.51.100.0/24`, `203.0.113.0/24`).
- Never write real names, street addresses, loyalty (Club Card) numbers, receipts, LAN
  or other private network addresses, hostnames, hypervisor VM or container IDs, Cloudflare
  AUD tags, tunnel IDs, tokens, or any other credential. Call the server machine "the app
  host".
- Instance values live in git-ignored `deploy/deploy.env` or in `/etc/conf.d/coupon-clipper`
  on the app host, never in tracked files.
- Real CSV exports never enter the repo. `.gitignore` covers `*.csv` at the root and under
  `data/`; test fixtures live in `server/tests/fixtures/` and are synthetic.
- Safeway's per-site header values (API key, client ID and secret) are read at runtime from
  the page. Never commit them.
- Do not copy code from smkent/safeway-coupons (GPL). Reading it is fine; this repo is MIT.
- Borrowing from CouponSweep (MIT, github.com/MrClumzy88/couponsweep) is allowed. Any file that
  copies code from it keeps CouponSweep's MIT notice at the top, and `NOTICE` lists it.

## What changes together

- **A new route:** its tests (including the auth rule where it matters) and its entry in
  `docs/api.md`. Register its blueprint in `server/coupon_clipper/app.py` with one line.
- **A new table or column:** a new numbered file in `server/coupon_clipper/migrations/` (never
  edit a migration that is on `main`) and a test in `server/tests/test_db.py`. Every table
  carries `vendor`. If two branches both add migration `NNNN`, the one merged second renumbers.
- **A new setting:** `DEFAULTS` in `server/coupon_clipper/config.py`, the settings table in
  `README.md`, and the installer's conf.d template (which only ever adds missing keys).
- **A changed ingest payload or route:** the server side above, plus `extension/lib/server-client.js`,
  the normalizers in `extension/vendors/`, and their tests in `extension/test/`.
- **A new route the assistant should see, or a change to one it reads:** the sidecar's tool in
  `mcp/src/coupon_clipper_mcp/server.py`, its test in `mcp/tests/test_server.py`, and
  `docs/mcp-setup.md`. The sidecar has read tools only and its client can only GET; never add a
  write tool.
- **A new sidecar setting:** `deploy/coupon-clipper-mcp.confd`, the export list in
  `deploy/coupon-clipper-mcp.initd`, and the settings table in `docs/mcp-setup.md`.
- **Anything `/healthz` answers, or a route answered without a login:** `/healthz` is the only one
  (`PUBLIC_ENDPOINTS` in `server/coupon_clipper/auth.py`) and gives `status` and `commit`, no more.
  A change there is a security decision: `server/tests/test_health.py`, `docs/api.md`, and the PR
  description say what an anonymous caller now sees.
- **How the server is built, started, or installed:** the installer
  (`deploy/setup-coupon-clipper.sh`) and the release build (`deploy/release/build.sh`) install the
  same packages, and `deploy/coupon-clipper.initd` serves both layouts. A new system package goes in
  the installer and in `deploy/app.toml`; a new file in `deploy/` goes in the manifest's
  `ignore_paths` unless a release needs it. `server/tests/test_release.py` checks these, and
  `deploy/release/rehearse.sh` (CI job `release`) runs them with the real deployer.
- **A renamed CI job:** the `checks=` names in the README's registry line and in
  `deploy/release/rehearse.sh`, and the owner's registry on the host.
- **The non-product rule** lives only in `server/coupon_clipper/nonproduct.py`, with its
  tests.

## Synced code

`mcp/` holds copies of shared code from `SDNick484/mcp-server-shared` (under
`mcp/src/coupon_clipper_mcp/`, `mcp/tests/`, and `mcp/deploy/alpine/`), written by
`mcp/scripts/sync_shared.py` and pinned in `mcp/shared.lock`. Never hand-edit a synced copy:
change it in the shared repo, then run `python scripts/sync_shared.py --update` from `mcp/`.
`--check` (in the gate) fails if a copy differs from the lock.

## Conventions

- Python 3.12 and 3.14, Flask, SQLite. Code must run on both; CI tests both. Money is integer
  cents in `_cents` columns. Server timestamps are UTC ISO 8601 ending in `Z`; receipt dates and
  times are store-local.
- Tests use the shared fixtures in `server/tests/conftest.py` (`app`, `client`, `db`, `api`,
  `make_jwt`, `build_app`, `make_api`) rather than building their own.
- Init system is OpenRC and the installer targets Alpine. Never systemd. Any instruction
  that names an editor uses `vim`.
- Commits: `Nick Andrade <SDNick484@users.noreply.github.com>`. PR text uses the Oxford comma
  and no en or em dashes.
