"""coupon-clipper-mcp's tools, against a fake Coupon Clipper server (a stub client that records every call).

Calls go through the SDK's in-process client, so arguments are validated against each tool's input
schema as a real MCP call would be, and the caller is local (every tier allowed).
"""

from __future__ import annotations

import json
from typing import Any

import pytest
from mcp import Client

from coupon_clipper_mcp import remote, server
from coupon_clipper_mcp.client import CouponClipperClient, CouponClipperError

TOOLS = {"get_trip_summary", "get_deals", "get_clip_activity", "get_purchase_history"}

STALE = {
    "last_good_run_age_days": 9.1,
    "clip_failure_streak": 0,
    "signed_out": True,
    "stale_after_days": 7,
    "stale": True,
    "ok": False,
    "last_good_run": {"machine": "laptop", "started_at": "2026-11-20T18:00:00Z", "status": "ok"},
    "last_run": {"machine": "desktop", "started_at": "2026-11-29T08:00:00Z", "status": "signed_out"},
    "last_clip_error": None,
    "warnings": [
        "Data is stale: the last good run was 9.1 days ago (2026-11-20, on laptop). Deals may have changed since.",
        "Safeway signed the account out (run at 2026-11-29T08:00:00Z on desktop). Sign in to safeway.com in Chrome.",
    ],
}
FRESH = {"ok": True, "stale": False, "warnings": [], "stale_after_days": 7}

DEAL = {
    "id": "product:bpn:100000001",
    "tier": "product",
    "product": {"id": 12, "name": "Example Diet Cola 12 Pack", "unit": "each"},
    "deal_text": "sale $6.99 + $1.00 OFF",
    "current_price_cents": 599,
    "usual_price_cents": 899,
    "times_bought": 3,
    "expires": "2026-12-08T06:59:59Z",
    "why": "On sale for $6.99, plus $1.00 off with the coupon: $5.99.",
}
BASKET = {"vendor_offer_id": "1000003", "kind": "whole_order", "threshold_cents": 7500, "value_cents": 1000}
PRODUCT = {"id": 12, "name": "Example Diet Cola 12 Pack", "times_bought": 3, "usual_price_cents": 749}


def body_for(path: str, freshness: dict[str, Any]) -> Any:
    # Deliberately puts `freshness` last, to show the tool is what puts it first.
    if path == "/api/v1/summary":
        return {
            "vendor": "safeway",
            "generated_at": "2026-12-02T16:00:00Z",
            "as_of": None,
            "top_deals": [DEAL],
            "basket_offers": [BASKET],
            "counts": {"clipped_this_week": 41, "clipped_total": 388, "offers_available": 397},
            "freshness": freshness,
        }
    if path == "/api/v1/deals":
        return {"vendor": "safeway", "total": 14, "deals": [DEAL], "freshness": freshness}
    if path == "/api/v1/clips":
        return {"vendor": "safeway", "days": 7, "counts": {"clipped": 41, "failed": 1, "runs": 6}, "failure_streak": 0}
    if path == "/api/v1/products":
        return {"vendor": "safeway", "query": "cola", "total": 1, "products": [PRODUCT]}
    raise CouponClipperError("Not found", 404)


class FakeServer:
    """Stands in for CouponClipperClient: answers from the data above and records every call."""

    def __init__(self, freshness: dict[str, Any] | None = None, fail: CouponClipperError | None = None) -> None:
        self.calls: list[tuple[str, dict[str, Any]]] = []
        self.freshness = freshness if freshness is not None else FRESH
        self.fail = fail

    def get(self, path: str, params: dict[str, Any] | None = None) -> Any:
        self.calls.append((path, dict(params or {})))
        if self.fail:
            raise self.fail
        return body_for(path, self.freshness)


def text(result: Any) -> str:
    return result.content[0].text


def data(result: Any) -> Any:
    assert not result.is_error, text(result)
    return json.loads(text(result))


async def call(fake: FakeServer, tool: str, args: dict[str, Any] | None = None) -> Any:
    async with Client(server.build_server(fake)) as c:  # type: ignore[arg-type]
        return await c.call_tool(tool, args or {})


