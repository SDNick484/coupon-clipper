"""Shared fixtures."""

from __future__ import annotations

import pytest


# Async tests use anyio's pytest plugin (marked with pytest.mark.anyio) rather than
# pytest-asyncio, as in the sibling servers: the shared tests rely on this fixture.
@pytest.fixture
def anyio_backend() -> str:
    return "asyncio"
