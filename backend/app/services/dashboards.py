"""Dashboard service: CRUD for dashboards and their widgets (spec 02/03).

Dashboards hold an ordered widget list (simple stacked grid). Widget ids
are server-assigned; positions are contiguous and 0-based, in input
order. The REST API (``app/api/dashboards.py``) and the agent dashboard
tools (``app/agent/tools.py``) share these functions: not-found cases
raise ``HTTPException(404)`` (same pattern as the conversations and
documents services) so callers translate the reason to their own error
payload.
"""

import logging
import uuid
from collections.abc import Sequence

from fastapi import HTTPException
from sqlalchemy import select

from app import db, schemas
from app.models import Dashboard, Widget, utcnow

logger = logging.getLogger(__name__)


def to_view(dashboard: Dashboard) -> schemas.DashboardView:
    """Convert an ORM dashboard to the frozen view (widgets by position).

    The ``widgets`` relationship loads eagerly (selectin) and is ordered
    by ``position``, so the view keeps the display order.
    """
    return schemas.DashboardView(
        id=dashboard.id,
        title=dashboard.title,
        widgets=[
            schemas.WidgetView(
                id=widget.id,
                type=schemas.WidgetType(widget.type),
                title=widget.title,
                data=list(widget.data or []),
                config=widget.config,
            )
            for widget in dashboard.widgets
        ],
        created_at=dashboard.created_at,
        updated_at=dashboard.updated_at,
    )


def _build_widgets(widgets: Sequence[schemas.WidgetSpec]) -> list[Widget]:
    """Widget specs -> ORM rows: server uuid ids, position = input order."""
    return [
        Widget(
            id=str(uuid.uuid4()),
            position=position,
            type=spec.type.value,
            title=spec.title,
            data=list(spec.data),
            config=dict(spec.config) if spec.config is not None else None,
        )
        for position, spec in enumerate(widgets)
    ]


async def list_dashboards() -> list[Dashboard]:
    """All dashboards, most recent activity first."""
    async with db.session_factory() as session:
        result = await session.execute(
            select(Dashboard).order_by(Dashboard.updated_at.desc(), Dashboard.id.desc())
        )
        return list(result.scalars())


async def get_dashboard(dashboard_id: str) -> Dashboard | None:
    """One dashboard by id, or ``None`` when unknown."""
    async with db.session_factory() as session:
        return await session.get(Dashboard, dashboard_id)


async def create_dashboard(
    title: str, widgets: Sequence[schemas.WidgetSpec]
) -> Dashboard:
    """Persist a new dashboard with its widgets (positions in input order)."""
    async with db.session_factory() as session:
        dashboard = Dashboard(
            id=str(uuid.uuid4()),
            title=title,
            widgets=_build_widgets(widgets),
        )
        session.add(dashboard)
        await session.commit()
        logger.info(
            "Created dashboard %s (%d widget(s))", dashboard.id, len(dashboard.widgets)
        )
        return dashboard


async def update_dashboard(
    dashboard_id: str,
    title: str | None,
    widgets: Sequence[schemas.WidgetSpec] | None,
) -> Dashboard:
    """Apply a partial update; 404 when the dashboard is unknown.

    ``title`` renames it; ``widgets`` replaces the whole widget list
    (new server ids, positions in input order — the old rows go through
    the delete-orphan cascade). ``updated_at`` is bumped explicitly on
    every applied change (a child-only change does not touch the row,
    so the ``onupdate`` hook would not fire).
    """
    async with db.session_factory() as session:
        dashboard = await session.get(Dashboard, dashboard_id)
        if dashboard is None:
            raise HTTPException(
                status_code=404, detail=f"dashboard not found: {dashboard_id}"
            )
        if title is not None:
            dashboard.title = title
        if widgets is not None:
            dashboard.widgets = _build_widgets(widgets)
        if title is not None or widgets is not None:
            dashboard.updated_at = utcnow()
        await session.commit()
        return dashboard


async def delete_dashboard(dashboard_id: str) -> None:
    """Delete a dashboard (its widgets cascade); 404 when unknown."""
    async with db.session_factory() as session:
        dashboard = await session.get(Dashboard, dashboard_id)
        if dashboard is None:
            raise HTTPException(
                status_code=404, detail=f"dashboard not found: {dashboard_id}"
            )
        await session.delete(dashboard)
        await session.commit()
        logger.info("Deleted dashboard %s", dashboard_id)


async def remove_widget(dashboard_id: str, widget_id: str) -> Dashboard:
    """Remove one widget and renumber the remaining positions.

    404 when the dashboard or the widget is unknown. The other widgets
    keep their relative order; only their ``position`` values shift.
    """
    async with db.session_factory() as session:
        dashboard = await session.get(Dashboard, dashboard_id)
        if dashboard is None:
            raise HTTPException(
                status_code=404, detail=f"dashboard not found: {dashboard_id}"
            )
        target = next(
            (widget for widget in dashboard.widgets if widget.id == widget_id), None
        )
        if target is None:
            raise HTTPException(
                status_code=404, detail=f"widget not found: {widget_id}"
            )
        # Removing from the collection triggers the delete-orphan cascade.
        dashboard.widgets.remove(target)
        for position, widget in enumerate(dashboard.widgets):
            widget.position = position
        dashboard.updated_at = utcnow()
        await session.commit()
        logger.info("Removed widget %s from dashboard %s", widget_id, dashboard_id)
        return dashboard
