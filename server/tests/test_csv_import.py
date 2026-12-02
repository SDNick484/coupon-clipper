import csv
import shutil
from pathlib import Path

import pytest

from coupon_clipper import cli
from coupon_clipper import db as db_module
from coupon_clipper.csv_import import (
    LINE_ITEM_COLUMNS,
    RECEIPT_COLUMNS,
    CsvImportError,
    import_csv,
    parse_basket_discounts,
    parse_discounts,
    parse_money_cents,
    parse_time,
)

FIXTURES = Path(__file__).parent / "fixtures"
RECEIPTS = FIXTURES / "receipts.csv"
LINE_ITEMS = FIXTURES / "line_items.csv"


def read_rows(path):
    with path.open(newline="") as handle:
        return list(csv.DictReader(handle))


def write_rows(path, columns, rows):
    with path.open("w", newline="") as handle:
        writer = csv.DictWriter(handle, fieldnames=columns)
        writer.writeheader()
        writer.writerows(rows)
    return path


def count(conn, table):
    return conn.execute(f"SELECT count(*) FROM {table}").fetchone()[0]


def table_counts(conn):
    return {
        t: count(conn, t)
        for t in ("stores", "receipts", "line_items", "line_item_discounts", "products")
    }


@pytest.fixture
def conn(tmp_path):
    conn = db_module.connect(tmp_path / "import.db")
    db_module.migrate(conn)
    yield conn
    conn.close()


# Parsers ------------------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("raw", "cents"),
    [("5.99", 599), ("0.00", 0), ("0", 0), ("0.6", 60), ("14", 1400), ("-1.25", -125), ("", None)],
)
def test_parse_money(raw, cents):
    assert parse_money_cents(raw) == cents


@pytest.mark.parametrize("raw", ["$5.99", "1.999", "abc", "1,000.00", "5."])
def test_parse_money_refuses_other_formats(raw):
    with pytest.raises(ValueError):
        parse_money_cents(raw)


@pytest.mark.parametrize(
    ("raw", "expected"),
    [("06:57 PM", "18:57"), ("12:30 PM", "12:30"), ("12:05 AM", "00:05"), ("", None)],
)
def test_parse_time(raw, expected):
    assert parse_time(raw) == expected


def test_parse_discounts_keeps_order_and_repeats():
    assert parse_discounts("Savings:0.68|Savings:0.07|Sale Savings:0.22") == [
        ("Savings", 68),
        ("Savings", 7),
        ("Sale Savings", 22),
    ]
    assert parse_discounts("") == []


@pytest.mark.parametrize("raw", ["Savings", ":0.50", "Savings:abc", "Savings:0.50|"])
def test_parse_discounts_refuses_malformed(raw):
    with pytest.raises(ValueError):
        parse_discounts(raw)


def test_parse_basket_discounts():
    assert parse_basket_discounts("Calculated:5.00") == 500
    assert parse_basket_discounts("") is None


# Import -------------------------------------------------------------------------------------


def test_import_loads_receipts_and_line_items(conn):
    result = import_csv(conn, RECEIPTS, LINE_ITEMS)
    assert result.receipts_imported == 3
    assert result.receipts_skipped == 0
    assert result.line_items_imported == 11
    assert result.receipts_without_items == []

    receipt = conn.execute(
        "SELECT r.*, s.vendor_store_id, s.address, s.city FROM receipts r"
        " JOIN stores s ON s.id = r.store_id WHERE vendor_receipt_id = '900000000001'"
    ).fetchone()
    assert receipt["vendor"] == "safeway"
    assert receipt["purchase_date"] == "2026-01-03"
    assert receipt["purchase_time"] == "18:57"
    assert receipt["vendor_store_id"] == "9999"
    assert receipt["address"] == "1 Example Way"
    assert receipt["city"] == "Example City"
    assert receipt["item_count"] == 6
    assert receipt["regular_total_cents"] == 3098
    assert receipt["discount_total_cents"] == 200
    assert receipt["final_total_cents"] == 2958
    assert receipt["tax_cents"] == 60
    assert receipt["basket_discount_cents"] is None
    assert receipt["source"] == "csv"

    second = conn.execute(
        "SELECT tax_cents, basket_discount_cents FROM receipts"
        " WHERE vendor_receipt_id = '900000000002'"
    ).fetchone()
    assert tuple(second) == (0, 500)
    assert count(conn, "stores") == 1


def test_repeated_rows_are_separate_units_with_their_own_discounts(conn):
    import_csv(conn, RECEIPTS, LINE_ITEMS)
    rows = conn.execute(
        "SELECT li.id, li.line_no, li.discount_cents, li.reduced_price_cents FROM line_items li"
        " JOIN receipts r ON r.id = li.receipt_id"
        " WHERE r.vendor_receipt_id = '900000000001' AND li.bpn = '100000001'"
        " ORDER BY li.line_no"
    ).fetchall()
    assert [tuple(r)[1:] for r in rows] == [(1, 200, 699), (2, 0, 899)]

    discounts = conn.execute(
        "SELECT seq, discount_type, amount_cents FROM line_item_discounts"
        " WHERE line_item_id = ? ORDER BY seq",
        (rows[0]["id"],),
    ).fetchall()
    assert [tuple(d) for d in discounts] == [
        (1, "Savings", 68),
        (2, "Savings", 7),
        (3, "Sale Savings", 125),
    ]
    assert count(conn, "line_item_discounts") == 4


