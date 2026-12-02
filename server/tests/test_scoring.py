"""Matching tiers, scoring order, stacking, and basket offers (design section 6.4)."""

from datetime import UTC, date, datetime, timedelta

import pytest
from history_builder import History

from coupon_clipper.profile import build_profile
from coupon_clipper.scoring import (
    Matcher,
    OfferValue,
    active_offers,
    find_basket_offers,
    find_deals,
    frequency_score,
    parse_value,
    score_deal,
    top_deals,
    value_score,
)

NOW = datetime(2026, 6, 1, 12, 0, tzinfo=UTC)
TODAY = NOW.date()
NEXT_WEEK = "2026-06-08T06:59:59Z"


def deal_for(deals, name):
    found = [d for d in deals if d["product"] and d["product"]["name"] == name]
    assert len(found) == 1, [d["id"] for d in deals]
    return found[0]


# Offer values ---------------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        ("$1.00 OFF", OfferValue("amount_off", cents=100)),
        ("$2 off when you buy 2", OfferValue("amount_off", cents=100, note="on 2")),
        ("50% off", OfferValue("percent_off", fraction=0.5)),
        ("Buy 1, get 1 FREE", OfferValue("percent_off", fraction=0.5, note="when you buy 2")),
        ("$7.89  Each", OfferValue("price", cents=789)),
        ("$2.99/lb", OfferValue("price", cents=299)),
        ("2 for $5.00", OfferValue("price", cents=250)),
        ("$6.00 REBATE via Venmo or PayPal", OfferValue("amount_off", 600, note="as a rebate")),
        ("Earn 10X Points*", OfferValue("unknown")),
        ("", OfferValue("unknown")),
        (None, OfferValue("unknown")),
    ],
)
def test_parse_value(text, expected):
    assert parse_value(text) == expected


def test_value_uses_the_larger_of_percent_and_dollars():
    # A $14 discount on a $60 olive oil (23%) and 50% off a $1.50 yogurt both rank.
    assert value_score(1400, 1400 / 6000) == 3.0
    assert value_score(75, 0.5) == 2.0
    assert value_score(None, None) > 0
    assert frequency_score(0) < frequency_score(1) < frequency_score(6) == frequency_score(20)
    assert score_deal("product", 6, 300, 0.1) > score_deal("brand", 6, 300, 0.1)
    assert score_deal("brand", 6, 300, 0.1) > score_deal("department", 6, 300, 0.1)


# Matching tiers -------------------------------------------------------------------------------


@pytest.fixture
def household(db):
    history = History(db)
    # Brands the household buys, known from offer brand fields.
    for n, brand in enumerate(["Fizzo", "Rosie", "Glimmer"]):
        history.offer(f"BRAND-{n}", brand=brand, status="expired")
    history.buy(
        {"name": "Fizzo Diet Cola 12 Pack", "price": 899, "department": "Beverages"}, 6, TODAY
    )
    history.buy(
        {"name": "Rosie Organic Whole Chicken", "price": 1043, "department": "Meat & Seafood"},
        2,
        TODAY,
        every_days=30,
    )
    history.buy({"name": "Glimmer Hand Soap", "price": 399, "department": "Household"}, 1, TODAY)
    return history


def match(db, offer_id):
    profile = build_profile(db, "safeway", TODAY)
    offer = db.execute("SELECT * FROM offers WHERE id = ?", (offer_id,)).fetchone()
    return Matcher(profile).match(offer)


def test_tier_product_needs_brand_and_product_words(db, household):
    offer = household.offer(
        "P-1", brand="Rosie", name="Rosie Organic Whole Chicken", value_text="$2.00 OFF"
    )
    found = match(db, offer)
    assert found.tier == "product"
    assert [p.name for p in found.products] == ["Rosie Organic Whole Chicken"]


def test_tier_product_brand_can_be_in_the_description(db, household):
    offer = household.offer(
        "P-2", name="Diet Cola 12 Pack", description="Fizzo 12 pack cans", value_text="$1 OFF"
    )
    assert match(db, offer).tier == "product"


def test_product_words_without_the_brand_are_not_a_product_match(db, household):
    offer = household.offer("P-3", brand="Othercola", name="Othercola Diet Cola 12 Pack")
    found = match(db, offer)
    assert found is None or found.tier != "product"


def test_tier_brand(db, household):
    offer = household.offer("B-1", brand="Fizzo", name="Fizzo Sparkling Water")
    found = match(db, offer)
    assert found.tier == "brand"
    assert found.brand == "Fizzo"


