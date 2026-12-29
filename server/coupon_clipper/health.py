"""``GET /healthz``: liveness and the running commit, answered without a login.

It is the one route the auth rule lets through (``auth.PUBLIC_ENDPOINTS``), because the deployer
(ha-deploy, ``deploy/app.toml``) asks it which commit is running and has no login. Every caller,
signed in or not, gets the same two fields and nothing else:

* ``status``: ``"ok"``. The route opens the database first, so a server that cannot answers 500.
* ``commit``: the full SHA on the first line of the ``COMMIT`` file beside the running virtualenv
  (the installer or the deployer writes it). It is read on every request, and left out when the
  file is absent or its first line is not 40 lowercase hex digits.

``GET /api/v1/schema-version`` answers the database's schema version, behind the auth rule.
"""

from __future__ import annotations

import re
import sys
from pathlib import Path

from flask import Blueprint, current_app, jsonify

from coupon_clipper import db

bp = Blueprint("health", __name__)

_COMMIT = re.compile(rb"[0-9a-f]{40}")
# A SHA and an owner/name line are well under this; anything bigger is not a COMMIT file.
_COMMIT_FILE_MAX = 512


def default_commit_file() -> Path:
    """``COMMIT`` beside the virtualenv this process runs from.

    Resolved, and called once at start-up: under ha-deploy the virtualenv is reached through the
    ``current`` link, and a process that outlives a deploy must go on naming its own release, not
    the one the link has moved to.
    """
    return Path(sys.prefix).resolve().parent / "COMMIT"


def read_commit(path: Path) -> str | None:
    """The commit on the first line of ``path``, or None if it is not there or not a full SHA."""
    try:
        with path.open("rb") as file:
            raw = file.read(_COMMIT_FILE_MAX + 1)
    except OSError:
        return None
    first = raw.split(b"\n", 1)[0]
    if len(raw) > _COMMIT_FILE_MAX or not _COMMIT.fullmatch(first):
        return None
    return first.decode("ascii")


@bp.get("/healthz")
def healthz():
    db.schema_version(db.get_db())
    body = {"status": "ok"}
    commit = read_commit(current_app.config["COMMIT_FILE"])
    if commit:
        body["commit"] = commit
    return jsonify(body)


@bp.get("/api/v1/schema-version")
def schema_version():
    return jsonify(schema_version=db.schema_version(db.get_db()))
