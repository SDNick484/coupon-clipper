"""Deal matching and scoring (design section 6.4).

A **deal** is a current offer or sale price that applies to something the household buys.
Offers carry no qualifying UPCs, so they are matched to the purchase profile in tiers:

1. ``product``: the vendor listed the product as qualifying (``offer_products``), a current
   price observation exists for it, or the offer's name and description name the product's
   brand and at least two of its words (all of them if it has fewer).
2. ``brand``: the offer's ``brand`` or ``name`` names a brand the household has bought.
3. ``department``: the offer's ``category`` is a department the household buys in often (on
   at least ``DEPARTMENT_MIN_SHARE`` of its trips in the last year, and at least twice).

Product-tier offers are grouped per product, so a coupon on top of a sale price for the same
product is one deal with the combined savings (the best coupon counts; other coupons on the
same product are listed but not added, since whether two coupons stack is not known).

**Score** (``score_deal``): ``100 * value * frequency * tier``, where

* ``value`` is the larger of ``savings_pct / PCT_FOR_ONE`` and ``savings_cents / CENTS_FOR_ONE``,
  capped at ``VALUE_CAP``. 25% off or $3.00 off both score 1.0, so a $14 olive-oil discount and
  a 50% yogurt discount both rank. Savings are measured against the household's usual price.
  An offer with no dollar value (points) gets ``UNKNOWN_VALUE``.
* ``frequency`` is ``0.4 + 0.6 * min(1, times_bought / FREQUENT)`` over the last year: an item
  bought six or more times counts fully, a one-off counts 0.5 (0.4 if not bought this year).
  So a one-off needs roughly twice the discount of a staple to rank beside it, and a deep
  enough one still does.
* ``tier`` is 1.0, 0.6, or 0.3 for product, brand, or department.

**Basket offers** (whole-order discounts and spend-over-time offers) are a separate list,
ranked by value times reach, where reach is ``min(1, median trip / threshold)`` squared:
an offer the household's typical trip already clears counts fully.

A savings percentage is never above 100%. A brand or department coupon is measured against
what it applies to: the larger of the brand's typical item price and the coupon's own minimum
purchase. When the coupon is worth more than that baseline (a $1.00 coupon on a brand whose one
known item costs $0.92), the coupon plainly applies to pricier items or several units, so the
percentage is left out and the deal is scored on its dollar value alone.

Brand and department deals are one offer each, except that offers with identical terms (same
name, description, value, dates, and program) under different ids are merged into one deal, and
distinct offers whose deals would read the same get a line in their ``why`` that tells them apart.

Every deal and basket offer carries a plain-language ``why`` that Duet can repeat.
"""

from __future__ import annotations

import math
import re
import sqlite3
import statistics
from collections.abc import Callable, Iterable
from dataclasses import dataclass, field, replace
from datetime import UTC, date, datetime, timedelta

from coupon_clipper.brands import (
    BrandMatcher,
    build_matcher,
    contains_phrase,
    significant_words,
    stem,
    words,
)
from coupon_clipper.profile import (
    FREQUENCY_WINDOW_DAYS,
    GroupProfile,
    ProductProfile,
    Profile,
    build_profile,
    offer_brand_values,
)

# Score weights. See the module docstring.
PCT_FOR_ONE = 0.25
CENTS_FOR_ONE = 300
VALUE_CAP = 3.0
UNKNOWN_VALUE = 0.2
FREQUENT = 6
TIER_WEIGHT = {"product": 1.0, "brand": 0.6, "department": 0.3}
DEPARTMENT_MIN_SHARE = 0.2

# A price observation counts as current for this long.
PRICE_FRESH_DAYS = 7

# The trip summary shows 2 to 5 deals: those scoring at least TOP_MIN_SCORE, topped up to 2.
TOP_MIN_SCORE = 30.0
TOP_MIN = 2
TOP_MAX = 5

# Safeway's offerProgramType values for basket offers (docs/safeway-api.md).
WHOLE_ORDER = "WOD_OR_POD"
CONTINUITY = "CONTINUITY"
BASKET_PROGRAM_TYPES = frozenset({WHOLE_ORDER, CONTINUITY})


# Time -----------------------------------------------------------------------------------------


def parse_ts(value: str | None) -> datetime | None:
    """A stored timestamp as an aware UTC datetime. A bare date is the end of that day."""
    if not value:
        return None
    text = value.strip()
    try:
        if len(text) == 10:
            day = date.fromisoformat(text)
            return datetime(day.year, day.month, day.day, 23, 59, 59, tzinfo=UTC)
        parsed = datetime.fromisoformat(text)
    except ValueError:
        return None
    return parsed.replace(tzinfo=UTC) if parsed.tzinfo is None else parsed.astimezone(UTC)


def utc_iso(moment: datetime) -> str:
    return moment.astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


def _sort_ts(value: str | None) -> datetime:
    return parse_ts(value) or datetime.max.replace(tzinfo=UTC)


# Offer values ---------------------------------------------------------------------------------


@dataclass(frozen=True)
class OfferValue:
    """What an offer's free-text value means.

    kind: ``amount_off`` (cents off one unit), ``percent_off`` (fraction off one unit),
    ``price`` (a sale price per unit, in cents), or ``unknown`` (points, rebates in kind, and
    anything not recognized).
    """

    kind: str
    cents: int | None = None
    fraction: float | None = None
    note: str | None = None


_NUM = r"(\d+(?:\.\d{1,2})?)"
_PERCENT = re.compile(r"(\d+(?:\.\d+)?)\s*%\s*off")
_BOGO = re.compile(r"buy\s*(\d+)\s*,?\s*get\s*(\d+)\s*free")
_AMOUNT = re.compile(r"\$\s*" + _NUM + r"\s*(off|rebate)")
_PER_N = re.compile(r"^\D{0,20}?(?:when you buy|buy|on)\s+(\d+)\b")
_N_FOR = re.compile(r"(\d+)\s*for\s*\$\s*" + _NUM)
_PRICE = re.compile(r"^\$\s*" + _NUM + r"(?:\s*(?:each|ea|/\s*lb|per\s*lb|lb))?\b")
_THRESHOLD = re.compile(r"(?:of|spend|spending|over|minimum)\s*\$\s*" + _NUM)


