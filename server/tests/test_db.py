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
    }


def test_every_table_carries_vendor(fresh):
    db_module.migrate(fresh)
    for table in tables(fresh):
        assert "vendor" in columns(fresh, table), table


def test_safeway_vendor_is_seeded(fresh):
    db_module.migrate(fresh)
    rows = fresh.execute("SELECT vendor, name FROM vendors").fetchall()
    assert [tuple(row) for row in rows] == [("safeway", "Safeway")]


def test_migrate_is_idempotent(fresh):
    first = db_module.migrate(fresh)
    schema = fresh.execute("SELECT sql FROM sqlite_master ORDER BY name").fetchall()
    assert db_module.migrate(fresh) == first
    assert fresh.execute("SELECT sql FROM sqlite_master ORDER BY name").fetchall() == schema
    assert fresh.execute("SELECT count(*) FROM vendors").fetchone()[0] == 1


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
