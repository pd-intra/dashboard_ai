"""M0 tests: healthcheck endpoint and CORS restriction (spec 03 - Security)."""

from fastapi.testclient import TestClient

FRONTEND_ORIGIN = "http://localhost:3000"


def test_health_returns_ok_json(client: TestClient) -> None:
    """GET /api/health responds 200 with exactly {"status": "ok"}."""
    response = client.get("/api/health")

    assert response.status_code == 200
    assert response.json() == {"status": "ok"}


def test_cors_allows_frontend_origin(client: TestClient) -> None:
    """A request from the frontend origin gets the allow-origin header back."""
    response = client.get("/api/health", headers={"Origin": FRONTEND_ORIGIN})

    assert response.status_code == 200
    assert response.headers["access-control-allow-origin"] == FRONTEND_ORIGIN


def test_cors_rejects_unknown_origin(client: TestClient) -> None:
    """An origin outside the allow-list gets no allow-origin header."""
    response = client.get("/api/health", headers={"Origin": "http://evil.example"})

    assert response.status_code == 200
    assert "access-control-allow-origin" not in response.headers
