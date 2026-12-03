"""Read API and status page (design sections 6.5 and 7).

* ``GET /api/v1/summary``: freshness, top deals, basket offers, and counts (``get_trip_summary``).
* ``GET /api/v1/deals``: ranked deals, filtered by text, department, or tier.
* ``GET /api/v1/clips``: clipped offers, clip failures, and runs in a window.
* ``GET /api/v1/products?q=``: "how often do I buy X".
* ``GET /``: the read-only status page.

Nothing here writes to the database. Auth is the app-wide hook in ``auth``.

**Stores** (v2 design section 6.4). Every route takes an optional ``vendor``:

* **None:** exactly the v1 answer, for Safeway. The live MCP sidecar sends no ``vendor`` and
  depends on this until it moves to ``vendor=all`` (v2 build step 8).
* **A store** (``safeway``, ``target``, ``lunardis``): that store, with every deal, offer,
  basket offer, product, clip event, and run tagged with ``vendor``. The summary adds the
  store's ``name``, ``account_label``, ``slots`` (Target), and more counts.
* **all:** every store with data (``store_vendors``), with a combined top-level
  ``freshness`` that is ok only when every store's is, warnings prefixed with the store.

**Freshness.** A good run is one with status ``ok`` or ``clip_errors`` (both synced data).
Data is stale when there has been no good run, or the last one ended more than
``STALE_AFTER_DAYS`` ago. Warnings are ordered so the most important comes first, and every
read response carries them so a caller never presents stale deals as current.
"""

from __future__ import annotations

import json
import sqlite3
from datetime import UTC, datetime, timedelta

from flask import Blueprint, jsonify, render_template, request

from coupon_clipper import db
from coupon_clipper.brands import stem, words
from coupon_clipper.profile import build_profile
from coupon_clipper.scoring import (
    TOP_MAX,
    TOP_MIN,
    TOP_MIN_SCORE,
    active_offers,
    find_basket_offers,
    find_deals,
    money,
    parse_ts,
    rank_deals,
    top_deals,
    utc_iso,
    with_vendor,
)

bp = Blueprint("read", __name__)

STALE_AFTER_DAYS = 7
GOOD_RUN_STATUSES = ("ok", "clip_errors")
# Matches the extension's stop rule (design section 5.4).
CLIP_FAILURE_WARN = 5
COUNTS_WINDOW_DAYS = 7
MAX_TEXT = 100
MAX_LIST = 500
STATUS_PAGE_RUNS = 10
STATUS_PAGE_DEALS = 10

# What a missing ``vendor`` means until the sidecar moves to ``vendor=all``.
DEFAULT_VENDOR = "safeway"
ALL_VENDORS = "all"
# Where the owner signs in again, for the signed-out warning.
SIGN_IN_SITES = {"safeway": "safeway.com", "target": "target.com", "lunardis": "appcard.com"}
# Stores whose saved offers are capped; their summary blocks carry ``slots``.
SLOT_VENDORS = frozenset({"target"})


class BadRequest(Exception):
    def __init__(self, message: str):
        super().__init__(message)
        self.message = message


@bp.errorhandler(BadRequest)
def _bad_request(exc: BadRequest):
    response = jsonify(error=exc.message)
    response.status_code = 400
    return response


# Query arguments ------------------------------------------------------------------------------


def _vendor_arg(conn: sqlite3.Connection) -> str | None:
    """The ``vendor`` argument: None when absent, ``all``, or a known vendor."""
    vendor = request.args.get("vendor")
    if vendor is None or vendor == ALL_VENDORS:
        return vendor
    if conn.execute("SELECT 1 FROM vendors WHERE vendor = ?", (vendor,)).fetchone() is None:
        raise BadRequest("unknown vendor")
    return vendor


def vendor_name(conn: sqlite3.Connection, vendor: str) -> str:
    row = conn.execute("SELECT name FROM vendors WHERE vendor = ?", (vendor,)).fetchone()
    return row["name"] if row else vendor


