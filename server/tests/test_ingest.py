"""The ingest routes (design sections 5.4 and 6.5): validation, size limits, de-duplication,
the run lease, and the auth rule. Every value is synthetic."""

from __future__ import annotations

import io
import json
from datetime import UTC, date, datetime, timedelta

import pytest

from coupon_clipper import ingest

T0 = datetime(2026, 12, 2, 18, 0, 0, tzinfo=UTC)


@pytest.fixture
def clock(monkeypatch):
    """A settable clock in place of ``ingest.now``."""

    class Clock:
        current = T0

        def advance(self, **kwargs):
            self.current += timedelta(**kwargs)

    c = Clock()
    monkeypatch.setattr(ingest, "now", lambda: c.current)
    return c


def line_item(**changes):
    item = {
        "upc": "000000001001",
        "bpn": "100000001",
        "name": "Example Diet Cola 12 Pack",
        "department": "Beverages",
        "quantity": 1,
        "weight_item": False,
        "regular_price_cents": 899,
        "discount_cents": 200,
        "reduced_price_cents": 699,
        "regular_total_cents": 899,
        "discount_total_cents": 200,
        "reduced_total_cents": 699,
        "discounts": [
            {"type": "Savings", "amount_cents": 68},
            {"type": "Savings", "amount_cents": 7},
            {"type": "Sale Savings", "amount_cents": 125},
        ],
    }
    item.update(changes)
    return item


def receipt(receipt_id="900000000101", **changes):
    r = {
        "receipt_id": receipt_id,
        "purchase_date": "2026-11-20",
        "purchase_time": "18:57",
        "store_id": "9999",
        "item_count": 3,
        "regular_total_cents": 1453,
        "discount_total_cents": 200,
        "final_total_cents": 1263,
        "tax_cents": 10,
        "basket_discount_cents": None,
        "line_items": [
            line_item(),
            line_item(
                upc="4048",
                bpn=None,
                name="Example Bananas",
                department="Produce",
                quantity=1.45,
                weight_item=True,
                regular_price_cents=69,
                discount_cents=0,
                reduced_price_cents=69,
                regular_total_cents=100,
                discount_total_cents=0,
                reduced_total_cents=100,
                discounts=[],
            ),
            line_item(
                upc="22147",
                bpn=None,
                name="Bag Charge",
                department=None,
                regular_price_cents=10,
                discount_cents=0,
                reduced_price_cents=10,
                regular_total_cents=10,
                discount_total_cents=0,
                reduced_total_cents=10,
                discounts=None,
            ),
        ],
    }
    r.update(changes)
    return r


def offer(offer_id="1000001", **changes):
    o = {
        "offer_id": offer_id,
        "program": "MF",
        "program_type": "ITEM_DISCOUNT",
        "name": "Example Cola",
        "brand": "Example Cola",
        "description": "Save on any one Example Cola 12 pack.",
        "category": "Beverages",
        "value_text": "$1.00 OFF",
        "usage_type": "O",
        "starts_at": "2026-11-01T07:00:00.000Z",
        "ends_at": "2026-12-31T07:59:59.000Z",
        "status": "unclipped",
    }
    o.update(changes)
    return o


def post(api, path, body, **kwargs):
    return api.post(path, json=body, **kwargs)


def post_receipts(api, *receipts):
    return post(api, "/api/v1/receipts", {"vendor": "safeway", "receipts": list(receipts)})


def post_offers(api, *offers):
    return post(api, "/api/v1/offers", {"vendor": "safeway", "offers": list(offers)})


def claim(api, machine="laptop"):
    return post(api, "/api/v1/runs/lease", {"vendor": "safeway", "machine": machine})


def release(api, machine="laptop"):
    return api.delete(f"/api/v1/runs/lease?vendor=safeway&machine={machine}")


def count(db, table):
    return db.execute(f"SELECT count(*) FROM {table}").fetchone()[0]


# Auth: every ingest route is behind the app-wide rule ----------------------------------------

ROUTES = [
    ("GET", "/api/v1/known-receipts?vendor=safeway", None),
    ("GET", "/api/v1/fingerprint-salt?vendor=safeway", None),
    ("POST", "/api/v1/receipts", {"vendor": "safeway", "receipts": []}),
    ("POST", "/api/v1/offers", {"vendor": "safeway", "offers": [offer()]}),
    ("POST", "/api/v1/clip-events", {"vendor": "safeway", "machine": "laptop", "events": []}),
    ("GET", "/api/v1/price-targets?vendor=safeway", None),
    ("POST", "/api/v1/prices", {"vendor": "safeway", "store_id": "9999", "observations": []}),
    ("POST", "/api/v1/runs/lease", {"vendor": "safeway", "machine": "laptop"}),
    ("DELETE", "/api/v1/runs/lease?vendor=safeway&machine=laptop", None),
    (
        "POST",
        "/api/v1/runs",
        {"vendor": "safeway", "machine": "laptop", "started_at": "2026-12-02T18:00:00Z"}
        | {"status": "ok"},
    ),
]


@pytest.mark.parametrize(("method", "path", "body"), ROUTES)
def test_routes_follow_the_auth_rule(api, db, method, path, body):
    kwargs = {"json": body} if body is not None else {}
    assert api.open(method, path, via="tunnel", jwt=None, **kwargs).status_code == 401
    assert api.open(method, path, via="outside", **kwargs).status_code == 401
    bad = api.make_jwt(aud=["some-other-application"])
    assert api.open(method, path, via="tunnel", jwt=bad, **kwargs).status_code == 403
    # Nothing was written by the refused requests.
    for table in ("receipts", "offers", "runs", "run_leases", "account_fingerprints"):
        assert count(db, table) == 0
    assert api.open(method, path, **kwargs).status_code in (200, 201)
    if method == "POST" and path.endswith("/lease"):
        release(api)
    assert api.open(method, path, via="tunnel", **kwargs).status_code in (200, 201)
    token = api.make_jwt(email=None, common_name="0000test.access")
    assert api.open(method, path, via="tunnel", jwt=token, **kwargs).status_code in (200, 201)


# Request shape: content type, JSON, size --------------------------------------------------------


@pytest.mark.parametrize("path", [p for m, p, _b in ROUTES if m == "POST"])
def test_post_routes_need_json(api, path):
    response = api.post(path, data="vendor=safeway", content_type="text/plain")
    assert response.status_code == 415
    assert response.get_json() == {"error": "Content-Type must be application/json"}


@pytest.mark.parametrize(
    "raw",
    [
        b"",
        b"{",
        b"[]",
        b'"safeway"',
        b'{"vendor": "safeway", "vendor": "other", "receipts": []}',
        b'{"vendor": "safeway", "receipts": [], "x": NaN}',
        b'{"vendor": "safeway", "receipts": [], "x": Infinity}',
        b'{"vendor": "safe\xffway", "receipts": []}',
        b"[" * 100_000 + b"]" * 100_000,
    ],
)
def test_malformed_json_is_refused(api, db, raw):
    response = api.post("/api/v1/receipts", data=raw, content_type="application/json")
    assert response.status_code == 400
    assert count(db, "receipts") == 0


def test_query_parameters_are_refused_on_posts(api):
    response = api.post("/api/v1/receipts?debug=1", json={"vendor": "safeway", "receipts": []})
    assert response.status_code == 400
    assert response.get_json()["details"] == [
        {"field": "query.debug", "message": "unknown parameter"}
    ]


