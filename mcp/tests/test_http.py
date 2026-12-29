"""The coupon-clipper-mcp service end to end: a real uvicorn server running build_http_app, Access
assertions signed with a throwaway key (an injected verifier, as the shared tests do), and a fake
Coupon Clipper server on another loopback port that records what reaches it. Nothing here needs
Cloudflare."""

from __future__ import annotations

import argparse
import json
import logging
import socket
import threading
import time
from collections.abc import Iterator
from contextlib import asynccontextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

import anyio
import httpx2
import jwt
import pytest
from cryptography.hazmat.primitives.asymmetric import rsa
from mcp import Client
from mcp.client.streamable_http import streamable_http_client

from coupon_clipper_mcp import http, remote

TEAM = "example.cloudflareaccess.com"
AUD = "aud-tag-coupon-clipper-mcp"
KEY = rsa.generate_private_key(public_exponent=65537, key_size=2048)
TOKEN_ID = "token-1.access"
TOOLS = {"get_trip_summary", "get_deals", "get_clip_activity", "get_purchase_history"}


def assertion(**overrides: object) -> str:
    now = int(time.time())
    claims = {"iss": f"https://{TEAM}", "aud": [AUD], "iat": now, "exp": now + 300, "email": "user@example.com"}
    claims.update(overrides)
    return jwt.encode({k: v for k, v in claims.items() if v is not None}, KEY, algorithm="RS256")


def service_token(name: str = TOKEN_ID) -> str:
    return assertion(email=None, common_name=name)


async def public_key(_token: str) -> object:
    return KEY.public_key()


# --- a fake Coupon Clipper server ------------------------------------------------------------
class FakeApp(BaseHTTPRequestHandler):
    seen: list[tuple[str, str, dict[str, str]]] = []
    healthy = True
    health_body: dict[str, str] = {"status": "ok"}

    def log_message(self, *args: object) -> None:
        pass

    def _json(self, status: int, body: Any) -> None:
        data = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self) -> None:  # noqa: N802 - http.server's naming
        self.seen.append(("GET", self.path, dict(self.headers)))
        if self.path == "/healthz":
            self._json(200 if self.healthy else 503, self.health_body if self.healthy else {"status": "down"})
        elif self.path.startswith("/api/v1/summary"):
            freshness = {"ok": True, "stale": False, "warnings": []}
            self._json(200, {"vendor": "safeway", "top_deals": [], "basket_offers": [], "freshness": freshness})
        elif self.path.startswith("/api/v1/products"):
            self._json(200, {"vendor": "safeway", "query": "cola", "total": 0, "products": []})
        else:
            self._json(404, {"error": "Not found"})

    def do_POST(self) -> None:  # noqa: N802
        self.seen.append(("POST", self.path, dict(self.headers)))
        self._json(200, {})


@pytest.fixture
def app() -> Iterator[str]:
    FakeApp.seen, FakeApp.healthy, FakeApp.health_body = [], True, {"status": "ok"}
    httpd = ThreadingHTTPServer(("127.0.0.1", 0), FakeApp)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    try:
        yield f"http://127.0.0.1:{httpd.server_address[1]}"
    finally:
        httpd.shutdown()
        httpd.server_close()


def settings(app: str, **extra: str) -> dict[str, str]:
    return {
        "COUPON_CLIPPER_URL": app,
        "MCP_PUBLIC_HOSTS": "mcp.example.com",
        "CF_ACCESS_TEAM_DOMAIN": TEAM,
        "CF_ACCESS_AUD": AUD,
        **extra,
    }


def _no_flags() -> Any:
    parser = argparse.ArgumentParser()
    remote.add_http_arguments(parser, default_port=http.DEFAULT_PORT, default_path=http.DEFAULT_PATH)
    return parser.parse_args([])


@asynccontextmanager
async def running(env: dict[str, str]):
    import uvicorn

    sock = socket.socket()
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]
    policy = remote.http_config(_no_flags(), env).access
    assert policy is not None
    built = http.build_http_app(env, remote.AccessVerifier(policy, public_key))
    server = uvicorn.Server(uvicorn.Config(built, log_level="warning", lifespan="on"))
    async with anyio.create_task_group() as tg:
        tg.start_soon(server.serve, [sock])
        while not server.started:
            await anyio.sleep(0.01)
        yield f"http://127.0.0.1:{port}"
        server.should_exit = True


