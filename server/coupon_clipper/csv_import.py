"""Import the purchase-history CSV export (design section 6.6).

Both files are read and validated in full before anything is written, and the write is one
transaction: a bad file changes nothing. The import is idempotent, keyed by receipt ID: a
receipt already in the database (from an earlier import or from the extension) is skipped
together with its line items.
"""

from __future__ import annotations

import csv
import re
import sqlite3
from dataclasses import dataclass, field
from datetime import datetime
from decimal import Decimal
from pathlib import Path

from coupon_clipper.db import utc_now
from coupon_clipper.nonproduct import is_non_product

RECEIPT_COLUMNS = (
    "receipt_id",
    "date",
    "time",
    "store_id",
    "store_address",
    "city",
    "item_count",
    "regular_total",
    "discount_total",
    "final_total",
    "tax",
    "basket_discounts",
)

LINE_ITEM_COLUMNS = (
    "receipt_id",
    "date",
    "store_id",
    "upc",
    "bpn",
    "name",
    "department",
    "quantity",
    "weight_item",
    "regular_price",
    "discount",
    "reduced_price",
    "regular_total",
    "discount_total",
    "reduced_total",
    "discount_types",
)

ITEM_NAME_NOT_FOUND = "Item name not found"

_MONEY = re.compile(r"^-?\d+(?:\.\d{1,2})?$")
_QUANTITY = re.compile(r"^\d+(?:\.\d+)?$")


class CsvImportError(ValueError):
    """A file is not in the expected format. Nothing was written."""


@dataclass
class ImportResult:
    receipts_imported: int = 0
    receipts_skipped: int = 0
    line_items_imported: int = 0
    receipts_without_items: list[str] = field(default_factory=list)


# Value parsers ------------------------------------------------------------------------------


def parse_money_cents(value: str) -> int | None:
    """'5.99' -> 599, '0' -> 0, '0.6' -> 60, '' -> None. Fractions of a cent are refused."""
    value = value.strip()
    if not value:
        return None
    if not _MONEY.match(value):
        raise ValueError(f"not a money amount: {value!r}")
    return int(Decimal(value) * 100)


def parse_date(value: str) -> str:
    """ISO YYYY-MM-DD, returned unchanged after checking it is a real date."""
    value = value.strip()
    try:
        datetime.strptime(value, "%Y-%m-%d")
    except ValueError:
        raise ValueError(f"not a YYYY-MM-DD date: {value!r}") from None
    return value


def parse_time(value: str) -> str | None:
    """'06:57 PM' -> '18:57'. '' -> None."""
    value = value.strip()
    if not value:
        return None
    try:
        return datetime.strptime(value.upper(), "%I:%M %p").strftime("%H:%M")
    except ValueError:
        raise ValueError(f"not an hh:mm AM/PM time: {value!r}") from None


def parse_bool(value: str) -> bool:
    lowered = value.strip().lower()
    if lowered == "true":
        return True
    if lowered == "false":
        return False
    raise ValueError(f"not true or false: {value!r}")


def parse_quantity(value: str) -> float:
    value = value.strip()
    if not _QUANTITY.match(value):
        raise ValueError(f"not a quantity: {value!r}")
    return float(value)


def parse_int(value: str) -> int | None:
    value = value.strip()
    if not value:
        return None
    if not value.isdigit():
        raise ValueError(f"not a whole number: {value!r}")
    return int(value)


def parse_discounts(value: str) -> list[tuple[str, int]]:
    """'Savings:0.68|Savings:0.07|Sale Savings:0.22' -> [(type, cents), ...] in order."""
    value = value.strip()
    if not value:
        return []
    discounts = []
    for part in value.split("|"):
        kind, sep, amount = part.rpartition(":")
        kind = kind.strip()
        cents = parse_money_cents(amount) if sep else None
        if not kind or cents is None:
            raise ValueError(f"not a Type:amount discount: {part!r}")
        discounts.append((kind, cents))
    return discounts


