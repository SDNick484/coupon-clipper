"""The Host allow-list on the LAN branch of the auth rule (DNS rebinding defence).

A request trusted by its address must also name this server in its Host header: ``localhost``, an
IP literal, or a name from ``LAN_HOSTS`` (``COUPON_CLIPPER_LAN_HOSTS``). Requests with a Cloudflare
header are not checked this way.
"""

import logging

import pytest
from flask import jsonify
from werkzeug.test import EnvironBuilder, run_wsgi_app

from coupon_clipper import auth, config
from coupon_clipper.app import create_app

LAN_HOSTS = "AppHost.Example.com, apphost"
REFUSAL = {
    "error": "Host not allowed: use the server's IP address, "
    "or add this host name to COUPON_CLIPPER_LAN_HOSTS on the app host"
}
LAN = {"kind": "lan", "subject": None}

# Hosts that are never this server, whatever LAN_HOSTS holds: other names, and malformed values.
FOREIGN_HOSTS = [
    "rebind.example.net",
    "rebind.example.net:8790",
    "REBIND.example.NET",
    "apphost.example.com.rebind.example.net",
    "evil-apphost.example.com",
    "xapphost",
    "localhost.example.net",
    "localhost.localdomain",
    "127.0.0.1.example.net",
    "127.0.0.1.nip.example.net:8790",
    "127.1",
    "0x7f.0.0.1",
    "2130706433",
]
MALFORMED_HOSTS = [
    "",
    " ",
    ".",
    "user@localhost",
    "rebind.example.net@localhost",
    "localhost, rebind.example.net",
    "localhost rebind.example.net",
    "localhost:",
    "localhost:80:80",
    "localhost:http",
    "localhost:999999",
    "localhost/",
    "localhost..",
    "-localhost",
    "local_host-.example.com",
    "::1",
    "[::1",
    "[::1]x",
    "[::1]8790",
    "[::1]:",
    "[127.0.0.1]",
    "[localhost]",
    "[]",
    "[fe80::1%eth0]",
    "[::1%rebind.example.net]:8790",
    "apphost\u00e9",
]


def add_whoami(app):
    """A throwaway route that reports the identity the auth hook settled on."""

    def whoami():
        identity = auth.current_identity()
        return jsonify(kind=identity.kind, subject=identity.subject)

    app.add_url_rule("/whoami", "whoami", whoami)
    return app


@pytest.fixture
def app(app_config):
    """No LAN_HOSTS: what an install from before the setting gets."""
    return add_whoami(create_app(app_config))


@pytest.fixture
def named(build_app, make_api):
    """An ApiClient for a server with LAN_HOSTS set."""
    return make_api(add_whoami(build_app(LAN_HOSTS=LAN_HOSTS)))


def whoami(api, host=None, **kwargs):
    headers = dict(kwargs.pop("headers", {}))
    if host is not None:
        headers["Host"] = host
    response = api.get("/whoami", headers=headers, **kwargs)
    return response.status_code, response.get_json()


# Allowed without any setting --------------------------------------------------------------------


@pytest.mark.parametrize(
    "host",
    [
        "localhost",
        "localhost:8790",
        "LocalHost:8790",
        "localhost.",
        "localhost.:8790",
        "127.0.0.1",
        "127.0.0.1:8790",
        "127.8.9.10",
        "[::1]",
        "[::1]:8790",
        "[0:0:0:0:0:0:0:1]:8790",
        # Not loopback, but an IP literal: no DNS name is involved, so it is not a rebinding.
        "192.0.2.10",
        "192.0.2.10:8790",
        "[2001:db8::1]",
        "[2001:DB8::1]:8790",
    ],
)
def test_loopback_names_and_ip_literals_are_allowed_with_nothing_configured(api, named, host):
    assert whoami(api, host) == (200, LAN)
    assert whoami(named, host) == (200, LAN)


def test_the_test_client_sends_the_host_we_ask_for(api, app):
    # Guards every test here: if the Host override were dropped, refusals could never be seen.
    seen = []
    app.add_url_rule("/host", "host", lambda: seen.append(auth.request.headers["Host"]) or "ok")
    assert api.get("/host", headers={"Host": "192.0.2.10:8790"}).status_code == 200
    assert seen == ["192.0.2.10:8790"]


# Names from the setting ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "host",
    [
        "apphost.example.com",
        "apphost.example.com:8790",
        "APPHOST.Example.COM:8790",
        "apphost.example.com.",
        "apphost.example.com.:8790",
        "apphost",
        "apphost:8790",
    ],
)
def test_a_configured_name_is_allowed(api, named, host):
    assert whoami(named, host) == (200, LAN)
    # ...and only because it is configured.
    assert whoami(api, host) == (403, REFUSAL)


