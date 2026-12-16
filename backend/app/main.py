"""FastAPI application entrypoint for dashboard_ai."""

import asyncio
import math
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from typing import Any

from fastapi import FastAPI, Request
from fastapi.encoders import jsonable_encoder
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

from app import db
from app.api import chat as chat_api
from app.api import conversations as conversations_api
from app.api import dashboards as dashboards_api
from app.api import documents
from app.api import settings as settings_api
from app.config import settings
from app.db import init_db
from app.ingestion.indexing import backfill_search_index
from app.ingestion.pipeline import shutdown_background_tasks, shutdown_extractor_pool
from app.llm.registry import llm_registry


@asynccontextmanager
async def lifespan(_: FastAPI) -> AsyncIterator[None]:
    """Prepare storage, the database and the LLM registry before serving."""
    await init_db()
    await llm_registry.initialize()
    # Startup backfill (spec 03 §RAG): index documents ingested before M3
    # existed. Non-blocking — the app serves while the backfill runs; it
    # is cancelled (and awaited) on shutdown.
    backfill = asyncio.create_task(backfill_search_index())
    try:
        yield
    finally:
        if not backfill.done():
            backfill.cancel()
        await asyncio.gather(backfill, return_exceptions=True)
        await shutdown_background_tasks()
        await shutdown_extractor_pool()
        # Read the engine through the module attribute at call time: the
        # test suite patches ``app.db.engine``, and a by-value import would
        # dispose the wrong engine (leaking the patched one's connections).
        await db.engine.dispose()


app = FastAPI(title="dashboard-ai-backend", version="0.1.0", lifespan=lifespan)

app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.cors_origins,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


def _sanitize_non_finite(value: Any) -> Any:
    """Recursively replace non-finite floats with readable placeholders.

    Python's ``json`` module accepts ``NaN``/``Infinity``/``-Infinity``
    tokens in request bodies, so a raw non-finite float can end up inside
    a ``RequestValidationError``'s ``input``. Starlette renders JSON with
    ``allow_nan=False``, which would turn that into a 500. This helper
    rewrites such floats to ``"NaN"`` / ``"Infinity"`` / ``"-Infinity"``
    and leaves everything else (including finite floats, ints, strings,
    dicts, lists) untouched.
    """
    if isinstance(value, float) and not math.isfinite(value):
        if math.isnan(value):
            return "NaN"
        return "Infinity" if value > 0 else "-Infinity"
    if isinstance(value, dict):
        return {key: _sanitize_non_finite(item) for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        return [_sanitize_non_finite(item) for item in value]
    return value


@app.exception_handler(RequestValidationError)
async def handle_request_validation_error(
    request: Request, exc: RequestValidationError
) -> JSONResponse:
    """422 handler that tolerates non-finite floats inside validation errors.

    Keeps FastAPI's default ``{"detail": [{loc, msg, type, input}, ...]}``
    response shape; the only difference is that non-finite floats in the
    echoed ``input`` become readable placeholder strings, so the body
    stays valid JSON instead of crashing with a 500.
    """
    errors = exc.errors()
    try:
        sanitized: Any = [
            {**error, "input": _sanitize_non_finite(error.get("input"))}
            for error in errors
        ]
    except Exception:  # pragma: no cover - defensive; never 500 on errors
        sanitized = errors
    return JSONResponse(
        status_code=422, content={"detail": jsonable_encoder(sanitized)}
    )


app.include_router(documents.router, prefix="/api")
app.include_router(settings_api.router, prefix="/api")
app.include_router(conversations_api.router, prefix="/api")
app.include_router(dashboards_api.router, prefix="/api")
app.include_router(chat_api.router, prefix="/api")


@app.get("/api/health")
async def health() -> dict[str, str]:
    """Health check endpoint consumed by the frontend."""
    return {"status": "ok"}