def test_weight_items_keep_their_weight(conn):
    import_csv(conn, RECEIPTS, LINE_ITEMS)
    row = conn.execute(
        "SELECT quantity, weight_item, bpn, reduced_total_cents FROM line_items WHERE upc = '4048'"
    ).fetchone()
    assert tuple(row) == (1.45, 1, None, 187)


def test_products_are_keyed_by_bpn_then_upc_and_flagged(conn):
    import_csv(conn, RECEIPTS, LINE_ITEMS)
    products = {
        row["product_key"]: row
        for row in conn.execute("SELECT * FROM products WHERE vendor = 'safeway'")
    }
    assert set(products) == {
        "bpn:100000001",
        "bpn:100000002",
        "bpn:100000003",
        "upc:4048",
        "upc:22147",
        "upc:9411",
        "upc:000000009999",
        "upc:22986",
        "upc:5958",
    }
    flagged = {key for key, row in products.items() if row["is_non_product"]}
    assert flagged == {"upc:22147", "upc:9411", "upc:22986", "upc:5958"}
    assert products["upc:000000009999"]["name"] == "Item name not found"

    cola_lines = conn.execute(
        "SELECT count(*) FROM line_items WHERE product_id = ?",
        (products["bpn:100000001"]["id"],),
    ).fetchone()[0]
    assert cola_lines == 3


def test_import_is_idempotent(conn):
    import_csv(conn, RECEIPTS, LINE_ITEMS)
    before = table_counts(conn)
    again = import_csv(conn, RECEIPTS, LINE_ITEMS)
    assert (again.receipts_imported, again.receipts_skipped, again.line_items_imported) == (
        0,
        3,
        0,
    )
    assert table_counts(conn) == before


def test_overlapping_export_adds_only_new_receipts(conn, tmp_path):
    import_csv(conn, RECEIPTS, LINE_ITEMS)
    receipts = read_rows(RECEIPTS)
    items = read_rows(LINE_ITEMS)
    new_receipt = {**receipts[0], "receipt_id": "900000000004", "date": "2026-01-24"}
    new_item = {**items[3], "receipt_id": "900000000004", "date": "2026-01-24"}
    receipts_file = write_rows(tmp_path / "r.csv", RECEIPT_COLUMNS, [receipts[0], new_receipt])
    items_file = write_rows(tmp_path / "li.csv", LINE_ITEM_COLUMNS, [items[0], new_item])

    result = import_csv(conn, receipts_file, items_file)
    assert (result.receipts_imported, result.receipts_skipped, result.line_items_imported) == (
        1,
        1,
        1,
    )
    assert count(conn, "receipts") == 4
    assert count(conn, "products") == 9


def test_receipt_already_sent_by_extension_is_skipped(conn):
    conn.execute(
        "INSERT INTO receipts (vendor, vendor_receipt_id, purchase_date, source, imported_at)"
        " VALUES ('safeway', '900000000002', '2026-01-10', 'extension', '2026-01-11T00:00:00Z')"
    )
    conn.commit()
    result = import_csv(conn, RECEIPTS, LINE_ITEMS)
    assert (result.receipts_imported, result.receipts_skipped) == (2, 1)
    source = conn.execute(
        "SELECT source FROM receipts WHERE vendor_receipt_id = '900000000002'"
    ).fetchone()[0]
    assert source == "extension"


def test_real_name_replaces_placeholder(conn, tmp_path):
    receipts = read_rows(RECEIPTS)[:2]
    items = [row for row in read_rows(LINE_ITEMS) if row["upc"] == "000000009999"]
    named = {**items[0], "receipt_id": receipts[0]["receipt_id"], "name": "Example Salsa"}
    import_csv(
        conn,
        write_rows(tmp_path / "r.csv", RECEIPT_COLUMNS, receipts),
        write_rows(tmp_path / "li.csv", LINE_ITEM_COLUMNS, [items[0], named]),
    )
    names = conn.execute("SELECT name FROM products WHERE upc = '000000009999'").fetchall()
    assert [n[0] for n in names] == ["Example Salsa"]


def test_receipt_without_line_items_is_reported(conn, tmp_path):
    items = [row for row in read_rows(LINE_ITEMS) if row["receipt_id"] != "900000000003"]
    result = import_csv(conn, RECEIPTS, write_rows(tmp_path / "li.csv", LINE_ITEM_COLUMNS, items))
    assert result.receipts_imported == 3
    assert result.receipts_without_items == ["900000000003"]


