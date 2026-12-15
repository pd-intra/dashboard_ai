"""LangChain chat model factory (spec 03 §LLM abstraction).

Builds a chat model from the current registry configuration. The registry is
read **per call** (``build_chat_model(llm_registry.config)``) — never at
import time — so any configuration change takes effect on the next run.
"""

from typing import Any

from langchain_anthropic import ChatAnthropic
from langchain_core.language_models.chat_models import BaseChatModel
from langchain_ollama import ChatOllama
from langchain_openai import ChatOpenAI

from app.llm.registry import LlmConfig

# Deterministic generation for structuring/extraction work; later phases
# (chat agent, M3) may override per use.
_TEMPERATURE = 0.0


class LLMNotConfiguredError(RuntimeError):
    """Raised when no LLM model is configured (empty model name)."""


def build_chat_model(config: LlmConfig) -> BaseChatModel:
    """Build a LangChain chat model for the given registry configuration.

    Raises:
        LLMNotConfiguredError: if ``config.model`` is empty.
        ValueError: for an unsupported provider name.
    """
    model = config.model.strip()
    if not model:
        raise LLMNotConfiguredError(
            "LLM not configured: set a model via the settings API "
            "(PUT /api/settings/llm) or the LLM_MODEL environment variable."
        )

    base_kwargs: dict[str, Any] = {"model": model, "temperature": _TEMPERATURE}

    match config.provider:
        case "ollama":
            if config.base_url:
                base_kwargs["base_url"] = config.base_url
            # Ollama needs no API key.
            return ChatOllama(**base_kwargs)
        case "openai":
            if config.base_url:
                base_kwargs["base_url"] = config.base_url
            if config.api_key:
                base_kwargs["api_key"] = config.api_key
            else:
                # A real configured key always takes precedence (above). When
                # none is set we pass a documented placeholder because local
                # OpenAI-compatible servers (e.g. the Basalt default endpoint)
                # need no auth, while the OpenAI client raises ``OpenAIError``
                # at construction when no credential is available at all (no
                # ``api_key`` and no ``OPENAI_API_KEY`` env var; an empty
                # string does not help). The placeholder is never stored,
                # logged or returned — the registry masks only real keys.
                base_kwargs["api_key"] = "not-required"
            return ChatOpenAI(**base_kwargs)
        case "anthropic":
            if config.base_url:
                base_kwargs["base_url"] = config.base_url
            if config.api_key:
                base_kwargs["api_key"] = config.api_key
            return ChatAnthropic(**base_kwargs)
        case _:
            raise ValueError(f"unsupported LLM provider: {config.provider!r}")
