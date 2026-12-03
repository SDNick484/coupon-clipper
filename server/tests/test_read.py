"""Read routes, the status page, and staleness (design sections 6.5 and 7)."""

from datetime import UTC, datetime, timedelta

import pytest
from history_builder import History, iso

from coupon_clipper.read import counts, freshness

READ_PATHS = [
    "/api/v1/summary",
    "/api/v1/deals",
    "/api/v1/clips",
    "/api/v1/products?q=cola",
    "/",
]

FIXED_NOW = datetime(2026, 6, 1, 12, 0, tzinfo=UTC)


def now():
    return datetime.now(UTC)


@pytest.fixture
def history(db):
    return History(db)


@pytest.fixture
def shopped(history):
    """A household with recent trips, a few deals, a basket offer, runs, and clip events."""
    today = now().date()
    history.offer("BRAND", brand="Fizzo", status="expired")
    history.buy(
        {"name": "Fizzo Diet Cola 12 Pack", "price": 899, "department": "Beverages"}, 6, today
    )
    history.buy(
        {"name": "Plain Limes", "price": 129, "qty": 1.5, "weight": True, "department": "Produce"},
        2,
        today,
    )
    history.receipt(
        today - timedelta(days=3), [{"name": "BAG CHARGE", "price": 10, "upc": "22147"}]
    )
    ends = iso(now() + timedelta(days=5))
    cola = history.offer(
        "MF-1",
        brand="Fizzo",
        name="Fizzo Diet Cola 12 Pack",
        value_text="$2.00 OFF",
        ends_at=ends,
        status="clipped",
    )
    history.offer(
        "SC-1", name="Any Juice", category="Beverages", value_text="$0.50 OFF", ends_at=ends
    )
    history.offer(
        "W-1",
        program="PD",
        program_type="WOD_OR_POD",
        promo_subtype="WOD",
        name="$1 Off Your Purchase of $8 or More",
        value_text="$1.00 OFF",
        ends_at=ends,
    )
    history.offer(
        "OLD",
        brand="Fizzo",
        name="Fizzo Diet Cola",
        value_text="$9 OFF",
        ends_at=iso(now() - timedelta(days=1)),
    )
    history.run(now() - timedelta(hours=3), offers_clipped=1)
    history.clip("MF-1", now() - timedelta(hours=3), offer_id=cola)
    history.clip(
        "SC-1", now() - timedelta(hours=3), ok=False, http_status=429, error="too many requests"
    )
    history.clip("ANCIENT", now() - timedelta(days=30))
    return history


# Auth on every read route ---------------------------------------------------------------------


@pytest.mark.parametrize("path", READ_PATHS)
def test_read_routes_follow_the_auth_rule(api, path):
    assert api.get(path).status_code == 200
    assert api.get(path, via="tunnel").status_code == 200
    refused = api.get(path, via="tunnel", jwt=None)
    assert refused.status_code == 401
    assert refused.get_json() == {"error": "Cloudflare Access identity required"}
    assert api.get(path, via="outside", jwt=None).status_code == 401


@pytest.mark.parametrize("path", READ_PATHS)
def test_read_routes_are_read_only(api, path):
    assert api.post(path).status_code == 405


@pytest.mark.parametrize("path", READ_PATHS)
def test_unknown_vendor_is_refused(api, path):
    sep = "&" if "?" in path else "?"
    response = api.get(f"{path}{sep}vendor=nosuch")
    assert response.status_code == 400
    assert response.get_json() == {"error": "unknown vendor"}


# Staleness ------------------------------------------------------------------------------------


def test_no_runs_is_stale(db):
    fresh = freshness(db, "safeway", FIXED_NOW)
    assert fresh["stale"] is True
    assert fresh["ok"] is False
    assert fresh["last_good_run"] is None
    assert fresh["warnings"][0].startswith("No good run has been reported yet")