@pytest.mark.parametrize(
    ("setting", "host"),
    [
        ("apphost.example.com:8790", "apphost.example.com"),  # a port in the setting is dropped
        ("apphost.example.com.", "apphost.example.com"),
        (["AppHost.example.com"], "apphost.example.com"),
        (" , apphost.example.com ,", "apphost.example.com"),
    ],
)
def test_setting_forms(build_app, make_api, setting, host):
    api = make_api(add_whoami(build_app(LAN_HOSTS=setting)))
    assert whoami(api, host) == (200, LAN)
    assert whoami(api, "rebind.example.net") == (403, REFUSAL)


def test_a_bad_entry_in_the_setting_is_ignored_and_logged(build_app, make_api, caplog):
    with caplog.at_level(logging.WARNING, logger="coupon_clipper.auth"):
        app = add_whoami(build_app(LAN_HOSTS="*.example.net, http://apphost/, apphost"))
    assert app.extensions["coupon_clipper_auth"]["lan_hosts"] == frozenset({"apphost"})
    assert sum("COUPON_CLIPPER_LAN_HOSTS" in r.getMessage() for r in caplog.records) == 2
    api = make_api(app)
    assert whoami(api, "apphost") == (200, LAN)
    assert whoami(api, "rebind.example.net") == (403, REFUSAL)


# Refused ------------------------------------------------------------------------------------------


@pytest.mark.parametrize("host", FOREIGN_HOSTS + MALFORMED_HOSTS)
def test_a_foreign_or_malformed_host_is_refused(api, named, host):
    assert whoami(api, host) == (403, REFUSAL)
    assert whoami(named, host) == (403, REFUSAL)


def test_a_missing_host_header_is_refused(app):
    def get(drop_host):
        environ = EnvironBuilder(
            path="/whoami", environ_base={"REMOTE_ADDR": "192.0.2.10"}
        ).get_environ()
        if drop_host:
            del environ["HTTP_HOST"]
        _body, status, _headers = run_wsgi_app(app, environ)
        return status

    assert get(drop_host=False) == "200 OK"
    assert get(drop_host=True) == "403 FORBIDDEN"


def test_a_foreign_host_from_loopback_is_refused(api):
    # A browser on the app host itself can be rebound to 127.0.0.1 just as well.
    for remote in ("127.0.0.1", "::1"):
        response = api.client.get(
            "/whoami", headers={"Host": "rebind.example.net"}, environ_base={"REMOTE_ADDR": remote}
        )
        assert (response.status_code, response.get_json()) == (403, REFUSAL)


def test_forwarded_host_headers_are_ignored(api):
    forwarded = {"X-Forwarded-Host": "localhost", "Forwarded": "host=localhost"}
    assert whoami(api, "rebind.example.net", headers=forwarded) == (403, REFUSAL)
    forwarded = {"X-Forwarded-Host": "rebind.example.net", "Forwarded": "host=rebind.example.net"}
    assert whoami(api, "localhost", headers=forwarded) == (200, LAN)


@pytest.mark.parametrize(
    ("method", "path"),
    [
        ("GET", "/?vendor=all"),
        ("GET", "/api/v1/schema-version"),
        ("GET", "/api/v1/deals?vendor=target"),
        ("POST", "/api/v1/runs"),
        ("GET", "/no-such-page"),
    ],
)
def test_every_route_is_behind_the_host_check(api, method, path):
    response = api.open(method, path, headers={"Host": "rebind.example.net"}, json={})
    assert (response.status_code, response.get_json()) == (403, REFUSAL)


def test_healthz_still_answers_anyone(api):
    assert api.get("/healthz", headers={"Host": "rebind.example.net"}).status_code == 200


# The Cloudflare Access path is unchanged ----------------------------------------------------------


@pytest.mark.parametrize("host", ["app.example.com", "rebind.example.net", "localhost", ""])
def test_requests_with_a_cloudflare_header_are_not_host_checked(api, named, host):
    for client in (api, named):
        assert whoami(client, host, via="tunnel") == (
            200,
            {"kind": "email", "subject": "alex@example.com"},
        )
        status, body = whoami(client, host, via="tunnel", jwt=None)
        assert (status, body) == (401, {"error": "Cloudflare Access identity required"})
        assert whoami(client, host, via="tunnel", jwt="not.a.token")[0] == 403
        assert whoami(client, host, via="tunnel", jwt="not.a.token")[1] != REFUSAL


