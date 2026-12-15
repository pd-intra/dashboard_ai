"""LangChain chat model factory tests (spec 03 §LLM abstraction): the right
LangChain class is built per provider, deterministic temperature, and an
empty model raises ``LLMNotConfiguredError``. Constructing a chat model
never touches the network — only object construction is asserted.
"""

import pytest
from app.llm.factory import LLMNotConfiguredError, build_chat_model
from app.llm.registry import LlmConfig
from langchain_anthropic import ChatAnthropic
from langchain_ollama import ChatOllama
from langchain_openai import ChatOpenAI


def test_ollama_config_builds_chat_ollama() -> None:
    """provider 'ollama' builds ``ChatOllama`` with the model name and no
    API key required. Ollama remains fully supported; the production
    default is Basalt (provider 'openai') since the 2026-12-15 decision."""
    model = build_chat_model(
        LlmConfig(
            provider="ollama",
            model="llama3.1",
            base_url="http://localhost:11434",
            api_key=None,
        )
    )

    assert isinstance(model, ChatOllama)
    assert model.model == "llama3.1"


def test_openai_config_builds_chat_openai() -> None:
    """provider 'openai' builds ``ChatOpenAI`` with model name and key; a
    real configured key is always passed through (it takes precedence over
    the placeholder used when no key is configured)."""
    model = build_chat_model(
        LlmConfig(
            provider="openai",
            model="gpt-4o-mini",
            base_url="https://api.openai.com/v1",
            api_key="sk-test-key",
        )
    )

    assert isinstance(model, ChatOpenAI)
    assert model.model_name == "gpt-4o-mini"
    assert model.openai_api_key is not None
    assert model.openai_api_key.get_secret_value() == "sk-test-key"


def test_openai_without_key_builds_with_placeholder_credential(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The Basalt default shape (provider 'openai', no key, local endpoint —
    user decision 2026-12-15) builds ``ChatOpenAI`` even with
    ``OPENAI_API_KEY`` removed from the environment: the factory passes a
    documented placeholder because the OpenAI client raises ``OpenAIError``
    at construction without any credential (spec 03 §LLM abstraction).
    Construction only — no request, no network."""
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    model = build_chat_model(
        LlmConfig(
            provider="openai",
            model="Qwen4-35B-A3B",
            base_url="http://127.0.0.1:8080/v1",
            api_key=None,
        )
    )

    assert isinstance(model, ChatOpenAI)
    assert model.model_name == "Qwen4-35B-A3B"
    assert model.openai_api_base == "http://127.0.0.1:8080/v1"
    # Loose implementation-detail check: with the env var removed, a
    # non-empty credential can only be the factory's placeholder — proof
    # that the placeholder path was taken, not an env fallback. The exact
    # placeholder text is an implementation detail and is not asserted.
    assert model.openai_api_key is not None
    assert model.openai_api_key.get_secret_value()


def test_anthropic_config_builds_chat_anthropic() -> None:
    """provider 'anthropic' builds ``ChatAnthropic`` with model name."""
    model = build_chat_model(
        LlmConfig(
            provider="anthropic",
            model="claude-sonnet-test",
            base_url=None,
            api_key="sk-ant-test",
        )
    )

    assert isinstance(model, ChatAnthropic)
    assert model.model == "claude-sonnet-test"


def test_temperature_is_deterministic_for_all_providers() -> None:
    """Structuring/extraction work uses temperature 0.0 (deterministic)."""
    configs = [
        LlmConfig(provider="ollama", model="m", base_url=None, api_key=None),
        LlmConfig(provider="openai", model="m", base_url=None, api_key="sk-test-key"),
        LlmConfig(
            provider="anthropic", model="m", base_url=None, api_key="sk-ant-test"
        ),
    ]
    for config in configs:
        model = build_chat_model(config)
        assert model.temperature == 0.0


@pytest.mark.parametrize("provider", ["ollama", "openai", "anthropic"])
@pytest.mark.parametrize("model_name", ["", "   ", "\t\n"])
def test_empty_model_raises_not_configured(provider: str, model_name: str) -> None:
    """An empty/whitespace model name raises ``LLMNotConfiguredError`` for
    every provider (no model configured yet), regardless of provider."""
    config = LlmConfig(provider=provider, model=model_name, base_url=None, api_key=None)
    with pytest.raises(LLMNotConfiguredError):
        build_chat_model(config)


def test_unsupported_provider_raises_value_error() -> None:
    """An unknown provider name is a programming error: ``ValueError``."""
    config = LlmConfig(provider="mistral", model="m", base_url=None, api_key=None)
    with pytest.raises(ValueError, match="mistral"):
        build_chat_model(config)


def test_ollama_without_base_url_builds() -> None:
    """``base_url=None`` is valid (provider default endpoint)."""
    model = build_chat_model(
        LlmConfig(provider="ollama", model="llama3.1", base_url=None, api_key=None)
    )
    assert isinstance(model, ChatOllama)
