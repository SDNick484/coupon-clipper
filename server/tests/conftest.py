"""Shared fixtures: a temp database, the app, a test client, and Access JWTs.

Every value here is synthetic: RFC 5737 addresses, example.com hosts, a locally generated key.

    def test_something(api, db):
        assert api.get("/api/v1/clips").status_code == 200                       # from the LAN
        assert api.get("/api/v1/clips", via="tunnel").status_code == 200         # valid Access JWT
        assert api.get("/api/v1/clips", via="tunnel", jwt=None).status_code == 401
        token = api.make_jwt(email=None, common_name="abc.access")                # service token
        assert api.get("/api/v1/clips", via="tunnel", jwt=token).status_code == 200
"""

from __future__ import annotations

import json
import sqlite3
import time
from collections.abc import Callable, Iterator
from dataclasses import dataclass
from functools import partial
from pathlib import Path

import jwt
import pytest
from cryptography.hazmat.primitives.asymmetric import rsa
from flask import Flask
from flask.testing import FlaskClient

from coupon_clipper import config
from coupon_clipper import db as db_module
from coupon_clipper.app import create_app

FIXTURES = Path(__file__).parent / "fixtures"

TEAM_DOMAIN = "team.example.com"
ISSUER = f"https://{TEAM_DOMAIN}"
AUD = "0000aud0000test0000aud0000test0000aud0000test0000aud0000test0000"
# Like production: the LAN plus loopback (the MCP sidecar calls the server on localhost).
TRUSTED_NETWORKS = "192.0.2.0/24,127.0.0.0/8,::1/128"
LAN_ADDR = "192.0.2.10"
# cloudflared runs in host network mode, so tunnel requests arrive from loopback.
TUNNEL_ADDR = "127.0.0.1"
# What Cloudflare reports as the real client behind the tunnel.
TUNNEL_CLIENT_ADDR = "198.51.100.7"
# A direct request from outside the trusted ranges (not through the tunnel).
OUTSIDE_ADDR = "203.0.113.50"
USER_EMAIL = "alex@example.com"

# Sentinel: "a fresh valid token for tunnel requests, none for the others".
AUTO = object()


@dataclass(frozen=True)
class SigningKey:
    kid: str
    private_key: rsa.RSAPrivateKey

    def jwk(self) -> dict:
        public = json.loads(jwt.algorithms.RSAAlgorithm.to_jwk(self.private_key.public_key()))
        return {**public, "kid": self.kid, "alg": "RS256", "use": "sig"}


class StaticKeySource:
    """Stands in for ``jwt.PyJWKClient`` with a fixed key set, so tests need no network."""

    def __init__(self, keys: list[SigningKey]):
        self._keys = jwt.PyJWKSet.from_dict({"keys": [k.jwk() for k in keys]})

    def get_signing_key_from_jwt(self, token: str) -> jwt.PyJWK:
        kid = jwt.get_unverified_header(token).get("kid")
        for key in self._keys.keys:
            if key.key_id == kid:
                return key
        raise jwt.PyJWKClientError(f"unable to find a signing key that matches: {kid!r}")


def _new_key(kid: str) -> SigningKey:
    return SigningKey(kid, rsa.generate_private_key(public_exponent=65537, key_size=2048))


@pytest.fixture(scope="session")
def access_key() -> SigningKey:
    """The key the fake Access team signs with; its public half is in the key source."""
    return _new_key("test-key-1")


@pytest.fixture(scope="session")
def other_key() -> SigningKey:
    """A key nobody trusts, for bad-signature tests."""
    return _new_key("test-key-2")


