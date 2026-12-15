"""Shared fixtures for the backend test suite (M0 health + M1 ingestion).

Isolation strategy: every test runs against a temporary data directory and
a temporary SQLite database. The module-level SQLAlchemy engine/session
factories are replaced (including the names already bound inside
``app.services.documents`` and ``app.ingestion.pipeline``), so the
repository-root ``data/`` directory is never touched.

Heavy seams are stubbed for speed: no ``ProcessPoolExecutor`` is spawned
and PaddleOCR is never loaded (``app.ingestion.ocr.ocr_image`` returns a
canned string). Real-OCR end-to-end coverage lives in the developer's live
validation, not in pytest.
"""

import threading
from collections.abc import Iterator
from pathlib import Path

import app.db as app_db
import pytest
from app.config import settings
from app.ingestion import ocr, pipeline
from app.main import app
from app.services import documents as document_service
from fastapi.testclient import TestClient
from sqlalchemy.ext.asyncio import AsyncEngine, async_sessionmaker, create_async_engine

# Text returned by the stubbed OCR engine (``ocr.ocr_image``).
CANNED_OCR_TEXT = "CANNED OCR TEXT"

# Text returned by the gated extraction fake (``gated_extraction`` fixture).
GATED_EXTRACTION_TEXT = "GATED EXTRACTION TEXT"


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
