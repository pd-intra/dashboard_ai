"""Application settings, loaded from environment variables and an optional .env file."""

import json
from pathlib import Path
from typing import Annotated, Literal

from pydantic import Field, field_validator
from pydantic_settings import BaseSettings, NoDecode, SettingsConfigDict

# Repository root: <repo>/backend/app/config.py -> parents[2] == <repo>.
REPO_ROOT = Path(__file__).resolve().parents[2]


class Settings(BaseSettings):
    """Runtime configuration for the API.

    Field names map to environment variables case-insensitively
    (e.g. ``api_host`` is read from ``API_HOST``). A ``.env`` file in the
    working directory is read as well.
    """

    model_config = SettingsConfigDict(env_file=".env", env_file_encoding="utf-8")

    api_host: str = "127.0.0.1"
    api_port: int = 8000
    cors_origins: Annotated[list[str], NoDecode] = ["http://localhost:3000"]

    # Ingestion (spec 01).
    data_dir: Path = Field(default_factory=lambda: REPO_ROOT / "data")
    max_file_size_mb: int = 50
    # OCR languages, "+"-separated (e.g. "eng+fra"); mapped to PaddleOCR codes.
    ocr_languages: str = "eng+fra"

    # LLM defaults (spec 03). These seed the LLM registry on first start,
    # when no stored configuration exists in the database; afterwards the
    # stored configuration (``LlmSettings``) wins over the environment.
    # Default (user decision 2026-12-15): Basalt — a local OpenAI-compatible
    # endpoint. Ollama and Anthropic remain fully supported, configurable via
    # the settings API. Keep the Literal value order frozen: the exact
    # enum-error text is asserted by frontend tests.
    llm_provider: Literal["ollama", "openai", "anthropic"] = "openai"
    # Behavior change vs. the old Ollama default: a fresh install is now
    # LLM-configured out of the box (no empty-model state by default). An
    # empty model still means "LLM not configured" when set explicitly.
    llm_model: str = "Qwen4-35B-A3B"
    llm_base_url: str = "http://127.0.0.1:8080/v1"
    # Not needed for the local Basalt default; required for other providers
    # (e.g. Anthropic).
    llm_api_key: str | None = None

    # Embeddings defaults (spec 03 §LLM abstraction, M3). Second persisted
    # configuration row (``LlmSettings`` id="embeddings"), seeded from the
    # environment on first start like the chat LLM. Default: local Ollama
    # with nomic-embed-text (768 dimensions); semantic search degrades to
    # keyword-only when embeddings are unavailable.
    embeddings_provider: Literal["ollama", "openai", "anthropic"] = "ollama"
    embeddings_model: str = "nomic-embed-text"
    embeddings_base_url: str = "http://localhost:11434"
    embeddings_api_key: str | None = None

    @field_validator("cors_origins", mode="before")
    @classmethod
    def parse_cors_origins(cls, value: object) -> object:
        """Accept ``CORS_ORIGINS`` as a JSON list or a comma-separated string."""
        if isinstance(value, str):
            text = value.strip()
            if text.startswith("["):
                return json.loads(text)
            return [origin.strip() for origin in text.split(",") if origin.strip()]
        return value

    @property
    def database_path(self) -> Path:
        """SQLite database file location."""
        return self.data_dir / "app.db"

    @property
    def uploads_dir(self) -> Path:
        """Directory holding ``<document_id>/`` subfolders with uploaded files."""
        return self.data_dir / "uploads"

    @property
    def extracted_dir(self) -> Path:
        """Directory for derived extraction artifacts (populated from M2 on)."""
        return self.data_dir / "extracted"

    @property
    def checkpoints_db_path(self) -> Path:
        """SQLite file holding the LangGraph checkpointer (conversation resume)."""
        return self.data_dir / "checkpoints.db"

    @property
    def max_file_size_bytes(self) -> int:
        """Maximum accepted upload size per file, in bytes."""
        return self.max_file_size_mb * 1024 * 1024


settings = Settings()