@pytest.mark.parametrize(
    ("days_ago", "stale"), [(0.1, False), (6.9, False), (7.1, True), (30, True)]
)
def test_stale_after_seven_days_since_the_last_good_run(db, history, days_ago, stale):
    # The run ends 5 minutes after it starts; staleness counts from the end.
    history.run(FIXED_NOW - timedelta(days=days_ago, minutes=5))
    fresh = freshness(db, "safeway", FIXED_NOW)
    assert fresh["stale"] is stale
    assert fresh["ok"] is not stale
    assert fresh["last_good_run_age_days"] == pytest.approx(days_ago, abs=0.05)
    if stale:
        assert fresh["warnings"][0].startswith(f"Data is stale: the last good run was {days_ago:g}")


def test_failed_runs_do_not_count_as_good(db, history):
    history.run(FIXED_NOW - timedelta(days=10), machine="desktop")
    history.run(FIXED_NOW - timedelta(days=1), status="failed")
    history.run(FIXED_NOW - timedelta(days=2), status="clip_errors", machine="laptop")
    fresh = freshness(db, "safeway", FIXED_NOW)
    assert fresh["stale"] is False
    assert fresh["last_good_run"]["status"] == "clip_errors"
    assert fresh["last_run"]["status"] == "failed"


def test_signed_out_is_reported_and_stale_comes_first(db, history):
    history.run(FIXED_NOW - timedelta(days=9))
    history.run(FIXED_NOW - timedelta(hours=2), status="signed_out", machine="desktop")
    fresh = freshness(db, "safeway", FIXED_NOW)
    assert fresh["signed_out"] is True
    assert fresh["stale"] is True
    assert fresh["warnings"][0].startswith("Data is stale")
    assert fresh["warnings"][1].startswith("Safeway signed the account out")
    # A good run after the sign-out clears it.
    history.run(FIXED_NOW - timedelta(hours=1))
    fresh = freshness(db, "safeway", FIXED_NOW)
    assert fresh["signed_out"] is False
    assert fresh["ok"] is True


def test_clip_failure_streak(db, history):
    history.run(FIXED_NOW - timedelta(hours=1))
    history.clip("A", FIXED_NOW - timedelta(minutes=50))
    for n in range(4):
        history.clip(f"F{n}", FIXED_NOW - timedelta(minutes=40 - n), ok=False, http_status=500)
    fresh = freshness(db, "safeway", FIXED_NOW)
    assert fresh["clip_failure_streak"] == 4
    assert fresh["ok"] is True  # below the extension's stop rule of 5
    history.clip("F4", FIXED_NOW - timedelta(minutes=30), ok=False, error="limit reached")
    fresh = freshness(db, "safeway", FIXED_NOW)
    assert fresh["clip_failure_streak"] == 5
    assert fresh["last_clip_error"]["error"] == "limit reached"
    assert fresh["warnings"] == [
        "Clipping has failed 5 times in a row (latest: limit reached). "
        "Safeway may be throttling or capping clips."
    ]


def test_counts(db, history):
    history.offer("A", status="clipped")
    history.offer("B")
    history.offer("C", status="expired")
    history.clip("A", FIXED_NOW - timedelta(days=1))
    history.clip("A", FIXED_NOW - timedelta(days=2), machine="desktop")
    history.clip("Z", FIXED_NOW - timedelta(days=8))
    history.clip("B", FIXED_NOW - timedelta(days=1), ok=False)
    assert counts(db, "safeway", FIXED_NOW) == {
        "clipped_this_week": 1,
        "clipped_total": 1,
        "offers_available": 2,
    }


# GET /api/v1/summary --------------------------------------------------------------------------


