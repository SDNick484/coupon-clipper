"""coupon-clipper-mcp over Streamable HTTP, behind Cloudflare Access: the service (docs/mcp-setup.md).

    python -m coupon_clipper_mcp.http

The tools are server.py's; remote.py (from mcp-server-shared) adds the Access JWT check, the Host
check, per-tool tiers and ``/healthz``, which answers ok only while the Coupon Clipper server's own
``/healthz`` does.

Settings (environment; the init script exports them from /etc/conf.d/coupon-clipper-mcp):
``COUPON_CLIPPER_URL`` (empty: ``http://127.0.0.1:<COUPON_CLIPPER_PORT or 8790>``), ``MCP_HTTP_BIND``
(127.0.0.1), ``MCP_HTTP_PORT`` (8830), ``MCP_HTTP_PATH`` (/coupon-clipper/mcp), ``MCP_PUBLIC_HOSTS``,
``CF_ACCESS_TEAM_DOMAIN``, ``CF_ACCESS_AUD``, ``MCP_ALLOWED_EMAILS``, ``MCP_ALLOWED_SERVICE_TOKENS`` and
``MCP_AUTOMATION_TIERS``.
"""

from __future__ import annotations

import argparse
import logging
import os
import sys
import urllib.request
from collections.abc import Mapping, Sequence

import anyio.to_thread
from starlette.types import ASGIApp

from . import logsafe, remote
from .client import CouponClipperClient
from .server import build_server, clipper_url

log = logging.getLogger("coupon_clipper_mcp")

DEFAULT_PORT = 8830
DEFAULT_PATH = "/coupon-clipper/mcp"
# Secrets this service never needs. The init script doesn't export them; if one is here anyway, a
# process that answers the internet would be holding it, so refuse to start.
FORBIDDEN_ENV = ("ANTHROPIC_API_KEY", "COUPON_CLIPPER_DB")


def server_healthy(base_url: str) -> bool:
    """Blocking GET ``{base_url}/healthz``; True only on HTTP 200 within 2 s."""
    try:
        with urllib.request.urlopen(f"{base_url.rstrip('/')}/healthz", timeout=2) as resp:
            return bool(resp.status == 200)
    except Exception:  # noqa: BLE001 - any failure means "not healthy"
        return False


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="coupon-clipper-mcp", description="Coupon Clipper's read-only MCP service over Streamable HTTP"
    )
    remote.add_http_arguments(parser, default_port=DEFAULT_PORT, default_path=DEFAULT_PATH)
    return parser


def _health_check(base_url: str) -> remote.HealthChecker:
    async def health() -> bool:
        return await anyio.to_thread.run_sync(server_healthy, base_url)

    return health


def build_http_app(env: Mapping[str, str], verifier: remote.AccessVerifier | None = None) -> ASGIApp:
    """The ASGI app for these settings. Tests inject ``verifier``."""
    cfg = remote.http_config(_parser().parse_args([]), env)
    base = clipper_url(env)
    return remote.build_app(build_server(CouponClipperClient(base)), cfg, verifier, health_check=_health_check(base))


def main(argv: Sequence[str] | None = None, env: Mapping[str, str] | None = None) -> int:
    """Run the service. Returns 2 with a one-line stderr message when the settings are unsafe."""
    env = dict(os.environ if env is None else env)
    args = _parser().parse_args(sys.argv[1:] if argv is None else list(argv))
    held = [name for name in FORBIDDEN_ENV if (env.get(name) or "").strip()]
    if held:
        print(
            f"coupon-clipper-mcp: {', '.join(held)} must not be in this service's environment (it never needs it). "
            "Re-run the installer to refresh /etc/init.d/coupon-clipper-mcp.",
            file=sys.stderr,
        )
        return 2
    try:
        cfg = remote.http_config(args, env)
        cfg.check()
        base = clipper_url(env)
        client = CouponClipperClient(base)
    except (remote.ConfigError, ValueError) as exc:
        print(f"coupon-clipper-mcp: {exc}", file=sys.stderr)
        return 2
    logsafe.setup_logging(logging.INFO, fmt="%(asctime)s %(levelname)s %(name)s: %(message)s")
    log.info("coupon-clipper-mcp starting: %s on %s:%s (read only)", cfg.path, cfg.bind, cfg.port)
    remote.serve_http(build_server(client), cfg, health_check=_health_check(base))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
