"""Brand from a product name, without an LLM (design section 6.4).

A product's brand is the longest known brand phrase its name starts with. Known brands are:

* ``KNOWN_BRANDS``, a small maintained list of store and national brands with the short forms
  receipts use (``SIG SELECT`` for Signature Select), and
* brands seen in the vendor's offers (the offer's ``brand`` field), when that field looks like
  a brand rather than a phrase such as "When You Spend $20 on Produce".

A name that starts with no known brand has no brand (``None``). Guessing from the first word
would turn "CHICKEN BREAST" into a brand called Chicken, which is worse than no brand: the
department still matches it.

The text helpers here are shared with the scorer so both sides normalize words the same way.
"""

from __future__ import annotations

import re
from collections.abc import Iterable
from dataclasses import dataclass, field

# Canonical name -> other spellings seen at the start of receipt or offer names. The canonical
# name is always matched too. Keep entries generic: brands anyone can buy, nothing household.
KNOWN_BRANDS: dict[str, tuple[str, ...]] = {
    # Albertsons and Safeway own brands.
    "Signature Select": ("Sig Select",),
    "Signature Cafe": ("Sig Cafe",),
    "Signature Farms": ("Sig Farms",),
    "Signature Care": ("Sig Care",),
    "O Organics": ("O Org", "Organics O"),
    "Open Nature": (),
    "Lucerne": (),
    "Primo Taglio": (),
    "Waterfront Bistro": (),
    "ReadyMeals": ("Ready Meals",),
    "Value Corner": (),
    "Debi Lilly": (),
    "Rancher's Reserve": ("Ranchers Reserve",),
    # National brands common on grocery receipts.
    "Coca-Cola": ("Coca Cola", "Coke", "Diet Coke"),
    "Pepsi": ("Diet Pepsi",),
    "Dr Pepper": (),
    "LaCroix": ("La Croix",),
    "Gatorade": (),
    "Tillamook": (),
    "Yoplait": (),
    "Chobani": (),
    "Dannon": (),
    "Oikos": (),
    "Kraft": (),
    "Heinz": (),
    "Kellogg's": ("Kelloggs",),
    "General Mills": (),
    "Cheerios": (),
    "Quaker": (),
    "Nabisco": (),
    "Lay's": ("Lays",),
    "Doritos": (),
    "Tostitos": (),
    "Barilla": (),
    "Campbell's": ("Campbells",),
    "Progresso": (),
    "Starbucks": (),
    "Peet's": ("Peets",),
    "Folgers": (),
    "Tide": (),
    "Bounty": (),
    "Charmin": (),
    "Kleenex": (),
    "Clorox": (),
    "Ben & Jerry's": ("Ben and Jerrys", "Ben Jerrys"),
    "Haagen-Dazs": ("Haagen Dazs",),
    "Dreyer's": ("Dreyers",),
    "Foster Farms": (),
    "Oscar Mayer": (),
    "Hillshire Farm": (),
    "Driscoll's": ("Driscolls",),
    "Dole": (),
    "Organic Valley": (),
    "Horizon": ("Horizon Organic",),
    "Kirkland": (),
    "Bob's Red Mill": ("Bobs Red Mill",),
    "Annie's": ("Annies",),
    "Amy's": ("Amys",),
}

# Words that make an offer's ``brand`` field a phrase, not a brand.
_NOT_A_BRAND_WORDS = frozenset(
    {
        "buy",
        "earn",
        "free",
        "get",
        "off",
        "order",
        "points",
        "purchase",
        "rewards",
        "save",
        "spend",
        "when",
        "with",
        "your",
    }
)
_MAX_OFFER_BRAND_WORDS = 4

# Sizes, counts, and filler that never identify a product.
_FILLER_WORDS = frozenset(
    {
        "a",
        "an",
        "and",
        "any",
        "assorted",
        "ct",
        "count",
        "each",
        "ea",
        "fl",
        "for",
        "g",
        "gal",
        "in",
        "item",
        "items",
        "kg",
        "l",
        "lb",
        "lbs",
        "ml",
        "of",
        "on",
        "or",
        "oz",
        "pack",
        "pk",
        "pkg",
        "qt",
        "select",
        "selected",
        "the",
        "variety",
        "varieties",
        "with",
    }
)

_WORD = re.compile(r"[a-z0-9]+")


def words(text: str | None) -> list[str]:
    """Lowercase alphanumeric words, apostrophes dropped: "Rosie's Hen" -> ['rosies', 'hen']."""
    if not text:
        return []
    return _WORD.findall(text.lower().replace("'", "").replace("\u2019", ""))


def stem(word: str) -> str:
    """A crude singular: limes -> lime, berries -> berry, glass stays glass."""
    if len(word) > 4 and word.endswith("ies"):
        return word[:-3] + "y"
    if len(word) > 3 and word.endswith("s") and not word.endswith("ss"):
        return word[:-1]
    return word


def significant_words(text: str | None, drop: Iterable[str] = ()) -> set[str]:
    """Stemmed words that describe a product: no sizes, numbers, filler, or ``drop`` words."""
    dropped = {stem(w) for w in drop}
    return {
        stem(w)
        for w in words(text)
        if not w.isdigit()
        and not _is_size(w)
        and w not in _FILLER_WORDS
        and stem(w) not in dropped
        and len(w) > 1
    }


def _is_size(word: str) -> bool:
    """'12oz', '2l', '6pk', '1.5' (already split): a number glued to a unit."""
    return bool(re.fullmatch(r"\d+[a-z]{0,3}", word))


def contains_phrase(haystack: list[str], phrase: list[str]) -> bool:
    """True when ``phrase`` appears in ``haystack`` as consecutive words."""
    n = len(phrase)
    if n == 0:
        return False
    return any(haystack[i : i + n] == phrase for i in range(len(haystack) - n + 1))


def looks_like_brand(text: str | None) -> bool:
    """Whether an offer's ``brand`` field is a brand name rather than a sales phrase."""
    if not text or any(ch.isdigit() or ch in "$%" for ch in text):
        return False
    tokens = words(text)
    return 0 < len(tokens) <= _MAX_OFFER_BRAND_WORDS and not _NOT_A_BRAND_WORDS & set(tokens)


@dataclass
class BrandMatcher:
    """Maps the start of a product name to a brand. Build one with ``build_matcher``."""

    # Word tuple -> display name. Longest match wins.
    phrases: dict[tuple[str, ...], str] = field(default_factory=dict)

    def add(self, display: str, *aliases: str) -> None:
        for spelling in (display, *aliases):
            key = tuple(words(spelling))
            if key and key not in self.phrases:
                self.phrases[key] = display

    def brand_for(self, name: str | None) -> str | None:
        tokens = tuple(words(name))
        best: tuple[str, ...] = ()
        for phrase in self.phrases:
            if len(phrase) > len(best) and tokens[: len(phrase)] == phrase:
                best = phrase
        return self.phrases[best] if best else None

    def spellings(self, brand: str) -> list[list[str]]:
        """Every word sequence that names ``brand``, for finding it inside offer text."""
        return [list(phrase) for phrase, display in self.phrases.items() if display == brand]


def build_matcher(offer_brands: Iterable[str | None] = ()) -> BrandMatcher:
    """The maintained list plus every offer ``brand`` value that looks like a brand."""
    matcher = BrandMatcher()
    for display, aliases in KNOWN_BRANDS.items():
        matcher.add(display, *aliases)
    for text in offer_brands:
        if looks_like_brand(text):
            matcher.add(" ".join(text.split()))
    return matcher