@pytest.mark.parametrize(
    ("path", "limit"),
    [
        ("/api/v1/receipts", ingest.RECEIPTS_MAX_BYTES),
        ("/api/v1/offers", ingest.OFFERS_MAX_BYTES),
        ("/api/v1/clip-events", ingest.CLIP_EVENTS_MAX_BYTES),
        ("/api/v1/prices", ingest.PRICES_MAX_BYTES),
        ("/api/v1/runs/lease", ingest.LEASE_MAX_BYTES),
        ("/api/v1/runs", ingest.RUNS_MAX_BYTES),
    ],
)
def test_bodies_over_the_route_limit_are_refused(api, db, path, limit):
    body = json.dumps({"vendor": "safeway", "pad": "x" * limit}).encode()
    response = api.post(path, data=body, content_type="application/json")
    assert response.status_code == 413
    assert response.get_json() == {"error": "request body too large", "limit_bytes": limit}
    assert count(db, "run_leases") == 0


def test_body_without_content_length_is_still_limited(api):
    body = b'{"vendor": "safeway", "machine": "' + b"x" * (2 * ingest.LEASE_MAX_BYTES) + b'"}'
    response = api.post(
        "/api/v1/runs/lease",
        input_stream=io.BytesIO(body),
        content_type="application/json",
        environ_overrides={"wsgi.input_terminated": True},
    )
    assert response.status_code == 413


def test_body_under_the_app_ceiling_but_over_the_route_limit(api):
    # The lease route allows 4 KiB though the app-wide ceiling is 4 MiB.
    response = claim(api, machine="x" * (ingest.LEASE_MAX_BYTES + 1))
    assert response.status_code == 413


# Known receipts ------------------------------------------------------------------------------


def test_known_receipts(api):
    assert api.get("/api/v1/known-receipts?vendor=safeway").get_json() == {
        "vendor": "safeway",
        "receipt_ids": [],
    }
    post_receipts(api, receipt("900000000102"), receipt("900000000101"))
    body = api.get("/api/v1/known-receipts?vendor=safeway").get_json()
    assert body["receipt_ids"] == ["900000000101", "900000000102"]


@pytest.mark.parametrize(
    ("query", "field", "message"),
    [
        ("", "query.vendor", "required"),
        ("?vendor=examplemart", "query.vendor", "unknown vendor"),
        ("?vendor=Safeway", "query.vendor", "has characters or a format that is not allowed"),
        ("?vendor=safeway&vendor=safeway", "query.vendor", "given more than once"),
        ("?vendor=safeway&limit=5", "query.limit", "unknown parameter"),
    ],
)
def test_known_receipts_query_is_checked(api, query, field, message):
    response = api.get(f"/api/v1/known-receipts{query}")
    assert response.status_code == 400
    assert {"field": field, "message": message} in response.get_json()["details"]


# Receipts -----------------------------------------------------------------------------------


def test_receipts_are_stored_with_line_items_and_discounts(api, db):
    response = post_receipts(api, receipt())
    assert response.status_code == 200
    assert response.get_json() == {"receipts_new": 1, "receipts_skipped": 0, "line_items_new": 3}

    row = db.execute("SELECT * FROM receipts").fetchone()
    assert row["vendor_receipt_id"] == "900000000101"
    assert row["purchase_date"] == "2026-11-20"
    assert row["purchase_time"] == "18:57"
    assert row["final_total_cents"] == 1263
    assert row["basket_discount_cents"] is None
    assert row["source"] == "extension"
    store = db.execute("SELECT vendor_store_id FROM stores WHERE id = ?", (row["store_id"],))
    assert store.fetchone()[0] == "9999"

    items = db.execute("SELECT * FROM line_items ORDER BY line_no").fetchall()
    assert [i["line_no"] for i in items] == [1, 2, 3]
    assert items[1]["quantity"] == 1.45 and items[1]["weight_item"] == 1
    discounts = db.execute(
        "SELECT seq, discount_type, amount_cents FROM line_item_discounts ORDER BY seq"
    ).fetchall()
    assert [tuple(d) for d in discounts] == [
        (1, "Savings", 68),
        (2, "Savings", 7),
        (3, "Sale Savings", 125),
    ]
    flags = dict(db.execute("SELECT upc, is_non_product FROM products").fetchall())
    assert flags == {"000000001001": 0, "4048": 0, "22147": 1}


def test_receipt_re_post_is_idempotent(api, db):
    post_receipts(api, receipt())
    response = post_receipts(api, receipt(), receipt("900000000102"))
    assert response.get_json() == {"receipts_new": 1, "receipts_skipped": 1, "line_items_new": 3}
    assert count(db, "receipts") == 2
    assert count(db, "line_items") == 6
    assert count(db, "products") == 3
    assert count(db, "stores") == 1


def test_receipt_minimal_fields(api, db):
    minimal = {
        "receipt_id": "900000000103",
        "purchase_date": "2026-11-21",
        "line_items": [
            {"upc": "4011", "name": "Item name not found", "quantity": 2, "weight_item": False}
        ],
    }
    assert post_receipts(api, minimal).status_code == 200
    row = db.execute("SELECT store_id, purchase_time FROM receipts").fetchone()
    assert tuple(row) == (None, None)


def bad_receipt(path, value):
    """A receipt with one field (a dotted path into it) replaced, or removed for MISSING."""
    r = receipt()
    target = r
    parts = path.split(".")
    for part in parts[:-1]:
        target = target[int(part)] if part.isdigit() else target[part]
    if value is MISSING:
        del target[parts[-1]]
    else:
        target[parts[-1]] = value
    return r


MISSING = object()