def _dollars_to_cents(text: str) -> int:
    return round(float(text) * 100)


def parse_value(text: str | None) -> OfferValue:
    """Read an offer's value text: '$1.00 OFF', '50% off', '$7.89  Each', 'Buy 1, get 1 FREE'."""
    t = " ".join((text or "").lower().split())
    if not t:
        return OfferValue("unknown")
    if m := _PERCENT.search(t):
        return OfferValue("percent_off", fraction=min(1.0, float(m.group(1)) / 100))
    if m := _BOGO.search(t):
        buy, free = int(m.group(1)), int(m.group(2))
        if buy > 0 and free > 0:
            total = buy + free
            return OfferValue("percent_off", fraction=free / total, note=f"when you buy {total}")
    if m := _AMOUNT.search(t):
        cents = _dollars_to_cents(m.group(1))
        note = "as a rebate" if m.group(2) == "rebate" else None
        if per := _PER_N.match(t[m.end() :]):
            count = int(per.group(1))
            if count > 1:
                return OfferValue("amount_off", cents=round(cents / count), note=f"on {count}")
        return OfferValue("amount_off", cents=cents, note=note)
    if m := _N_FOR.search(t):
        count = int(m.group(1))
        if count > 0:
            return OfferValue("price", cents=round(_dollars_to_cents(m.group(2)) / count))
    if m := _PRICE.match(t):
        return OfferValue("price", cents=_dollars_to_cents(m.group(1)))
    return OfferValue("unknown")


def money(cents: int | float | None, unit: str = "each") -> str:
    if cents is None:
        return "an unknown amount"
    text = f"${cents / 100:,.2f}"
    return f"{text}/lb" if unit == "lb" else text


# Offers ---------------------------------------------------------------------------------------


def active_offers(conn: sqlite3.Connection, vendor: str, now: datetime) -> list[sqlite3.Row]:
    """Offers not expired, already started, and not past their end."""
    rows = conn.execute(
        "SELECT * FROM offers WHERE vendor = ? AND status != 'expired' ORDER BY id", (vendor,)
    ).fetchall()
    current = []
    for row in rows:
        starts, ends = parse_ts(row["starts_at"]), parse_ts(row["ends_at"])
        if starts is not None and len(row["starts_at"].strip()) == 10:
            starts = starts.replace(hour=0, minute=0, second=0)
        if (starts is None or starts <= now) and (ends is None or ends >= now):
            current.append(row)
    return current


def is_basket(offer: sqlite3.Row) -> bool:
    return offer["program_type"] in BASKET_PROGRAM_TYPES


def is_online_only(offer: sqlite3.Row) -> bool:
    text = f"{offer['name'] or ''} {offer['description'] or ''}".lower()
    return "online" in text


def _offer_summary(offer: sqlite3.Row) -> dict:
    return {
        "vendor_offer_id": offer["vendor_offer_id"],
        "program": offer["program"],
        "name": offer["name"],
        "value_text": offer["value_text"],
        "status": offer["status"],
        "ends_at": offer["ends_at"],
    }


# Matching -------------------------------------------------------------------------------------


@dataclass
class Match:
    tier: str
    products: list[ProductProfile] = field(default_factory=list)
    brand: str | None = None
    department: GroupProfile | None = None


# The offer fields searched for a brand at the brand tier. Target's brand coupons name the brand
# only in ``offer_description`` ("Save $3.00 ONE <Brand> <product> ..."), so the save plan adds
# the description for Target (``brand_fields``).
BRAND_FIELDS = ("brand", "name")
BRAND_FIELDS_BY_VENDOR: dict[str, tuple[str, ...]] = {
    "target": ("brand", "name", "description"),
}


def brand_fields(vendor: str) -> tuple[str, ...]:
    return BRAND_FIELDS_BY_VENDOR.get(vendor, BRAND_FIELDS)


class Matcher:
    """Matches offers to a profile. Holds the per-product word sets so they are built once."""

    def __init__(
        self,
        profile: Profile,
        qualifying: dict[int, list[int]] | None = None,
        brand_fields: tuple[str, ...] = BRAND_FIELDS,
    ):
        self.profile = profile
        self.qualifying = qualifying or {}
        self.brand_fields = brand_fields
        self.brand_spellings = {brand: profile.matcher.spellings(brand) for brand in profile.brands}
        self.by_brand: dict[str, list[tuple[ProductProfile, set[str]]]] = {}
        for product in profile.products.values():
            if not product.brand:
                continue
            brand_words = [w for s in self.brand_spellings[product.brand] for w in s]
            product_words = significant_words(product.name, drop=brand_words)
            if product_words:
                self.by_brand.setdefault(product.brand, []).append((product, product_words))
        threshold = max(2, math.ceil(DEPARTMENT_MIN_SHARE * profile.trips))
        self.frequent_departments = [
            (dept, significant_words(dept.name))
            for dept in profile.departments.values()
            if dept.times_bought >= threshold
        ]

    def _names_brand(self, fields: Iterable[list[str]], brand: str) -> bool:
        return any(
            contains_phrase(text, spelling)
            for text in fields
            for spelling in self.brand_spellings.get(brand, [])
        )

    def match(self, offer: sqlite3.Row) -> Match | None:
        listed = [
            self.profile.products[pid]
            for pid in self.qualifying.get(offer["id"], [])
            if pid in self.profile.products
        ]
        if listed:
            return Match("product", products=_by_frequency(listed))

        all_fields = (words(offer["brand"]), words(offer["name"]), words(offer["description"]))
        offer_words = significant_words(
            f"{offer['brand'] or ''} {offer['name'] or ''} {offer['description'] or ''}"
        )
        strong = [
            product
            for brand, products in self.by_brand.items()
            if self._names_brand(all_fields, brand)
            for product, product_words in products
            if len(product_words & offer_words) >= min(2, len(product_words))
        ]
        if strong:
            return Match("product", products=_by_frequency(strong))

        brand_texts = [words(offer[f]) for f in self.brand_fields]
        brands = [
            self.profile.brands[b] for b in self.profile.brands if self._names_brand(brand_texts, b)
        ]
        if brands:
            best = max(brands, key=lambda g: (g.times_bought, g.times_bought_all, g.name))
            return Match("brand", brand=best.name)

        category = significant_words(offer["category"])
        if category:
            departments = [
                dept
                for dept, dept_words in self.frequent_departments
                if dept_words and (category <= dept_words or dept_words <= category)
            ]
            if departments:
                best = max(departments, key=lambda g: (g.times_bought, g.name))
                return Match("department", department=best)
        return None


