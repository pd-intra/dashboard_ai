"""Dashboard agent tool tests (spec 02 §Tools + §Widget contract, M4).

Covers the three write tools the agent can call, invoked the same way as
the read tools (``tool.ainvoke({...})``, outside any graph run — the
custom-stream emission is then silently skipped, which the chat-level
tests pin end to end):

- ``create_dashboard``: success payload ``{"dashboard": <view>}`` with
  server-assigned ids and input-order widgets, persisted; invalid
  widgets/titles come back as ``{"error": "<reasons>"}`` with the exact
  per-widget wording and NO partial persistence;
- ``update_dashboard``: the whole widget list is replaced (new ids,
  input order, ``updated_at`` bumped); unknown id / invalid widgets
  fail gracefully without touching the stored dashboard;
- ``remove_widget``: remaining widgets are renumbered to contiguous
  0-based positions; unknown dashboard / widget ids fail gracefully.

The tools never raise: every failure is a structured error payload the
agent can correct (spec 02: invalid widget ⇒ the agent gets the reason
and can fix its call).
"""

import json
import uuid
from datetime import UTC, datetime, timedelta
from typing import Any

import pytest
from app import db
from app.agent import tools as agent_tools
from app.agent.tools import create_dashboard, remove_widget, update_dashboard
from app.db import init_db
from app.models import Dashboard
from app.services import dashboards as dashboard_service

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


def _parse_ts(value: str) -> datetime:
    """Parse a serialized view timestamp to a naive UTC datetime.

    The same row serializes differently depending on how it was loaded
    (fresh ORM state: naive; DB reload through ``UTCDateTime``: aware
    ``Z``-suffixed) — the instant is what the contract pins.
    """
    parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if parsed.tzinfo is not None:
        parsed = parsed.astimezone(UTC).replace(tzinfo=None)
    return parsed


def _assert_same_view(left: dict[str, Any], right: dict[str, Any]) -> None:
    """Two serialized ``DashboardView`` payloads describe the same row:
    identical content, identical instants (serialization detail ignored)."""
    assert set(left) == set(right)
    for key in left:
        if key in ("created_at", "updated_at"):
            assert _parse_ts(left[key]) == _parse_ts(right[key]), key
        else:
            assert left[key] == right[key], key


def _assert_view(view: dict[str, Any]) -> None:
    """Frozen ``DashboardView`` shape: top-level and widget keys."""
    assert set(view) == VIEW_KEYS
    uuid.UUID(view["id"])
    for widget in view["widgets"]:
        assert set(widget) == WIDGET_KEYS
        uuid.UUID(widget["id"])


# --- Bound tool set (spec 02 §Tools, frozen order) ------------------------------


def test_bound_tool_set_is_the_frozen_five_in_order() -> None:
    """The agent binds exactly five tools, in the frozen order."""
    assert [tool.name for tool in agent_tools.TOOLS] == [
        "list_documents",
        "search_documents",
        "create_dashboard",
        "update_dashboard",
        "remove_widget",
    ]


# --- create_dashboard -----------------------------------------------------------


async def test_create_dashboard_persists_and_returns_the_view() -> None:
    """Success: ``{"dashboard": <view>}`` with server-assigned widget ids,
    widgets in input order; the dashboard is persisted (REST list sees
    the same view)."""
    await init_db()
    widgets = [
        WIDGET,
        _widget_input(type="kpi", title="Q1 total", data=[{"value": 120}]),
    ]

    payload = json.loads(
        await create_dashboard.ainvoke(
            {"title": "  Sales dashboard  ", "widgets": widgets}
        )
    )

    assert set(payload) == {"dashboard"}
    view = payload["dashboard"]
    _assert_view(view)
    assert view["title"] == "Sales dashboard"  # trimmed by the contract
    assert [widget["title"] for widget in view["widgets"]] == [
        "Sales per month",
        "Q1 total",
    ]
    # Persistence: the service/store serves the same dashboard.
    listing = await dashboard_service.list_dashboards()
    assert [dashboard.id for dashboard in listing] == [view["id"]]
    _assert_same_view(
        dashboard_service.to_view(listing[0]).model_dump(mode="json"), view
    )