@pytest.mark.parametrize(
    ("path", "value", "field", "message"),
    [
        ("receipt_id", MISSING, "receipts[0].receipt_id", "required"),
        ("receipt_id", None, "receipts[0].receipt_id", "required"),
        ("receipt_id", 900000000101, "receipts[0].receipt_id", "must be a string"),
        ("receipt_id", "", "receipts[0].receipt_id", "must not be empty"),
        (
            "receipt_id",
            "9" * 65,
            "receipts[0].receipt_id",
            "must be at most 64 characters",
        ),
        (
            "receipt_id",
            "9000 0001",
            "receipts[0].receipt_id",
            "has characters or a format that is not allowed",
        ),
        ("purchase_date", "2026-02-30", "receipts[0].purchase_date", "must be a real date"),
        ("purchase_date", "11/20/2026", "receipts[0].purchase_date", "must be a YYYY-MM-DD date"),
        ("purchase_time", "06:57 PM", "receipts[0].purchase_time", "must be a 24-hour HH:MM time"),
        ("purchase_time", "24:00", "receipts[0].purchase_time", "must be a 24-hour HH:MM time"),
        ("final_total_cents", 12.63, "receipts[0].final_total_cents", "must be a whole number"),
        ("final_total_cents", True, "receipts[0].final_total_cents", "must be a whole number"),
        ("final_total_cents", "1263", "receipts[0].final_total_cents", "must be a whole number"),
        (
            "final_total_cents",
            10**12,
            "receipts[0].final_total_cents",
            "must be from -10000000 to 10000000",
        ),
        ("item_count", -1, "receipts[0].item_count", "must be from 0 to 100000"),
        ("store_id", {"id": "9999"}, "receipts[0].store_id", "must be a string"),
        ("store", "9999", "receipts[0].store", "unknown field"),
        ("line_items", MISSING, "receipts[0].line_items", "required"),
        ("line_items", {}, "receipts[0].line_items", "must be a list"),
        (
            "line_items.0.upc",
            "0000 1001",
            "receipts[0].line_items[0].upc",
            "has characters or a format that is not allowed",
        ),
        (
            "line_items.0.tcin",
            "x" * 65,
            "receipts[0].line_items[0].tcin",
            "must be at most 64 characters",
        ),
        ("line_items.0.dpci", 860390, "receipts[0].line_items[0].dpci", "must be a string"),
        ("line_items.0.name", "  ", "receipts[0].line_items[0].name", "must not be empty"),
        (
            "line_items.0.name",
            "x" * 201,
            "receipts[0].line_items[0].name",
            "must be at most 200 characters",
        ),
        (
            "line_items.0.name",
            "Cola\x00",
            "receipts[0].line_items[0].name",
            "must not contain control characters",
        ),
        (
            "line_items.0.name",
            "Cola\nDiet",
            "receipts[0].line_items[0].name",
            "must not contain control characters",
        ),
        (
            "line_items.0.weight_item",
            0,
            "receipts[0].line_items[0].weight_item",
            "must be true or false",
        ),
        (
            "line_items.0.weight_item",
            "false",
            "receipts[0].line_items[0].weight_item",
            "must be true or false",
        ),
        (
            "line_items.0.quantity",
            -1,
            "receipts[0].line_items[0].quantity",
            "must be from 0 to 100000",
        ),
        ("line_items.0.quantity", "1", "receipts[0].line_items[0].quantity", "must be a number"),
        ("line_items.0.raw", {"clubcard": "x"}, "receipts[0].line_items[0].raw", "unknown field"),
        (
            "line_items.0.discounts.0.amount_cents",
            0.68,
            "receipts[0].line_items[0].discounts[0].amount_cents",
            "must be a whole number",
        ),
        (
            "line_items.0.discounts.0.kind",
            "Savings",
            "receipts[0].line_items[0].discounts[0].kind",
            "unknown field",
        ),
        (
            "line_items.0.discounts",
            [{"type": "Savings", "amount_cents": 1}] * (ingest.MAX_DISCOUNTS + 1),
            "receipts[0].line_items[0].discounts",
            f"must have at most {ingest.MAX_DISCOUNTS} entries",
        ),
    ],
)
def test_receipt_validation(api, db, path, value, field, message):
    # A good receipt first: the bad one (at index 1) must keep both out.
    response = post_receipts(api, receipt("900000000100"), bad_receipt(path, value))
    assert response.status_code == 400
    body = response.get_json()
    assert body["error"] == "invalid request"
    field = field.replace("receipts[0]", "receipts[1]", 1)
    assert {"field": field, "message": message} in body["details"]
    # The good receipt in the same request was not written either.
    assert count(db, "receipts") == 0
    assert count(db, "products") == 0


@pytest.mark.parametrize(
    ("body", "field", "message"),
    [
        ({"receipts": []}, "vendor", "required"),
        ({"vendor": "examplemart", "receipts": []}, "vendor", "unknown vendor"),
        ({"vendor": "safeway"}, "receipts", "required"),
        ({"vendor": "safeway", "receipts": [], "machine": "laptop"}, "machine", "unknown field"),
        (
            {"vendor": "safeway", "receipts": [receipt()] * (ingest.MAX_RECEIPTS + 1)},
            "receipts",
            f"must have at most {ingest.MAX_RECEIPTS} entries",
        ),
        (
            {"vendor": "safeway", "receipts": [receipt(), receipt()]},
            "receipts[1].receipt_id",
            "repeated in this request",
        ),
    ],
)
def test_receipts_body_validation(api, db, body, field, message):
    response = post(api, "/api/v1/receipts", body)
    assert response.status_code == 400
    assert {"field": field, "message": message} in response.get_json()["details"]
    assert count(db, "receipts") == 0


def test_error_details_are_capped(api):
    receipts = [receipt(f"9{i:011d}", purchase_date="bad") for i in range(50)]
    response = post_receipts(api, *receipts)
    assert response.status_code == 400
    assert len(response.get_json()["details"]) == ingest.MAX_ERROR_DETAILS


# Offers -------------------------------------------------------------------------------------


def stored_offers(db):
    return {row["vendor_offer_id"]: row for row in db.execute("SELECT * FROM offers").fetchall()}


def test_offer_snapshot_records_new_offers(api, db, clock):
    response = post_offers(
        api,
        offer(),
        offer(
            "1000002",
            program="PD",
            program_type="CONTINUITY",
            promo_type="BASE",
            promo_subtype="PRODUCE",
            brand="When You Spend $20 on Produce",
            min_purchase_cents=2000,
            continuity={"progress": 7.5, "target": 20, "units": "USD"},
            status="clipped",
        ),
        offer("1000003", program="XY", usage_type="U"),
    )
    assert response.status_code == 200
    assert response.get_json() == {
        "offers_seen": 3,
        "offers_new": 3,
        "offers_changed": 0,
        "offers_unchanged": 0,
        "offers_expired": 0,
        "prices_observed": 0,
    }
    offers = stored_offers(db)
    first = offers["1000001"]
    assert first["starts_at"] == "2026-11-01T07:00:00Z"
    assert first["ends_at"] == "2026-12-31T07:59:59Z"
    assert first["first_seen"] == first["last_seen"] == "2026-12-02T18:00:00Z"
    assert first["status"] == "unclipped"
    assert first["value_text"] == "$1.00 OFF"
    continuity = offers["1000002"]
    assert continuity["status"] == "clipped"
    assert (continuity["continuity_progress"], continuity["continuity_target"]) == (7.5, 20)
    assert continuity["continuity_units"] == "USD"
    # Only the allowlisted programs (SC, MF, PD) are clip-eligible.
    assert {k: v["clip_eligible"] for k, v in offers.items()} == {
        "1000001": 1,
        "1000002": 1,
        "1000003": 0,
    }


def test_offer_snapshot_records_changed_and_expired_offers(api, db, clock):
    post_offers(api, offer("1000001"), offer("1000002"), offer("1000003"))
    clock.advance(hours=6)
    response = post_offers(
        api,
        offer("1000001"),  # unchanged
        offer("1000002", value_text="$2.00 OFF", status="clipped"),  # changed
        offer("1000004"),  # new; 1000003 is gone
    )
    assert response.get_json() == {
        "offers_seen": 3,
        "offers_new": 1,
        "offers_changed": 1,
        "offers_unchanged": 1,
        "offers_expired": 1,
        "prices_observed": 0,
    }
    offers = stored_offers(db)
    assert offers["1000001"]["first_seen"] == "2026-12-02T18:00:00Z"
    assert offers["1000001"]["last_seen"] == "2026-12-03T00:00:00Z"
    assert offers["1000002"]["value_text"] == "$2.00 OFF"
    assert offers["1000002"]["status"] == "clipped"
    assert offers["1000003"]["status"] == "expired"
    assert offers["1000003"]["last_seen"] == "2026-12-02T18:00:00Z"

    # An expired offer that comes back is current again.
    response = post_offers(api, offer("1000001"), offer("1000003"))
    assert response.get_json()["offers_changed"] == 1
    assert stored_offers(db)["1000003"]["status"] == "unclipped"


def test_offer_past_its_end_is_expired(api, db, clock):
    post_offers(api, offer(ends_at="2026-12-01T07:59:59Z"))
    assert stored_offers(db)["1000001"]["status"] == "expired"


