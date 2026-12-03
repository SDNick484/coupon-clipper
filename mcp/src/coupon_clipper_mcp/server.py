"""coupon-clipper-mcp's tools: read the household's coupon and deal data across its stores, and nothing else.

It reads the Coupon Clipper server over HTTP (``COUPON_CLIPPER_URL``, else
``http://127.0.0.1:<COUPON_CLIPPER_PORT or 8790>``) and never opens its database. There are four
tools, all tier ``read``, and no tool changes anything: the HTTP client here can only GET. Duet
writes the prose; the server returns only data (design section 7).

Each tool takes an optional ``vendor`` (``safeway``, ``target``, ``lunardis``). Without one the sidecar
asks the server for ``vendor=all``, so a server that predates ``vendor=all`` must be deployed first.

Every tool carries ``@tier`` (remote.py), so an Access service token may call them under the
default ``MCP_AUTOMATION_TIERS``.
"""

from __future__ import annotations

import logging
import re
from collections.abc import Mapping
from typing import Annotated, Any, Literal

import anyio.to_thread
from mcp.server.mcpserver import MCPServer
from mcp.server.mcpserver.exceptions import ToolError
from pydantic import Field

from . import __version__
from .client import CouponClipperClient, CouponClipperError
from .remote import request_state_security, tier
from .tools import READ_ONLY, trim_tools

log = logging.getLogger(__name__)

DEFAULT_APP_PORT = "8790"
MAX_QUERY = 100  # the server's own limit on q
_ALNUM = re.compile(r"[^\W_]", re.UNICODE)

VENDORS = ("safeway", "target", "lunardis")
ALL_STORES = "all"  # what the sidecar asks the server for when the caller names no store

INSTRUCTIONS = (
    "Coupon Clipper keeps a household's coupon clips and purchase history at its stores (Safeway, Target, and "
    "Lunardi's) and ranks current offers against what the household actually buys. Start with get_trip_summary "
    "for a shopping trip. Any freshness problem (stale data, a signed-out account, repeated clip failures) comes "
    "first in every answer, store by store: lead with it, because deals may have changed since the last good run. "
    "Name the store, and the account label where the answer has one, for every deal. Every tool takes an "
    "optional `vendor` to look at one store; without it the answer covers every store. get_deals searches the "
    "ranked deals, get_clip_activity shows what was clipped or failed lately, and get_purchase_history answers "
    "how often the household buys something. Prices are in cents. These tools only report: nothing here clips, "
    "changes, or deletes anything."
)

# What the first two tools say about freshness; the description is what Duet reads.
LEAD_WITH_FRESHNESS = (
    "`freshness` comes first in the answer, and each store's block has its own. If `freshness.ok` is false, "
    "lead with `freshness.warnings` (stale data, signed out of a store, repeated clip failures; each starts with "
    "the store it is about) before any deal, and say plainly that the deals may be out of date."
)

_FRESHNESS_KEYS = ("ok", "stale", "warnings")


# --- settings ---------------------------------------------------------------------------------
def clipper_url(env: Mapping[str, str]) -> str:
    """Where the server listens: ``COUPON_CLIPPER_URL``, else loopback on ``COUPON_CLIPPER_PORT`` (8790)."""
    url = (env.get("COUPON_CLIPPER_URL") or "").strip()
    if not url:
        url = f"http://127.0.0.1:{(env.get('COUPON_CLIPPER_PORT') or '').strip() or DEFAULT_APP_PORT}"
    return url.rstrip("/")


