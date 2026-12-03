"""The account fingerprint (v2 design section 5.2): one account per store.

The wire contract is shared with the extension (issue #39) and must not drift:

* ``GET /api/v1/fingerprint-salt?vendor=<v>`` answers ``{"vendor": v, "salt": <64 lowercase
  hex>}``, created on the first call and the same afterwards.
* ``X-Account-Fingerprint: <64 lowercase hex>`` is HMAC-SHA-256 of the account ID (UTF-8)
  keyed with the salt's bytes, sent on every ingest request for that vendor.
* No pin: the request pins it. A different digest: 409 ``{"error": "account_mismatch",
  "vendor": v}``, nothing written, no lease. No header: as in v1.
* ``coupon-clipper repin --vendor v`` clears the pin.

Every value is synthetic: the account IDs below are made up.
"""

from __future__ import annotations

import hashlib
import hmac
import re

import pytest

from coupon_clipper import cli, fingerprint

ACCOUNT = "example-guest-0001"
OTHER_ACCOUNT = "example-guest-0002"
AT = "2026-12-02T18:00:00Z"


def salt(api, vendor="target"):
    response = api.get(f"/api/v1/fingerprint-salt?vendor={vendor}")
    assert response.status_code == 200
    return response.get_json()["salt"]


def digest_for(salt_hex: str, account_id: str) -> str:
    """The contract, computed independently of ``fingerprint.digest``."""
    return hmac.new(bytes.fromhex(salt_hex), account_id.encode("utf-8"), hashlib.sha256).hexdigest()


def as_account(api, account_id, vendor="target"):
    return {fingerprint.HEADER: digest_for(salt(api, vendor), account_id)}


def count(db, table):
    return db.execute(f"SELECT count(*) FROM {table}").fetchone()[0]


def pinned(db, vendor="target"):
    row = db.execute(
        "SELECT pinned_digest FROM account_fingerprints WHERE vendor = ?", (vendor,)
    ).fetchone()
    return row[0] if row else None


def lease(api, headers=None, vendor="target", machine="laptop"):
    return api.post(
        "/api/v1/runs/lease", json={"vendor": vendor, "machine": machine}, headers=headers or {}
    )


# The salt --------------------------------------------------------------------------------------


def test_salt_is_created_once_and_then_the_same(api, db):
    first = api.get("/api/v1/fingerprint-salt?vendor=target").get_json()
    assert list(first) == ["vendor", "salt"]
    assert first["vendor"] == "target"
    assert re.fullmatch(r"[0-9a-f]{64}", first["salt"])
    assert salt(api) == first["salt"]
    # Each vendor has its own.
    assert salt(api, "lunardis") != first["salt"]
    assert salt(api, "safeway") != first["salt"]
    assert count(db, "account_fingerprints") == 3
    assert pinned(db) is None  # asking for the salt pins nothing


@pytest.mark.parametrize(
    ("query", "field", "message"),
    [
        ("", "query.vendor", "required"),
        ("?vendor=nosuch", "query.vendor", "unknown vendor"),
        ("?vendor=target&vendor=target", "query.vendor", "given more than once"),
        ("?vendor=target&machine=laptop", "query.machine", "unknown parameter"),
    ],
)
def test_salt_query_is_checked(api, db, query, field, message):
    response = api.get(f"/api/v1/fingerprint-salt{query}")
    assert response.status_code == 400
    assert {"field": field, "message": message} in response.get_json()["details"]
    assert count(db, "account_fingerprints") == 0


def test_salt_follows_the_auth_rule(api, db):
    path = "/api/v1/fingerprint-salt?vendor=target"
    assert api.get(path, via="tunnel", jwt=None).status_code == 401
    assert api.get(path, via="outside").status_code == 401
    assert api.get(path, via="tunnel", jwt=api.make_jwt(aud=["other"])).status_code == 403
    assert count(db, "account_fingerprints") == 0
    assert api.get(path, via="tunnel").status_code == 200


def test_salt_route_is_get_only(api):
    assert api.post("/api/v1/fingerprint-salt?vendor=target").status_code == 405
    assert api.delete("/api/v1/fingerprint-salt?vendor=target").status_code == 405


def test_digest_matches_the_contract():
    salt_hex = "00" * 31 + "01"
    assert fingerprint.digest(salt_hex, ACCOUNT) == digest_for(salt_hex, ACCOUNT)
    # Keyed with the salt's bytes, not its hex text.
    text_keyed = hmac.new(salt_hex.encode(), ACCOUNT.encode(), hashlib.sha256).hexdigest()
    assert fingerprint.digest(salt_hex, ACCOUNT) != text_keyed


