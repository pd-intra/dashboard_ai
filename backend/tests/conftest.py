"""Shared fixtures for the backend test suite (M0 health, M1 ingestion, M2 LLM).

Isolation strategy: every test runs against a temporary data directory and
a temporary SQLite database. The module-level SQLAlchemy engine/session
factories are replaced (including the names already bound inside
``app.services.documents`` and ``app.ingestion.pipeline``), so the
repository-root ``data/`` directory is never touched.

Heavy seams are stubbed for speed: no ``ProcessPoolExecutor`` is spawned,
PaddleOCR is never loaded (``app.ingestion.ocr.ocr_image`` returns a canned
string) and no LLM is ever called (``app.ingestion.structuring`` builds a
deterministic in-memory fake chat model — see ``fake_structuring_llm``).
Real-OCR and real-LLM end-to-end coverage lives in the developer's live
validation, not in pytest.
"""

import json
import threading
from collections.abc import Callable, Iterator, Sequence
from pathlib import Path
from typing import Any

import app.db as app_db
import pytest
from app.config import settings
from app.ingestion import ocr, pipeline, structuring
from app.main import app
from app.services import documents as document_service
from fastapi.testclient import TestClient
from langchain_core.messages import AIMessage
from sqlalchemy.ext.asyncio import AsyncEngine, async_sessionmaker, create_async_engine

# Text returned by the stubbed OCR engine (``ocr.ocr_image``).
CANNED_OCR_TEXT = "CANNED OCR TEXT"

# Text returned by the gated extraction fake (``gated_extraction`` fixture).
GATED_EXTRACTION_TEXT = "GATED EXTRACTION TEXT"

# Canned LLM structuring output (spec 01 step 4 frozen contract): the fake
# chat model returns this JSON, so the real structuring/parsing code runs.
CANNED_EXTRACTION: dict[str, Any] = {
    "entities": [{"name": "Acme Corp", "type": "company"}],
    "metrics": [
        {
            "name": "Revenue",
            "value": 42.5,
            "unit": "EUR",
            "context": "Q1 total",
        }
    ],
    "tables": [
        {
            "title": "Sales",
            "headers": ["Region", "Total"],
            "rows": [["North", "42"]],
        }
    ],
    "facts": ["Acme Corp reported revenue of 42.5 EUR in Q1"],
}
CANNED_EXTRACTION_JSON = json.dumps(CANNED_EXTRACTION)


class FakeChatModel:
    """Deterministic in-memory stand-in for a LangChain chat model.

    ``replies`` are returned in order (the last one repeats for extra calls).
    A reply may be a ``str`` (returned as message content), a callable taking
    the prompt, or a ``BaseException`` instance (raised instead of a reply).
    Every prompt is recorded so tests can inspect what was sent.
    """

    def __init__(
        self,
        replies: Sequence[str | Callable[[str], str] | BaseException],
    ) -> None:
        self._replies = list(replies)
        self.prompts: list[str] = []

    @property
    def call_count(self) -> int:
        """Number of ``ainvoke`` calls received so far."""
        return len(self.prompts)

    async def ainvoke(self, prompt: str) -> AIMessage:
        self.prompts.append(prompt)
        reply: str | Callable[[str], str] | BaseException = self._replies[
            min(len(self.prompts) - 1, len(self._replies) - 1)
        ]
        if callable(reply):
            reply = reply(prompt)
        if isinstance(reply, BaseException):
            raise reply
        return AIMessage(content=reply)


@pytest.fixture(autouse=True)
def isolated_app(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Iterator[Path]:
    """Redirect settings and the database to a per-test temporary location.

    Yields the temporary data directory. The engine is disposed through the
    TestClient lifespan shutdown (it calls ``engine.dispose()`` on the
    patched module attribute), so tests that use the ``client`` fixture
    clean up fully.
    """
    data_dir = tmp_path / "data"
    monkeypatch.setattr(settings, "data_dir", data_dir)

    engine: AsyncEngine = create_async_engine(
        f"sqlite+aiosqlite:///{data_dir / 'app.db'}"
    )
    session_factory = async_sessionmaker(engine, expire_on_commit=False)
    # Patch every binding: the module attributes plus the names already
    # imported into the service and pipeline modules.
    monkeypatch.setattr(app_db, "engine", engine)
    monkeypatch.setattr(app_db, "session_factory", session_factory)
    monkeypatch.setattr(pipeline, "session_factory", session_factory)
    monkeypatch.setattr(document_service, "session_factory", session_factory)

    yield data_dir


@pytest.fixture(autouse=True)
def fast_pipeline(monkeypatch: pytest.MonkeyPatch) -> None:
    """Stub the heavy ingestion seams so tests stay fast and in-process.

    - ``_get_extractor_pool`` returns ``None``: ``run_in_executor(None, ...)``
      then uses the event loop's default thread pool instead of spawning a
      ``spawn``-context worker process.
    - ``ocr_image`` returns canned text: PaddleOCR is never imported/loaded.
    """
    monkeypatch.setattr(pipeline, "_get_extractor_pool", lambda: None)
    monkeypatch.setattr(ocr, "ocr_image", lambda path: CANNED_OCR_TEXT)


@pytest.fixture(autouse=True)
def fake_structuring_llm(
    monkeypatch: pytest.MonkeyPatch,
) -> FakeChatModel:
    """Stub the LLM factory used by structuring with a deterministic fake.

    The real ``app.ingestion.structuring.structure_text`` code runs (prompt
    building, JSON parsing, retry) against ``FakeChatModel``, which replies
    with ``CANNED_EXTRACTION_JSON``. No network, no real LLM. Tests that need
    different structuring behavior patch ``structuring.build_chat_model``
    again (or ``pipeline.structure_text``) with their own fake.
    """
    model = FakeChatModel([CANNED_EXTRACTION_JSON])
    monkeypatch.setattr(structuring, "build_chat_model", lambda config: model)
    return model


@pytest.fixture()
def gated_extraction(monkeypatch: pytest.MonkeyPatch) -> Iterator[threading.Event]:
    """Block extraction on an event so tests can observe mid-flight states.

    ``pipeline._extract_sync`` is replaced by a fake that waits on the
    yielded event (bounded) and then returns canned text. Tests must set
    the event to let processing finish.
    """
    gate = threading.Event()

    def fake_extract(path: Path, file_type: str) -> str:
        gate.wait(timeout=10)
        return GATED_EXTRACTION_TEXT

    monkeypatch.setattr(pipeline, "_extract_sync", fake_extract)
    yield gate


@pytest.fixture()
def client(isolated_app: Path) -> Iterator[TestClient]:
    """Return a TestClient bound to the FastAPI application.

    Depends on ``isolated_app`` so the temporary database is always in
    place before the lifespan startup runs, and so the lifespan shutdown
    (engine disposal) happens before fixture teardown restores settings.
    """
    with TestClient(app) as test_client:
        yield test_client