# --- shaping answers ----------------------------------------------------------------------------
def freshness_first(body: Any) -> dict[str, Any]:
    """``body`` with ``freshness`` as its first key, and ``ok``, ``stale`` and ``warnings`` first inside it.

    The all-stores answer (``vendor=all``) has a combined top-level ``freshness``, which is the one checked
    here; each store block under ``stores`` keeps its own, moved up to follow the store's name.

    The server already ranks the problems inside ``warnings``; this only decides what a reader meets
    first. A body that isn't an object, or has no freshness, is refused: it would hide a stale answer."""
    if not isinstance(body, dict) or not isinstance(body.get("freshness"), dict):
        raise ToolError("Coupon Clipper: the server's answer had no freshness block, so it was not used.")
    fresh: dict[str, Any] = body["freshness"]
    ordered = {k: fresh[k] for k in _FRESHNESS_KEYS if k in fresh}
    ordered.update({k: v for k, v in fresh.items() if k not in ordered})
    out = {"freshness": ordered, **{k: v for k, v in body.items() if k != "freshness"}}
    stores = out.get("stores")
    if isinstance(stores, list):  # the all-stores answer: each store's own block leads with its freshness too
        out["stores"] = [_store_block(b) for b in stores]
    return out


def _store_block(block: Any) -> Any:
    if not isinstance(block, dict) or not isinstance(block.get("freshness"), dict):
        return block
    fresh = block["freshness"]
    ordered = {k: fresh[k] for k in _FRESHNESS_KEYS if k in fresh}
    ordered.update({k: v for k, v in fresh.items() if k not in ordered})
    head = {k: block[k] for k in ("vendor", "name", "account_label") if k in block}
    return {**head, "freshness": ordered, **{k: v for k, v in block.items() if k not in head and k != "freshness"}}


def _object(body: Any) -> dict[str, Any]:
    if not isinstance(body, dict):
        raise ToolError("Coupon Clipper: the server's answer wasn't in the expected shape.")
    return body


def _refusal(exc: CouponClipperError) -> str:
    if exc.status in (401, 403):
        return (
            "Coupon Clipper: the server refused this service. COUPON_CLIPPER_TRUSTED_NETWORKS on the app host "
            "must include loopback (127.0.0.0/8) so the sidecar is trusted."
        )
    return f"Coupon Clipper: {exc.message}"


def _clean(text: str | None) -> str | None:
    text = " ".join((text or "").split())
    return text or None


# --- arguments ----------------------------------------------------------------------------------
Query = Annotated[
    str | None,
    Field(max_length=MAX_QUERY, description="Words that must all appear in the product, brand, department or offer"),
]
Department = Annotated[
    str | None, Field(max_length=MAX_QUERY, description="Exact department name, any case, e.g. Beverages")
]
Limit = Annotated[int, Field(ge=1, le=100, description="How many deals to return, best first (1 to 100)")]
Days = Annotated[int, Field(ge=1, le=90, description="How many days back (1 to 90)")]
Vendor = Annotated[
    Literal["safeway", "target", "lunardis"] | None,
    Field(description="One store: safeway, target, or lunardis. Leave out for every store"),
]
Product = Annotated[
    str, Field(min_length=1, max_length=MAX_QUERY, description="The product, brand or department to look up")
]