def test_snapshot_that_moves_an_expired_offers_end_into_the_future_brings_it_back(api, db, clock):
    # The extension's end dates used to be the raw 19:00 UTC instant, so an offer expiring
    # "today" was stored as expired by late morning. The next snapshot carries the end of day.
    clock.advance(hours=2)  # 20:00 UTC, past the old 19:00 UTC end
    post_offers(api, offer(ends_at="2026-12-02T19:00:00.000Z", status="unclipped"))
    assert stored_offers(db)["1000001"]["status"] == "expired"

    response = post_offers(api, offer(ends_at="2026-12-03T07:59:59.999Z", status="unclipped"))
    assert response.get_json()["offers_changed"] == 1
    row = stored_offers(db)["1000001"]
    assert row["ends_at"] == "2026-12-03T07:59:59Z"
    assert row["status"] == "unclipped"

    # A clipped offer comes back as clipped.
    post_offers(api, offer("1000002", ends_at="2026-12-02T19:00:00.000Z", status="clipped"))
    assert stored_offers(db)["1000002"]["status"] == "expired"
    post_offers(api, offer("1000002", ends_at="2026-12-03T07:59:59.999Z", status="clipped"))
    assert stored_offers(db)["1000002"]["status"] == "clipped"


def test_offer_snapshot_re_post_is_idempotent(api, db, clock):
    snapshot = [offer("1000001"), offer("1000002")]
    post_offers(api, *snapshot)
    response = post_offers(api, *snapshot)
    assert response.get_json()["offers_unchanged"] == 2
    assert response.get_json()["offers_new"] == 0
    assert count(db, "offers") == 2


def test_offer_snapshot_is_per_vendor(api, db, clock):
    db.execute("INSERT INTO vendors (vendor, name) VALUES ('examplemart', 'Example Mart')")
    db.commit()
    post_offers(api, offer("1000001"))
    response = post(api, "/api/v1/offers", {"vendor": "examplemart", "offers": [offer("7")]})
    assert response.get_json()["offers_expired"] == 0
    assert stored_offers(db)["1000001"]["status"] == "unclipped"


@pytest.mark.parametrize(
    ("changes", "field", "message"),
    [
        ({"offer_id": None}, "offers[0].offer_id", "required"),
        ({"program": None}, "offers[0].program", "required"),
        (
            {"program": "SC;DROP"},
            "offers[0].program",
            "has characters or a format that is not allowed",
        ),
        ({"status": "U"}, "offers[0].status", "must be one of: unclipped, clipped"),
        ({"status": "expired"}, "offers[0].status", "must be one of: unclipped, clipped"),
        (
            {"ends_at": "1767254399000"},
            "offers[0].ends_at",
            "must be a UTC timestamp like 2026-01-02T03:04:05Z",
        ),
        (
            {"ends_at": "2026-12-31T07:59:59+00:00"},
            "offers[0].ends_at",
            "must be a UTC timestamp like 2026-01-02T03:04:05Z",
        ),
        ({"ends_at": "2026-13-31T07:59:59Z"}, "offers[0].ends_at", "must be a real date and time"),
        ({"description": "x" * 2001}, "offers[0].description", "must be at most 2000 characters"),
        ({"min_purchase_cents": -1}, "offers[0].min_purchase_cents", "must be from 0 to 10000000"),
        ({"continuity": {"progress": 1}}, "offers[0].continuity.target", "required"),
        ({"continuity": [1, 20]}, "offers[0].continuity", "must be an object"),
        ({"offerPgm": "SC"}, "offers[0].offerPgm", "unknown field"),
    ],
)
def test_offer_validation(api, db, changes, field, message):
    response = post_offers(api, offer(**changes))
    assert response.status_code == 400
    assert {"field": field, "message": message} in response.get_json()["details"]
    assert count(db, "offers") == 0


def test_empty_offer_snapshot_is_refused(api, db, clock):
    # An empty snapshot would mark every offer expired; a real gallery is never empty.
    post_offers(api, offer())
    response = post_offers(api)
    assert response.status_code == 400
    assert response.get_json()["details"] == [
        {"field": "offers", "message": "must have at least 1 entries"}
    ]
    assert stored_offers(db)["1000001"]["status"] == "unclipped"


def test_repeated_offer_in_snapshot_is_refused(api):
    response = post_offers(api, offer(), offer())
    assert response.status_code == 400
    assert response.get_json()["details"] == [
        {"field": "offers[1].offer_id", "message": "repeated in this request"}
    ]


# Clip events --------------------------------------------------------------------------------


def post_events(api, *events, machine="laptop"):
    return post(
        api,
        "/api/v1/clip-events",
        {"vendor": "safeway", "machine": machine, "events": list(events)},
    )


def event(offer_id="1000001", **changes):
    e = {"offer_id": offer_id, "clipped_at": "2026-12-02T18:01:02.345Z", "result": "ok"}
    e.update(changes)
    return e


def test_clip_events_are_stored_and_mark_offers_clipped(api, db, clock):
    post_offers(api, offer("1000001"), offer("1000002"))
    response = post_events(
        api,
        event("1000001"),
        event(
            "1000002",
            clipped_at="2026-12-02T18:01:03Z",
            result="error",
            http_status=429,
            error="Too Many Requests",
        ),
        event("1000009", clipped_at="2026-12-02T18:01:04Z"),  # not seen in any snapshot yet
    )
    assert response.status_code == 200
    assert response.get_json() == {"events_new": 3, "events_duplicate": 0}
    rows = {r["vendor_offer_id"]: r for r in db.execute("SELECT * FROM clip_events").fetchall()}
    assert rows["1000001"]["clipped_at"] == "2026-12-02T18:01:02Z"
    assert rows["1000001"]["machine"] == "laptop"
    assert rows["1000001"]["offer_id"] is not None
    assert rows["1000002"]["http_status"] == 429
    assert rows["1000002"]["error"] == "Too Many Requests"
    assert rows["1000009"]["offer_id"] is None
    offers = stored_offers(db)
    assert offers["1000001"]["status"] == "clipped"
    assert offers["1000002"]["status"] == "unclipped"


def test_clip_event_re_post_is_idempotent(api, db):
    post_events(api, event())
    response = post_events(api, event(), event(clipped_at="2026-12-02T18:05:00Z"))
    assert response.get_json() == {"events_new": 1, "events_duplicate": 1}
    # Another machine clipping at the same second is a different event.
    assert post_events(api, event(), machine="desktop").get_json()["events_new"] == 1
    assert count(db, "clip_events") == 3


@pytest.mark.parametrize(
    ("body", "field", "message"),
    [
        ({"events": [event(result="failed")]}, "events[0].result", "must be one of: ok, error"),
        ({"events": [event(http_status=99)]}, "events[0].http_status", "must be from 100 to 599"),
        ({"events": [event(error="x" * 501)]}, "events[0].error", "must be at most 500 characters"),
        ({"events": [event(clipped_at=None)]}, "events[0].clipped_at", "required"),
        ({"machine": ""}, "machine", "must not be empty"),
        ({"machine": " laptop"}, "machine", "has characters or a format that is not allowed"),
        ({"machine": "x" * 65}, "machine", "must be at most 64 characters"),
        ({"machine": None}, "machine", "required"),
        (
            {"events": [event()] * (ingest.MAX_CLIP_EVENTS + 1)},
            "events",
            f"must have at most {ingest.MAX_CLIP_EVENTS} entries",
        ),
    ],
)
def test_clip_event_validation(api, db, body, field, message):
    payload = {"vendor": "safeway", "machine": "laptop", "events": [event()]} | body
    response = post(api, "/api/v1/clip-events", payload)
    assert response.status_code == 400
    assert {"field": field, "message": message} in response.get_json()["details"]
    assert count(db, "clip_events") == 0


