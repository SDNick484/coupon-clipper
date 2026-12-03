"""The ingest half of the HTTP API (design sections 5.4 and 6.5), used by the extension.

This surface is reachable through the tunnel, so every body is checked before anything is
written:

* The body must be ``application/json``, at most the route's size limit, valid UTF-8 JSON with
  no repeated keys and no ``NaN`` or ``Infinity``, and an object at the top.
* Every object is checked field by field: types (a bool is never an int), required fields,
  enum values, string lengths and patterns, number ranges, and list lengths. Unknown fields
  and unknown query parameters are refused.
* A request is validated in full before the write starts, and each write is one
  ``BEGIN IMMEDIATE`` transaction, so a bad request changes nothing.

Receipts, offers, clip events, prices, and run records are de-duplicated by vendor ID (or by
their natural key), so a re-post or two overlapping runs are safe. Auth is the app-wide rule
in ``auth.py``; nothing here relaxes it.

Every route that names a vendor also applies the account fingerprint (``fingerprint.py``): a
request carrying ``X-Account-Fingerprint`` pins the vendor's account or must match the pin,
or it is refused with 409 ``account_mismatch`` before anything is written.

Tests replace ``now`` to move the clock.
"""

from __future__ import annotations

import json
import math
import re
import sqlite3
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import UTC, date, datetime, timedelta
from typing import Any

from flask import Blueprint, jsonify, request
from werkzeug.exceptions import RequestEntityTooLarge

from coupon_clipper import db, fingerprint
from coupon_clipper.csv_import import ITEM_NAME_NOT_FOUND, upsert_product, upsert_store
from coupon_clipper.offer_prices import derive_price_observations

bp = Blueprint("ingest", __name__, url_prefix="/api/v1")

KIB = 1024
MIB = 1024 * KIB

# Per-route body limits, under the app-wide 4 MiB ceiling.
RECEIPTS_MAX_BYTES = 2 * MIB
OFFERS_MAX_BYTES = 2 * MIB
CLIP_EVENTS_MAX_BYTES = 1 * MIB
PRICES_MAX_BYTES = 1 * MIB
RUNS_MAX_BYTES = 64 * KIB
LEASE_MAX_BYTES = 4 * KIB

MAX_RECEIPTS = 100
MAX_LINE_ITEMS = 500
MAX_DISCOUNTS = 20
MAX_OFFERS = 5000
# Qualifying UPCs on one offer (AppCard's upcList).
MAX_OFFER_UPCS = 1000
# The extension's offline queue holds at most 2,000 events (design section 5.4).
MAX_CLIP_EVENTS = 2000
MAX_PRICES = 2000
MAX_RUN_ERRORS = 100
# The owner's own label for a store's account, for example "Target (Circle account)".
MAX_ACCOUNT_LABEL = 60

LEASE_DURATION = timedelta(minutes=30)
# Price targets: products bought in this many months (design section 5.4, step 5).
PRICE_TARGET_MONTHS = 12

# Offer programs the extension clips (design section 5.4, step 4; v2 section 5.1). Everything
# else is recorded with clip_eligible = 0. Target's programs are its "Coupon:" and "Bonus:"
# offers; an auto-applied one needs no save, so it is never eligible.
CLIP_ALLOWLIST: dict[str, frozenset[str]] = {
    "safeway": frozenset({"SC", "MF", "PD"}),
    "target": frozenset({"circle_coupon", "circle_bonus"}),
    "lunardis": frozenset({"appcard"}),
}
# Vendors whose offers must also carry an allowed program_type (AppCard's offerType). A type
# not listed fails safe: recorded, never clipped. Widen it here, by a reviewed change, once a
# type is known not to spend points.
CLIP_ALLOWLIST_TYPES: dict[str, frozenset[str]] = {
    "lunardis": frozenset({"buy_x_get_y_at_z_dollars_off_trig_list"}),
}

# Validation errors listed in one response, at most.
MAX_ERROR_DETAILS = 20

# Money as integer cents, within +/- $100,000.
MAX_CENTS = 10_000_000


def now() -> datetime:
    """The current UTC time. Tests replace this."""
    return datetime.now(UTC)


def stamp(moment: datetime) -> str:
    """UTC ISO 8601 with a Z suffix, to the second (the format every server timestamp uses)."""
    return moment.astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


def parse_stamp(value: str) -> datetime:
    return datetime.strptime(value, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=UTC)


# Validation ---------------------------------------------------------------------------------


class Invalid(Exception):
    """The request is not acceptable. ``details`` lists what is wrong, field by field."""

    def __init__(self, details: list[dict[str, str]], status: int = 400, error: str = ""):
        super().__init__(error or "invalid request")
        self.details = details
        self.status = status
        self.error = error or "invalid request"


class Errors:
    def __init__(self) -> None:
        self.items: list[dict[str, str]] = []

    def add(self, path: str, message: str) -> None:
        if len(self.items) < MAX_ERROR_DETAILS:
            self.items.append({"field": path, "message": message})

    def __bool__(self) -> bool:
        return bool(self.items)


_MISSING = object()

# Control characters other than tab, newline, and carriage return.
_CONTROL = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")


class Spec:
    """Checks one value. ``check`` returns the cleaned value, or records errors."""

    def check(self, value: Any, path: str, errors: Errors) -> Any:
        raise NotImplementedError