# --- settings -----------------------------------------------------------------------------
def test_clipper_url():
    assert server.clipper_url({}) == "http://127.0.0.1:8790"
    assert server.clipper_url({"COUPON_CLIPPER_PORT": "8795"}) == "http://127.0.0.1:8795"
    assert server.clipper_url({"COUPON_CLIPPER_URL": "  "}) == "http://127.0.0.1:8790"
    url = {"COUPON_CLIPPER_PORT": "9000", "COUPON_CLIPPER_URL": "http://192.0.2.10:8790/"}
    assert server.clipper_url(url) == "http://192.0.2.10:8790"


# --- no write tool exists -----------------------------------------------------------------
@pytest.mark.anyio
async def test_exactly_the_four_read_tools_are_registered():
    listed = await server.build_server(FakeServer()).list_tools()  # type: ignore[arg-type]
    assert {t.name for t in listed} == TOOLS


@pytest.mark.anyio
async def test_every_tool_is_read_tier_and_read_only():
    mcp = server.build_server(FakeServer())  # type: ignore[arg-type]
    for listed in await mcp.list_tools():
        spec = remote.tier_of(mcp._tool_manager.get_tool(listed.name).fn)
        assert spec is not None, f"{listed.name} has no @tier"
        assert (spec.tier, spec.confirm) == ("read", None), listed.name
        hints = listed.annotations
        assert hints.read_only_hint is True and hints.open_world_hint is False, listed.name


@pytest.mark.anyio
async def test_no_tool_takes_an_argument_that_could_change_anything():
    # Every argument is a filter or a window; nothing names a vendor offer, a product or a run.
    allowed = {"query", "department", "limit", "days"}
    for tool in await server.build_server(FakeServer()).list_tools():  # type: ignore[arg-type]
        assert set(tool.input_schema.get("properties", {})) <= allowed, tool.name


@pytest.mark.anyio
async def test_a_write_tool_name_is_unknown():
    for name in ("clip_offer", "clip_all", "set_profile", "delete_run", "log_purchase"):
        fake = FakeServer()
        assert (await call(fake, name)).is_error
        assert fake.calls == []


def test_the_client_can_only_get():
    methods = {m for m in dir(CouponClipperClient) if not m.startswith("_")}
    assert methods == {"get"}


@pytest.mark.anyio
async def test_the_instructions_say_nothing_here_changes_anything():
    async with Client(server.build_server(FakeServer())) as c:  # type: ignore[arg-type]
        assert "nothing here clips, changes, or deletes anything" in (c.instructions or "")


# --- get_trip_summary ---------------------------------------------------------------------
@pytest.mark.anyio
async def test_trip_summary_puts_freshness_first_even_when_the_server_puts_it_last():
    fake = FakeServer(freshness=STALE)
    result = await call(fake, "get_trip_summary")
    out = data(result)
    assert fake.calls == [("/api/v1/summary", {})]
    assert list(out)[0] == "freshness"
    assert list(out["freshness"])[:3] == ["ok", "stale", "warnings"]
    # The text Duet reads begins with the problem, ahead of any deal.
    body = text(result)
    assert body.index('"freshness"') < body.index('"top_deals"') < body.index('"basket_offers"')
    assert body.index('"warnings"') < body.index("Example Diet Cola")


@pytest.mark.anyio
async def test_trip_summary_keeps_the_most_important_warning_first_and_loses_nothing():
    out = data(await call(FakeServer(freshness=STALE), "get_trip_summary"))
    assert out["freshness"]["warnings"] == STALE["warnings"]
    assert out["freshness"]["warnings"][0].startswith("Data is stale")
    assert {k: v for k, v in out["freshness"].items()} == STALE
    assert out["top_deals"] == [DEAL]
    assert out["basket_offers"] == [BASKET]
    assert out["counts"] == {"clipped_this_week": 41, "clipped_total": 388, "offers_available": 397}
    assert out["vendor"] == "safeway"


@pytest.mark.anyio
async def test_trip_summary_with_fresh_data_is_still_freshness_first():
    out = data(await call(FakeServer(), "get_trip_summary"))
    assert list(out)[0] == "freshness"
    assert out["freshness"]["ok"] is True


@pytest.mark.anyio
async def test_the_description_tells_duet_to_lead_with_freshness():
    listed = {t.name: t for t in await server.build_server(FakeServer()).list_tools()}  # type: ignore[arg-type]
    for name in ("get_trip_summary", "get_deals"):
        assert "lead with `freshness.warnings`" in (listed[name].description or ""), name