async def test_create_dashboard_invalid_widgets_never_persist() -> None:
    """Invalid widgets: the frozen per-widget reasons come back in
    ``{"error": ...}`` (joined with ``"; "``) and NOTHING is persisted —
    no partial dashboard."""
    await init_db()
    widgets = [
        _widget_input(type="scatter"),
        _widget_input(title="OK", data=[{"a": 1}]),
        _widget_input(title="", data=[]),
    ]

    payload = json.loads(
        await create_dashboard.ainvoke({"title": "T", "widgets": widgets})
    )

    assert payload == {
        "error": (
            "widget[0]: type 'scatter' is not one of bar|line|pie|area|kpi|table; "
            "widget[2]: title must be a non-empty string "
            "(max 200 characters); "
            "widget[2]: data must contain between 1 and 500 items (got 0)"
        )
    }
    assert await dashboard_service.list_dashboards() == []


@pytest.mark.parametrize(
    ("title", "expected_error"),
    [
        pytest.param(
            "",
            "title must be a non-empty string (max 200 characters)",
            id="empty",
        ),
        pytest.param(
            "   ",
            "title must be a non-empty string (max 200 characters)",
            id="whitespace",
        ),
        pytest.param(
            "x" * 201,
            "title exceeds 200 characters (got 201)",
            id="oversized",
        ),
    ],
)
async def test_create_dashboard_invalid_title_returns_error(
    title: str, expected_error: str
) -> None:
    """The dashboard title follows the same rules as the REST contract."""
    await init_db()

    payload = json.loads(
        await create_dashboard.ainvoke({"title": title, "widgets": [WIDGET]})
    )

    assert payload == {"error": expected_error}
    assert await dashboard_service.list_dashboards() == []


@pytest.mark.parametrize(
    "bad_value",
    [pytest.param(float("nan"), id="nan"), pytest.param(float("inf"), id="inf")],
)
async def test_create_dashboard_rejects_non_finite_floats(bad_value: float) -> None:
    """``NaN``/``Infinity`` are not finite JSON scalars (spec 02 §Widget
    contract): the tool returns the per-widget reason and persists
    nothing. (The REST route cannot be pinned for this rule yet: the
    422 rendering crashes on non-finite inputs — reported separately.)"""
    await init_db()

    payload = json.loads(
        await create_dashboard.ainvoke(
            {"title": "T", "widgets": [_widget_input(data=[{"value": bad_value}])]}
        )
    )

    assert payload == {
        "error": "widget[0]: data[0]['value'] must be a JSON scalar "
        "(string, finite number, boolean or null); "
        "nested objects and arrays are not allowed"
    }
    assert await dashboard_service.list_dashboards() == []