def parse_basket_discounts(value: str) -> int | None:
    """'Calculated:2.50' -> 250. '' -> None. Several pairs are summed."""
    discounts = parse_discounts(value)
    if not discounts:
        return None
    return sum(cents for _kind, cents in discounts)


# File readers -------------------------------------------------------------------------------


def _rows(path: Path, columns: tuple[str, ...]):
    """Yield (line number, row) after checking the header has every expected column."""
    with path.open(newline="", encoding="utf-8-sig") as handle:
        reader = csv.DictReader(handle)
        missing = [c for c in columns if c not in (reader.fieldnames or [])]
        if missing:
            raise CsvImportError(f"{path.name}: missing columns: {', '.join(missing)}")
        for row in reader:
            if None in row:
                raise CsvImportError(f"{path.name} line {reader.line_num}: too many fields")
            if None in row.values():
                raise CsvImportError(f"{path.name} line {reader.line_num}: too few fields")
            yield reader.line_num, row


def _parse(path: Path, line: int, column: str, parser, value: str):
    try:
        return parser(value)
    except ValueError as exc:
        raise CsvImportError(f"{path.name} line {line}, column {column}: {exc}") from None


def _required(path: Path, line: int, column: str, value: str) -> str:
    value = (value or "").strip()
    if not value:
        raise CsvImportError(f"{path.name} line {line}, column {column}: empty")
    return value


def read_receipts(path: Path) -> list[dict]:
    receipts: list[dict] = []
    seen: set[str] = set()
    for line, row in _rows(path, RECEIPT_COLUMNS):
        receipt_id = _required(path, line, "receipt_id", row["receipt_id"])
        if receipt_id in seen:
            raise CsvImportError(f"{path.name} line {line}: receipt {receipt_id} repeated")
        seen.add(receipt_id)

        def money(column: str, _line: int = line, _row: dict = row) -> int | None:
            return _parse(path, _line, column, parse_money_cents, _row[column])

        receipts.append(
            {
                "vendor_receipt_id": receipt_id,
                "purchase_date": _parse(path, line, "date", parse_date, row["date"]),
                "purchase_time": _parse(path, line, "time", parse_time, row["time"]),
                "store_id": row["store_id"].strip() or None,
                "store_address": row["store_address"].strip() or None,
                "city": row["city"].strip() or None,
                "item_count": _parse(path, line, "item_count", parse_int, row["item_count"]),
                "regular_total_cents": money("regular_total"),
                "discount_total_cents": money("discount_total"),
                "final_total_cents": money("final_total"),
                "tax_cents": money("tax"),
                "basket_discount_cents": _parse(
                    path, line, "basket_discounts", parse_basket_discounts, row["basket_discounts"]
                ),
            }
        )
    return receipts


def read_line_items(path: Path) -> dict[str, list[dict]]:
    """Line items grouped by receipt ID, in file order (which becomes ``line_no``)."""
    by_receipt: dict[str, list[dict]] = {}
    for line, row in _rows(path, LINE_ITEM_COLUMNS):

        def money(column: str, _line: int = line, _row: dict = row) -> int | None:
            return _parse(path, _line, column, parse_money_cents, _row[column])

        receipt_id = _required(path, line, "receipt_id", row["receipt_id"])
        by_receipt.setdefault(receipt_id, []).append(
            {
                "upc": _required(path, line, "upc", row["upc"]),
                "bpn": row["bpn"].strip() or None,
                "name": _required(path, line, "name", row["name"]),
                "department": row["department"].strip() or None,
                "quantity": _parse(path, line, "quantity", parse_quantity, row["quantity"]),
                "weight_item": _parse(path, line, "weight_item", parse_bool, row["weight_item"]),
                "regular_price_cents": money("regular_price"),
                "discount_cents": money("discount"),
                "reduced_price_cents": money("reduced_price"),
                "regular_total_cents": money("regular_total"),
                "discount_total_cents": money("discount_total"),
                "reduced_total_cents": money("reduced_total"),
                "discounts": _parse(
                    path, line, "discount_types", parse_discounts, row["discount_types"]
                ),
            }
        )
    return by_receipt


