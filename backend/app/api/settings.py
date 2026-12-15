"""LLM settings endpoints (spec 03: ``/api/settings/llm``, keys masked)."""

from fastapi import APIRouter

from app import schemas
from app.llm.registry import LlmConfig, llm_registry, mask_api_key

router = APIRouter(prefix="/settings", tags=["settings"])


def _view(config: LlmConfig) -> schemas.LlmSettingsView:
    """Build the frozen response shape from a configuration snapshot."""
    return schemas.LlmSettingsView(
        provider=schemas.LlmProvider(config.provider),
        model=config.model,
        base_url=config.base_url,
        api_key_masked=mask_api_key(config.api_key),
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
    replaces it. The response has the same shape as ``GET``.
    """
    current = llm_registry.config
    api_key = payload.api_key if payload.api_key is not None else current.api_key
    config = await llm_registry.update(
        provider=payload.provider.value,
        model=payload.model,
        base_url=payload.base_url,
        api_key=api_key,
    )
    return _view(config)
