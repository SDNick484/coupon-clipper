"""The household's purchase profile (design section 6.4).

For each product the household has bought, and rolled up by brand and by department:

* how many receipts it appears on, all time and in the last 365 days
* when it was last bought
* the typical price paid per unit: the median reduced price per unit, per pound for weight
  items, with each count unit weighted once (two units on one line count twice)
* the typical regular price per unit, the same way
* for items sold by the pound, the typical weight bought (median per line)

Non-products (bag charges, deposits, donations; see ``nonproduct``) are left out. A line's
price per unit is its reduced total divided by its quantity, so a line with several discounts
(``Savings:0.68|Savings:0.07|Sale Savings:1.25``) is one unit at its final price, and its
discounts are never counted one by one.

The profile is computed from the database on every call. The data is small (a few thousand
lines a year), so there is nothing to cache or keep in sync.
"""

from __future__ import annotations

import sqlite3
from collections.abc import Iterable
from dataclasses import dataclass, field
from datetime import date, timedelta

from coupon_clipper.brands import BrandMatcher, build_matcher

# The window "how often" is measured over.
FREQUENCY_WINDOW_DAYS = 365


def weighted_median(samples: Iterable[tuple[float, float]]) -> float | None:
    """Median of ``(value, weight)`` pairs. An exact split averages the two middle values."""
    pairs = sorted((v, w) for v, w in samples if w > 0)
    if not pairs:
        return None
    half = sum(w for _v, w in pairs) / 2
    running = 0.0
    for i, (value, weight) in enumerate(pairs):
        running += weight
        if abs(running - half) < 1e-9 and i + 1 < len(pairs):
            return (value + pairs[i + 1][0]) / 2
        if running > half:
            return value
    return pairs[-1][0]


def _cents(value: float | None) -> int | None:
    return None if value is None else int(value + 0.5)


@dataclass
class _Stats:
    """Counters shared by products, brands, and departments."""

    receipts: set[int] = field(default_factory=set)
    receipts_recent: set[int] = field(default_factory=set)
    last_bought: str | None = None
    paid: list[tuple[float, float]] = field(default_factory=list)
    regular: list[tuple[float, float]] = field(default_factory=list)
    units: float = 0.0
    quantities: list[tuple[float, float]] = field(default_factory=list)
    weight_lines: int = 0
    lines: int = 0

    def add(self, line: sqlite3.Row, recent: bool) -> None:
        self.receipts.add(line["receipt_id"])
        if recent:
            self.receipts_recent.add(line["receipt_id"])
        if self.last_bought is None or line["purchase_date"] > self.last_bought:
            self.last_bought = line["purchase_date"]
        quantity = line["quantity"] or 0.0
        weight_item = bool(line["weight_item"])
        self.lines += 1
        self.weight_lines += weight_item
        self.units += quantity
        self.quantities.append((quantity, 1.0))
        # A weight line is one purchase at a per-pound price; a count line is `quantity` units.
        sample_weight = 1.0 if weight_item else quantity
        paid = _unit_price(
            quantity, line["reduced_total_cents"], line["reduced_price_cents"], weight_item
        )
        if paid is not None:
            self.paid.append((paid, sample_weight))
        regular = _unit_price(
            quantity, line["regular_total_cents"], line["regular_price_cents"], weight_item
        )
        if regular is not None:
            self.regular.append((regular, sample_weight))

    @property
    def unit(self) -> str:
        return "lb" if self.weight_lines * 2 > self.lines else "each"


def _unit_price(
    quantity: float, total_cents: int | None, price_cents: int | None, weight_item: bool
) -> float | None:
    """Price per unit (per pound for weight items) from a line's total, else its unit price."""
    if total_cents is not None and quantity > 0:
        return total_cents / quantity
    if price_cents is not None:
        return float(price_cents)
    return None


@dataclass(frozen=True)
class ProductProfile:
    id: int
    product_key: str
    name: str
    brand: str | None
    department: str | None
    times_bought: int  # receipts in the last 365 days
    times_bought_all: int
    last_bought: str | None
    usual_price_cents: int | None
    regular_price_cents: int | None
    unit: str  # "each" or "lb"
    units_bought: float
    # Median quantity per receipt line: the typical weight, for items sold by the pound.
    typical_quantity: float

    def as_dict(self) -> dict:
        return {
            "id": self.id,
            "name": self.name,
            "brand": self.brand,
            "department": self.department,
            "times_bought": self.times_bought,
            "times_bought_all": self.times_bought_all,
            "last_bought": self.last_bought,
            "usual_price_cents": self.usual_price_cents,
            "regular_price_cents": self.regular_price_cents,
            "unit": self.unit,
            "units_bought": round(self.units_bought, 3),
        }