class Str(Spec):
    def __init__(
        self,
        max_len: int,
        *,
        min_len: int = 1,
        pattern: str | None = None,
        choices: tuple[str, ...] | None = None,
        multiline: bool = False,
    ):
        self.max_len = max_len
        self.min_len = min_len
        self.pattern = re.compile(pattern) if pattern else None
        self.choices = choices
        self.multiline = multiline

    def check(self, value: Any, path: str, errors: Errors) -> Any:
        if not isinstance(value, str):
            errors.add(path, "must be a string")
            return None
        if self.choices is not None:
            if value not in self.choices:
                errors.add(path, f"must be one of: {', '.join(self.choices)}")
            return value
        if len(value.strip()) < self.min_len:
            errors.add(path, "must not be empty" if self.min_len == 1 else "too short")
        elif len(value) > self.max_len:
            errors.add(path, f"must be at most {self.max_len} characters")
        elif self.pattern is not None and not self.pattern.fullmatch(value):
            errors.add(path, "has characters or a format that is not allowed")
        elif _CONTROL.search(value) or (not self.multiline and ("\n" in value or "\r" in value)):
            errors.add(path, "must not contain control characters")
        return value


class Int(Spec):
    def __init__(self, minimum: int, maximum: int):
        self.minimum = minimum
        self.maximum = maximum

    def check(self, value: Any, path: str, errors: Errors) -> Any:
        if isinstance(value, bool) or not isinstance(value, int):
            errors.add(path, "must be a whole number")
        elif not self.minimum <= value <= self.maximum:
            errors.add(path, f"must be from {self.minimum} to {self.maximum}")
        return value


class Num(Spec):
    def __init__(self, minimum: float, maximum: float):
        self.minimum = minimum
        self.maximum = maximum

    def check(self, value: Any, path: str, errors: Errors) -> Any:
        if isinstance(value, bool) or not isinstance(value, int | float):
            errors.add(path, "must be a number")
        elif not math.isfinite(value) or not self.minimum <= value <= self.maximum:
            errors.add(path, f"must be from {self.minimum:g} to {self.maximum:g}")
        return value


class Bool(Spec):
    def check(self, value: Any, path: str, errors: Errors) -> Any:
        if not isinstance(value, bool):
            errors.add(path, "must be true or false")
        return value


class Date(Spec):
    """``YYYY-MM-DD``, a real calendar date."""

    def check(self, value: Any, path: str, errors: Errors) -> Any:
        if not isinstance(value, str) or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", value):
            errors.add(path, "must be a YYYY-MM-DD date")
            return value
        try:
            date.fromisoformat(value)
        except ValueError:
            errors.add(path, "must be a real date")
        return value


class Time(Spec):
    """24-hour ``HH:MM``."""

    def check(self, value: Any, path: str, errors: Errors) -> Any:
        if not isinstance(value, str) or not re.fullmatch(r"([01]\d|2[0-3]):[0-5]\d", value):
            errors.add(path, "must be a 24-hour HH:MM time")
        return value


_TIMESTAMP = re.compile(r"(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.\d{1,6})?Z")


class Timestamp(Spec):
    """UTC ISO 8601 ending in Z, with optional fractional seconds (as ``toISOString()``
    writes). Stored to the second."""

    def check(self, value: Any, path: str, errors: Errors) -> Any:
        match = _TIMESTAMP.fullmatch(value) if isinstance(value, str) else None
        if not match:
            errors.add(path, "must be a UTC timestamp like 2026-01-02T03:04:05Z")
            return value
        try:
            parse_stamp(match.group(1) + "Z")
        except ValueError:
            errors.add(path, "must be a real date and time")
            return value
        return match.group(1) + "Z"


class List(Spec):
    def __init__(self, item: Spec, *, max_items: int, min_items: int = 0):
        self.item = item
        self.max_items = max_items
        self.min_items = min_items

    def check(self, value: Any, path: str, errors: Errors) -> Any:
        if not isinstance(value, list):
            errors.add(path, "must be a list")
            return []
        if len(value) > self.max_items:
            errors.add(path, f"must have at most {self.max_items} entries")
            return []
        if len(value) < self.min_items:
            errors.add(path, f"must have at least {self.min_items} entries")
            return []
        return [self.item.check(v, f"{path}[{i}]", errors) for i, v in enumerate(value)]


class Obj(Spec):
    """An object with known fields. Optional fields may be absent or null (cleaned to None);
    required fields must be present and not null. Unknown fields are refused."""

    def __init__(self, required: dict[str, Spec], optional: dict[str, Spec] | None = None):
        self.required = required
        self.optional = optional or {}

    def check(self, value: Any, path: str, errors: Errors) -> Any:
        if not isinstance(value, dict):
            errors.add(path, "must be an object")
            return {}
        prefix = "" if path == "body" else f"{path}."
        for key in value:
            if key not in self.required and key not in self.optional:
                errors.add(f"{prefix}{key}", "unknown field")
        cleaned: dict[str, Any] = {}
        for key, spec in self.required.items():
            item = value.get(key, _MISSING)
            if item is _MISSING or item is None:
                errors.add(f"{prefix}{key}", "required")
                cleaned[key] = None
            else:
                cleaned[key] = spec.check(item, f"{prefix}{key}", errors)
        for key, spec in self.optional.items():
            item = value.get(key)
            cleaned[key] = None if item is None else spec.check(item, f"{prefix}{key}", errors)
        return cleaned