# Pinning ---------------------------------------------------------------------------------------


def test_first_header_pins_and_the_same_account_passes(api, db):
    mine = as_account(api, ACCOUNT)
    assert lease(api, mine).status_code == 200
    assert pinned(db) == mine[fingerprint.HEADER]
    assert db.execute(
        "SELECT pinned_at FROM account_fingerprints WHERE vendor = 'target'"
    ).fetchone()[0]
    assert lease(api, mine).status_code == 200
    run = {"vendor": "target", "machine": "laptop", "started_at": AT, "status": "ok"}
    assert api.post("/api/v1/runs", json=run, headers=mine).status_code == 201


def test_a_different_account_is_refused_on_the_lease(api, db):
    assert lease(api, as_account(api, ACCOUNT)).status_code == 200
    api.delete("/api/v1/runs/lease?vendor=target&machine=laptop")
    response = lease(api, as_account(api, OTHER_ACCOUNT), machine="desktop")
    assert response.status_code == 409
    assert response.get_json() == {"error": "account_mismatch", "vendor": "target"}
    assert count(db, "run_leases") == 0  # no lease granted
    assert pinned(db) == as_account(api, ACCOUNT)[fingerprint.HEADER]  # the pin did not move


def mismatch_requests():
    """Every ingest route for Target, each with a body that would write something."""
    receipt = {
        "receipt_id": "T-1",
        "purchase_date": "2026-11-20",
        "line_items": [{"tcin": "00000001", "name": "x", "quantity": 1, "weight_item": False}],
    }
    offer = {"offer_id": "9000001", "program": "circle_coupon", "status": "unclipped"}
    event = {"offer_id": "9000001", "clipped_at": AT, "result": "ok"}
    return [
        ("GET", "/api/v1/known-receipts?vendor=target", None),
        ("POST", "/api/v1/receipts", {"vendor": "target", "receipts": [receipt]}),
        ("POST", "/api/v1/offers", {"vendor": "target", "offers": [offer]}),
        (
            "POST",
            "/api/v1/clip-events",
            {"vendor": "target", "machine": "laptop", "events": [event]},
        ),
        ("GET", "/api/v1/price-targets?vendor=target", None),
        ("POST", "/api/v1/prices", {"vendor": "target", "store_id": "9999", "observations": []}),
        ("POST", "/api/v1/runs/lease", {"vendor": "target", "machine": "laptop"}),
        ("DELETE", "/api/v1/runs/lease?vendor=target&machine=laptop", None),
        ("POST", "/api/v1/save-plan", {"vendor": "target", "slots": 75, "reserve": 5, "saved": []}),
        (
            "POST",
            "/api/v1/runs",
            {"vendor": "target", "machine": "laptop", "started_at": AT, "status": "ok"},
        ),
    ]


WRITTEN = ("receipts", "line_items", "products", "offers", "clip_events", "stores", "runs")


@pytest.mark.parametrize(("method", "path", "body"), mismatch_requests())
def test_a_different_account_is_refused_on_every_ingest_route_and_writes_nothing(
    api, db, method, path, body
):
    assert (
        api.get(
            "/api/v1/known-receipts?vendor=target", headers=as_account(api, ACCOUNT)
        ).status_code
        == 200
    )
    before = {table: count(db, table) for table in (*WRITTEN, "run_leases")}
    kwargs = {"json": body} if body is not None else {}
    response = api.open(method, path, headers=as_account(api, OTHER_ACCOUNT), **kwargs)
    assert response.status_code == 409
    assert response.get_json() == {"error": "account_mismatch", "vendor": "target"}
    assert {table: count(db, table) for table in before} == before
    # The pinned account itself gets through.
    assert api.open(method, path, headers=as_account(api, ACCOUNT), **kwargs).status_code in (
        200,
        201,
    )


@pytest.mark.parametrize(("method", "path", "body"), mismatch_requests())
def test_no_header_behaves_as_in_v1(api, db, method, path, body):
    lease(api, as_account(api, ACCOUNT))  # pinned to one account
    api.delete("/api/v1/runs/lease?vendor=target&machine=laptop", headers=as_account(api, ACCOUNT))
    kwargs = {"json": body} if body is not None else {}
    assert api.open(method, path, **kwargs).status_code in (200, 201)
    assert pinned(db) == as_account(api, ACCOUNT)[fingerprint.HEADER]


