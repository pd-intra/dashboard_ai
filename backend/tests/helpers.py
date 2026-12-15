"""Test helpers: in-test file generators and database polling utilities.

All binary fixtures are generated in-test (PyMuPDF, python-docx, Pillow) —
no binary files are committed. Polling helpers watch the temporary SQLite
database directly so tests can wait for background pipeline tasks with a
deadline instead of fixed sleeps.
"""

import io
import sqlite3
import time
from collections.abc import Iterable, Sequence
from pathlib import Path
from typing import Any

import docx
import pymupdf
from fastapi.testclient import TestClient
from PIL import Image

# Upper bound for pipeline state polling (real work in tests is sub-second).
POLL_TIMEOUT_S = 10.0
POLL_INTERVAL_S = 0.02


def make_text_pdf(text: str) -> bytes:
    """A one-page PDF with a real text layer (pdfplumber can extract it)."""
    document = pymupdf.open()
    page = document.new_page()
    page.insert_text((72, 72), text)
    data = document.tobytes()
    document.close()
    return data


def make_blank_pdf() -> bytes:
    """A one-page PDF without any text layer (simulates a scanned document)."""
    document = pymupdf.open()
    document.new_page()
    data = document.tobytes()
    document.close()
    return data


def make_corrupt_pdf() -> bytes:
    """Bytes that pass the ``%PDF`` magic-bytes sniff but fail to parse."""
    return b"%PDF-1.7\nthis is not a real PDF structure at all\n"


def make_docx_bytes(
    paragraphs: Sequence[str], table_rows: Sequence[Sequence[str]]
) -> bytes:
    """A ``.docx`` with the given paragraphs and one table."""
    document = docx.Document()
    for text in paragraphs:
        document.add_paragraph(text)
    if table_rows:
        columns = max(len(row) for row in table_rows)
        table = document.add_table(rows=len(table_rows), cols=columns)
        for row_index, row in enumerate(table_rows):
            for column_index, value in enumerate(row):
                table.cell(row_index, column_index).text = value
    buffer = io.BytesIO()
    document.save(buffer)
    return buffer.getvalue()


def make_image_bytes(fmt: str = "PNG") -> bytes:
    """A tiny solid-color image in the given format (``PNG`` or ``JPEG``)."""
    image = Image.new("RGB", (32, 16), "white")
    buffer = io.BytesIO()
    image.save(buffer, format=fmt)
    return buffer.getvalue()


def upload_files(
    client: TestClient,
    files: Iterable[tuple[str, bytes]],
) -> Any:
    """POST the given ``(filename, content)`` pairs to ``/api/documents``."""
    multipart = [
        ("files", (name, data, "application/octet-stream")) for name, data in files
    ]
    return client.post("/api/documents", files=multipart)


def fetch_document(db_path: Path, document_id: str) -> dict[str, Any] | None:
    """Read one document row from the SQLite file, or ``None`` if absent."""
    connection = sqlite3.connect(db_path)
    try:
        connection.row_factory = sqlite3.Row
        row = connection.execute(
            "SELECT * FROM documents WHERE id = ?", (document_id,)
        ).fetchone()
        return dict(row) if row is not None else None
    finally:
        connection.close()


def wait_for_status(
    db_path: Path,
    document_id: str,
    statuses: str | set[str],
    timeout: float = POLL_TIMEOUT_S,
) -> dict[str, Any]:
    """Poll the DB until the document reaches one of ``statuses``.

    Raises ``TimeoutError`` when the deadline passes, so a stuck pipeline
    fails the test loudly instead of hanging the suite.
    """
    allowed = {statuses} if isinstance(statuses, str) else set(statuses)
    deadline = time.monotonic() + timeout
    while True:
        row = fetch_document(db_path, document_id)
        if row is not None and row["status"] in allowed:
            return row
        if time.monotonic() >= deadline:
            raise TimeoutError(
                f"document {document_id} did not reach {sorted(allowed)} "
                f"within {timeout}s (last status: "
                f"{row['status'] if row else 'missing'})"
            )
        time.sleep(POLL_INTERVAL_S)


def fetch_llm_settings_row(db_path: Path) -> dict[str, Any] | None:
    """Read the single ``llm_settings`` row from the SQLite file, or ``None``."""
    connection = sqlite3.connect(db_path)
    try:
        connection.row_factory = sqlite3.Row
        row = connection.execute(
            "SELECT * FROM llm_settings WHERE id = 'default'"
        ).fetchone()
        return dict(row) if row is not None else None
    finally:
        connection.close()


def fetch_extraction_row(db_path: Path, document_id: str) -> dict[str, Any] | None:
    """Read the ``extractions`` row of a document, or ``None`` if absent."""
    connection = sqlite3.connect(db_path)
    try:
        connection.row_factory = sqlite3.Row
        row = connection.execute(
            "SELECT * FROM extractions WHERE document_id = ?", (document_id,)
        ).fetchone()
        return dict(row) if row is not None else None
    finally:
        connection.close()


def seed_document(
    db_path: Path,
    document_id: str,
    status: str,
    created_at: str = "2026-01-01 00:00:00.000000",
    text: str | None = None,
    error: str | None = None,
) -> None:
    """Insert a document row directly (for list/ordering/status-shape tests).

    ``text`` optionally seeds the extracted text (e.g. a document that is
    ``extracted_text_only`` but already has stored text for a restructure
    retry); ``error`` optionally seeds a persisted reason.
    """
    connection = sqlite3.connect(db_path)
    try:
        connection.execute(
            "INSERT INTO documents "
            "(id, filename, size_bytes, file_type, status, error, text, "
            "created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                document_id,
                f"{document_id}.pdf",
                10,
                "pdf",
                status,
                error,
                text,
                created_at,
                created_at,
            ),
        )
        connection.commit()
    finally:
        connection.close()
