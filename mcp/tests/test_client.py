"""CouponClipperClient against a tiny HTTP server on a free loopback port."""

from __future__ import annotations

import threading
from collections.abc import Iterator
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

from coupon_clipper_mcp import client as client_module
from coupon_clipper_mcp.client import CouponClipperClient, CouponClipperError


class Handler(BaseHTTPRequestHandler):
    seen: list[tuple[str, str, dict[str, str]]] = []

    def log_message(self, *args: object) -> None:  # keep test output quiet
        pass

    def _send(self, status: int, body: bytes, headers: dict[str, str] | None = None) -> None:
        self.send_response(status)
        for k, v in (headers or {"Content-Type": "application/json"}).items():
            self.send_header(k, v)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self) -> None:  # noqa: N802 - http.server's naming
        self.seen.append(("GET", self.path, dict(self.headers)))
        if self.path.startswith("/api/v1/deals"):
            self._send(200, b'{"total": 0, "deals": []}')
        elif self.path == "/redirect":
            self._send(302, b"", {"Location": "http://192.0.2.1/elsewhere"})
        elif self.path == "/html":
            self._send(200, b"<html></html>", {"Content-Type": "text/html"})
        elif self.path == "/empty":
            self._send(200, b"")
        elif self.path == "/refused":
            self._send(400, b'{"error": "unknown vendor"}')
        elif self.path == "/plain":
            self._send(500, b"oops", {"Content-Type": "text/plain"})
        else:
            self._send(404, b'{"error": "Not found"}')

    def do_POST(self) -> None:  # noqa: N802
        self.seen.append(("POST", self.path, dict(self.headers)))
        self._send(405, b'{"error": "no"}')


@pytest.fixture
def app() -> Iterator[str]:
    Handler.seen = []
    httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    try:
        yield f"http://127.0.0.1:{httpd.server_address[1]}/"
    finally:
        httpd.shutdown()
        httpd.server_close()


def test_get_with_params_leaves_out_none(app):
    out = CouponClipperClient(app).get("/api/v1/deals", {"q": "diet cola", "department": None, "limit": 5})
    assert out == {"total": 0, "deals": []}
    [(method, path, headers)] = Handler.seen
    assert (method, path) == ("GET", "/api/v1/deals?q=diet+cola&limit=5")
    assert headers["User-Agent"].startswith("coupon-clipper-mcp/")
    assert headers["Accept"] == "application/json"


def test_it_sends_no_credentials_and_no_cloudflare_headers(app):
    # The server trusts loopback only for a request that carries no Cloudflare edge header.
    CouponClipperClient(app).get("/api/v1/deals")
    names = {k.lower() for k in Handler.seen[0][2]}
    assert not names & {"authorization", "cookie", "cf-ray", "cf-connecting-ip", "cf-access-jwt-assertion"}


def test_the_servers_error_text_is_raised(app):
    with pytest.raises(CouponClipperError) as err:
        CouponClipperClient(app).get("/refused")
    assert (err.value.status, err.value.message) == (400, "unknown vendor")
    with pytest.raises(CouponClipperError) as err:
        CouponClipperClient(app).get("/plain")
    assert (err.value.status, err.value.message) == (500, "HTTP 500")


def test_a_redirect_is_not_followed(app):
    with pytest.raises(CouponClipperError) as err:
        CouponClipperClient(app).get("/redirect")
    assert err.value.status == 302
    assert [p for _, p, _ in Handler.seen] == ["/redirect"]


def test_a_body_that_is_not_json_is_refused(app):
    with pytest.raises(CouponClipperError, match="isn't JSON"):
        CouponClipperClient(app).get("/html")
    assert CouponClipperClient(app).get("/empty") is None


def test_an_oversized_body_is_refused(app, monkeypatch):
    monkeypatch.setattr(client_module, "MAX_BODY", 5)
    with pytest.raises(CouponClipperError, match="more than this service accepts"):
        CouponClipperClient(app).get("/api/v1/deals")


def test_nothing_listening_is_a_message_without_the_address():
    with pytest.raises(CouponClipperError) as err:
        CouponClipperClient("http://127.0.0.1:9", timeout=2).get("/healthz")  # port 9 (discard): nothing listens
    assert err.value.status is None
    assert "isn't answering" in err.value.message and "127.0.0.1" not in err.value.message


@pytest.mark.parametrize("url", ["file:///etc/passwd", "ftp://example.com", "127.0.0.1:8790", ""])
def test_only_http_urls_are_accepted(url):
    with pytest.raises(ValueError, match="COUPON_CLIPPER_URL"):
        CouponClipperClient(url)


def test_a_path_must_start_with_a_slash(app):
    with pytest.raises(ValueError, match="must start with"):
        CouponClipperClient(app).get("api/v1/deals")
