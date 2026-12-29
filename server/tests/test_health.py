"""``/healthz``, the one route answered without a login, and what moved behind the auth rule."""

import sys
from pathlib import Path

import pytest

from coupon_clipper import auth, health
from coupon_clipper import db as db_module

SHA = "0123456789abcdef0123456789abcdef01234567"
OTHER_SHA = "89abcdef0123456789abcdef0123456789abcdef"

# Every kind of caller: signed in, on the LAN, and with no login or a bad one.
CALLERS = [
    pytest.param({"via": "lan"}, id="lan"),
    pytest.param({"via": "tunnel"}, id="signed-in"),
    pytest.param({"via": "tunnel", "jwt": None}, id="tunnel-no-login"),
    pytest.param({"via": "tunnel", "jwt": "not.a.token"}, id="tunnel-bad-token"),
    pytest.param({"via": "outside"}, id="outside-no-login"),
]


@pytest.fixture
def commit_file(tmp_path):
    return tmp_path / "COMMIT"


@pytest.fixture
def app_config(app_config, commit_file):
    return {**app_config, "COMMIT_FILE": commit_file}


@pytest.mark.parametrize("caller", CALLERS)
def test_healthz_gives_everyone_the_status_and_the_commit_only(api, commit_file, caller):
    commit_file.write_text(f"{SHA}\nexample/coupon-clipper\n")
    response = api.get("/healthz", **caller)
    assert response.status_code == 200
    assert response.get_json() == {"status": "ok", "commit": SHA}


@pytest.mark.parametrize("caller", CALLERS)
def test_healthz_without_a_commit_file_gives_the_status_only(api, caller):
    response = api.get("/healthz", **caller)
    assert response.status_code == 200
    assert response.get_json() == {"status": "ok"}


def test_healthz_reads_the_commit_on_every_request(api, commit_file):
    commit_file.write_text(f"{SHA}\n")
    assert api.get("/healthz").get_json()["commit"] == SHA
    commit_file.write_text(OTHER_SHA)  # no newline and no second line is fine too
    assert api.get("/healthz").get_json()["commit"] == OTHER_SHA
    commit_file.unlink()
    assert "commit" not in api.get("/healthz").get_json()


@pytest.mark.parametrize(
    "content",
    [
        b"",
        b"\n" + SHA.encode(),
        SHA[:39].encode(),
        SHA.encode() + b"0",
        SHA.upper().encode(),
        b" " + SHA.encode(),
        SHA.encode() + b"\r\n",
        b"g" * 40,
        b"\xff" * 40,
        SHA.encode() + b"\n" + b"x" * 1000,
    ],
)
def test_a_malformed_commit_file_is_left_out(api, commit_file, content):
    commit_file.write_bytes(content)
    assert api.get("/healthz").get_json() == {"status": "ok"}


def test_a_commit_path_that_cannot_be_read_is_left_out(api, commit_file):
    commit_file.mkdir()
    assert api.get("/healthz").get_json() == {"status": "ok"}


def test_the_commit_file_is_beside_the_virtualenv_of_the_release_the_process_started_from(
    tmp_path, monkeypatch
):
    release = tmp_path / "releases" / SHA
    (release / "venv").mkdir(parents=True)
    current = tmp_path / "current"
    current.symlink_to(release)
    monkeypatch.setattr(sys, "prefix", str(current / "venv"))
    path = health.default_commit_file()
    # The release itself, not `current`: the link moves on while an old process still runs.
    assert path == release.resolve() / "COMMIT"


def test_the_app_uses_the_commit_file_of_its_own_virtualenv(app_config, build_app):
    del app_config["COMMIT_FILE"]
    app = build_app()
    assert app.config["COMMIT_FILE"] == Path(sys.prefix).resolve().parent / "COMMIT"


def test_healthz_is_not_ok_when_the_database_cannot_be_opened(app, make_api, tmp_path):
    app.config.update(DATABASE=str(tmp_path), PROPAGATE_EXCEPTIONS=False)  # a directory
    response = make_api(app).get("/healthz", via="outside")
    assert response.status_code == 500
    assert str(tmp_path) not in response.get_data(as_text=True)


# What stays behind the rule --------------------------------------------------------------------


def test_schema_version_needs_auth(api):
    expected = {"schema_version": db_module.latest_version()}
    assert api.get("/api/v1/schema-version").get_json() == expected
    assert api.get("/api/v1/schema-version", via="tunnel").get_json() == expected
    for caller in ({"via": "tunnel", "jwt": None}, {"via": "outside"}):
        response = api.get("/api/v1/schema-version", **caller)
        assert response.status_code == 401
        assert "schema_version" not in response.get_data(as_text=True)


def test_healthz_is_the_only_public_endpoint():
    assert {"health.healthz"} == auth.PUBLIC_ENDPOINTS


def test_every_other_route_refuses_a_caller_without_a_login(app, api):
    checked = 0
    for rule in app.url_map.iter_rules():
        path = rule.rule.replace("<path:filename>", "x")
        assert "<" not in path, f"give {rule.rule} a sample path here"
        for method in rule.methods:
            if rule.endpoint == "health.healthz" and method in ("GET", "HEAD"):
                continue
            response = api.open(method, path, via="outside")
            assert response.status_code == 401, f"{method} {path}"
            checked += 1
    assert checked > 10


@pytest.mark.parametrize("path", ["/healthz/", "//healthz", "/healthz/x", "/HEALTHZ"])
def test_only_the_exact_path_is_public(api, path):
    assert api.get(path, via="outside").status_code != 200


@pytest.mark.parametrize("method", ["POST", "PUT", "DELETE", "OPTIONS"])
def test_only_reading_healthz_is_public(api, method):
    assert api.open(method, "/healthz", via="outside").status_code == 401


def test_head_healthz_answers_like_get(api):
    response = api.open("HEAD", "/healthz", via="outside")
    assert (response.status_code, response.data) == (200, b"")
