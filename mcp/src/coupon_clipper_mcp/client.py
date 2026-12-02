"""JSON over HTTP to the Coupon Clipper server, GET only.

Blocking (urllib.request, standard library only); the tools call it through ``anyio.to_thread``.
This client has no way to send anything but a GET: the sidecar is read only by construction, not
just by its tool list (design section 7).
"""

from __future__ import annotations

import json
import logging
import urllib.error
import urllib.parse
import urllib.request
from collections.abc import Mapping
from typing import Any

from . import __version__

log = logging.getLogger(__name__)

USER_AGENT = f"coupon-clipper-mcp/{__version__}"
MAX_BODY = 5_000_000  # bytes; 500 clipped offers plus 500 failures and 100 deals are well under this


class CouponClipperError(Exception):
    """A request the server refused (``status`` is its HTTP status) or that never got an answer
    (``status`` None). ``message`` is the server's own ``{error}`` text when it sent one."""

    def __init__(self, message: str, status: int | None = None) -> None:
        super().__init__(message)
        self.message = message
        self.status = status


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """The server never redirects an API call; following one would send the request somewhere else."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):  # type: ignore[no-untyped-def]
        return None


class CouponClipperClient:
    """GET JSON from the server at ``base_url`` (``http://127.0.0.1:8790``)."""

    def __init__(self, base_url: str, timeout: float = 15) -> None:
        parts = urllib.parse.urlsplit(base_url)
        if parts.scheme not in ("http", "https") or not parts.netloc:
            raise ValueError(f"COUPON_CLIPPER_URL must be an http:// or https:// URL (got {base_url!r})")
        self.base_url = base_url.rstrip("/")
        self.timeout = timeout
        self._opener = urllib.request.build_opener(_NoRedirect)

    def get(self, path: str, params: Mapping[str, Any] | None = None) -> Any:
        if not path.startswith("/"):
            raise ValueError(f"path must start with '/' (got {path!r})")
        query = {k: v for k, v in (params or {}).items() if v is not None}
        url = self.base_url + path + (f"?{urllib.parse.urlencode(query)}" if query else "")
        req = urllib.request.Request(
            url, headers={"Accept": "application/json", "User-Agent": USER_AGENT}, method="GET"
        )
        try:
            with self._opener.open(req, timeout=self.timeout) as resp:
                raw = resp.read(MAX_BODY + 1)
        except urllib.error.HTTPError as exc:
            log.warning("Coupon Clipper GET %s -> HTTP %s", path, exc.code)
            raise CouponClipperError(_error_text(exc), exc.code) from None
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            log.warning("Coupon Clipper GET %s failed: %s", path, type(exc).__name__)
            raise CouponClipperError(
                "The Coupon Clipper server isn't answering right now. Try again in a minute."
            ) from None
        if len(raw) > MAX_BODY:
            raise CouponClipperError("The Coupon Clipper server sent more than this service accepts.")
        try:
            return json.loads(raw) if raw else None
        except ValueError:
            raise CouponClipperError("The Coupon Clipper server sent something that isn't JSON.") from None


def _error_text(exc: urllib.error.HTTPError) -> str:
    """The server's ``{"error": ...}`` text, or a generic line with the status."""
    try:
        body = json.loads(exc.read(10_000).decode("utf-8", errors="replace"))
    except (ValueError, OSError):
        body = None
    if isinstance(body, dict) and isinstance(body.get("error"), str) and body["error"].strip():
        return body["error"].strip()[:500]
    return f"HTTP {exc.code}"
