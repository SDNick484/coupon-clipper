import sqlite3

import pytest

from coupon_clipper import db as db_module
from coupon_clipper.db import Migration, MigrationError


def tables(conn):
    return [
        row[0]
        for row in conn.execute(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"
        )
    ]


def columns(conn, table):
    return [row["name"] for row in conn.execute(f"PRAGMA table_info({table})")]


@pytest.fixture
def fresh(tmp_path):
    conn = db_module.connect(tmp_path / "fresh.db")
    yield conn
    conn.close()


def test_migrations_are_numbered_without_gaps():
    migrations = db_module.load_migrations()
    assert [m.version for m in migrations] == list(range(1, len(migrations) + 1))
    assert migrations[0].name == "0001_initial.sql"


def test_fresh_database_migrates_to_latest(fresh):
    assert db_module.schema_version(fresh) == 0
    assert db_module.migrate(fresh) == db_module.latest_version()
    assert set(tables(fresh)) == {
        "vendors",
        "stores",
        "receipts",
        "line_items",
        "line_item_discounts",
        "products",
        "offers",
        "offer_products",
        "clip_events",
        "prices",
        "runs",
        "run_leases",
        "account_fingerprints",
    }


def test_every_table_carries_vendor(fresh):
    db_module.migrate(fresh)
    for table in tables(fresh):
        assert "vendor" in columns(fresh, table), table


def test_vendors_are_seeded(fresh):
    db_module.migrate(fresh)
    rows = fresh.execute("SELECT vendor, name FROM vendors ORDER BY rowid").fetchall()
    assert [tuple(row) for row in rows] == [
        ("safeway", "Safeway"),
        ("target", "Target"),
        ("lunardis", "Lunardi's"),
    ]


def test_migrate_is_idempotent(fresh):
    first = db_module.migrate(fresh)
    schema = fresh.execute("SELECT sql FROM sqlite_master ORDER BY name").fetchall()
    assert db_module.migrate(fresh) == first
    assert fresh.execute("SELECT sql FROM sqlite_master ORDER BY name").fetchall() == schema
    assert fresh.execute("SELECT count(*) FROM vendors").fetchone()[0] == 3


def test_pending_migrations_apply_on_top_of_existing(fresh):
    migrations = db_module.load_migrations()
    extra = Migration(len(migrations) + 1, "extra.sql", "CREATE TABLE extra (vendor TEXT);")
    db_module.migrate(fresh, migrations)
    assert db_module.migrate(fresh, [*migrations, extra]) == extra.version
    assert "extra" in tables(fresh)


def test_failed_migration_changes_nothing(fresh):
    migrations = db_module.load_migrations()
    broken = Migration(
        len(migrations) + 1,
        "broken.sql",
        "CREATE TABLE half_done (vendor TEXT);\nINSERT INTO no_such_table VALUES (1);\n",
    )
    with pytest.raises(sqlite3.OperationalError):
        db_module.migrate(fresh, [*migrations, broken])
    assert db_module.schema_version(fresh) == 0
    assert tables(fresh) == []
    assert not fresh.in_transaction


def test_database_newer_than_code_is_refused(fresh):
    db_module.migrate(fresh)
    fresh.execute("PRAGMA user_version = 999")
    with pytest.raises(MigrationError, match="newer than this code"):
        db_module.migrate(fresh)


def test_statement_splitter_keeps_trigger_bodies_whole():
    sql = (
        "-- a comment; with a semicolon\n"
        "CREATE TABLE t (vendor TEXT, n INTEGER);\n"
        "CREATE TRIGGER t_ins AFTER INSERT ON t BEGIN\n"
        "  UPDATE t SET n = 1;\n"
        "END;\n"
        "-- trailing comment\n"
    )
    statements = db_module._statements(sql)
    assert len(statements) == 2
    assert statements[1].startswith("CREATE TRIGGER") and statements[1].endswith("END;")


