"""The Target save plan (v2 design sections 5.3 and 6.3): ``POST /api/v1/save-plan``.

Fill, reserve, never unsaving a person's save, the swap margin, no-history ordering, bonus
thresholds, the do-not-resave mark, validation, and the auth rule. Every value is synthetic:
made-up TCINs and offer ids, invented brands, store 9999.
"""

from __future__ import annotations

from datetime import UTC, datetime, timedelta

import pytest
from history_builder import History, iso

from coupon_clipper import fingerprint, ingest, save_plan

NOW = datetime(2026, 12, 2, 18, 0, 0, tzinfo=UTC)
TODAY = NOW.date()
SOON = iso(NOW + timedelta(days=5))
LATER = iso(NOW + timedelta(days=9))
PATH = "/api/v1/save-plan"


@pytest.fixture(autouse=True)
def clock(monkeypatch):
    monkeypatch.setattr(ingest, "now", lambda: NOW)


@pytest.fixture
def target(db):
    """Target history: six trips each for four products at $4.00, brands known from offers."""
    t = History(db, "target")
    for n, name in enumerate(
        ["Tidyco Dish Soap", "Brightex Paper Towels", "Puremist Hand Soap", "Glowberry Shampoo"]
    ):
        t.buy(
            {"name": name, "price": 400, "department": "Homecare", "tcin": f"0000000{n + 1}"},
            6,
            TODAY,
        )
    # The brands are known from Safeway's offers (an offer's brand field), as in production
    # where Target's offers carry no brand of their own.
    safeway = History(db, "safeway")
    for n, brand in enumerate(["Tidyco", "Brightex", "Puremist", "Glowberry", "Sunvale"]):
        safeway.offer(f"100000{n}", brand=brand, status="expired")
    return t


def coupon(history, offer_id, description, value_text, **fields):
    """A Target "Coupon:" offer, current and clip eligible unless ``fields`` say otherwise."""
    row = {
        "program": "circle_coupon",
        "program_type": None,
        "name": "Coupon",
        "description": description,
        "value_text": value_text,
        "ends_at": LATER,
        "status": "unclipped",
    }
    row.update(fields)
    return history.offer(offer_id, **row)


def saved_by_extension(history, offer_id, description, value_text, **fields):
    """A coupon the extension saved: clipped, ``saved_by`` extension, and an ok clip event."""
    pk = coupon(
        history,
        offer_id,
        description,
        value_text,
        status="clipped",
        saved_by="extension",
        **fields,
    )
    history.clip(offer_id, NOW - timedelta(days=1), offer_id=pk)
    return pk


def plan(api, saved=(), slots=75, reserve=0, **kwargs):
    body = {"vendor": "target", "slots": slots, "reserve": reserve, "saved": list(saved)}
    response = api.post(PATH, json=body, **kwargs)
    assert response.status_code == 200, response.get_json()
    return response.get_json()


def mark(db, offer_id):
    return db.execute(
        "SELECT no_resave_since FROM offers WHERE vendor = 'target' AND vendor_offer_id = ?",
        (offer_id,),
    ).fetchone()[0]


# Fill and reserve ---------------------------------------------------------------------------


def test_fill_saves_the_best_offers_best_first_up_to_the_free_slots(api, target):
    coupon(target, "9000001", "Save $1.00 ONE Tidyco Dish Soap", "$1 off")  # 100
    coupon(target, "9000002", "Save $2.00 ONE Brightex Paper Towels", "$2 off")  # 200
    coupon(target, "9000003", "Save $1.50 ONE Puremist Hand Soap", "$1.50 off")  # 150
    coupon(target, "9000004", "Save $0.50 ONE Glowberry Shampoo", "$0.50 off")  # 50
    assert plan(api, slots=3) == {
        "save": ["9000002", "9000003", "9000001"],
        "unsave": [],
        "keep": [],
    }
    assert plan(api, slots=75)["save"] == ["9000002", "9000003", "9000001", "9000004"]


