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

Conversation scoping (M4 bug fix): every view carries
``conversation_id`` (``null`` for legacy rows); ``GET`` accepts an
optional ``conversation_id`` filter (only that conversation's
dashboards — legacy rows excluded); ``POST`` accepts an optional
``conversation_id`` (blank normalized to ``null``). The startup
migration test pins the lightweight ``init_db`` upgrade of an
old-schema ``dashboards`` table.
"""

import json
import sqlite3
import uuid
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any

import pytest
from app import db, schemas
from app.db import init_db
from app.models import Dashboard, utcnow
from app.services import dashboards as dashboard_service
from fastapi.testclient import TestClient
from helpers import seed_conversation

VIEW_KEYS = {"id", "title", "conversation_id", "widgets", "created_at", "updated_at"}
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
    """Enforce the Z-suffixed UTC wire contract, return a naive UTC datetime.

    Spec 03 §API (user decision 2026-12-16): every serialized timestamp —
    fresh ORM state and DB reloads through ``UTCDateTime`` alike — ends
    with ``Z`` and denotes a UTC instant. This helper fails loudly on any
    deviation; comparisons use the instant.
    """
    assert value.endswith("Z"), f"not Z-suffixed UTC: {value!r}"
    parsed = datetime.fromisoformat(value[: -1])
    assert parsed.tzinfo is None, f"unexpected offset in {value!r}"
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
    conversation_id: str | None = None,
) -> dict[str, Any]:
    """POST a dashboard through the API; returns the view.

    ``conversation_id`` (when given) scopes the dashboard to that
    conversation; absent keeps the request unscoped (legacy row).
    """
    body: dict[str, Any] = {
        "title": title,
        "widgets": widgets if widgets is not None else [WIDGET],
    }
    if conversation_id is not None:
        body["conversation_id"] = conversation_id
    response = client.post("/api/dashboards", json=body)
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
    assert view["conversation_id"] is None  # unscoped: no conversation given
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


# --- Conversation scoping (M4 bug fix) ------------------------------------------


def test_create_echoes_the_conversation_id(
    client: TestClient, isolated_app: Path
) -> None:
    """POST with ``conversation_id`` echoes it in the view and persists
    it on the row (the dashboard belongs to that conversation)."""
    conversation_id = str(uuid.uuid4())
    seed_conversation(isolated_app, conversation_id)

    response = client.post(
        "/api/dashboards",
        json={
            "title": "Scoped",
            "widgets": [WIDGET],
            "conversation_id": conversation_id,
        },
    )

    assert response.status_code == 201, response.text
    view = response.json()
    assert view["conversation_id"] == conversation_id
    listing = client.get("/api/dashboards").json()["dashboards"]
    assert [item["conversation_id"] for item in listing] == [conversation_id]


@pytest.mark.parametrize("blank", ["", "   ", "\t"], ids=["empty", "spaces", "tab"])
def test_create_blank_conversation_id_is_unscoped(
    client: TestClient, isolated_app: Path, blank: str
) -> None:
    """A blank ``conversation_id`` normalizes to ``null`` (same pattern
    as ``ChatRequest.conversation_id``): the dashboard is unscoped."""
    response = client.post(
        "/api/dashboards",
        json={"title": "T", "widgets": [WIDGET], "conversation_id": blank},
    )

    assert response.status_code == 201, response.text
    assert response.json()["conversation_id"] is None


def _scoped_fixture(client: TestClient, isolated_app: Path) -> dict[str, Any]:
    """Seed two conversations and three dashboards (A-scoped, B-scoped,
    legacy); return the ids for the filter assertions."""
    conversation_a = str(uuid.uuid4())
    conversation_b = str(uuid.uuid4())
    seed_conversation(isolated_app, conversation_a)
    seed_conversation(isolated_app, conversation_b)
    dashboard_a = _create_via_api(client, "A", conversation_id=conversation_a)
    dashboard_b = _create_via_api(client, "B", conversation_id=conversation_b)
    legacy = _create_via_api(client, "Legacy")  # unscoped: no conversation_id
    return {
        "a": conversation_a,
        "b": conversation_b,
        "dashboard_a": dashboard_a["id"],
        "dashboard_b": dashboard_b["id"],
        "legacy": legacy["id"],
    }


def test_list_scoped_to_a_conversation_excludes_others(
    client: TestClient, isolated_app: Path
) -> None:
    """``GET ?conversation_id=<id>`` returns ONLY that conversation's
    dashboards: another conversation's dashboards and legacy (NULL)
    rows are excluded."""
    ids = _scoped_fixture(client, isolated_app)

    response = client.get("/api/dashboards", params={"conversation_id": ids["a"]})

    assert response.status_code == 200
    items = response.json()["dashboards"]
    assert [item["id"] for item in items] == [ids["dashboard_a"]]
    assert items[0]["conversation_id"] == ids["a"]


def test_list_unscoped_includes_legacy_and_all_conversations(
    client: TestClient, isolated_app: Path
) -> None:
    """Without the parameter every dashboard is listed (unchanged
    default): both conversations' rows and the legacy NULL row."""
    ids = _scoped_fixture(client, isolated_app)

    response = client.get("/api/dashboards")

    assert response.status_code == 200
    listed = {
        item["id"]: item["conversation_id"] for item in response.json()["dashboards"]
    }
    assert listed == {
        ids["dashboard_a"]: ids["a"],
        ids["dashboard_b"]: ids["b"],
        ids["legacy"]: None,
    }