def test_foreign_keys_are_enforced(fresh):
    db_module.migrate(fresh)
    with pytest.raises(sqlite3.IntegrityError):
        fresh.execute(
            "INSERT INTO line_items (vendor, receipt_id, line_no, product_id, upc, name,"
            " quantity, weight_item) VALUES ('safeway', 12345, 1, 1, '1', 'x', 1, 0)"
        )


def test_child_rows_cannot_cross_vendors(fresh):
    db_module.migrate(fresh)
    fresh.execute("INSERT INTO vendors VALUES ('other', 'Other')")
    fresh.execute(
        "INSERT INTO receipts (vendor, vendor_receipt_id, purchase_date, source, imported_at)"
        " VALUES ('safeway', 'r1', '2026-01-01', 'csv', '2026-01-01T00:00:00Z')"
    )
    fresh.execute(
        "INSERT INTO products (vendor, product_key, upc, name, first_seen)"
        " VALUES ('other', 'upc:1', '1', 'x', '2026-01-01T00:00:00Z')"
    )
    with pytest.raises(sqlite3.IntegrityError):
        fresh.execute(
            "INSERT INTO line_items (vendor, receipt_id, line_no, product_id, upc, name,"
            " quantity, weight_item) VALUES ('other', 1, 1, 1, '1', 'x', 1, 0)"
        )


def test_only_one_preferred_store_per_vendor(fresh):
    db_module.migrate(fresh)
    insert = (
        "INSERT INTO stores (vendor, vendor_store_id, preferred, first_seen)"
        " VALUES ('safeway', ?, ?, '2026-01-01T00:00:00Z')"
    )
    fresh.execute(insert, ("9998", 1))
    fresh.execute(insert, ("9997", 0))
    with pytest.raises(sqlite3.IntegrityError):
        fresh.execute(insert, ("9999", 1))


def test_product_key_must_name_bpn_or_upc(fresh):
    db_module.migrate(fresh)
    with pytest.raises(sqlite3.IntegrityError):
        fresh.execute(
            "INSERT INTO products (vendor, product_key, name, first_seen)"
            " VALUES ('safeway', '12345', 'x', '2026-01-01T00:00:00Z')"
        )


def test_run_errors_must_be_json(fresh):
    db_module.migrate(fresh)
    insert = (
        "INSERT INTO runs (vendor, machine, started_at, status, errors, received_at)"
        " VALUES ('safeway', 'laptop', ?, 'ok', ?, '2026-01-01T00:00:00Z')"
    )
    fresh.execute(insert, ("2026-01-01T00:00:00Z", '[{"status": 500}]'))
    with pytest.raises(sqlite3.IntegrityError):
        fresh.execute(insert, ("2026-01-02T00:00:00Z", "not json"))


def test_connection_settings(fresh):
    assert fresh.execute("PRAGMA foreign_keys").fetchone()[0] == 1
    assert fresh.execute("PRAGMA journal_mode").fetchone()[0] == "wal"


def test_app_start_up_migrates_its_database(app, db, api):
    assert db_module.schema_version(db) == db_module.latest_version()
    response = api.get("/healthz")
    assert response.status_code == 200
    assert response.get_json() == {
        "status": "ok",
        "schema_version": db_module.latest_version(),
    }


# Migration 0002: more than one store (v2 design section 6.1) ---------------------------------

V1_TABLES = (
    "stores",
    "receipts",
    "products",
    "line_items",
    "line_item_discounts",
    "offers",
    "offer_products",
    "clip_events",
    "prices",
    "runs",
)