def _no_repeated_keys(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    result: dict[str, Any] = {}
    for key, value in pairs:
        if key in result:
            raise ValueError(f"repeated key {key!r}")
        result[key] = value
    return result


def _no_constants(name: str) -> Any:
    raise ValueError(f"{name} is not allowed")


def read_body(spec: Obj, max_bytes: int) -> dict[str, Any]:
    """The request's JSON body, checked against ``spec``. Raises ``Invalid``."""
    check_query({})
    if request.mimetype != "application/json":
        raise Invalid([], 415, "Content-Type must be application/json")
    # Set before the body is first read; werkzeug refuses a longer body with 413, whether or
    # not it declares a Content-Length.
    request.max_content_length = max_bytes
    raw = request.get_data(cache=False)
    try:
        body = json.loads(
            raw.decode("utf-8"),
            object_pairs_hook=_no_repeated_keys,
            parse_constant=_no_constants,
        )
    except (UnicodeDecodeError, ValueError, RecursionError):
        raise Invalid([], 400, "body is not valid JSON") from None
    errors = Errors()
    cleaned = spec.check(body, "body", errors)
    if errors:
        raise Invalid(errors.items)
    return cleaned


def check_query(specs: dict[str, Spec]) -> dict[str, Any]:
    """The query string's parameters, all required, each given once. Others are refused."""
    errors = Errors()
    for key in request.args:
        if key not in specs:
            errors.add(f"query.{key}", "unknown parameter")
    cleaned: dict[str, Any] = {}
    for key, spec in specs.items():
        values = request.args.getlist(key)
        if not values:
            errors.add(f"query.{key}", "required")
        elif len(values) > 1:
            errors.add(f"query.{key}", "given more than once")
        else:
            cleaned[key] = spec.check(values[0], f"query.{key}", errors)
    if errors:
        raise Invalid(errors.items)
    return cleaned


# Field specs shared by several routes ---------------------------------------------------------

VENDOR = Str(32, pattern=r"[a-z][a-z0-9_]*")
# A vendor's own identifier: receipt, offer, store, UPC, BPN.
VENDOR_ID = Str(64, pattern=r"[A-Za-z0-9._:-]+")
# A machine label from the extension's options, for example "laptop".
MACHINE = Str(64, pattern=r"[A-Za-z0-9._-](?:[A-Za-z0-9 ._-]*[A-Za-z0-9._-])?")
# A vendor's program or type code, for example "SC", "ITEM_DISCOUNT", "DELI CHICKEN".
CODE = Str(64, pattern=r"[A-Za-z0-9][A-Za-z0-9 _./&-]*")
CENTS = Int(-MAX_CENTS, MAX_CENTS)
PRICE_CENTS = Int(0, MAX_CENTS)
COUNT = Int(0, 1_000_000)
HTTP_STATUS = Int(100, 599)


def require_vendor(conn: sqlite3.Connection, vendor: str, path: str) -> None:
    if conn.execute("SELECT 1 FROM vendors WHERE vendor = ?", (vendor,)).fetchone() is None:
        raise Invalid([{"field": path, "message": "unknown vendor"}])


def fingerprint_header() -> str | None:
    """The request's ``X-Account-Fingerprint``, checked, or None when it is absent."""
    values = request.headers.getlist(fingerprint.HEADER)
    if not values:
        return None
    path = f"header.{fingerprint.HEADER}"
    if len(values) > 1:
        raise Invalid([{"field": path, "message": "given more than once"}])
    if not fingerprint.DIGEST.fullmatch(values[0]):
        raise Invalid([{"field": path, "message": "must be 64 lowercase hex digits"}])
    return values[0]


def account_gate(conn: sqlite3.Connection, vendor: str) -> None:
    """Pin or check the account fingerprint inside the route's write transaction."""
    fingerprint.check(conn, vendor, fingerprint_header())


def gated_read(vendor: str, path: str) -> sqlite3.Connection:
    """For the GET routes: check the vendor and, when the header is present, the account."""
    conn = db.get_db()
    require_vendor(conn, vendor, path)
    if fingerprint_header() is not None:
        with write_transaction() as conn:
            account_gate(conn, vendor)
    return conn


@contextmanager
def write_transaction() -> Iterator[sqlite3.Connection]:
    """One ``BEGIN IMMEDIATE`` transaction on the request's connection."""
    conn = db.get_db()
    if conn.in_transaction:
        conn.rollback()
    conn.execute("BEGIN IMMEDIATE")
    try:
        yield conn
        conn.commit()
    except BaseException:
        conn.rollback()
        raise


@bp.errorhandler(Invalid)
def _invalid(exc: Invalid):
    body: dict[str, Any] = {"error": exc.error}
    if exc.details:
        body["details"] = exc.details
    response = jsonify(body)
    response.status_code = exc.status
    return response


@bp.errorhandler(fingerprint.AccountMismatch)
def _account_mismatch(exc: fingerprint.AccountMismatch):
    response = jsonify(error="account_mismatch", vendor=exc.vendor)
    response.status_code = 409
    return response


@bp.errorhandler(RequestEntityTooLarge)
def _too_large(_exc: RequestEntityTooLarge):
    response = jsonify(error="request body too large", limit_bytes=request.max_content_length)
    response.status_code = 413
    return response


def share_refusals(blueprint: Blueprint) -> None:
    """Answer ``blueprint``'s refusals as the ingest routes do: for another blueprint that is
    part of the ingest surface (the save plan)."""
    blueprint.register_error_handler(Invalid, _invalid)
    blueprint.register_error_handler(fingerprint.AccountMismatch, _account_mismatch)
    blueprint.register_error_handler(RequestEntityTooLarge, _too_large)


# Known receipts -----------------------------------------------------------------------------


@bp.get("/known-receipts")
def known_receipts():
    vendor = check_query({"vendor": VENDOR})["vendor"]
    conn = gated_read(vendor, "query.vendor")
    rows = conn.execute(
        "SELECT vendor_receipt_id FROM receipts WHERE vendor = ? ORDER BY vendor_receipt_id",
        (vendor,),
    )
    return jsonify(vendor=vendor, receipt_ids=[row[0] for row in rows])


# Account fingerprint salt -------------------------------------------------------------------


@bp.get("/fingerprint-salt")
def fingerprint_salt():
    """The vendor's salt, created on the first call. The fingerprint header is not checked
    here: the extension needs the salt before it can compute one."""
    vendor = check_query({"vendor": VENDOR})["vendor"]
    with write_transaction() as conn:
        require_vendor(conn, vendor, "query.vendor")
        salt = fingerprint.get_or_create_salt(conn, vendor)
    return jsonify(vendor=vendor, salt=salt)


# Receipts -----------------------------------------------------------------------------------

DISCOUNT = Obj({"type": Str(64), "amount_cents": CENTS})

LINE_ITEM = Obj(
    required={
        "name": Str(200),
        "quantity": Num(0, 100_000),
        "weight_item": Bool(),
    },
    optional={
        "upc": VENDOR_ID,
        "bpn": VENDOR_ID,
        "tcin": VENDOR_ID,
        "dpci": VENDOR_ID,
        "department": Str(100),
        "regular_price_cents": CENTS,
        "discount_cents": CENTS,
        "reduced_price_cents": CENTS,
        "regular_total_cents": CENTS,
        "discount_total_cents": CENTS,
        "reduced_total_cents": CENTS,
        "discounts": List(DISCOUNT, max_items=MAX_DISCOUNTS),
    },
)

RECEIPT = Obj(
    required={
        "receipt_id": VENDOR_ID,
        "purchase_date": Date(),
        "line_items": List(LINE_ITEM, max_items=MAX_LINE_ITEMS),
    },
    optional={
        "purchase_time": Time(),
        "store_id": VENDOR_ID,
        "item_count": Int(0, 100_000),
        "regular_total_cents": CENTS,
        "discount_total_cents": CENTS,
        "final_total_cents": CENTS,
        "tax_cents": CENTS,
        "basket_discount_cents": CENTS,
    },
)

RECEIPTS_BODY = Obj({"vendor": VENDOR, "receipts": List(RECEIPT, max_items=MAX_RECEIPTS)})


def _repeated(values: list[Any], path: str, key: str) -> None:
    """Refuse a list in which two entries share ``key``."""
    seen: set[Any] = set()
    errors = Errors()
    for i, value in enumerate(values):
        if value[key] in seen:
            errors.add(f"{path}[{i}].{key}", "repeated in this request")
        seen.add(value[key])
    if errors:
        raise Invalid(errors.items)


def _insert_receipt(conn: sqlite3.Connection, vendor: str, receipt: dict, at: str) -> int:
    store_pk = upsert_store(conn, vendor, receipt["store_id"]) if receipt["store_id"] else None
    receipt_pk = conn.execute(
        "INSERT INTO receipts (vendor, vendor_receipt_id, purchase_date, purchase_time,"
        " store_id, item_count, regular_total_cents, discount_total_cents, final_total_cents,"
        " tax_cents, basket_discount_cents, source, imported_at)"
        " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'extension', ?)",
        (
            vendor,
            receipt["receipt_id"],
            receipt["purchase_date"],
            receipt["purchase_time"],
            store_pk,
            receipt["item_count"],
            receipt["regular_total_cents"],
            receipt["discount_total_cents"],
            receipt["final_total_cents"],
            receipt["tax_cents"],
            receipt["basket_discount_cents"],
            at,
        ),
    ).lastrowid
    for line_no, item in enumerate(receipt["line_items"], start=1):
        product_pk = upsert_product(
            conn,
            vendor,
            upc=item["upc"],
            bpn=item["bpn"],
            name=item["name"],
            department=item["department"],
            tcin=item["tcin"],
            dpci=item["dpci"],
        )
        line_pk = conn.execute(
            "INSERT INTO line_items (vendor, receipt_id, line_no, product_id, upc, bpn, tcin,"
            " dpci, name, department, quantity, weight_item, regular_price_cents,"
            " discount_cents, reduced_price_cents, regular_total_cents, discount_total_cents,"
            " reduced_total_cents) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                vendor,
                receipt_pk,
                line_no,
                product_pk,
                item["upc"],
                item["bpn"],
                item["tcin"],
                item["dpci"],
                item["name"],
                item["department"],
                item["quantity"],
                int(item["weight_item"]),
                item["regular_price_cents"],
                item["discount_cents"],
                item["reduced_price_cents"],
                item["regular_total_cents"],
                item["discount_total_cents"],
                item["reduced_total_cents"],
            ),
        ).lastrowid
        conn.executemany(
            "INSERT INTO line_item_discounts (vendor, line_item_id, seq, discount_type,"
            " amount_cents) VALUES (?, ?, ?, ?, ?)",
            [
                (vendor, line_pk, seq, d["type"], d["amount_cents"])
                for seq, d in enumerate(item["discounts"] or [], start=1)
            ],
        )
    return len(receipt["line_items"])