def test_summary(api, shopped):
    body = api.get("/api/v1/summary").get_json()
    assert list(body) == [
        "vendor",
        "generated_at",
        "as_of",
        "freshness",
        "top_deals",
        "basket_offers",
        "counts",
    ]
    assert body["freshness"]["ok"] is True
    assert body["freshness"]["stale"] is False
    assert body["as_of"] == body["freshness"]["last_good_run"]["ended_at"]
    top = body["top_deals"]
    assert 2 <= len(top) <= 5
    first = top[0]
    assert first["product"]["name"] == "Fizzo Diet Cola 12 Pack"
    assert first["deal_text"] == "$2.00 OFF"
    assert first["current_price_cents"] == 699
    assert first["usual_price_cents"] == 899
    assert first["times_bought"] == 6
    assert first["clipped"] is True
    assert first["expires"]
    assert "you usually pay" in first["why"]
    assert all("OLD" not in [o["vendor_offer_id"] for o in d["offers"]] for d in top)
    (basket,) = body["basket_offers"]
    assert basket["vendor_offer_id"] == "W-1"
    assert basket["within_reach"] is True
    assert body["counts"] == {"clipped_this_week": 1, "clipped_total": 1, "offers_available": 3}


def test_summary_when_empty_is_stale_not_an_error(api):
    body = api.get("/api/v1/summary").get_json()
    assert body["freshness"]["stale"] is True
    assert body["as_of"] is None
    assert body["top_deals"] == []
    assert body["basket_offers"] == []


# GET /api/v1/deals ----------------------------------------------------------------------------


def test_deals_ranked_and_filtered(api, shopped):
    body = api.get("/api/v1/deals").get_json()
    assert body["total"] == 2
    assert [d["tier"] for d in body["deals"]] == ["product", "department"]
    assert body["freshness"]["stale"] is False

    def ids(query):
        response = api.get(f"/api/v1/deals?{query}")
        assert response.status_code == 200
        return [d["id"] for d in response.get_json()["deals"]]

    assert ids("q=colas") == ["product:upc:000000000001"]
    assert ids("q=juice") == ["offer:SC-1"]
    assert ids("q=nothing+here") == []
    assert ids("department=beverages") == ["product:upc:000000000001", "offer:SC-1"]
    assert ids("department=Produce") == []
    assert ids("tier=department") == ["offer:SC-1"]
    assert ids("limit=1") == ["product:upc:000000000001"]


@pytest.mark.parametrize(
    "query",
    ["limit=0", "limit=101", "limit=abc", "limit=-1", "tier=aisle", "q=" + "x" * 101],
)
def test_deals_validation(api, query):
    response = api.get(f"/api/v1/deals?{query}")
    assert response.status_code == 400
    assert "error" in response.get_json()


# GET /api/v1/clips ----------------------------------------------------------------------------


def test_clips(api, shopped):
    body = api.get("/api/v1/clips").get_json()
    assert body["days"] == 7
    assert body["counts"] == {"clipped": 1, "failed": 1, "runs": 1}
    (clipped,) = body["clipped"]
    assert clipped["vendor_offer_id"] == "MF-1"
    assert clipped["name"] == "Fizzo Diet Cola 12 Pack"
    assert clipped["value_text"] == "$2.00 OFF"
    (failure,) = body["failures"]
    assert failure == {
        "vendor_offer_id": "SC-1",
        "name": None,  # the event was stored without an offer link
        "value_text": None,
        "clipped_at": failure["clipped_at"],
        "machine": "laptop",
        "http_status": 429,
        "error": "too many requests",
    }
    assert body["failure_streak"] == 1
    assert body["runs"][0]["offers_clipped"] == 1
    assert body["truncated"] is False

    month = api.get("/api/v1/clips?days=31").get_json()
    assert month["counts"]["clipped"] == 2


@pytest.mark.parametrize("query", ["days=0", "days=91", "days=week", "days=1.5"])
def test_clips_validation(api, query):
    assert api.get(f"/api/v1/clips?{query}").status_code == 400


# GET /api/v1/products -------------------------------------------------------------------------


