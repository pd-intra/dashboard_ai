"""Upload acceptance tests (spec 01: upload rules and frozen API contract).

Covers: valid files accepted with status ``pending`` and stored under
``data/uploads/<id>/<sanitized filename>``, explicit rejections (unsupported
extension, oversize, content mismatch), filename sanitization (no escape
from the upload dir) and multi-file uploads.
"""

from pathlib import Path

import pytest
from app.config import settings
from fastapi.testclient import TestClient
from helpers import make_docx_bytes, make_image_bytes, make_text_pdf, upload_files

# Frozen contract: exact JSON keys of a list-item document (spec 03).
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


def test_valid_uploads_are_accepted_with_pending_status(
    client: TestClient, isolated_app: Path
) -> None:
    """One PDF, one .docx and one image are accepted: status pending,
    correct file types, exact contract keys, file stored on disk (spec 01)."""
    response = upload_files(
        client,
        [
            ("report.pdf", make_text_pdf("Quarterly report")),
            ("notes.docx", make_docx_bytes(["Paragraph"], [])),
            ("scan.png", make_image_bytes("PNG")),
        ],
    )

    assert response.status_code == 201
    body = response.json()
    assert set(body) == {"documents", "rejected"}
    assert body["rejected"] == []
    assert len(body["documents"]) == 3

    expected_types = {"report.pdf": "pdf", "notes.docx": "docx", "scan.png": "image"}
    for document in body["documents"]:
        assert set(document) == DOCUMENT_KEYS
        assert document["status"] == "pending"
        assert document["error"] is None
        assert document["file_type"] == expected_types[document["filename"]]
        # File stored under data/uploads/<document_id>/<filename>.
        stored = isolated_app / "uploads" / document["id"] / document["filename"]
        assert stored.is_file(), f"missing stored upload: {stored}"


def test_unsupported_extension_is_rejected_with_explicit_reason(
    client: TestClient,
) -> None:
    """A .txt upload is rejected with an explicit reason; exact rejected shape."""
    response = upload_files(client, [("notes.txt", b"plain text")])

    assert response.status_code == 201
    body = response.json()
    assert body["documents"] == []
    assert len(body["rejected"]) == 1
    rejected = body["rejected"][0]
    assert set(rejected) == {"filename", "reason"}
    assert rejected["filename"] == "notes.txt"
    assert ".txt" in rejected["reason"]
    assert "unsupported" in rejected["reason"]


def test_content_mismatch_is_rejected(client: TestClient) -> None:
    """A .pdf extension with non-PDF content is rejected with a reason."""
    response = upload_files(client, [("fake.pdf", b"definitely not a pdf")])

    body = response.json()
    assert body["documents"] == []
    assert len(body["rejected"]) == 1
    assert body["rejected"][0]["filename"] == "fake.pdf"
    assert "does not match" in body["rejected"][0]["reason"]


def test_oversize_file_is_rejected(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A file above ``max_file_size_mb`` is rejected with an explicit size reason."""
    monkeypatch.setattr(settings, "max_file_size_mb", 1)
    oversized = b"%PDF" + b"0" * (1024 * 1024)
    response = upload_files(client, [("big.pdf", oversized)])

    body = response.json()
    assert body["documents"] == []
    assert len(body["rejected"]) == 1
    assert "size limit" in body["rejected"][0]["reason"]
    assert "1 MB" in body["rejected"][0]["reason"]


def test_path_traversal_filename_is_sanitized(
    client: TestClient, isolated_app: Path
) -> None:
    """A traversal filename is stripped to its basename; nothing escapes
    the document's upload directory."""
    response = upload_files(client, [("../../../evil.pdf", make_text_pdf("x"))])

    assert response.status_code == 201
    document = response.json()["documents"][0]
    assert document["filename"] == "evil.pdf"

    uploads_dir = isolated_app / "uploads"
    stored = uploads_dir / document["id"] / "evil.pdf"
    assert stored.is_file()
    # The sanitized name exists nowhere else in the data dir.
    assert list(isolated_app.rglob("evil.pdf")) == [stored]


def test_nested_path_filename_is_sanitized(
    client: TestClient, isolated_app: Path
) -> None:
    """A folder-drop style nested path keeps only the basename."""
    response = upload_files(client, [("invoices/2026/jan.pdf", make_text_pdf("x"))])

    document = response.json()["documents"][0]
    assert document["filename"] == "jan.pdf"
    assert (isolated_app / "uploads" / document["id"] / "jan.pdf").is_file()


def test_multiple_files_in_one_request(client: TestClient) -> None:
    """Two valid files plus one unsupported file: 2 accepted, 1 rejected."""
    response = upload_files(
        client,
        [
            ("a.pdf", make_text_pdf("a")),
            ("b.docx", make_docx_bytes(["b"], [])),
            ("c.exe", b"MZ\x00\x00"),
        ],
    )

    assert response.status_code == 201
    body = response.json()
    accepted_names = {document["filename"] for document in body["documents"]}
    assert accepted_names == {"a.pdf", "b.docx"}
    assert all(document["status"] == "pending" for document in body["documents"])
    assert len(body["rejected"]) == 1
    assert body["rejected"][0]["filename"] == "c.exe"