def test_reserve_and_a_persons_saves_take_slots_first(api, target):
    for n in range(8):
        coupon(target, f"900001{n}", "Save ONE Tidyco Dish Soap", f"$0.{n + 1}0 off")
    target.offer("9000090", program="circle_coupon", status="clipped", saved_by="person")
    target.offer("9000091", program="circle_coupon", status="clipped", saved_by="person")
    # 10 slots, 5 kept free: 5 for the extension.
    assert len(plan(api, slots=10, reserve=5)["save"]) == 5
    # Two of them already hold a person's saves: 10 - 2 - 5 = 3.
    result = plan(api, saved=["9000090", "9000091"], slots=10, reserve=5)
    assert result["save"] == ["9000017", "9000016", "9000015"]
    assert result["keep"] == ["9000090", "9000091"]
    # The reserve can take every slot.
    assert plan(api, slots=5, reserve=5)["save"] == []


def test_only_current_eligible_offers_are_saved(api, target, db):
    good = "Save $1.00 ONE Tidyco Dish Soap"
    coupon(target, "9000001", good, "$1 off")
    coupon(target, "9000002", good, "$3 off", status="expired")
    coupon(target, "9000003", good, "$3 off", ends_at=iso(NOW - timedelta(hours=1)))
    coupon(target, "9000004", good, "$3 off", starts_at=iso(NOW + timedelta(days=1)))
    coupon(target, "9000005", good, "$3 off", auto_applied=1, clip_eligible=0)
    coupon(target, "9000006", good, "$3 off", redemption_limit=1, redeemed_count=1)
    coupon(target, "9000007", good, "$3 off", no_resave_since=iso(NOW - timedelta(days=2)))
    assert plan(api)["save"] == ["9000001"]


# Whose save it is ----------------------------------------------------------------------------


def test_a_persons_save_is_never_unsaved(api, target, db):
    # Low-value offers a person saved, and one the server has never seen.
    target.offer(
        "9000090",
        program="circle_coupon",
        value_text="$0.10 off",
        status="clipped",
        saved_by="person",
        ends_at=LATER,
    )
    # Marked extension but with no ok clip event: not the extension's.
    pk = target.offer(
        "9000091",
        program="circle_coupon",
        value_text="$0.10 off",
        status="clipped",
        saved_by="extension",
        ends_at=LATER,
    )
    target.clip("9000091", NOW - timedelta(days=2), ok=False, offer_id=pk)
    # The extension saved it, unsaved it, and a person saved it again.
    pk = target.offer(
        "9000092",
        program="circle_coupon",
        value_text="$0.10 off",
        status="clipped",
        saved_by="extension",
        ends_at=LATER,
    )
    target.clip("9000092", NOW - timedelta(days=3), offer_id=pk)
    target.clip("9000092", NOW - timedelta(days=2), offer_id=pk, action="unclip")
    # Far better offers are waiting, and every slot is taken.
    for n in range(4):
        coupon(target, f"900000{n}", "Save $3.00 ONE Tidyco Dish Soap", "$3 off")
    saved = ["9000090", "9000091", "9000092", "9999999"]
    assert plan(api, saved=saved, slots=4) == {"save": [], "unsave": [], "keep": saved}
    # With room, the extension adds beside them and still unsaves nothing.
    result = plan(api, saved=saved, slots=6)
    assert (len(result["save"]), result["unsave"], result["keep"]) == (2, [], saved)


def test_keep_lists_every_saved_offer_not_unsaved_in_request_order(api, target):
    saved_by_extension(target, "9000001", "Save $1.00 ONE Tidyco Dish Soap", "$1 off")
    target.offer("9000090", program="circle_coupon", status="clipped", saved_by="person")
    result = plan(api, saved=["9000090", "9000001"], slots=10)
    assert result == {"save": [], "unsave": [], "keep": ["9000090", "9000001"]}


# Swaps and the margin ------------------------------------------------------------------------


def test_swap_needs_the_margin(api, target):
    saved_by_extension(target, "9000001", "Save $1.00 ONE Tidyco Dish Soap", "$1 off")  # 100
    coupon(target, "9000002", "Save $1.10 ONE Brightex Paper Towels", "$1.10 off")  # 110
    full = {"saved": ["9000001"], "slots": 1}
    # Better, but by less than 25%: no swap.
    assert plan(api, **full) == {"save": [], "unsave": [], "keep": ["9000001"]}
    # 150 is at least 25% and 10 points more: swap.
    coupon(target, "9000003", "Save $1.50 ONE Puremist Hand Soap", "$1.50 off")
    assert plan(api, **full) == {"save": ["9000003"], "unsave": ["9000001"], "keep": []}