def test_tier_department_needs_a_department_bought_often(db, household):
    often = household.offer("D-1", name="Any Juice", category="Beverages")
    found = match(db, often)
    assert found.tier == "department"
    assert found.department.name == "Beverages"
    # Household is on 1 of 9 trips: not often.
    assert match(db, household.offer("D-2", name="Any Sponge", category="Household")) is None
    assert match(db, household.offer("D-3", name="Kibble", category="Pet Care")) is None


def test_qualifying_products_from_the_vendor_are_a_product_match(db, household):
    offer = household.offer("Q-1", name="Mystery Offer")
    db.execute(
        "INSERT INTO offer_products (vendor, offer_id, product_id) VALUES ('safeway', ?, ?)",
        (offer, household.product_id("Glimmer Hand Soap")),
    )
    db.commit()
    profile = build_profile(db, "safeway", TODAY)
    row = db.execute("SELECT * FROM offers WHERE id = ?", (offer,)).fetchone()
    qualifying = {offer: [household.product_id("Glimmer Hand Soap")]}
    found = Matcher(profile, qualifying).match(row)
    assert found.tier == "product"
    deals = find_deals(db, "safeway", NOW)
    assert any(d["offers"][0]["vendor_offer_id"] == "Q-1" for d in deals)


def test_expired_and_future_offers_are_not_deals(db, household):
    household.offer(
        "X-1",
        brand="Fizzo",
        name="Fizzo Diet Cola",
        value_text="$1 OFF",
        ends_at="2026-05-31T23:59:59Z",
    )
    household.offer(
        "X-2",
        brand="Fizzo",
        name="Fizzo Diet Cola",
        value_text="$1 OFF",
        starts_at="2026-06-02T00:00:00Z",
    )
    household.offer(
        "X-3", brand="Fizzo", name="Fizzo Diet Cola", value_text="$1 OFF", status="expired"
    )
    household.offer(
        "X-4", brand="Fizzo", name="Fizzo Diet Cola", value_text="$1 OFF", ends_at="2026-06-01"
    )  # a bare date runs to the end of that day
    ids = {o["vendor_offer_id"] for o in active_offers(db, "safeway", NOW)}
    assert ids == {"X-4"}
    deals = find_deals(db, "safeway", NOW)
    assert [o["vendor_offer_id"] for d in deals for o in d["offers"]] == ["X-4"]


def test_every_deal_has_a_why(db, household):
    household.offer("W-1", brand="Rosie", name="Rosie Organic Whole Chicken", value_text="25% off")
    household.offer("W-2", brand="Fizzo", name="Fizzo Sparkling Water", value_text="$1.00 OFF")
    household.offer("W-3", name="Any Juice", category="Beverages", value_text="Earn 10X Points")
    deals = find_deals(db, "safeway", NOW)
    assert [d["tier"] for d in deals] == ["product", "brand", "department"]
    for deal in deals:
        assert deal["why"].strip().endswith(".")
    chicken = deals[0]
    assert chicken["why"].startswith("25% off with the coupon, against the $10.43 you usually pay")
    assert "Bought twice in the last year" in chicken["why"]
    assert "A brand you buy: Fizzo, 6 times in the last year" in deals[1]["why"]
    assert "Beverages is a department you buy in often" in deals[2]["why"]
    assert deals[2]["savings_cents"] is None


# Scoring scenario -----------------------------------------------------------------------------


@pytest.fixture
def scenario(db):
    """Four products, each with one coupon:

    * Staple Yogurt, bought 8 times at $5.00, 30% off
    * Party Cola, bought once at $8.99, 50% off (the deep one-off)
    * Daily Bread, bought 8 times at $5.00, 10% off (the frequent small discount)
    * Odd Spice, bought once at $5.00, 10% off
    """
    history = History(db)
    items = [
        ("Nordale", "Nordale Staple Yogurt", 500, 8, "30% off"),
        ("Fizzo", "Fizzo Party Cola", 899, 1, "50% off"),
        ("Glimmer", "Glimmer Daily Bread", 500, 8, "10% off"),
        ("Pellucid", "Pellucid Odd Spice", 500, 1, "10% off"),
    ]
    for brand, name, price, times, value in items:
        history.buy({"name": name, "price": price}, times, TODAY)
        history.offer(f"S-{brand}", brand=brand, name=name, value_text=value, ends_at=NEXT_WEEK)
    return history


