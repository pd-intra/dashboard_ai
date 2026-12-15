"""Pipeline status-machine tests (spec 01: pending -> parsing -> ready | error,
retry from error).

Extraction runs through the real lightweight parsers (PyMuPDF/python-docx
fixtures generated in-test, pdfplumber, Pillow); only OCR, the process pool
and the LLM structuring are stubbed (see ``conftest.fast_pipeline`` /
``gated_extraction`` / ``fake_structuring_llm``). Background-task completion
is observed by polling the temporary database with a deadline — no fixed
sleeps. LLM-failure status transitions are covered in ``test_pipeline_llm``.
"""

import threading
from pathlib import Path

import app.ingestion.pipeline as pipeline
import pytest
from conftest import CANNED_EXTRACTION, CANNED_OCR_TEXT, GATED_EXTRACTION_TEXT
from fastapi.testclient import TestClient
from helpers import (
    make_blank_pdf,
    make_corrupt_pdf,
    make_docx_bytes,
    make_image_bytes,
    make_text_pdf,
    upload_files,
    wait_for_status,
)

DOCUMENT_KEYS = {
    "id",
    "filename",
    "size_bytes",
    "file_type",
    "status",
    "error",
    "created_at",
    "updated_at",
}


def test_happy_path_goes_pending_parsing_ready(
    client: TestClient,
    isolated_app: Path,
    gated_extraction: threading.Event,
) -> None:
    """Upload returns pending; extraction is observable mid-flight; the
    document reaches ready with the extracted text and the canned LLM
    extraction payload (spec 01 states + step 4)."""
    db_path = isolated_app / "app.db"
    response = upload_files(client, [("gated.pdf", make_text_pdf("hello"))])
    assert response.status_code == 201
    document_id = response.json()["documents"][0]["id"]
    assert response.json()["documents"][0]["status"] == "pending"

    wait_for_status(db_path, document_id, "parsing")
    # While parsing: status visible, text still null, extraction null (M1).
    detail = client.get(f"/api/documents/{document_id}").json()
    assert detail["status"] == "parsing"
    assert detail["text"] is None
    assert detail["extraction"] is None

    gated_extraction.set()
    row = wait_for_status(db_path, document_id, "ready")
    assert row["status"] == "ready"
    assert row["error"] is None

    detail = client.get(f"/api/documents/{document_id}").json()
    assert detail["status"] == "ready"
    assert detail["text"] == GATED_EXTRACTION_TEXT
    # M2: the successful structuring step wrote the frozen extraction payload.
    assert detail["extraction"] == CANNED_EXTRACTION


def test_pdf_text_uses_real_parser(client: TestClient, isolated_app: Path) -> None:
    """A text PDF is parsed with the real parser: extracted text is visible."""
    db_path = isolated_app / "app.db"
    response = upload_files(
        client, [("report.pdf", make_text_pdf("Hello ingestion world"))]
    )
    document_id = response.json()["documents"][0]["id"]

    wait_for_status(db_path, document_id, "ready")
    text = client.get(f"/api/documents/{document_id}").json()["text"]
    assert "Hello ingestion world" in text


def test_docx_extracts_paragraphs_and_tables(
    client: TestClient, isolated_app: Path
) -> None:
    """A .docx yields its paragraphs and table rows (spec 01: paragraphs+tables)."""
    db_path = isolated_app / "app.db"
    response = upload_files(
        client,
        [
            (
                "notes.docx",
                make_docx_bytes(
                    ["First paragraph", "Second paragraph"],
                    [["Revenue", "42"], ["Region", "North"]],
                ),
            )
        ],
    )
    document_id = response.json()["documents"][0]["id"]

    wait_for_status(db_path, document_id, "ready")
    text = client.get(f"/api/documents/{document_id}").json()["text"]
    assert "First paragraph" in text
    assert "Second paragraph" in text
    assert "Revenue | 42" in text
    assert "Region | North" in text


def test_image_goes_through_ocr(client: TestClient, isolated_app: Path) -> None:
    """An uploaded image is OCR'd (stubbed engine) and becomes ready."""
    db_path = isolated_app / "app.db"
    response = upload_files(client, [("photo.jpg", make_image_bytes("JPEG"))])
    document_id = response.json()["documents"][0]["id"]

    wait_for_status(db_path, document_id, "ready")
    detail = client.get(f"/api/documents/{document_id}").json()
    assert detail["file_type"] == "image"
    assert detail["text"] == CANNED_OCR_TEXT


def test_scanned_pdf_falls_back_to_ocr(client: TestClient, isolated_app: Path) -> None:
    """A PDF without a text layer is rasterized and OCR'd (stubbed engine)."""
    db_path = isolated_app / "app.db"
    response = upload_files(client, [("scan.pdf", make_blank_pdf())])
    document_id = response.json()["documents"][0]["id"]

    wait_for_status(db_path, document_id, "ready")
    detail = client.get(f"/api/documents/{document_id}").json()
    assert detail["file_type"] == "pdf"
    assert detail["text"] == CANNED_OCR_TEXT


def test_corrupt_pdf_ends_in_error_with_reason(
    client: TestClient, isolated_app: Path
) -> None:
    """Unparseable bytes pass the upload sniff but fail parsing: status
    error with a stored reason, text remains null (spec 01 step 6)."""
    db_path = isolated_app / "app.db"
    response = upload_files(client, [("corrupt.pdf", make_corrupt_pdf())])
    document_id = response.json()["documents"][0]["id"]

    row = wait_for_status(db_path, document_id, "error")
    assert row["status"] == "error"
    assert isinstance(row["error"], str) and row["error"]
    detail = client.get(f"/api/documents/{document_id}").json()
    assert detail["text"] is None
    assert detail["error"] == row["error"]


def test_retry_from_error_reprocesses_to_ready(
    client: TestClient,
    isolated_app: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Retry on an errored document returns pending and reprocesses it."""
    db_path = isolated_app / "app.db"
    response = upload_files(client, [("corrupt.pdf", make_corrupt_pdf())])
    document_id = response.json()["documents"][0]["id"]
    wait_for_status(db_path, document_id, "error")

    # Make the retry succeed deterministically with fast fake extraction.
    monkeypatch.setattr(
        pipeline, "_extract_sync", lambda path, file_type: "REPROCESSED TEXT"
    )

    retry = client.post(f"/api/documents/{document_id}/retry")
    assert retry.status_code == 200
    body = retry.json()
    assert set(body) == DOCUMENT_KEYS
    assert body["status"] == "pending"
    assert body["error"] is None

    wait_for_status(db_path, document_id, "ready")
    detail = client.get(f"/api/documents/{document_id}").json()
    assert detail["text"] == "REPROCESSED TEXT"


def test_retry_from_ready_is_conflict(client: TestClient, isolated_app: Path) -> None:
    """Retry is only allowed from error: a ready document gets 409."""
    db_path = isolated_app / "app.db"
    response = upload_files(client, [("report.pdf", make_text_pdf("x"))])
    document_id = response.json()["documents"][0]["id"]
    wait_for_status(db_path, document_id, "ready")

    retry = client.post(f"/api/documents/{document_id}/retry")
    assert retry.status_code == 409
    assert "error" in retry.json()["detail"]


def test_retry_unknown_id_is_404(client: TestClient) -> None:
    """Retrying an unknown document id returns 404 with the frozen detail."""
    retry = client.post("/api/documents/does-not-exist/retry")
    assert retry.status_code == 404
    assert retry.json() == {"detail": "document not found"}