def store_vendors(conn: sqlite3.Connection) -> list[str]:
    """The stores ``vendor=all`` covers: every vendor with a run, receipt, or offer recorded,
    in the order the vendors were added (Safeway first). The extension only reports stores the
    owner enabled, so a store never set up does not make the answer stale. With no data at
    all, the default store, so the answer still says that nothing has run."""
    rows = conn.execute(
        "SELECT vendor FROM vendors v WHERE"
        " EXISTS (SELECT 1 FROM runs WHERE vendor = v.vendor)"
        " OR EXISTS (SELECT 1 FROM receipts WHERE vendor = v.vendor)"
        " OR EXISTS (SELECT 1 FROM offers WHERE vendor = v.vendor)"
        " ORDER BY v.rowid"
    ).fetchall()
    return [row["vendor"] for row in rows] or [DEFAULT_VENDOR]


def _int_arg(name: str, default: int, low: int, high: int) -> int:
    raw = request.args.get(name)
    if raw is None:
        return default
    if not raw.isdigit() or not low <= int(raw) <= high:
        raise BadRequest(f"{name} must be a whole number from {low} to {high}")
    return int(raw)


def _text_arg(name: str, *, required: bool = False) -> str | None:
    raw = request.args.get(name)
    value = raw.strip() if raw is not None else ""
    if not value:
        if required:
            raise BadRequest(f"{name} is required")
        return None
    if len(value) > MAX_TEXT:
        raise BadRequest(f"{name} must be at most {MAX_TEXT} characters")
    return value


def _query_stems(text: str | None) -> set[str]:
    return {stem(w) for w in words(text)}


def _matches(query: set[str], *fields: str | None) -> bool:
    haystack = {stem(w) for text in fields for w in words(text)}
    return query <= haystack


# Freshness and counts -------------------------------------------------------------------------


def _run_dict(row: sqlite3.Row | None) -> dict | None:
    if row is None:
        return None
    return {
        "machine": row["machine"],
        "started_at": row["started_at"],
        "ended_at": row["ended_at"],
        "status": row["status"],
    }


def clip_failure_streak(conn: sqlite3.Connection, vendor: str) -> tuple[int, sqlite3.Row | None]:
    """Consecutive failed clips, newest first, and the newest failure."""
    streak, newest = 0, None
    rows = conn.execute(
        "SELECT * FROM clip_events WHERE vendor = ? ORDER BY clipped_at DESC, id DESC LIMIT 1000",
        (vendor,),
    )
    for row in rows:
        if row["result"] == "ok":
            break
        streak += 1
        newest = newest or row
    return streak, newest