# Price targets ------------------------------------------------------------------------------


def test_price_targets_are_recent_history_products_without_non_products(api, clock):
    old = receipt("900000000001", purchase_date="2025-12-01")
    old["line_items"] = [line_item(upc="000000002002", bpn="100000002", name="Example Old Soup")]
    recent = receipt("900000000002", purchase_date="2025-12-02")
    newer = receipt("900000000003", purchase_date="2026-11-20")
    assert post_receipts(api, old, recent, newer).status_code == 200

    body = api.get("/api/v1/price-targets?vendor=safeway").get_json()
    assert body["vendor"] == "safeway"
    assert body["since"] == "2025-12-02"
    assert body["products"] == [
        {
            "product_id": body["products"][0]["product_id"],
            "upc": "000000001001",
            "bpn": "100000001",
            "name": "Example Diet Cola 12 Pack",
            "department": "Beverages",
            "receipts": 2,
            "last_bought": "2026-11-20",
        },
        {
            "product_id": body["products"][1]["product_id"],
            "upc": "4048",
            "bpn": None,
            "name": "Example Bananas",
            "department": "Produce",
            "receipts": 2,
            "last_bought": "2026-11-20",
        },
    ]


def test_price_targets_query_is_checked(api):
    assert api.get("/api/v1/price-targets").status_code == 400
    assert api.get("/api/v1/price-targets?vendor=safeway&since=2020-01-01").status_code == 400


@pytest.mark.parametrize(
    ("day", "expected"),
    [
        (date(2026, 12, 2), date(2025, 12, 2)),
        (date(2028, 2, 29), date(2027, 2, 28)),
        (date(2026, 3, 31), date(2025, 3, 31)),
    ],
)
def test_twelve_months_before(day, expected):
    assert ingest._months_before(day, 12) == expected


def test_months_before_short_month():
    assert ingest._months_before(date(2026, 3, 31), 1) == date(2026, 2, 28)


# Prices -------------------------------------------------------------------------------------


def product_ids(db):
    return dict(db.execute("SELECT upc, id FROM products").fetchall())


def post_prices(api, *observations, store_id="9999"):
    return post(
        api,
        "/api/v1/prices",
        {"vendor": "safeway", "store_id": store_id, "observations": list(observations)},
    )


def observation(product_id, **changes):
    o = {
        "product_id": product_id,
        "observed_at": "2026-12-02T18:10:00Z",
        "source": "lookup",
        "regular_price_cents": 899,
        "sale_price_cents": 599,
        "promo_text": "Member Price",
    }
    o.update(changes)
    return o


def test_prices_are_stored(api, db, clock):
    post_receipts(api, receipt())
    post_offers(api, offer())
    ids = product_ids(db)
    response = post_prices(
        api,
        observation(ids["000000001001"]),
        observation(
            ids["4048"],
            source="offer",
            offer_id="1000001",
            regular_price_cents=None,
            promo_text=None,
        ),
        observation(999999),
    )
    assert response.status_code == 200
    assert response.get_json() == {"prices_new": 2, "prices_duplicate": 0, "unknown_products": 1}
    rows = db.execute("SELECT * FROM prices ORDER BY id").fetchall()
    assert rows[0]["regular_price_cents"] == 899
    assert rows[0]["sale_price_cents"] == 599
    assert rows[0]["offer_id"] is None
    assert rows[1]["source"] == "offer"
    assert rows[1]["regular_price_cents"] is None
    assert rows[1]["offer_id"] == stored_offers(db)["1000001"]["id"]
    store = db.execute("SELECT vendor_store_id FROM stores WHERE id = ?", (rows[0]["store_id"],))
    assert store.fetchone()[0] == "9999"


def test_price_re_post_is_idempotent(api, db):
    post_receipts(api, receipt())
    pid = product_ids(db)["000000001001"]
    post_prices(api, observation(pid))
    response = post_prices(api, observation(pid), observation(pid))
    assert response.get_json() == {"prices_new": 0, "prices_duplicate": 2, "unknown_products": 0}
    # The same product at another store or time is a new observation.
    assert post_prices(api, observation(pid), store_id="9998").get_json()["prices_new"] == 1
    later = observation(pid, observed_at="2026-12-03T18:10:00Z")
    assert post_prices(api, later).get_json()["prices_new"] == 1
    assert count(db, "prices") == 3


@pytest.mark.parametrize(
    ("changes", "field", "message"),
    [
        (
            {"regular_price_cents": None, "sale_price_cents": None},
            "observations[0]",
            "needs regular_price_cents or sale_price_cents",
        ),
        ({"product_id": "1"}, "observations[0].product_id", "must be a whole number"),
        ({"product_id": 0}, "observations[0].product_id", "must be from 1 to 4611686018427387904"),
        ({"source": "csv"}, "observations[0].source", "must be one of: lookup, offer"),
        (
            {"sale_price_cents": -1},
            "observations[0].sale_price_cents",
            "must be from 0 to 10000000",
        ),
        ({"upc": "4048"}, "observations[0].upc", "unknown field"),
    ],
)
def test_price_validation(api, db, changes, field, message):
    post_receipts(api, receipt())
    response = post_prices(api, observation(product_ids(db)["000000001001"]) | changes)
    assert response.status_code == 400
    assert {"field": field, "message": message} in response.get_json()["details"]
    assert count(db, "prices") == 0


def test_prices_need_a_store(api):
    response = post(api, "/api/v1/prices", {"vendor": "safeway", "observations": []})
    assert response.status_code == 400
    assert {"field": "store_id", "message": "required"} in response.get_json()["details"]


# Run lease ----------------------------------------------------------------------------------


def test_lease_claim(api, db, clock):
    response = claim(api)
    assert response.status_code == 200
    assert response.get_json() == {
        "lease": {
            "machine": "laptop",
            "acquired_at": "2026-12-02T18:00:00Z",
            "expires_at": "2026-12-02T18:30:00Z",
        }
    }
    row = db.execute("SELECT * FROM run_leases").fetchone()
    assert tuple(row) == ("safeway", "laptop", "2026-12-02T18:00:00Z", "2026-12-02T18:30:00Z")


def test_lease_conflict(api, db, clock):
    claim(api, "laptop")
    clock.advance(minutes=29, seconds=59)
    response = claim(api, "desktop")
    assert response.status_code == 409
    assert response.get_json() == {
        "error": "another machine holds the run lease",
        "lease": {
            "machine": "laptop",
            "acquired_at": "2026-12-02T18:00:00Z",
            "expires_at": "2026-12-02T18:30:00Z",
        },
    }
    assert db.execute("SELECT machine FROM run_leases").fetchone()[0] == "laptop"


def test_lease_holder_can_claim_again_to_extend(api, clock):
    claim(api)
    clock.advance(minutes=20)
    response = claim(api)
    assert response.status_code == 200
    assert response.get_json()["lease"] == {
        "machine": "laptop",
        "acquired_at": "2026-12-02T18:00:00Z",
        "expires_at": "2026-12-02T18:50:00Z",
    }


def test_expired_lease_can_be_taken(api, clock):
    claim(api, "laptop")
    clock.advance(minutes=30)
    response = claim(api, "desktop")
    assert response.status_code == 200
    assert response.get_json()["lease"] == {
        "machine": "desktop",
        "acquired_at": "2026-12-02T18:30:00Z",
        "expires_at": "2026-12-02T19:00:00Z",
    }


