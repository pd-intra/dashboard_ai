"""LLM registry: holds the current LLM configurations (spec 03 §LLM abstraction).

The registry is the single source of truth for the provider, model, base URL
and API key used by every LLM call (structuring, chat agent, embeddings). It
holds two configurations — chat (row ``id = "default"``) and embeddings
(row ``id = "embeddings"``, M3) — initialized from the SQLite store at
application startup; environment variables seed the store only when no
stored configuration exists. Updates via the settings API are persisted
immediately and effective on the next call (hot): consumers read
``registry.config`` / ``registry.embeddings_config`` per call, never at
import time.
"""

import asyncio
import logging
from dataclasses import dataclass

from sqlalchemy.ext.asyncio import AsyncSession

from app import db
from app.config import settings
from app.models import LlmSettings

logger = logging.getLogger(__name__)

# Fixed primary keys of the ``LlmSettings`` store: one global chat LLM
# configuration (MVP) plus the embedding configuration (M3).
SETTINGS_ROW_ID = "default"
EMBEDDINGS_ROW_ID = "embeddings"


@dataclass(frozen=True)
class LlmConfig:
    """Immutable snapshot of the current LLM configuration."""

    provider: str
    model: str
    base_url: str | None
    api_key: str | None


def _environment_config() -> LlmConfig:
    """Chat configuration snapshot from the current environment.

    Read at *call* time (never cached at construction): tests patch the
    ``settings`` attributes before seeding a registry, so the seeding must
    observe the patched values.
    """
    return LlmConfig(
        provider=settings.llm_provider,
        model=settings.llm_model,
        base_url=settings.llm_base_url,
        api_key=settings.llm_api_key,
    )


def _environment_embeddings_config() -> LlmConfig:
    """Embeddings configuration snapshot from the current environment."""
    return LlmConfig(
        provider=settings.embeddings_provider,
        model=settings.embeddings_model,
        base_url=settings.embeddings_base_url,
        api_key=settings.embeddings_api_key,
    )


def mask_api_key(api_key: str | None) -> str | None:
    """Build the masked preview returned by the settings API.

    ``None`` (or empty) stays ``None``. Keys of four characters or fewer are
    fully masked (``"••••"``) so nothing leaks; longer keys show a fixed dot
    prefix plus the last four characters (e.g. ``"••••1234"``).
    """
    if not api_key:
        return None
    if len(api_key) <= 4:
        return "••••"
    return "••••" + api_key[-4:]


class LLMRegistry:
    """Async-safe holder for the current LLM configurations (chat + embeddings).

    Reads (``config`` / ``embeddings_config``) are lock-free: the fields are
    replaced atomically with new immutable snapshots. Writes (``initialize`` /
    ``update`` / ``update_embeddings``) are guarded by an ``asyncio.Lock`` so
    concurrent settings updates serialize.
    """

    def __init__(self) -> None:
        self._lock = asyncio.Lock()
        # Fallback before/without a stored row: the environment defaults.
        self._config = _environment_config()
        self._embeddings_config = _environment_embeddings_config()

    @property
    def config(self) -> LlmConfig:
        """Current chat configuration snapshot (fetch per call, never cache)."""
        return self._config

    @property
    def embeddings_config(self) -> LlmConfig:
        """Current embeddings configuration snapshot (fetch per call)."""
        return self._embeddings_config

    async def _load_row(
        self,
        session: AsyncSession,
        row_id: str,
        *,
        fallback: LlmConfig,
        label: str,
    ) -> LlmConfig:
        """Load one settings row, seeding it from ``fallback`` when absent."""
        row = await session.get(LlmSettings, row_id)
        if row is None:
            row = LlmSettings(
                id=row_id,
                provider=fallback.provider,
                model=fallback.model,
                base_url=fallback.base_url,
                api_key=fallback.api_key,
            )
            session.add(row)
            await session.commit()
            logger.info(
                "Seeded %s settings from environment (provider=%s, model=%r)",
                label,
                fallback.provider,
                fallback.model,
            )
        return LlmConfig(
            provider=row.provider,
            model=row.model,
            base_url=row.base_url,
            api_key=row.api_key,
        )

    async def initialize(self) -> None:
        """Load the stored configurations, seeding from the environment if absent.

        Called from the application lifespan (see ``app/main.py``) after the
        database schema exists.
        """
        # Fallbacks are read at call time: tests (and restarts) may patch
        # the ``settings`` attributes after this module was imported.
        async with self._lock, db.session_factory() as session:
            self._config = await self._load_row(
                session,
                SETTINGS_ROW_ID,
                fallback=_environment_config(),
                label="LLM",
            )
            self._embeddings_config = await self._load_row(
                session,
                EMBEDDINGS_ROW_ID,
                fallback=_environment_embeddings_config(),
                label="embeddings",
            )

    async def _update_row(
        self,
        row_id: str,
        *,
        provider: str,
        model: str,
        base_url: str | None,
        api_key: str | None,
        label: str,
    ) -> LlmConfig:
        """Persist one settings row and make it effective immediately.

        The row is created if it does not exist yet (e.g. a settings update
        before startup seeding). Callers resolve key-keeping semantics
        (``api_key`` null => keep the existing key) before calling.
        """
        async with self._lock, db.session_factory() as session:
            row = await session.get(LlmSettings, row_id)
            if row is None:
                row = LlmSettings(id=row_id)
                session.add(row)
            row.provider = provider
            row.model = model
            row.base_url = base_url
            row.api_key = api_key
            await session.commit()
            config = LlmConfig(
                provider=provider,
                model=model,
                base_url=base_url,
                api_key=api_key,
            )
            logger.info(
                "%s settings updated (provider=%s, model=%r)", label, provider, model
            )
        return config

    async def update(
        self,
        *,
        provider: str,
        model: str,
        base_url: str | None,
        api_key: str | None,
    ) -> LlmConfig:
        """Persist a new chat configuration and make it effective immediately."""
        self._config = await self._update_row(
            SETTINGS_ROW_ID,
            provider=provider,
            model=model,
            base_url=base_url,
            api_key=api_key,
            label="LLM",
        )
        return self._config

    async def update_embeddings(
        self,
        *,
        provider: str,
        model: str,
        base_url: str | None,
        api_key: str | None,
    ) -> LlmConfig:
        """Persist a new embeddings configuration and make it effective."""
        self._embeddings_config = await self._update_row(
            EMBEDDINGS_ROW_ID,
            provider=provider,
            model=model,
            base_url=base_url,
            api_key=api_key,
            label="embeddings",
        )
        return self._embeddings_config


# Module-level singleton: every consumer shares this registry instance.
llm_registry = LLMRegistry()