def freshness(conn: sqlite3.Connection, vendor: str, now: datetime) -> dict:
    last_run = conn.execute(
        "SELECT * FROM runs WHERE vendor = ? ORDER BY started_at DESC, id DESC LIMIT 1",
        (vendor,),
    ).fetchone()
    last_good = conn.execute(
        "SELECT * FROM runs WHERE vendor = ? AND status IN (?, ?)"
        " ORDER BY coalesce(ended_at, started_at) DESC, id DESC LIMIT 1",
        (vendor, *GOOD_RUN_STATUSES),
    ).fetchone()

    age_days = None
    if last_good is not None:
        finished = parse_ts(last_good["ended_at"] or last_good["started_at"])
        if finished is not None:
            age_days = round((now - finished).total_seconds() / 86400, 1)
    stale = age_days is None or age_days > STALE_AFTER_DAYS
    signed_out = last_run is not None and last_run["status"] == "signed_out"
    streak, last_error = clip_failure_streak(conn, vendor)

    warnings = []
    if last_good is None:
        warnings.append(
            "No good run has been reported yet, so offers and deals may be missing or out of date."
        )
    elif stale:
        when = (last_good["ended_at"] or last_good["started_at"])[:10]
        warnings.append(
            f"Data is stale: the last good run was {age_days:g} days ago "
            f"({when}, on {last_good['machine']}). Deals may have changed since."
        )
    name = vendor_name(conn, vendor)
    if signed_out:
        site = SIGN_IN_SITES.get(vendor, f"the {name} site")
        warnings.append(
            f"{name} signed the account out (run at {last_run['started_at']} on "
            f"{last_run['machine']}). Sign in to {site} in Chrome so runs can resume."
        )
    if streak >= CLIP_FAILURE_WARN:
        detail = last_error["error"] or f"HTTP {last_error['http_status']}"
        warnings.append(
            f"Clipping has failed {streak} times in a row (latest: {detail}). "
            f"{name} may be throttling or capping clips."
        )

    return {
        "ok": not warnings,
        "stale": stale,
        "stale_after_days": STALE_AFTER_DAYS,
        "last_good_run": _run_dict(last_good),
        "last_good_run_age_days": age_days,
        "last_run": _run_dict(last_run),
        "signed_out": signed_out,
        "clip_failure_streak": streak,
        "last_clip_error": None
        if last_error is None
        else {
            "vendor_offer_id": last_error["vendor_offer_id"],
            "clipped_at": last_error["clipped_at"],
            "http_status": last_error["http_status"],
            "error": last_error["error"],
        },
        "warnings": warnings,
    }


def counts(conn: sqlite3.Connection, vendor: str, now: datetime) -> dict:
    offers = active_offers(conn, vendor, now)
    since = utc_iso(now - timedelta(days=COUNTS_WINDOW_DAYS))
    this_week = conn.execute(
        "SELECT count(DISTINCT vendor_offer_id) FROM clip_events"
        " WHERE vendor = ? AND result = 'ok' AND action = 'clip' AND clipped_at >= ?",
        (vendor, since),
    ).fetchone()[0]
    return {
        "clipped_this_week": this_week,
        "clipped_total": sum(1 for o in offers if o["status"] == "clipped"),
        "offers_available": len(offers),
    }


def summary(conn: sqlite3.Connection, vendor: str, now: datetime) -> tuple[dict, list[dict]]:
    """The trip summary, and every ranked deal it picked its top deals from."""
    profile = build_profile(conn, vendor, now.date())
    fresh = freshness(conn, vendor, now)
    good = fresh["last_good_run"]
    deals = find_deals(conn, vendor, now, profile)
    data = {
        "vendor": vendor,
        "generated_at": utc_iso(now),
        "as_of": (good["ended_at"] or good["started_at"]) if good else None,
        "freshness": fresh,
        "top_deals": top_deals(deals),
        "basket_offers": find_basket_offers(conn, vendor, now, profile),
        "counts": counts(conn, vendor, now),
    }
    return data, deals


def _latest_run_value(conn: sqlite3.Connection, vendor: str, *columns: str) -> sqlite3.Row | None:
    """The newest run that reported ``columns[0]``, with those columns."""
    return conn.execute(
        f"SELECT {', '.join(columns)} FROM runs WHERE vendor = ? AND {columns[0]} IS NOT NULL"  # noqa: S608
        " ORDER BY started_at DESC, id DESC LIMIT 1",
        (vendor,),
    ).fetchone()


