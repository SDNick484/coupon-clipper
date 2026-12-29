"""Application factory.

Run under any WSGI server with ``coupon_clipper.app:create_app()``.
"""

from __future__ import annotations

from collections.abc import Mapping

from flask import Flask

from coupon_clipper import auth, config, db, health, ingest, read, save_plan

# Global ceiling on request bodies. Routes that need less check their own limit.
MAX_CONTENT_LENGTH = 4 * 1024 * 1024


def create_app(test_config: Mapping[str, object] | None = None) -> Flask:
    app = Flask(__name__)
    app.config.update(config.app_config(config.load_settings()))
    app.config["MAX_CONTENT_LENGTH"] = MAX_CONTENT_LENGTH
    app.config["COMMIT_FILE"] = health.default_commit_file()
    app.json.sort_keys = False
    if test_config:
        app.config.update(test_config)

    db.init_app(app)
    auth.init_app(app)

    # One blueprint per area, one line each.
    app.register_blueprint(health.bp)
    app.register_blueprint(ingest.bp)
    app.register_blueprint(read.bp)
    app.register_blueprint(save_plan.bp)

    return app