# --- the server -------------------------------------------------------------------------------
def build_server(client: CouponClipperClient) -> MCPServer:
    """A server with the four read tools. They call ``client``; nothing else is ever registered."""
    mcp = MCPServer(
        "coupon-clipper",
        version=__version__,
        instructions=INSTRUCTIONS,
        # The siblings' request-state policy; it only matters for a costly tool, and there is none.
        request_state_security=request_state_security(),
    )

    def store(vendor: str | None) -> str:
        return vendor or ALL_STORES

    async def get(path: str, params: Mapping[str, Any] | None = None) -> Any:
        try:
            return await anyio.to_thread.run_sync(client.get, path, params)
        except CouponClipperError as exc:
            raise ToolError(_refusal(exc)) from None

    @mcp.tool(title="Get the trip summary", annotations=READ_ONLY)
    @tier("read")
    async def get_trip_summary(vendor: Vendor = None) -> dict:
        """The one call for a shopping trip: how fresh the data is at each store, the 2 to 5 best deals for this
        household, basket offers (spend X, get Y off) and counts. Without `vendor` it covers every store (Safeway,
        Target, and Lunardi's); with it, that one store.

        `freshness` comes first in the answer, and each store's block has its own. If `freshness.ok` is false,
        lead with `freshness.warnings` (stale data, signed out of a store, repeated clip failures; each starts
        with the store it is about) before any deal, and say plainly that the deals may be out of date. Name the
        store and its account label for every deal, for example 'on the Target Circle account'. At Target, say
        that Circle deals beyond the saved coupons apply automatically at checkout, so a deal that is not saved
        can still come off the price; Target's `slots` shows how many saved-coupon slots are filled.

        Each of `top_deals` (across stores, each tagged with its `vendor`) has the product, deal text, current and
        usual price in cents, times bought, expiry and a `why`. With every store, `stores` has one block per
        store: `name`, `account_label`, `as_of`, `freshness`, its own `top_deals`, `basket_offers` (threshold,
        value and expiry), and `counts` (clipped this week, clipped in total, offers available). With one
        `vendor` the answer is that store's block.
        """
        return freshness_first(await get("/api/v1/summary", {"vendor": store(vendor)}))

    @mcp.tool(title="Get deals", annotations=READ_ONLY)
    @tier("read")
    async def get_deals(
        query: Query = None, department: Department = None, limit: Limit = 20, vendor: Vendor = None
    ) -> dict:
        """Current deals ranked best first for this household, optionally narrowed by words (`query`), a
        department, or one store (`vendor`: safeway, target, or lunardis; without it every store is ranked
        together). Each deal has its `vendor`, tier (product, brand or department match), prices in cents,
        savings, times bought, expiry, whether it is clipped, its offers, a score and a `why`. `total` counts
        every match before `limit`.

        `freshness` comes first in the answer. If `freshness.ok` is false, lead with `freshness.warnings` (each
        starts with the store it is about) before any deal. Name the store for every deal, for example 'on the
        Target Circle account'. At Target, say that Circle deals beyond the saved coupons apply automatically at
        checkout.
        """
        params = {"q": _clean(query), "department": _clean(department), "limit": limit, "vendor": store(vendor)}
        return freshness_first(await get("/api/v1/deals", params))

    @mcp.tool(title="Get clip activity", annotations=READ_ONLY)
    @tier("read")
    async def get_clip_activity(days: Days = 7, vendor: Vendor = None) -> dict:
        """Coupons clipped (or, at Target, unsaved), clip failures and extension runs in the last `days` days
        (default 7), newest first, for every store or for one (`vendor`: safeway, target, or lunardis). Each
        event and run has its `vendor`, and each run its `account_label`; name the store and account for every
        failure. `counts` summarizes the window, `failure_streaks` has each store's streak of most recent clips
        that failed in a row (`failure_streak` is the longest), and each failure has its HTTP status and error.
        `truncated` is true when a list was cut at 500 entries. Say so when there are failures; a streak means
        clipping may have stopped at that store. At Target, Circle deals beyond the saved coupons apply
        automatically, so a clip failure there does not mean those deals are lost.
        """
        return _object(await get("/api/v1/clips", {"days": days, "vendor": store(vendor)}))

    @mcp.tool(title="Get purchase history", annotations=READ_ONLY)
    @tier("read")
    async def get_purchase_history(query: Product, vendor: Vendor = None) -> dict:
        """How often the household buys something, at every store or at one (`vendor`: safeway, target, or
        lunardis). Products whose name, brand or department contain every word of `query`, most often bought
        first, each with its `vendor`, the number of purchases in the last year and in all, when it was last
        bought, the usual price paid per unit in cents (per pound for weight items), the regular price before
        discounts and units bought. Counts are per store: the same item bought at two stores is two products, so
        name the store for each. Fees, deposits and donations are not products.
        """
        text = _clean(query)
        if text is None or not _ALNUM.search(text):
            raise ToolError("query needs at least one letter or digit, e.g. 'cola' or 'oat milk'.")
        return _object(await get("/api/v1/products", {"q": text, "vendor": store(vendor)}))

    trim_tools(mcp)
    return mcp
