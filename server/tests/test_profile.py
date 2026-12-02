"""Purchase profile maths and the brand heuristic (design section 6.4)."""

from datetime import date
from pathlib import Path

import pytest
from history_builder import History

from coupon_clipper.brands import build_matcher, looks_like_brand, significant_words, stem
from coupon_clipper.csv_import import import_csv
from coupon_clipper.profile import build_profile, weighted_median

FIXTURES = Path(__file__).parent / "fixtures"


@pytest.fixture
def imported(db):
    import_csv(db, FIXTURES / "receipts.csv", FIXTURES / "line_items.csv")
    return db


def by_name(profile, name):
    (product,) = [p for p in profile.products.values() if p.name == name]
    return product


# weighted_median -----------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("samples", "expected"),
    [
        ([], None),
        ([(5, 1)], 5),
        ([(3, 1), (5, 1)], 4),
        ([(3, 1), (5, 1), (9, 1)], 5),
        ([(300, 2), (500, 1)], 300),
        ([(100, 1), (200, 0)], 100),
    ],
)
def test_weighted_median(samples, expected):
    assert weighted_median(samples) == expected


# Profile from the CSV fixture ----------------------------------------------------------------


def test_profile_counts_receipts_and_takes_the_median_paid(imported):
    profile = build_profile(imported, "safeway", date(2026, 2, 1))
    cola = by_name(profile, "Example Diet Cola 12 Pack")
    assert cola.times_bought == 2  # receipts 1 and 3; two lines on receipt 1 count once
    assert cola.times_bought_all == 2
    assert cola.last_bought == "2026-01-17"
    # Paid 6.99, 8.99, and 7.49 for three units.
    assert cola.usual_price_cents == 749
    assert cola.regular_price_cents == 899
    assert cola.unit == "each"
    assert cola.units_bought == 3


def test_multi_discount_row_is_one_unit_at_its_final_price(imported):
    discounts = imported.execute(
        "SELECT d.discount_type, d.amount_cents FROM line_item_discounts d"
        " JOIN line_items li ON li.id = d.line_item_id"
        " JOIN receipts r ON r.id = li.receipt_id"
        " WHERE r.vendor_receipt_id = '900000000001' AND li.line_no = 1"
        " ORDER BY d.seq"
    ).fetchall()
    assert [tuple(d) for d in discounts] == [
        ("Savings", 68),
        ("Savings", 7),
        ("Sale Savings", 125),
    ]
    profile = build_profile(imported, "safeway", date(2026, 2, 1))
    cola = by_name(profile, "Example Diet Cola 12 Pack")
    # Three discounts on one line are still one unit, paid at the line's 6.99 reduced total.
    assert cola.units_bought == 3
    assert cola.usual_price_cents == 749


def test_weight_item_is_priced_per_pound(imported):
    profile = build_profile(imported, "safeway", date(2026, 2, 1))
    limes = by_name(profile, "Example Limes")
    assert limes.unit == "lb"
    # 1.45 lb for a 1.87 total is 1.29/lb.
    assert limes.usual_price_cents == 129
    assert limes.regular_price_cents == 129
    assert limes.units_bought == pytest.approx(1.45)


def test_non_products_are_left_out_and_unnamed_items_kept(imported):
    profile = build_profile(imported, "safeway", date(2026, 2, 1))
    names = {p.name for p in profile.products.values()}
    assert {"BAG CHARGE", "CA CRV 12 PACK", "DONATION", "INSTANT SAVINGS"}.isdisjoint(names)
    assert "Item name not found" in names
    assert "Miscellaneous" not in profile.departments


def test_departments_and_trips(imported):
    profile = build_profile(imported, "safeway", date(2026, 2, 1))
    assert profile.trips == 3
    assert profile.median_trip_cents == 2048  # 29.58, 20.48, 7.99
    beverages = profile.departments["Beverages"]
    assert beverages.times_bought == 2
    assert beverages.products == 1


