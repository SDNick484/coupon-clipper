"""The Target save plan (v2 design sections 5.3 and 6.3): ``POST /api/v1/save-plan``.

Target's account holds a limited number of saved "Coupons to apply" offers (``slots``). The
extension lists the offers, pushes the snapshot (``POST /api/v1/offers``), and then asks for a
plan with the slot count, the slots to leave free (``reserve``), and the ids saved right now.
The answer says what to save (best first), what to unsave to make room (worst first), and what
to keep. The extension unsaves first, then saves, and reports each as a clip event.

**Whose save it is.** An offer in ``saved`` is the extension's only when its stored
``saved_by`` is ``extension``, its newest ``ok`` clip event is a ``clip`` (the extension saved
it and has not unsaved it since), and it has no do-not-resave mark. Anything else in ``saved``,
including ids the server has never seen, is a person's, and **a person's save never appears in
``unsave``**: only ``keep``.

**Do not resave.** Before planning, an offer the extension saved (newest ``ok`` event a
``clip``) that the latest snapshot shows unsaved, that is missing from ``saved``, and that has
neither ended nor been used up was removed by a person. It gets ``no_resave_since`` (this
module is the only writer), and the plan never saves it again. The mark is never cleared; it
lasts until the offer ends.

**Ranking** (``rank``), best first:

1. Offers purchase history matched with a score above zero, by v1's deal score
   (``scoring.score_offers``).
2. Offers with no history match at all, by their value alone.
3. Offers history matched but scored zero (a bonus no trip reached), by value.
4. Saved offers that can no longer be used: ended, used up, or no longer clip eligible.

Ties go to the larger saving, then the sooner expiry, then the offer id.

**Fill.** The extension may hold ``slots - filled_by_person - reserve`` offers: the top of the
ranking, counting the extension's own saved offers and every unsaved offer that is current,
clip eligible, not used up, and not marked. Free slots are filled best first. Past that,
**unsaves happen only as swaps**: the best waiting offer replaces the worst extension-saved
offer outside the top, then the next pair, while the new one beats the old by the swap margin
(``beats``). So when a person's saves eat into the reserve, the extension stops adding and never
unsaves to win slots back.

The route is part of the ingest surface: the app-wide auth rule, strict validation, a size
limit, and the account fingerprint, all as in ``ingest.py``.
"""

from __future__ import annotations

import sqlite3
from dataclasses import dataclass
from datetime import UTC, datetime

from flask import Blueprint, jsonify

from coupon_clipper import ingest
from coupon_clipper.ingest import VENDOR, VENDOR_ID, Int, Invalid, List, Obj
from coupon_clipper.scoring import OfferScore, active_offers, parse_ts, score_offers

bp = Blueprint("save_plan", __name__, url_prefix="/api/v1")
ingest.share_refusals(bp)

# Stores whose saved offers have a cap. Every other store clips everything.
SAVE_PLAN_VENDORS = frozenset({"target"})

MAX_SLOTS = 1000
# The captured account holds 75; the saved list can never be longer than the cap.
MAX_SAVED = MAX_SLOTS
# 1,000 ids of up to 64 characters, quoted and comma separated, is about 67 KiB.
SAVE_PLAN_MAX_BYTES = 128 * ingest.KIB

# The swap margin (builder's call, v2 design section 6.3). A waiting offer replaces an
# extension-saved one in the same rank group only when it scores at least 25% more and at least
# 10 points more (a $3.00 or 25% coupon on a staple bought six times a year scores 100). Scores
# drift between runs as purchases come in (one more purchase adds 0.1 to an item's frequency,
# out of 1.0), and runs are hours apart, so without a margin two offers of nearly equal score
# could trade places run after run, each swap costing two paced requests to Target and changing
# the person's saved list for nothing. The 10 points keep a large ratio between two small scores
# (8 against 10, a few cents of savings) from counting. An offer in a better rank group (history
# matched over no history, anything over an offer that can no longer be used) always beats the
# old one, since those groups do not drift.
SWAP_MARGIN_RATIO = 1.25
SWAP_MARGIN_POINTS = 10.0