@bp.post("/receipts")
def post_receipts():
    body = read_body(RECEIPTS_BODY, RECEIPTS_MAX_BYTES)
    _repeated(body["receipts"], "receipts", "receipt_id")
    vendor = body["vendor"]
    at = stamp(now())
    new = skipped = items = 0
    with write_transaction() as conn:
        require_vendor(conn, vendor, "vendor")
        account_gate(conn, vendor)
        for receipt in body["receipts"]:
            exists = conn.execute(
                "SELECT 1 FROM receipts WHERE vendor = ? AND vendor_receipt_id = ?",
                (vendor, receipt["receipt_id"]),
            ).fetchone()
            if exists:
                skipped += 1
                continue
            items += _insert_receipt(conn, vendor, receipt, at)
            new += 1
    return jsonify(receipts_new=new, receipts_skipped=skipped, line_items_new=items)


# Offers -------------------------------------------------------------------------------------

OFFER = Obj(
    required={
        "offer_id": VENDOR_ID,
        "program": CODE,
        "status": Str(16, choices=("unclipped", "clipped")),
    },
    optional={
        "program_type": CODE,
        "promo_type": CODE,
        "promo_subtype": CODE,
        "name": Str(300),
        "brand": Str(300),
        "description": Str(2000, multiline=True),
        "category": Str(100),
        "value_text": Str(200),
        "regular_price_cents": PRICE_CENTS,
        "min_purchase_cents": PRICE_CENTS,
        "usage_type": CODE,
        "continuity": Obj(
            required={"progress": Num(0, 1e9), "target": Num(0, 1e9)},
            optional={"units": Str(32)},
        ),
        "starts_at": Timestamp(),
        "ends_at": Timestamp(),
        "is_storewide": Bool(),
        "redemption_limit": Int(0, 1_000_000),
        "redeemed_count": Int(0, 1_000_000),
        "auto_applied": Bool(),
        "upc_list": List(VENDOR_ID, max_items=MAX_OFFER_UPCS),
    },
)

