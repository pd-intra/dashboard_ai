# Spec 01 — Ingestion (step 1)

## Goal

The user drops one or more documents (or a whole folder); the app extracts text and
structured data usable in dashboards, queryable by the chat agent (spec 02).

## Inputs

- Formats supported at MVP: **PDF**, **Word (`.docx`)**, **images (`.png`, `.jpg`)**.
- Upload: multi-file drag & drop **or full folder selection**.
- Max size per file: 50 MB (configurable); beyond that, rejection with an explicit message.

## Pipeline (per document)

1. **Upload**: file stored in `data/uploads/<document_id>/<filename>`, status `pending`.
2. **Parsing**:
   - PDF → `pdfplumber` (text) with `pypdf` fallback;
   - Word → `python-docx` (paragraphs + tables);
   - images and scanned PDFs (no text layer detected) → OCR **PaddleOCR (PP-OCRv5)**
     (languages `eng+fra`, configurable — ingested documents may be in French).
3. Status `parsing`, then `extracting`.
4. **LLM structuring**: JSON extraction matching the schema:
   - `entities` (named entities), `metrics` (numeric values with unit and context),
     `tables` (headers + rows), `facts` (key statements).
   - Failure (LLM unavailable, timeout, invalid JSON after retry) ⇒ document goes to
     `extracted_text_only`: **non-blocking**, text remains queryable; the failure
     reason is persisted on the document (visible via `error`) and replaced by the
     outcome of the next attempt.
   - Structuring calls are **serialized** (one at a time): simultaneous uploads must
     not contend on a single local model (2026-12-15 incident: concurrent structuring
     calls blew the per-call timeout ⇒ every document landed in `extracted_text_only`).
5. **Indexing**: text chunks (~800 tokens, ~100 overlap) + structured data, stored and
   indexed (see spec 03 §RAG).
6. Status `ready` (or `error` with reason, retryable).

## User-visible states

`pending → parsing → extracting → ready | error | extracted_text_only`

- Document list: name, type, size, date, status.
- Retry: from `error` ⇒ full re-run (parsing + structuring); from
  `extracted_text_only` ⇒ **structuring-only** re-run (extracted text is kept, no
  re-parse; uses the current LLM config). Any other status ⇒ 409.
- Deleting a document ⇒ purge file and derived data.

## Acceptance criteria

- [ ] Upload one PDF, one `.docx` and one image (including a scanned one) → all `ready`.
- [ ] Extracted text viewable per document.
- [ ] Extraction JSON visible (at least `metrics` and `tables`) on a structured document.
- [ ] LLM unavailable during structuring → document still usable in text-only mode.
- [ ] Retry from `extracted_text_only` re-structures with the current LLM config → `ready`.
- [ ] Deleting a document ⇒ no leftover file or derived data.

## OCR decision (M1)

- Engine: **PaddleOCR (PP-OCRv5)** — strong multilingual recognition (including French),
  CPU inference, Windows support, Apache-2.0.
- Vision LLM as complement: rejected for the MVP (YAGNI); revisit only if OCR quality
  proves insufficient on real documents.
