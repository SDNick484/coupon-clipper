"""The ``coupon-clipper`` command.

    coupon-clipper migrate [--db PATH]
    coupon-clipper import-csv --receipts FILE --line-items FILE [--db PATH] [--vendor safeway]
    coupon-clipper repin --vendor VENDOR [--db PATH]

``repin`` clears a store's pinned account fingerprint (v2 design section 5.2) after a
deliberate account change, so the next extension request pins the account it then sees. It is
the only way to change a pin: no HTTP route does.

``--db`` defaults to ``COUPON_CLIPPER_DB`` from the environment or /etc/conf.d/coupon-clipper.
"""

from __future__ import annotations

import argparse
import sys
from collections.abc import Sequence

from coupon_clipper import config, db, fingerprint
from coupon_clipper.csv_import import CsvImportError, import_csv


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="coupon-clipper")
    commands = parser.add_subparsers(dest="command", required=True)

    migrate = commands.add_parser("migrate", help="create or upgrade the database schema")
    migrate.add_argument("--db", help="database file (default: COUPON_CLIPPER_DB)")

    imp = commands.add_parser("import-csv", help="import the purchase-history CSV export")
    imp.add_argument("--receipts", required=True, help="receipts CSV file")
    imp.add_argument("--line-items", required=True, help="line items CSV file")
    imp.add_argument("--db", help="database file (default: COUPON_CLIPPER_DB)")
    imp.add_argument("--vendor", default="safeway", help="vendor the export came from")

    repin = commands.add_parser(
        "repin", help="clear a store's pinned account so the next run pins the account it sees"
    )
    repin.add_argument("--vendor", required=True, help="the store, for example target")
    repin.add_argument("--db", help="database file (default: COUPON_CLIPPER_DB)")
    return parser


def _repin(conn, vendor: str) -> int:
    if conn.execute("SELECT 1 FROM vendors WHERE vendor = ?", (vendor,)).fetchone() is None:
        print(f"repin: unknown vendor {vendor!r}", file=sys.stderr)
        return 1
    with conn:
        cleared = fingerprint.clear_pin(conn, vendor)
    if cleared:
        print(f"{vendor}: account pin cleared; the next run pins the account it sees")
    else:
        print(f"{vendor}: no account was pinned; nothing to clear")
    return 0


def main(argv: Sequence[str] | None = None) -> int:
    args = _parser().parse_args(argv)
    path = args.db or config.load_settings()["COUPON_CLIPPER_DB"]
    conn = db.connect(path)
    try:
        version = db.migrate(conn)
        if args.command == "migrate":
            print(f"schema version {version}")
            return 0
        if args.command == "repin":
            return _repin(conn, args.vendor)
        try:
            result = import_csv(conn, args.receipts, args.line_items, vendor=args.vendor)
        except (CsvImportError, OSError) as exc:
            print(f"import-csv: {exc}", file=sys.stderr)
            print("import-csv: nothing was imported", file=sys.stderr)
            return 1
        print(
            f"receipts: {result.receipts_imported} imported, "
            f"{result.receipts_skipped} already present; "
            f"line items: {result.line_items_imported} imported"
        )
        if result.receipts_without_items:
            print(
                f"warning: {len(result.receipts_without_items)} receipt(s) had no line items",
                file=sys.stderr,
            )
        return 0
    finally:
        conn.close()


if __name__ == "__main__":
    sys.exit(main())