def test_scoring_order_frequent_small_versus_deep_one_off(db, scenario):
    deals = find_deals(db, "safeway", NOW)
    assert [d["product"]["name"] for d in deals] == [
        "Nordale Staple Yogurt",  # frequent, solid discount
        "Fizzo Party Cola",  # one-off, but deep enough to outrank...
        "Glimmer Daily Bread",  # ...a frequent item with a small discount
        "Pellucid Odd Spice",  # one-off with a small discount
    ]
    cola = deal_for(deals, "Fizzo Party Cola")
    assert cola["savings_cents"] == 450
    assert cola["current_price_cents"] == 449
    assert cola["usual_price_cents"] == 899
    assert cola["times_bought"] == 1
    assert "Bought once in the last year" in cola["why"]
    # Equal discounts: the frequent item wins.
    assert (
        deal_for(deals, "Glimmer Daily Bread")["score"]
        > deal_for(deals, "Pellucid Odd Spice")["score"]
    )


def test_top_deals_take_two_to_five(db, scenario):
    deals = find_deals(db, "safeway", NOW)
    top = top_deals(deals)
    assert [d["product"]["name"] for d in top] == [
        "Nordale Staple Yogurt",
        "Fizzo Party Cola",
        "Glimmer Daily Bread",
    ]
    assert len(top_deals(deals[-2:])) == 2  # weak deals still fill the minimum of two
    assert top_deals([]) == []


# Stacking -------------------------------------------------------------------------------------


@pytest.fixture
def cola(db):
    history = History(db)
    history.offer("BRAND", brand="Fizzo", status="expired")
    history.buy(
        {"name": "Fizzo Diet Cola 12 Pack", "price": 899, "department": "Beverages"}, 3, TODAY
    )
    return history


def test_coupon_stacks_on_a_price_offer_for_the_same_product(db, cola):
    cola.offer(
        "PD-1",
        program="PD",
        promo_type="BASE",
        brand="Fizzo",
        name="Fizzo Diet Cola 12 Pack",
        value_text="$6.99 Each",
        regular_price_cents=899,
        ends_at=NEXT_WEEK,
    )
    cola.offer(
        "MF-1", brand="Fizzo", name="Fizzo Diet Cola", value_text="$1.00 OFF", status="clipped"
    )
    deals = find_deals(db, "safeway", NOW)
    assert len(deals) == 1
    deal = deals[0]
    assert [o["vendor_offer_id"] for o in deal["offers"]] == ["PD-1", "MF-1"]
    assert deal["sale_price_cents"] == 699
    assert deal["current_price_cents"] == 599
    assert deal["savings_cents"] == 300
    assert deal["savings_pct"] == pytest.approx(0.334, abs=0.001)
    assert deal["expires"] == NEXT_WEEK
    assert deal["clipped"] is False  # the price offer is still unclipped
    assert deal["why"].startswith(
        "On sale for $6.99, plus $1.00 off with the coupon: $5.99, against the $8.99 you "
        "usually pay (33% less)."
    )


def test_percent_coupon_stacks_on_an_observed_sale_price(db, cola):
    cola.price("Fizzo Diet Cola 12 Pack", 700, NOW - timedelta(days=1), regular_cents=899)
    cola.offer("MF-2", brand="Fizzo", name="Fizzo Diet Cola 12 Pack", value_text="10% off")
    (deal,) = find_deals(db, "safeway", NOW)
    assert deal["current_price_cents"] == 630
    assert deal["savings_cents"] == 269


def test_price_observation_from_an_offer_is_not_counted_twice(db, cola):
    offer = cola.offer(
        "PD-2", program="PD", brand="Fizzo", name="Fizzo Diet Cola 12 Pack", value_text="$6.99"
    )
    cola.price("Fizzo Diet Cola 12 Pack", 699, NOW - timedelta(days=1), offer_id=offer)
    (deal,) = find_deals(db, "safeway", NOW)
    assert [o["vendor_offer_id"] for o in deal["offers"]] == ["PD-2"]
    assert deal["savings_cents"] == 200


def test_old_or_unhelpful_prices_are_not_deals(db, cola):
    cola.price("Fizzo Diet Cola 12 Pack", 599, NOW - timedelta(days=8))
    assert find_deals(db, "safeway", NOW) == []
    cola.price("Fizzo Diet Cola 12 Pack", 949, NOW - timedelta(days=1))
    assert find_deals(db, "safeway", NOW) == []


