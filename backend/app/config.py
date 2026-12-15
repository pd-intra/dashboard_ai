"""Application settings, loaded from environment variables and an optional .env file."""

import json
from typing import Annotated

from pydantic import field_validator
from pydantic_settings import BaseSettings, NoDecode, SettingsConfigDict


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


settings = Settings()
