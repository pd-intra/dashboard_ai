# Progress — dashboard_ai

Phase tracking. One phase at a time; user validation before the next.

| Phase | Status | Notes |
|---|---|---|
| **M0** — Scaffold | done — awaiting user validation | FastAPI backend + Next.js frontend running; `/api/health` OK; home page shows API status; pytest 3/3 green |
| **M1** — Ingestion | not started | |
| **M2** — LLM & config | not started | |
| **M3** — LangGraph chat/RAG | not started | |
| **M4** — Dashboards | not started | |
| **M5** — Polish | not started | |

## M0 validation evidence (2026-12-15)

- Backend: `uvicorn app.main:app` on `127.0.0.1:8000` → `GET /api/health` = 200 `{"status":"ok"}`, CORS allows `http://localhost:3000`.
- Frontend: `npm run dev` on `localhost:3000` → home page renders "Dashboard AI" + API status component (loading/online/offline).
- Tests: `backend/tests` — 3/3 green (health payload, CORS allow frontend origin, CORS reject unknown origin).
- Lint/types: ruff, mypy (strict), ESLint, `tsc --noEmit` — all clean.

## Deviations & decisions log

- 2026-12-15: Repository bootstrapped (`git init`); initial commit = docs, `.opencode/`, `.gitignore`, `Agent.md`.
- 2026-12-15: Git identity configured repo-locally: `p-dumas <p-dumas@outlook.fr>` (user-provided).
- 2026-12-15: Port 8000 was held by an unrelated project (`leboncoin` `lbc-agent ui`, a parent/child supervisor tree). User approved killing the whole tree; dashboard_ai backend now owns 8000.
- 2026-12-15: zod deferred to M3/M4 (widget contract + SSE payloads); M0 uses a minimal manual shape check in `lib/api.ts`.
- Note for M1: add `pytest-asyncio` + `asyncio_mode = "auto"` when async endpoint tests are needed; starlette/httpx deprecation warning to be resolved (pin or migrate) at that point.
- Note for M5: document Next.js telemetry opt-out (`NEXT_TELEMETRY_DISABLED=1`).