# Rank groups, best first.
MATCHED = 0
NO_HISTORY = 1
WORTHLESS = 2
UNUSABLE = 3

BODY = Obj(
    {
        "vendor": VENDOR,
        "slots": Int(0, MAX_SLOTS),
        "reserve": Int(0, MAX_SLOTS),
        "saved": List(VENDOR_ID, max_items=MAX_SAVED),
    }
)


@dataclass(frozen=True)
class Ranked:
    offer_id: str
    group: int
    points: float
    savings_cents: int
    expires: datetime
    saved: bool

    def key(self) -> tuple:
        return (self.group, -self.points, -self.savings_cents, self.expires, self.offer_id)


@dataclass(frozen=True)
class Plan:
    save: list[str]
    unsave: list[str]
    keep: list[str]


def beats(new: Ranked, old: Ranked) -> bool:
    """Whether ``new`` is enough better than ``old`` to swap it in (``SWAP_MARGIN_*``)."""
    if new.group != old.group:
        return new.group < old.group
    return (
        new.points >= old.points * SWAP_MARGIN_RATIO
        and new.points - old.points >= SWAP_MARGIN_POINTS
    )


def used_up(offer: sqlite3.Row) -> bool:
    limit, redeemed = offer["redemption_limit"], offer["redeemed_count"]
    return limit is not None and redeemed is not None and redeemed >= limit


def ended(offer: sqlite3.Row, now: datetime) -> bool:
    ends = parse_ts(offer["ends_at"])
    return offer["status"] == "expired" or (ends is not None and ends < now)


def last_ok_actions(conn: sqlite3.Connection, vendor: str) -> dict[str, str]:
    """Each offer's newest ok clip event's action (``clip`` or ``unclip``)."""
    actions: dict[str, str] = {}
    for row in conn.execute(
        "SELECT vendor_offer_id, action FROM clip_events WHERE vendor = ? AND result = 'ok'"
        " ORDER BY clipped_at, id",
        (vendor,),
    ):
        actions[row["vendor_offer_id"]] = row["action"]
    return actions


def is_extension_saved(offer: sqlite3.Row | None, last_action: str | None) -> bool:
    return (
        offer is not None
        and offer["saved_by"] == "extension"
        and last_action == "clip"
        and offer["no_resave_since"] is None
    )


def mark_removals(
    conn: sqlite3.Connection,
    offers: dict[str, sqlite3.Row],
    saved: set[str],
    actions: dict[str, str],
    now: datetime,
) -> list[str]:
    """Mark do-not-resave on every extension-saved offer a person removed. Returns their ids."""
    marked = [
        offer_id
        for offer_id, offer in offers.items()
        if offer_id not in saved
        and offer["no_resave_since"] is None
        and offer["status"] == "unclipped"
        and actions.get(offer_id) == "clip"
        and not ended(offer, now)
        and not used_up(offer)
    ]
    conn.executemany(
        "UPDATE offers SET no_resave_since = ? WHERE id = ?",
        [(ingest.stamp(now), offers[offer_id]["id"]) for offer_id in marked],
    )
    return marked


def _ranked(offer: sqlite3.Row, score: OfferScore | None, saved: bool) -> Ranked:
    expires = parse_ts(offer["ends_at"]) or datetime.max.replace(tzinfo=UTC)
    if score is None:
        return Ranked(offer["vendor_offer_id"], UNUSABLE, 0.0, 0, expires, saved)
    if score.matched and score.score > 0:
        group, points = MATCHED, score.score
    elif score.matched:
        group, points = WORTHLESS, score.value
    else:
        group, points = NO_HISTORY, score.value
    savings = score.savings_cents or 0
    return Ranked(offer["vendor_offer_id"], group, points, savings, expires, saved)