def store_block(conn: sqlite3.Connection, vendor: str, now: datetime) -> tuple[dict, list[dict]]:
    """One store's summary block, tagged, and every ranked deal (tagged) it picked from.

    Keys: ``vendor``, ``name``, ``account_label`` (the owner's label from the newest run that
    sent one, or null), ``as_of``, ``freshness``, ``top_deals``, ``basket_offers``, ``counts``
    (v1's plus ``not_clip_eligible``: current offers the extension will not clip), and, for a
    store in ``SLOT_VENDORS``, ``slots`` ``{"filled", "total"}`` from the newest run that
    reported capacity, or null.
    """
    data, deals = summary(conn, vendor, now)
    label = _latest_run_value(conn, vendor, "account_label")
    offers = active_offers(conn, vendor, now)
    block = {
        "vendor": vendor,
        "name": vendor_name(conn, vendor),
        "account_label": label["account_label"] if label else None,
        "as_of": data["as_of"],
        "freshness": data["freshness"],
        "top_deals": [with_vendor(d, vendor) for d in data["top_deals"]],
        "basket_offers": [with_vendor(b, vendor) for b in data["basket_offers"]],
        "counts": {
            **data["counts"],
            "not_clip_eligible": sum(1 for o in offers if not o["clip_eligible"]),
        },
    }
    if vendor in SLOT_VENDORS:
        slots = _latest_run_value(conn, vendor, "capacity_slots", "capacity_filled")
        block["slots"] = (
            {"filled": slots["capacity_filled"], "total": slots["capacity_slots"]}
            if slots
            else None
        )
    return block, [with_vendor(d, vendor) for d in deals]


def combined_freshness(conn: sqlite3.Connection, vendors: list[str], now: datetime) -> dict:
    """Freshness over several stores: ok only when every store's is, stale when any store's
    is, and each warning prefixed with the store it is about. ``stores`` lists each one."""
    per_store = [(vendor, freshness(conn, vendor, now)) for vendor in vendors]
    return {
        "ok": all(f["ok"] for _v, f in per_store),
        "stale": any(f["stale"] for _v, f in per_store),
        "stale_after_days": STALE_AFTER_DAYS,
        "warnings": [
            f"{vendor_name(conn, v)}: {warning}" for v, f in per_store for warning in f["warnings"]
        ],
        "stores": [{"vendor": v, "ok": f["ok"], "stale": f["stale"]} for v, f in per_store],
    }


def top_across(deals: list[dict]) -> list[dict]:
    """The overall top deals from several stores' ranked, tagged deals (the same 2 to 5 rule
    as one store's ``top_deals``)."""
    ranked = rank_deals(deals)
    strong = [d for d in ranked if d["score"] >= TOP_MIN_SCORE][:TOP_MAX]
    return strong if len(strong) >= TOP_MIN else ranked[:TOP_MIN]


def _now() -> datetime:
    return datetime.now(UTC)


# Routes ---------------------------------------------------------------------------------------


@bp.get("/api/v1/summary")
def get_summary():
    conn = db.get_db()
    vendor = _vendor_arg(conn)
    now = _now()
    if vendor is None:
        data, _deals = summary(conn, DEFAULT_VENDOR, now)
        return jsonify(data)
    if vendor != ALL_VENDORS:
        block, _deals = store_block(conn, vendor, now)
        return jsonify({"vendor": vendor, "generated_at": utc_iso(now), **block})
    vendors = store_vendors(conn)
    blocks, deals = [], []
    for v in vendors:
        block, store_deals = store_block(conn, v, now)
        blocks.append(block)
        deals.extend(store_deals)
    return jsonify(
        vendor=ALL_VENDORS,
        generated_at=utc_iso(now),
        freshness=combined_freshness(conn, vendors, now),
        top_deals=top_across(deals),
        stores=blocks,
    )


