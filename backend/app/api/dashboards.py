"""Dashboard endpoints (spec 02 §Tools, spec 03 §API: list/create/update/delete).

MVP: no detail endpoint — the list embeds the full widgets of every
dashboard. ``PUT`` accepts a partial body (``title`` and/or ``widgets``);
``widgets`` replaces the whole list. Dashboards are scoped to the
conversation that created them: ``GET`` takes an optional
``conversation_id`` filter and ``POST`` an optional ``conversation_id``
field (blank/absent = unscoped, legacy).
"""

from fastapi import APIRouter, status

from app import schemas
from app.services import dashboards as dashboard_service

router = APIRouter(prefix="/dashboards", tags=["dashboards"])


@router.get("", response_model=schemas.DashboardListResponse)
async def list_dashboards(
    conversation_id: str | None = None,
) -> schemas.DashboardListResponse:
    """Dashboards with their widgets embedded, newest activity first.

    The optional ``conversation_id`` query parameter scopes the list to
    one conversation: only the dashboards created in it are returned
    (legacy rows without a conversation are excluded). Absent or blank
    returns all dashboards (unchanged default).
    """
    scope = conversation_id.strip() if conversation_id is not None else None
    dashboards = await dashboard_service.list_dashboards(scope)
    return schemas.DashboardListResponse(
        dashboards=[dashboard_service.to_view(dashboard) for dashboard in dashboards]
    )


@router.post(
    "",
    response_model=schemas.DashboardView,
    status_code=status.HTTP_201_CREATED,
)
async def create_dashboard(payload: schemas.DashboardCreate) -> schemas.DashboardView:
    """Create a dashboard from a title and a list of widget specs.

    Invalid widgets fail with a 422 whose detail enumerates the
    per-widget reasons (``widget[<index>]: ...``). An optional
    ``conversation_id`` scopes the new dashboard to a conversation
    (blank is normalized to unscoped).
    """
    dashboard = await dashboard_service.create_dashboard(
        payload.title, payload.widgets, payload.conversation_id
    )
    return dashboard_service.to_view(dashboard)


@router.put("/{dashboard_id}", response_model=schemas.DashboardView)
async def update_dashboard(
    dashboard_id: str, payload: schemas.DashboardUpdate
) -> schemas.DashboardView:
    """Rename and/or replace the widget list; 404 when the id is unknown."""
    dashboard = await dashboard_service.update_dashboard(
        dashboard_id, payload.title, payload.widgets
    )
    return dashboard_service.to_view(dashboard)


@router.delete("/{dashboard_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_dashboard(dashboard_id: str) -> None:
    """Delete a dashboard (its widgets cascade); 404 when the id is unknown."""
    await dashboard_service.delete_dashboard(dashboard_id)