# Writers ------------------------------------------------------------------------------------


def upsert_store(
    conn: sqlite3.Connection,
    vendor: str,
    vendor_store_id: str,
    address: str | None = None,
    city: str | None = None,
) -> int:
    """Return the store's id, creating it if needed. Fills a missing address, never replaces."""
    conn.execute(
        "INSERT INTO stores (vendor, vendor_store_id, address, city, first_seen)"
        " VALUES (?, ?, ?, ?, ?) ON CONFLICT (vendor, vendor_store_id) DO UPDATE SET"
        " address = coalesce(stores.address, excluded.address),"
        " city = coalesce(stores.city, excluded.city)",
        (vendor, vendor_store_id, address, city, utc_now()),
    )
    return conn.execute(
        "SELECT id FROM stores WHERE vendor = ? AND vendor_store_id = ?",
        (vendor, vendor_store_id),
    ).fetchone()[0]


def normalize_name(name: str) -> str:
    """A receipt line's name as a product key: lowercased, with runs of spaces made one."""
    return " ".join(name.casefold().split())


def product_key(
    bpn: str | None, upc: str | None, tcin: str | None = None, name: str | None = None
) -> str:
    """A product's key: by BPN, else UPC, else TCIN, else normalized name (v2 section 6.1)."""
    if bpn:
        return f"bpn:{bpn}"
    if upc:
        return f"upc:{upc}"
    if tcin:
        return f"tcin:{tcin}"
    normalized = normalize_name(name or "")
    if not normalized:
        raise ValueError("a product needs a BPN, UPC, TCIN, or name")
    return f"name:{normalized}"


def _is_placeholder(name: str | None) -> bool:
    return name is None or name.strip().lower() == ITEM_NAME_NOT_FOUND.lower()


def upsert_product(
    conn: sqlite3.Connection,
    vendor: str,
    *,
    upc: str | None,
    bpn: str | None,
    name: str,
    department: str | None,
    tcin: str | None = None,
    dpci: str | None = None,
) -> int:
    """Return the product's id, creating it if needed.

    A real name replaces the "Item name not found" placeholder; otherwise the first name seen
    is kept. The non-product flag follows the stored name. A TCIN or DPCI the stored product
    lacks is filled in, never replaced.
    """
    key = product_key(bpn, upc, tcin, name)
    row = conn.execute(
        "SELECT id, name, upc FROM products WHERE vendor = ? AND product_key = ?", (vendor, key)
    ).fetchone()
    if row is None:
        cursor = conn.execute(
            "INSERT INTO products (vendor, product_key, bpn, upc, tcin, dpci, name, department,"
            " is_non_product, first_seen) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                vendor,
                key,
                bpn,
                upc,
                tcin,
                dpci,
                name,
                department,
                int(is_non_product(upc, name)),
                utc_now(),
            ),
        )
        return cursor.lastrowid
    if _is_placeholder(row["name"]) and not _is_placeholder(name):
        conn.execute(
            "UPDATE products SET name = ?, department = coalesce(?, department),"
            " is_non_product = ? WHERE id = ?",
            (name, department, int(is_non_product(upc or row["upc"], name)), row["id"]),
        )
    if tcin or dpci:
        conn.execute(
            "UPDATE products SET tcin = coalesce(tcin, ?), dpci = coalesce(dpci, ?)"
            " WHERE id = ? AND (tcin IS NULL OR dpci IS NULL)",
            (tcin, dpci, row["id"]),
        )
    return row["id"]