@pytest.mark.anyio
async def test_an_answer_without_freshness_is_not_passed_on():
    fake = FakeServer()
    fake.get = lambda path, params=None: {"top_deals": [DEAL]}  # type: ignore[method-assign]
    result = await call(fake, "get_trip_summary")
    assert result.is_error
    assert "freshness" in text(result)


# --- get_deals ----------------------------------------------------------------------------
@pytest.mark.anyio
async def test_get_deals_passes_filters_and_leads_with_freshness():
    fake = FakeServer(freshness=STALE)
    out = data(await call(fake, "get_deals", {"query": "  diet   cola ", "department": "Beverages", "limit": 5}))
    assert fake.calls == [("/api/v1/deals", {"q": "diet cola", "department": "Beverages", "limit": 5})]
    assert list(out)[0] == "freshness"
    assert out["total"] == 14 and out["deals"] == [DEAL]


@pytest.mark.anyio
async def test_get_deals_defaults_and_blank_filters_are_left_out():
    fake = FakeServer()
    data(await call(fake, "get_deals", {"query": "   ", "department": ""}))
    assert fake.calls == [("/api/v1/deals", {"q": None, "department": None, "limit": 20})]


@pytest.mark.anyio
@pytest.mark.parametrize("args", [{"limit": 0}, {"limit": 101}, {"query": "x" * 101}])
async def test_get_deals_refuses_arguments_out_of_range(args):
    fake = FakeServer()
    assert (await call(fake, "get_deals", args)).is_error
    assert fake.calls == []


# --- get_clip_activity --------------------------------------------------------------------
@pytest.mark.anyio
async def test_get_clip_activity_passes_the_window():
    fake = FakeServer()
    out = data(await call(fake, "get_clip_activity"))
    assert fake.calls == [("/api/v1/clips", {"days": 7})]
    assert out["counts"] == {"clipped": 41, "failed": 1, "runs": 6}
    fake = FakeServer()
    data(await call(fake, "get_clip_activity", {"days": 30}))
    assert fake.calls == [("/api/v1/clips", {"days": 30})]


@pytest.mark.anyio
@pytest.mark.parametrize("days", [0, 91, -1])
async def test_get_clip_activity_refuses_a_window_out_of_range(days):
    fake = FakeServer()
    assert (await call(fake, "get_clip_activity", {"days": days})).is_error
    assert fake.calls == []


# --- get_purchase_history -----------------------------------------------------------------
@pytest.mark.anyio
async def test_get_purchase_history_asks_for_the_products():
    fake = FakeServer()
    out = data(await call(fake, "get_purchase_history", {"query": " cola "}))
    assert fake.calls == [("/api/v1/products", {"q": "cola"})]
    assert out["products"] == [PRODUCT]


@pytest.mark.anyio
@pytest.mark.parametrize("query", ["", "   ", "!!!", "-", "x" * 101])
async def test_get_purchase_history_refuses_a_query_the_server_would_refuse(query):
    fake = FakeServer()
    assert (await call(fake, "get_purchase_history", {"query": query})).is_error
    assert fake.calls == []


@pytest.mark.anyio
async def test_get_purchase_history_requires_a_query():
    fake = FakeServer()
    assert (await call(fake, "get_purchase_history", {})).is_error
    assert fake.calls == []


# --- when the server says no --------------------------------------------------------------
@pytest.mark.anyio
async def test_the_servers_error_text_is_passed_on():
    fake = FakeServer(fail=CouponClipperError("unknown vendor", 400))
    result = await call(fake, "get_deals")
    assert result.is_error and "unknown vendor" in text(result)


@pytest.mark.anyio
async def test_a_down_server_is_one_clear_message():
    fake = FakeServer(fail=CouponClipperError("The Coupon Clipper server isn't answering right now."))
    for tool, args in (("get_trip_summary", {}), ("get_purchase_history", {"query": "cola"})):
        result = await call(fake, tool, args)
        assert result.is_error and "isn't answering" in text(result)


@pytest.mark.anyio
@pytest.mark.parametrize("status", [401, 403])
async def test_a_refusal_of_this_service_says_what_to_fix(status):
    result = await call(FakeServer(fail=CouponClipperError("Cloudflare Access identity required", status)), "get_deals")
    assert result.is_error
    assert "COUPON_CLIPPER_TRUSTED_NETWORKS" in text(result) and "loopback" in text(result)
