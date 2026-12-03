"""The LAN versus Access rule (design section 6.5, Auth)."""

import time

import jwt
import pytest
from flask import jsonify

from coupon_clipper import auth, config
from coupon_clipper.app import create_app


def add_whoami(app):
    """A throwaway route that reports the identity the auth hook settled on."""

    def whoami():
        identity = auth.current_identity()
        return jsonify(kind=identity.kind, subject=identity.subject)

    app.add_url_rule("/whoami", "whoami", whoami)
    return app


@pytest.fixture
def app(app_config):
    return add_whoami(create_app(app_config))


def whoami(api, **kwargs):
    response = api.get("/whoami", **kwargs)
    return response.status_code, response.get_json()


# The four cases the issue names --------------------------------------------------------------


def test_lan_request_is_trusted(api):
    assert whoami(api) == (200, {"kind": "lan", "subject": None})


def test_tunnel_request_without_jwt_is_refused(api):
    status, body = whoami(api, via="tunnel", jwt=None)
    assert status == 401
    assert body == {"error": "Cloudflare Access identity required"}


def test_tunnel_request_with_valid_jwt_is_allowed(api):
    assert whoami(api, via="tunnel") == (200, {"kind": "email", "subject": "alex@example.com"})


def test_tunnel_request_with_service_token_is_allowed(api):
    token = api.make_jwt(email=None, sub="", type=None, common_name="0000test.access")
    assert whoami(api, via="tunnel", jwt=token) == (
        200,
        {"kind": "service_token", "subject": "0000test.access"},
    )


def test_bad_signature_is_refused(api, other_key, access_key):
    token = api.make_jwt(key=other_key, kid=access_key.kid)
    assert whoami(api, via="tunnel", jwt=token)[0] == 403


def test_wrong_aud_is_refused(api):
    token = api.make_jwt(aud=["some-other-application"])
    assert whoami(api, via="tunnel", jwt=token)[0] == 403


# Other ways a token can be wrong --------------------------------------------------------------


@pytest.mark.parametrize(
    "claims",
    [
        {"iss": "https://other-team.example.com"},
        {"exp": int(time.time()) - 3600},
        {"exp": None},
        {"iat": None},
        {"aud": None},
        {"nbf": int(time.time()) + 3600},
        {"email": None},  # neither an email nor a service token name
        {"email": ""},
    ],
)
def test_bad_claims_are_refused(api, claims):
    assert whoami(api, via="tunnel", jwt=api.make_jwt(**claims))[0] == 403


def test_unknown_key_id_is_refused(api, other_key):
    assert whoami(api, via="tunnel", jwt=api.make_jwt(key=other_key))[0] == 403


def test_unsigned_token_is_refused(api):
    assert whoami(api, via="tunnel", jwt=api.make_jwt(algorithm="none"))[0] == 403


def test_garbage_token_is_refused(api):
    assert whoami(api, via="tunnel", jwt="not.a.token")[0] == 403


def test_small_clock_skew_is_tolerated(api):
    token = api.make_jwt(iat=int(time.time()) + 10, nbf=int(time.time()) + 10)
    assert whoami(api, via="tunnel", jwt=token)[0] == 200


def test_any_configured_aud_is_accepted(app_config, build_app, make_api):
    api = make_api(add_whoami(build_app(CF_ACCESS_AUD=f"first-app, {app_config['CF_ACCESS_AUD']}")))
    assert whoami(api, via="tunnel")[0] == 200


# How "from the tunnel" and "from the LAN" are told apart --------------------------------------


@pytest.mark.parametrize(
    "header", ["Cf-Ray", "Cf-Connecting-Ip", "Cf-Access-Jwt-Assertion", "cf-ray"]
)
def test_any_cloudflare_edge_header_marks_a_lan_address_as_tunnel(api, header):
    status, _body = whoami(api, headers={header: "x"})
    assert status in (401, 403)


def test_tunnel_from_loopback_is_not_trusted_as_lan(api):
    # cloudflared in host network mode connects from loopback, which is trusted when direct.
    assert whoami(api, via="tunnel", jwt=None)[0] == 401
    direct = api.client.get("/whoami", environ_base={"REMOTE_ADDR": "127.0.0.1"})
    assert direct.status_code == 200


def test_direct_request_from_outside_the_lan_needs_a_jwt(api):
    assert whoami(api, via="outside")[0] == 401
    assert whoami(api, via="outside", jwt=api.make_jwt())[0] == 200


def test_forwarded_for_headers_are_ignored(api):
    response = api.client.get(
        "/whoami",
        headers={"X-Forwarded-For": "192.0.2.10", "X-Real-Ip": "192.0.2.10"},
        environ_base={"REMOTE_ADDR": "203.0.113.50"},
    )
    assert response.status_code == 401


def test_unknown_paths_through_the_tunnel_are_refused_before_routing(api):
    assert api.get("/no-such-page", via="tunnel", jwt=None).status_code == 401
    assert api.get("/no-such-page", via="tunnel").status_code == 404


def test_healthz_is_behind_the_rule(api):
    assert api.get("/healthz").status_code == 200
    assert api.get("/healthz", via="tunnel").status_code == 200
    assert api.get("/healthz", via="tunnel", jwt=None).status_code == 401
    assert api.get("/healthz", via="outside").status_code == 401


@pytest.mark.parametrize(
    "path",
    [
        "/api/v1/fingerprint-salt?vendor=target",
        "/api/v1/summary?vendor=all",
        "/api/v1/deals?vendor=target",
        "/api/v1/clips?vendor=lunardis",
        "/api/v1/products?q=soap&vendor=all",
        "/?vendor=all",
    ],
)
def test_store_routes_are_behind_the_rule(api, path):
    assert api.get(path).status_code == 200
    assert api.get(path, via="tunnel").status_code == 200
    assert api.get(path, via="tunnel", jwt=None).status_code == 401
    assert api.get(path, via="outside").status_code == 401


