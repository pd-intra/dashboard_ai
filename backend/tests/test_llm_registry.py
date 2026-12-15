"""LLM registry tests (spec 03 §LLM abstraction): environment seeding only
when no stored config exists, hot-update semantics (``config`` reflects
updates immediately) and the masking helper. Runs against the per-test
temporary SQLite database; no network, no real LLM.
"""

from pathlib import Path

import pytest
from app import db
from app.config import settings
from app.llm.registry import SETTINGS_ROW_ID, LlmConfig, LLMRegistry, mask_api_key
from helpers import fetch_llm_settings_row

SEED_ENV = {
    "llm_provider": "openai",
    "llm_model": "gpt-test-model",
    "llm_base_url": "https://api.example.com/v1",
    "llm_api_key": "sk-env-seed-9876",
}


@pytest.fixture()
async def db_schema() -> None:
    """Create the tables in the per-test temporary database. Requested
    explicitly by async tests (autouse async fixtures would break sync ones)."""
    await db.init_db()


@pytest.fixture(autouse=True)
def seed_env(monkeypatch: pytest.MonkeyPatch) -> None:
    """Patch the ``llm_*`` settings to known values for every test."""
    for name, value in SEED_ENV.items():
        monkeypatch.setattr(settings, name, value)


async def test_seeds_row_from_environment_when_absent(
    isolated_app: Path, db_schema: None
) -> None:
    """First start (no stored row): the environment seeds a single row and
    the registry config (spec 03: env vars seed when no stored config)."""
    db_path = isolated_app / "app.db"
    registry = LLMRegistry()
    await registry.initialize()

    assert registry.config == LlmConfig(
        provider="openai",
        model="gpt-test-model",
        base_url="https://api.example.com/v1",
        api_key="sk-env-seed-9876",
    )
    row = fetch_llm_settings_row(db_path)
    assert row is not None
    assert row["id"] == SETTINGS_ROW_ID
    assert row["provider"] == "openai"
    assert row["model"] == "gpt-test-model"
    # The key is stored server-side only, in the clear on disk (never by API).
    assert row["api_key"] == "sk-env-seed-9876"


async def test_env_changes_do_not_overwrite_stored_config(
    isolated_app: Path, db_schema: None, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Once a row exists, later environment changes must NOT overwrite the
    stored configuration (spec 03: stored config wins over the environment)."""
    registry = LLMRegistry()
    await registry.initialize()

    # Simulate a restart with different environment variables.
    monkeypatch.setattr(settings, "llm_provider", "anthropic")
    monkeypatch.setattr(settings, "llm_model", "claude-env-model")
    monkeypatch.setattr(settings, "llm_base_url", "https://other.example.com")
    monkeypatch.setattr(settings, "llm_api_key", "sk-other")
    restarted = LLMRegistry()
    await restarted.initialize()

    assert restarted.config == LlmConfig(
        provider="openai",
        model="gpt-test-model",
        base_url="https://api.example.com/v1",
        api_key="sk-env-seed-9876",
    )


async def test_update_is_effective_immediately_and_persisted(
    isolated_app: Path, db_schema: None
) -> None:
    """``update`` replaces the config snapshot right away (hot semantics,
    spec 03: effective on the next call) and persists the row."""
    db_path = isolated_app / "app.db"
    registry = LLMRegistry()
    await registry.initialize()
    assert registry.config.model == "gpt-test-model"

    updated = await registry.update(
        provider="anthropic",
        model="claude-hot-model",
        base_url=None,
        api_key="sk-ant-4321",
    )

    # Hot: the same registry reflects the update immediately.
    assert (
        updated
        == registry.config
        == LlmConfig(
            provider="anthropic",
            model="claude-hot-model",
            base_url=None,
            api_key="sk-ant-4321",
        )
    )
    # Persisted: a fresh registry over the same DB loads the new config.
    restarted = LLMRegistry()
    await restarted.initialize()
    assert restarted.config == updated
    row = fetch_llm_settings_row(db_path)
    assert row is not None
    assert row["provider"] == "anthropic"
    assert row["model"] == "claude-hot-model"


async def test_update_creates_row_when_absent(db_schema: None) -> None:
    """A settings update before any startup seeding still creates the row."""
    registry = LLMRegistry()
    config = await registry.update(
        provider="ollama",
        model="llama-test",
        base_url="http://localhost:11434",
        api_key=None,
    )

    assert config == LlmConfig(
        provider="ollama",
        model="llama-test",
        base_url="http://localhost:11434",
        api_key=None,
    )
    restarted = LLMRegistry()
    await restarted.initialize()
    assert restarted.config == config


@pytest.mark.parametrize(
    ("api_key", "expected"),
    [
        pytest.param(None, None, id="none"),
        pytest.param("", None, id="empty"),
        pytest.param("abcd", "••••", id="four-chars-fully-masked"),
        pytest.param("abc", "••••", id="short-fully-masked"),
        pytest.param("12345", "••••2345", id="five-chars-show-last-four"),
        pytest.param("sk-secret-1234", "••••1234", id="masked-last-four"),
    ],
)
def test_mask_api_key_format(api_key: str | None, expected: str | None) -> None:
    """Masking: null/empty stay null, <=4 chars fully masked, otherwise
    fixed prefix + last four characters (spec 03: keys never in clear)."""
    assert mask_api_key(api_key) == expected
