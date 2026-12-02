"""``GET /healthz``: liveness and schema version. Behind the same auth rule as everything else."""

from __future__ import annotations

from flask import Blueprint, jsonify

from coupon_clipper import db

bp = Blueprint("health", __name__)


@bp.get("/healthz")
def healthz():
    return jsonify(status="ok", schema_version=db.schema_version(db.get_db()))