def make_plan(
    conn: sqlite3.Connection,
    vendor: str,
    slots: int,
    reserve: int,
    saved: list[str],
    now: datetime,
) -> Plan:
    """The plan for ``vendor``, inside the caller's write transaction (it writes the marks)."""
    saved_set = set(saved)
    offers = {
        row["vendor_offer_id"]: row
        for row in conn.execute("SELECT * FROM offers WHERE vendor = ?", (vendor,))
    }
    actions = last_ok_actions(conn, vendor)
    marked = set(mark_removals(conn, offers, saved_set, actions, now))

    mine = [
        offers[offer_id]
        for offer_id in saved
        if is_extension_saved(offers.get(offer_id), actions.get(offer_id))
    ]
    by_person = len(saved) - len(mine)
    budget = max(0, slots - by_person - reserve)

    usable = {
        row["vendor_offer_id"]: row
        for row in active_offers(conn, vendor, now)
        if row["clip_eligible"] and not used_up(row)
    }
    waiting = [
        row
        for offer_id, row in usable.items()
        if offer_id not in saved_set and row["no_resave_since"] is None and offer_id not in marked
    ]
    scores = score_offers(
        conn, vendor, now, [*waiting, *(r for r in mine if r["vendor_offer_id"] in usable)]
    )

    entries = [_ranked(row, scores[row["id"]], saved=False) for row in waiting]
    entries += [_ranked(row, scores.get(row["id"]), saved=True) for row in mine]
    ranking = sorted(entries, key=Ranked.key)
    top = ranking[:budget]
    in_top = {entry.offer_id for entry in top}

    # Free slots take the best waiting offers in the top.
    in_top_waiting = sum(1 for entry in top if not entry.saved)
    waiting_ranked = [entry for entry in ranking if not entry.saved]
    save = waiting_ranked[: min(max(0, budget - len(mine)), in_top_waiting)]
    # Swaps: the best offer still waiting for the worst extension save outside the top, pair by
    # pair, while the new one beats the old. One for one, so the count never grows past what
    # the account holds now, even when a person's saves have eaten into the reserve.
    outside = sorted(
        (entry for entry in ranking if entry.saved and entry.offer_id not in in_top),
        key=Ranked.key,
        reverse=True,
    )
    unsave: list[Ranked] = []
    for new, old in zip(waiting_ranked[len(save) :], outside, strict=False):
        if not beats(new, old):
            break
        save.append(new)
        unsave.append(old)

    dropped = {entry.offer_id for entry in unsave}
    return Plan(
        save=[entry.offer_id for entry in save],
        unsave=[entry.offer_id for entry in unsave],
        keep=[offer_id for offer_id in saved if offer_id not in dropped],
    )


def _repeated_ids(saved: list[str]) -> None:
    seen: set[str] = set()
    errors = ingest.Errors()
    for i, offer_id in enumerate(saved):
        if offer_id in seen:
            errors.add(f"saved[{i}]", "repeated in this request")
        seen.add(offer_id)
    if errors:
        raise Invalid(errors.items)


@bp.post("/save-plan")
def post_save_plan():
    body = ingest.read_body(BODY, SAVE_PLAN_MAX_BYTES)
    vendor, slots, reserve, saved = body["vendor"], body["slots"], body["reserve"], body["saved"]
    if reserve > slots:
        raise Invalid([{"field": "reserve", "message": "must be at most slots"}])
    _repeated_ids(saved)
    moment = ingest.now()
    with ingest.write_transaction() as conn:
        ingest.require_vendor(conn, vendor, "vendor")
        if vendor not in SAVE_PLAN_VENDORS:
            raise Invalid([{"field": "vendor", "message": "this store has no save plan"}])
        ingest.account_gate(conn, vendor)
        plan = make_plan(conn, vendor, slots, reserve, saved, moment)
    return jsonify(save=plan.save, unsave=plan.unsave, keep=plan.keep)