def test_unknown_vendor_is_refused(conn):
    with pytest.raises(CsvImportError, match="unknown vendor"):
        import_csv(conn, RECEIPTS, LINE_ITEMS, vendor="nobody")
    assert count(conn, "receipts") == 0


def _broken_receipts(rows):
    rows[1]["time"] = "18:57"
    return rows


def _broken_items_weight(rows):
    rows[2]["weight_item"] = "yes"
    return rows


def _broken_items_money(rows):
    rows[4]["regular_price"] = "0.105"
    return rows


def _broken_items_orphan(rows):
    rows.append({**rows[0], "receipt_id": "900000000077"})
    return rows


def _broken_items_upc(rows):
    rows[1]["upc"] = ""
    return rows


def _duplicate_receipt(rows):
    rows.append(dict(rows[0]))
    return rows


@pytest.mark.parametrize(
    ("break_receipts", "break_items", "message"),
    [
        (_broken_receipts, None, "receipts.csv line 3, column time"),
        (_duplicate_receipt, None, "receipt 900000000001 repeated"),
        (None, _broken_items_weight, "line_items.csv line 4, column weight_item"),
        (None, _broken_items_money, "line_items.csv line 6, column regular_price"),
        (None, _broken_items_orphan, "not in receipts.csv: 900000000077"),
        (None, _broken_items_upc, "line_items.csv line 3, column upc: empty"),
    ],
)
def test_bad_files_import_nothing(conn, tmp_path, break_receipts, break_items, message):
    receipts = read_rows(RECEIPTS)
    items = read_rows(LINE_ITEMS)
    if break_receipts:
        receipts = break_receipts(receipts)
    if break_items:
        items = break_items(items)
    receipts_file = write_rows(tmp_path / "receipts.csv", RECEIPT_COLUMNS, receipts)
    items_file = write_rows(tmp_path / "line_items.csv", LINE_ITEM_COLUMNS, items)
    with pytest.raises(CsvImportError, match=message):
        import_csv(conn, receipts_file, items_file)
    assert table_counts(conn) == dict.fromkeys(table_counts(conn), 0)


def test_missing_column_is_refused(conn, tmp_path):
    columns = [c for c in RECEIPT_COLUMNS if c != "final_total"]
    rows = [{c: r[c] for c in columns} for r in read_rows(RECEIPTS)]
    with pytest.raises(CsvImportError, match="missing columns: final_total"):
        import_csv(conn, write_rows(tmp_path / "r.csv", columns, rows), LINE_ITEMS)
    assert count(conn, "receipts") == 0


@pytest.mark.parametrize(("extra", "message"), [(",x", "too many fields"), (None, "too few")])
def test_ragged_rows_are_refused(conn, tmp_path, extra, message):
    lines = RECEIPTS.read_text().splitlines()
    if extra:
        lines[1] += extra
    else:
        lines[1] = lines[1].rsplit(",", 3)[0]
    path = tmp_path / "receipts.csv"
    path.write_text("\n".join(lines) + "\n")
    with pytest.raises(CsvImportError, match=f"receipts.csv line 2: {message}"):
        import_csv(conn, path, LINE_ITEMS)
    assert count(conn, "receipts") == 0


def test_extra_columns_and_byte_order_mark_are_accepted(conn, tmp_path):
    rows = [{**r, "extra": "x"} for r in read_rows(RECEIPTS)]
    path = write_rows(tmp_path / "r.csv", [*RECEIPT_COLUMNS, "extra"], rows)
    path.write_bytes(b"\xef\xbb\xbf" + path.read_bytes())
    assert import_csv(conn, path, LINE_ITEMS).receipts_imported == 3


# Command line -------------------------------------------------------------------------------


def test_cli_import_csv(tmp_path, capsys):
    db_file = tmp_path / "cli.db"
    args = ["import-csv", "--receipts", str(RECEIPTS), "--line-items", str(LINE_ITEMS)]
    assert cli.main([*args, "--db", str(db_file)]) == 0
    assert "receipts: 3 imported, 0 already present; line items: 11 imported" in (
        capsys.readouterr().out
    )
    assert cli.main([*args, "--db", str(db_file)]) == 0
    assert "receipts: 0 imported, 3 already present" in capsys.readouterr().out


def test_cli_reports_bad_file_and_exits_nonzero(tmp_path, capsys):
    bad = tmp_path / "receipts.csv"
    shutil.copy(RECEIPTS, bad)
    bad.write_text(bad.read_text().replace("06:57 PM", "late"))
    args = ["import-csv", "--receipts", str(bad), "--line-items", str(LINE_ITEMS)]
    code = cli.main([*args, "--db", str(tmp_path / "cli.db")])
    assert code == 1
    assert "nothing was imported" in capsys.readouterr().err


def test_cli_uses_configured_database(tmp_path, monkeypatch, capsys):
    db_file = tmp_path / "from-env.db"
    monkeypatch.setenv("COUPON_CLIPPER_DB", str(db_file))
    assert cli.main(["migrate"]) == 0
    assert capsys.readouterr().out.strip() == f"schema version {db_module.latest_version()}"
    assert db_file.exists()