@dataclass(frozen=True)
class GroupProfile:
    """A brand or department roll-up."""

    name: str
    products: int
    times_bought: int
    times_bought_all: int
    last_bought: str | None
    usual_price_cents: int | None
    regular_price_cents: int | None


@dataclass
class Profile:
    vendor: str
    today: date
    products: dict[int, ProductProfile]
    brands: dict[str, GroupProfile]
    departments: dict[str, GroupProfile]
    # Receipts in the last 365 days, and the median receipt final total over the same window
    # (all receipts if none are that recent).
    trips: int
    median_trip_cents: int | None
    matcher: BrandMatcher

    def department(self, name: str | None) -> GroupProfile | None:
        if not name:
            return None
        return self.departments.get(name)


def _group(name: str, stats: _Stats, products: int) -> GroupProfile:
    return GroupProfile(
        name=name,
        products=products,
        times_bought=len(stats.receipts_recent),
        times_bought_all=len(stats.receipts),
        last_bought=stats.last_bought,
        usual_price_cents=_cents(weighted_median(stats.paid)),
        regular_price_cents=_cents(weighted_median(stats.regular)),
    )


def offer_brand_values(conn: sqlite3.Connection, vendor: str) -> list[str]:
    rows = conn.execute(
        "SELECT DISTINCT brand FROM offers WHERE vendor = ? AND brand IS NOT NULL", (vendor,)
    )
    return [row[0] for row in rows]


def build_profile(
    conn: sqlite3.Connection,
    vendor: str,
    today: date,
    matcher: BrandMatcher | None = None,
) -> Profile:
    """Compute the profile for ``vendor`` as of ``today`` (a store-local date)."""
    if matcher is None:
        matcher = build_matcher(offer_brand_values(conn, vendor))
    since = (today - timedelta(days=FREQUENCY_WINDOW_DAYS)).isoformat()

    lines = conn.execute(
        "SELECT li.product_id, li.receipt_id, li.quantity, li.weight_item,"
        " li.regular_price_cents, li.reduced_price_cents, li.regular_total_cents,"
        " li.reduced_total_cents, r.purchase_date"
        " FROM line_items li"
        " JOIN receipts r ON r.id = li.receipt_id"
        " JOIN products p ON p.id = li.product_id"
        " WHERE li.vendor = ? AND p.is_non_product = 0",
        (vendor,),
    ).fetchall()
    products = {
        row["id"]: row
        for row in conn.execute(
            "SELECT id, product_key, name, department, brand FROM products"
            " WHERE vendor = ? AND is_non_product = 0",
            (vendor,),
        )
    }

    by_product: dict[int, _Stats] = {}
    by_brand: dict[str, _Stats] = {}
    by_department: dict[str, _Stats] = {}
    brand_of: dict[int, str | None] = {
        pid: row["brand"] or matcher.brand_for(row["name"]) for pid, row in products.items()
    }
    for line in lines:
        pid = line["product_id"]
        recent = line["purchase_date"] >= since
        by_product.setdefault(pid, _Stats()).add(line, recent)
        if brand := brand_of.get(pid):
            by_brand.setdefault(brand, _Stats()).add(line, recent)
        if department := products[pid]["department"]:
            by_department.setdefault(department, _Stats()).add(line, recent)

    product_profiles = {}
    for pid, stats in by_product.items():
        row = products[pid]
        product_profiles[pid] = ProductProfile(
            id=pid,
            product_key=row["product_key"],
            name=row["name"],
            brand=brand_of[pid],
            department=row["department"],
            times_bought=len(stats.receipts_recent),
            times_bought_all=len(stats.receipts),
            last_bought=stats.last_bought,
            usual_price_cents=_cents(weighted_median(stats.paid)),
            regular_price_cents=_cents(weighted_median(stats.regular)),
            unit=stats.unit,
            units_bought=stats.units,
            typical_quantity=weighted_median(stats.quantities) or 1.0,
        )

    def count_products(key: str, value: str) -> int:
        return sum(1 for p in product_profiles.values() if getattr(p, key) == value)

    brands = {b: _group(b, s, count_products("brand", b)) for b, s in by_brand.items()}
    departments = {
        d: _group(d, s, count_products("department", d)) for d, s in by_department.items()
    }

    trips = conn.execute(
        "SELECT count(*) FROM receipts WHERE vendor = ? AND purchase_date >= ?", (vendor, since)
    ).fetchone()[0]
    totals = [
        (row[0], 1.0)
        for row in conn.execute(
            "SELECT final_total_cents FROM receipts WHERE vendor = ? AND purchase_date >= ?"
            " AND final_total_cents IS NOT NULL",
            (vendor, since if trips else ""),
        )
    ]

    return Profile(
        vendor=vendor,
        today=today,
        products=product_profiles,
        brands=brands,
        departments=departments,
        trips=trips,
        median_trip_cents=_cents(weighted_median(totals)),
        matcher=matcher,
    )
