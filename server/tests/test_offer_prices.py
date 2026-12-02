"""Price-type offers become price observations when the offer snapshot is posted
(``offer_prices.py``), and the scorer uses them. Every value is synthetic."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta

import pytest
from history_builder import History

from coupon_clipper import ingest
from coupon_clipper.scoring import find_deals

T0 = datetime(2026, 12, 2, 18, 0, 0, tzinfo=UTC)
TODAY = T0.date()
NEXT_WEEK = "2026-12-09T07:59:59Z"


@pytest.fixture
def clock(monkeypatch):
    class Clock:
        current = T0

        def advance(self, **kwargs):
            self.current += timedelta(**kwargs)

    c = Clock()
    monkeypatch.setattr(ingest, "now", lambda: c.current)
    return c


@pytest.fixture
def household(db):
    history = History(db)
    # A brand the household buys, known from an old offer's brand field.
    history.offer("BRAND-0", brand="Fizzo", status="expired")
    history.buy(
        {"name": "Fizzo Diet Cola 12 Pack", "price": 899, "department": "Beverages"}, 6, TODAY
    )
    # No known brand: the scorer's matcher can never give this one the product tier by name.
    history.buy({"name": "Plain Whole Milk Gallon", "price": 499, "department": "Dairy"}, 6, TODAY)
    return history


def offer(offer_id, **changes):
    o = {
        "offer_id": offer_id,
        "program": "PD",
        "program_type": "ITEM_DISCOUNT",
        "promo_type": "BASE",
        "name": "Plain Whole Milk Gallon",
        "category": "Dairy",
        "value_text": "$3.49  Each",
        "regular_price_cents": 499,
        "usage_type": "U",
        "starts_at": "2026-11-30T08:00:00.000Z",
        "ends_at": NEXT_WEEK,
        "status": "unclipped",
    }
    o.update(changes)
    return o


def post_offers(api, *offers):
    response = api.post("/api/v1/offers", json={"vendor": "safeway", "offers": list(offers)})
    assert response.status_code == 200, response.get_json()
    return response.get_json()


def price_rows(db):
    return db.execute(
        "SELECT p.name, pr.*, o.vendor_offer_id FROM prices pr"
        " JOIN products p ON p.id = pr.product_id"
        " LEFT JOIN offers o ON o.id = pr.offer_id ORDER BY pr.id"
    ).fetchall()


# Parsing and tying an offer to a product -----------------------------------------------------


def test_price_offer_is_recorded_as_an_observation(api, db, clock, household):
    result = post_offers(api, offer("PD-1"))
    assert result["prices_observed"] == 1
    (row,) = price_rows(db)
    assert row["name"] == "Plain Whole Milk Gallon"
    assert row["source"] == "offer"
    assert row["vendor_offer_id"] == "PD-1"
    assert (row["sale_price_cents"], row["regular_price_cents"]) == (349, 499)
    assert row["promo_text"] == "$3.49  Each"
    assert row["observed_at"] == "2026-12-02T18:00:00Z"
    assert row["store_id"] is None


def test_the_regular_price_is_optional(api, db, clock, household):
    post_offers(api, offer("PD-1", regular_price_cents=None))
    (row,) = price_rows(db)
    assert (row["sale_price_cents"], row["regular_price_cents"]) == (349, None)


def test_a_branded_product_is_tied_by_the_scorers_product_match(api, db, clock, household):
    post_offers(
        api,
        offer(
            "PD-2",
            brand="Fizzo",
            name="Fizzo Diet Cola 12 Pack, Selected Varieties",
            category="Beverages",
            value_text="$6.99 Each",
            regular_price_cents=899,
        ),
    )
    (row,) = price_rows(db)
    assert (row["name"], row["sale_price_cents"]) == ("Fizzo Diet Cola 12 Pack", 699)


@pytest.mark.parametrize(
    "changes",
    [
        {"name": "Plain Whole Milk Quart"},  # another size is another product
        {"name": "Plain Milk"},  # fewer words than the product has
        {"name": "Plain Whole Milk Gallon Chocolate"},  # a variant
        {"name": "Plain"},  # one word is never enough
        {"program": "MF", "promo_type": None},  # not a price-type offer
        {"value_text": "$1.00 OFF"},  # a coupon, not a price
        {"value_text": "Earn 10X Points*"},
        {"value_text": None},
        {"program_type": "WOD_OR_POD", "promo_subtype": "WOD", "name": "Plain Whole Milk Gallon"},
        {"ends_at": "2026-12-01T07:59:59Z"},  # already over
        {"starts_at": "2026-12-05T08:00:00Z"},  # not started
    ],
)
def test_offers_that_are_not_a_sure_price_for_a_product_record_nothing(
    api, db, clock, household, changes
):
    result = post_offers(api, offer("PD-3", **changes))
    assert result["prices_observed"] == 0
    assert price_rows(db) == []


def test_a_product_the_household_never_bought_records_nothing(api, db, clock, household):
    post_offers(api, offer("PD-4", name="Plain Skim Milk Gallon"))
    assert price_rows(db) == []


def test_without_history_there_is_nothing_to_tie(api, db, clock):
    assert post_offers(api, offer("PD-5"))["prices_observed"] == 0


def test_a_base_offer_outside_the_pd_program_counts(api, db, clock, household):
    post_offers(api, offer("SC-1", program="SC", promo_type="BASE"))
    assert len(price_rows(db)) == 1


def test_the_lowest_price_wins_when_two_offers_name_one_product(api, db, clock, household):
    post_offers(
        api,
        offer("PD-6", value_text="$3.99 Each"),
        offer("PD-7", value_text="$3.49 Each"),
    )
    (row,) = price_rows(db)
    assert (row["vendor_offer_id"], row["sale_price_cents"]) == ("PD-7", 349)


# At most once a day ------------------------------------------------------------------------


def test_at_most_one_observation_a_day_unless_the_price_changes(api, db, clock, household):
    assert post_offers(api, offer("PD-8"))["prices_observed"] == 1
    clock.advance(hours=3)  # a later run, same UTC day
    assert post_offers(api, offer("PD-8"))["prices_observed"] == 0
    assert len(price_rows(db)) == 1

    clock.advance(hours=1)  # the price drops further the same day: worth keeping
    assert post_offers(api, offer("PD-8", value_text="$2.99 Each"))["prices_observed"] == 1
    assert len(price_rows(db)) == 2

    clock.advance(hours=24)  # the first run of the next day
    assert post_offers(api, offer("PD-8", value_text="$2.99 Each"))["prices_observed"] == 1
    assert [r["sale_price_cents"] for r in price_rows(db)] == [349, 299, 299]


def test_re_posting_the_same_snapshot_is_idempotent(api, db, clock, household):
    post_offers(api, offer("PD-9"))
    assert post_offers(api, offer("PD-9"))["prices_observed"] == 0
    assert len(price_rows(db)) == 1


# Scoring -----------------------------------------------------------------------------------


def coupon(offer_id="MF-1", **changes):
    return offer(
        offer_id,
        program="MF",
        promo_type=None,
        brand="Fizzo",
        name="Fizzo Diet Cola 12 Pack",
        category="Beverages",
        value_text="$1.00 OFF",
        regular_price_cents=None,
        **changes,
    )


def test_an_observation_changes_a_deals_rank(api, db, clock, household):
    snapshot = [coupon(), offer("PD-10")]

    def ranking():
        deals = find_deals(db, "safeway", clock.current)
        return [(d["id"], d["tier"], d["score"]) for d in deals]

    # The same snapshot, with its observation taken back out: the milk offer can only match by
    # department, so the cola coupon leads.
    post_offers(api, *snapshot)
    assert len(price_rows(db)) == 1
    db.execute("DELETE FROM prices")
    db.commit()
    before = ranking()
    assert [(i, tier) for i, tier, _s in before] == [
        ("product:upc:000000000001", "product"),
        ("offer:PD-10", "department"),
    ]

    # With the observation, the milk is a product deal: $3.49 against the $4.99 usual. It
    # outranks the coupon and its own department-tier score.
    clock.advance(hours=24)
    post_offers(api, *snapshot)
    after = ranking()
    assert [(i, tier) for i, tier, _s in after] == [
        ("product:upc:000000000002", "product"),
        ("product:upc:000000000001", "product"),
    ]
    assert after[0][2] > after[1][2] == before[0][2]
    assert after[0][2] > before[1][2]
    milk = next(d for d in find_deals(db, "safeway", clock.current) if d["product"]["id"])
    assert milk["product"]["name"] == "Plain Whole Milk Gallon"
    assert milk["sale_price_cents"] == 349
    assert milk["usual_price_cents"] == 499
    assert milk["savings_cents"] == 150
    assert [o["vendor_offer_id"] for o in milk["offers"]] == ["PD-10"]


def test_a_coupon_stacks_on_a_sale_price_from_an_observation(api, db, clock, household):
    post_offers(
        api,
        offer(
            "PD-11",
            brand="Fizzo",
            name="Fizzo Diet Cola 12 Pack",
            category="Beverages",
            value_text="$6.99 Each",
            regular_price_cents=899,
        ),
        coupon("MF-2"),
    )
    assert len(price_rows(db)) == 1
    (deal,) = find_deals(db, "safeway", T0)
    assert deal["tier"] == "product"
    assert [o["vendor_offer_id"] for o in deal["offers"]] == ["PD-11", "MF-2"]
    assert deal["sale_price_cents"] == 699
    assert deal["current_price_cents"] == 599
    assert deal["savings_cents"] == 300
    assert deal["why"].startswith("On sale for $6.99, plus $1.00 off with the coupon: $5.99")


def test_an_observation_stops_counting_when_its_offer_is_gone(api, db, clock, household):
    post_offers(api, offer("PD-12"), coupon("MF-3"))
    names = [d["product"]["name"] for d in find_deals(db, "safeway", clock.current) if d["product"]]
    assert "Plain Whole Milk Gallon" in names
    clock.advance(hours=3)
    post_offers(api, coupon("MF-3"))  # the price offer left the gallery
    assert len(price_rows(db)) == 1  # the history stays
    names = [d["product"]["name"] for d in find_deals(db, "safeway", clock.current) if d["product"]]
    assert names == ["Fizzo Diet Cola 12 Pack"]
