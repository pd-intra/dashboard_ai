"""Settings API tests (spec 03: ``/api/settings/llm``, spec 01 acceptance:
LLM configurable). Covers: defaults on a fresh database, PUT persistence,
API-key keep/replace semantics, masking format (real key never in any
response body), 422 validation and restart durability — for the flat
chat configuration AND the additive M3 ``embeddings`` block (partial
update, key keep/replace, masking, validation, persistence).

The LLM env settings are patched to pinned fixture values (``PINNED_ENV``,
not the production Basalt defaults — those are asserted separately in
``test_settings_defaults.py``) *before* the application lifespan seeds the
registry, so expectations are deterministic regardless of the developer's
environment. No real LLM is ever contacted.
"""

from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Any

import pytest
from app.config import settings
from app.llm.registry import LlmConfig, LLMRegistry
from app.main import app
from fastapi.testclient import TestClient
from helpers import fetch_llm_settings_row

# Frozen response contract of GET/PUT /api/settings/llm (spec 03).
# ``embeddings`` is the additive M3 block (same shape/masking rules).
SETTINGS_VIEW_KEYS = {
    "provider",
    "model",
    "base_url",
    "api_key_masked",
    "embeddings",
}

# Expected embeddings block on a fresh database: seeded from the
# ``Settings`` embeddings defaults (no ``.env`` file, no ``EMBEDDINGS_*``
# environment variables — same determinism assumption as ``PINNED_ENV``).
EXPECTED_EMBEDDINGS = {
    "provider": "ollama",
    "model": "nomic-embed-text",
    "base_url": "http://localhost:11434",
    "api_key_masked": None,
}

# Pinned test fixture values used to seed a fresh registry deterministically.
# These are NOT the production defaults: since the Basalt decision
# (2026-12-15) the app defaults are provider ``openai``, model
# ``Qwen4-35B-A3B`` at ``http://127.0.0.1:8080/v1`` — the real ``Settings``
# defaults are asserted in ``test_settings_defaults.py``.
PINNED_ENV = {
    "provider": "ollama",
    "model": "",
    "base_url": "http://localhost:11434",
    "api_key": None,
}


@contextmanager
def client_with_env(
    monkeypatch: pytest.MonkeyPatch, **llm_env: Any
) -> Iterator[TestClient]:
    """Patch the ``llm_*`` settings to ``llm_env``, then serve the app.

    Patching happens before the TestClient lifespan runs, so the registry
    seeds from these known values (spec 03: environment seeds first start).
    """
    for name, value in llm_env.items():
        monkeypatch.setattr(settings, f"llm_{name}", value)
    with TestClient(app) as test_client:
        yield test_client


