# Progress — dashboard_ai

Phase tracking. One phase at a time; user validation before the next.

| Phase | Status | Notes |
|---|---|---|
| **M0** — Scaffold | ✅ validated (user, 2026-12-15) | FastAPI backend + Next.js frontend running; `/api/health`; home page shows API status |
| **M1** — Ingestion | ✅ validated (user green-lit M2 start, 2026-12-15) | Upload (files/folder), parsing PDF/Word, OCR PaddleOCR, statuses, list, delete, retry; pytest 27/27 + Vitest 107/107; live integration 18/18 |
| **M2** — LLM & config | ✅ validated (user, 2026-12-15) | `LLMRegistry` (SQLite-persisted, **Basalt default** per user decision) + LangChain factory + `/api/settings/llm` + ingestion step 4 (LLM structuring, non-blocking) + `LLMSettingsModal` (home-page access; chat wiring in M3); pytest 96/96 + Vitest 171/171 (after the text-only incident fix below); roadmap criteria validated live; 7/7 real ESG PDFs re-run to `ready` post-fix |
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

## M2 validation evidence (2026-12-15)

- **Roadmap criteria on live stack** (orchestrator run; isolated backend on `:8010` with a fresh temp `DATA_DIR`, real Basalt at `127.0.0.1:8080/v1` — user's `:8000` backend and repo `data/` untouched):
  - *Default LLM (Basalt) active on fresh install*: `GET /api/settings/llm` on a fresh DB → `{"provider":"openai","model":"Qwen4-35B-A3B","base_url":"http://127.0.0.1:8080/v1","api_key_masked":null}`; upload → `pending → parsing → extracting → ready` with real `Qwen4-35B-A3B` structuring: 6 entities, 2 metrics (Revenue 4 810.55 EUR, budget 120 000 EUR), 5 facts, `tables: []` (docx has none), text preserved.
  - *Model change effective hot* (no restarts; registry reads config per call): PUT dead `base_url` → next upload ends `extracted_text_only` in ~9 s (connection refused, non-blocking, text kept, `error` stays null, logged as `OpenAIConnectionError`) → PUT Basalt back → next upload `ready` again (~48 s).
  - Masking verified on the wire: real keys never present in any response body (`••••` + last-4 format); PUT `api_key: null` keeps the existing key; malformed PUT bodies rejected 422.
  - Context: an earlier live run with Ollama `qwen3.5:9b` hit the 120 s structuring timeout (6.6 GB cold model load) and fell back to `extracted_text_only` — which incidentally validated the non-blocking path live and triggered the user's Basalt-default decision (see log below).
- **Frontend**: fresh `next dev` (spare port `:3010`, killed after) → home page HTTP 200 with the settings gear (`aria-label="LLM settings"`) in SSR HTML; modal, API client, and extraction rendering covered by the Vitest/RTL suite. (User's own `:3000` dev server was down during validation.)
- **Quality gates** (re-run by orchestrator on the final tree): backend pytest **82/82** (~2.8 s; deterministic ×3 per tests agent) + ruff + mypy strict (20 files) clean; frontend Vitest **165/165** ×3 + `tsc --noEmit` + ESLint clean.
- Live-validation stack (port 8010, temp dirs) shut down and removed afterwards.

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
- 2026-12-15 (M2): User said "Start M2" ⇒ treated as M1 validation (evidence above stands); M2 started.
- 2026-12-15 (M2, user-approved): LLM config persisted in SQLite (`LlmSettings` model); env vars seed the registry on first start / when no stored config exists. Spec 03 updated in the same session.
- 2026-12-15 (M2): `LLMSettingsModal` ships in M2 with a home-page access point (`/chat` only lands in M3); spec 02 chat-header wiring happens in M3.
- 2026-12-15 (M2, user decision): default LLM changed from Ollama to **Basalt** (local OpenAI-compatible `http://127.0.0.1:8080/v1`, model `Qwen4-35B-A3B`). Trigger: the live check with Ollama `qwen3.5:9b` exceeded the 120 s structuring timeout (6.6 GB model load) and fell back to `extracted_text_only` — which incidentally validated the non-blocking path live. Agent.md / spec 03 / roadmap updated in the same session. M2 roadmap criterion reworded: "default LLM (Basalt) active on fresh install" instead of "Ollama default".
- 2026-12-15 (M2, open flag → user): a document landing in `extracted_text_only` after a temporary LLM outage has **no re-structuring path** — spec 01 only permits `/retry` from `error`. Options for M3/M5: allow retry from `extracted_text_only`, or add a dedicated re-structure action. Deferred to user decision. → **Resolved 2026-12-15**: user chose to extend `/retry` to `extracted_text_only` (structuring-only resume) as part of the text-only incident fix (log below).
- 2026-12-15 (M2, factory): openai branch passes a documented placeholder credential (`"not-required"`) when no API key is configured — the OpenAI client raises `OpenAIError` at construction without one (verified via Context7), and the Basalt default needs no auth. Real keys take precedence; trade-off: a key-less config against an auth-requiring endpoint now fails at request time (401) instead of construction.
- Notes for M5: `uv sync` without `--extra dev` removes mypy/pytest/ruff from the venv (README should document `uv sync --extra dev`); the "LLM settings saved." notice persists until the modal is reopened again (auto-dismiss not specced); shared LLM helpers could live in `frontend/test/fixtures.ts` (currently duplicated per test file — permission-gated during M2).
- 2026-12-15 (M2 fix, user-reported incident): all 7 `test_data` ESG PDFs landed in `extracted_text_only`. Orchestrator diagnosis: parsing fine (38k–369k chars stored, `error` null, `extractions` empty); LLM structuring failed for every document. Repros: isolated structuring of the smallest doc took **107 s** vs the **120 s** budget; a 3-concurrent repro pushed that same doc **past 120 s (timeout)**. The 7 uploads arrived simultaneously ⇒ structuring calls ran concurrently (parsing is serialized, structuring was not) contending on the single local Basalt model. Exact per-doc reasons unrecoverable (log-only, backend stopped since).
- 2026-12-15 (M2 fix, user decision « les deux + re-run »): (1) robustify structuring — serialize LLM structuring (`asyncio.Semaphore(1)`, timeout timer starts **after** acquisition), `STRUCTURE_TIMEOUT_SECONDS` 120 → 300, persist the fallback reason in `document.error` (deviation from the M2 « error reserved for retryable errors » note: it now doubles as the informational reason for `extracted_text_only`, cleared on success); (2) `/retry` accepts `extracted_text_only` → structuring-only resume (text kept; null/empty text ⇒ full re-run), resolving the open flag above; specs 01/03 updated in the same session; (3) frontend: re-structure action + warning-styled reason for `extracted_text_only`; (4) after tests green: live re-run of the 7 documents on the user's stack.
- 2026-12-15 (M2 fix, live re-run — incident CLOSED): all 7 `test_data` documents retried via the new structuring-only `/retry` path on the user's stack (backend :8000, Basalt) → **7/7 `ready`** in ~9.5 min serialized (22:21→22:31), `error` cleared everywhere; extraction persisted per doc: entities 14–65, metrics 24–102, tables 2–24, facts 19–46 (e.g. SASOL: 65 entities / 24 metrics / 46 facts; sample metric « Msenge Emoyeni Wind Farm capacity, 69 MW »). Quality gates post-fix: backend pytest 96/96 (deterministic ×4), ruff + mypy strict clean; frontend Vitest 171/171 (×3), `tsc --noEmit` + ESLint clean. `test_data/` (~50 MB user sample PDFs) stays **untracked/uncommitted** — the `.gitignore` addition was permission-denied for the orchestrator; the one-liner was handed to the user to add themselves.
- 2026-12-15 (M2 → user): user validated M2 (« Je valide ») after the incident-fix re-run; M3 **not started yet** — explicitly deferred by user instruction. Backend left running on :8000 for the user's own UI check.