def test_products(api, shopped):
    body = api.get("/api/v1/products?q=cola").get_json()
    assert body["query"] == "cola"
    assert body["total"] == 1
    (cola,) = body["products"]
    assert cola == {
        "id": cola["id"],
        "name": "Fizzo Diet Cola 12 Pack",
        "brand": "Fizzo",
        "department": "Beverages",
        "times_bought": 6,
        "times_bought_all": 6,
        "last_bought": (now().date() - timedelta(days=7)).isoformat(),
        "usual_price_cents": 899,
        "regular_price_cents": 899,
        "unit": "each",
        "units_bought": 6,
    }
    limes = api.get("/api/v1/products?q=lime").get_json()["products"]
    assert [(p["name"], p["unit"], p["usual_price_cents"]) for p in limes] == [
        ("Plain Limes", "lb", 129)
    ]
    assert api.get("/api/v1/products?q=produce").get_json()["total"] == 1
    # Non-products are not purchases.
    assert api.get("/api/v1/products?q=bag").get_json()["total"] == 0


@pytest.mark.parametrize(
    "query", ["", "q=", "q=+++", "q=%21%21", "q=" + "x" * 101, "q=cola&limit=0"]
)
def test_products_validation(api, query):
    response = api.get(f"/api/v1/products?{query}")
    assert response.status_code == 400
    assert "error" in response.get_json()


# GET / ----------------------------------------------------------------------------------------


def test_status_page(api, shopped):
    response = api.get("/")
    assert response.status_code == 200
    assert response.mimetype == "text/html"
    page = response.get_data(as_text=True)
    for text in ["Top deals", "Fizzo Diet Cola 12 Pack", "Basket offers", "Recent runs", "laptop"]:
        assert text in page
    assert 'role="alert"' not in page


def test_status_page_warns_and_escapes(api, history):
    history.run(now() - timedelta(days=10))
    history.buy({"name": "Fizzo Cola", "price": 899}, 2, now().date())
    history.offer(
        "X",
        program="PD",
        program_type="WOD_OR_POD",
        promo_subtype="WOD",
        name="<script>alert(1)</script> $1 Off Your Purchase of $5",
    )
    page = api.get("/").get_data(as_text=True)
    assert 'role="alert"' in page
    assert "Data is stale" in page
    assert "&lt;script&gt;alert(1)&lt;/script&gt; $1 Off" in page
    assert "<script>" not in page


# Stores: the vendor filter (v2 design section 6.4) ---------------------------------------------


@pytest.fixture
def stores(db, shopped):
    """Safeway (from ``shopped``) plus a Target history with a saved coupon, a label, and slots.
    Lunardi's has no data, so ``vendor=all`` leaves it out."""
    target = History(db, "target")
    today = now().date()
    target.buy(
        {"name": "Tidyco Dish Soap 20 oz", "price": 399, "department": "Household"}, 6, today
    )
    soap = target.offer(
        "9000001",
        program="circle_coupon",
        brand="Tidyco",
        name="Tidyco Dish Soap 20 oz",
        value_text="$2.00 off",
        ends_at=iso(now() + timedelta(days=3)),
        status="clipped",
    )
    target.offer("9000002", program="circle_bonus", clip_eligible=0, status="unclipped")
    run = target.run(now() - timedelta(hours=2), offers_clipped=1)
    db.execute(
        "UPDATE runs SET account_label = 'Target (Circle account)', capacity_slots = 75,"
        " capacity_filled = 41 WHERE id = ?",
        (run,),
    )
    db.commit()
    target.clip("9000001", now() - timedelta(hours=2), offer_id=soap)
    target.clip("9000003", now() - timedelta(hours=1), action="unclip")
    return target