def _by_frequency(products: list[ProductProfile]) -> list[ProductProfile]:
    return sorted(
        products,
        key=lambda p: (-p.times_bought, -p.times_bought_all, p.last_bought or "", p.id),
    )


# Scoring --------------------------------------------------------------------------------------


def value_score(savings_cents: float | None, savings_pct: float | None) -> float:
    if savings_cents is None and savings_pct is None:
        return UNKNOWN_VALUE
    by_pct = (savings_pct or 0.0) / PCT_FOR_ONE
    by_cents = (savings_cents or 0.0) / CENTS_FOR_ONE
    return min(VALUE_CAP, max(0.0, by_pct, by_cents))


def frequency_score(times_bought: int) -> float:
    return 0.4 + 0.6 * min(1.0, times_bought / FREQUENT)


def score_deal(
    tier: str, times_bought: int, savings_cents: float | None, savings_pct: float | None
) -> float:
    if savings_pct is not None:
        savings_pct = min(1.0, savings_pct)  # never score more than 100% off
    raw = 100 * value_score(savings_cents, savings_pct)
    return round(raw * frequency_score(times_bought) * TIER_WEIGHT[tier], 1)


# Why ------------------------------------------------------------------------------------------


def _times(n: int) -> str:
    return "once" if n == 1 else "twice" if n == 2 else f"{n} times"


def _bought_phrase(product: ProductProfile) -> str:
    if product.times_bought == 0:
        return f"Last bought on {product.last_bought}, not in the last year."
    if product.times_bought == 1:
        return f"Bought once in the last year, on {product.last_bought}."
    return f"Bought {_times(product.times_bought)} in the last year, last on {product.last_bought}."


def _pct(fraction: float | None) -> str:
    return f"{round((fraction or 0) * 100)}%"


def _coupon_phrase(value: OfferValue, unit: str) -> str:
    if value.kind == "amount_off":
        text = f"{money(value.cents)} off"
    elif value.kind == "percent_off":
        text = f"{_pct(value.fraction)} off"
    elif value.kind == "price":
        text = f"{money(value.cents, unit)}"
    else:
        return "an offer with no dollar value"
    return f"{text} {value.note}" if value.note else text


# Deals ----------------------------------------------------------------------------------------


@dataclass
class _ProductDeal:
    product: ProductProfile
    # (sale price cents, the offer it came from or None)
    sales: list[tuple[int, sqlite3.Row | None]] = field(default_factory=list)
    coupons: list[tuple[sqlite3.Row, OfferValue]] = field(default_factory=list)


def _current_prices(
    conn: sqlite3.Connection, vendor: str, now: datetime, active_ids: set[int]
) -> list[sqlite3.Row]:
    """The newest sale-price observation per product within PRICE_FRESH_DAYS.

    An observation that came from an offer counts only while that offer is active.
    """
    since = utc_iso(now - timedelta(days=PRICE_FRESH_DAYS))
    rows = conn.execute(
        "SELECT * FROM prices WHERE vendor = ? AND observed_at >= ?"
        " AND sale_price_cents IS NOT NULL ORDER BY observed_at DESC, id DESC",
        (vendor, since),
    ).fetchall()
    newest: dict[int, sqlite3.Row] = {}
    for row in rows:
        if row["offer_id"] is not None and row["offer_id"] not in active_ids:
            continue
        newest.setdefault(row["product_id"], row)
    return list(newest.values())


def qualifying_products(conn: sqlite3.Connection, vendor: str) -> dict[int, list[int]]:
    found: dict[int, list[int]] = {}
    for row in conn.execute(
        "SELECT offer_id, product_id FROM offer_products WHERE vendor = ?", (vendor,)
    ):
        found.setdefault(row["offer_id"], []).append(row["product_id"])
    return found


