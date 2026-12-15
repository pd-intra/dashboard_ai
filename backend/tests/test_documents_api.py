"""List / detail / delete endpoint tests (spec 01: document states, purge
on delete; spec 03: frozen API contract shapes)."""

from pathlib import Path

from app.schemas import DocumentStatus
from fastapi.testclient import TestClient
from helpers import (
    make_text_pdf,
    seed_document,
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
DETAIL_KEYS = DOCUMENT_KEYS | {"text", "extraction"}


def test_list_empty_shape(client: TestClient) -> None:
    """GET /api/documents on an empty store returns {"documents": []}."""
    response = client.get("/api/documents")

    assert response.status_code == 200
    body = response.json()
    assert set(body) == {"documents"}
    assert body["documents"] == []


def test_list_orders_newest_first(client: TestClient) -> None:
    """The list is ordered by created_at descending (newest upload first)."""
    first = upload_files(client, [("first.pdf", make_text_pdf("1"))])
    second = upload_files(client, [("second.pdf", make_text_pdf("2"))])
    first_id = first.json()["documents"][0]["id"]
    second_id = second.json()["documents"][0]["id"]

    body = client.get("/api/documents").json()
    ids = [document["id"] for document in body["documents"]]
    assert ids == [second_id, first_id]
    created = [document["created_at"] for document in body["documents"]]
    assert created[0] >= created[1]


def test_list_includes_all_statuses(client: TestClient, isolated_app: Path) -> None:
    """Every status value appears in the list (spec 01 user-visible states)."""
    db_path = isolated_app / "app.db"
    for status in DocumentStatus:
        seed_document(db_path, f"seeded-{status.value}", status.value)

    body = client.get("/api/documents").json()
    listed = {document["status"] for document in body["documents"]}
    assert listed == {status.value for status in DocumentStatus}
    for document in body["documents"]:
        assert set(document) == DOCUMENT_KEYS


def test_detail_unknown_id_is_404(client: TestClient) -> None:
    """GET /api/documents/{unknown} returns 404 with the frozen detail."""
    response = client.get("/api/documents/does-not-exist")

    assert response.status_code == 404
    assert response.json() == {"detail": "document not found"}


def test_detail_text_null_while_processing(
    client: TestClient,
    isolated_app: Path,
    gated_extraction,
) -> None:
    """While a document is still processing, text and extraction are null."""
    db_path = isolated_app / "app.db"
    response = upload_files(client, [("gated.pdf", make_text_pdf("x"))])
    document_id = response.json()["documents"][0]["id"]
    try:
        wait_for_status(db_path, document_id, "parsing")
        detail = client.get(f"/api/documents/{document_id}").json()
        assert detail["status"] == "parsing"
        assert detail["text"] is None
        assert detail["extraction"] is None
        assert set(detail) == DETAIL_KEYS
    finally:
        gated_extraction.set()
    wait_for_status(db_path, document_id, "ready")


def test_detail_text_present_when_ready(client: TestClient, isolated_app: Path) -> None:
    """A ready document exposes its full extracted text."""
    db_path = isolated_app / "app.db"
    response = upload_files(client, [("report.pdf", make_text_pdf("Visible text"))])
    document_id = response.json()["documents"][0]["id"]

    wait_for_status(db_path, document_id, "ready")
    detail = client.get(f"/api/documents/{document_id}").json()
    assert set(detail) == DETAIL_KEYS
    assert detail["status"] == "ready"
    assert "Visible text" in detail["text"]


def test_delete_purges_file_and_row(client: TestClient, isolated_app: Path) -> None:
    """DELETE returns 204, purges the upload dir from disk and the DB row;
    detail is 404 afterwards (spec 01: deleting purges file and data)."""
    db_path = isolated_app / "app.db"
    response = upload_files(client, [("report.pdf", make_text_pdf("x"))])
    document_id = response.json()["documents"][0]["id"]
    wait_for_status(db_path, document_id, "ready")

    upload_dir = isolated_app / "uploads" / document_id
    assert upload_dir.is_dir()

    deleted = client.delete(f"/api/documents/{document_id}")
    assert deleted.status_code == 204
    assert deleted.content == b""

    assert not upload_dir.exists()
    assert client.get(f"/api/documents/{document_id}").status_code == 404
    assert client.get("/api/documents").json()["documents"] == []


def test_delete_unknown_id_is_404(client: TestClient) -> None:
    """DELETE on an unknown document id returns 404 with the frozen detail."""
    response = client.delete("/api/documents/does-not-exist")

    assert response.status_code == 404
    assert response.json() == {"detail": "document not found"}