def test_summary_for_one_store(api, stores):
    body = api.get("/api/v1/summary?vendor=target").get_json()
    assert list(body) == [
        "vendor",
        "generated_at",
        "name",
        "account_label",
        "as_of",
        "freshness",
        "top_deals",
        "basket_offers",
        "counts",
        "slots",
    ]
    assert body["vendor"] == "target"
    assert body["name"] == "Target"
    assert body["account_label"] == "Target (Circle account)"
    assert body["slots"] == {"filled": 41, "total": 75}
    assert body["freshness"]["ok"] is True
    assert body["counts"] == {
        "clipped_this_week": 1,
        "clipped_total": 1,
        "offers_available": 2,
        "not_clip_eligible": 1,
    }
    (deal,) = body["top_deals"]
    assert deal["vendor"] == "target"
    assert deal["product"]["name"] == "Tidyco Dish Soap 20 oz"
    assert [o["vendor"] for o in deal["offers"]] == ["target"]


def test_summary_for_safeway_by_name_is_tagged_and_has_no_slots(api, stores):
    body = api.get("/api/v1/summary?vendor=safeway").get_json()
    assert "slots" not in body
    assert body["account_label"] is None
    assert {d["vendor"] for d in body["top_deals"]} == {"safeway"}
    assert {b["vendor"] for b in body["basket_offers"]} == {"safeway"}
    # Apart from the tags and the added keys, it is the v1 answer.
    v1 = api.get("/api/v1/summary").get_json()
    untagged = [
        {k: v for k, v in d.items() if k != "vendor"}
        | {"offers": [{k: v for k, v in o.items() if k != "vendor"} for o in d["offers"]]}
        for d in body["top_deals"]
    ]
    assert untagged == v1["top_deals"]
    assert body["freshness"] == v1["freshness"]


def test_summary_for_all_stores(api, stores):
    body = api.get("/api/v1/summary?vendor=all").get_json()
    assert list(body) == ["vendor", "generated_at", "freshness", "top_deals", "stores"]
    assert body["vendor"] == "all"
    assert [s["vendor"] for s in body["stores"]] == ["safeway", "target"]
    assert body["freshness"]["ok"] is True
    assert body["freshness"]["stores"] == [
        {"vendor": "safeway", "ok": True, "stale": False},
        {"vendor": "target", "ok": True, "stale": False},
    ]
    assert {d["vendor"] for d in body["top_deals"]} == {"safeway", "target"}
    scores = [d["score"] for d in body["top_deals"]]
    assert scores == sorted(scores, reverse=True)
    target_block = body["stores"][1]
    assert target_block["slots"] == {"filled": 41, "total": 75}
    assert "slots" not in body["stores"][0]


def test_one_stale_store_does_not_make_the_others_stale(api, db, stores):
    db.execute("DELETE FROM runs WHERE vendor = 'target'")
    stores.run(now() - timedelta(days=12))
    db.commit()
    body = api.get("/api/v1/summary?vendor=all").get_json()
    assert body["freshness"]["ok"] is False
    assert body["freshness"]["stale"] is True
    assert body["freshness"]["warnings"][0].startswith("Target: Data is stale")
    by_store = {s["vendor"]: s["freshness"] for s in body["stores"]}
    assert by_store["safeway"]["ok"] is True
    assert by_store["target"]["stale"] is True
    assert api.get("/api/v1/summary").get_json()["freshness"]["ok"] is True


def test_signed_out_warning_names_the_store(db, history):
    target = History(db, "target")
    target.run(FIXED_NOW - timedelta(hours=2), status="signed_out")
    fresh = freshness(db, "target", FIXED_NOW)
    assert fresh["warnings"][1].startswith("Target signed the account out")
    assert "Sign in to target.com in Chrome" in fresh["warnings"][1]
    lunardis = History(db, "lunardis")
    for n in range(5):
        lunardis.clip(f"F{n}", FIXED_NOW - timedelta(minutes=40 - n), ok=False, http_status=500)
    assert freshness(db, "lunardis", FIXED_NOW)["warnings"][-1].endswith(
        "Lunardi's may be throttling or capping clips."
    )


def test_all_stores_with_no_data_is_safeway_and_stale(api):
    body = api.get("/api/v1/summary?vendor=all").get_json()
    assert [s["vendor"] for s in body["stores"]] == ["safeway"]
    assert body["freshness"]["ok"] is False
    assert body["freshness"]["warnings"][0].startswith("Safeway: No good run")
    assert body["top_deals"] == []


