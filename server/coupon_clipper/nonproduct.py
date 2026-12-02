"""The non-product rule (design section 6.3), kept in one place.

Some receipt rows are not things anyone buys on purpose: bag charges, bottle deposits and CRV,
donations, and "instant savings" placeholder lines. They are flagged so the purchase profile
and price lookups leave them out. Rows named "Item name not found" are real purchases and are
kept.
"""

from __future__ import annotations

import re

# Exact codes, compared without leading zeros.
NON_PRODUCT_CODES = frozenset(
    {
        "22147",  # bag charge
        "9751",  # deposit or CRV
        "22986",  # donation
        "5958",  # instant savings placeholder
    }
)

# Four-digit deposit and CRV code families: 94xx and 98xx.
_CODE_FAMILY = re.compile(r"^(94|98)\d\d$")

# Whole words only, so COFFEE and TOFFEE do not match FEE.
_NAME_PATTERN = re.compile(
    r"\b(?:DEPOSITS?|CRV|FEES?|BAG\s+CHARGES?|DONATIONS?|INSTANT\s+SAVINGS)\b",
    re.IGNORECASE,
)


def normalize_code(code: str | None) -> str:
    """A UPC or PLU with whitespace and leading zeros removed ("0022147" -> "22147")."""
    if code is None:
        return ""
    stripped = code.strip().lstrip("0")
    return stripped or ("0" if code.strip() else "")


def is_non_product(upc: str | None, name: str | None) -> bool:
    """True when a receipt row is a fee, deposit, donation, or savings placeholder."""
    code = normalize_code(upc)
    if code in NON_PRODUCT_CODES or _CODE_FAMILY.match(code):
        return True
    return bool(name and _NAME_PATTERN.search(name))