def client(base: str, token: str | None) -> Client:
    headers = {remote.ACCESS_HEADER: token} if token else {}
    url = f"{base}{http.DEFAULT_PATH}"
    return Client(streamable_http_client(url, http_client=httpx2.AsyncClient(headers=headers)))


INITIALIZE = {
    "jsonrpc": "2.0",
    "id": 1,
    "method": "initialize",
    "params": {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "curl", "version": "1"}},
}


# --- the tests ----------------------------------------------------------------------------------
def test_defaults():
    assert (http.DEFAULT_PORT, http.DEFAULT_PATH) == (8830, "/coupon-clipper/mcp")


@pytest.mark.anyio
async def test_a_request_without_an_assertion_is_403(app):
    async with running(settings(app)) as base, httpx2.AsyncClient() as h:
        r = await h.post(
            f"{base}{http.DEFAULT_PATH}", json=INITIALIZE, headers={"accept": "application/json, text/event-stream"}
        )
    assert r.status_code == 403
    assert r.json() == {"error": "forbidden"}
    assert FakeApp.seen == []


@pytest.mark.anyio
async def test_a_person_reads_through_the_service_and_only_gets_are_sent(app):
    async with running(settings(app)) as base, client(base, assertion()) as c:
        names = {t.name for t in (await c.list_tools()).tools}
        summary = await c.call_tool("get_trip_summary", {})
        history = await c.call_tool("get_purchase_history", {"query": "cola"})
    assert names == TOOLS
    assert not summary.is_error, summary.content[0].text
    assert list(json.loads(summary.content[0].text))[0] == "freshness"
    assert not history.is_error
    # With no `vendor` named, the sidecar asks for every store.
    assert [(m, p) for m, p, _ in FakeApp.seen] == [
        ("GET", "/api/v1/summary?vendor=all"),
        ("GET", "/api/v1/products?q=cola&vendor=all"),
    ]


@pytest.mark.anyio
async def test_no_write_tool_can_be_called_through_the_service(app):
    async with running(settings(app)) as base, client(base, assertion()) as c:
        result = await c.call_tool("clip_offer", {"vendor_offer_id": "1000001"})
    assert result.is_error
    assert FakeApp.seen == []


@pytest.mark.anyio
async def test_a_service_token_that_is_not_admitted_is_403(app):
    env = settings(app, MCP_ALLOWED_SERVICE_TOKENS="token-2.access")
    async with running(env) as base, httpx2.AsyncClient() as h:
        r = await h.post(
            f"{base}{http.DEFAULT_PATH}",
            json=INITIALIZE,
            headers={remote.ACCESS_HEADER: service_token(), "accept": "application/json, text/event-stream"},
        )
    assert r.status_code == 403
    assert FakeApp.seen == []


@pytest.mark.anyio
async def test_an_admitted_token_with_default_tiers_can_read(app):
    env = settings(app, MCP_ALLOWED_SERVICE_TOKENS=TOKEN_ID)
    async with running(env) as base, client(base, service_token()) as c:
        summary = await c.call_tool("get_trip_summary", {})
    assert not summary.is_error, summary.content[0].text


@pytest.mark.anyio
async def test_the_request_to_the_server_carries_no_cloudflare_headers(app):
    async with running(settings(app)) as base, client(base, assertion()) as c:
        await c.call_tool("get_trip_summary", {})
    [(_, _, headers)] = FakeApp.seen
    assert not {k.lower() for k in headers} & {"cf-access-jwt-assertion", "cf-ray", "cf-connecting-ip"}