def test_swap_needs_the_absolute_margin_on_small_scores(api, target):
    saved_by_extension(target, "9000001", "Save $0.20 ONE Tidyco Dish Soap", "$0.20 off")  # 20
    # 28 is 40% more but only 8 points: no swap.
    coupon(target, "9000002", "Save $0.28 ONE Brightex Paper Towels", "$0.28 off")
    assert plan(api, saved=["9000001"], slots=1)["unsave"] == []


def test_beats_follows_the_rank_groups_then_the_margin():
    def entry(group, points):
        return save_plan.Ranked("1", group, points, 0, NOW, saved=False)

    assert save_plan.beats(entry(save_plan.MATCHED, 1.0), entry(save_plan.NO_HISTORY, 300.0))
    assert not save_plan.beats(entry(save_plan.NO_HISTORY, 300.0), entry(save_plan.MATCHED, 1.0))
    assert save_plan.beats(entry(save_plan.WORTHLESS, 0.0), entry(save_plan.UNUSABLE, 0.0))
    assert save_plan.beats(entry(save_plan.MATCHED, 125.0), entry(save_plan.MATCHED, 100.0))
    assert not save_plan.beats(entry(save_plan.MATCHED, 124.9), entry(save_plan.MATCHED, 100.0))
    assert not save_plan.beats(entry(save_plan.MATCHED, 19.0), entry(save_plan.MATCHED, 10.0))


def test_free_slots_fill_first_then_swaps_replace_the_worst(api, target):
    saved_by_extension(target, "9000001", "Save $0.20 ONE Tidyco Dish Soap", "$0.20 off")  # 20
    saved_by_extension(target, "9000002", "Save $1.00 ONE Tidyco Dish Soap", "$1 off")  # 100
    coupon(target, "9000003", "Save $2.00 ONE Brightex Paper Towels", "$2 off")  # 200
    coupon(target, "9000004", "Save $1.50 ONE Puremist Hand Soap", "$1.50 off")  # 150
    result = plan(api, saved=["9000001", "9000002"], slots=3)
    # One free slot takes the best; the next replaces the worst extension save.
    assert result == {
        "save": ["9000003", "9000004"],
        "unsave": ["9000001"],
        "keep": ["9000002"],
    }


def test_unsaves_happen_only_as_swaps_when_a_person_eats_into_the_reserve(api, target):
    for n in range(3):
        saved_by_extension(target, f"900000{n}", "Save $0.20 ONE Tidyco Dish Soap", "$0.20 off")
    target.offer("9000090", program="circle_coupon", status="clipped", saved_by="person")
    target.offer("9000091", program="circle_coupon", status="clipped", saved_by="person")
    saved = ["9000000", "9000001", "9000002", "9000090", "9000091"]
    # 5 slots, 2 reserved, 2 a person's: the extension may hold 1 but holds 3. Nothing better
    # is waiting, so nothing is unsaved to win the slots back.
    assert plan(api, saved=saved, slots=5, reserve=2) == {"save": [], "unsave": [], "keep": saved}
    # Better offers waiting: one for one swaps, never a net add or a net removal.
    for n in range(4):
        coupon(target, f"900002{n}", "Save $2.00 ONE Brightex Paper Towels", "$2 off")
    result = plan(api, saved=saved, slots=5, reserve=2)
    assert len(result["save"]) == len(result["unsave"]) == 3
    assert result["keep"] == ["9000090", "9000091"]


def test_a_saved_offer_that_can_no_longer_be_used_is_swapped_first(api, target):
    saved_by_extension(target, "9000001", "Save $1.00 ONE Tidyco Dish Soap", "$1 off")
    saved_by_extension(
        target,
        "9000002",
        "Save $3.00 ONE Tidyco Dish Soap",
        "$3 off",
        redemption_limit=1,
        redeemed_count=1,
    )
    coupon(target, "9000003", "Save $1.00 ONE Unknownbrand Thing", "$0.25 off")  # no history
    result = plan(api, saved=["9000001", "9000002"], slots=2)
    assert result == {"save": ["9000003"], "unsave": ["9000002"], "keep": ["9000001"]}


# Ranking -------------------------------------------------------------------------------------


