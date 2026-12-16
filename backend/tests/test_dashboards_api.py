"""Dashboard endpoint tests (spec 02 §Tools + §Widget contract, spec 03 §API).

Covers the frozen REST contract of ``/api/dashboards``:

- ``GET``: ``{"dashboards": [...]}`` envelope, ordered by ``updated_at``
  descending, every dashboard with its widgets embedded (position order);
- ``POST``: 201 with server-assigned widget ids (positions in input
  order), 422 whose detail enumerates the per-widget validation reasons
  (``widget[<i>]: ...`` joined with ``"; "``) for every frozen rule;
- ``PUT``: partial body — ``title`` alone renames (widgets untouched),
  ``widgets`` replaces the whole list (new ids, input order), 404 for
  unknown ids, 422 for invalid input (nothing applied);
- ``DELETE``: 204 with the widget cascade, 404 for unknown ids;
- ``POST``/``PUT`` 422 bodies stay valid JSON even for raw ``NaN``/
  ``Infinity`` tokens (accepted by Python's ``json``): the global
  validation-error handler rewrites the non-finite floats of the echoed
  ``input`` to the placeholders ``"NaN"``/``"Infinity"``/``"-Infinity"``,
  finite input is echoed unchanged.

Rows are seeded through the patched ``app.db.session_factory`` (service
level) or the REST API itself; the ordering test pins distinct
``updated_at`` values so the list order is wall-clock independent.
"""

import json
import sqlite3
import uuid
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import pytest
from app import db, schemas
from app.db import init_db
from app.models import Dashboard, utcnow
from app.services import dashboards as dashboard_service
from fastapi.testclient import TestClient

VIEW_KEYS = {"id", "title", "widgets", "created_at", "updated_at"}
WIDGET_KEYS = {"id", "type", "title", "data", "config"}

# A minimal valid widget input (no id: the server assigns it).
WIDGET: dict[str, Any] = {
    "type": "bar",
    "title": "Sales per month",
    "data": [{"label": "Jan", "value": 120}],
}


def _widget_input(**overrides: Any) -> dict[str, Any]:
    """A copy of :data:`WIDGET` with the given field overrides."""
    widget = dict(WIDGET)
    widget.update(overrides)
    return widget


def _db_path(data_dir: Path) -> Path:
    """The temporary SQLite file of the running test."""
    return data_dir / "app.db"


def _as_naive_utc(value: str) -> datetime:
    """Parse a serialized view timestamp to a naive UTC datetime.

    The same row serializes differently depending on how it was loaded
    (fresh ORM state: naive; DB reload through ``UTCDateTime``: aware
    ``Z``-suffixed) — the instant is what the contract pins, not the
    serialization detail.
    """
    parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if parsed.tzinfo is not None:
        parsed = parsed.astimezone(UTC).replace(tzinfo=None)
    return parsed


def _validation_reasons(response: Any) -> list[str]:
    """The frozen per-widget reasons of a 422 detail.

    FastAPI wraps each pydantic ``ValueError`` as ``"Value error, <msg>"``;
    the dashboard validators raise one ``ValueError`` per request field
    with every reason joined by ``"; "``. Returns the stripped messages.
    """
    assert response.status_code == 422, response.text
    messages: list[str] = []
    for error in response.json()["detail"]:
        msg = error["msg"]
        prefix = "Value error, "
        messages.append(msg[len(prefix) :] if msg.startswith(prefix) else msg)
    return messages


def _widget_rows(data_dir: Path, dashboard_id: str) -> list[dict[str, Any]]:
    """Widget rows of one dashboard, read directly from the SQLite file
    (for position/cascade assertions the API does not expose)."""
    connection = sqlite3.connect(_db_path(data_dir))
    try:
        connection.row_factory = sqlite3.Row
        rows = connection.execute(
            "SELECT * FROM widgets WHERE dashboard_id = ? ORDER BY position",
            (dashboard_id,),
        ).fetchall()
        return [dict(row) for row in rows]
    finally:
        connection.close()