OFFERS_BODY = Obj({"vendor": VENDOR, "offers": List(OFFER, min_items=1, max_items=MAX_OFFERS)})

# Offer columns the snapshot sets, in order. A difference in any of them is a change.
_OFFER_COLUMNS = (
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
    "usage_type",
    "continuity_progress",
    "continuity_target",
    "continuity_units",
    "starts_at",
    "ends_at",
    "status",
    "clip_eligible",
    "is_storewide",
    "redemption_limit",
    "redeemed_count",
    "auto_applied",
)


def _flag(value: bool | None) -> int | None:
    return None if value is None else int(value)


def is_clip_eligible(vendor: str, offer: dict) -> bool:
    """Whether the extension may clip this offer (``CLIP_ALLOWLIST`` and its type list)."""
    if offer["program"] not in CLIP_ALLOWLIST.get(vendor, frozenset()):
        return False
    if offer.get("auto_applied"):
        return False
    types = CLIP_ALLOWLIST_TYPES.get(vendor)
    return types is None or offer.get("program_type") in types


def _offer_values(vendor: str, offer: dict, at: str) -> dict[str, Any]:
    continuity = offer["continuity"] or {}
    status = offer["status"]
    if offer["ends_at"] and offer["ends_at"] < at:
        status = "expired"
    return {
        **{key: offer[key] for key in _OFFER_COLUMNS if key in offer},
        "continuity_progress": continuity.get("progress"),
        "continuity_target": continuity.get("target"),
        "continuity_units": continuity.get("units"),
        "status": status,
        "clip_eligible": int(is_clip_eligible(vendor, offer)),
        "is_storewide": _flag(offer["is_storewide"]),
        "auto_applied": _flag(offer["auto_applied"]),
    }


def _saved_by(status: str, current: str | None) -> str | None:
    """Who saved the offer, after a snapshot shows ``status`` (see the offers table)."""
    if status == "clipped":
        return current or "person"
    if status == "unclipped":
        return None
    return current


def _product_for_upc(conn: sqlite3.Connection, vendor: str, upc: str) -> int:
    """The vendor's product with this UPC, created under its ``upc:`` key if there is none."""
    row = conn.execute(
        "SELECT id FROM products WHERE vendor = ? AND upc = ? ORDER BY id LIMIT 1", (vendor, upc)
    ).fetchone()
    if row is not None:
        return row["id"]
    return upsert_product(
        conn, vendor, upc=upc, bpn=None, name=ITEM_NAME_NOT_FOUND, department=None
    )


def _set_offer_products(
    conn: sqlite3.Connection, vendor: str, offer_pk: int, upcs: list[str]
) -> None:
    """Replace the offer's qualifying products with the ones ``upcs`` names."""
    conn.execute("DELETE FROM offer_products WHERE offer_id = ?", (offer_pk,))
    conn.executemany(
        "INSERT OR IGNORE INTO offer_products (vendor, offer_id, product_id) VALUES (?, ?, ?)",
        [(vendor, offer_pk, _product_for_upc(conn, vendor, upc)) for upc in dict.fromkeys(upcs)],
    )


