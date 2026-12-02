"""Price observations from price-type offers (design sections 5.3, 5.4 step 5, and 6.4).

A price-type offer (Safeway ``PD``, usually ``BASE``) carries a sale price in its value text
("$7.89 Each") and often a regular price. It names no UPC, so on its own it cannot be tied to a
product the way a store price lookup could. The server does that tie when the extension posts
the offer snapshot: it already has the offers, the purchase history, and the matcher, and
doing it here keeps one copy of the matching rules instead of a second one in JavaScript.

An offer is tied to a product (never more than one) when

1. the scorer's matcher gives it the ``product`` tier (the vendor listed the product, or the
   offer names the product's brand and at least two of its words), or
2. the offer's name and the product's name use exactly the same significant words (at least
   two, sizes and filler ignored). A price offer is for one item, so its name is that item's
   name; this is the only case where a product with no known brand can be matched.

A looser rule would hang a sale price on the wrong size or variant, which is worse than a
brand-tier deal, so anything else stays with the scorer's brand and department tiers.

The observation is a ``prices`` row with ``source = 'offer'``, the offer's ID, and the offer's
value text as promo text. The scorer reads it as a current sale price while the offer is active
(``scoring._current_prices``).

**At most once a day** (design 5.4): one row per product and offer per UTC day, unless the
price changed since the last row. Rows are not tied to a store: the snapshot does not carry one.
"""

from __future__ import annotations

import sqlite3
from datetime import datetime

from coupon_clipper.brands import significant_words
from coupon_clipper.profile import ProductProfile, Profile, build_profile
from coupon_clipper.scoring import (
    Matcher,
    active_offers,
    is_basket,
    parse_value,
    qualifying_products,
    utc_iso,
)

# Offers whose value text is a price are observations only when they come from the personalized
# deals program, or are marked BASE (docs/safeway-api.md "Price deals").
PRICE_PROGRAMS = frozenset({"PD"})
PRICE_PROMO_TYPES = frozenset({"BASE"})
MIN_NAME_WORDS = 2


def sale_price_cents(offer: sqlite3.Row) -> int | None:
    """The per-unit sale price a price-type offer states, or None when it is not one."""
    if is_basket(offer):
        return None
    if offer["program"] not in PRICE_PROGRAMS and offer["promo_type"] not in PRICE_PROMO_TYPES:
        return None
    value = parse_value(offer["value_text"])
    if value.kind != "price" or not value.cents or value.cents <= 0:
        return None
    return value.cents


def _by_frequency(products: list[ProductProfile]) -> list[ProductProfile]:
    return sorted(
        products, key=lambda p: (-p.times_bought, -p.times_bought_all, p.last_bought or "", p.id)
    )


def _same_name_products(profile: Profile) -> dict[frozenset[str], list[ProductProfile]]:
    found: dict[frozenset[str], list[ProductProfile]] = {}
    for product in profile.products.values():
        key = frozenset(significant_words(product.name))
        if len(key) >= MIN_NAME_WORDS:
            found.setdefault(key, []).append(product)
    return found


def product_for_price_offer(
    offer: sqlite3.Row, matcher: Matcher, same_name: dict[frozenset[str], list[ProductProfile]]
) -> ProductProfile | None:
    """The one product a price-type offer is for, or None."""
    match = matcher.match(offer)
    if match is not None and match.tier == "product":
        return match.products[0]
    key = frozenset(significant_words(offer["name"]))
    candidates = same_name.get(key) if len(key) >= MIN_NAME_WORDS else None
    return _by_frequency(candidates)[0] if candidates else None


def derive_price_observations(conn: sqlite3.Connection, vendor: str, moment: datetime) -> int:
    """Records price observations for the current price-type offers; returns how many rows
    were written. Call it inside the write transaction that stored the offer snapshot."""
    priced = [(o, c) for o in active_offers(conn, vendor, moment) if (c := sale_price_cents(o))]
    if not priced:
        return 0
    profile = build_profile(conn, vendor, moment.date())
    matcher = Matcher(profile, qualifying_products(conn, vendor))
    same_name = _same_name_products(profile)

    # One observation per product per pass: the lowest price (then the lowest offer ID), so a
    # second price offer for the same product cannot hide a cheaper one.
    best: dict[int, tuple[int, int, sqlite3.Row]] = {}
    for offer, cents in priced:
        product = product_for_price_offer(offer, matcher, same_name)
        if product is None:
            continue
        if product.id not in best or (cents, offer["id"]) < best[product.id][:2]:
            best[product.id] = (cents, offer["id"], offer)

    observed_at = utc_iso(moment)
    written = 0
    for product_id, (cents, _offer_pk, offer) in sorted(best.items()):
        regular = offer["regular_price_cents"]
        last = conn.execute(
            "SELECT observed_at, regular_price_cents, sale_price_cents FROM prices"
            " WHERE vendor = ? AND product_id = ? AND offer_id = ? AND source = 'offer'"
            " ORDER BY observed_at DESC, id DESC LIMIT 1",
            (vendor, product_id, offer["id"]),
        ).fetchone()
        if (
            last is not None
            and last["observed_at"][:10] == observed_at[:10]
            and last["sale_price_cents"] == cents
            and last["regular_price_cents"] == regular
        ):
            continue
        conn.execute(
            "INSERT INTO prices (vendor, product_id, store_id, observed_at, regular_price_cents,"
            " sale_price_cents, promo_text, source, offer_id)"
            " VALUES (?, ?, NULL, ?, ?, ?, ?, 'offer', ?)",
            (vendor, product_id, observed_at, regular, cents, offer["value_text"], offer["id"]),
        )
        written += 1
    return written
