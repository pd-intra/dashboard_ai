"""LLM settings endpoints (spec 03: ``/api/settings/llm``, keys masked).

The response keeps the frozen flat chat fields (M2 contract) and adds the
M3 ``embeddings`` block — same shape and masking rules. Chat-only clients
keep working: ``embeddings`` is additive, and ``PUT`` without an
``embeddings`` object leaves the stored embeddings configuration alone.
"""

from fastapi import APIRouter

from app import schemas
from app.llm.registry import LlmConfig, llm_registry, mask_api_key

router = APIRouter(prefix="/settings", tags=["settings"])


def _embeddings_view(config: LlmConfig) -> schemas.EmbeddingsSettingsView:
    """Build the frozen embeddings block from a configuration snapshot."""
    return schemas.EmbeddingsSettingsView(
        provider=schemas.LlmProvider(config.provider),
        model=config.model,
        base_url=config.base_url,
        api_key_masked=mask_api_key(config.api_key),
    )


def _view(chat_config: LlmConfig) -> schemas.LlmSettingsView:
    """Build the frozen response shape: flat chat fields + embeddings block.

    The embeddings snapshot is read from the registry at call time (hot
    reload), never cached.
    """
    return schemas.LlmSettingsView(
        provider=schemas.LlmProvider(chat_config.provider),
        model=chat_config.model,
        base_url=chat_config.base_url,
        api_key_masked=mask_api_key(chat_config.api_key),
        embeddings=_embeddings_view(llm_registry.embeddings_config),
    )


@router.get("/llm", response_model=schemas.LlmSettingsView)
async def get_llm_settings() -> schemas.LlmSettingsView:
    """Current LLM configuration; the API key is masked, never returned."""
    return _view(llm_registry.config)


@router.put("/llm", response_model=schemas.LlmSettingsView)
async def update_llm_settings(
    payload: schemas.LlmSettingsUpdate,
) -> schemas.LlmSettingsView:
    """Update the LLM configuration (persisted, effective on the next call).

    ``api_key`` null/absent keeps the existing key; a non-empty string
    replaces it. The optional ``embeddings`` object is partial: omitted
    fields keep the stored value, ``api_key`` null/absent keeps the
    existing embeddings key. The response has the same shape as ``GET``.
    """
    current = llm_registry.config
    api_key = payload.api_key if payload.api_key is not None else current.api_key
    config = await llm_registry.update(
        provider=payload.provider.value,
        model=payload.model,
        base_url=payload.base_url,
        api_key=api_key,
    )

    if payload.embeddings is not None:
        embeddings_current = llm_registry.embeddings_config
        embeddings_update = payload.embeddings
        await llm_registry.update_embeddings(
            provider=(
                embeddings_update.provider.value
                if embeddings_update.provider is not None
                else embeddings_current.provider
            ),
            model=(
                embeddings_update.model
                if embeddings_update.model is not None
                else embeddings_current.model
            ),
            base_url=(
                embeddings_update.base_url
                if embeddings_update.base_url is not None
                else embeddings_current.base_url
            ),
            api_key=(
                embeddings_update.api_key
                if embeddings_update.api_key is not None
                else embeddings_current.api_key
            ),
        )

    return _view(config)
