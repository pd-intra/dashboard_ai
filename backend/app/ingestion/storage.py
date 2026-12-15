"""Upload storage layout: ``<data_dir>/uploads/<document_id>/<sanitized_filename>``."""

import re
import shutil
from pathlib import Path

from app.config import settings

# Characters that are unsafe or awkward inside file names.
_UNSAFE_CHARS = re.compile(r'[<>:"/\\|?*\x00-\x1f]')


def sanitize_filename(filename: str) -> str:
    """Return a safe file name for ``filename``.

    Strips any directory components (path traversal protection), replaces
    unsafe characters with ``_`` and falls back to a generic name when
    nothing meaningful remains.
    """
    name = Path(filename.replace("\\", "/")).name
    name = _UNSAFE_CHARS.sub("_", name).strip(". ")
    return name or "document"


def upload_dir(document_id: str) -> Path:
    """Directory holding the uploaded file(s) of one document."""
    return settings.uploads_dir / document_id


def upload_path(document_id: str, filename: str) -> Path:
    """Full path of the stored file for a document."""
    return upload_dir(document_id) / sanitize_filename(filename)


def save_upload(document_id: str, filename: str, data: bytes) -> Path:
    """Write ``data`` to the document's upload directory and return the path."""
    directory = upload_dir(document_id)
    directory.mkdir(parents=True, exist_ok=True)
    path = directory / sanitize_filename(filename)
    path.write_bytes(data)
    return path


def purge_upload(document_id: str) -> None:
    """Remove every stored artifact of a document (delete flow, spec 01)."""
    shutil.rmtree(upload_dir(document_id), ignore_errors=True)
