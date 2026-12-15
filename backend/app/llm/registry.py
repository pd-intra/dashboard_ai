"""LLM registry: holds the current LLM configuration (spec 03 §LLM abstraction).

The registry is the single source of truth for the provider, model, base URL
and API key used by every LLM call (structuring, chat agent, embeddings). It
is initialized from the SQLite store (``LlmSettings``) at application startup;
environment variables seed the store only when no stored configuration exists.
Updates via the settings API are persisted immediately and effective on the
next call (hot): consumers read ``registry.config`` per call, never at import
time.
"""

import asyncio
import logging
from dataclasses import dataclass

from app import db
from app.config import settings
from app.models import LlmSettings

logger = logging.getLogger(__name__)

# Fixed primary key of the single-row ``LlmSettings`` store (MVP: one global
# LLM configuration per installation).
SETTINGS_ROW_ID = "default"


@dataclass(frozen=True)
class LlmConfig:
    """Immutable snapshot of the current LLM configuration."""

    provider: str
    model: str
    base_url: str | None
    api_key: str | None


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
    """Async-safe holder for the current LLM configuration.

    Reads (``config``) are lock-free: the field is replaced atomically with a
    new immutable snapshot. Writes (``initialize`` / ``update``) are guarded
    by an ``asyncio.Lock`` so concurrent settings updates serialize.
    """

    def __init__(self) -> None:
        self._lock = asyncio.Lock()
        # Fallback before/without a stored row: the environment defaults.
        self._config = LlmConfig(
            provider=settings.llm_provider,
            model=settings.llm_model,
            base_url=settings.llm_base_url,
            api_key=settings.llm_api_key,
        )

    @property
    def config(self) -> LlmConfig:
        """Current configuration snapshot (fetch per call, never cache)."""
        return self._config

    async def initialize(self) -> None:
        """Load the stored configuration, seeding from the environment if absent.

        Called from the application lifespan (see ``app/main.py``) after the
        database schema exists.
        """
        async with self._lock, db.session_factory() as session:
            row = await session.get(LlmSettings, SETTINGS_ROW_ID)
            if row is None:
                row = LlmSettings(
                    id=SETTINGS_ROW_ID,
                    provider=settings.llm_provider,
                    model=settings.llm_model,
                    base_url=settings.llm_base_url,
                    api_key=settings.llm_api_key,
                )
                session.add(row)
                await session.commit()
                logger.info(
                    "Seeded LLM settings from environment (provider=%s, model=%r)",
                    settings.llm_provider,
                    settings.llm_model,
                )
            self._config = LlmConfig(
                provider=row.provider,
                model=row.model,
                base_url=row.base_url,
                api_key=row.api_key,
            )

    async def update(
        self,
        *,
        provider: str,
        model: str,
        base_url: str | None,
        api_key: str | None,
    ) -> LlmConfig:
        """Persist a new configuration and make it effective immediately.

        The row is created if it does not exist yet (e.g. a settings update
        before startup seeding). Callers resolve key-keeping semantics
        (``api_key`` null => keep the existing key) before calling.
        """
        async with self._lock, db.session_factory() as session:
            row = await session.get(LlmSettings, SETTINGS_ROW_ID)
            if row is None:
                row = LlmSettings(id=SETTINGS_ROW_ID)
                session.add(row)
            row.provider = provider
            row.model = model
            row.base_url = base_url
            row.api_key = api_key
            await session.commit()
            self._config = LlmConfig(
                provider=provider,
                model=model,
                base_url=base_url,
                api_key=api_key,
            )
            logger.info("LLM settings updated (provider=%s, model=%r)", provider, model)
        return self._config


# Module-level singleton: every consumer shares this registry instance.
llm_registry = LLMRegistry()