def _product_deal(entry: _ProductDeal) -> dict | None:
    product = entry.product
    unit = product.unit
    # Prices are per unit (per pound for weight items). Savings are per typical purchase: one
    # item, or the typical weight, so an amount-off coupon on a 4 lb chicken is spread over
    # 4 lb instead of taken off one pound's price.
    per_purchase = product.typical_quantity if unit == "lb" and product.typical_quantity > 0 else 1
    usual = product.usual_price_cents or product.regular_price_cents

    sale_price, sale_offer = None, None
    if entry.sales:
        sale_price, sale_offer = min(entry.sales, key=lambda s: s[0])
    base = sale_price if sale_price is not None else usual

    best_coupon, best_off = None, None
    for offer, value in entry.coupons:
        off = _coupon_cents(value, base, per_purchase)
        if best_coupon is None or (off or -1) > (best_off or -1):
            best_coupon, best_off = (offer, value), off

    if sale_price is None and best_coupon is None:
        return None
    if usual is None and sale_offer is not None:
        usual = sale_offer["regular_price_cents"]

    current = base
    if best_off is not None and current is not None:
        current = max(0, current - best_off)
    savings = None
    if usual is not None and current is not None:
        savings = usual - current
    elif best_off is not None:
        savings = best_off
    savings_per_purchase = None if savings is None else max(0, savings) * per_purchase
    if best_coupon is None and (savings is None or savings <= 0):
        return None  # a "sale" price no lower than what the household usually pays
    pct = savings / usual if savings is not None and usual else None
    if savings is not None and savings < 0:
        savings, pct = 0, 0.0

    offers = [o for o, _v in entry.coupons]
    if sale_offer is not None:
        offers.insert(0, sale_offer)
    known_value = sale_price is not None or best_off is not None

    # Deal text and why.
    parts, why = [], []
    if sale_price is not None:
        parts.append(f"sale {money(sale_price, unit)}")
    if best_coupon is not None:
        parts.append(best_coupon[0]["value_text"] or "coupon")
    if sale_price is not None and best_coupon is not None and best_off is not None:
        why.append(
            f"On sale for {money(sale_price, unit)}, plus "
            f"{_coupon_phrase(best_coupon[1], unit)} with the coupon: "
            f"{money(current, unit)}"
        )
    elif sale_price is not None:
        why.append(f"On sale for {money(sale_price, unit)}")
    elif best_off is not None:
        why.append(f"{_coupon_phrase(best_coupon[1], unit).capitalize()} with the coupon")
    else:
        why.append(f"{best_coupon[0]['value_text'] or 'An offer'}: no dollar value to compare")
    if known_value and usual is not None and savings is not None:
        why[-1] += f", against the {money(usual, unit)} you usually pay ({_pct(pct)} less)."
    else:
        why[-1] += "."
    if len(entry.coupons) > 1:
        why.append(f"{len(entry.coupons) - 1} more coupon(s) also apply; only the best is counted.")
    why.append(_bought_phrase(product))

    return _deal_dict(
        deal_id=f"product:{product.product_key}",
        tier="product",
        product=product,
        brand=product.brand,
        department=product.department,
        deal_text=" + ".join(parts),
        offers=offers,
        sale_price=sale_price,
        current=current if known_value else None,
        usual=usual,
        unit=unit,
        savings=savings_per_purchase if known_value else None,
        pct=pct if known_value else None,
        times_bought=product.times_bought,
        times_bought_all=product.times_bought_all,
        last_bought=product.last_bought,
        why=" ".join(why),
    )


def _coupon_cents(value: OfferValue, base: int | None, per_purchase: float = 1) -> int | None:
    """Cents off one unit's price. An amount off is spread over ``per_purchase`` units."""
    if value.kind == "amount_off":
        off = round((value.cents or 0) / per_purchase)
        return off if base is None else min(off, base)
    if value.kind == "percent_off" and base is not None:
        return round(base * (value.fraction or 0))
    return None


def brand_baseline(profile: Profile, brand: str) -> int | None:
    """What a coupon on ``brand`` is likely to apply to, in cents per item.

    The larger of what the household usually pays for the brand and the median listed price
    of the brand's count items (so one cheap item does not set the baseline). Items sold by
    the pound are left out of the median, since their price is per pound.
    """
    group = profile.brands[brand]
    listed = [
        max(p.usual_price_cents or 0, p.regular_price_cents or 0)
        for p in profile.products.values()
        if p.brand == brand and p.unit == "each" and (p.usual_price_cents or p.regular_price_cents)
    ]
    candidates = [group.usual_price_cents or 0, round(statistics.median(listed)) if listed else 0]
    return max(candidates) or None


def _amount_off_baseline(
    offer: sqlite3.Row, match: Match, brand_prices: Callable[[str], int | None]
) -> tuple[int | None, str]:
    """(baseline cents, "typical" or "minimum") a dollar coupon is measured against.

    The offer's own regular price when it carries one, else the larger of the brand's baseline
    (brand tier only: a department's items are too varied for a median) and the coupon's
    minimum purchase.
    """
    if offer["regular_price_cents"]:
        return offer["regular_price_cents"], "typical"
    typical = brand_prices(match.brand) if match.tier == "brand" else None
    minimum = offer["min_purchase_cents"] or None
    if minimum and (typical is None or minimum > typical):
        return minimum, "minimum"
    return typical, "typical"


def _group_deal(
    offer: sqlite3.Row,
    value: OfferValue,
    match: Match,
    profile: Profile,
    brand_prices: Callable[[str], int | None] | None = None,
) -> dict:
    """A brand- or department-tier deal: one offer, no single product."""
    if brand_prices is None:

        def brand_prices(brand: str) -> int | None:
            return brand_baseline(profile, brand)

    if match.tier == "brand":
        group = profile.brands[match.brand]
        department = _brand_department(profile, match.brand)
        lead = (
            f"A brand you buy: {group.name}, {_times(group.times_bought)} in the last year"
            if group.times_bought
            else f"A brand you have bought: {group.name}, last on {group.last_bought}"
        )
    else:
        group = match.department
        department = group.name
        lead = (
            f"{group.name} is a department you buy in often: on {group.times_bought} of your "
            f"{profile.trips} trips in the last year"
        )
    times = group.times_bought

    regular = offer["regular_price_cents"]
    savings = pct = current = None
    usual = None
    if value.kind == "price":
        current = value.cents
        if regular and value.cents is not None:
            usual = regular
            savings = max(0, regular - value.cents)
            pct = savings / regular
        detail = f"{money(value.cents)}" + (f", regularly {money(regular)}" if regular else "")
    elif value.kind == "amount_off":
        usual, basis = _amount_off_baseline(offer, match, brand_prices)
        savings = value.cents
        detail = _coupon_phrase(value, "each")
        if usual and value.cents is not None and value.cents < usual:
            pct = value.cents / usual
            if basis == "minimum":
                detail += f" ({_pct(pct)} of the {money(usual)} minimum purchase)"
            else:
                detail += f" ({_pct(pct)} of a typical {money(usual)} item)"
        elif usual:
            # Worth at least as much as the baseline, so the baseline is not what the coupon
            # applies to. Keep the dollars and say so instead of reporting 100% or more.
            detail += (
                f", which is more than the {money(usual)} you typically pay, so it probably "
                "applies to pricier items or several units"
            )
            usual = None
    elif value.kind == "percent_off":
        usual = regular or (brand_prices(match.brand) if match.tier == "brand" else None)
        pct = min(1.0, value.fraction or 0)
        savings = round(usual * pct) if usual else None
        detail = _coupon_phrase(value, "each")
        if savings:
            detail += f" (about {money(savings)} on a typical {money(usual)} item)"
    else:
        detail = f"{offer['value_text'] or 'An offer'}, with no dollar value to compare"

    return _deal_dict(
        deal_id=f"offer:{offer['vendor_offer_id']}",
        tier=match.tier,
        product=None,
        brand=match.brand,
        department=department,
        deal_text=offer["value_text"] or "",
        offers=[offer],
        sale_price=current,
        current=current,
        usual=usual,
        unit="each",
        savings=savings,
        pct=pct,
        times_bought=times,
        times_bought_all=group.times_bought_all,
        last_bought=group.last_bought,
        why=f"{lead}. {detail[0].upper()}{detail[1:]}.",
    )