def _create_via_api(
    client: TestClient,
    title: str = "Sales",
    widgets: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """POST a dashboard through the API; returns the view."""
    response = client.post(
        "/api/dashboards",
        json={"title": title, "widgets": widgets if widgets is not None else [WIDGET]},
    )
    assert response.status_code == 201, response.text
    view: dict[str, Any] = response.json()
    return view


# --- GET ----------------------------------------------------------------------


def test_list_empty_returns_envelope(client: TestClient) -> None:
    """GET /api/dashboards on an empty store is ``{"dashboards": []}``."""
    response = client.get("/api/dashboards")

    assert response.status_code == 200
    body = response.json()
    assert set(body) == {"dashboards"}
    assert body["dashboards"] == []


async def test_list_orders_by_updated_at_desc_with_widgets_embedded(
    client: TestClient,
) -> None:
    """The list is ordered by ``updated_at`` descending and every entry
    embeds its widgets in position order (frozen view keys)."""
    specs = schemas.validate_widget_inputs([WIDGET, _widget_input(title="Second")])
    older = await dashboard_service.create_dashboard("Older", specs)
    newer = await dashboard_service.create_dashboard("Newer", specs[:1])
    # Deterministic ordering: the older dashboard gets a past timestamp.
    async with db.session_factory() as session:
        stored = await session.get(Dashboard, older.id)
        assert stored is not None
        stored.updated_at = utcnow() - timedelta(hours=1)
        await session.commit()

    response = client.get("/api/dashboards")

    assert response.status_code == 200
    items = response.json()["dashboards"]
    assert [item["id"] for item in items] == [newer.id, older.id]
    for item in items:
        assert set(item) == VIEW_KEYS
        assert len(item["widgets"]) >= 1
        for widget in item["widgets"]:
            assert set(widget) == WIDGET_KEYS


# --- POST ---------------------------------------------------------------------


def test_create_returns_201_with_server_assigned_widget_ids(
    client: TestClient, isolated_app: Path
) -> None:
    """POST creates the dashboard: server-assigned (uuid) widget ids,
    widgets in input order, positions 0-based, frozen view shape."""
    widgets = [WIDGET, _widget_input(type="kpi", title="Total", data=[{"value": 120}])]

    response = client.post(
        "/api/dashboards", json={"title": "  Sales dashboard  ", "widgets": widgets}
    )

    assert response.status_code == 201, response.text
    view = response.json()
    assert set(view) == VIEW_KEYS
    assert view["title"] == "Sales dashboard"  # trimmed
    uuid.UUID(view["id"])  # server-assigned dashboard id
    assert [widget["title"] for widget in view["widgets"]] == [
        "Sales per month",
        "Total",
    ]
    for widget in view["widgets"]:
        assert set(widget) == WIDGET_KEYS
        uuid.UUID(widget["id"])  # no client id: the server assigns it
    # Positions are 0-based in input order.
    rows = _widget_rows(isolated_app, view["id"])
    assert [row["position"] for row in rows] == [0, 1]


def test_create_config_null_is_kept_as_null(client: TestClient) -> None:
    """A widget with ``config: null`` persists ``config`` as ``null``."""
    widget = _widget_input(config=None)

    response = client.post("/api/dashboards", json={"title": "T", "widgets": [widget]})

    assert response.status_code == 201
    assert response.json()["widgets"][0]["config"] is None


def test_create_accepts_every_frozen_widget_type(client: TestClient) -> None:
    """All six whitelisted widget types are accepted."""
    widgets = [
        _widget_input(type=widget_type, title=widget_type)
        for widget_type in ("bar", "line", "pie", "area", "kpi", "table")
    ]

    response = client.post(
        "/api/dashboards", json={"title": "All types", "widgets": widgets}
    )

    assert response.status_code == 201
    assert [widget["type"] for widget in response.json()["widgets"]] == [
        "bar",
        "line",
        "pie",
        "area",
        "kpi",
        "table",
    ]


@pytest.mark.parametrize(
    ("widget", "expected_reason"),
    [
        pytest.param(
            _widget_input(type="scatter"),
            "widget[0]: type 'scatter' is not one of bar|line|pie|area|kpi|table",
            id="bad-type",
        ),
        pytest.param(
            _widget_input(title=""),
            "widget[0]: title must be a non-empty string (max 200 characters)",
            id="empty-title",
        ),
        pytest.param(
            _widget_input(title="   "),
            "widget[0]: title must be a non-empty string (max 200 characters)",
            id="whitespace-title",
        ),
        pytest.param(
            _widget_input(title="x" * 201),
            "widget[0]: title exceeds 200 characters (got 201)",
            id="oversized-title",
        ),
        pytest.param(
            _widget_input(data=[]),
            "widget[0]: data must contain between 1 and 500 items (got 0)",
            id="empty-data",
        ),
        pytest.param(
            _widget_input(data=[{"label": str(i), "value": i} for i in range(501)]),
            "widget[0]: data must contain between 1 and 500 items (got 501)",
            id="oversized-data",
        ),
        pytest.param(
            _widget_input(data=[{"nested": {"a": 1}}]),
            "widget[0]: data[0]['nested'] must be a JSON scalar "
            "(string, finite number, boolean or null); "
            "nested objects and arrays are not allowed",
            id="nested-data-value",
        ),
        pytest.param(
            _widget_input(data=[{"list": [1, 2]}]),
            "widget[0]: data[0]['list'] must be a JSON scalar "
            "(string, finite number, boolean or null); "
            "nested objects and arrays are not allowed",
            id="array-data-value",
        ),
        pytest.param(
            _widget_input(data=[["not", "an", "object"]]),
            "widget[0]: data[0] must be a flat object with scalar values only",
            id="non-object-row",
        ),
        pytest.param(
            _widget_input(config="red"),
            "widget[0]: config must be an object or null",
            id="non-object-config",
        ),
        pytest.param(
            _widget_input(config={"series": {"hidden": True}}),
            "widget[0]: config['series'] must be a JSON scalar or an array of strings",
            id="nested-config-value",
        ),
    ],
)
def test_create_rejects_invalid_widgets_with_frozen_wording(
    client: TestClient,
    widget: dict[str, Any],
    expected_reason: str,
) -> None:
    """Each frozen validation rule fails the POST with the exact
    per-widget reason (422), and nothing is persisted."""
    response = client.post("/api/dashboards", json={"title": "T", "widgets": [widget]})

    assert _validation_reasons(response) == [expected_reason]
    assert client.get("/api/dashboards").json()["dashboards"] == []


def test_create_joins_multiple_reasons_with_semicolon(client: TestClient) -> None:
    """Reasons of several invalid widgets are joined with ``"; "`` and
    keep their ``widget[<i>]:`` index prefixes."""
    widgets = [
        _widget_input(type="scatter"),
        _widget_input(title="OK", data=[{"a": 1}]),
        _widget_input(title="", data=[]),
    ]

    response = client.post("/api/dashboards", json={"title": "T", "widgets": widgets})

    assert _validation_reasons(response) == [
        "widget[0]: type 'scatter' is not one of bar|line|pie|area|kpi|table; "
        "widget[2]: title must be a non-empty string "
        "(max 200 characters); "
        "widget[2]: data must contain between 1 and 500 items (got 0)"
    ]


@pytest.mark.parametrize(
    ("body", "expected_reason"),
    [
        pytest.param(
            {"title": "", "widgets": [WIDGET]},
            "title must be a non-empty string (max 200 characters)",
            id="empty-dashboard-title",
        ),
        pytest.param(
            {"title": "x" * 201, "widgets": [WIDGET]},
            "title exceeds 200 characters (got 201)",
            id="oversized-dashboard-title",
        ),
        pytest.param(
            {"title": "T", "widgets": "nope"},
            "widgets must be an array of widget objects",
            id="widgets-not-array",
        ),
        pytest.param(
            {"title": "T", "widgets": [42]},
            "widget[0]: must be an object with keys 'type', 'title', "
            "'data' and optional 'config'",
            id="widget-not-object",
        ),
        pytest.param(
            {"title": "T", "widgets": [{"title": "T", "data": [{"a": 1}]}]},
            "widget[0]: missing 'type' (one of bar|line|pie|area|kpi|table)",
            id="missing-type",
        ),
    ],
)
def test_create_rejects_invalid_titles_and_shapes(
    client: TestClient,
    body: dict[str, Any],
    expected_reason: str,
) -> None:
    """Dashboard-title rules and widget-shape rules fail with 422."""
    response = client.post("/api/dashboards", json=body)

    assert expected_reason in _validation_reasons(response)


def test_create_accepts_500_data_items(client: TestClient) -> None:
    """The upper data bound is inclusive: 500 flat rows pass."""
    widget = _widget_input(data=[{"label": str(i), "value": i} for i in range(500)])

    response = client.post("/api/dashboards", json={"title": "T", "widgets": [widget]})

    assert response.status_code == 201
    assert len(response.json()["widgets"][0]["data"]) == 500


# Raw ``NaN``/``Infinity`` tokens (accepted by Python's ``json``) reach the
# validators as non-finite floats: the 422 body must stay valid JSON, so the
# global handler echoes them as placeholder strings instead of the raw float
# (which would crash ``JSONResponse.render`` with a 500).


@pytest.mark.parametrize(
    ("token", "placeholder"),
    [
        pytest.param("NaN", "NaN", id="nan"),
        pytest.param("Infinity", "Infinity", id="infinity"),
        pytest.param("-Infinity", "-Infinity", id="negative-infinity"),
    ],
)
def test_create_non_finite_float_is_422_with_sanitized_input(
    client: TestClient,
    token: str,
    placeholder: str,
) -> None:
    """A raw non-finite float in widget data fails with 422 whose body is
    valid JSON: the echoed widget ``input`` carries the readable placeholder
    instead of the non-finite float, and nothing is persisted."""
    raw_body = (
        '{"title":"T","widgets":[{"type":"bar","title":"t",'
        f'"data":[{{"value":{token}}}]}}]}}'
    )
    # ``json=`` cannot express the non-finite tokens: the raw body string
    # goes through ``content=`` (Python's ``json.loads`` accepts them).
    response = client.post(
        "/api/dashboards",
        content=raw_body,
        headers={"Content-Type": "application/json"},
    )

    assert response.status_code == 422, response.text
    body = json.loads(response.content)  # the body is valid JSON
    detail = body["detail"]
    assert "widget[0]:" in detail[0]["msg"]
    assert detail[0]["input"] == [
        {"type": "bar", "title": "t", "data": [{"value": placeholder}]}
    ]
    assert client.get("/api/dashboards").json()["dashboards"] == []


def test_create_non_finite_float_in_config_is_422_with_sanitized_input(
    client: TestClient,
) -> None:
    """The sanitizer recurses into nested values: a non-finite float inside
    ``config`` (here an array value) is replaced by its placeholder in the
    echoed input, while the finite neighbours stay untouched."""
    raw_body = (
        '{"title":"T","widgets":[{"type":"bar","title":"t",'
        '"data":[{"value":1}],"config":{"x":[NaN,2]}}]}'
    )

    response = client.post(
        "/api/dashboards",
        content=raw_body,
        headers={"Content-Type": "application/json"},
    )

    assert response.status_code == 422, response.text
    body = json.loads(response.content)  # the body is valid JSON
    detail = body["detail"]
    assert "widget[0]:" in detail[0]["msg"]
    assert detail[0]["input"] == [
        {
            "type": "bar",
            "title": "t",
            "data": [{"value": 1}],
            "config": {"x": ["NaN", 2]},
        }
    ]
    assert client.get("/api/dashboards").json()["dashboards"] == []


def test_create_422_detail_shape_is_unchanged_for_finite_input(
    client: TestClient,
) -> None:
    """The sanitizing handler keeps FastAPI's default 422 detail shape:
    ``loc``/``msg``/``type``/``input`` per error, the frozen wording, and
    finite input echoed unchanged (no placeholders injected)."""
    widgets = [_widget_input(type="scatter")]

    response = client.post("/api/dashboards", json={"title": "T", "widgets": widgets})

    assert response.status_code == 422, response.text
    detail = response.json()["detail"]
    assert {"loc", "msg", "type", "input"} <= set(detail[0])
    assert (
        "widget[0]: type 'scatter' is not one of bar|line|pie|area|kpi|table"
        in detail[0]["msg"]
    )
    assert detail[0]["input"] == widgets


# --- PUT ----------------------------------------------------------------------


def test_put_title_only_keeps_widgets_untouched(client: TestClient) -> None:
    """A title-only PUT renames the dashboard: the widgets (ids included)
    are untouched and the activity timestamp is bumped."""
    view = _create_via_api(client, "Original")
    widget_ids = [widget["id"] for widget in view["widgets"]]

    response = client.put(f"/api/dashboards/{view['id']}", json={"title": "Renamed"})

    assert response.status_code == 200, response.text
    updated = response.json()
    assert updated["title"] == "Renamed"
    assert [widget["id"] for widget in updated["widgets"]] == widget_ids
    assert _as_naive_utc(updated["updated_at"]) >= _as_naive_utc(view["updated_at"])
    assert _as_naive_utc(updated["created_at"]) == _as_naive_utc(view["created_at"])


def test_put_widgets_replaces_the_whole_list(
    client: TestClient, isolated_app: Path
) -> None:
    """A ``widgets`` PUT replaces the entire list: new server ids,
    positions in input order, previous rows cascaded away."""
    view = _create_via_api(client)
    old_ids = {widget["id"] for widget in view["widgets"]}

    replacement = [
        _widget_input(type="line", title="Trend", data=[{"label": "Jan", "value": 1}]),
        _widget_input(type="table", title="Rows", data=[{"a": "x"}]),
    ]
    response = client.put(
        f"/api/dashboards/{view['id']}", json={"widgets": replacement}
    )

    assert response.status_code == 200, response.text
    updated = response.json()
    new_ids = [widget["id"] for widget in updated["widgets"]]
    assert [widget["title"] for widget in updated["widgets"]] == ["Trend", "Rows"]
    assert not old_ids & set(new_ids)  # replaced, not reused
    for widget_id in new_ids:
        uuid.UUID(widget_id)
    rows = _widget_rows(isolated_app, view["id"])
    assert [row["position"] for row in rows] == [0, 1]
    assert updated["title"] == "Sales"  # title untouched


def test_put_unknown_dashboard_is_404(client: TestClient) -> None:
    """PUT of an unknown id fails with the frozen 404 detail."""
    response = client.put("/api/dashboards/no-such-id", json={"title": "X"})

    assert response.status_code == 404
    assert response.json() == {"detail": "dashboard not found: no-such-id"}


def test_put_invalid_widgets_is_422_and_applies_nothing(client: TestClient) -> None:
    """An invalid ``widgets`` PUT fails with 422 and leaves the stored
    dashboard completely untouched (validation runs before the update)."""
    view = _create_via_api(client, "Original")

    response = client.put(
        f"/api/dashboards/{view['id']}",
        json={"title": "Renamed", "widgets": [_widget_input(type="scatter")]},
    )

    assert _validation_reasons(response) == [
        "widget[0]: type 'scatter' is not one of bar|line|pie|area|kpi|table"
    ]
    stored = client.get("/api/dashboards").json()["dashboards"][0]
    assert stored["title"] == "Original"
    assert stored["widgets"] == view["widgets"]


def test_put_empty_body_is_accepted(client: TestClient) -> None:
    """A partial body without fields is valid: the dashboard is
    returned unchanged."""
    view = _create_via_api(client)

    response = client.put(f"/api/dashboards/{view['id']}", json={})

    assert response.status_code == 200
    assert response.json()["title"] == view["title"]


def test_put_non_finite_float_is_422_with_sanitized_input(
    client: TestClient,
) -> None:
    """The sanitizing 422 handler is global: a ``PUT`` body with a raw
    ``NaN`` token fails the same way — valid JSON body, placeholder string
    in the echoed widget ``input``."""
    view = _create_via_api(client)
    raw_body = '{"widgets":[{"type":"bar","title":"t","data":[{"value":NaN}]}]}'

    response = client.put(
        f"/api/dashboards/{view['id']}",
        content=raw_body,
        headers={"Content-Type": "application/json"},
    )

    assert response.status_code == 422, response.text
    body = json.loads(response.content)  # the body is valid JSON
    detail = body["detail"]
    assert "widget[0]:" in detail[0]["msg"]
    assert detail[0]["input"] == [
        {"type": "bar", "title": "t", "data": [{"value": "NaN"}]}
    ]


# --- DELETE -------------------------------------------------------------------


def test_delete_removes_dashboard_and_cascades_widgets(
    client: TestClient, isolated_app: Path
) -> None:
    """DELETE answers 204 and the widgets cascade away with the parent."""
    view = _create_via_api(client)
    assert len(_widget_rows(isolated_app, view["id"])) == 1

    response = client.delete(f"/api/dashboards/{view['id']}")

    assert response.status_code == 204
    assert response.content == b""
    assert _widget_rows(isolated_app, view["id"]) == []
    assert client.get("/api/dashboards").json()["dashboards"] == []


def test_delete_unknown_dashboard_is_404(client: TestClient) -> None:
    """DELETE of an unknown id fails with the frozen 404 detail."""
    response = client.delete("/api/dashboards/no-such-id")

    assert response.status_code == 404
    assert response.json() == {"detail": "dashboard not found: no-such-id"}


# --- Service-level contract (shared by REST and agent tools) --------------------


async def test_service_remove_widget_renumbers_positions() -> None:
    """``remove_widget`` renumbers the remaining widgets to contiguous
    0-based positions, keeping their relative order."""
    await init_db()
    specs = schemas.validate_widget_inputs(
        [
            _widget_input(title="First"),
            _widget_input(title="Second"),
            _widget_input(title="Third"),
        ]
    )
    dashboard = await dashboard_service.create_dashboard("Ordering", specs)
    widget_ids = [widget.id for widget in dashboard.widgets]

    updated = await dashboard_service.remove_widget(dashboard.id, widget_ids[1])

    assert [widget.title for widget in updated.widgets] == ["First", "Third"]
    assert [widget.position for widget in updated.widgets] == [0, 1]