def test_only_the_best_coupon_counts_on_one_product(db, cola):
    cola.offer("MF-3", brand="Fizzo", name="Fizzo Diet Cola 12 Pack", value_text="$0.50 OFF")
    cola.offer("SC-3", brand="Fizzo", name="Fizzo Diet Cola 12 Pack", value_text="$1.50 OFF")
    (deal,) = find_deals(db, "safeway", NOW)
    assert deal["savings_cents"] == 150
    assert len(deal["offers"]) == 2
    assert "1 more coupon(s) also apply" in deal["why"]


# Basket offers --------------------------------------------------------------------------------


@pytest.fixture
def trips(db):
    history = History(db)
    for n, total in enumerate([7000, 8000, 9000]):
        history.receipt(TODAY - timedelta(days=7 * (n + 1)), [{"name": "Fizz", "price": total}])
    return history


def wod(history, offer_id, name, **fields):
    return history.offer(
        offer_id,
        program="PD",
        program_type="WOD_OR_POD",
        promo_subtype="WOD",
        name=name,
        ends_at=NEXT_WEEK,
        **fields,
    )


def test_basket_offers_rank_by_value_against_the_typical_trip(db, trips):
    wod(trips, "W-5", "$5 Off Your Purchase of $60 or More", value_text="$5.00 OFF")
    wod(trips, "W-10", "$10 Off Your Purchase of $75 or More", min_purchase_cents=7500)
    wod(trips, "W-20", "$20 Off Your Purchase of $200 or More")
    wod(trips, "W-ON", "$15 Off your next Online Order of $50")
    trips.offer(
        "C-1",
        program="PD",
        program_type="CONTINUITY",
        name="$2 off when you spend $20 on Produce",
        continuity_progress=12,
        continuity_target=20,
        continuity_units="dollars",
        ends_at=NEXT_WEEK,
    )
    trips.offer(
        "W-POD",
        program="PD",
        program_type="WOD_OR_POD",
        promo_subtype="POD",
        name="$5 off delivery",
        ends_at=NEXT_WEEK,
    )
    baskets = find_basket_offers(db, "safeway", NOW)
    assert [b["vendor_offer_id"] for b in baskets] == ["W-10", "W-5", "W-20", "C-1"]

    ten, five, twenty, continuity = baskets
    assert ten["typical_trip_cents"] == 8000
    assert (ten["value_cents"], ten["threshold_cents"], ten["within_reach"]) == (1000, 7500, True)
    assert ten["why"] == (
        "$10.00 off when you spend $75.00. Your typical trip is $80.00, so this is within reach."
    )
    assert (five["value_cents"], five["threshold_cents"]) == (500, 6000)
    assert twenty["within_reach"] is False
    assert "$120.00 more than your typical trip of $80.00" in twenty["why"]
    assert continuity["kind"] == "continuity"
    assert continuity["progress"] == {"value": 12, "target": 20, "units": "dollars"}
    assert "Progress so far: 12 of 20 dollars." in continuity["why"]


def test_basket_offers_are_not_item_deals(db, trips):
    wod(trips, "W-5", "$5 Off Your Purchase of $60 or More", value_text="$5.00 OFF")
    assert find_deals(db, "safeway", NOW) == []


def test_profile_is_reused_when_passed(db, scenario):
    profile = build_profile(db, "safeway", date(2026, 6, 1))
    assert find_deals(db, "safeway", NOW, profile) == find_deals(db, "safeway", NOW)


def test_amount_off_a_weight_item_is_spread_over_the_typical_weight(db):
    history = History(db)
    history.offer("BRAND", brand="Rosie", status="expired")
    chicken = {"name": "Rosie Whole Chicken", "price": 249, "qty": 4.0, "weight": True}
    history.buy(chicken, 3, TODAY)
    history.offer("MF-W", brand="Rosie", name="Rosie Whole Chicken", value_text="$2.00 OFF")
    (deal,) = find_deals(db, "safeway", NOW)
    assert deal["unit"] == "lb"
    assert deal["usual_price_cents"] == 249
    assert deal["current_price_cents"] == 199  # $2.00 over a typical 4 lb is $0.50/lb
    assert deal["savings_cents"] == 200
    assert deal["savings_pct"] == pytest.approx(0.201, abs=0.001)
    assert deal["why"].startswith(
        "$2.00 off with the coupon, against the $2.49/lb you usually pay (20% less)."
    )