def test_get_returns_env_defaults_on_fresh_db(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A fresh database seeds from the environment — the pinned fixture
    values above, not the production Basalt defaults: ollama provider,
    empty model, localhost base URL, no key (spec 03: env seeds first
    start)."""
    with client_with_env(monkeypatch, **PINNED_ENV) as client:
        response = client.get("/api/settings/llm")

    assert response.status_code == 200
    body = response.json()
    assert set(body) == SETTINGS_VIEW_KEYS
    assert body == {
        "provider": "ollama",
        "model": "",
        "base_url": "http://localhost:11434",
        "api_key_masked": None,
        "embeddings": EXPECTED_EMBEDDINGS,
    }


def test_put_updates_provider_model_base_url_and_persists(
    monkeypatch: pytest.MonkeyPatch, isolated_app: Path
) -> None:
    """PUT changes the configuration; GET returns it and the SQLite row
    holds the same values (persisted, spec 03)."""
    db_path = isolated_app / "app.db"
    payload = {
        "provider": "openai",
        "model": "gpt-4o-mini",
        "base_url": "https://api.openai.com/v1",
    }
    with client_with_env(monkeypatch, **PINNED_ENV) as client:
        put = client.put("/api/settings/llm", json=payload)
        assert put.status_code == 200
        assert set(put.json()) == SETTINGS_VIEW_KEYS
        assert put.json() == {
            "provider": "openai",
            "model": "gpt-4o-mini",
            "base_url": "https://api.openai.com/v1",
            "api_key_masked": None,
            "embeddings": EXPECTED_EMBEDDINGS,
        }

        get = client.get("/api/settings/llm")
        assert get.json() == put.json()

    row = fetch_llm_settings_row(db_path)
    assert row is not None
    assert row["provider"] == "openai"
    assert row["model"] == "gpt-4o-mini"
    assert row["base_url"] == "https://api.openai.com/v1"


def test_api_key_null_absent_and_empty_keep_existing_key(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """An ``api_key`` that is null, absent, empty or whitespace-only keeps
    the previously stored key; a non-empty string replaces it."""
    with client_with_env(monkeypatch, **PINNED_ENV) as client:
        first = client.put(
            "/api/settings/llm",
            json={
                "provider": "openai",
                "model": "gpt-4o-mini",
                "api_key": "sk-secret-1234",
            },
        )
        assert first.status_code == 200
        assert first.json()["api_key_masked"] == "••••1234"

        # Absent field: keeps the existing key.
        absent = client.put(
            "/api/settings/llm",
            json={"provider": "openai", "model": "gpt-4o-mini"},
        )
        assert absent.json()["api_key_masked"] == "••••1234"

        # Explicit null: keeps the existing key.
        explicit_null = client.put(
            "/api/settings/llm",
            json={"provider": "openai", "model": "gpt-4o-mini", "api_key": None},
        )
        assert explicit_null.json()["api_key_masked"] == "••••1234"

        # Empty string: keeps the existing key.
        empty = client.put(
            "/api/settings/llm",
            json={"provider": "openai", "model": "gpt-4o-mini", "api_key": ""},
        )
        assert empty.json()["api_key_masked"] == "••••1234"

        # Whitespace-only: trimmed to None, keeps the existing key.
        blank = client.put(
            "/api/settings/llm",
            json={"provider": "openai", "model": "gpt-4o-mini", "api_key": "   "},
        )
        assert blank.json()["api_key_masked"] == "••••1234"

        # Non-empty string: replaces the key.
        replaced = client.put(
            "/api/settings/llm",
            json={
                "provider": "openai",
                "model": "gpt-4o-mini",
                "api_key": "new-key-9876",
            },
        )
        assert replaced.json()["api_key_masked"] == "••••9876"


def test_real_api_key_never_appears_in_any_response(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Every response body (raw JSON text) never contains the real key:
    only the masked preview is exposed (spec 03 security)."""
    secret = "sk-live-never-show-me-1234"
    with client_with_env(monkeypatch, **PINNED_ENV) as client:
        bodies = [
            client.get("/api/settings/llm").text,
            client.put(
                "/api/settings/llm",
                json={
                    "provider": "anthropic",
                    "model": "claude-test",
                    "api_key": secret,
                },
            ).text,
            client.get("/api/settings/llm").text,
        ]
    assert secret not in "".join(bodies)
    assert "••••1234" in bodies[1]


def test_short_keys_are_fully_masked(monkeypatch: pytest.MonkeyPatch) -> None:
    """Keys of four characters or fewer are fully masked (``••••``);
    longer keys show the fixed prefix plus the last four characters."""
    with client_with_env(monkeypatch, **PINNED_ENV) as client:
        short = client.put(
            "/api/settings/llm",
            json={"provider": "openai", "model": "m", "api_key": "abcd"},
        )
        assert short.json()["api_key_masked"] == "••••"

        longer = client.put(
            "/api/settings/llm",
            json={"provider": "openai", "model": "m", "api_key": "abcde"},
        )
        assert longer.json()["api_key_masked"] == "••••bcde"


@pytest.mark.parametrize(
    "payload",
    [
        pytest.param(
            {"provider": "mistral", "model": "m"},
            id="invalid-provider",
        ),
        pytest.param(
            {"provider": "openai", "model": ""},
            id="empty-model",
        ),
        pytest.param(
            {"provider": "openai", "model": "   "},
            id="whitespace-model",
        ),
        pytest.param(
            {"provider": "openai", "model": "m", "base_url": "ftp://example.com"},
            id="non-http-base-url",
        ),
        pytest.param(
            {"provider": "openai", "model": "m", "base_url": "not-a-url"},
            id="url-without-scheme",
        ),
    ],
)
def test_invalid_payloads_are_rejected_with_422(
    monkeypatch: pytest.MonkeyPatch, payload: dict[str, Any]
) -> None:
    """Invalid provider/model/base_url values fail validation with 422."""
    with client_with_env(monkeypatch, **PINNED_ENV) as client:
        response = client.put("/api/settings/llm", json=payload)

    assert response.status_code == 422


def test_blank_base_url_is_accepted_as_null(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """An empty/whitespace ``base_url`` is normalized to ``None`` (valid)."""
    with client_with_env(monkeypatch, **PINNED_ENV) as client:
        response = client.put(
            "/api/settings/llm",
            json={"provider": "ollama", "model": "llama3.1", "base_url": "  "},
        )

    assert response.status_code == 200
    assert response.json()["base_url"] is None


async def test_updated_config_survives_restart(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A fresh registry ``initialize()`` over the same database (restart)
    returns the persisted configuration, not the environment ones
    (spec 03: stored config survives restarts, wins over the environment)."""
    with client_with_env(monkeypatch, **PINNED_ENV) as client:
        put = client.put(
            "/api/settings/llm",
            json={
                "provider": "anthropic",
                "model": "claude-sonnet-test",
                "base_url": "https://api.anthropic.com",
                "api_key": "sk-ant-1234",
            },
        )
        assert put.status_code == 200

        restarted = LLMRegistry()
        await restarted.initialize()
        assert restarted.config == LlmConfig(
            provider="anthropic",
            model="claude-sonnet-test",
            base_url="https://api.anthropic.com",
            api_key="sk-ant-1234",
        )

        # Environment changes afterwards must NOT overwrite the stored row.
        monkeypatch.setattr(settings, "llm_model", "env-model")
        monkeypatch.setattr(settings, "llm_provider", "ollama")
        restarted_again = LLMRegistry()
        await restarted_again.initialize()
        assert restarted_again.config.model == "claude-sonnet-test"
        assert restarted_again.config.provider == "anthropic"


# --- Embeddings block (M3, additive) -----------------------------------------

# Chat fields required by every PUT (frozen M2 contract).
CHAT_MIN = {"provider": "ollama", "model": "llama3.1"}


def test_put_embeddings_partial_update_persists(
    monkeypatch: pytest.MonkeyPatch, isolated_app: Path
) -> None:
    """A partial ``embeddings`` object updates only the given fields;
    the response carries the new block and the SQLite ``embeddings``
    row holds the persisted values."""
    db_path = isolated_app / "app.db"
    with client_with_env(monkeypatch, **PINNED_ENV) as client:
        response = client.put(
            "/api/settings/llm",
            json={
                **CHAT_MIN,
                "embeddings": {
                    "provider": "openai",
                    "model": "text-embedding-3-small",
                    "base_url": "https://api.openai.com/v1",
                },
            },
        )

        assert response.status_code == 200
        assert response.json()["embeddings"] == {
            "provider": "openai",
            "model": "text-embedding-3-small",
            "base_url": "https://api.openai.com/v1",
            "api_key_masked": None,
        }
        # The flat chat fields are untouched by the embeddings update.
        assert response.json()["provider"] == "ollama"
        assert response.json()["model"] == "llama3.1"

        # GET returns the same block (persisted, hot-read at call time).
        assert (
            client.get("/api/settings/llm").json()["embeddings"]
            == (response.json()["embeddings"])
        )

    row = fetch_llm_settings_row(db_path, row_id="embeddings")
    assert row is not None
    assert row["provider"] == "openai"
    assert row["model"] == "text-embedding-3-small"
    assert row["base_url"] == "https://api.openai.com/v1"
    assert row["api_key"] is None


def test_put_embeddings_omitted_fields_keep_stored_values(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Every ``embeddings`` field is optional: an update naming only the
    model keeps the stored provider and base URL."""
    with client_with_env(monkeypatch, **PINNED_ENV) as client:
        first = client.put(
            "/api/settings/llm",
            json={
                **CHAT_MIN,
                "embeddings": {
                    "provider": "openai",
                    "model": "text-embedding-3-small",
                    "base_url": "https://api.openai.com/v1",
                },
            },
        )
        assert first.status_code == 200

        second = client.put(
            "/api/settings/llm",
            json={**CHAT_MIN, "embeddings": {"model": "text-embedding-3-large"}},
        )

        assert second.status_code == 200
        assert second.json()["embeddings"] == {
            "provider": "openai",
            "model": "text-embedding-3-large",
            "base_url": "https://api.openai.com/v1",
            "api_key_masked": None,
        }


def test_put_without_embeddings_block_leaves_it_untouched(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A chat-only PUT (no ``embeddings`` object) leaves the stored
    embeddings configuration alone (additive M3 contract)."""
    with client_with_env(monkeypatch, **PINNED_ENV) as client:
        client.put(
            "/api/settings/llm",
            json={
                **CHAT_MIN,
                "embeddings": {"provider": "openai", "model": "text-embedding-3-small"},
            },
        )

        chat_only = client.put(
            "/api/settings/llm",
            json={"provider": "anthropic", "model": "claude-test"},
        )

        assert chat_only.status_code == 200
        assert chat_only.json()["embeddings"] == {
            "provider": "openai",
            "model": "text-embedding-3-small",
            "base_url": "http://localhost:11434",  # env default, kept
            "api_key_masked": None,
        }


def test_embeddings_api_key_null_and_absent_keep_existing_key(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The embeddings ``api_key`` follows the chat rules: null/absent/
    empty keeps the stored key, a non-empty string replaces it, and
    only the masked preview is ever returned."""
    with client_with_env(monkeypatch, **PINNED_ENV) as client:
        first = client.put(
            "/api/settings/llm",
            json={**CHAT_MIN, "embeddings": {"api_key": "emb-secret-5678"}},
        )
        assert first.status_code == 200
        assert first.json()["embeddings"]["api_key_masked"] == "••••5678"

        absent = client.put(
            "/api/settings/llm",
            json={**CHAT_MIN, "embeddings": {"model": "nomic-embed-text"}},
        )
        assert absent.json()["embeddings"]["api_key_masked"] == "••••5678"

        explicit_null = client.put(
            "/api/settings/llm",
            json={**CHAT_MIN, "embeddings": {"api_key": None}},
        )
        assert explicit_null.json()["embeddings"]["api_key_masked"] == "••••5678"

        empty = client.put(
            "/api/settings/llm",
            json={**CHAT_MIN, "embeddings": {"api_key": "   "}},
        )
        assert empty.json()["embeddings"]["api_key_masked"] == "••••5678"

        replaced = client.put(
            "/api/settings/llm",
            json={**CHAT_MIN, "embeddings": {"api_key": "emb-new-9999"}},
        )
        assert replaced.json()["embeddings"]["api_key_masked"] == "••••9999"


def test_real_embeddings_key_never_appears_in_response(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The real embeddings key never shows up in any response body —
    only the masked preview (same security rule as the chat key)."""
    secret = "emb-live-never-show-me-5678"
    with client_with_env(monkeypatch, **PINNED_ENV) as client:
        bodies = [
            client.put(
                "/api/settings/llm",
                json={**CHAT_MIN, "embeddings": {"api_key": secret}},
            ).text,
            client.get("/api/settings/llm").text,
        ]
    assert secret not in "".join(bodies)
    assert "••••5678" in bodies[0]


@pytest.mark.parametrize(
    "embeddings_payload",
    [
        pytest.param({"model": ""}, id="empty-model"),
        pytest.param({"model": "   "}, id="whitespace-model"),
        pytest.param({"provider": "mistral"}, id="invalid-provider"),
        pytest.param({"base_url": "ftp://example.com"}, id="non-http-base-url"),
        pytest.param({"base_url": "not-a-url"}, id="url-without-scheme"),
    ],
)
def test_invalid_embeddings_payloads_are_rejected_with_422(
    monkeypatch: pytest.MonkeyPatch, embeddings_payload: dict[str, Any]
) -> None:
    """Invalid ``embeddings`` fields fail with 422 (same rules as the
    chat update)."""
    with client_with_env(monkeypatch, **PINNED_ENV) as client:
        response = client.put(
            "/api/settings/llm",
            json={**CHAT_MIN, "embeddings": embeddings_payload},
        )

    assert response.status_code == 422


async def test_updated_embeddings_config_survives_restart(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A fresh registry ``initialize()`` over the same database returns
    the persisted embeddings configuration, not the environment ones
    (stored config wins over the environment, like the chat config)."""
    with client_with_env(monkeypatch, **PINNED_ENV) as client:
        put = client.put(
            "/api/settings/llm",
            json={
                **CHAT_MIN,
                "embeddings": {
                    "provider": "anthropic",
                    "model": "embed-test",
                    "base_url": "https://api.anthropic.com",
                    "api_key": "emb-ant-1234",
                },
            },
        )
        assert put.status_code == 200

        restarted = LLMRegistry()
        await restarted.initialize()
        assert restarted.embeddings_config == LlmConfig(
            provider="anthropic",
            model="embed-test",
            base_url="https://api.anthropic.com",
            api_key="emb-ant-1234",
        )