def test_no_history_offers_rank_by_value_after_every_matched_offer(api, target):
    coupon(target, "9000001", "Save $0.20 ONE Tidyco Dish Soap", "$0.20 off")  # matched, 20
    coupon(target, "9000002", "Save $5.00 ONE Nobrand Lamp", "$5 off")  # no history
    coupon(target, "9000003", "Save $2.00 ONE Nobrand Rug", "$2 off")  # no history
    coupon(target, "9000004", "Save $12.00 ONE Nobrand Chair", "$12 off")  # value capped
    coupon(target, "9000005", "Save $10.00 ONE Nobrand Desk", "$10 off")  # value capped
    assert plan(api)["save"] == ["9000001", "9000004", "9000005", "9000002", "9000003"]


def test_ties_go_to_the_larger_saving_then_the_sooner_expiry(api, target):
    coupon(target, "9000001", "Save $2.00 ONE Nobrand Rug", "$2 off", ends_at=LATER)
    coupon(target, "9000002", "Save $2.00 ONE Nobrand Rug", "$2 off", ends_at=SOON)
    coupon(target, "9000003", "Save $2.00 ONE Nobrand Rug", "$2 off", ends_at=None)
    assert plan(api)["save"] == ["9000002", "9000001", "9000003"]


@pytest.fixture
def homecare_trips(db):
    """Target trips with $60, $60, $60, $20, and $20 of Homecare, and one with toys only."""
    t = History(db, "target")
    for n, cents in enumerate([6000, 6000, 6000, 2000, 2000]):
        t.receipt(
            TODAY - timedelta(days=10 * (n + 1)),
            [
                {"name": "Example Cleaner", "price": cents // 2, "qty": 2, "tcin": "00000011"},
                {"name": "Example Mug", "price": 900, "department": "Kitchen", "tcin": "00000012"},
            ],
        )
    db.execute("UPDATE products SET department = 'HOMECARE' WHERE tcin = '00000011'")
    db.commit()
    return t


def bonus(history, offer_id, spend, off, department, **fields):
    return history.offer(
        offer_id,
        program="circle_bonus",
        program_type=None,
        name=f"Bonus: ${off} off",
        description=f"${off} off when you spend ${spend} on {department} items",
        value_text=f"${off} off",
        min_purchase_cents=spend * 100,
        ends_at=LATER,
        **fields,
    )


def test_bonus_scores_by_trips_reaching_its_threshold(api, homecare_trips):
    bonus(homecare_trips, "9000001", 100, 20, "Homecare")  # never reached: zero
    bonus(homecare_trips, "9000002", 40, 10, "Toys")  # no history in the department
    bonus(homecare_trips, "9000003", 50, 15, "Homecare")  # reached on 3 trips
    bonus(homecare_trips, "9000004", 15, 2, "Home Care")  # reached on all 5
    result = plan(api)
    # Matched and reached by score, then no history by value, then the unreachable one.
    assert result["save"] == ["9000003", "9000004", "9000002", "9000001"]


def test_bonus_with_no_threshold_is_reached_by_any_spend(api, homecare_trips):
    for offer_id, category in (("9000001", "Garden"), ("9000002", "Homecare")):
        homecare_trips.offer(
            offer_id,
            program="circle_bonus",
            value_text="$5 off",
            description="$5 off",
            category=category,
            ends_at=LATER,
        )
    assert plan(api)["save"] == ["9000002", "9000001"]


# Do not resave -------------------------------------------------------------------------------


def snapshot(api, *offers):
    response = api.post("/api/v1/offers", json={"vendor": "target", "offers": list(offers)})
    assert response.status_code == 200


def target_offer(offer_id, status="unclipped", **changes):
    return {
        "offer_id": offer_id,
        "program": "circle_coupon",
        "description": "Save $1.00 ONE Tidyco Dish Soap",
        "value_text": "$1 off",
        "ends_at": LATER,
        "status": status,
        "redemption_limit": 1,
        **changes,
    }


def clip_event(api, offer_id, action="clip", at=NOW - timedelta(hours=1)):
    event = {"offer_id": offer_id, "clipped_at": iso(at), "result": "ok", "action": action}
    response = api.post(
        "/api/v1/clip-events",
        json={"vendor": "target", "machine": "laptop", "events": [event]},
    )
    assert response.status_code == 200


def test_a_person_removing_an_extension_save_marks_it_do_not_resave(api, db, target):
    # Run 1: the extension saves the offer.
    snapshot(api, target_offer("9000001"))
    assert plan(api)["save"] == ["9000001"]
    clip_event(api, "9000001")
    # Run 2: still saved.
    snapshot(api, target_offer("9000001", status="clipped"))
    assert plan(api, saved=["9000001"]) == {"save": [], "unsave": [], "keep": ["9000001"]}
    assert mark(db, "9000001") is None
    # Run 3: a person removed it.
    snapshot(api, target_offer("9000001"))
    assert plan(api)["save"] == []
    assert mark(db, "9000001") == ingest.stamp(NOW)
    # It stays marked, and the mark keeps its first time.
    assert plan(api)["save"] == []
    assert mark(db, "9000001") == ingest.stamp(NOW)
    # A person saves it again: theirs now, so never unsaved, even for a far better offer.
    snapshot(
        api,
        target_offer("9000001", status="clipped"),
        target_offer(
            "9000002", description="Save $3.00 ONE Brightex Paper Towels", value_text="$3 off"
        ),
    )
    assert plan(api, saved=["9000001"], slots=1) == {
        "save": [],
        "unsave": [],
        "keep": ["9000001"],
    }


def test_a_person_resaving_before_any_plan_saw_the_removal_owns_it(api, db, target):
    snapshot(api, target_offer("9000001"))
    assert plan(api)["save"] == ["9000001"]
    clip_event(api, "9000001")
    # A run sees it removed but stops before asking for a plan, so nothing is marked; by the
    # next run a person has saved it again. Its newest ok event is still the extension's clip,
    # but the snapshots say a person saved it.
    snapshot(api, target_offer("9000001"))
    better = target_offer(
        "9000002", description="Save $3.00 ONE Brightex Paper Towels", value_text="$3 off"
    )
    snapshot(api, target_offer("9000001", status="clipped"), better)
    assert plan(api, saved=["9000001"], slots=1) == {
        "save": [],
        "unsave": [],
        "keep": ["9000001"],
    }


@pytest.mark.parametrize(
    ("changes", "why"),
    [
        ({"redeemed_count": 1}, "used up"),
        ({"ends_at": iso(NOW - timedelta(minutes=1))}, "ended"),
    ],
)
def test_an_offer_gone_because_it_ended_or_was_used_up_is_not_marked(api, db, target, changes, why):
    snapshot(api, target_offer("9000001"))
    clip_event(api, "9000001")
    snapshot(api, target_offer("9000001", **changes))
    plan(api)
    assert mark(db, "9000001") is None, why


def test_an_offer_missing_from_the_snapshot_is_not_marked(api, db, target):
    snapshot(api, target_offer("9000001"), target_offer("9000002"))
    clip_event(api, "9000001")
    snapshot(api, target_offer("9000002"))  # 9000001 is gone from the grid: expired
    plan(api)
    assert mark(db, "9000001") is None


def test_the_extensions_own_unsave_is_not_marked(api, db, target):
    snapshot(api, target_offer("9000001"))
    clip_event(api, "9000001", at=NOW - timedelta(hours=2))
    clip_event(api, "9000001", action="unclip", at=NOW - timedelta(hours=1))
    snapshot(api, target_offer("9000001"))
    assert plan(api)["save"] == ["9000001"]
    assert mark(db, "9000001") is None


def test_a_stale_snapshot_still_showing_it_saved_is_not_marked(api, db, target):
    snapshot(api, target_offer("9000001"))
    clip_event(api, "9000001")
    # The latest snapshot shows it saved; only the request leaves it out. Two sources must
    # agree before an offer is marked.
    plan(api, saved=[])
    assert mark(db, "9000001") is None


def test_a_person_saved_offer_they_removed_is_not_marked(api, db, target):
    snapshot(api, target_offer("9000001", status="clipped"))  # saved by a person
    snapshot(api, target_offer("9000001"))  # and removed
    assert plan(api)["save"] == ["9000001"]
    assert mark(db, "9000001") is None


# Validation, limits, and auth ----------------------------------------------------------------


def body(**changes):
    return {"vendor": "target", "slots": 75, "reserve": 5, "saved": ["9000001"]} | changes


@pytest.mark.parametrize(
    ("payload", "field", "message"),
    [
        ({"slots": 75, "reserve": 5, "saved": []}, "vendor", "required"),
        (body(slots=None), "slots", "required"),
        (body(saved=None), "saved", "required"),
        (body(slots=-1), "slots", "must be from 0 to 1000"),
        (body(slots=1001), "slots", "must be from 0 to 1000"),
        (body(slots="75"), "slots", "must be a whole number"),
        (body(slots=True), "slots", "must be a whole number"),
        (body(reserve=76), "reserve", "must be at most slots"),
        (body(saved="9000001"), "saved", "must be a list"),
        (body(saved=["9000 001"]), "saved[0]", "has characters or a format that is not allowed"),
        (body(saved=["9000001", "9000001"]), "saved[1]", "repeated in this request"),
        (
            body(saved=[str(n) for n in range(save_plan.MAX_SAVED + 1)]),
            "saved",
            f"must have at most {save_plan.MAX_SAVED} entries",
        ),
        (body(extra=1), "extra", "unknown field"),
        (body(vendor="examplemart"), "vendor", "unknown vendor"),
        (body(vendor="safeway"), "vendor", "this store has no save plan"),
        (body(vendor="lunardis"), "vendor", "this store has no save plan"),
    ],
)
def test_validation(api, db, target, payload, field, message):
    response = api.post(PATH, json=payload)
    assert response.status_code == 400
    assert {"field": field, "message": message} in response.get_json()["details"]


def test_request_shape_is_refused_like_every_ingest_route(api):
    assert api.post(PATH, data="vendor=target", content_type="text/plain").status_code == 415
    response = api.post(
        PATH, data=b'{"vendor": "target", "vendor": "x"}', content_type="application/json"
    )
    assert response.get_json() == {"error": "body is not valid JSON"}
    assert api.post(f"{PATH}?debug=1", json=body()).status_code == 400
    assert api.get(PATH).status_code == 405


def test_body_size_limit(api):
    padding = "x" * save_plan.SAVE_PLAN_MAX_BYTES
    response = api.post(PATH, data=f'{{"pad": "{padding}"}}', content_type="application/json")
    assert response.status_code == 413
    assert response.get_json() == {
        "error": "request body too large",
        "limit_bytes": save_plan.SAVE_PLAN_MAX_BYTES,
    }


def test_route_follows_the_auth_rule(api, db, target):
    snapshot(api, target_offer("9000001"))
    clip_event(api, "9000001")
    snapshot(api, target_offer("9000001"))  # a removal the plan would mark
    payload = body(saved=[])
    assert api.post(PATH, json=payload, via="tunnel", jwt=None).status_code == 401
    assert api.post(PATH, json=payload, via="outside").status_code == 401
    bad = api.make_jwt(aud=["some-other-application"])
    assert api.post(PATH, json=payload, via="tunnel", jwt=bad).status_code == 403
    assert mark(db, "9000001") is None  # refused requests wrote nothing
    assert api.post(PATH, json=payload, via="tunnel").status_code == 200
    token = api.make_jwt(email=None, common_name="0000test.access")
    assert api.post(PATH, json=payload, via="tunnel", jwt=token).status_code == 200
    assert api.post(PATH, json=payload).status_code == 200


def test_a_different_account_is_refused_and_nothing_is_marked(api, db, target):
    salt = api.get("/api/v1/fingerprint-salt?vendor=target").get_json()["salt"]
    mine = {fingerprint.HEADER: fingerprint.digest(salt, "example-guest-0001")}
    other = {fingerprint.HEADER: fingerprint.digest(salt, "example-guest-0002")}
    snapshot(api, target_offer("9000001"))
    assert api.post(PATH, json=body(saved=[]), headers=mine).status_code == 200  # pins
    clip_event(api, "9000001")
    snapshot(api, target_offer("9000001"))
    response = api.post(PATH, json=body(saved=[]), headers=other)
    assert response.status_code == 409
    assert response.get_json() == {"error": "account_mismatch", "vendor": "target"}
    assert mark(db, "9000001") is None
    assert api.post(PATH, json=body(saved=[]), headers=mine).status_code == 200
    assert mark(db, "9000001") == ingest.stamp(NOW)