def test_lease_release(api, db, clock):
    claim(api, "laptop")
    response = release(api, "laptop")
    assert response.status_code == 200
    assert response.get_json() == {"released": True}
    assert count(db, "run_leases") == 0
    # Releasing again is harmless, and the other machine can now claim.
    assert release(api, "laptop").get_json() == {"released": False}
    assert claim(api, "desktop").status_code == 200


def test_lease_release_by_another_machine_is_refused(api, db, clock):
    claim(api, "laptop")
    response = release(api, "desktop")
    assert response.status_code == 409
    assert response.get_json()["lease"]["machine"] == "laptop"
    assert count(db, "run_leases") == 1
    # Once the lease has expired it no longer matters who held it.
    clock.advance(hours=1)
    assert release(api, "desktop").get_json() == {"released": False}
    assert count(db, "run_leases") == 1


def test_expired_lease_can_still_be_released_by_its_holder(api, db, clock):
    claim(api, "laptop")
    clock.advance(hours=1)
    assert release(api, "laptop").get_json() == {"released": True}
    assert count(db, "run_leases") == 0


@pytest.mark.parametrize(
    ("body", "field", "message"),
    [
        ({"vendor": "safeway"}, "machine", "required"),
        ({"vendor": "safeway", "machine": 7}, "machine", "must be a string"),
        (
            {"vendor": "safeway", "machine": "lap\ttop"},
            "machine",
            "has characters or a format that is not allowed",
        ),
        ({"vendor": "safeway", "machine": "laptop", "ttl": 3600}, "ttl", "unknown field"),
        ({"vendor": "examplemart", "machine": "laptop"}, "vendor", "unknown vendor"),
    ],
)
def test_lease_claim_validation(api, db, body, field, message):
    response = post(api, "/api/v1/runs/lease", body)
    assert response.status_code == 400
    assert {"field": field, "message": message} in response.get_json()["details"]
    assert count(db, "run_leases") == 0


@pytest.mark.parametrize(
    "query",
    ["?vendor=safeway", "?machine=laptop", "?vendor=safeway&machine=laptop&force=1", ""],
)
def test_lease_release_validation(api, db, query, clock):
    claim(api)
    assert api.delete(f"/api/v1/runs/lease{query}").status_code == 400
    assert count(db, "run_leases") == 1


# Run records --------------------------------------------------------------------------------


def run(**changes):
    r = {
        "vendor": "safeway",
        "machine": "laptop",
        "extension_version": "0.1.0",
        "started_at": "2026-12-02T18:00:00.000Z",
        "ended_at": "2026-12-02T18:04:30.000Z",
        "status": "clip_errors",
        "receipts_new": 1,
        "offers_seen": 397,
        "offers_clipped": 12,
        "clip_failures": 5,
        "prices_observed": 0,
        "errors": [
            {
                "step": "clip",
                "message": "HTTP 429",
                "http_status": 429,
                "offer_id": "1000002",
                "at": "2026-12-02T18:03:00Z",
            },
            {"step": "server", "message": "timed out"},
        ],
    }
    r.update(changes)
    return r


def test_run_record_is_stored(api, db, clock):
    response = post(api, "/api/v1/runs", run())
    assert response.status_code == 201
    run_id = response.get_json()["run_id"]
    assert response.get_json() == {"run_id": run_id, "duplicate": False}
    row = db.execute("SELECT * FROM runs WHERE id = ?", (run_id,)).fetchone()
    assert row["started_at"] == "2026-12-02T18:00:00Z"
    assert row["ended_at"] == "2026-12-02T18:04:30Z"
    assert row["status"] == "clip_errors"
    assert (row["offers_seen"], row["offers_clipped"], row["clip_failures"]) == (397, 12, 5)
    assert row["received_at"] == "2026-12-02T18:00:00Z"
    assert json.loads(row["errors"]) == [
        {
            "step": "clip",
            "message": "HTTP 429",
            "http_status": 429,
            "offer_id": "1000002",
            "at": "2026-12-02T18:03:00Z",
        },
        {"step": "server", "message": "timed out"},
    ]


def test_minimal_run_record(api, db):
    body = {"vendor": "safeway", "machine": "desktop", "started_at": "2026-12-02T18:00:00Z"}
    response = post(api, "/api/v1/runs", body | {"status": "signed_out"})
    assert response.status_code == 201
    row = db.execute("SELECT * FROM runs").fetchone()
    assert (row["ended_at"], row["errors"], row["receipts_new"]) == (None, None, 0)


def test_run_record_re_post_is_idempotent(api, db):
    first = post(api, "/api/v1/runs", run())
    again = post(api, "/api/v1/runs", run(status="ok"))
    assert again.status_code == 200
    assert again.get_json() == {"run_id": first.get_json()["run_id"], "duplicate": True}
    assert count(db, "runs") == 1
    assert db.execute("SELECT status FROM runs").fetchone()[0] == "clip_errors"


def test_run_record_links_its_clip_events(api, db):
    post_events(
        api,
        event("1000001", clipped_at="2026-12-02T17:59:59Z"),  # an earlier run's
        event("1000002", clipped_at="2026-12-02T18:01:00Z"),
        event("1000003", clipped_at="2026-12-02T18:04:30Z"),
    )
    post_events(api, event("1000004", clipped_at="2026-12-02T18:02:00Z"), machine="desktop")
    run_id = post(api, "/api/v1/runs", run()).get_json()["run_id"]
    linked = dict(db.execute("SELECT vendor_offer_id, run_id FROM clip_events").fetchall())
    assert linked == {"1000001": None, "1000002": run_id, "1000003": run_id, "1000004": None}


@pytest.mark.parametrize(
    ("changes", "field", "message"),
    [
        ({"status": "partial"}, "status", "must be one of: ok, signed_out, clip_errors, failed"),
        ({"started_at": None}, "started_at", "required"),
        ({"ended_at": "2026-12-02T17:59:59Z"}, "ended_at", "must not be before started_at"),
        ({"offers_seen": -1}, "offers_seen", "must be from 0 to 1000000"),
        ({"offers_seen": 1.5}, "offers_seen", "must be a whole number"),
        (
            {"extension_version": "0.1.0 beta"},
            "extension_version",
            "has characters or a format that is not allowed",
        ),
        ({"errors": "HTTP 429"}, "errors", "must be a list"),
        ({"errors": [{"step": "clip"}]}, "errors[0].message", "required"),
        (
            {"errors": [{"step": "login", "message": "x"}]},
            "errors[0].step",
            "must be one of: session, receipts, offers, clip, prices, server",
        ),
        (
            {"errors": [{"step": "clip", "message": "x", "body": "{}"}]},
            "errors[0].body",
            "unknown field",
        ),
        (
            {"errors": [{"step": "clip", "message": "x"}] * (ingest.MAX_RUN_ERRORS + 1)},
            "errors",
            f"must have at most {ingest.MAX_RUN_ERRORS} entries",
        ),
        ({"loyalty_id": "0000"}, "loyalty_id", "unknown field"),
    ],
)
def test_run_record_validation(api, db, changes, field, message):
    response = post(api, "/api/v1/runs", run(**changes))
    assert response.status_code == 400
    assert {"field": field, "message": message} in response.get_json()["details"]
    assert count(db, "runs") == 0


# More than one store (v2 design sections 6.1 and 6.2) ------------------------------------------


def target_line(**changes):
    item = {
        "tcin": "00000001",
        "dpci": "000-00-0001",
        "name": "Example Dish Soap 20 oz",
        "department": "Household",
        "quantity": 1,
        "weight_item": False,
        "regular_price_cents": 399,
        "reduced_price_cents": 399,
    }
    item.update(changes)
    return item


