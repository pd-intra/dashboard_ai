"""Dashboard endpoints (spec 02 §Tools, spec 03 §API: list/create/update/delete).

MVP: no detail endpoint — the list embeds the full widgets of every
dashboard. ``PUT`` accepts a partial body (``title`` and/or ``widgets``);
``widgets`` replaces the whole list.
"""

from fastapi import APIRouter, status

from app import schemas
from app.services import dashboards as dashboard_service

router = APIRouter(prefix="/dashboards", tags=["dashboards"])


@router.get("", response_model=schemas.DashboardListResponse)
async def list_dashboards() -> schemas.DashboardListResponse:
    """All dashboards with their widgets embedded, newest activity first."""
    dashboards = await dashboard_service.list_dashboards()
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
    per-widget reasons (``widget[<index>]: ...``).
    """
    dashboard = await dashboard_service.create_dashboard(payload.title, payload.widgets)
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
