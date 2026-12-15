"""Shared fixtures for the backend test suite."""

from collections.abc import Iterator

import pytest
from app.main import app
from fastapi.testclient import TestClient


@pytest.fixture()
def client() -> Iterator[TestClient]:
    """Return a TestClient bound to the FastAPI application."""
    with TestClient(app) as test_client:
        yield test_client
