"""Pipeline × LLM structuring end-to-end tests (M2, spec 01 step 4):

- success -> status ``ready`` with the Extraction row persisted and all four
  keys serialized in the document detail;
- LLM not configured / provider error / timeout / invalid JSON after retry
  -> ``extracted_text_only`` (non-blocking), text preserved, and the failure
  reason persisted on ``error`` (spec 01: structuring failure is
  non-blocking; the reason is visible to the user and replaced by the
  outcome of the next attempt — 2026-12-15 incident decision).

Parsing runs through the real lightweight parsers on a tiny PDF; only the
LLM seam is faked. No network, no real LLM, no fixed sleeps.
"""

import asyncio
from pathlib import Path

import app.ingestion.pipeline as pipeline
import app.ingestion.structuring as structuring
import pytest
from app.llm.factory import LLMNotConfiguredError
from conftest import CANNED_EXTRACTION, FakeChatModel
from fastapi.testclient import TestClient
from helpers import (
    fetch_extraction_row,
    make_text_pdf,
    upload_files,
    wait_for_status,
)


async def test_ready_document_exposes_full_extraction_payload(
    client: TestClient, isolated_app: Path
) -> None:
    """Successful structuring: status ready, Extraction row written with all
    four keys, detail exposes the frozen payload (spec 01 acceptance:
    extraction JSON visible; spec 03 API contract)."""
    db_path = isolated_app / "app.db"
    response = upload_files(client, [("report.pdf", make_text_pdf("Acme Q1"))])
    document_id = response.json()["documents"][0]["id"]

    row = wait_for_status(db_path, document_id, "ready")
    assert row["error"] is None

    detail = client.get(f"/api/documents/{document_id}").json()
    assert detail["status"] == "ready"
    assert "Acme Q1" in detail["text"]
    extraction = detail["extraction"]
    assert extraction is not None
    assert set(extraction) == {"entities", "metrics", "tables", "facts"}
    assert extraction == CANNED_EXTRACTION

    stored = fetch_extraction_row(db_path, document_id)
    assert stored is not None
    assert stored["document_id"] == document_id


async def test_llm_not_configured_falls_back_to_text_only(
    client: TestClient, isolated_app: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """No model configured: structuring raises LLMNotConfiguredError, the
    document still ends usable as text-only (spec 01 acceptance: LLM
    unavailable -> text-only mode) with the reason persisted on ``error``."""
    db_path = isolated_app / "app.db"

    def not_configured(_config: object) -> FakeChatModel:
        raise LLMNotConfiguredError("LLM not configured")

    monkeypatch.setattr(structuring, "build_chat_model", not_configured)

    response = upload_files(
        client, [("report.pdf", make_text_pdf("Hello ingestion world"))]
    )
    document_id = response.json()["documents"][0]["id"]

    row = wait_for_status(db_path, document_id, "extracted_text_only")
    assert row["error"] == "LLMNotConfiguredError: LLM not configured"
    assert row["text"] is not None
    assert "Hello ingestion world" in row["text"]

    detail = client.get(f"/api/documents/{document_id}").json()
    assert detail["status"] == "extracted_text_only"
    assert "Hello ingestion world" in detail["text"]
    assert detail["error"] == "LLMNotConfiguredError: LLM not configured"
    assert detail["extraction"] is None
    assert fetch_extraction_row(db_path, document_id) is None


async def test_llm_provider_error_falls_back_to_text_only(
    client: TestClient, isolated_app: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A provider failure (unreachable/auth/...) is non-blocking: the
    document keeps its text, gets extracted_text_only and the exception
    reason is persisted on ``error``."""
    db_path = isolated_app / "app.db"
    model = FakeChatModel([RuntimeError("connection refused")])
    monkeypatch.setattr(structuring, "build_chat_model", lambda config: model)

    response = upload_files(client, [("report.pdf", make_text_pdf("Keep my text"))])
    document_id = response.json()["documents"][0]["id"]

    row = wait_for_status(db_path, document_id, "extracted_text_only")
    assert row["error"] == "RuntimeError: connection refused"
    assert "Keep my text" in row["text"]
    detail = client.get(f"/api/documents/{document_id}").json()
    assert detail["status"] == "extracted_text_only"
    assert detail["extraction"] is None
    assert model.call_count == 1


async def test_structuring_timeout_falls_back_to_text_only(
    client: TestClient, isolated_app: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A structuring call exceeding STRUCTURE_TIMEOUT_SECONDS is cancelled
    (bounded wait) and the document falls back to text-only. The timeout is
    patched to milliseconds — the test never actually waits."""
    db_path = isolated_app / "app.db"
    monkeypatch.setattr(pipeline, "STRUCTURE_TIMEOUT_SECONDS", 0.05)

    async def slow_structure(_text: str) -> structuring.ExtractionResult:
        await asyncio.sleep(30)  # cancelled by asyncio.wait_for
        raise AssertionError("unreachable: the timeout must cancel this call")

    monkeypatch.setattr(pipeline, "structure_text", slow_structure)

    response = upload_files(client, [("report.pdf", make_text_pdf("Timed out"))])
    document_id = response.json()["documents"][0]["id"]

    row = wait_for_status(db_path, document_id, "extracted_text_only")
    # The timeout is formatted with ``.0f``: 0.05 renders as "0".
    assert row["error"] == "LLM structuring timed out after 0s"
    assert "Timed out" in row["text"]


async def test_invalid_json_after_retry_falls_back_to_text_only(
    client: TestClient, isolated_app: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Invalid JSON on both attempts (one retry) -> StructuringError ->
    extracted_text_only, with exactly two model invocations (spec 01)."""
    db_path = isolated_app / "app.db"
    model = FakeChatModel(["I cannot produce JSON, sorry."])
    monkeypatch.setattr(structuring, "build_chat_model", lambda config: model)

    response = upload_files(client, [("report.pdf", make_text_pdf("Some text"))])
    document_id = response.json()["documents"][0]["id"]

    row = wait_for_status(db_path, document_id, "extracted_text_only")
    assert row["error"] is not None
    assert row["error"].startswith("StructuringError: invalid JSON after retry:")
    assert "Some text" in row["text"]
    assert model.call_count == 2
    detail = client.get(f"/api/documents/{document_id}").json()
    assert detail["extraction"] is None
