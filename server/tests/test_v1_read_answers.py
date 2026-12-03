"""A read request with no ``vendor`` answers exactly as v1 did (v2 design section 6.4).

The live MCP sidecar sends no ``vendor`` and refuses an answer without a top-level
``freshness``, so until it moves to ``vendor=all`` (v2 build step 8) these answers must not
change by a byte. ``fixtures/v1_read_answers.json`` holds them as v1 itself produced them: it
was written by running this file as a script against main at de6ea07, the last v1 commit,
with that checkout's ``server/`` first on the import path:

    PYTHONPATH=<v1 checkout>/server python <v1 checkout>/server/tests/test_v1_read_answers.py \\
        --write server/tests/fixtures/v1_read_answers.json

(with this file copied into the v1 checkout's ``server/tests/``). Never regenerate it from
this branch: that would pin whatever the branch does, not what v1 did.

Every value is synthetic: store 9999, made-up UPCs and brands.
"""

from __future__ import annotations

import json
import sys
from datetime import UTC, datetime, timedelta
from pathlib import Path

from history_builder import History, iso

from coupon_clipper import read

GOLDEN = Path(__file__).parent / "fixtures" / "v1_read_answers.json"
FIXED_NOW = datetime(2026, 6, 1, 12, 0, tzinfo=UTC)

PATHS = [
    "/api/v1/summary",
    "/api/v1/deals",
    "/api/v1/deals?q=cola",
    "/api/v1/deals?tier=department",
    "/api/v1/deals?department=beverages&limit=1",
    "/api/v1/clips",
    "/api/v1/clips?days=31",
    "/api/v1/products?q=cola",
    "/api/v1/products?q=lime",
    "/api/v1/products?q=beverages&limit=5",
]


def build_history(conn) -> None:
    """Safeway history touching every part of the read answers: product, brand, and department
    deals, a sale price, basket and continuity offers, runs, a sign-out, and a clip failure
    streak long enough to warn."""
    history = History(conn)
    now = FIXED_NOW
    today = now.date()
    ends = iso(now + timedelta(days=5))
    history.buy(
        {"name": "Fizzo Diet Cola 12 Pack", "price": 899, "department": "Beverages"}, 6, today
    )
    history.buy({"name": "Fizzo Lemon Soda", "price": 499, "department": "Beverages"}, 2, today)
    history.buy(
        {"name": "Plain Limes", "price": 129, "qty": 1.5, "weight": True, "department": "Produce"},
        3,
        today,
    )
    history.buy({"name": "Crumbo Wheat Bread", "price": 449, "department": "Bakery"}, 4, today)
    history.receipt(
        today - timedelta(days=3), [{"name": "BAG CHARGE", "price": 10, "upc": "22147"}]
    )
    history.offer("EXP", brand="Fizzo", status="expired")
    cola = history.offer(
        "MF-1",
        brand="Fizzo",
        name="Fizzo Diet Cola 12 Pack",
        value_text="$2.00 OFF",
        ends_at=ends,
        status="clipped",
    )
    sale = history.offer(
        "PD-1",
        program="PD",
        name="Crumbo Wheat Bread",
        value_text="$3.49 Each",
        ends_at=ends,
    )
    history.price("Crumbo Wheat Bread", 349, now - timedelta(days=1), offer_id=sale)
    history.offer(
        "MF-2", brand="Fizzo", name="Fizzo Sparkling Water", value_text="$1.00 OFF", ends_at=ends
    )
    history.offer(
        "SC-1", name="Any Juice", category="Beverages", value_text="$0.50 OFF", ends_at=ends
    )
    history.offer(
        "W-1",
        program="PD",
        program_type="WOD_OR_POD",
        promo_subtype="WOD",
        name="$1 Off Your Purchase of $8 or More",
        value_text="$1.00 OFF",
        ends_at=ends,
    )
    history.offer(
        "C-1",
        program="SC",
        program_type="CONTINUITY",
        name="Spend $50 over several trips, get $5 off",
        value_text="$5.00 OFF",
        min_purchase_cents=5000,
        continuity_progress=12,
        continuity_target=50,
        continuity_units="dollars",
        ends_at=ends,
    )
    history.run(now - timedelta(hours=30), offers_clipped=1, offers_seen=7)
    history.run(now - timedelta(hours=3), status="signed_out", machine="desktop")
    history.clip("MF-1", now - timedelta(hours=30), offer_id=cola)
    for n in range(5):
        history.clip(
            f"SC-{n + 2}",
            now - timedelta(hours=29, minutes=-n),
            ok=False,
            http_status=429,
            error="too many requests",
        )
    history.clip("ANCIENT", now - timedelta(days=20))


def answers(client) -> dict[str, str]:
    """Each path's response body, exactly as sent (key order included), from the LAN."""
    found = {}
    for path in PATHS:
        response = client.get(path, environ_base={"REMOTE_ADDR": "192.0.2.10"})
        assert response.status_code == 200, (path, response.get_data(as_text=True))
        assert response.mimetype == "application/json"
        found[path] = response.get_data(as_text=True)
    return found


# Tests ----------------------------------------------------------------------------------------


def test_no_vendor_answers_are_exactly_v1s(client, db, monkeypatch):
    monkeypatch.setattr(read, "_now", lambda: FIXED_NOW)
    build_history(db)
    golden = json.loads(GOLDEN.read_text("utf-8"))
    found = answers(client)
    assert list(found) == list(golden)
    for path, body in golden.items():
        assert found[path] == body, path


def test_other_stores_do_not_change_the_no_vendor_answers(client, db, monkeypatch):
    monkeypatch.setattr(read, "_now", lambda: FIXED_NOW)
    build_history(db)
    before = answers(client)
    for vendor in ("target", "lunardis"):
        other = History(db, vendor)
        other.buy(
            {"name": "Fizzo Diet Cola 12 Pack", "price": 799, "department": "Beverages"},
            5,
            FIXED_NOW.date(),
        )
        other.offer(
            "MF-1",
            program="circle_coupon",
            brand="Fizzo",
            name="Fizzo Diet Cola 12 Pack",
            value_text="$3.00 OFF",
            ends_at=iso(FIXED_NOW + timedelta(days=2)),
        )
        other.run(FIXED_NOW - timedelta(days=12), status="clip_errors")
        other.clip("MF-1", FIXED_NOW - timedelta(hours=1), ok=False, http_status=500)
    assert answers(client) == before


# Writing the golden file (run against v1 only; see the module docstring) -----------------------


def _write(target: Path) -> None:
    import os
    import tempfile

    from coupon_clipper import db as db_module
    from coupon_clipper.app import create_app

    with tempfile.TemporaryDirectory() as tmp:
        os.environ["COUPON_CLIPPER_CONF"] = str(Path(tmp) / "no-such-conf")
        app = create_app(
            {
                "TESTING": True,
                "DATABASE": str(Path(tmp) / "v1.db"),
                "TRUSTED_NETWORKS": "192.0.2.0/24",
            }
        )
        read._now = lambda: FIXED_NOW
        conn = db_module.connect(app.config["DATABASE"])
        try:
            build_history(conn)
        finally:
            conn.close()
        found = answers(app.test_client())
    target.write_text(json.dumps(found, indent=1) + "\n", "utf-8")


if __name__ == "__main__":
    if sys.argv[1:2] != ["--write"] or len(sys.argv) != 3:
        sys.exit("usage: test_v1_read_answers.py --write FILE")
    _write(Path(sys.argv[2]))