def _v1_database(conn):
    """A database at schema 1 holding one of every Safeway row, with ids that are not 1."""
    db_module.migrate(conn, db_module.load_migrations()[:1])
    at = "2026-01-01T00:00:00Z"
    statements = [
        (
            "INSERT INTO stores (id, vendor, vendor_store_id, first_seen) VALUES (5, 'safeway',"
            " '9999', ?)",
            (at,),
        ),
        (
            "INSERT INTO receipts (id, vendor, vendor_receipt_id, purchase_date, store_id, source,"
            " imported_at) VALUES (17, 'safeway', '900000000101', '2026-01-01', 5, 'csv', ?)",
            (at,),
        ),
        (
            "INSERT INTO products (id, vendor, product_key, bpn, upc, name, department, brand,"
            " first_seen) VALUES (41, 'safeway', 'bpn:100000001', '100000001', '000000001001',"
            " 'Example Diet Cola', 'Beverages', 'Example', ?)",
            (at,),
        ),
        (
            "INSERT INTO products (id, vendor, product_key, upc, name, first_seen)"
            " VALUES (42, 'safeway', 'upc:4048', '4048', 'Example Bananas', ?)",
            (at,),
        ),
        (
            "INSERT INTO line_items (id, vendor, receipt_id, line_no, product_id, upc, bpn, name,"
            " quantity, weight_item, regular_price_cents) VALUES (77, 'safeway', 17, 1, 41,"
            " '000000001001', '100000001', 'Example Diet Cola', 1, 0, 899)",
            (),
        ),
        (
            "INSERT INTO line_items (id, vendor, receipt_id, line_no, product_id, upc, name,"
            " quantity, weight_item) VALUES (78, 'safeway', 17, 2, 42, '4048', 'Example Bananas',"
            " 1.45, 1)",
            (),
        ),
        (
            "INSERT INTO line_item_discounts (id, vendor, line_item_id, seq, discount_type,"
            " amount_cents) VALUES (90, 'safeway', 77, 1, 'Savings', 75)",
            (),
        ),
        (
            "INSERT INTO offers (id, vendor, vendor_offer_id, program, first_seen, last_seen,"
            " status, clip_eligible) VALUES (60, 'safeway', '1000001', 'MF', ?, ?, 'clipped', 1)",
            (at, at),
        ),
        (
            "INSERT INTO offers (id, vendor, vendor_offer_id, program, first_seen, last_seen,"
            " status, clip_eligible) VALUES (61, 'safeway', '1000002', 'SC', ?, ?, 'clipped', 1)",
            (at, at),
        ),
        (
            "INSERT INTO offers (id, vendor, vendor_offer_id, program, first_seen, last_seen,"
            " status, clip_eligible) VALUES (62, 'safeway', '1000003', 'SC', ?, ?, 'unclipped', 1)",
            (at, at),
        ),
        (
            "INSERT INTO offer_products (vendor, offer_id, product_id) VALUES ('safeway', 60, 41)",
            (),
        ),
        (
            "INSERT INTO runs (id, vendor, machine, started_at, status, received_at)"
            " VALUES (8, 'safeway', 'laptop', ?, 'ok', ?)",
            (at, at),
        ),
        (
            "INSERT INTO clip_events (id, vendor, vendor_offer_id, offer_id, run_id, clipped_at,"
            " result, machine) VALUES (30, 'safeway', '1000001', 60, 8, ?, 'ok', 'laptop')",
            (at,),
        ),
        (
            "INSERT INTO prices (id, vendor, product_id, store_id, observed_at, sale_price_cents,"
            " source, offer_id) VALUES (12, 'safeway', 41, 5, ?, 699, 'offer', 60)",
            (at,),
        ),
    ]
    for sql, params in statements:
        conn.execute(sql, params)
    conn.commit()


def _rows(conn, table):
    return [dict(row) for row in conn.execute(f"SELECT * FROM {table} ORDER BY rowid")]


def test_safeway_rows_survive_the_rebuild_with_the_same_ids(fresh):
    _v1_database(fresh)
    before = {table: _rows(fresh, table) for table in V1_TABLES}
    assert db_module.migrate(fresh) == db_module.latest_version()
    for table in V1_TABLES:
        after = _rows(fresh, table)
        # Every v1 column keeps its value; new columns are added alongside.
        assert [{k: row[k] for k in before[table][0]} for row in after] == before[table], table
    # The rebuild's DROP did not cascade into child rows, and nothing points nowhere.
    assert fresh.execute("SELECT count(*) FROM line_item_discounts").fetchone()[0] == 1
    assert fresh.execute("SELECT count(*) FROM offer_products").fetchone()[0] == 1
    assert fresh.execute("PRAGMA foreign_key_check").fetchall() == []
    # Enforcement is back on for the connection's later work.
    assert fresh.execute("PRAGMA foreign_keys").fetchone()[0] == 1
    with pytest.raises(sqlite3.IntegrityError):
        fresh.execute("DELETE FROM products WHERE id = 41")


