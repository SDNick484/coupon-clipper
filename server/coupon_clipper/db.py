"""SQLite connections and schema migrations.

Migrations are numbered SQL files in ``coupon_clipper/migrations`` named ``NNNN_<what>.sql``.
The database's ``PRAGMA user_version`` holds the number of the last one applied. Each pending
migration runs inside one ``BEGIN IMMEDIATE`` transaction with the version bump, so a failure
leaves the database exactly as it was and two processes starting at once cannot both migrate.

Foreign key enforcement is off while migrations run, so a migration can rebuild a table the way
SQLite documents (create the new table, copy, drop the old one, rename) without the drop
cascading into child rows. ``PRAGMA foreign_key_check`` runs before the commit instead, and any
violation rolls the whole migration back. Enforcement is switched back on afterwards.
"""

from __future__ import annotations

import re
import sqlite3
from dataclasses import dataclass
from datetime import UTC, datetime
from importlib import resources
from pathlib import Path

from flask import Flask, current_app, g

_MIGRATION_NAME = re.compile(r"^(\d{4})_[a-z0-9_]+\.sql$")


class MigrationError(RuntimeError):
    """The migrations on disk or the database's schema version are not usable."""


@dataclass(frozen=True)
class Migration:
    version: int
    name: str
    sql: str


def utc_now() -> str:
    """Current time as UTC ISO 8601 with a Z suffix, the format every server timestamp uses."""
    return datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


def connect(path: str | Path) -> sqlite3.Connection:
    """Open a connection with the settings every caller needs."""
    path = str(path)
    if path != ":memory:":
        Path(path).parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(path, timeout=10)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    conn.execute("PRAGMA busy_timeout = 10000")
    if path != ":memory:":
        conn.execute("PRAGMA journal_mode = WAL")
    return conn


def load_migrations() -> list[Migration]:
    """Read the packaged migrations, checking they are numbered 1, 2, 3, ... with no gaps."""
    found: list[Migration] = []
    for entry in resources.files("coupon_clipper").joinpath("migrations").iterdir():
        if not entry.name.endswith(".sql"):
            continue
        match = _MIGRATION_NAME.match(entry.name)
        if not match:
            raise MigrationError(f"badly named migration file: {entry.name}")
        found.append(Migration(int(match.group(1)), entry.name, entry.read_text("utf-8")))
    found.sort(key=lambda m: m.version)
    for expected, migration in enumerate(found, start=1):
        if migration.version != expected:
            raise MigrationError(
                f"migrations must be numbered 1..N with no gaps; expected {expected:04d}, "
                f"found {migration.name}"
            )
    return found


def latest_version(migrations: list[Migration] | None = None) -> int:
    migrations = load_migrations() if migrations is None else migrations
    return migrations[-1].version if migrations else 0


def schema_version(conn: sqlite3.Connection) -> int:
    return conn.execute("PRAGMA user_version").fetchone()[0]


def _statements(sql: str) -> list[str]:
    """Split a script into complete statements (trigger bodies stay whole)."""
    statements: list[str] = []
    buffer = ""
    for line in sql.splitlines(keepends=True):
        buffer += line
        if sqlite3.complete_statement(buffer):
            if buffer.strip():
                statements.append(buffer.strip())
            buffer = ""
    if buffer.strip() and not all(
        ln.strip().startswith("--") or not ln.strip() for ln in buffer.splitlines()
    ):
        raise MigrationError(f"incomplete SQL statement at end of migration: {buffer.strip()!r}")
    return statements


def migrate(conn: sqlite3.Connection, migrations: list[Migration] | None = None) -> int:
    """Apply pending migrations and return the resulting schema version.

    Refuses to touch a database whose version is newer than this code knows about.
    """
    migrations = load_migrations() if migrations is None else migrations
    target = latest_version(migrations)
    if conn.in_transaction:
        raise MigrationError("migrate() needs a connection with no open transaction")
    enforcing = conn.execute("PRAGMA foreign_keys").fetchone()[0]
    # Has no effect inside a transaction, so it is set before BEGIN.
    conn.execute("PRAGMA foreign_keys = OFF")
    try:
        _migrate_locked(conn, migrations, target)
    finally:
        conn.execute(f"PRAGMA foreign_keys = {'ON' if enforcing else 'OFF'}")
    return schema_version(conn)


def _migrate_locked(conn: sqlite3.Connection, migrations: list[Migration], target: int) -> None:
    conn.execute("BEGIN IMMEDIATE")
    try:
        current = schema_version(conn)
        if current > target:
            raise MigrationError(
                f"database schema version {current} is newer than this code ({target}); "
                "upgrade coupon-clipper before using this database"
            )
        for migration in migrations:
            if migration.version <= current:
                continue
            for statement in _statements(migration.sql):
                conn.execute(statement)
            # PRAGMA cannot take a bound parameter; the version is an int we parsed.
            conn.execute(f"PRAGMA user_version = {int(migration.version)}")
        violations = conn.execute("PRAGMA foreign_key_check").fetchall()
        if violations:
            raise MigrationError(f"foreign key violations after migrating: {violations[:5]}")
        conn.commit()
    except BaseException:
        conn.rollback()
        raise


# Flask integration ---------------------------------------------------------------------------


def get_db() -> sqlite3.Connection:
    """The request's connection, opened on first use and closed at teardown."""
    if "db" not in g:
        g.db = connect(current_app.config["DATABASE"])
    return g.db


def close_db(_exc: BaseException | None = None) -> None:
    conn = g.pop("db", None)
    if conn is not None:
        conn.close()


def init_app(app: Flask) -> None:
    """Bring the database up to date at start-up and close connections after each request."""
    conn = connect(app.config["DATABASE"])
    try:
        migrate(conn)
    finally:
        conn.close()
    app.teardown_appcontext(close_db)
