"""OCR engine wrapper: PaddleOCR (PP-OCRv5), loaded once as a lazy singleton.

PaddleOCR 3.x maps a single ``lang`` code to one recognition model:
``"en"`` uses ``en_PP-OCRv5_mobile_rec`` while ``"fr"`` (and other Latin
languages) use the multilingual ``latin_PP-OCRv5_mobile_rec`` model, which
covers English and French in a single pass. There is no combined
``eng+fra`` model upstream, so the configured ``ocr_languages`` setting is
translated to the closest single PaddleOCR language code.

Model download/load on first use is slow by design; the engine is therefore
cached process-wide and never reloaded per file.
"""

import os
import threading
from pathlib import Path
from typing import Any

from app.config import settings

# Normalization of common language codes to PaddleOCR codes.
_LANG_ALIASES = {
    "eng": "en",
    "english": "en",
    "fra": "fr",
    "french": "fr",
    "fre": "fr",
}

_ocr_engine: Any | None = None
_engine_lock = threading.Lock()


def _resolve_paddle_lang(configured: str) -> str:
    """Map the configured ``ocr_languages`` string to a PaddleOCR lang code."""
    tokens = {
        _LANG_ALIASES.get(token.strip().lower(), token.strip().lower())
        for token in configured.split("+")
        if token.strip()
    }
    if tokens == {"en"}:
        return "en"
    # Anything else (notably en+fr) is covered by the multilingual
    # latin PP-OCRv5 recognition model.
    return "fr"


def get_ocr_engine() -> Any:
    """Return the process-wide PaddleOCR engine, creating it on first use."""
    global _ocr_engine
    if _ocr_engine is None:
        with _engine_lock:
            if _ocr_engine is None:
                # paddlepaddle 3.3.x has a oneDNN/PIR regression that breaks
                # every CPU inference run (PaddlePaddle#77340). PaddleX
                # defaults its CPU run mode to "mkldnn"; forcing the plain
                # "paddle" run mode keeps PP-OCRv5 working. The flag is read
                # at import time, so it must be set before importing
                # paddleocr (imported lazily below). An explicit user value
                # in the environment wins.
                os.environ.setdefault("PADDLE_PDX_ENABLE_MKLDNN_BYDEFAULT", "false")
                # PaddleX defaults to 10 intra-op threads; with several
                # documents OCRed concurrently that oversubscribes the CPU
                # and starves the uvicorn event loop. A small fixed pool
                # keeps inference and the API responsive.
                os.environ.setdefault("PADDLE_PDX_CPU_NUM_THREADS", "4")

                from paddleocr import PaddleOCR

                _ocr_engine = PaddleOCR(
                    lang=_resolve_paddle_lang(settings.ocr_languages),
                    ocr_version="PP-OCRv5",
                    # Single-user local app: skip auxiliary models for speed.
                    use_doc_orientation_classify=False,
                    use_doc_unwarping=False,
                    use_textline_orientation=False,
                )
    return _ocr_engine


def ocr_image(path: Path) -> str:
    """Run OCR on one image file and return the recognized text, page by line."""
    engine = get_ocr_engine()
    lines: list[str] = []
    for result in engine.predict(str(path)):
        rec_texts = result.get("rec_texts") if hasattr(result, "get") else None
        if rec_texts is None:
            rec_texts = getattr(result, "rec_texts", [])
        lines.extend(str(text) for text in rec_texts)
    return "\n".join(lines)
