"""Retry/resume and structuring-serialization tests (spec 01, 2026-12-15 incident).

Covers:

- retry from ``extracted_text_only`` -> structuring-only re-run: stored text
  kept, parsing NOT re-invoked, exactly one structuring call, success ->
  ``ready`` with the Extraction row persisted and ``error`` cleared
  (spec 01 acceptance: "Retry from extracted_text_only re-structures with
  the current LLM config -> ready");
- retry from ``extracted_text_only`` without text -> ``pending`` + full
  pipeline (re-parse);
- retry from ``extracted_text_only`` when structuring fails again -> back to
  ``extracted_text_only`` with the reason persisted on ``error``;
- retry from any other status -> 409 naming both allowed statuses and the
  current one; unknown id -> 404;
- structuring calls are serialized (one LLM call at a time) and the per-call
  timeout clock starts only after the semaphore is acquired (queueing never
  eats the budget);
- the module-level semaphore rebinds across event loops (fresh loops per
  test) instead of raising "bound to a different event loop";
- ``STRUCTURE_TIMEOUT_SECONDS`` is 300.0 (incident decision).

Same isolation strategy as the rest of the suite: temporary SQLite per test,
heavy seams stubbed via conftest, no network, no real LLM, no fixed sleeps
(the only waits are event-driven).
"""

import asyncio
from pathlib import Path

import app.ingestion.pipeline as pipeline
import app.ingestion.structuring as structuring
import pytest
from app.schemas import ExtractionResult
from conftest import FakeChatModel
from fastapi.testclient import TestClient
from helpers import (
    fetch_extraction_row,
    make_text_pdf,
    seed_document,
    upload_files,
    wait_for_status,
)


