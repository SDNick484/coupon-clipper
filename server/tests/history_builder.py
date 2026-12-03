"""Builds synthetic purchase history, offers, runs, and clip events directly in the database.

The ingest routes are separate work, so read tests insert rows here. Every value is made up:
store 9999, UPCs starting 0000, invented brand names.
"""

from __future__ import annotations

import sqlite3
from datetime import UTC, date, datetime, timedelta

from coupon_clipper.csv_import import upsert_product, upsert_store

VENDOR = "safeway"


def iso(moment: datetime) -> str:
    return moment.astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


class History:
    def __init__(self, conn: sqlite3.Connection, vendor: str = VENDOR):
        self.conn = conn
        self.vendor = vendor
        self._receipts = 0
        self._upcs: dict[str, str] = {}
        self.store_id = upsert_store(conn, vendor, "9999")

    def upc(self, name: str) -> str:
        return self._upcs.setdefault(name, f"{len(self._upcs) + 1:012d}")

    def receipt(self, day: date | str, items: list[dict], total_cents: int | None = None) -> int:
        """Items: dicts with name, price (cents per unit, or per lb), and optional department,
        qty, weight, discount (cents off the line), and upc or tcin (Target: no UPC)."""
        self._receipts += 1
        day = day if isinstance(day, str) else day.isoformat()
        lines = []
        for item in items:
            qty = item.get("qty", 1)
            regular_total = round(item["price"] * qty)
            discount = item.get("discount", 0)
            lines.append((item, qty, regular_total, discount, regular_total - discount))
        if total_cents is None:
            total_cents = sum(line[4] for line in lines)
        receipt_id = self.conn.execute(
            "INSERT INTO receipts (vendor, vendor_receipt_id, purchase_date, store_id,"
            " item_count, final_total_cents, source, imported_at)"
            " VALUES (?, ?, ?, ?, ?, ?, 'csv', '2026-01-01T00:00:00Z')",
            (
                self.vendor,
                f"9{self._receipts:011d}",
                day,
                self.store_id,
                len(items),
                total_cents,
            ),
        ).lastrowid
        for line_no, (item, qty, regular_total, discount, reduced_total) in enumerate(lines, 1):
            tcin = item.get("tcin")
            upc = None if tcin else item.get("upc") or self.upc(item["name"])
            product_id = upsert_product(
                self.conn,
                self.vendor,
                upc=upc,
                bpn=None,
                name=item["name"],
                department=item.get("department"),
                tcin=tcin,
            )
            weight = item.get("weight", False)
            unit_reduced = item["price"] - (discount if not weight else 0)
            self.conn.execute(
                "INSERT INTO line_items (vendor, receipt_id, line_no, product_id, upc, tcin,"
                " name, department, quantity, weight_item, regular_price_cents, discount_cents,"
                " reduced_price_cents, regular_total_cents, discount_total_cents,"
                " reduced_total_cents) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    self.vendor,
                    receipt_id,
                    line_no,
                    product_id,
                    upc,
                    tcin,
                    item["name"],
                    item.get("department"),
                    qty,
                    int(weight),
                    item["price"],
                    discount,
                    unit_reduced,
                    regular_total,
                    discount,
                    reduced_total,
                ),
            )
        self.conn.commit()
        return receipt_id

    def buy(self, item: dict, times: int, today: date, every_days: int = 7) -> None:
        """The same item on ``times`` separate receipts, most recent a week before ``today``."""
        for n in range(times):
            self.receipt(today - timedelta(days=every_days * (n + 1)), [item])

    def product_id(self, name: str) -> int:
        return self.conn.execute(
            "SELECT id FROM products WHERE vendor = ? AND name = ?", (self.vendor, name)
        ).fetchone()[0]

    def offer(self, offer_id: str, **fields: object) -> int:
        row = {
            "program": "MF",
            "program_type": "ITEM_DISCOUNT",
            "promo_type": None,
            "promo_subtype": None,
            "name": None,
            "brand": None,
            "description": None,
            "category": None,
            "value_text": None,
            "regular_price_cents": None,
            "min_purchase_cents": None,
            "continuity_progress": None,
            "continuity_target": None,
            "continuity_units": None,
            "starts_at": None,
            "ends_at": None,
            "status": "unclipped",
            "clip_eligible": 1,
        }
        row.update(fields)
        columns = ["vendor", "vendor_offer_id", "first_seen", "last_seen", *row]
        values = [self.vendor, offer_id, "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z"]
        values += list(row.values())
        marks = ", ".join("?" for _ in columns)
        cursor = self.conn.execute(
            f"INSERT INTO offers ({', '.join(columns)}) VALUES ({marks})", values
        )
        self.conn.commit()
        return cursor.lastrowid

    def price(
        self,
        product: str,
        sale_cents: int,
        observed_at: datetime,
        regular_cents: int | None = None,
        offer_id: int | None = None,
    ) -> None:
        self.conn.execute(
            "INSERT INTO prices (vendor, product_id, store_id, observed_at, regular_price_cents,"
            " sale_price_cents, source, offer_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            (
                self.vendor,
                self.product_id(product),
                self.store_id,
                iso(observed_at),
                regular_cents,
                sale_cents,
                "offer" if offer_id else "lookup",
                offer_id,
            ),
        )
        self.conn.commit()

    def run(
        self,
        started: datetime,
        status: str = "ok",
        machine: str = "laptop",
        minutes: int = 5,
        **counts: int,
    ) -> int:
        cursor = self.conn.execute(
            "INSERT INTO runs (vendor, machine, extension_version, started_at, ended_at, status,"
            " receipts_new, offers_seen, offers_clipped, clip_failures, received_at)"
            " VALUES (?, ?, '0.1.0', ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                self.vendor,
                machine,
                iso(started),
                iso(started + timedelta(minutes=minutes)),
                status,
                counts.get("receipts_new", 0),
                counts.get("offers_seen", 0),
                counts.get("offers_clipped", 0),
                counts.get("clip_failures", 0),
                iso(started + timedelta(minutes=minutes)),
            ),
        )
        self.conn.commit()
        return cursor.lastrowid

    def clip(
        self,
        vendor_offer_id: str,
        at: datetime,
        ok: bool = True,
        offer_id: int | None = None,
        machine: str = "laptop",
        http_status: int | None = None,
        error: str | None = None,
        action: str = "clip",
    ) -> None:
        self.conn.execute(
            "INSERT INTO clip_events (vendor, vendor_offer_id, offer_id, clipped_at, result,"
            " http_status, error, machine, action) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                self.vendor,
                vendor_offer_id,
                offer_id,
                iso(at),
                "ok" if ok else "error",
                http_status,
                error,
                machine,
                action,
            ),
        )
        self.conn.commit()