@pytest.fixture(autouse=True)
def _isolated_settings(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    """Keep the developer's real environment and /etc/conf.d out of every test."""
    monkeypatch.setenv("COUPON_CLIPPER_CONF", str(tmp_path / "no-such-conf"))
    for key in config.DEFAULTS:
        monkeypatch.delenv(key, raising=False)


@pytest.fixture
def make_jwt(access_key: SigningKey) -> Callable[..., str]:
    """Build an Access-style JWT. Keyword arguments override or (with None) remove claims.

    ``key`` signs with another SigningKey, ``kid`` overrides the header's key id, and
    ``algorithm`` changes the algorithm (``"none"`` makes an unsigned token).
    """

    def build(
        *,
        key: SigningKey | None = None,
        kid: str | None = None,
        algorithm: str = "RS256",
        **overrides: object,
    ) -> str:
        now = int(time.time())
        claims: dict[str, object] = {
            "aud": [AUD],
            "iss": ISSUER,
            "iat": now,
            "nbf": now,
            "exp": now + 3600,
            "sub": "00000000-0000-0000-0000-000000000000",
            "email": USER_EMAIL,
            "type": "app",
        }
        for name, value in overrides.items():
            if value is None:
                claims.pop(name, None)
            else:
                claims[name] = value
        signer = key or access_key
        headers = {"kid": kid or signer.kid}
        signing_key = None if algorithm == "none" else signer.private_key
        return jwt.encode(claims, signing_key, algorithm=algorithm, headers=headers)

    return build


@pytest.fixture
def db_path(tmp_path: Path) -> Path:
    return tmp_path / "coupon-clipper.db"


@pytest.fixture
def app_config(db_path: Path, access_key: SigningKey) -> dict[str, object]:
    """The config ``app`` is built with. Override it in a test module to change settings."""
    return {
        "TESTING": True,
        "DATABASE": str(db_path),
        "TRUSTED_NETWORKS": TRUSTED_NETWORKS,
        "CF_ACCESS_TEAM_DOMAIN": TEAM_DOMAIN,
        "CF_ACCESS_AUD": AUD,
        "ACCESS_KEY_SOURCE": StaticKeySource([access_key]),
    }


@pytest.fixture
def app(app_config: dict[str, object]) -> Flask:
    return create_app(app_config)


@pytest.fixture
def build_app(app_config: dict[str, object]) -> Callable[..., Flask]:
    """Another app from ``app_config`` with keys changed: ``build_app(CF_ACCESS_AUD=None)``."""

    def build(**changes: object) -> Flask:
        return create_app({**app_config, **changes})

    return build


@pytest.fixture
def client(app: Flask) -> FlaskClient:
    return app.test_client()


@pytest.fixture
def db(app: Flask) -> Iterator[sqlite3.Connection]:
    """A connection to the app's (already migrated) test database."""
    conn = db_module.connect(app.config["DATABASE"])
    yield conn
    conn.close()


class ApiClient:
    """Wraps the Flask test client to make LAN, tunnel, and outside requests.

    ``via="lan"`` (default): from LAN_ADDR with no Cloudflare headers.
    ``via="tunnel"``: from loopback with Cf-Ray and Cf-Connecting-Ip, as cloudflared sends.
    ``via="outside"``: from OUTSIDE_ADDR with no Cloudflare headers.

    ``jwt`` is the Cf-Access-Jwt-Assertion value: by default a fresh valid token for tunnel
    requests and none otherwise; pass None for none or a string for a specific token.
    """

    LAN_ADDR = LAN_ADDR
    TUNNEL_ADDR = TUNNEL_ADDR
    OUTSIDE_ADDR = OUTSIDE_ADDR

    def __init__(self, client: FlaskClient, make_jwt: Callable[..., str]):
        self.client = client
        self.make_jwt = make_jwt
        for method in ("get", "post", "put", "patch", "delete"):
            setattr(self, method, partial(self.open, method.upper()))

    def open(
        self,
        method: str,
        path: str,
        *,
        via: str = "lan",
        jwt: str | object | None = AUTO,
        headers: dict[str, str] | None = None,
        **kwargs: object,
    ):
        headers = dict(headers or {})
        if via == "lan":
            remote = LAN_ADDR
        elif via == "tunnel":
            remote = TUNNEL_ADDR
            headers.setdefault("Cf-Ray", "0123456789abcdef-SJC")
            headers.setdefault("Cf-Connecting-Ip", TUNNEL_CLIENT_ADDR)
        elif via == "outside":
            remote = OUTSIDE_ADDR
        else:
            raise ValueError(f"via must be lan, tunnel, or outside, not {via!r}")
        token = (self.make_jwt() if via == "tunnel" else None) if jwt is AUTO else jwt
        if token is not None:
            headers["Cf-Access-Jwt-Assertion"] = token
        return self.client.open(
            path,
            method=method,
            headers=headers,
            environ_base={"REMOTE_ADDR": remote},
            **kwargs,
        )


@pytest.fixture
def api(client: FlaskClient, make_jwt: Callable[..., str]) -> ApiClient:
    return ApiClient(client, make_jwt)


@pytest.fixture
def make_api(make_jwt: Callable[..., str]) -> Callable[[Flask], ApiClient]:
    """An ApiClient for an app other than the ``app`` fixture (one from ``build_app``)."""
    return lambda app: ApiClient(app.test_client(), make_jwt)