def target_offer(offer_id="9000001", **changes):
    o = {
        "offer_id": offer_id,
        "program": "circle_coupon",
        "name": "Coupon: Example Dish Soap",
        "description": "$1 off Example Dish Soap",
        "value_text": "$1 off",
        "ends_at": "2026-12-31T07:59:59Z",
        "status": "unclipped",
        "is_storewide": False,
        "redemption_limit": 1,
        "auto_applied": False,
    }
    o.update(changes)
    return o


def appcard_offer(offer_id="7000001", **changes):
    o = {
        "offer_id": offer_id,
        "program": "appcard",
        "program_type": "buy_x_get_y_at_z_dollars_off_trig_list",
        "name": "Example Yogurt",
        "value_text": "$1.00 off Example Yogurt",
        "ends_at": "2026-12-31T07:59:59Z",
        "status": "unclipped",
        "upc_list": ["0000000700001", "0000000700002"],
    }
    o.update(changes)
    return o


def products(db, vendor):
    return [
        dict(r)
        for r in db.execute(
            "SELECT id, product_key, upc, bpn, tcin, dpci, name FROM products WHERE vendor = ?"
            " ORDER BY id",
            (vendor,),
        )
    ]


def test_target_receipt_lines_key_by_tcin(api, db):
    response = post(
        api,
        "/api/v1/receipts",
        {
            "vendor": "target",
            "receipts": [
                receipt("T-1001", line_items=[target_line(), target_line(dpci=None)]),
                receipt("T-1002", line_items=[target_line(name="Example Dish Soap")]),
            ],
        },
    )
    assert response.status_code == 200
    assert response.get_json() == {"receipts_new": 2, "receipts_skipped": 0, "line_items_new": 3}
    (soap,) = products(db, "target")
    assert soap["product_key"] == "tcin:00000001"
    assert (soap["tcin"], soap["dpci"], soap["upc"]) == ("00000001", "000-00-0001", None)
    assert soap["name"] == "Example Dish Soap 20 oz"  # the first name seen is kept
    lines = db.execute("SELECT upc, tcin, dpci, product_id FROM line_items").fetchall()
    assert [tuple(r) for r in lines] == [
        (None, "00000001", "000-00-0001", soap["id"]),
        (None, "00000001", None, soap["id"]),
        (None, "00000001", "000-00-0001", soap["id"]),
    ]
    # The vendor's receipt IDs are its own.
    assert api.get("/api/v1/known-receipts?vendor=target").get_json()["receipt_ids"] == [
        "T-1001",
        "T-1002",
    ]
    assert api.get("/api/v1/known-receipts?vendor=safeway").get_json()["receipt_ids"] == []


def test_products_match_by_bpn_then_upc_then_tcin_then_name(api, db):
    lines = [
        {"name": "A", "quantity": 1, "weight_item": False, "bpn": "1", "upc": "2", "tcin": "3"},
        {"name": "B", "quantity": 1, "weight_item": False, "upc": "2", "tcin": "3"},
        {"name": "C", "quantity": 1, "weight_item": False, "tcin": "3"},
        {"name": "Example  Whole Milk", "quantity": 1, "weight_item": False},
        {"name": "EXAMPLE whole milk", "quantity": 1, "weight_item": False},
    ]
    body = {"vendor": "lunardis", "receipts": [receipt("L-1", line_items=lines)]}
    assert post(api, "/api/v1/receipts", body).status_code == 200
    keys = [p["product_key"] for p in products(db, "lunardis")]
    assert keys == ["bpn:1", "upc:2", "tcin:3", "name:example whole milk"]
    assert db.execute("SELECT count(*) FROM line_items").fetchone()[0] == 5


def test_target_offers_map_their_fields_and_eligibility(api, db, clock):
    response = post(
        api,
        "/api/v1/offers",
        {
            "vendor": "target",
            "offers": [
                target_offer("9000001"),
                target_offer(
                    "9000002",
                    program="circle_bonus",
                    name="Bonus: $15 off $50 Homecare",
                    value_text="$15 off",
                    min_purchase_cents=5000,
                    is_storewide=True,
                    redemption_limit=99,
                ),
                target_offer("9000003", auto_applied=True),
                target_offer("9000004", program="circle_points"),
            ],
        },
    )
    assert response.status_code == 200
    rows = {
        r["vendor_offer_id"]: r
        for r in db.execute("SELECT * FROM offers WHERE vendor = 'target'").fetchall()
    }
    assert {k: r["clip_eligible"] for k, r in rows.items()} == {
        "9000001": 1,
        "9000002": 1,
        "9000003": 0,  # auto-applied: nothing to save
        "9000004": 0,  # not on the allowlist
    }
    assert (rows["9000001"]["is_storewide"], rows["9000001"]["redemption_limit"]) == (0, 1)
    assert (rows["9000002"]["is_storewide"], rows["9000002"]["redemption_limit"]) == (1, 99)
    assert rows["9000002"]["min_purchase_cents"] == 5000
    assert rows["9000003"]["auto_applied"] == 1
    # Safeway's offers were not expired by Target's snapshot.
    assert db.execute("SELECT count(*) FROM offers WHERE vendor = 'safeway'").fetchone()[0] == 0
    again = post(api, "/api/v1/offers", {"vendor": "target", "offers": [target_offer("9000001")]})
    assert again.get_json()["offers_unchanged"] == 1
    assert again.get_json()["offers_expired"] == 3


def test_target_redeemed_count_is_stored_and_changes_are_counted(api, db, clock):
    first = post(api, "/api/v1/offers", {"vendor": "target", "offers": [target_offer()]})
    assert first.status_code == 200
    stored = "SELECT redeemed_count FROM offers WHERE vendor_offer_id = '9000001'"
    assert db.execute(stored).fetchone()[0] is None
    used = post(
        api,
        "/api/v1/offers",
        {"vendor": "target", "offers": [target_offer(redeemed_count=1)]},
    )
    assert used.get_json()["offers_changed"] == 1
    assert db.execute(stored).fetchone()[0] == 1


def test_appcard_offers_use_the_type_allowlist_and_upc_list(api, db, clock):
    response = post(
        api,
        "/api/v1/offers",
        {
            "vendor": "lunardis",
            "offers": [
                appcard_offer("7000001"),
                appcard_offer("7000002", program_type="spend_points_for_reward", upc_list=None),
                appcard_offer("7000003", program_type=None, upc_list=[]),
            ],
        },
    )
    assert response.status_code == 200
    eligible = dict(
        db.execute("SELECT vendor_offer_id, clip_eligible FROM offers WHERE vendor = 'lunardis'")
    )
    # An offerType not on the list fails safe: recorded, never clipped.
    assert eligible == {"7000001": 1, "7000002": 0, "7000003": 0}
    made = products(db, "lunardis")
    assert [p["product_key"] for p in made] == ["upc:0000000700001", "upc:0000000700002"]
    assert {p["name"] for p in made} == {"Item name not found"}
    linked = db.execute(
        "SELECT o.vendor_offer_id, p.upc FROM offer_products op JOIN offers o ON o.id = op.offer_id"
        " JOIN products p ON p.id = op.product_id ORDER BY 1, 2"
    ).fetchall()
    assert [tuple(r) for r in linked] == [
        ("7000001", "0000000700001"),
        ("7000001", "0000000700002"),
    ]
    # A receipt line with one of those UPCs is the same product, and its name replaces the
    # placeholder.
    line = {"upc": "0000000700001", "name": "Example Yogurt 32 oz", "quantity": 1}
    body = {
        "vendor": "lunardis",
        "receipts": [receipt("L-1", line_items=[line | {"weight_item": False}])],
    }
    assert post(api, "/api/v1/receipts", body).status_code == 200
    assert products(db, "lunardis")[0]["name"] == "Example Yogurt 32 oz"
    # A later list replaces the earlier one; an offer that sends no list keeps its own.
    post(
        api,
        "/api/v1/offers",
        {
            "vendor": "lunardis",
            "offers": [appcard_offer("7000001", upc_list=["0000000700002", "0000000700002"])],
        },
    )
    linked = db.execute("SELECT product_id FROM offer_products").fetchall()
    assert [r[0] for r in linked] == [made[1]["id"]]


