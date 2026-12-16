"""Embedding model factory + helpers (spec 03 §LLM abstraction, M3).

Mirrors :mod:`app.llm.factory`: the configuration is read from the registry
**per call** (``llm_registry.embeddings_config``) — never at import time — so
any settings change takes effect on the next embedding run.

Semantic search degrades gracefully: callers (indexing, search service)
catch the errors raised here and fall back to keyword-only search.
"""

from typing import Any

from langchain_core.embeddings import Embeddings
from langchain_ollama import OllamaEmbeddings
from langchain_openai import OpenAIEmbeddings

from app.llm.factory import LLMNotConfiguredError
from app.llm.registry import LlmConfig, llm_registry

# Fallback for a missing base URL: the conventional local Ollama endpoint.
_OLLAMA_DEFAULT_BASE_URL = "http://localhost:11434"


class EmbeddingsNotSupportedError(RuntimeError):
    """Raised when the configured provider offers no embedding endpoint."""


def build_embeddings(config: LlmConfig) -> Embeddings:
    """Build a LangChain embeddings model for the given registry configuration.

    Raises:
        LLMNotConfiguredError: if ``config.model`` is empty.
        EmbeddingsNotSupportedError: for providers without embeddings
            (Anthropic) or an unsupported provider name.
    """
    model = config.model.strip()
    if not model:
        raise LLMNotConfiguredError(
            "embeddings not configured: set a model via the settings API "
            "(PUT /api/settings/llm, ``embeddings`` object) or the "
            "EMBEDDINGS_MODEL environment variable."
        )

    match config.provider:
        case "ollama":
            base_url = config.base_url or _OLLAMA_DEFAULT_BASE_URL
            # Ollama needs no API key.
            return OllamaEmbeddings(model=model, base_url=base_url)
        case "openai":
            kwargs: dict[str, Any] = {"model": model}
            if config.base_url:
                kwargs["base_url"] = config.base_url
            if config.api_key:
                kwargs["api_key"] = config.api_key
            else:
                # Same placeholder reasoning as the chat factory: local
                # OpenAI-compatible servers need no auth, while the OpenAI
                # client raises at construction without any credential.
                kwargs["api_key"] = "not-required"
            return OpenAIEmbeddings(**kwargs)
        case "anthropic":
            raise EmbeddingsNotSupportedError(
                "provider 'anthropic' does not offer an embeddings endpoint; "
                "semantic search stays disabled for this configuration"
            )
        case _:
            raise EmbeddingsNotSupportedError(
                f"unsupported embeddings provider: {config.provider!r}"
            )


async def embed_query(text: str) -> list[float]:
    """Embed one query string with the current registry configuration."""
    embeddings = build_embeddings(llm_registry.embeddings_config)
    result = await embeddings.aembed_query(text)
    return list(result)


async def embed_documents(texts: list[str]) -> list[list[float]]:
    """Embed a batch of document chunks with the current configuration."""
    embeddings = build_embeddings(llm_registry.embeddings_config)
    result = await embeddings.aembed_documents(texts)
    return [list(vector) for vector in result]