def test_an_account_fingerprint_is_not_an_identity(api):
    header = {"X-Account-Fingerprint": "ab" * 32}
    assert whoami(api, via="tunnel", jwt=None, headers=header)[0] == 401
    assert whoami(api, via="outside", headers=header)[0] == 401
    assert whoami(api, headers=header) == (200, {"kind": "lan", "subject": None})


@pytest.mark.parametrize(
    ("remote", "trusted"),
    [
        ("192.0.2.10", True),
        ("::ffff:192.0.2.10", True),
        ("127.0.0.1", True),
        ("::1", True),
        ("192.0.3.10", False),
        ("203.0.113.50", False),
        ("2001:db8::1", False),
        ("", False),
        ("not-an-address", False),
    ],
)
def test_trusted_addresses(remote, trusted):
    networks = auth.parse_networks("192.0.2.0/24, 127.0.0.0/8, ::1/128")
    assert auth.is_trusted_address(remote, networks) is trusted


def test_default_trusted_networks_are_loopback_only(build_app, make_api):
    settings = config.load_settings()
    api = make_api(build_app(TRUSTED_NETWORKS=settings["COUPON_CLIPPER_TRUSTED_NETWORKS"]))
    assert api.get("/healthz").status_code == 401  # LAN_ADDR is not trusted by default
    loopback = api.client.get("/healthz", environ_base={"REMOTE_ADDR": "127.0.0.1"})
    assert loopback.status_code == 200


# Configuration ---------------------------------------------------------------------------------


@pytest.mark.parametrize("missing", ["CF_ACCESS_TEAM_DOMAIN", "CF_ACCESS_AUD"])
def test_tunnel_is_refused_when_access_is_not_configured(build_app, make_api, missing):
    api = make_api(build_app(**{missing: None}))
    assert api.get("/healthz", via="tunnel").status_code == 403
    assert api.get("/healthz").status_code == 200


def test_production_key_source_reads_team_certs(build_app, make_api, access_key, monkeypatch):
    app = build_app(ACCESS_KEY_SOURCE=None)
    source = app.extensions["coupon_clipper_auth"]["key_source"]
    assert isinstance(source, jwt.PyJWKClient)
    assert source.uri == "https://team.example.com/cdn-cgi/access/certs"

    monkeypatch.setattr(source, "fetch_data", lambda: {"keys": [access_key.jwk()]})
    api = make_api(app)
    assert api.get("/healthz", via="tunnel").status_code == 200


def test_unreachable_certs_endpoint_is_refused(build_app, make_api, monkeypatch):
    app = build_app(ACCESS_KEY_SOURCE=None)
    source = app.extensions["coupon_clipper_auth"]["key_source"]

    def unreachable():
        raise jwt.PyJWKClientConnectionError("connection refused")

    monkeypatch.setattr(source, "fetch_data", unreachable)
    api = make_api(app)
    assert api.get("/healthz", via="tunnel").status_code == 403
    assert api.get("/healthz").status_code == 200


@pytest.mark.parametrize(
    "domain", ["team.example.com", "https://team.example.com", "https://team.example.com/"]
)
def test_team_domain_forms(domain):
    assert auth.team_issuer(domain) == "https://team.example.com"
    assert auth.certs_url(domain) == "https://team.example.com/cdn-cgi/access/certs"


def test_conf_file_parsing():
    text = """
    # comment
    COUPON_CLIPPER_DB=/srv/example/cc.db
    export CF_ACCESS_TEAM_DOMAIN="team.example.com"
    CF_ACCESS_AUD='abc123'  # trailing comment
    COUPON_CLIPPER_TRUSTED_NETWORKS="192.0.2.0/24,127.0.0.0/8"
    not a setting
    """
    assert config.parse_conf_file(text) == {
        "COUPON_CLIPPER_DB": "/srv/example/cc.db",
        "CF_ACCESS_TEAM_DOMAIN": "team.example.com",
        "CF_ACCESS_AUD": "abc123",
        "COUPON_CLIPPER_TRUSTED_NETWORKS": "192.0.2.0/24,127.0.0.0/8",
    }


def test_settings_come_from_conf_file_then_environment(tmp_path, monkeypatch):
    conf = tmp_path / "coupon-clipper"
    conf.write_text(
        f'COUPON_CLIPPER_DB="{tmp_path / "from-file.db"}"\n'
        'CF_ACCESS_TEAM_DOMAIN="file.example.com"\n'
        'CF_ACCESS_AUD="from-file"\n'
    )
    monkeypatch.setenv("COUPON_CLIPPER_CONF", str(conf))
    monkeypatch.setenv("CF_ACCESS_AUD", "from-env")
    settings = config.load_settings()
    assert settings["COUPON_CLIPPER_DB"] == str(tmp_path / "from-file.db")
    assert settings["CF_ACCESS_TEAM_DOMAIN"] == "file.example.com"
    assert settings["CF_ACCESS_AUD"] == "from-env"
    assert settings["COUPON_CLIPPER_TRUSTED_NETWORKS"] == "127.0.0.0/8,::1/128"

    app = create_app({"TESTING": True})
    assert app.config["DATABASE"] == str(tmp_path / "from-file.db")
    assert app.config["CF_ACCESS_AUD"] == "from-env"
    assert (tmp_path / "from-file.db").exists()