@pytest.mark.parametrize("host", ["app.example.com", "rebind.example.net", "localhost"])
def test_direct_requests_from_outside_the_lan_are_not_host_checked(api, host):
    assert whoami(api, host, via="outside") == (
        401,
        {"error": "Cloudflare Access identity required"},
    )
    token = api.make_jwt()
    assert whoami(api, host, via="outside", jwt=token)[0] == 200


def test_a_lan_host_does_not_stand_in_for_a_jwt(named):
    assert whoami(named, "apphost.example.com", via="tunnel", jwt=None)[0] == 401
    assert whoami(named, "apphost.example.com", via="outside")[0] == 401


# The log line the owner finds ---------------------------------------------------------------------


def test_a_refused_name_is_logged_once_and_names_the_setting(api, caplog):
    with caplog.at_level(logging.WARNING, logger="coupon_clipper.auth"):
        for _ in range(3):
            assert whoami(api, "AppHost.example.com:8790")[0] == 403
        assert whoami(api, "localhost")[0] == 200
    messages = [r.getMessage() for r in caplog.records]
    assert len(messages) == 1
    assert "apphost.example.com" in messages[0]
    assert "COUPON_CLIPPER_LAN_HOSTS" in messages[0]


def test_the_log_never_carries_a_malformed_host_and_is_capped(api, caplog):
    with caplog.at_level(logging.WARNING, logger="coupon_clipper.auth"):
        assert whoami(api, "evil\tINFO forged line")[0] == 403
        assert whoami(api, "user@localhost")[0] == 403
        for n in range(50):
            assert whoami(api, f"n{n}.example.net")[0] == 403
    messages = [r.getMessage() for r in caplog.records]
    assert len(messages) == 20
    assert not any("forged" in m or "user@" in m for m in messages)
    assert sum("missing or malformed" in m for m in messages) == 1


# Parsing ------------------------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("value", "host"),
    [
        ("localhost", "localhost"),
        (" LocalHost:8790 ", "localhost"),
        ("apphost.example.com.", "apphost.example.com"),
        ("my_host-1.example.com:1", "my_host-1.example.com"),
        ("192.0.2.10:8790", "192.0.2.10"),
        ("[::1]:8790", "::1"),
        ("[2001:DB8:0:0::1]", "2001:db8::1"),
        (None, None),
        ("", None),
        ("a" * 64 + ".example.com", None),
        (".".join(["a" * 60] * 5), None),
    ],
)
def test_parse_host(value, host):
    assert auth.parse_host(value) == host


@pytest.mark.parametrize("value", FOREIGN_HOSTS)
def test_foreign_hosts_parse_as_names_not_addresses(value):
    host = auth.parse_host(value)
    assert host is not None
    assert not auth.is_ip_literal(host)
    assert not auth.is_allowed_lan_host(host, auth.parse_hosts(LAN_HOSTS))


@pytest.mark.parametrize("value", MALFORMED_HOSTS)
def test_malformed_hosts_do_not_parse(value):
    assert auth.parse_host(value) is None


# Configuration ------------------------------------------------------------------------------------


def test_the_setting_is_unset_by_default():
    settings = config.load_settings()
    assert settings["COUPON_CLIPPER_LAN_HOSTS"] is None
    assert config.app_config(settings)["LAN_HOSTS"] is None


def test_the_setting_comes_from_conf_d_and_the_environment(tmp_path, monkeypatch, make_api):
    conf = tmp_path / "coupon-clipper"
    conf.write_text(
        'COUPON_CLIPPER_LAN_HOSTS="apphost.example.com"\n'
        'COUPON_CLIPPER_TRUSTED_NETWORKS="127.0.0.0/8,::1/128,192.0.2.0/24"\n'
    )
    monkeypatch.setenv("COUPON_CLIPPER_CONF", str(conf))
    database = {"TESTING": True, "DATABASE": str(tmp_path / "cc.db")}
    api = make_api(add_whoami(create_app(database)))
    assert whoami(api, "apphost.example.com:8790") == (200, LAN)
    assert whoami(api, "other.example.com") == (403, REFUSAL)

    monkeypatch.setenv("COUPON_CLIPPER_LAN_HOSTS", "other.example.com")
    api = make_api(add_whoami(create_app(database)))
    assert whoami(api, "other.example.com") == (200, LAN)
    assert whoami(api, "apphost.example.com") == (403, REFUSAL)


def test_an_empty_setting_in_conf_d_means_unset(tmp_path, monkeypatch):
    conf = tmp_path / "coupon-clipper"
    conf.write_text('COUPON_CLIPPER_LAN_HOSTS=""\n')
    monkeypatch.setenv("COUPON_CLIPPER_CONF", str(conf))
    assert config.load_settings()["COUPON_CLIPPER_LAN_HOSTS"] is None