def test_rebuilt_tables_keep_their_constraints_and_indexes(fresh):
    db_module.migrate(fresh)
    indexes = {row[0] for row in fresh.execute("SELECT name FROM sqlite_master WHERE type='index'")}
    assert {"products_by_upc", "products_by_tcin", "line_items_by_product"} <= indexes
    assert "products_new" not in tables(fresh)
    assert "line_items_new" not in tables(fresh)
    fresh.execute(
        "INSERT INTO products (vendor, product_key, name, first_seen)"
        " VALUES ('safeway', 'upc:1', 'x', '2026-01-01T00:00:00Z')"
    )
    with pytest.raises(sqlite3.IntegrityError):
        fresh.execute(
            "INSERT INTO products (vendor, product_key, name, first_seen)"
            " VALUES ('safeway', 'upc:1', 'y', '2026-01-01T00:00:00Z')"
        )


def test_saved_by_is_backfilled_from_clip_events(fresh):
    _v1_database(fresh)
    db_module.migrate(fresh)
    saved = dict(fresh.execute("SELECT vendor_offer_id, saved_by FROM offers").fetchall())
    assert saved == {"1000001": "extension", "1000002": "person", "1000003": None}
    assert fresh.execute("SELECT action FROM clip_events").fetchone()[0] == "clip"


def test_new_columns(fresh):
    db_module.migrate(fresh)
    assert {"tcin", "dpci"} <= set(columns(fresh, "products"))
    assert {"tcin", "dpci"} <= set(columns(fresh, "line_items"))
    assert {
        "saved_by",
        "is_storewide",
        "redemption_limit",
        "auto_applied",
        "no_resave_since",
    } <= set(columns(fresh, "offers"))
    assert "action" in columns(fresh, "clip_events")
    assert {"account_label", "capacity_slots", "capacity_filled"} <= set(columns(fresh, "runs"))


@pytest.mark.parametrize(
    "key", ["bpn:100000001", "upc:000000001001", "tcin:00000001", "name:example diet cola"]
)
def test_product_keys_accepted(fresh, key):
    db_module.migrate(fresh)
    fresh.execute(
        "INSERT INTO products (vendor, product_key, name, first_seen)"
        " VALUES ('target', ?, 'x', '2026-01-01T00:00:00Z')",
        (key,),
    )


@pytest.mark.parametrize("key", ["tcin:", "name:", "dpci:086-03-9018", "TCIN:1", "00000001", ""])
def test_bad_product_keys_rejected(fresh, key):
    db_module.migrate(fresh)
    with pytest.raises(sqlite3.IntegrityError):
        fresh.execute(
            "INSERT INTO products (vendor, product_key, name, first_seen)"
            " VALUES ('target', ?, 'x', '2026-01-01T00:00:00Z')",
            (key,),
        )


def test_line_item_upc_may_be_null(fresh):
    db_module.migrate(fresh)
    fresh.execute(
        "INSERT INTO receipts (id, vendor, vendor_receipt_id, purchase_date, source, imported_at)"
        " VALUES (1, 'target', 'r1', '2026-01-01', 'extension', '2026-01-01T00:00:00Z')"
    )
    fresh.execute(
        "INSERT INTO products (id, vendor, product_key, tcin, name, first_seen)"
        " VALUES (1, 'target', 'tcin:00000001', '00000001', 'x', '2026-01-01T00:00:00Z')"
    )
    fresh.execute(
        "INSERT INTO line_items (vendor, receipt_id, line_no, product_id, tcin, dpci, name,"
        " quantity, weight_item) VALUES ('target', 1, 1, 1, '00000001', '000-00-0001', 'x', 1, 0)"
    )