def _brand_department(profile: Profile, brand: str | None) -> str | None:
    counts: dict[str, int] = {}
    for product in profile.products.values():
        if product.brand == brand and product.department:
            counts[product.department] = counts.get(product.department, 0) + 1
    return max(counts, key=lambda d: (counts[d], d)) if counts else None


def _deal_dict(
    *,
    deal_id: str,
    tier: str,
    product: ProductProfile | None,
    brand: str | None,
    department: str | None,
    deal_text: str,
    offers: list[sqlite3.Row],
    sale_price: int | None,
    current: int | None,
    usual: int | None,
    unit: str,
    savings: float | None,
    pct: float | None,
    times_bought: int,
    times_bought_all: int,
    last_bought: str | None,
    why: str,
) -> dict:
    ends = [o["ends_at"] for o in offers if o["ends_at"]]
    savings_cents = None if savings is None else round(savings)
    if pct is not None and pct > 1:
        pct = None  # a baseline that does not fit: never report more than 100%
    return {
        "id": deal_id,
        "tier": tier,
        "product": None
        if product is None
        else {"id": product.id, "name": product.name, "unit": product.unit},
        "brand": brand,
        "department": department,
        "deal_text": deal_text,
        "sale_price_cents": sale_price,
        "current_price_cents": current,
        "usual_price_cents": usual,
        "unit": unit,
        "savings_cents": savings_cents,
        "savings_pct": None if pct is None else round(pct, 3),
        "times_bought": times_bought,
        "times_bought_all": times_bought_all,
        "last_bought": last_bought,
        "expires": min(ends, key=_sort_ts) if ends else None,
        "clipped": bool(offers) and all(o["status"] == "clipped" for o in offers),
        "offers": [_offer_summary(o) for o in offers],
        "score": score_deal(tier, times_bought, savings_cents, pct),
        "why": why,
    }


_IDENTITY_FIELDS = (
    "program",
    "program_type",
    "promo_type",
    "promo_subtype",
    "name",
    "brand",
    "description",
    "category",
    "value_text",
    "regular_price_cents",
    "min_purchase_cents",
    "starts_at",
    "ends_at",
)


def _identity(offer: sqlite3.Row) -> tuple:
    """Everything about an offer except its id: equal identities are the same coupon twice."""
    return tuple(offer[f] for f in _IDENTITY_FIELDS)


def _merge_into(deal: dict, other: dict) -> None:
    deal["offers"].extend(other["offers"])
    deal["clipped"] = deal["clipped"] and other["clipped"]
    ends = [e for e in (deal["expires"], other["expires"]) if e]
    deal["expires"] = min(ends, key=_sort_ts) if ends else None


def _distinguish(entries: list[tuple[sqlite3.Row, dict]]) -> None:
    """Add to each deal's why what sets its offer apart from the others that read the same."""
    labels = {
        "name": lambda o: f'"{o["name"]}"' if o["name"] else None,
        "description": lambda o: f'"{o["description"]}"' if o["description"] else None,
        "program": lambda o: f"{o['program']} program",
        "ends_at": lambda o: f"ends {o['ends_at'][:10]}" if o["ends_at"] else "no end date",
        "min_purchase_cents": lambda o: (
            f"minimum purchase {money(o['min_purchase_cents'])}"
            if o["min_purchase_cents"]
            else None
        ),
    }
    differing = [field for field in labels if len({e[0][field] for e in entries}) > 1]
    for offer, deal in entries:
        bits = [text for f in differing if (text := labels[f](offer))]
        if not bits:
            bits = [f"offer {offer['vendor_offer_id']}"]
        deal["why"] += f" This is a separate offer from the others like it: {', '.join(bits)}."


def dedupe_group_deals(entries: list[tuple[sqlite3.Row, dict]]) -> list[dict]:
    """Brand and department deals, one per distinct offer.

    Two offers with identical terms under different ids are one deal listing both offers (only
    one is counted: whether two coupons stack is not known). Distinct offers whose deals read
    the same keep separate deals, each with a line saying what sets it apart.
    """
    readings: dict[tuple, list[tuple[sqlite3.Row, dict]]] = {}
    for offer, deal in entries:
        readings.setdefault((deal["tier"], deal["deal_text"], deal["why"]), []).append(
            (offer, deal)
        )
    result = []
    for group in readings.values():
        merged: dict[tuple, tuple[sqlite3.Row, dict]] = {}
        for offer, deal in group:
            key = _identity(offer)
            if key in merged:
                _merge_into(merged[key][1], deal)
            else:
                merged[key] = (offer, deal)
        for _offer, deal in merged.values():
            if len(deal["offers"]) > 1:
                deal["why"] += (
                    f" {len(deal['offers'])} offers with identical terms are listed; only one"
                    " is counted."
                )
        if len(merged) > 1:
            _distinguish(list(merged.values()))
        result.extend(deal for _offer, deal in merged.values())
    return result


