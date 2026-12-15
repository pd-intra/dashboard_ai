"""FastAPI application entrypoint for dashboard_ai."""

from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from app.api import documents
from app.api import settings as settings_api
from app.config import settings
from app.db import engine, init_db
from app.ingestion.pipeline import shutdown_extractor_pool
from app.llm.registry import llm_registry


@asynccontextmanager
async def lifespan(_: FastAPI) -> AsyncIterator[None]:
    """Prepare storage, the database and the LLM registry before serving."""
    await init_db()
    await llm_registry.initialize()
    yield
    await shutdown_extractor_pool()
    await engine.dispose()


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


@app.get("/api/health")
async def health() -> dict[str, str]:
    """Health check endpoint consumed by the frontend."""
    return {"status": "ok"}