@bp.get("/api/v1/deals")
def get_deals():
    conn = db.get_db()
    vendor = _vendor_arg(conn)
    query = _query_stems(_text_arg("q"))
    department = _text_arg("department")
    tier = _text_arg("tier")
    if tier is not None and tier not in ("product", "brand", "department"):
        raise BadRequest("tier must be product, brand, or department")
    limit = _int_arg("limit", 20, 1, 100)
    now = _now()

    if vendor is None:
        # v1: Safeway, untagged.
        deals = find_deals(conn, DEFAULT_VENDOR, now)
        fresh = freshness(conn, DEFAULT_VENDOR, now)
    else:
        vendors = store_vendors(conn) if vendor == ALL_VENDORS else [vendor]
        deals = rank_deals([with_vendor(d, v) for v in vendors for d in find_deals(conn, v, now)])
        fresh = (
            combined_freshness(conn, vendors, now)
            if vendor == ALL_VENDORS
            else freshness(conn, vendor, now)
        )
    if query:
        deals = [
            d
            for d in deals
            if _matches(
                query,
                d["product"]["name"] if d["product"] else None,
                d["brand"],
                d["department"],
                *(f"{o['name'] or ''} {o['value_text'] or ''}" for o in d["offers"]),
            )
        ]
    if department:
        deals = [d for d in deals if (d["department"] or "").lower() == department.lower()]
    if tier:
        deals = [d for d in deals if d["tier"] == tier]
    return jsonify(
        vendor=vendor or DEFAULT_VENDOR,
        generated_at=utc_iso(now),
        freshness=fresh,
        total=len(deals),
        deals=deals[:limit],
    )


@bp.get("/api/v1/clips")
def get_clips():
    conn = db.get_db()
    vendor = _vendor_arg(conn)
    days = _int_arg("days", 7, 1, 90)
    now = _now()
    since = utc_iso(now - timedelta(days=days))
    if vendor is None:
        return jsonify(_v1_clips(conn, DEFAULT_VENDOR, days, since))
    vendors = store_vendors(conn) if vendor == ALL_VENDORS else [vendor]
    listed = json.dumps(vendors)

    events = conn.execute(
        "SELECT e.*, o.name AS offer_name, o.value_text FROM clip_events e"
        " LEFT JOIN offers o ON o.id = e.offer_id"
        " WHERE e.vendor IN (SELECT value FROM json_each(?)) AND e.clipped_at >= ?"
        " ORDER BY e.clipped_at DESC, e.id DESC",
        (listed, since),
    ).fetchall()
    clipped = [e for e in events if e["result"] == "ok" and e["action"] == "clip"]
    unclipped = [e for e in events if e["result"] == "ok" and e["action"] == "unclip"]
    failed = [e for e in events if e["result"] == "error"]
    runs = conn.execute(
        "SELECT * FROM runs WHERE vendor IN (SELECT value FROM json_each(?))"
        " AND started_at >= ? ORDER BY started_at DESC, id DESC",
        (listed, since),
    ).fetchall()
    streaks = {v: clip_failure_streak(conn, v)[0] for v in vendors}

    def event(row: sqlite3.Row) -> dict:
        return {"vendor": row["vendor"], "action": row["action"], **_event_dict(row)}

    return jsonify(
        vendor=vendor,
        days=days,
        since=since,
        counts={
            "clipped": len(clipped),
            "unclipped": len(unclipped),
            "failed": len(failed),
            "runs": len(runs),
        },
        failure_streak=max(streaks.values()),
        failure_streaks=streaks,
        clipped=[event(e) for e in clipped[:MAX_LIST]],
        unclipped=[event(e) for e in unclipped[:MAX_LIST]],
        failures=[event(e) for e in failed[:MAX_LIST]],
        runs=[
            {
                "vendor": r["vendor"],
                **_run_record(r),
                "account_label": r["account_label"],
                "capacity_slots": r["capacity_slots"],
                "capacity_filled": r["capacity_filled"],
            }
            for r in runs[:MAX_LIST]
        ],
        truncated=max(len(clipped), len(unclipped), len(failed), len(runs)) > MAX_LIST,
    )


def _event_dict(row: sqlite3.Row) -> dict:
    item = {
        "vendor_offer_id": row["vendor_offer_id"],
        "name": row["offer_name"],
        "value_text": row["value_text"],
        "clipped_at": row["clipped_at"],
        "machine": row["machine"],
    }
    if row["result"] == "error":
        item.update(http_status=row["http_status"], error=row["error"])
    return item