def _deal_sort_key(deal: dict) -> tuple:
    return (
        -deal["score"],
        -(deal["savings_cents"] or 0),
        _sort_ts(deal["expires"]),
        # Deals from several stores are ranked together; untagged deals all sort as one store.
        deal.get("vendor") or "",
        deal["id"],
    )


def rank_deals(deals: list[dict]) -> list[dict]:
    """``deals`` (possibly from several stores, tagged by ``with_vendor``) best first."""
    return _unique_ids(sorted(deals, key=_deal_sort_key))


def with_vendor(deal: dict, vendor: str) -> dict:
    """A deal or basket offer tagged with its store, and each of its offers too."""
    tagged = {"vendor": vendor, **deal}
    if "offers" in deal:
        tagged["offers"] = [{"vendor": vendor, **o} for o in deal["offers"]]
    return tagged


def find_deals(
    conn: sqlite3.Connection,
    vendor: str,
    now: datetime,
    profile: Profile | None = None,
) -> list[dict]:
    """Every current deal for ``vendor``, best first."""
    profile = profile or build_profile(conn, vendor, now.date())
    offers = [o for o in active_offers(conn, vendor, now) if not is_basket(o)]
    offers_by_id = {o["id"]: o for o in offers}
    matcher = Matcher(profile, qualifying_products(conn, vendor))

    per_product: dict[int, _ProductDeal] = {}
    deals: list[dict] = []
    group_deals: list[tuple[sqlite3.Row, dict]] = []
    brand_prices: dict[str, int | None] = {}

    def brand_price(brand: str) -> int | None:
        if brand not in brand_prices:
            brand_prices[brand] = brand_baseline(profile, brand)
        return brand_prices[brand]

    def entry(product: ProductProfile) -> _ProductDeal:
        return per_product.setdefault(product.id, _ProductDeal(product))

    used_as_sale: set[int] = set()
    for price in _current_prices(conn, vendor, now, set(offers_by_id)):
        product = profile.products.get(price["product_id"])
        if product is None:
            continue
        offer = offers_by_id.get(price["offer_id"]) if price["offer_id"] else None
        entry(product).sales.append((price["sale_price_cents"], offer))
        if offer is not None:
            used_as_sale.add(offer["id"])

    for offer in offers:
        if offer["id"] in used_as_sale:
            continue
        match = matcher.match(offer)
        if match is None:
            continue
        value = parse_value(offer["value_text"])
        if match.tier == "product":
            target = entry(match.products[0])
            if value.kind == "price" and value.cents is not None:
                target.sales.append((value.cents, offer))
            else:
                target.coupons.append((offer, value))
        else:
            group_deals.append((offer, _group_deal(offer, value, match, profile, brand_price)))

    deals.extend(dedupe_group_deals(group_deals))

    for item in per_product.values():
        deal = _product_deal(item)
        if deal is not None:
            deals.append(deal)
    deals.sort(key=_deal_sort_key)
    return _unique_ids(deals)


def _unique_ids(deals: list[dict]) -> list[dict]:
    """Each deal id once per store, first (best) occurrence kept: a guard so no deal is ever
    listed twice. Two stores may use the same id for different deals."""
    seen: set[tuple[str | None, str]] = set()
    unique = []
    for deal in deals:
        key = (deal.get("vendor"), deal["id"])
        if key not in seen:
            seen.add(key)
            unique.append(deal)
    return unique


def top_deals(deals: list[dict]) -> list[dict]:
    """The 2 to 5 deals the trip summary leads with (``deals`` is already ranked)."""
    deals = _unique_ids(deals)
    strong = [d for d in deals if d["score"] >= TOP_MIN_SCORE][:TOP_MAX]
    if len(strong) < TOP_MIN:
        strong = deals[:TOP_MIN]
    return strong


# Basket offers --------------------------------------------------------------------------------


def basket_value(offer: sqlite3.Row) -> tuple[int | None, int | None]:
    """(value in cents, spend threshold in cents) for a basket offer, when they can be read."""
    value = parse_value(offer["value_text"])
    if value.kind != "amount_off":
        value = parse_value(offer["name"])
    cents = value.cents if value.kind == "amount_off" else None
    threshold = offer["min_purchase_cents"]
    if threshold is None:
        text = f"{offer['name'] or ''} {offer['description'] or ''}".lower()
        if m := _THRESHOLD.search(text):
            threshold = _dollars_to_cents(m.group(1))
    return cents, threshold


def find_basket_offers(
    conn: sqlite3.Connection,
    vendor: str,
    now: datetime,
    profile: Profile | None = None,
) -> list[dict]:
    """In-store basket offers, best first. Online-only ones are left out."""
    profile = profile or build_profile(conn, vendor, now.date())
    typical = profile.median_trip_cents
    found = []
    for offer in active_offers(conn, vendor, now):
        if not is_basket(offer) or is_online_only(offer):
            continue
        continuity = offer["program_type"] == CONTINUITY
        if not continuity and offer["promo_subtype"] != "WOD":
            continue
        value, threshold = basket_value(offer)
        reach = 1.0
        if not continuity and threshold and typical:
            reach = min(1.0, typical / threshold) ** 2
        within = None if continuity or not threshold or not typical else typical >= threshold

        why = [f"{money(value)} off" if value is not None else (offer["value_text"] or "An offer")]
        if threshold:
            why[0] += f" when you spend {money(threshold)}"
            why[0] += " over several trips" if continuity else ""
        why[0] += "."
        if continuity and offer["continuity_target"]:
            units = offer["continuity_units"] or ""
            why.append(
                f"Progress so far: {offer['continuity_progress'] or 0:g} of "
                f"{offer['continuity_target']:g} {units}".rstrip()
                + "."
            )
        elif within is True:
            why.append(f"Your typical trip is {money(typical)}, so this is within reach.")
        elif within is False:
            why.append(
                f"That is {money(threshold - typical)} more than your typical trip of "
                f"{money(typical)}."
            )
        found.append(
            {
                "vendor_offer_id": offer["vendor_offer_id"],
                "kind": "continuity" if continuity else "whole_order",
                "name": offer["name"],
                "value_text": offer["value_text"],
                "value_cents": value,
                "threshold_cents": threshold,
                "typical_trip_cents": typical,
                "within_reach": within,
                "progress": {
                    "value": offer["continuity_progress"],
                    "target": offer["continuity_target"],
                    "units": offer["continuity_units"],
                }
                if continuity
                else None,
                "expires": offer["ends_at"],
                "clipped": offer["status"] == "clipped",
                "score": round((value or 0) / 100 * reach, 2),
                "why": " ".join(why),
            }
        )
    found.sort(key=lambda b: (-b["score"], _sort_ts(b["expires"]), b["vendor_offer_id"]))
    return found


