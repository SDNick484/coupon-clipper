"""Account fingerprints: one account per store (v2 design section 5.2).

Each vendor gets a random salt, created the first time the extension asks for it and the same
afterwards. The extension computes ``HMAC-SHA-256(key=bytes.fromhex(salt), msg=account_id
as UTF-8)`` inside the page and sends only the digest, as 64 lowercase hex digits, in the
``X-Account-Fingerprint`` header of every ingest request for that vendor. The raw account ID
never leaves the page.

* No pin yet: the digest is pinned.
* Same digest as the pin: the request goes ahead.
* Different digest: ``AccountMismatch``; the route answers 409 and writes nothing.
* No header: the request goes ahead unchecked, as in v1, so an extension that predates the
  fingerprint keeps working.

Only ``coupon-clipper repin`` clears a pin (``clear_pin``); no HTTP route does.

Nothing here commits: callers run these inside their own write transaction, so a refused or
failed request leaves no pin behind.
"""

from __future__ import annotations

import hmac
import re
import secrets
import sqlite3

from coupon_clipper.db import utc_now

HEADER = "X-Account-Fingerprint"
DIGEST = re.compile(r"[0-9a-f]{64}")


class AccountMismatch(Exception):
    """The request's fingerprint differs from the vendor's pinned one."""

    def __init__(self, vendor: str):
        super().__init__(f"account_mismatch for {vendor}")
        self.vendor = vendor


def get_or_create_salt(conn: sqlite3.Connection, vendor: str) -> str:
    """The vendor's salt, created on first use. Run inside a write transaction."""
    conn.execute(
        "INSERT INTO account_fingerprints (vendor, salt, salt_created) VALUES (?, ?, ?)"
        " ON CONFLICT (vendor) DO NOTHING",
        (vendor, secrets.token_hex(32), utc_now()),
    )
    return conn.execute(
        "SELECT salt FROM account_fingerprints WHERE vendor = ?", (vendor,)
    ).fetchone()[0]


def digest(salt: str, account_id: str) -> str:
    """What the extension sends: HMAC-SHA-256 of the account ID keyed with the salt's bytes."""
    return hmac.new(bytes.fromhex(salt), account_id.encode("utf-8"), "sha256").hexdigest()


def check(conn: sqlite3.Connection, vendor: str, fingerprint: str | None) -> str:
    """Apply the rule in the module docstring inside the caller's write transaction.

    Returns ``"unchecked"`` (no header), ``"pinned"`` (this request pinned it), or
    ``"match"``. Raises ``AccountMismatch``. ``fingerprint`` must already be a valid digest.
    """
    if fingerprint is None:
        return "unchecked"
    # The extension asks for the salt before it can compute a digest, so the row normally
    # exists already. If it does not, it is created here and the digest pinned all the same.
    get_or_create_salt(conn, vendor)
    pinned = conn.execute(
        "SELECT pinned_digest FROM account_fingerprints WHERE vendor = ?", (vendor,)
    ).fetchone()[0]
    if pinned is None:
        conn.execute(
            "UPDATE account_fingerprints SET pinned_digest = ?, pinned_at = ? WHERE vendor = ?",
            (fingerprint, utc_now(), vendor),
        )
        return "pinned"
    if not hmac.compare_digest(pinned, fingerprint):
        raise AccountMismatch(vendor)
    return "match"


def clear_pin(conn: sqlite3.Connection, vendor: str) -> bool:
    """Clear the vendor's pin so the next request pins again. True if there was one.

    The salt stays, so the extension's digest for the same account does not change.
    """
    return (
        conn.execute(
            "UPDATE account_fingerprints SET pinned_digest = NULL, pinned_at = NULL"
            " WHERE vendor = ? AND pinned_digest IS NOT NULL",
            (vendor,),
        ).rowcount
        > 0
    )
