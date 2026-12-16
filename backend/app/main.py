"""FastAPI application entrypoint for dashboard_ai."""

import asyncio
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from app import db
from app.api import chat as chat_api
from app.api import conversations as conversations_api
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

app.include_router(documents.router, prefix="/api")
app.include_router(settings_api.router, prefix="/api")
app.include_router(conversations_api.router, prefix="/api")
app.include_router(chat_api.router, prefix="/api")


@app.get("/api/health")
async def health() -> dict[str, str]:
    """Health check endpoint consumed by the frontend."""
    return {"status": "ok"}