@pytest.mark.parametrize(
    ("table", "column", "value"),
    [
        ("offers", "saved_by", "spouse"),
        ("offers", "is_storewide", 2),
        ("offers", "auto_applied", -1),
        ("offers", "redemption_limit", -1),
        ("clip_events", "action", "save"),
        ("runs", "account_label", "x" * 61),
        ("runs", "capacity_slots", -1),
    ],
)
def test_new_column_checks(fresh, table, column, value):
    db_module.migrate(fresh)
    at = "2026-01-01T00:00:00Z"
    rows = {
        "offers": (
            "INSERT INTO offers (vendor, vendor_offer_id, program, first_seen, last_seen, status,"
            f" clip_eligible, {column}) VALUES ('target', '1', 'circle_coupon', ?, ?, 'clipped',"
            " 1, ?)",
            (at, at, value),
        ),
        "clip_events": (
            "INSERT INTO clip_events (vendor, vendor_offer_id, clipped_at, result, machine,"
            f" {column}) VALUES ('target', '1', ?, 'ok', 'laptop', ?)",
            (at, value),
        ),
        "runs": (
            f"INSERT INTO runs (vendor, machine, started_at, status, received_at, {column})"
            " VALUES ('target', 'laptop', ?, 'ok', ?, ?)",
            (at, at, value),
        ),
    }
    sql, params = rows[table]
    with pytest.raises(sqlite3.IntegrityError):
        fresh.execute(sql, params)


@pytest.mark.parametrize(
    ("salt", "digest", "pinned_at"),
    [
        ("A" * 64, None, None),
        ("a" * 63, None, None),
        ("a" * 64, "g" * 64, "2026-01-01T00:00:00Z"),
        ("a" * 64, "b" * 64, None),
    ],
)
def test_fingerprint_table_checks(fresh, salt, digest, pinned_at):
    db_module.migrate(fresh)
    with pytest.raises(sqlite3.IntegrityError):
        fresh.execute(
            "INSERT INTO account_fingerprints (vendor, salt, salt_created, pinned_digest,"
            " pinned_at) VALUES ('target', ?, '2026-01-01T00:00:00Z', ?, ?)",
            (salt, digest, pinned_at),
        )


def test_migration_restores_foreign_keys_after_a_failure(fresh):
    migrations = db_module.load_migrations()
    broken = Migration(len(migrations) + 1, "broken.sql", "INSERT INTO no_such_table VALUES (1);")
    with pytest.raises(sqlite3.OperationalError):
        db_module.migrate(fresh, [*migrations, broken])
    assert fresh.execute("PRAGMA foreign_keys").fetchone()[0] == 1


def test_migration_refuses_dangling_references(fresh):
    migrations = db_module.load_migrations()
    dangling = Migration(
        len(migrations) + 1,
        "dangling.sql",
        "INSERT INTO stores (vendor, vendor_store_id, first_seen)"
        " VALUES ('nosuch', '1', '2026-01-01T00:00:00Z');",
    )
    with pytest.raises(MigrationError, match="foreign key violations"):
        db_module.migrate(fresh, [*migrations, dangling])
    assert db_module.schema_version(fresh) == 0


# Migration 0003: Target's redeemed_count (v2 design section 6.3) --------------------------------


def test_redeemed_count_column(fresh):
    db_module.migrate(fresh)
    assert "redeemed_count" in columns(fresh, "offers")
    at = "2026-01-01T00:00:00Z"
    insert = (
        "INSERT INTO offers (vendor, vendor_offer_id, program, first_seen, last_seen, status,"
        " clip_eligible, redemption_limit, redeemed_count)"
        " VALUES ('target', ?, 'circle_coupon', ?, ?, 'clipped', 1, 2, ?)"
    )
    fresh.execute(insert, ("9000001", at, at, 1))
    fresh.execute(insert, ("9000002", at, at, None))
    with pytest.raises(sqlite3.IntegrityError):
        fresh.execute(insert, ("9000003", at, at, -1))