def _run_record(r: sqlite3.Row) -> dict:
    return {
        **_run_dict(r),
        "extension_version": r["extension_version"],
        "receipts_new": r["receipts_new"],
        "offers_seen": r["offers_seen"],
        "offers_clipped": r["offers_clipped"],
        "clip_failures": r["clip_failures"],
        "prices_observed": r["prices_observed"],
    }


def _v1_clips(conn: sqlite3.Connection, vendor: str, days: int, since: str) -> dict:
    """The v1 answer, unchanged, for a request with no ``vendor``."""
    events = conn.execute(
        "SELECT e.*, o.name AS offer_name, o.value_text FROM clip_events e"
        " LEFT JOIN offers o ON o.id = e.offer_id"
        " WHERE e.vendor = ? AND e.clipped_at >= ?"
        " ORDER BY e.clipped_at DESC, e.id DESC",
        (vendor, since),
    ).fetchall()
    clipped = [e for e in events if e["result"] == "ok"]
    failed = [e for e in events if e["result"] == "error"]
    runs = conn.execute(
        "SELECT * FROM runs WHERE vendor = ? AND started_at >= ? ORDER BY started_at DESC, id DESC",
        (vendor, since),
    ).fetchall()
    streak, _newest = clip_failure_streak(conn, vendor)
    return {
        "vendor": vendor,
        "days": days,
        "since": since,
        "counts": {"clipped": len(clipped), "failed": len(failed), "runs": len(runs)},
        "failure_streak": streak,
        "clipped": [_event_dict(e) for e in clipped[:MAX_LIST]],
        "failures": [_event_dict(e) for e in failed[:MAX_LIST]],
        "runs": [_run_record(r) for r in runs[:MAX_LIST]],
        "truncated": max(len(clipped), len(failed), len(runs)) > MAX_LIST,
    }


@bp.get("/api/v1/products")
def get_products():
    conn = db.get_db()
    vendor = _vendor_arg(conn)
    text = _text_arg("q", required=True)
    limit = _int_arg("limit", 20, 1, 100)
    query = _query_stems(text)
    if not query:
        raise BadRequest("q must contain a letter or digit")
    today = _now().date()
    if vendor is None:
        profile = build_profile(conn, DEFAULT_VENDOR, today)
        found = [
            p for p in profile.products.values() if _matches(query, p.name, p.brand, p.department)
        ]
        found.sort(key=lambda p: (-p.times_bought, -p.times_bought_all, p.name, p.id))
        return jsonify(
            vendor=DEFAULT_VENDOR,
            query=text,
            total=len(found),
            products=[p.as_dict() for p in found[:limit]],
        )
    vendors = store_vendors(conn) if vendor == ALL_VENDORS else [vendor]
    tagged = []
    for v in vendors:
        profile = build_profile(conn, v, today)
        tagged.extend(
            (v, p)
            for p in profile.products.values()
            if _matches(query, p.name, p.brand, p.department)
        )
    tagged.sort(
        key=lambda vp: (-vp[1].times_bought, -vp[1].times_bought_all, vp[1].name, vp[0], vp[1].id)
    )
    return jsonify(
        vendor=vendor,
        query=text,
        total=len(tagged),
        products=[{"vendor": v, **p.as_dict()} for v, p in tagged[:limit]],
    )


@bp.get("/")
def status_page():
    conn = db.get_db()
    vendor = _vendor_arg(conn)
    now = _now()
    vendors = store_vendors(conn) if vendor in (None, ALL_VENDORS) else [vendor]
    sections = []
    for v in vendors:
        block, deals = store_block(conn, v, now)
        runs = conn.execute(
            "SELECT * FROM runs WHERE vendor = ? ORDER BY started_at DESC, id DESC LIMIT ?",
            (v, STATUS_PAGE_RUNS),
        ).fetchall()
        sections.append({"s": block, "deals": deals[:STATUS_PAGE_DEALS], "runs": runs})
    return render_template("status.html", generated_at=utc_iso(now), sections=sections, money=money)