@pytest.mark.parametrize("value", [None, "", "   "], ids=["absent", "empty", "blank"])
def test_list_absent_or_blank_filter_returns_all(
    client: TestClient, isolated_app: Path, value: str | None
) -> None:
    """An absent, empty or whitespace-only ``conversation_id`` filter
    lists all dashboards (blank normalizes to no filter)."""
    ids = _scoped_fixture(client, isolated_app)
    params = {} if value is None else {"conversation_id": value}

    response = client.get("/api/dashboards", params=params)

    assert response.status_code == 200
    assert {item["id"] for item in response.json()["dashboards"]} == {
        ids["dashboard_a"],
        ids["dashboard_b"],
        ids["legacy"],
    }


def test_list_scoped_to_unknown_conversation_is_empty(
    client: TestClient, isolated_app: Path
) -> None:
    """A filter for a conversation without dashboards (even an id that
    does not exist) is an empty list — never an error, never a leak."""
    _scoped_fixture(client, isolated_app)

    response = client.get("/api/dashboards", params={"conversation_id": "no-such-conv"})

    assert response.status_code == 200
    assert response.json() == {"dashboards": []}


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


# --- Startup migration (lightweight, idempotent) ---------------------------------


async def test_init_db_migrates_old_dashboard_schema(isolated_app: Path) -> None:
    """A database created before the scoping change has an old
    ``dashboards`` table without ``conversation_id``: ``init_db`` adds
    the column and its index in place (no table rebuild), and the
    existing rows survive with ``NULL`` (legacy). A second run is a
    no-op (idempotent)."""
    isolated_app.mkdir(parents=True, exist_ok=True)
    # Old-schema table + one legacy row, created with raw SQL (the ORM
    # column does not exist in this database yet).
    connection = sqlite3.connect(_db_path(isolated_app))
    try:
        connection.execute(
            "CREATE TABLE dashboards ("
            "id VARCHAR(36) NOT NULL, "
            "title VARCHAR(200) NOT NULL, "
            "created_at DATETIME, "
            "updated_at DATETIME, "
            "PRIMARY KEY (id))"
        )
        connection.execute(
            "INSERT INTO dashboards (id, title, created_at, updated_at) "
            "VALUES ('legacy-1', 'Legacy dashboard', '2026-01-01 00:00:00', "
            "'2026-01-01 00:00:00')"
        )
        connection.commit()
    finally:
        connection.close()

    await init_db()

    # The column and its index exist; the legacy row survived with NULL.
    connection = sqlite3.connect(_db_path(isolated_app))
    try:
        columns = {
            row[1]: row[2]
            for row in connection.execute("PRAGMA table_info(dashboards)")
        }
        assert "conversation_id" in columns
        assert columns["conversation_id"] == "VARCHAR(36)"
        index_names = {
            row[1] for row in connection.execute("PRAGMA index_list(dashboards)")
        }
        assert "ix_dashboards_conversation_id" in index_names
        rows = connection.execute(
            "SELECT id, conversation_id FROM dashboards"
        ).fetchall()
        assert rows == [("legacy-1", None)]
    finally:
        connection.close()

    # Idempotent: a second init_db run changes nothing and does not fail.
    await init_db()

    # The migrated table is fully usable: scoped creates work (the
    # ALTER TABLE column carries no physical FK — accepted for the MVP)
    # and legacy rows read back with ``conversation_id`` null.
    specs = schemas.validate_widget_inputs([WIDGET])
    dashboard = await dashboard_service.create_dashboard(
        "Scoped", specs, conversation_id="conv-x"
    )
    assert dashboard_service.to_view(dashboard).conversation_id == "conv-x"
    listing = await dashboard_service.list_dashboards()
    assert {row.id for row in listing} == {dashboard.id, "legacy-1"}
    legacy_row = await dashboard_service.get_dashboard("legacy-1")
    assert legacy_row is not None
    assert dashboard_service.to_view(legacy_row).conversation_id is None