@bp.post("/offers")
def post_offers():
    body = read_body(OFFERS_BODY, OFFERS_MAX_BYTES)
    _repeated(body["offers"], "offers", "offer_id")
    vendor = body["vendor"]
    moment = now()
    at = stamp(moment)
    new = changed = unchanged = prices_observed = 0
    upc_lists: list[tuple[str, list[str]]] = []
    columns = ", ".join(_OFFER_COLUMNS)
    with write_transaction() as conn:
        require_vendor(conn, vendor, "vendor")
        account_gate(conn, vendor)
        for offer in body["offers"]:
            values = _offer_values(vendor, offer, at)
            row = conn.execute(
                f"SELECT id, saved_by, {columns} FROM offers"  # noqa: S608
                " WHERE vendor = ? AND vendor_offer_id = ?",
                (vendor, offer["offer_id"]),
            ).fetchone()
            if offer["upc_list"] is not None:
                upc_lists.append((offer["offer_id"], offer["upc_list"]))
            saved_by = _saved_by(values["status"], row["saved_by"] if row else None)
            if row is None:
                conn.execute(
                    f"INSERT INTO offers (vendor, vendor_offer_id, {columns}, saved_by,"  # noqa: S608
                    f" first_seen, last_seen)"
                    f" VALUES (?, ?, {', '.join('?' * len(_OFFER_COLUMNS))}, ?, ?, ?)",
                    (
                        vendor,
                        offer["offer_id"],
                        *(values[c] for c in _OFFER_COLUMNS),
                        saved_by,
                        at,
                        at,
                    ),
                )
                new += 1
                continue
            if saved_by != row["saved_by"]:
                conn.execute("UPDATE offers SET saved_by = ? WHERE id = ?", (saved_by, row["id"]))
            if any(row[c] != values[c] for c in _OFFER_COLUMNS):
                assignments = ", ".join(f"{c} = ?" for c in _OFFER_COLUMNS)
                conn.execute(
                    f"UPDATE offers SET {assignments}, last_seen = ? WHERE id = ?",  # noqa: S608
                    (*(values[c] for c in _OFFER_COLUMNS), at, row["id"]),
                )
                changed += 1
            else:
                conn.execute("UPDATE offers SET last_seen = ? WHERE id = ?", (at, row["id"]))
                unchanged += 1
        # The snapshot is the full gallery: an offer missing from it has gone.
        expired = conn.execute(
            "UPDATE offers SET status = 'expired' WHERE vendor = ? AND status != 'expired'"
            " AND vendor_offer_id NOT IN (SELECT value FROM json_each(?))",
            (vendor, json.dumps([o["offer_id"] for o in body["offers"]])),
        ).rowcount
        # Qualifying UPCs (AppCard's upcList), for offers that sent a list.
        for offer_id, upcs in upc_lists:
            offer_pk = conn.execute(
                "SELECT id FROM offers WHERE vendor = ? AND vendor_offer_id = ?",
                (vendor, offer_id),
            ).fetchone()["id"]
            _set_offer_products(conn, vendor, offer_pk, upcs)
        # Price-type offers become price observations (see offer_prices.py), in the same
        # transaction, so a failure here refuses the snapshot whole.
        prices_observed = derive_price_observations(conn, vendor, moment)
    return jsonify(
        offers_seen=len(body["offers"]),
        offers_new=new,
        offers_changed=changed,
        offers_unchanged=unchanged,
        offers_expired=expired,
        prices_observed=prices_observed,
    )


# Clip events --------------------------------------------------------------------------------

CLIP_EVENT = Obj(
    required={
        "offer_id": VENDOR_ID,
        "clipped_at": Timestamp(),
        "result": Str(8, choices=("ok", "error")),
    },
    optional={
        "http_status": HTTP_STATUS,
        "error": Str(500, multiline=True),
        "action": Str(8, choices=("clip", "unclip")),
    },
)

CLIP_EVENTS_BODY = Obj(
    {
        "vendor": VENDOR,
        "machine": MACHINE,
        "events": List(CLIP_EVENT, max_items=MAX_CLIP_EVENTS),
    }
)


@bp.post("/clip-events")
def post_clip_events():
    body = read_body(CLIP_EVENTS_BODY, CLIP_EVENTS_MAX_BYTES)
    vendor, machine = body["vendor"], body["machine"]
    new = duplicate = 0
    with write_transaction() as conn:
        require_vendor(conn, vendor, "vendor")
        account_gate(conn, vendor)
        for event in body["events"]:
            action = event["action"] or "clip"
            offer = conn.execute(
                "SELECT id, status FROM offers WHERE vendor = ? AND vendor_offer_id = ?",
                (vendor, event["offer_id"]),
            ).fetchone()
            inserted = conn.execute(
                "INSERT OR IGNORE INTO clip_events (vendor, vendor_offer_id, offer_id,"
                " clipped_at, result, http_status, error, machine, action)"
                " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    vendor,
                    event["offer_id"],
                    offer["id"] if offer else None,
                    event["clipped_at"],
                    event["result"],
                    event["http_status"],
                    event["error"],
                    machine,
                    action,
                ),
            ).rowcount
            if not inserted:
                duplicate += 1
                continue
            new += 1
            if not offer or event["result"] != "ok" or offer["status"] == "expired":
                continue
            if action == "clip":
                conn.execute(
                    "UPDATE offers SET status = 'clipped', saved_by = 'extension' WHERE id = ?",
                    (offer["id"],),
                )
            elif offer["status"] == "clipped":
                conn.execute(
                    "UPDATE offers SET status = 'unclipped', saved_by = NULL WHERE id = ?",
                    (offer["id"],),
                )
    return jsonify(events_new=new, events_duplicate=duplicate)