def test_deals_by_store_and_across_stores(api, stores):
    target = api.get("/api/v1/deals?vendor=target").get_json()
    assert target["vendor"] == "target"
    assert [(d["vendor"], d["tier"]) for d in target["deals"]] == [("target", "product")]
    every = api.get("/api/v1/deals?vendor=all").get_json()
    assert every["vendor"] == "all"
    assert list(every["freshness"])[:3] == ["ok", "stale", "stale_after_days"]
    assert every["total"] == 3
    assert {d["vendor"] for d in every["deals"]} == {"safeway", "target"}
    assert [d["id"] for d in api.get("/api/v1/deals?vendor=all&q=soap").get_json()["deals"]] == [
        target["deals"][0]["id"]
    ]
    # The default is still Safeway alone, untagged.
    v1 = api.get("/api/v1/deals").get_json()
    assert v1["total"] == 2
    assert all("vendor" not in d for d in v1["deals"])


def test_clips_by_store_and_across_stores(api, stores):
    body = api.get("/api/v1/clips?vendor=target").get_json()
    assert body["counts"] == {"clipped": 1, "unclipped": 1, "failed": 0, "runs": 1}
    assert body["clipped"][0]["vendor"] == "target"
    assert body["clipped"][0]["action"] == "clip"
    assert body["unclipped"][0]["vendor_offer_id"] == "9000003"
    assert body["runs"][0]["account_label"] == "Target (Circle account)"
    assert body["runs"][0]["capacity_slots"] == 75
    every = api.get("/api/v1/clips?vendor=all").get_json()
    assert every["counts"]["clipped"] == 2
    assert every["failure_streaks"] == {"safeway": 1, "target": 0}
    assert every["failure_streak"] == 1
    assert {e["vendor"] for e in every["clipped"]} == {"safeway", "target"}
    # Unclips are not clips in the default answer either way: Safeway has none.
    assert api.get("/api/v1/clips").get_json()["counts"] == {"clipped": 1, "failed": 1, "runs": 1}


def test_products_by_store_and_across_stores(api, stores):
    soap = api.get("/api/v1/products?q=soap&vendor=target").get_json()
    assert soap["vendor"] == "target"
    assert [(p["vendor"], p["name"]) for p in soap["products"]] == [
        ("target", "Tidyco Dish Soap 20 oz")
    ]
    assert api.get("/api/v1/products?q=soap").get_json()["total"] == 0
    every = api.get("/api/v1/products?q=cola+soap&vendor=all").get_json()
    assert every["total"] == 0
    household = api.get("/api/v1/products?q=tidyco&vendor=all").get_json()
    assert [p["vendor"] for p in household["products"]] == ["target"]
    beverages = api.get("/api/v1/products?q=beverages&vendor=all").get_json()
    assert {p["vendor"] for p in beverages["products"]} == {"safeway"}


@pytest.mark.parametrize("path", READ_PATHS)
def test_every_read_route_takes_vendor_all_and_a_store(api, stores, path):
    sep = "&" if "?" in path else "?"
    for vendor in ("all", "safeway", "target", "lunardis"):
        assert api.get(f"{path}{sep}vendor={vendor}").status_code == 200, vendor


def test_status_page_has_a_section_per_store(api, stores):
    page = api.get("/").get_data(as_text=True)
    assert '<h2 id="store-safeway">Safeway</h2>' in page
    assert '<h2 id="store-target">Target</h2>' in page
    assert "Lunardi" not in page
    assert "Account: Target (Circle account)" in page
    assert "Saved-offer slots: 41 of 75" in page
    assert "Tidyco Dish Soap 20 oz" in page
    one = api.get("/?vendor=target").get_data(as_text=True)
    assert "store-safeway" not in one
    assert "store-target" in one