def test_frequency_window_is_the_last_year(imported):
    profile = build_profile(imported, "safeway", date(2027, 3, 1))
    cola = by_name(profile, "Example Diet Cola 12 Pack")
    assert cola.times_bought == 0
    assert cola.times_bought_all == 2
    assert profile.trips == 0
    # With no recent trips the typical trip falls back to every receipt.
    assert profile.median_trip_cents == 2048


# Units and weighting --------------------------------------------------------------------------


def test_count_units_are_weighted_by_quantity(db):
    history = History(db)
    history.receipt("2026-03-01", [{"name": "Nordale Yogurt", "price": 300, "qty": 2}])
    history.receipt("2026-03-08", [{"name": "Nordale Yogurt", "price": 500}])
    profile = build_profile(db, "safeway", date(2026, 4, 1))
    yogurt = by_name(profile, "Nordale Yogurt")
    assert yogurt.usual_price_cents == 300  # 3.00, 3.00, 5.00
    assert yogurt.units_bought == 3


def test_each_weight_line_counts_once_whatever_it_weighs(db):
    history = History(db)
    for day, pounds, per_lb in [("2026-03-01", 1.0, 200), ("2026-03-08", 3.0, 100)]:
        history.receipt(
            day, [{"name": "Loose Apples", "price": per_lb, "qty": pounds, "weight": True}]
        )
    history.receipt(
        "2026-03-15", [{"name": "Loose Apples", "price": 300, "qty": 0.5, "weight": True}]
    )
    profile = build_profile(db, "safeway", date(2026, 4, 1))
    apples = by_name(profile, "Loose Apples")
    assert apples.unit == "lb"
    assert apples.usual_price_cents == 200  # median of 2.00, 1.00, 3.00 per lb


# Brands ---------------------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("name", "brand"),
    [
        ("SIG SELECT KETCHUP 20 OZ", "Signature Select"),
        ("SIGNATURE SELECT KETCHUP", "Signature Select"),
        ("Signature Cafe Soup", "Signature Cafe"),
        ("O ORGANICS WHOLE MILK", "O Organics"),
        ("KELLOGG'S CORN FLAKES", "Kellogg's"),
        ("CHICKEN BREAST BONELESS", None),
        ("Item name not found", None),
        ("Fizzo Diet Cola 12 Pack", "Fizzo"),
        ("FIZZO ZERO", "Fizzo"),
        ("Fizzopop Soda", None),  # a whole-word match only
    ],
)
def test_brand_from_leading_words(name, brand):
    matcher = build_matcher(["Fizzo", "When You Spend $20 on Produce"])
    assert matcher.brand_for(name) == brand


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        ("Fizzo", True),
        ("Rosie's Farm", True),
        ("When You Spend $20 on Produce", False),
        ("Earn 10X Points", False),
        ("Save on Your Order", False),
        ("A Very Long Phrase Of Words", False),
        ("", False),
        (None, False),
    ],
)
def test_offer_brand_field_must_look_like_a_brand(text, expected):
    assert looks_like_brand(text) is expected


def test_product_words_drop_sizes_filler_and_brand():
    assert significant_words("FIZZO DIET COLA 12 PK 12OZ", drop=["fizzo"]) == {"diet", "cola"}
    assert stem("limes") == "lime"
    assert stem("berries") == "berry"
    assert stem("glass") == "glass"


def test_brand_rollup_and_stored_brand_wins(db):
    history = History(db)
    history.offer("O-1", brand="Fizzo")
    history.receipt("2026-03-01", [{"name": "Fizzo Diet Cola", "price": 899}])
    history.receipt(
        "2026-03-08",
        [{"name": "Fizzo Lemon Soda", "price": 499}, {"name": "Fizzo Diet Cola", "price": 899}],
    )
    history.receipt("2026-03-15", [{"name": "Plain Seltzer", "price": 399}])
    db.execute("UPDATE products SET brand = 'Seltzer House' WHERE name = 'Plain Seltzer'")
    db.commit()
    profile = build_profile(db, "safeway", date(2026, 4, 1))
    fizzo = profile.brands["Fizzo"]
    assert fizzo.products == 2
    assert fizzo.times_bought == 2
    assert fizzo.last_bought == "2026-03-08"
    assert by_name(profile, "Plain Seltzer").brand == "Seltzer House"
