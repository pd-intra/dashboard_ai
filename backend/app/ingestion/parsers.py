"""File-format parsers (spec 01 step 2).

All functions are synchronous and CPU-bound: callers must run them in a
worker thread (``asyncio.to_thread``), never on the event loop.
"""

from pathlib import Path


def extract_pdf_text(path: Path) -> str:
    """Extract text from a PDF with pdfplumber, falling back to pypdf.

    Returns an empty string when the PDF has no detectable text layer
    (scanned document); the caller decides whether to rasterize + OCR.
    """
    try:
        return _extract_pdf_with_pdfplumber(path)
    except Exception:
        # pdfplumber failed on a malformed page layout etc.: try pypdf.
        return _extract_pdf_with_pypdf(path)


def _extract_pdf_with_pdfplumber(path: Path) -> str:
    import pdfplumber

    parts: list[str] = []
    with pdfplumber.open(path) as pdf:
        for page in pdf.pages:
            page_text = page.extract_text()
            if page_text:
                parts.append(page_text)
    return "\n".join(parts)


def _extract_pdf_with_pypdf(path: Path) -> str:
    from pypdf import PdfReader

    reader = PdfReader(str(path))
    parts = [(page.extract_text() or "") for page in reader.pages]
    return "\n".join(part for part in parts if part)


def extract_docx_text(path: Path) -> str:
    """Extract text from a Word document: paragraphs followed by tables."""
    from docx import Document as DocxDocument

    doc = DocxDocument(str(path))
    parts = [paragraph.text for paragraph in doc.paragraphs if paragraph.text.strip()]
    for table in doc.tables:
        for row in table.rows:
            cells = [cell.text.strip() for cell in row.cells]
            parts.append(" | ".join(cells))
    return "\n".join(parts)


def rasterize_pdf_pages(path: Path, output_dir: Path, dpi: int = 200) -> list[Path]:
    """Render every page of a PDF to a PNG image (scanned PDFs, spec 01).

    Uses PyMuPDF because pdfplumber cannot render pages; justified by the
    scanned-PDF OCR requirement.
    """
    import pymupdf

    output_dir.mkdir(parents=True, exist_ok=True)
    paths: list[Path] = []
    # PyMuPDF ships partial type hints: open/Matrix are untyped.
    with pymupdf.open(path) as pdf:  # type: ignore[no-untyped-call]
        zoom = dpi / 72.0
        matrix = pymupdf.Matrix(zoom, zoom)  # type: ignore[no-untyped-call]
        for index, page in enumerate(pdf):
            pixmap = page.get_pixmap(matrix=matrix)
            page_path = output_dir / f"page_{index:04d}.png"
            pixmap.save(page_path)
            paths.append(page_path)
    return paths