def _insert_receipt(
    conn: sqlite3.Connection, vendor: str, receipt: dict, items: list[dict], now: str
) -> int:
    store_id = None
    if receipt["store_id"]:
        store_id = upsert_store(
            conn, vendor, receipt["store_id"], receipt["store_address"], receipt["city"]
        )
    cursor = conn.execute(
        "INSERT INTO receipts (vendor, vendor_receipt_id, purchase_date, purchase_time,"
        " store_id, item_count, regular_total_cents, discount_total_cents, final_total_cents,"
        " tax_cents, basket_discount_cents, source, imported_at)"
        " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'csv', ?)",
        (
            vendor,
            receipt["vendor_receipt_id"],
            receipt["purchase_date"],
            receipt["purchase_time"],
            store_id,
            receipt["item_count"],
            receipt["regular_total_cents"],
            receipt["discount_total_cents"],
            receipt["final_total_cents"],
            receipt["tax_cents"],
            receipt["basket_discount_cents"],
            now,
        ),
    )
    receipt_pk = cursor.lastrowid
    for line_no, item in enumerate(items, start=1):
        product_id = upsert_product(
            conn,
            vendor,
            upc=item["upc"],
            bpn=item["bpn"],
            name=item["name"],
            department=item["department"],
        )
        cursor = conn.execute(
            "INSERT INTO line_items (vendor, receipt_id, line_no, product_id, upc, bpn, name,"
            " department, quantity, weight_item, regular_price_cents, discount_cents,"
            " reduced_price_cents, regular_total_cents, discount_total_cents,"
            " reduced_total_cents) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                vendor,
                receipt_pk,
                line_no,
                product_id,
                item["upc"],
                item["bpn"],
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
        )
        conn.executemany(
            "INSERT INTO line_item_discounts (vendor, line_item_id, seq, discount_type,"
            " amount_cents) VALUES (?, ?, ?, ?, ?)",
            [
                (vendor, cursor.lastrowid, seq, kind, cents)
                for seq, (kind, cents) in enumerate(item["discounts"], start=1)
            ],
        )
    return len(items)


def import_csv(
    conn: sqlite3.Connection,
    receipts_path: str | Path,
    line_items_path: str | Path,
    vendor: str = "safeway",
) -> ImportResult:
    """Import both files in one transaction. See the module docstring."""
    receipts = read_receipts(Path(receipts_path))
    items_by_receipt = read_line_items(Path(line_items_path))

    known = {r["vendor_receipt_id"] for r in receipts}
    orphans = sorted(set(items_by_receipt) - known)
    if orphans:
        shown = ", ".join(orphans[:5]) + (" ..." if len(orphans) > 5 else "")
        raise CsvImportError(
            f"{Path(line_items_path).name}: line items for {len(orphans)} receipt(s) not in "
            f"{Path(receipts_path).name}: {shown}"
        )

    if conn.in_transaction:
        raise RuntimeError("import_csv() needs a connection with no open transaction")
    result = ImportResult()
    now = utc_now()
    conn.execute("BEGIN IMMEDIATE")
    try:
        if conn.execute("SELECT 1 FROM vendors WHERE vendor = ?", (vendor,)).fetchone() is None:
            raise CsvImportError(f"unknown vendor: {vendor}")
        for receipt in receipts:
            exists = conn.execute(
                "SELECT 1 FROM receipts WHERE vendor = ? AND vendor_receipt_id = ?",
                (vendor, receipt["vendor_receipt_id"]),
            ).fetchone()
            if exists:
                result.receipts_skipped += 1
                continue
            items = items_by_receipt.get(receipt["vendor_receipt_id"], [])
            if not items:
                result.receipts_without_items.append(receipt["vendor_receipt_id"])
            result.line_items_imported += _insert_receipt(conn, vendor, receipt, items, now)
            result.receipts_imported += 1
        conn.commit()
    except BaseException:
        conn.rollback()
        raise
    return result
