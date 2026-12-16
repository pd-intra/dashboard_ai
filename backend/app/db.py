"""SQLAlchemy async engine, session factory and declarative base (spec 03)."""

import logging
from collections.abc import AsyncIterator
from typing import Any

import sqlite_vec
from sqlalchemy import event
from sqlalchemy.ext.asyncio import (
    AsyncSession,
    async_sessionmaker,
    create_async_engine,
)
from sqlalchemy.orm import DeclarativeBase
from sqlalchemy.util.concurrency import await_

from app.config import settings

logger = logging.getLogger(__name__)


class Base(DeclarativeBase):
    """Declarative base for all ORM models."""


def _database_url() -> str:
    return f"sqlite+aiosqlite:///{settings.database_path}"


engine = create_async_engine(_database_url(), echo=False)

session_factory = async_sessionmaker(engine, expire_on_commit=False)


@event.listens_for(engine.sync_engine, "connect")
def _configure_sqlite_connection(dbapi_connection: Any, connection_record: Any) -> None:
    """Enable foreign keys and load the sqlite-vec extension per connection.

    Under the aiosqlite dialect ``dbapi_connection`` is SQLAlchemy's async
    adapter wrapping a real ``aiosqlite.Connection`` (private attribute
    ``_connection`` — the same one the dialect itself uses internally).
    Every raw statement must be dispatched through the adapter's queue with
    ``await_``: calling the adapter's methods synchronously only creates
    coroutines that are never awaited (this silently disabled the foreign
    key pragma before M3, so ``ON DELETE CASCADE`` never applied).

    A failed extension load is non-fatal: the app degrades to keyword-only
    search (logged by ``app.ingestion.indexing``) instead of refusing to
    start.
    """
    inner = getattr(dbapi_connection, "_connection", None)
    if inner is None:
        # Plain sqlite3 connection (synchronous engine): direct calls work.
        cursor = dbapi_connection.cursor()
        try:
            cursor.execute("PRAGMA foreign_keys=ON")
        finally:
            cursor.close()
        return
    try:
        await_(inner.enable_load_extension(True))
        try:
            await_(inner.load_extension(sqlite_vec.loadable_path()))
        finally:
            await_(inner.enable_load_extension(False))
    except Exception:
        logger.warning(
            "sqlite-vec extension could not be loaded; vector search is "
            "disabled (keyword search keeps working)",
            exc_info=True,
        )
    cursor = await_(inner.cursor())
    try:
        await_(cursor.execute("PRAGMA foreign_keys=ON"))
    finally:
        await_(cursor.close())


async def init_db() -> None:
    """Create the data directories and all tables (MVP: no migrations yet)."""
    settings.data_dir.mkdir(parents=True, exist_ok=True)
    settings.uploads_dir.mkdir(parents=True, exist_ok=True)
    settings.extracted_dir.mkdir(parents=True, exist_ok=True)
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
        # FTS5 + sqlite-vec search tables (spec 03 §RAG). Lazy import: the
        # indexing module imports this one, so a top-level import would
        # cycle. Failures degrade to keyword-only search, never to a
        # startup crash.
        from app.ingestion import indexing

        await indexing.ensure_search_schema(conn)


async def get_session() -> AsyncIterator[AsyncSession]:
    """FastAPI dependency yielding a short-lived database session."""
    async with session_factory() as session:
        yield session
