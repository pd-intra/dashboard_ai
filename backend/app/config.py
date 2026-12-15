"""Application settings, loaded from environment variables and an optional .env file."""

import json
from pathlib import Path
from typing import Annotated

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
    def max_file_size_bytes(self) -> int:
        """Maximum accepted upload size per file, in bytes."""
        return self.max_file_size_mb * 1024 * 1024


settings = Settings()