async def test_retry_from_text_only_restructures_without_reparse(
    client: TestClient, isolated_app: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """End-to-end resume (spec 01 acceptance): a document that ended in
    ``extracted_text_only`` is re-structured on retry WITHOUT re-parsing —
    the stored text is kept, exactly one structuring call runs, success
    moves it to ``ready`` with the Extraction row persisted and ``error``
    cleared."""
    db_path = isolated_app / "app.db"

    # Phase 1: structuring fails -> text-only with the reason persisted.
    failing = FakeChatModel([RuntimeError("provider down")])
    monkeypatch.setattr(structuring, "build_chat_model", lambda config: failing)
    response = upload_files(client, [("report.pdf", make_text_pdf("Stored text"))])
    document_id = response.json()["documents"][0]["id"]
    row = wait_for_status(db_path, document_id, "extracted_text_only")
    assert row["error"] == "RuntimeError: provider down"
    stored_text = row["text"]

    # Phase 2: retry — parsing must NOT run again, structuring must.
    extract_calls: list[str] = []

    def forbid_reparse(path: Path, file_type: str) -> str:
        extract_calls.append(str(path))
        raise AssertionError("restructure retry must not re-parse the file")

    structure_texts: list[str] = []

    async def counting_structure(text: str) -> ExtractionResult:
        structure_texts.append(text)
        return ExtractionResult()

    monkeypatch.setattr(pipeline, "_extract_sync", forbid_reparse)
    monkeypatch.setattr(pipeline, "structure_text", counting_structure)

    retry = client.post(f"/api/documents/{document_id}/retry")
    assert retry.status_code == 200
    body = retry.json()
    assert body["status"] == "extracting"
    assert body["error"] is None

    wait_for_status(db_path, document_id, "ready")

    # Structuring-only: stored text handed to exactly one structuring call.
    assert structure_texts == [stored_text]
    assert extract_calls == []

    detail = client.get(f"/api/documents/{document_id}").json()
    assert detail["status"] == "ready"
    assert detail["text"] == stored_text
    assert detail["error"] is None
    assert detail["extraction"] == {
        "entities": [],
        "metrics": [],
        "tables": [],
        "facts": [],
    }

    stored = fetch_extraction_row(db_path, document_id)
    assert stored is not None
    assert stored["document_id"] == document_id


@pytest.mark.parametrize("text", [None, ""], ids=["null-text", "empty-text"])
def test_retry_from_text_only_without_text_falls_back_to_full_pipeline(
    client: TestClient,
    isolated_app: Path,
    monkeypatch: pytest.MonkeyPatch,
    text: str | None,
) -> None:
    """A text-only document with no stored text cannot resume: it goes back
    to ``pending`` and the FULL pipeline runs (parsing re-invoked)."""
    db_path = isolated_app / "app.db"
    seed_document(db_path, "doc-no-text", "extracted_text_only", text=text)

    extract_calls: list[str] = []

    def fake_extract(path: Path, file_type: str) -> str:
        extract_calls.append(str(path))
        return "FULL REPARSE"

    structure_texts: list[str] = []

    async def counting_structure(text_arg: str) -> ExtractionResult:
        structure_texts.append(text_arg)
        return ExtractionResult()

    monkeypatch.setattr(pipeline, "_extract_sync", fake_extract)
    monkeypatch.setattr(pipeline, "structure_text", counting_structure)

    retry = client.post("/api/documents/doc-no-text/retry")
    assert retry.status_code == 200
    # The service commits ``extracting`` before spawning; the resume path
    # then detects the missing text and restarts the full pipeline.
    assert retry.json()["status"] == "extracting"

    wait_for_status(db_path, "doc-no-text", "ready")

    assert len(extract_calls) == 1
    assert structure_texts == ["FULL REPARSE"]
    detail = client.get("/api/documents/doc-no-text").json()
    assert detail["status"] == "ready"
    assert detail["text"] == "FULL REPARSE"
    assert detail["error"] is None


def test_retry_from_text_only_persists_new_failure_reason(
    client: TestClient, isolated_app: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A failed restructure attempt returns the document to
    ``extracted_text_only`` with the NEW reason persisted on ``error``
    (replacing the previous one — spec 01: replaced by the outcome of the
    next attempt)."""
    db_path = isolated_app / "app.db"
    # Seed the previous reason to prove it is replaced by the new outcome.
    seed_document(
        db_path,
        "doc-fails",
        "extracted_text_only",
        text="Stored text",
        error="LLM structuring timed out after 300s",
    )

    async def broken_structure(_text: str) -> ExtractionResult:
        raise ValueError("second failure")

    monkeypatch.setattr(pipeline, "structure_text", broken_structure)

    retry = client.post("/api/documents/doc-fails/retry")
    assert retry.status_code == 200
    assert retry.json()["status"] == "extracting"

    row = wait_for_status(db_path, "doc-fails", "extracted_text_only")
    assert row["error"] == "ValueError: second failure"
    # The stored text is kept even when the attempt fails.
    assert row["text"] == "Stored text"


def test_retry_from_text_only_timeout_persists_reason(
    client: TestClient, isolated_app: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A structuring call that times out during a restructure retry puts
    the document back to ``extracted_text_only`` with the timeout reason
    persisted (timeout patched to milliseconds — the test never waits)."""
    db_path = isolated_app / "app.db"
    seed_document(db_path, "doc-slow", "extracted_text_only", text="Timed stored text")
    monkeypatch.setattr(pipeline, "STRUCTURE_TIMEOUT_SECONDS", 0.05)

    async def slow_structure(_text: str) -> ExtractionResult:
        await asyncio.sleep(30)  # cancelled by asyncio.wait_for
        raise AssertionError("unreachable: the timeout must cancel this call")

    monkeypatch.setattr(pipeline, "structure_text", slow_structure)

    retry = client.post("/api/documents/doc-slow/retry")
    assert retry.status_code == 200

    row = wait_for_status(db_path, "doc-slow", "extracted_text_only")
    # The timeout is formatted with ``.0f``: 0.05 renders as "0".
    assert row["error"] == "LLM structuring timed out after 0s"
    assert row["text"] == "Timed stored text"


@pytest.mark.parametrize("status", ["ready", "pending", "parsing", "extracting"])
def test_retry_from_other_statuses_is_conflict(
    client: TestClient, isolated_app: Path, status: str
) -> None:
    """Retry is only allowed from error/extracted_text_only: any other
    status gets 409 with a detail naming both allowed statuses and the
    current one (spec 01: "Any other status => 409")."""
    db_path = isolated_app / "app.db"
    seed_document(db_path, f"doc-{status}", status)

    retry = client.post(f"/api/documents/doc-{status}/retry")
    assert retry.status_code == 409
    detail = retry.json()["detail"]
    assert "only documents in error or extracted_text_only" in detail
    assert f"current status: {status}" in detail


def test_retry_unknown_id_is_404(client: TestClient) -> None:
    """Retrying an unknown document id returns 404 with the frozen detail."""
    retry = client.post("/api/documents/does-not-exist/retry")
    assert retry.status_code == 404
    assert retry.json() == {"detail": "document not found"}


async def test_concurrent_structuring_calls_are_serialized(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Structuring calls never overlap (spec 01, 2026-12-15 incident): the
    module-level Semaphore(1) serializes concurrent runs — at most one LLM
    call is in flight at any time, and every caller still gets its result."""
    active = 0
    max_active = 0

    async def tracked_structure(_text: str) -> ExtractionResult:
        nonlocal active, max_active
        active += 1
        max_active = max(max_active, active)
        # Overlap window: without serialization the concurrent calls would
        # all be inside this sleep simultaneously (max_active > 1).
        await asyncio.sleep(0.01)
        active -= 1
        return ExtractionResult()

    monkeypatch.setattr(pipeline, "structure_text", tracked_structure)

    results = await asyncio.gather(
        *(pipeline._structure_with_guard(f"doc-{i}", f"text {i}") for i in range(5))
    )

    assert all(result is not None for result in results)
    assert max_active == 1


async def test_timeout_clock_starts_after_semaphore_acquisition(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The per-call timeout budget starts only once the semaphore is
    acquired: a call queued behind another document does not lose budget
    while waiting (spec 01: queueing must not eat the timeout).

    Event-driven and deterministic: the first call blocks until released;
    the recorded ``asyncio.wait_for`` call times prove the second call's
    clock started only after the first one finished.
    """
    loop = asyncio.get_running_loop()
    started = asyncio.Event()
    release = asyncio.Event()
    wait_for_calls: list[float] = []
    first_finished_at: list[float] = []
    real_wait_for = asyncio.wait_for

    async def recording_wait_for(
        awaitable: object, timeout: float | None = None
    ) -> object:
        wait_for_calls.append(loop.time())
        return await real_wait_for(awaitable, timeout=timeout)  # type: ignore[arg-type]

    async def structure(text: str) -> ExtractionResult:
        if text == "first":
            started.set()
            await release.wait()
            first_finished_at.append(loop.time())
            return ExtractionResult()
        return ExtractionResult()

    monkeypatch.setattr(pipeline, "structure_text", structure)
    monkeypatch.setattr(pipeline.asyncio, "wait_for", recording_wait_for)

    first = asyncio.create_task(pipeline._structure_with_guard("doc-a", "first"))
    await started.wait()
    second = asyncio.create_task(pipeline._structure_with_guard("doc-b", "second"))
    # Let the second task reach the semaphore and queue behind the first.
    for _ in range(5):
        await asyncio.sleep(0)
    release.set()
    results = await asyncio.gather(first, second)

    assert results[0] is not None
    assert results[1] is not None
    # One wait_for call per structuring run ...
    assert len(wait_for_calls) == 2
    # ... and the second one was only armed after the first run finished:
    # queueing consumed none of the timeout budget.
    assert wait_for_calls[1] >= first_finished_at[0]


def test_semaphore_rebinds_across_event_loops(monkeypatch: pytest.MonkeyPatch) -> None:
    """The module-level semaphore is rebound when the running event loop
    changes (tests run on fresh loops per test): using the pipeline across
    two different loops raises no RuntimeError, and resetting the globals
    to None (the documented test seam) also works."""

    async def fake_structure(_text: str) -> ExtractionResult:
        return ExtractionResult()

    async def run_guard() -> ExtractionResult | None:
        return await pipeline._structure_with_guard("doc-x", "text")

    monkeypatch.setattr(pipeline, "structure_text", fake_structure)

    # Each asyncio.run creates a fresh loop: without rebinding, the second
    # call would raise "bound to a different event loop".
    assert asyncio.run(run_guard()) is not None
    assert asyncio.run(run_guard()) is not None

    # Resetting the globals back to None resets the semaphore (test seam).
    monkeypatch.setattr(pipeline, "_structure_semaphore", None)
    monkeypatch.setattr(pipeline, "_structure_semaphore_loop", None)
    assert asyncio.run(run_guard()) is not None


def test_structure_timeout_constant() -> None:
    """Incident decision (2026-12-15): the per-call structuring timeout is
    300 s, read as a module attribute so tests can monkeypatch it."""
    assert pipeline.STRUCTURE_TIMEOUT_SECONDS == 300.0