async def test_create_dashboard_db_failure_returns_error_payload(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A database failure becomes a structured error payload — the tool
    never raises (the agent run must not die)."""

    async def boom(*args: Any, **kwargs: Any) -> Any:
        raise RuntimeError("database on fire")

    monkeypatch.setattr(dashboard_service, "create_dashboard", boom)

    payload = json.loads(
        await create_dashboard.ainvoke({"title": "T", "widgets": [WIDGET]})
    )

    assert payload == {"error": "could not create the dashboard"}


# --- update_dashboard -----------------------------------------------------------


async def test_update_dashboard_replaces_the_whole_widget_list() -> None:
    """Success: the stored widget list is REPLACED (new server ids,
    positions in input order), ``updated_at`` is bumped and the full
    view comes back."""
    await init_db()
    created = json.loads(
        await create_dashboard.ainvoke({"title": "Sales", "widgets": [WIDGET]})
    )["dashboard"]
    old_ids = {widget["id"] for widget in created["widgets"]}
    # Deterministic bump check: the stored activity gets a past timestamp.
    past = (datetime.now(UTC) - timedelta(hours=1)).replace(tzinfo=None)
    async with db.session_factory() as session:
        stored = await session.get(Dashboard, created["id"])
        assert stored is not None
        stored.updated_at = past
        await session.commit()

    replacement = [
        _widget_input(type="line", title="Trend", data=[{"label": "Jan", "value": 1}]),
        _widget_input(type="table", title="Rows", data=[{"a": "x"}]),
    ]
    payload = json.loads(
        await update_dashboard.ainvoke(
            {"dashboard_id": created["id"], "widgets": replacement}
        )
    )

    assert set(payload) == {"dashboard"}
    view = payload["dashboard"]
    _assert_view(view)
    assert view["id"] == created["id"]
    assert view["title"] == "Sales"  # title untouched
    assert [widget["title"] for widget in view["widgets"]] == ["Trend", "Rows"]
    new_ids = {widget["id"] for widget in view["widgets"]}
    assert not old_ids & new_ids  # replaced, not reused
    assert _parse_ts(view["updated_at"]) > past
    # Persisted: the service serves the new list only.
    stored_dashboard = await dashboard_service.get_dashboard(created["id"])
    assert stored_dashboard is not None
    _assert_same_view(
        dashboard_service.to_view(stored_dashboard).model_dump(mode="json"), view
    )


async def test_update_dashboard_unknown_id_returns_error() -> None:
    """An unknown dashboard id fails with the frozen reason."""
    await init_db()

    payload = json.loads(
        await update_dashboard.ainvoke(
            {"dashboard_id": "no-such-id", "widgets": [WIDGET]}
        )
    )

    assert payload == {"error": "dashboard not found: no-such-id"}


async def test_update_dashboard_invalid_widgets_leave_the_dashboard_untouched() -> None:
    """Invalid widgets fail with the per-widget reasons and the stored
    dashboard keeps its previous widget list."""
    await init_db()
    created = json.loads(
        await create_dashboard.ainvoke({"title": "Sales", "widgets": [WIDGET]})
    )["dashboard"]

    payload = json.loads(
        await update_dashboard.ainvoke(
            {
                "dashboard_id": created["id"],
                "widgets": [_widget_input(type="scatter")],
            }
        )
    )

    assert payload == {
        "error": "widget[0]: type 'scatter' is not one of bar|line|pie|area|kpi|table"
    }
    stored_dashboard = await dashboard_service.get_dashboard(created["id"])
    assert stored_dashboard is not None
    _assert_same_view(
        dashboard_service.to_view(stored_dashboard).model_dump(mode="json"), created
    )


# --- remove_widget --------------------------------------------------------------


async def test_remove_widget_renumbers_remaining_widgets() -> None:
    """Success: the widget is gone and the remaining ones are renumbered
    to contiguous 0-based positions, relative order kept."""
    await init_db()
    widgets = [
        _widget_input(title="First"),
        _widget_input(title="Second"),
        _widget_input(title="Third"),
    ]
    created = json.loads(
        await create_dashboard.ainvoke({"title": "Ordering", "widgets": widgets})
    )["dashboard"]
    widget_ids = [widget["id"] for widget in created["widgets"]]

    payload = json.loads(
        await remove_widget.ainvoke(
            {"dashboard_id": created["id"], "widget_id": widget_ids[1]}
        )
    )

    assert set(payload) == {"dashboard"}
    view = payload["dashboard"]
    _assert_view(view)
    assert [widget["title"] for widget in view["widgets"]] == ["First", "Third"]
    assert [widget["id"] for widget in view["widgets"]] == [
        widget_ids[0],
        widget_ids[2],
    ]
    # Persisted: the service serves the renumbered list.
    stored_dashboard = await dashboard_service.get_dashboard(created["id"])
    assert stored_dashboard is not None
    assert [widget.position for widget in stored_dashboard.widgets] == [0, 1]


async def test_remove_widget_unknown_dashboard_returns_error() -> None:
    """An unknown dashboard id fails with the frozen reason."""
    await init_db()

    payload = json.loads(
        await remove_widget.ainvoke({"dashboard_id": "no-such-id", "widget_id": "w-1"})
    )

    assert payload == {"error": "dashboard not found: no-such-id"}


async def test_remove_widget_unknown_widget_returns_error() -> None:
    """A widget id that does not belong to the dashboard fails with the
    frozen reason; the dashboard is untouched."""
    await init_db()
    created = json.loads(
        await create_dashboard.ainvoke({"title": "Sales", "widgets": [WIDGET]})
    )["dashboard"]

    payload = json.loads(
        await remove_widget.ainvoke(
            {"dashboard_id": created["id"], "widget_id": "no-such-widget"}
        )
    )

    assert payload == {"error": "widget not found: no-such-widget"}
    stored_dashboard = await dashboard_service.get_dashboard(created["id"])
    assert stored_dashboard is not None
    assert [widget.title for widget in stored_dashboard.widgets] == ["Sales per month"]