def test_an_existing_product_with_the_upc_is_reused_for_an_upc_list(api, db, clock):
    line = line_item(upc="0000000700001", bpn="200000001", name="Example Yogurt", discounts=None)
    body = {"vendor": "lunardis", "receipts": [receipt("L-1", line_items=[line])]}
    assert post(api, "/api/v1/receipts", body).status_code == 200
    post(api, "/api/v1/offers", {"vendor": "lunardis", "offers": [appcard_offer()]})
    keys = [p["product_key"] for p in products(db, "lunardis")]
    assert keys == ["bpn:200000001", "upc:0000000700002"]


@pytest.mark.parametrize(
    ("changes", "field", "message"),
    [
        ({"is_storewide": 1}, "offers[0].is_storewide", "must be true or false"),
        ({"auto_applied": "false"}, "offers[0].auto_applied", "must be true or false"),
        ({"redemption_limit": -1}, "offers[0].redemption_limit", "must be from 0 to 1000000"),
        ({"redeemed_count": -1}, "offers[0].redeemed_count", "must be from 0 to 1000000"),
        ({"redeemed_count": True}, "offers[0].redeemed_count", "must be a whole number"),
        ({"upc_list": "0000000700001"}, "offers[0].upc_list", "must be a list"),
        (
            {"upc_list": ["0000 0007"]},
            "offers[0].upc_list[0]",
            "has characters or a format that is not allowed",
        ),
        (
            {"upc_list": ["1"] * (ingest.MAX_OFFER_UPCS + 1)},
            "offers[0].upc_list",
            f"must have at most {ingest.MAX_OFFER_UPCS} entries",
        ),
    ],
)
def test_new_offer_field_validation(api, db, changes, field, message):
    response = post(
        api, "/api/v1/offers", {"vendor": "lunardis", "offers": [appcard_offer(**changes)]}
    )
    assert response.status_code == 400
    assert {"field": field, "message": message} in response.get_json()["details"]
    assert count(db, "offers") == 0


def saved_by(db, vendor="target"):
    return {
        r["vendor_offer_id"]: (r["status"], r["saved_by"])
        for r in db.execute("SELECT * FROM offers WHERE vendor = ?", (vendor,))
    }


def test_saved_by_follows_saves_unsaves_and_snapshots(api, db, clock):
    def snapshot(*offers):
        assert (
            post(api, "/api/v1/offers", {"vendor": "target", "offers": list(offers)}).status_code
            == 200
        )

    def events(*evs):
        body = {"vendor": "target", "machine": "laptop", "events": list(evs)}
        assert post(api, "/api/v1/clip-events", body).status_code == 200

    snapshot(target_offer("A"), target_offer("B", status="clipped"), target_offer("C"))
    assert saved_by(db) == {
        "A": ("unclipped", None),
        "B": ("clipped", "person"),  # saved in the app by hand
        "C": ("unclipped", None),
    }
    events(
        event("A", clipped_at="2026-12-02T18:01:00Z"),
        event("C", clipped_at="2026-12-02T18:01:01Z", result="error"),
    )
    assert saved_by(db)["A"] == ("clipped", "extension")
    assert saved_by(db)["C"] == ("unclipped", None)
    # The next snapshot shows both saved; who saved them stays as it was.
    snapshot(
        target_offer("A", status="clipped"), target_offer("B", status="clipped"), target_offer("C")
    )
    assert saved_by(db)["A"] == ("clipped", "extension")
    assert saved_by(db)["B"] == ("clipped", "person")
    # The extension unsaves its own offer.
    events(event("A", clipped_at="2026-12-02T18:02:00Z", action="unclip"))
    assert saved_by(db)["A"] == ("unclipped", None)
    rows = db.execute(
        "SELECT action, result FROM clip_events WHERE vendor_offer_id = 'A' ORDER BY clipped_at"
    ).fetchall()
    assert [tuple(r) for r in rows] == [("clip", "ok"), ("unclip", "ok")]
    # A person unsaving shows up in a snapshot.
    snapshot(target_offer("A"), target_offer("B"), target_offer("C"))
    assert saved_by(db)["B"] == ("unclipped", None)


def test_clip_event_action_is_checked(api, db):
    body = {"vendor": "target", "machine": "laptop", "events": [event(action="save")]}
    response = post(api, "/api/v1/clip-events", body)
    assert response.status_code == 400
    assert response.get_json()["details"] == [
        {"field": "events[0].action", "message": "must be one of: clip, unclip"}
    ]
    assert count(db, "clip_events") == 0


def test_safeway_clip_marks_saved_by_extension(api, db, clock):
    post_offers(api, offer("1000001"))
    post_events(api, event("1000001"))
    assert saved_by(db, "safeway") == {"1000001": ("clipped", "extension")}


def test_run_record_carries_account_label_and_capacity(api, db):
    response = post(
        api,
        "/api/v1/runs",
        run(
            vendor="target",
            account_label="Target (Circle account)",
            capacity_slots=75,
            capacity_filled=40,
        ),
    )
    assert response.status_code == 201
    row = db.execute("SELECT * FROM runs").fetchone()
    assert (row["vendor"], row["account_label"], row["capacity_slots"], row["capacity_filled"]) == (
        "target",
        "Target (Circle account)",
        75,
        40,
    )


@pytest.mark.parametrize(
    ("changes", "field", "message"),
    [
        ({"account_label": "x" * 61}, "account_label", "must be at most 60 characters"),
        (
            {"account_label": "Target\nCircle"},
            "account_label",
            "must not contain control characters",
        ),
        ({"capacity_slots": -1}, "capacity_slots", "must be from 0 to 1000000"),
        ({"capacity_filled": "40"}, "capacity_filled", "must be a whole number"),
    ],
)
def test_run_record_new_field_validation(api, db, changes, field, message):
    response = post(api, "/api/v1/runs", run(vendor="target", **changes))
    assert response.status_code == 400
    assert {"field": field, "message": message} in response.get_json()["details"]
    assert count(db, "runs") == 0


@pytest.mark.parametrize("vendor", ["target", "lunardis"])
def test_new_vendors_use_every_ingest_route(api, db, clock, vendor):
    assert (
        post(api, "/api/v1/runs/lease", {"vendor": vendor, "machine": "laptop"}).status_code == 200
    )
    assert api.get(f"/api/v1/price-targets?vendor={vendor}").status_code == 200
    body = {"vendor": vendor, "store_id": "9999", "observations": []}
    assert post(api, "/api/v1/prices", body).status_code == 200
    assert api.delete(f"/api/v1/runs/lease?vendor={vendor}&machine=laptop").get_json() == {
        "released": True
    }