# Offers one at a time: the Target save plan (v2 design sections 6.2 and 6.3) ---------------------
#
# The save plan ranks single offers, not deals, because each saved offer takes one of the
# account's slots. ``score_offers`` gives each offer v1's deal score as if it were the only offer
# for what it matches, plus what the plan needs to order offers with no history.

# Target's category spend offers ("Bonus: $15 off when you spend $50 on Homecare items").
BONUS_PROGRAMS = frozenset({"circle_bonus"})

# A bonus is scored like a product deal (tier weight 1.0), not a department one: the trips that
# reached its threshold in its department are counted exactly, so there is no doubt about which
# items it applies to. How often they did is the frequency.
BONUS_TIER_WEIGHT = 1.0

# The department a bonus names: the words after its threshold amount, up to punctuation.
_BONUS_DEPARTMENT = re.compile(
    r"(?:spend|spending|of|over|minimum|off)\s*\$\s*\d+(?:\.\d{1,2})?\s+(?:or more\s+)?"
    r"(?:on|of|in)?\s*(?:your\s+)?([a-z][a-z0-9 &'-]*)"
)
# Words around a department name that are not part of it.
_BONUS_NOISE = frozenset(
    {"purchase", "product", "more", "target", "department", "total", "order", "when", "spend"}
)


@dataclass(frozen=True)
class OfferScore:
    """How one offer ranks for the save plan.

    ``matched`` is true when purchase history matched it: a product, brand, or department tier
    for a coupon, or for a bonus, at least one purchase in its department. ``score`` is v1's
    deal score (zero when matched but worth nothing, such as a bonus no trip reached).
    ``value`` is the offer's value alone, on the same 0 to 300 scale (``100 * value_score``),
    which is how offers with no history rank. ``savings_cents`` breaks ties.
    """

    matched: bool
    score: float
    value: float
    savings_cents: int | None
    tier: str | None


def cross_store_profile(home: Profile, others: Iterable[Profile]) -> Profile:
    """``home`` with every brand the household bought at any store (v2 design section 6.2).

    A brand bought at any store counts at the brand tier everywhere: buying a brand at Safeway
    is a reason to save that brand's coupon at Target. Purchase counts add up across stores, and
    the usual price comes from ``home`` when it has the brand, else from the store where it was
    bought most. Products stay ``home``'s own, so product-tier matches stay within the store.
    """
    groups: dict[str, list[GroupProfile]] = {}
    for profile in (home, *others):
        for name, group in profile.brands.items():
            groups.setdefault(name, []).append(group)
    merged = {}
    for name, found in groups.items():
        priced = home.brands.get(name) or max(found, key=lambda g: g.times_bought_all)
        dates = [g.last_bought for g in found if g.last_bought]
        merged[name] = GroupProfile(
            name=name,
            products=sum(g.products for g in found),
            times_bought=sum(g.times_bought for g in found),
            times_bought_all=sum(g.times_bought_all for g in found),
            last_bought=max(dates) if dates else None,
            usual_price_cents=priced.usual_price_cents,
            regular_price_cents=priced.regular_price_cents,
        )
    return replace(home, brands=merged)


def shared_brand_matcher(conn: sqlite3.Connection) -> BrandMatcher:
    """The maintained brand list plus every store's offer brands, so a brand known from one
    store's offers is recognized in another store's product names."""
    vendors = [row[0] for row in conn.execute("SELECT vendor FROM vendors ORDER BY rowid")]
    return build_matcher(b for v in vendors for b in offer_brand_values(conn, v))


def bonus_department(offer: sqlite3.Row) -> list[str]:
    """The significant words of the department a bonus offer names, in order.

    ``category`` when the offer has one, else read from its description, name, or value text:
    "$15 off when you spend $50 on Homecare items" and "Bonus: $15 off $50 Homecare" both name
    Homecare.
    """
    if offer["category"]:
        text = offer["category"]
    else:
        text = ""
        for source in ("description", "name", "value_text"):
            line = " ".join((offer[source] or "").lower().split())
            if m := _BONUS_DEPARTMENT.search(line):
                text = m.group(1)
                break
    noise = {stem(n) for n in _BONUS_NOISE}
    return [s for w in words(text) if significant_words(w) and (s := stem(w)) not in noise]


def department_matches(department: str, offer_words: list[str]) -> bool:
    """Whether a product department is the one a bonus names: either one's words contain the
    other's, or they are the same once spaces are dropped ("Home Care" and "Homecare")."""
    dept_words = [stem(w) for w in words(department) if significant_words(w)]
    if not dept_words or not offer_words:
        return False
    if set(dept_words) <= set(offer_words) or set(offer_words) <= set(dept_words):
        return True
    return "".join(dept_words) == "".join(offer_words)


