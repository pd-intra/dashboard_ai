"""SQLAlchemy async engine, session factory and declarative base (spec 03)."""

import logging
from collections.abc import AsyncIterator
from typing import Any

import sqlite_vec
from sqlalchemy import event
from sqlalchemy.ext.asyncio import (
    AsyncConnection,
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


async def _migrate_dashboard_conversation_id(conn: AsyncConnection) -> None:
    """Add ``dashboards.conversation_id`` to pre-scoping databases (MVP).

    ``Base.metadata.create_all`` never alters an existing table, so dev
    databases created before the conversation-scoping change keep the
    old ``dashboards`` schema. This lightweight, idempotent step inspects
    ``PRAGMA table_info(dashboards)`` and adds the column plus its index
    when missing. SQLite cannot add FK constraints via ``ALTER TABLE``:
    the physical foreign key exists only on fresh databases (accepted
    for the MVP — no table rebuild). Existing rows get ``NULL``
    ``conversation_id`` (legacy dashboards, invisible in the scoped UI
    by design).
    """
    result = await conn.exec_driver_sql("PRAGMA table_info(dashboards)")
    rows: list[tuple[Any, ...]] = list(result.fetchall())
    columns = {row[1] for row in rows}
    if not columns or "conversation_id" in columns:
        return
    await conn.exec_driver_sql(
        "ALTER TABLE dashboards ADD COLUMN conversation_id VARCHAR(36)"
    )
    await conn.exec_driver_sql(
        "CREATE INDEX IF NOT EXISTS ix_dashboards_conversation_id "
        "ON dashboards (conversation_id)"
    )
    logger.info("Migrated dashboards: added conversation_id column + index")


async def init_db() -> None:
    """Create the data directories and all tables (MVP: no migrations yet).

    Exception: the ``dashboards.conversation_id`` column added by the
    conversation-scoping change is migrated in-place (see
    :func:`_migrate_dashboard_conversation_id`) because ``create_all``
    skips tables that already exist.
    """
    settings.data_dir.mkdir(parents=True, exist_ok=True)
    settings.uploads_dir.mkdir(parents=True, exist_ok=True)
    settings.extracted_dir.mkdir(parents=True, exist_ok=True)
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
        await _migrate_dashboard_conversation_id(conn)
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
