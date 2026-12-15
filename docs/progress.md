# Progress — dashboard_ai

Phase tracking. One phase at a time; user validation before the next.

| Phase | Status | Notes |
|---|---|---|
| **M0** — Scaffold | ✅ validated (user, 2026-12-15) | FastAPI backend + Next.js frontend running; `/api/health`; home page shows API status |
| **M1** — Ingestion | done — awaiting user validation | Upload (files/folder), parsing PDF/Word, OCR PaddleOCR, statuses, list, delete, retry; pytest 27/27 + Vitest 107/107; live integration 18/18 |
| **M2** — LLM & config | not started | |
| **M3** — LangGraph chat/RAG | not started | |
| **M4** — Dashboards | not started | |
| **M5** — Polish | not started | |

## M0 validation evidence (2026-12-15)

- Backend: `uvicorn app.main:app` on `127.0.0.1:8000` → `GET /api/health` = 200 `{"status":"ok"}`, CORS allows `http://localhost:3000`.
- Frontend: `npm run dev` on `localhost:3000` → home page renders "Dashboard AI" + API status component (loading/online/offline).
- Tests: `backend/tests` — 3/3 green (health payload, CORS allow frontend origin, CORS reject unknown origin).
- Lint/types: ruff, mypy (strict), ESLint, `tsc --noEmit` — all clean.

## M1 validation evidence (2026-12-15)

- **Roadmap criterion on live stack** (orchestrator run): `report.pdf`, `scanned.pdf`, `summary.docx`, `receipt.png`, `photo.jpg` uploaded in one POST → all `ready`, extracted text visible per document; OCR correctly reads "Amount due: 4,810.55 EUR" on the scanned PDF; unsupported `.txt` rejected with explicit reason; delete purges disk + DB (404 after); `extraction` null as expected in M1; frontend serves upload zone + document list + detail modal.
- Backend developer live E2E: 27/27 checks (upload/rejections, pipeline statuses, retry, delete purge, health/CORS intact); 5 docs → ready in ~107 s (OCR included).
- Backend pytest: **27/27 green** (~1.7 s, deterministic ×3; OCR/process-pool stubbed, real parsers on in-test fixtures; repo-root `data/` never touched).
- Frontend Vitest/RTL: **107/107 green** (7 files, stable ×3).
- Quality: ruff + mypy strict (backend), ESLint + `tsc --noEmit` (frontend) — all clean.

## Scope split (spec 01 pipeline vs. phases)

- **M1 delivers steps 1–3 + 6**: upload (files/folder, 50 MB limit, type validation, sanitized paths), parsing (pdfplumber/pypdf, python-docx, PaddleOCR PP-OCRv5 eng+fra incl. scanned PDFs), statuses, list, delete, retry.
- **Step 4 (LLM structuring → `extracting`/`extracted_text_only`) lands in M2** with the LLM registry.
- **Step 5 (chunking + indexing) lands in M3** with `sqlite-vec`.
- The full 6-value status enum exists since M1 per spec.

## Deviations & decisions log

- 2026-12-15: Repository bootstrapped (`git init`); initial commit = docs, `.opencode/`, `.gitignore`, `Agent.md`.
- 2026-12-15: Git identity configured repo-locally: `p-dumas <p-dumas@outlook.fr>` (user-provided).
- 2026-12-15: Port 8000 was held by an unrelated project (`leboncoin` `lbc-agent ui`, a parent/child supervisor tree). User approved killing the whole tree; dashboard_ai backend now owns 8000.
- 2026-12-15: zod deferred to M3/M4 (widget contract + SSE payloads); M0 uses a minimal manual shape check in `lib/api.ts`. → Superseded in M1: zod added (see below).
- Note for M1: add `pytest-asyncio` + `asyncio_mode = "auto"` when async endpoint tests are needed; starlette/httpx deprecation warning to be resolved (pin or migrate) at that point. → Done in M1 (pytest-asyncio added); aiosqlite teardown DeprecationWarning remains (library-side, harmless).
- Note for M5: document Next.js telemetry opt-out (`NEXT_TELEMETRY_DISABLED=1`).
- 2026-12-15 (M1, backend): PaddleOCR workaround for the paddlepaddle 3.3.x CPU regression (PaddlePaddle#77340): `PADDLE_PDX_ENABLE_MKLDNN_BYDEFAULT=false` + `PADDLE_PDX_CPU_NUM_THREADS=4` set via `os.environ.setdefault` before the lazy import. Cost: OCR is the slow path (~30–40 s/image). Remove the workaround when upstream ships a fix.
- 2026-12-15 (M1, backend): CPU-bound extraction moved from `asyncio.to_thread` to a dedicated `ProcessPoolExecutor` (spawn, 1 worker — Paddle holds the GIL during native inference; measured 27.7 s event-loop starvation). Pool shut down on app lifespan shutdown. Worker count can be raised later if needed.
- 2026-12-15 (M1, frontend): `frontend/hooks/` added (`useDocuments`) — not listed in spec 03 structure; lobe-chat organization pattern.
- 2026-12-15 (M1, frontend): zod added as runtime dependency (spec 03 `lib/` already anticipated it for widget types); `@types/node` upgraded ^20 → ^24 (Vitest 5 peer deps); `vitest.config.mts` per Next.js 16 bundled guide.
- Notes for M5 polish: `DocumentDetailModal` does not trap focus; `useDocuments` polling reads a ref before React commits (tests assert scheduled intervals to stay deterministic).
- M1 validation fixtures lived outside the repo (temp dir); repo `data/` cleaned after validation.