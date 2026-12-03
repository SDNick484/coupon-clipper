"""Matching tiers, scoring order, stacking, and basket offers (design section 6.4)."""

from datetime import UTC, date, datetime, timedelta

import pytest
from history_builder import History

from coupon_clipper.profile import build_profile
from coupon_clipper.scoring import (
    Matcher,
    OfferValue,
    active_offers,
    bonus_department,
    brand_fields,
    cross_store_profile,
    department_matches,
    find_basket_offers,
    find_deals,
    frequency_score,
    parse_value,
    score_deal,
    score_offers,
    shared_brand_matcher,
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


# Percentages stay at or under 100% -------------------------------------------------------------


@pytest.fixture
def cheap_brand(db):
    """Fizzo: one $0.92 item, bought 3 times."""
    history = History(db)
    history.offer("BRAND-0", brand="Fizzo", status="expired")
    history.buy({"name": "Fizzo Seltzer Can", "price": 92, "department": "Beverages"}, 3, TODAY)
    return history


def brand_deals(deals):
    return [d for d in deals if d["tier"] == "brand"]


def test_brand_coupon_worth_more_than_its_cheap_item_has_no_percentage(db, cheap_brand):
    cheap_brand.offer("B-1", brand="Fizzo", name="Fizzo Coupon", value_text="$1.00 OFF")
    (deal,) = brand_deals(find_deals(db, "safeway", NOW))
    assert deal["savings_cents"] == 100
    assert deal["savings_pct"] is None
    assert deal["usual_price_cents"] is None
    assert "109" not in deal["why"] and "%" not in deal["why"]
    assert "$1.00 off, which is more than the $0.92 you typically pay" in deal["why"]
    assert "pricier items" in deal["why"]
    # Scored on the dollars alone: $1.00 is a third of a "worth one" $3.00 coupon, not a
    # maxed-out 109%.
    assert deal["score"] == score_deal("brand", 3, 100, None)
    assert deal["score"] < score_deal("brand", 3, 100, 0.25)


def test_brand_baseline_is_the_median_item_not_the_cheapest(db, cheap_brand):
    # Two pricier Fizzo items, each bought once: the median listed price is $4.00, not $0.92.
    cheap_brand.buy({"name": "Fizzo Cola 12 Pack", "price": 400}, 1, TODAY)
    cheap_brand.buy({"name": "Fizzo Juice Jug", "price": 600}, 1, TODAY)
    cheap_brand.offer("B-1", brand="Fizzo", name="Fizzo Coupon", value_text="$1.00 OFF")
    (deal,) = brand_deals(find_deals(db, "safeway", NOW))
    assert deal["usual_price_cents"] == 400
    assert deal["savings_pct"] == 0.25
    assert "(25% of a typical $4.00 item)" in deal["why"]


def test_brand_coupon_minimum_purchase_can_be_the_baseline(db, cheap_brand):
    cheap_brand.offer(
        "B-1",
        brand="Fizzo",
        name="Fizzo Coupon",
        value_text="$1.00 OFF",
        min_purchase_cents=500,
    )
    (deal,) = brand_deals(find_deals(db, "safeway", NOW))
    assert deal["usual_price_cents"] == 500
    assert deal["savings_pct"] == 0.2
    assert "(20% of the $5.00 minimum purchase)" in deal["why"]


def test_a_small_minimum_does_not_replace_a_bigger_typical_price(db, cheap_brand):
    cheap_brand.buy({"name": "Fizzo Cola 12 Pack", "price": 1000}, 1, TODAY)
    cheap_brand.buy({"name": "Fizzo Juice Jug", "price": 1000}, 1, TODAY)
    cheap_brand.offer(
        "B-1",
        brand="Fizzo",
        name="Fizzo Coupon",
        value_text="$1.00 OFF",
        min_purchase_cents=200,
    )
    (deal,) = brand_deals(find_deals(db, "safeway", NOW))
    assert deal["usual_price_cents"] == 1000
    assert "typical $10.00 item" in deal["why"]


def test_department_coupon_with_a_minimum_never_exceeds_100_percent(db, household):
    for n in range(6):
        household.buy(
            {"name": f"Plain Soda {n}", "price": 300, "department": "Beverages"}, 1, TODAY
        )
    household.offer(
        "D-1",
        name="Any Juice",
        category="Beverages",
        value_text="$5.00 OFF",
        min_purchase_cents=300,
    )
    household.offer("D-2", name="Any Soda", category="Beverages", value_text="$1.00 OFF")
    deals = [d for d in find_deals(db, "safeway", NOW) if d["tier"] == "department"]
    assert len(deals) == 2
    for deal in deals:
        assert deal["savings_pct"] is None or deal["savings_pct"] <= 1


def test_no_deal_reports_or_scores_more_than_100_percent(db, cheap_brand):
    cheap_brand.offer("B-1", brand="Fizzo", name="Fizzo Coupon", value_text="$50.00 OFF")
    cheap_brand.offer("B-2", brand="Fizzo", name="Fizzo Deal", value_text="150% off")
    deals = find_deals(db, "safeway", NOW)
    assert deals
    assert all(d["savings_pct"] is None or d["savings_pct"] <= 1 for d in deals)
    assert score_deal("brand", 3, 100, 1.09) == score_deal("brand", 3, 100, 1.0)


# Duplicate deals ------------------------------------------------------------------------------


def test_identical_offers_under_different_ids_are_one_deal(db, cheap_brand):
    for offer_id in ("B-1", "B-2"):
        cheap_brand.offer(
            offer_id, brand="Fizzo", name="Fizzo Coupon", value_text="$5.00 OFF", ends_at=NEXT_WEEK
        )
    deals = find_deals(db, "safeway", NOW)
    (deal,) = brand_deals(deals)
    assert [o["vendor_offer_id"] for o in deal["offers"]] == ["B-1", "B-2"]
    assert "2 offers with identical terms are listed; only one is counted" in deal["why"]
    assert len(top_deals(deals)) == 1


def test_identical_text_offers_that_differ_stay_apart_and_read_differently(db, cheap_brand):
    cheap_brand.offer(
        "B-1",
        brand="Fizzo",
        name="Fizzo Coupon",
        value_text="$5.00 OFF",
        program="MF",
        ends_at="2026-06-08T06:59:59Z",
    )
    cheap_brand.offer(
        "B-2",
        brand="Fizzo",
        name="Fizzo Coupon",
        value_text="$5.00 OFF",
        program="SC",
        ends_at="2026-06-15T06:59:59Z",
    )
    top = top_deals(find_deals(db, "safeway", NOW))
    assert len(top) == 2
    assert top[0]["deal_text"] == top[1]["deal_text"] == "$5.00 OFF"
    assert top[0]["why"] != top[1]["why"]
    by_id = {d["id"]: d["why"] for d in top}
    assert "MF program" in by_id["offer:B-1"] and "ends 2026-06-08" in by_id["offer:B-1"]
    assert "SC program" in by_id["offer:B-2"] and "ends 2026-06-15" in by_id["offer:B-2"]


def test_distinct_offers_differing_only_in_id_say_which_offer(db, cheap_brand):
    cheap_brand.offer("B-1", brand="Fizzo", name="Fizzo Coupon", value_text="$5.00 OFF")
    cheap_brand.offer(
        "B-2", brand="Fizzo", name="Fizzo Coupon", value_text="$5.00 OFF", promo_type="BASE"
    )
    first, second = find_deals(db, "safeway", NOW)
    assert first["why"] != second["why"]
    assert "offer B-1" in first["why"] and "offer B-2" in second["why"]


def test_one_offer_is_never_listed_twice(db, cheap_brand):
    cheap_brand.offer("B-1", brand="Fizzo", name="Fizzo Coupon", value_text="$5.00 OFF")
    deals = find_deals(db, "safeway", NOW)
    assert top_deals(deals + deals) == top_deals(deals)
    assert len({d["id"] for d in top_deals(deals + deals)}) == len(top_deals(deals + deals))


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


# One offer at a time: the Target save plan (v2 design sections 6.2 and 6.3) ---------------------


def target_coupon(history, offer_id, description, value_text="$1 off"):
    return history.offer(
        offer_id,
        program="circle_coupon",
        program_type=None,
        name="Coupon",
        description=description,
        value_text=value_text,
    )


def scored(db, *offer_ids):
    rows = [db.execute("SELECT * FROM offers WHERE id = ?", (i,)).fetchone() for i in offer_ids]
    found = score_offers(db, "target", NOW, rows)
    return [found[i] for i in offer_ids]


@pytest.fixture
def two_stores(db):
    """Tidyco bought at Safeway only; Brightex at Target only. Both brands known from offers."""
    safeway, target = History(db, "safeway"), History(db, "target")
    for n, brand in enumerate(["Tidyco", "Brightex"]):
        safeway.offer(f"BRAND-{n}", brand=brand, status="expired")
    safeway.buy({"name": "Tidyco Dish Soap", "price": 400, "department": "Household"}, 6, TODAY)
    target.buy(
        {"name": "Brightex Paper Towels", "price": 400, "department": "HOMECARE", "tcin": "1"},
        6,
        TODAY,
    )
    target.safeway = safeway
    return target


def test_a_brand_bought_at_any_store_counts_at_the_brand_tier(db, two_stores):
    elsewhere = target_coupon(two_stores, "9000001", "Save $1.00 on any Tidyco product")
    nowhere = target_coupon(two_stores, "9000002", "Save $1.00 on any Sunvale product")
    found, missing = scored(db, elsewhere, nowhere)
    assert (found.matched, found.tier) == (True, "brand")
    # $1 off the $4.00 usual price at Safeway: 25%, value 1.0; six purchases; brand tier 0.6.
    assert found.score == 60.0
    assert (missing.matched, missing.score) == (False, 0.0)


def test_product_matches_stay_within_the_store(db, two_stores):
    # The coupon names Safeway's product exactly, but at Target it is only a brand match.
    other_store = target_coupon(two_stores, "9000001", "Save $1.00 ONE Tidyco Dish Soap")
    own_store = target_coupon(two_stores, "9000002", "Save $1.00 ONE Brightex Paper Towels")
    assert [s.tier for s in scored(db, other_store, own_store)] == ["brand", "product"]


def test_cross_store_brand_counts_add_up(db, two_stores):
    two_stores.safeway.buy(
        {"name": "Brightex Napkins", "price": 300, "department": "Household"}, 3, TODAY
    )
    matcher = shared_brand_matcher(db)
    profiles = [build_profile(db, v, TODAY, matcher) for v in ("target", "safeway")]
    merged = cross_store_profile(profiles[0], profiles[1:])
    assert merged.brands["Brightex"].times_bought == 6 + 3
    assert merged.brands["Brightex"].usual_price_cents == 400  # Target's own, the home store
    assert merged.brands["Tidyco"].times_bought == 6
    assert set(merged.products) == set(profiles[0].products)


def test_target_coupons_name_their_brand_in_the_description(db, two_stores):
    offer_id = target_coupon(two_stores, "9000001", "Save $1.00 on any Brightex product")
    offer = db.execute("SELECT * FROM offers WHERE id = ?", (offer_id,)).fetchone()
    profile = build_profile(db, "target", TODAY, shared_brand_matcher(db))
    assert brand_fields("safeway") == ("brand", "name")
    assert Matcher(profile).match(offer) is None
    assert Matcher(profile, brand_fields=brand_fields("target")).match(offer).tier == "brand"


@pytest.mark.parametrize(
    ("fields", "department"),
    [
        ({"description": "$15 off when you spend $50 on Homecare items"}, ["homecare"]),
        ({"description": "$10 off when you spend $40 or more on Beauty products"}, ["beauty"]),
        ({"name": "Bonus: $15 off $50 Homecare"}, ["homecare"]),
        ({"description": "$5 off spend $25 on Home Care.", "category": None}, ["home", "care"]),
        ({"description": "$5 off when you spend $25", "category": "Toys"}, ["toy"]),
        ({"description": "$5 off your order"}, []),
    ],
)
def test_bonus_department(fields, department):
    offer = {"category": None, "description": None, "name": None, "value_text": None, **fields}
    assert bonus_department(offer) == department


@pytest.mark.parametrize(
    ("department", "named", "expected"),
    [
        ("HOMECARE", ["homecare"], True),
        ("Home Care", ["homecare"], True),
        ("HOMECARE", ["home", "care"], True),
        ("Beauty & Personal Care", ["beauty"], True),
        ("Toys", ["homecare"], False),
        ("Home Decor", ["home", "care"], False),
        ("Toys", [], False),
    ],
)
def test_department_matches(department, named, expected):
    assert department_matches(department, named) is expected


def test_bonus_scores_zero_when_no_trip_reached_it(db, two_stores):
    def bonus(offer_id, spend, off):
        return two_stores.offer(
            offer_id,
            program="circle_bonus",
            program_type=None,
            description=f"${off} off when you spend ${spend} on Homecare items",
            value_text=f"${off} off",
            min_purchase_cents=spend * 100,
        )

    # Six trips with $4.00 of Homecare each.
    reached, unreached = scored(db, bonus("9000001", 4, 1), bonus("9000002", 5, 1))
    assert (reached.matched, reached.tier) == (True, "bonus")
    # $1 off $4: 25%, value 1.0; reached on all six trips; bonus weight 1.0.
    assert reached.score == 100.0
    assert (unreached.matched, unreached.score) == (True, 0.0)