def test_no_header_never_pins(api, db):
    salt(api)
    assert lease(api).status_code == 200
    assert pinned(db) is None


def test_pins_are_per_vendor(api, db):
    assert lease(api, as_account(api, ACCOUNT, "target"), vendor="target").status_code == 200
    # Another store's account is pinned separately, against its own salt.
    other = as_account(api, OTHER_ACCOUNT, "lunardis")
    assert lease(api, other, vendor="lunardis").status_code == 200
    assert pinned(db, "lunardis") == other[fingerprint.HEADER]
    assert pinned(db, "safeway") is None


def test_a_refused_request_does_not_pin(api, db):
    bad = {"vendor": "target", "receipts": [{"receipt_id": "T-1"}]}
    response = api.post("/api/v1/receipts", json=bad, headers=as_account(api, ACCOUNT))
    assert response.status_code == 400
    assert pinned(db) is None


def test_a_header_before_any_salt_creates_it_and_pins(api, db):
    header = {fingerprint.HEADER: "ab" * 32}
    assert lease(api, header).status_code == 200
    assert pinned(db) == "ab" * 32
    assert re.fullmatch(r"[0-9a-f]{64}", salt(api))


@pytest.mark.parametrize(
    "value",
    ["AB" * 32, "ab" * 31, "ab" * 33, "zz" * 32, "", " " + "ab" * 32, "sha256=" + "ab" * 32],
)
def test_a_malformed_header_is_refused(api, db, value):
    response = lease(api, {fingerprint.HEADER: value})
    assert response.status_code == 400
    assert response.get_json()["details"] == [
        {"field": f"header.{fingerprint.HEADER}", "message": "must be 64 lowercase hex digits"}
    ]
    assert count(db, "run_leases") == 0
    assert pinned(db) is None


def test_a_repeated_header_is_refused(api, db):
    digest = as_account(api, ACCOUNT)[fingerprint.HEADER]
    response = api.client.post(
        "/api/v1/runs/lease",
        json={"vendor": "target", "machine": "laptop"},
        headers=[(fingerprint.HEADER, digest), (fingerprint.HEADER, digest)],
        environ_base={"REMOTE_ADDR": api.LAN_ADDR},
    )
    assert response.status_code == 400
    assert count(db, "run_leases") == 0


def test_the_header_does_not_stand_in_for_auth(api, db):
    assert (
        api.post(
            "/api/v1/runs/lease",
            json={"vendor": "target", "machine": "laptop"},
            headers={fingerprint.HEADER: "ab" * 32},
            via="tunnel",
            jwt=None,
        ).status_code
        == 401
    )
    assert pinned(db) is None


# Re-pinning through the CLI --------------------------------------------------------------------


def test_repin_clears_the_pin_so_the_next_request_pins_again(api, db, app, capsys):
    assert lease(api, as_account(api, ACCOUNT)).status_code == 200
    api.delete("/api/v1/runs/lease?vendor=target&machine=laptop")
    old_salt = salt(api)
    assert lease(api, as_account(api, OTHER_ACCOUNT)).status_code == 409

    assert cli.main(["repin", "--vendor", "target", "--db", app.config["DATABASE"]]) == 0
    assert "target: account pin cleared" in capsys.readouterr().out
    assert pinned(db) is None
    assert salt(api) == old_salt  # the salt stays

    assert lease(api, as_account(api, OTHER_ACCOUNT)).status_code == 200
    assert pinned(db) == as_account(api, OTHER_ACCOUNT)[fingerprint.HEADER]


def test_repin_with_nothing_pinned(app, capsys):
    assert cli.main(["repin", "--vendor", "lunardis", "--db", app.config["DATABASE"]]) == 0
    assert "lunardis: no account was pinned" in capsys.readouterr().out


def test_repin_refuses_an_unknown_vendor(app, capsys):
    assert cli.main(["repin", "--vendor", "nosuch", "--db", app.config["DATABASE"]]) == 1
    assert "unknown vendor" in capsys.readouterr().err


def test_repin_needs_a_vendor(app):
    with pytest.raises(SystemExit):
        cli.main(["repin", "--db", app.config["DATABASE"]])


def test_no_route_changes_a_pin(app):
    """Re-pinning is a CLI command only: the one fingerprint route is the salt, and it is GET."""
    found = {
        rule.rule: rule.methods - {"HEAD", "OPTIONS"}
        for rule in app.url_map.iter_rules()
        if "fingerprint" in rule.rule or "pin" in rule.rule.split("/")[-1]
    }
    assert found == {"/api/v1/fingerprint-salt": {"GET"}}