def department_spend_by_trip(
    conn: sqlite3.Connection, vendor: str, today: date
) -> dict[int, dict[str, int]]:
    """Cents spent per department on each of ``vendor``'s trips in the last year.

    A line counts its reduced total, else its regular total, else its unit price times its
    quantity; a line with no price (Target's online orders) counts nothing. Non-products are
    left out. A line's own department wins over its product's.
    """
    since = (today - timedelta(days=FREQUENCY_WINDOW_DAYS)).isoformat()
    rows = conn.execute(
        "SELECT r.id AS receipt_id, coalesce(li.department, p.department) AS department,"
        " li.quantity, li.reduced_total_cents, li.regular_total_cents, li.reduced_price_cents"
        " FROM receipts r"
        " JOIN line_items li ON li.receipt_id = r.id"
        " JOIN products p ON p.id = li.product_id"
        " WHERE r.vendor = ? AND r.purchase_date >= ? AND p.is_non_product = 0",
        (vendor, since),
    )
    trips: dict[int, dict[str, int]] = {}
    for row in rows:
        spend = trips.setdefault(row["receipt_id"], {})
        if not row["department"]:
            continue
        cents = row["reduced_total_cents"]
        if cents is None:
            cents = row["regular_total_cents"]
        if cents is None and row["reduced_price_cents"] is not None:
            cents = round(row["reduced_price_cents"] * (row["quantity"] or 0))
        spend[row["department"]] = spend.get(row["department"], 0) + max(0, cents or 0)
    return trips


def trips_reaching(
    trips: dict[int, dict[str, int]], departments: set[str], threshold: int | None
) -> int:
    """Trips whose spend in ``departments`` reached ``threshold`` (any spend, with none)."""
    reached = 0
    for spend in trips.values():
        total = sum(cents for dept, cents in spend.items() if dept in departments)
        if (threshold is None and total > 0) or (threshold is not None and total >= threshold):
            reached += 1
    return reached


def offer_value(offer: sqlite3.Row) -> tuple[float, int | None]:
    """(value on the deal-score scale, savings in cents) from the offer's own terms alone.

    How an offer with no purchase history ranks. A dollar amount off is measured against the
    offer's minimum purchase when it has one; a bonus against its threshold.
    """
    if offer["program"] in BONUS_PROGRAMS:
        cents, threshold = basket_value(offer)
        pct = cents / threshold if cents is not None and threshold else None
        return round(100 * value_score(cents, pct), 1), cents
    value = parse_value(offer["value_text"])
    cents = pct = None
    if value.kind == "amount_off":
        cents = value.cents
        minimum = offer["min_purchase_cents"]
        if cents is not None and minimum and cents < minimum:
            pct = cents / minimum
    elif value.kind == "percent_off":
        pct = value.fraction
    elif value.kind == "price" and offer["regular_price_cents"] and value.cents is not None:
        cents = max(0, offer["regular_price_cents"] - value.cents)
    return round(100 * value_score(cents, pct), 1), cents


def _bonus_score(
    offer: sqlite3.Row, departments: list[str], trips: dict[int, dict[str, int]]
) -> OfferScore:
    value, cents = offer_value(offer)
    named = bonus_department(offer)
    matching = {d for d in departments if department_matches(d, named)}
    if not matching:
        return OfferScore(False, 0.0, value, cents, None)
    _cents, threshold = basket_value(offer)
    reached = trips_reaching(trips, matching, threshold)
    if reached == 0:
        return OfferScore(True, 0.0, value, cents, "bonus")
    pct = cents / threshold if cents is not None and threshold else None
    score = 100 * value_score(cents, pct) * frequency_score(reached) * BONUS_TIER_WEIGHT
    return OfferScore(True, round(score, 1), value, cents, "bonus")


def _coupon_score(
    offer: sqlite3.Row,
    matcher: Matcher,
    profile: Profile,
    brand_price: Callable[[str], int | None],
) -> OfferScore:
    value_points, cents = offer_value(offer)
    match = matcher.match(offer)
    if match is None:
        return OfferScore(False, 0.0, value_points, cents, None)
    value = parse_value(offer["value_text"])
    if match.tier == "product":
        entry = _ProductDeal(match.products[0])
        if value.kind == "price" and value.cents is not None:
            entry.sales.append((value.cents, offer))
        else:
            entry.coupons.append((offer, value))
        deal = _product_deal(entry)
    else:
        deal = _group_deal(offer, value, match, profile, brand_price)
    if deal is None:
        return OfferScore(True, 0.0, value_points, cents, match.tier)
    return OfferScore(True, deal["score"], value_points, deal["savings_cents"], match.tier)


def score_offers(
    conn: sqlite3.Connection, vendor: str, now: datetime, offers: Iterable[sqlite3.Row]
) -> dict[int, OfferScore]:
    """Each of ``offers`` (``vendor``'s) scored on its own, keyed by offer id.

    Coupons match ``vendor``'s own products (product tier), brands bought at any store (brand
    tier, ``cross_store_profile``), and ``vendor``'s frequent departments; the brand may be named
    in the description where ``brand_fields`` says so. Bonuses (``BONUS_PROGRAMS``) score by how
    many of ``vendor``'s trips in the last year reached the threshold in the named department.
    """
    today = now.date()
    matcher = shared_brand_matcher(conn)
    vendors = [row[0] for row in conn.execute("SELECT vendor FROM vendors ORDER BY rowid")]
    others = [build_profile(conn, v, today, matcher) for v in vendors if v != vendor]
    profile = cross_store_profile(build_profile(conn, vendor, today, matcher), others)
    offer_matcher = Matcher(profile, qualifying_products(conn, vendor), brand_fields(vendor))
    trips = department_spend_by_trip(conn, vendor, today)
    departments = sorted({d for spend in trips.values() for d in spend})
    prices: dict[str, int | None] = {}

    def brand_price(brand: str) -> int | None:
        if brand not in prices:
            prices[brand] = brand_baseline(profile, brand)
        return prices[brand]

    scores = {}
    for offer in offers:
        if offer["program"] in BONUS_PROGRAMS:
            scores[offer["id"]] = _bonus_score(offer, departments, trips)
        else:
            scores[offer["id"]] = _coupon_score(offer, offer_matcher, profile, brand_price)
    return scores