# Price targets ------------------------------------------------------------------------------


def _months_before(day: date, months: int) -> date:
    month_index = day.year * 12 + day.month - 1 - months
    year, month = divmod(month_index, 12)
    month += 1
    for candidate in (day.day, 30, 29, 28):
        try:
            return date(year, month, min(day.day, candidate))
        except ValueError:
            continue
    raise AssertionError("unreachable")


@bp.get("/price-targets")
def price_targets():
    vendor = check_query({"vendor": VENDOR})["vendor"]
    conn = gated_read(vendor, "query.vendor")
    since = _months_before(now().date(), PRICE_TARGET_MONTHS).isoformat()
    rows = conn.execute(
        "SELECT p.id, p.upc, p.bpn, p.name, p.department,"
        " count(DISTINCT r.id) AS receipts, max(r.purchase_date) AS last_bought"
        " FROM products p"
        " JOIN line_items li ON li.product_id = p.id"
        " JOIN receipts r ON r.id = li.receipt_id"
        " WHERE p.vendor = ? AND p.is_non_product = 0 AND r.purchase_date >= ?"
        " GROUP BY p.id ORDER BY receipts DESC, last_bought DESC, p.id",
        (vendor, since),
    )
    return jsonify(
        vendor=vendor,
        since=since,
        products=[
            {
                "product_id": row["id"],
                "upc": row["upc"],
                "bpn": row["bpn"],
                "name": row["name"],
                "department": row["department"],
                "receipts": row["receipts"],
                "last_bought": row["last_bought"],
            }
            for row in rows
        ],
    )


# Prices -------------------------------------------------------------------------------------

PRICE = Obj(
    required={
        "product_id": Int(1, 2**62),
        "observed_at": Timestamp(),
        "source": Str(8, choices=("lookup", "offer")),
    },
    optional={
        "regular_price_cents": PRICE_CENTS,
        "sale_price_cents": PRICE_CENTS,
        "promo_text": Str(200),
        "offer_id": VENDOR_ID,
    },
)

PRICES_BODY = Obj(
    {
        "vendor": VENDOR,
        "store_id": VENDOR_ID,
        "observations": List(PRICE, max_items=MAX_PRICES),
    }
)


@bp.post("/prices")
def post_prices():
    body = read_body(PRICES_BODY, PRICES_MAX_BYTES)
    errors = Errors()
    for i, obs in enumerate(body["observations"]):
        if obs["regular_price_cents"] is None and obs["sale_price_cents"] is None:
            errors.add(f"observations[{i}]", "needs regular_price_cents or sale_price_cents")
    if errors:
        raise Invalid(errors.items)
    vendor = body["vendor"]
    new = duplicate = unknown = 0
    with write_transaction() as conn:
        require_vendor(conn, vendor, "vendor")
        account_gate(conn, vendor)
        store_pk = upsert_store(conn, vendor, body["store_id"])
        for obs in body["observations"]:
            known = conn.execute(
                "SELECT 1 FROM products WHERE vendor = ? AND id = ?", (vendor, obs["product_id"])
            ).fetchone()
            if not known:
                unknown += 1
                continue
            # No unique key in the schema; the write lock makes check-then-insert safe.
            exists = conn.execute(
                "SELECT 1 FROM prices WHERE vendor = ? AND product_id = ? AND store_id = ?"
                " AND observed_at = ? AND source = ?",
                (vendor, obs["product_id"], store_pk, obs["observed_at"], obs["source"]),
            ).fetchone()
            if exists:
                duplicate += 1
                continue
            offer_pk = None
            if obs["offer_id"]:
                offer = conn.execute(
                    "SELECT id FROM offers WHERE vendor = ? AND vendor_offer_id = ?",
                    (vendor, obs["offer_id"]),
                ).fetchone()
                offer_pk = offer["id"] if offer else None
            conn.execute(
                "INSERT INTO prices (vendor, product_id, store_id, observed_at,"
                " regular_price_cents, sale_price_cents, promo_text, source, offer_id)"
                " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    vendor,
                    obs["product_id"],
                    store_pk,
                    obs["observed_at"],
                    obs["regular_price_cents"],
                    obs["sale_price_cents"],
                    obs["promo_text"],
                    obs["source"],
                    offer_pk,
                ),
            )
            new += 1
    return jsonify(prices_new=new, prices_duplicate=duplicate, unknown_products=unknown)


# Run lease ----------------------------------------------------------------------------------

LEASE_BODY = Obj({"vendor": VENDOR, "machine": MACHINE})


def _lease_json(row: sqlite3.Row | dict) -> dict[str, str]:
    return {
        "machine": row["machine"],
        "acquired_at": row["acquired_at"],
        "expires_at": row["expires_at"],
    }