@pytest.mark.anyio
async def test_healthz_follows_the_servers_health(app, monkeypatch):
    monkeypatch.setattr(remote, "HEALTH_CHECK_INTERVAL", 0)  # ask on every request, not every few seconds
    async with running(settings(app)) as base, httpx2.AsyncClient() as h:
        for path in ("/healthz", f"{http.DEFAULT_PATH}/healthz"):
            ok = await h.get(f"{base}{path}")
            assert (ok.status_code, ok.json()["status"]) == (200, "ok")
        FakeApp.healthy = False
        down = await h.get(f"{base}/healthz")
        assert (down.status_code, down.json()["status"]) == (503, "degraded")


@pytest.mark.anyio
@pytest.mark.parametrize("body", [{"status": "ok"}, {"status": "ok", "commit": "0123456789abcdef" * 2 + "01234567"}])
async def test_healthz_needs_only_a_200_from_the_servers_healthz(app, monkeypatch, body):
    """The two answers the server's /healthz gives (with and without its COMMIT file). It no longer has
    ``schema_version``; the sidecar never read it, and never passes the server's commit off as its own."""
    monkeypatch.setattr(remote, "HEALTH_CHECK_INTERVAL", 0)
    monkeypatch.setenv(remote.COMMIT_FILE_ENV, "/nonexistent/COMMIT")
    FakeApp.health_body = body
    async with running(settings(app)) as base, httpx2.AsyncClient() as h:
        resp = await h.get(f"{base}/healthz")
    assert (resp.status_code, resp.json()["status"]) == (200, "ok")
    assert "commit" not in resp.json()
    [(method, path, headers)] = FakeApp.seen
    assert (method, path) == ("GET", "/healthz")
    assert not {k.lower() for k in headers} & {"authorization", "cf-access-jwt-assertion"}  # it needs no login


def test_server_healthy_is_false_when_nothing_answers():
    assert http.server_healthy("http://127.0.0.1:9") is False  # port 9 (discard): nothing listens


# --- main ---------------------------------------------------------------------------------------
@pytest.fixture
def keep_logging(monkeypatch):
    """main() points the root logger at a redacting stderr handler; leave pytest's own in place."""
    monkeypatch.setattr(http.logsafe, "setup_logging", lambda *a, **k: None)


@pytest.mark.usefixtures("keep_logging")
def test_main_refuses_unsafe_settings(capsys, monkeypatch):
    monkeypatch.setattr(remote, "serve_http", lambda *a, **k: pytest.fail("must not serve"))
    # A public host without Access is refused by remote.http_config's check.
    assert http.main([], {"MCP_PUBLIC_HOSTS": "mcp.example.com"}) == 2
    err = capsys.readouterr().err.strip().splitlines()
    assert len(err) == 1 and err[0].startswith("coupon-clipper-mcp: Refusing --public-host")
    assert http.main([], {"MCP_HTTP_PORT": "eighty"}) == 2
    assert "MCP_HTTP_PORT must be an integer" in capsys.readouterr().err
    assert http.main([], {"COUPON_CLIPPER_URL": "file:///etc/passwd"}) == 2
    assert "COUPON_CLIPPER_URL must be an http" in capsys.readouterr().err


@pytest.mark.usefixtures("keep_logging")
def test_main_refuses_to_hold_secrets_or_the_database_path(capsys, monkeypatch):
    monkeypatch.setattr(remote, "serve_http", lambda *a, **k: pytest.fail("must not serve"))
    for name in ("ANTHROPIC_API_KEY", "COUPON_CLIPPER_DB"):
        assert http.main([], {name: "x"}) == 2
        assert name in capsys.readouterr().err


@pytest.mark.usefixtures("keep_logging")
def test_main_logs_what_it_serves(caplog, monkeypatch):
    served = []
    monkeypatch.setattr(remote, "serve_http", lambda server, cfg, **k: served.append((server, cfg)))
    with caplog.at_level(logging.INFO):
        assert http.main([], {"MCP_HTTP_PORT": "8600"}) == 0
    [(server, cfg)] = served
    assert (cfg.bind, cfg.port, cfg.path) == ("127.0.0.1", 8600, "/coupon-clipper/mcp")
    assert "coupon-clipper-mcp starting: /coupon-clipper/mcp on 127.0.0.1:8600 (read only)" in caplog.text
