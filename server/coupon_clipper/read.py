"""Read API and status page (design sections 6.5 and 7).

* ``GET /api/v1/summary``: freshness, top deals, basket offers, and counts (``get_trip_summary``).
* ``GET /api/v1/deals``: ranked deals, filtered by text, department, or tier.
* ``GET /api/v1/clips``: clipped offers, clip failures, and runs in a window.
* ``GET /api/v1/products?q=``: "how often do I buy X".
* ``GET /``: the read-only status page.

Nothing here writes to the database. Auth is the app-wide hook in ``auth``.

**Freshness.** A good run is one with status ``ok`` or ``clip_errors`` (both synced data).
Data is stale when there has been no good run, or the last one ended more than
``STALE_AFTER_DAYS`` ago. Warnings are ordered so the most important comes first, and every
read response carries them so a caller never presents stale deals as current.
"""

from __future__ import annotations

import sqlite3
from datetime import UTC, datetime, timedelta

from flask import Blueprint, jsonify, render_template, request

from coupon_clipper import db
from coupon_clipper.brands import stem, words
from coupon_clipper.profile import build_profile
from coupon_clipper.scoring import (
    active_offers,
    find_basket_offers,
    find_deals,
    money,
    parse_ts,
    top_deals,
    utc_iso,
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


def _vendor(conn: sqlite3.Connection) -> str:
    vendor = request.args.get("vendor", "safeway")
    if conn.execute("SELECT 1 FROM vendors WHERE vendor = ?", (vendor,)).fetchone() is None:
        raise BadRequest("unknown vendor")
    return vendor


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
    if signed_out:
        warnings.append(
            f"Safeway signed the account out (run at {last_run['started_at']} on "
            f"{last_run['machine']}). Sign in to safeway.com in Chrome so runs can resume."
        )
    if streak >= CLIP_FAILURE_WARN:
        detail = last_error["error"] or f"HTTP {last_error['http_status']}"
        warnings.append(
            f"Clipping has failed {streak} times in a row (latest: {detail}). "
            "Safeway may be throttling or capping clips."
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
        " WHERE vendor = ? AND result = 'ok' AND clipped_at >= ?",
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


def _now() -> datetime:
    return datetime.now(UTC)


# Routes ---------------------------------------------------------------------------------------


@bp.get("/api/v1/summary")
def get_summary():
    conn = db.get_db()
    data, _deals = summary(conn, _vendor(conn), _now())
    return jsonify(data)


@bp.get("/api/v1/deals")
def get_deals():
    conn = db.get_db()
    vendor = _vendor(conn)
    query = _query_stems(_text_arg("q"))
    department = _text_arg("department")
    tier = _text_arg("tier")
    if tier is not None and tier not in ("product", "brand", "department"):
        raise BadRequest("tier must be product, brand, or department")
    limit = _int_arg("limit", 20, 1, 100)
    now = _now()

    deals = find_deals(conn, vendor, now)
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
        vendor=vendor,
        generated_at=utc_iso(now),
        freshness=freshness(conn, vendor, now),
        total=len(deals),
        deals=deals[:limit],
    )


@bp.get("/api/v1/clips")
def get_clips():
    conn = db.get_db()
    vendor = _vendor(conn)
    days = _int_arg("days", 7, 1, 90)
    now = _now()
    since = utc_iso(now - timedelta(days=days))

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

    def event(row: sqlite3.Row) -> dict:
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

    return jsonify(
        vendor=vendor,
        days=days,
        since=since,
        counts={"clipped": len(clipped), "failed": len(failed), "runs": len(runs)},
        failure_streak=streak,
        clipped=[event(e) for e in clipped[:MAX_LIST]],
        failures=[event(e) for e in failed[:MAX_LIST]],
        runs=[
            {
                **_run_dict(r),
                "extension_version": r["extension_version"],
                "receipts_new": r["receipts_new"],
                "offers_seen": r["offers_seen"],
                "offers_clipped": r["offers_clipped"],
                "clip_failures": r["clip_failures"],
                "prices_observed": r["prices_observed"],
            }
            for r in runs[:MAX_LIST]
        ],
        truncated=max(len(clipped), len(failed), len(runs)) > MAX_LIST,
    )


@bp.get("/api/v1/products")
def get_products():
    conn = db.get_db()
    vendor = _vendor(conn)
    text = _text_arg("q", required=True)
    limit = _int_arg("limit", 20, 1, 100)
    query = _query_stems(text)
    if not query:
        raise BadRequest("q must contain a letter or digit")
    profile = build_profile(conn, vendor, _now().date())
    found = [p for p in profile.products.values() if _matches(query, p.name, p.brand, p.department)]
    found.sort(key=lambda p: (-p.times_bought, -p.times_bought_all, p.name, p.id))
    return jsonify(
        vendor=vendor,
        query=text,
        total=len(found),
        products=[p.as_dict() for p in found[:limit]],
    )


@bp.get("/")
def status_page():
    conn = db.get_db()
    vendor = _vendor(conn)
    now = _now()
    data, deals = summary(conn, vendor, now)
    runs = conn.execute(
        "SELECT * FROM runs WHERE vendor = ? ORDER BY started_at DESC, id DESC LIMIT ?",
        (vendor, STATUS_PAGE_RUNS),
    ).fetchall()
    return render_template(
        "status.html", s=data, deals=deals[:STATUS_PAGE_DEALS], runs=runs, money=money
    )
