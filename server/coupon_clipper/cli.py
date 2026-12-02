"""The ``coupon-clipper`` command.

    coupon-clipper migrate [--db PATH]
    coupon-clipper import-csv --receipts FILE --line-items FILE [--db PATH] [--vendor safeway]

``--db`` defaults to ``COUPON_CLIPPER_DB`` from the environment or /etc/conf.d/coupon-clipper.
"""

from __future__ import annotations

import argparse
import sys
from collections.abc import Sequence

from coupon_clipper import config, db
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
    return parser


def main(argv: Sequence[str] | None = None) -> int:
    args = _parser().parse_args(argv)
    path = args.db or config.load_settings()["COUPON_CLIPPER_DB"]
    conn = db.connect(path)
    try:
        version = db.migrate(conn)
        if args.command == "migrate":
            print(f"schema version {version}")
            return 0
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