@bp.post("/runs/lease")
def claim_lease():
    body = read_body(LEASE_BODY, LEASE_MAX_BYTES)
    vendor, machine = body["vendor"], body["machine"]
    moment = now()
    with write_transaction() as conn:
        require_vendor(conn, vendor, "vendor")
        account_gate(conn, vendor)
        held = conn.execute(
            "SELECT machine, acquired_at, expires_at FROM run_leases WHERE vendor = ?",
            (vendor,),
        ).fetchone()
        live = held is not None and parse_stamp(held["expires_at"]) > moment
        if live and held["machine"] != machine:
            response = jsonify(error="another machine holds the run lease", lease=_lease_json(held))
            response.status_code = 409
            return response
        # A machine claiming its own live lease again extends it.
        lease = {
            "machine": machine,
            "acquired_at": held["acquired_at"] if live else stamp(moment),
            "expires_at": stamp(moment + LEASE_DURATION),
        }
        conn.execute(
            "INSERT INTO run_leases (vendor, machine, acquired_at, expires_at)"
            " VALUES (?, ?, ?, ?) ON CONFLICT (vendor) DO UPDATE SET machine = excluded.machine,"
            " acquired_at = excluded.acquired_at, expires_at = excluded.expires_at",
            (vendor, lease["machine"], lease["acquired_at"], lease["expires_at"]),
        )
    return jsonify(lease=lease)


@bp.delete("/runs/lease")
def release_lease():
    query = check_query({"vendor": VENDOR, "machine": MACHINE})
    vendor, machine = query["vendor"], query["machine"]
    moment = now()
    with write_transaction() as conn:
        require_vendor(conn, vendor, "query.vendor")
        account_gate(conn, vendor)
        held = conn.execute(
            "SELECT machine, acquired_at, expires_at FROM run_leases WHERE vendor = ?",
            (vendor,),
        ).fetchone()
        if held is None:
            return jsonify(released=False)
        if held["machine"] != machine:
            if parse_stamp(held["expires_at"]) > moment:
                response = jsonify(
                    error="another machine holds the run lease", lease=_lease_json(held)
                )
                response.status_code = 409
                return response
            return jsonify(released=False)
        conn.execute("DELETE FROM run_leases WHERE vendor = ?", (vendor,))
    return jsonify(released=True)


# Run records --------------------------------------------------------------------------------

RUN_ERROR = Obj(
    required={
        "step": Str(16, choices=("session", "receipts", "offers", "clip", "prices", "server")),
        "message": Str(500, multiline=True),
    },
    optional={"http_status": HTTP_STATUS, "offer_id": VENDOR_ID, "at": Timestamp()},
)

RUN_BODY = Obj(
    required={
        "vendor": VENDOR,
        "machine": MACHINE,
        "started_at": Timestamp(),
        "status": Str(16, choices=("ok", "signed_out", "clip_errors", "failed")),
    },
    optional={
        "extension_version": Str(32, pattern=r"[A-Za-z0-9.+_-]+"),
        "ended_at": Timestamp(),
        "receipts_new": COUNT,
        "offers_seen": COUNT,
        "offers_clipped": COUNT,
        "clip_failures": COUNT,
        "prices_observed": COUNT,
        "errors": List(RUN_ERROR, max_items=MAX_RUN_ERRORS),
        "account_label": Str(MAX_ACCOUNT_LABEL),
        "capacity_slots": COUNT,
        "capacity_filled": COUNT,
    },
)


@bp.post("/runs")
def post_run():
    body = read_body(RUN_BODY, RUNS_MAX_BYTES)
    if body["ended_at"] and body["ended_at"] < body["started_at"]:
        raise Invalid([{"field": "ended_at", "message": "must not be before started_at"}])
    vendor, machine = body["vendor"], body["machine"]
    errors = None
    if body["errors"]:
        errors = json.dumps(
            [{k: v for k, v in e.items() if v is not None} for e in body["errors"]],
            separators=(",", ":"),
        )
    with write_transaction() as conn:
        require_vendor(conn, vendor, "vendor")
        account_gate(conn, vendor)
        cursor = conn.execute(
            "INSERT OR IGNORE INTO runs (vendor, machine, extension_version, started_at,"
            " ended_at, status, receipts_new, offers_seen, offers_clipped, clip_failures,"
            " prices_observed, errors, received_at, account_label, capacity_slots,"
            " capacity_filled) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                vendor,
                machine,
                body["extension_version"],
                body["started_at"],
                body["ended_at"],
                body["status"],
                body["receipts_new"] or 0,
                body["offers_seen"] or 0,
                body["offers_clipped"] or 0,
                body["clip_failures"] or 0,
                body["prices_observed"] or 0,
                errors,
                stamp(now()),
                body["account_label"],
                body["capacity_slots"],
                body["capacity_filled"],
            ),
        )
        duplicate = cursor.rowcount == 0
        run_pk = conn.execute(
            "SELECT id FROM runs WHERE vendor = ? AND machine = ? AND started_at = ?",
            (vendor, machine, body["started_at"]),
        ).fetchone()["id"]
        if not duplicate and body["ended_at"]:
            # Clip events arrive before the run record; link the ones from this run.
            conn.execute(
                "UPDATE clip_events SET run_id = ? WHERE vendor = ? AND machine = ?"
                " AND run_id IS NULL AND clipped_at BETWEEN ? AND ?",
                (run_pk, vendor, machine, body["started_at"], body["ended_at"]),
            )
    response = jsonify(run_id=run_pk, duplicate=duplicate)
    response.status_code = 200 if duplicate else 201
    return response
