"""``UnhandledErrorMiddleware`` pins (M5 error-handling audit; spec 03 §API).

The guard turns unhandled exceptions into a generic JSON 500 WITH CORS
headers (it is registered inside the CORS middleware), logs the full
traceback server-side, re-raises once a streaming response has started, and
leaves the frozen ``HTTPException`` / 422 shapes untouched (they are
resolved by the inner ``ExceptionMiddleware`` and never reach the guard).

The raising routes are test-only: a fixture registers them on the real
``app`` and removes them afterwards, so no other test sees them.
"""

import logging
from collections.abc import AsyncIterator, Iterator

import pytest
from app.main import UnhandledErrorMiddleware, app
from fastapi.responses import StreamingResponse
from fastapi.testclient import TestClient
from starlette.middleware.cors import CORSMiddleware

RAISE_PATH = "/api/__test_raise"
STREAM_PATH = "/api/__test_stream"
SECRET_MARKER = "secret-traceback-marker-42"
STREAM_MARKER = "stream-failure-marker"


@pytest.fixture()
def raising_routes() -> Iterator[None]:
    """Register the test-only raising routes, then remove them again."""

    @app.get(RAISE_PATH)
    async def raise_unhandled() -> dict[str, str]:
        raise RuntimeError(SECRET_MARKER)

    @app.get(STREAM_PATH)
    async def stream_then_raise() -> StreamingResponse:
        async def generate() -> AsyncIterator[bytes]:
            yield b"partial payload"
            raise RuntimeError(STREAM_MARKER)

        return StreamingResponse(generate())

    try:
        yield
    finally:
        test_paths = {RAISE_PATH, STREAM_PATH}
        app.router.routes = [
            route
            for route in app.router.routes
            if getattr(route, "path", None) not in test_paths
        ]


def test_unhandled_exception_answers_generic_json_500(
    client: TestClient, raising_routes: None
) -> None:
    """An unhandled route exception becomes ``{"detail": "internal server
    error"}`` JSON — never the traceback."""
    response = client.get(RAISE_PATH)

    assert response.status_code == 500
    assert response.headers["content-type"].startswith("application/json")
    assert response.json() == {"detail": "internal server error"}
    assert SECRET_MARKER not in response.text
    assert "Traceback" not in response.text
    assert "RuntimeError" not in response.text


def test_unhandled_500_carries_cors_headers(
    client: TestClient, raising_routes: None
) -> None:
    """The guard runs INSIDE the CORS middleware, so its 500 response
    carries the CORS headers (the browser frontend can read it)."""
    response = client.get(RAISE_PATH, headers={"Origin": "http://localhost:3000"})

    assert response.status_code == 500
    assert response.headers["access-control-allow-origin"] == "http://localhost:3000"


def test_unhandled_exception_is_logged_with_traceback(
    client: TestClient, raising_routes: None, caplog: pytest.LogCaptureFixture
) -> None:
    """The full traceback goes to the server log (not to the client)."""
    with caplog.at_level(logging.ERROR, logger="app.main"):
        response = client.get(RAISE_PATH)

    assert response.status_code == 500
    assert "Unhandled exception on GET /api/__test_raise" in caplog.text
    records = [r for r in caplog.records if "Unhandled exception" in r.getMessage()]
    assert records, "the guard must log the exception"
    assert records[0].exc_info is not None
    assert isinstance(records[0].exc_info[1], RuntimeError)
    assert SECRET_MARKER in str(records[0].exc_info[1])


def test_streaming_exception_after_response_started_is_reraised(
    client: TestClient, raising_routes: None
) -> None:
    """Once a streaming response has started, the guard cannot replace it:
    the exception is re-raised so the standard chain logs it and the
    connection closes (TestClient surfaces it with the default
    ``raise_server_exceptions=True``)."""
    with pytest.raises(RuntimeError, match=STREAM_MARKER):
        client.get(STREAM_PATH)


def test_http_exception_404_shape_is_untouched(client: TestClient) -> None:
    """``HTTPException`` never reaches the guard: the frozen plain-JSON 404
    shape is unchanged."""
    response = client.get("/api/documents/does-not-exist")

    assert response.status_code == 404
    assert response.json() == {"detail": "document not found"}


def test_validation_error_422_shape_is_untouched(client: TestClient) -> None:
    """Request validation still answers the frozen 422 envelope
    (``{"detail": [...]}``) — the registered handler wins over the guard."""
    response = client.post("/api/chat", json={})

    assert response.status_code == 422
    detail = response.json()["detail"]
    assert isinstance(detail, list)
    assert detail and {"loc", "msg", "type"} <= set(detail[0])


def test_guard_is_registered_inside_the_cors_middleware() -> None:
    """Stack order pin: ``add_middleware`` makes later additions outermost,
    so CORS (added last) must wrap the guard — otherwise the 500 would
    bypass the CORS headers."""
    middleware_types = [mw.cls for mw in app.user_middleware]

    assert UnhandledErrorMiddleware in middleware_types
    assert middleware_types.index(UnhandledErrorMiddleware) > 0
    # The outermost user middleware is the CORS middleware.
    assert middleware_types[0] is CORSMiddleware
