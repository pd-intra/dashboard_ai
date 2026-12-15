"""Production settings defaults (spec 03 §LLM abstraction; user decision
2026-12-15: Basalt is the default LLM, superseding the old Ollama default).

Asserts the real ``Settings`` class defaults — not test-pinned fixtures like
``PINNED_ENV`` in ``test_settings_api.py`` — are the Basalt endpoint values
(roadmap M2 validation: default LLM (Basalt) active on fresh install).

Determinism: every environment variable ``Settings`` reads is removed from
the environment first (case-insensitive sweep), and the working directory is
switched to the per-test temporary directory so no stray ``.env`` file can
be picked up (pydantic-settings reads ``.env`` relative to the CWD). The
test host's environment can never leak into the assertions. Pure settings
construction — no app, no database, no LLM.
"""

import os
from pathlib import Path

import pytest
from app.config import Settings

# Every environment variable ``Settings`` reads: pydantic-settings maps field
# names to env var names case-insensitively (uppercased field names). Derived
# from the model itself so the sweep stays honest when fields are added.
RELEVANT_ENV_VARS = frozenset(name.upper() for name in Settings.model_fields)


def _isolate_environment(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    """Remove every relevant env var (any case variant present on the host)
    and chdir into the empty per-test directory, so neither the environment
    nor a stray ``.env`` file can influence ``Settings()``."""
    for name in list(os.environ):
        if name.upper() in RELEVANT_ENV_VARS:
            monkeypatch.delenv(name, raising=False)
    monkeypatch.chdir(tmp_path)


def test_settings_defaults_are_basalt(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """A fresh ``Settings()`` built in a fully clean environment carries the
    Basalt production defaults: provider ``openai``, model ``Qwen4-35B-A3B``,
    base URL ``http://127.0.0.1:8080/v1`` and no API key (spec 03 §LLM
    abstraction; user decision 2026-12-15)."""
    _isolate_environment(monkeypatch, tmp_path)

    config = Settings()

    assert config.llm_provider == "openai"
    assert config.llm_model == "Qwen4-35B-A3B"
    assert config.llm_base_url == "http://127.0.0.1:8080/v1"
    assert config.llm_api_key is None
