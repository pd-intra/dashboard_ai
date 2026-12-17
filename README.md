# dashboard_ai

[![CI](https://github.com/pd-intra/dashboard_ai/actions/workflows/ci.yml/badge.svg)](https://github.com/pd-intra/dashboard_ai/actions/workflows/ci.yml)

An app that builds dashboards **automatically** from a folder of your documents:

1. **Ingestion** — upload files (PDF, Word, images); the app extracts text, runs OCR on
   scanned documents, and structures the content with an LLM (entities, metrics, tables, facts).
2. **Chat → Dashboard** — chat with a BI agent (LangGraph) that answers from your ingested
   data with source citations and builds interactive dashboards (Recharts widgets) next to
   the chat.

MVP: a single local user, no authentication. Your documents stay on your machine — only the
text sent to the configured LLM endpoint leaves it.

![Home page: upload zone and document library with ingestion statuses](docs/img/home.png)

![Chat: the agent answers with sourced markdown and builds a dashboard next to the conversation](docs/img/dashboard_in_chat.png)

![Document detail: extracted text and LLM extraction (tables, entities)](docs/img/extracted_text.png)

## Stack

| Area | Choice |
|---|---|
| Backend | FastAPI + SQLAlchemy 2.x (async) + SQLite (`data/app.db`) |
| Agent | LangGraph (`StateGraph`, tools, SQLite checkpointer) + SSE streaming |
| Frontend | Next.js (App Router, TypeScript strict) + Tailwind + Recharts |
| LLM (default) | **Basalt** — local OpenAI-compatible endpoint `http://127.0.0.1:8080/v1`, model `Qwen4-35B-A3B`. Ollama and Anthropic are also supported; switch hot from the settings modal in the UI. |
| Embeddings (default) | Ollama `nomic-embed-text` (`http://localhost:11434`) for semantic search; keyword search (FTS5) keeps working when embeddings are unavailable. |

## Prerequisites

- **Python 3.11+** with [uv](https://docs.astral.sh/uv/)
- **Node.js 20+** (npm)
- Optional: [Ollama](https://ollama.com) with `ollama pull nomic-embed-text` (semantic search)
- Optional: a local LLM endpoint — Basalt (default), Ollama, or any OpenAI-compatible server.
  Without one, documents still ingest as text-only (`extracted_text_only`) and chat is unavailable.

## Setup

### Backend

```bash
cd backend
uv sync --extra dev
```

> ⚠️ Always pass `--extra dev`: a plain `uv sync` removes `pytest`, `ruff`, and `mypy`
> from the venv and the test suite will not run.

Optional configuration: copy `backend/.env.example` to `backend/.env` and adjust (host/port,
CORS origins, `DATA_DIR`, max upload size, OCR languages, LLM/embeddings seeding).

### Frontend

```bash
cd frontend
npm install
```

Optional: `frontend/.env` with `NEXT_PUBLIC_API_URL` (defaults to `http://127.0.0.1:8000`).

## Run

Double-click **`run.bat`** at the repository root: it starts the backend (`:8000`) and the
frontend (`:3000`), waits until both answer, then opens the browser. It is idempotent — a
server already answering on its port is not restarted. To stop: close the two console
windows (`dashboard_ai - backend`, `dashboard_ai - frontend`).

Manual equivalent:

```bash
# backend
cd backend
.venv\Scripts\python.exe -m uvicorn app.main:app --host 127.0.0.1 --port 8000 --reload --reload-dir app

# frontend
cd frontend
npm run dev
```

- Web UI: <http://localhost:3000> — API health: <http://127.0.0.1:8000/api/health>
- `run.bat` starts the backend with `--reload` (watching `backend/app/`): backend code
  changes are picked up automatically. The frontend dev server hot-reloads.
- Next.js telemetry opt-out: set `NEXT_TELEMETRY_DISABLED=1` (e.g. as a user environment
  variable) if you prefer to disable anonymous build telemetry.

## Data & storage

All state lives in `data/` at the repository root (gitignored): the SQLite database,
`uploads/` (original files) and `extracted/` (parsed text, chunks, vectors). Override the
location with `DATA_DIR`. `test_data/` holds sample documents for manual testing.

## Tests & quality gates

Backend (from `backend/`):

```bash
.venv\Scripts\python.exe -m pytest            # test suite (LLM calls mocked)
.venv\Scripts\python.exe -m ruff check app    # lint
.venv\Scripts\python.exe -m ruff format --check app
.venv\Scripts\python.exe -m mypy              # strict typing
```

Frontend (from `frontend/`):

```bash
npm test        # vitest run
npm run lint    # eslint
npm run type-check  # next typegen + tsc --noEmit
```

The same gates run in CI on every push to `main` (GitHub Actions, `.github/workflows/ci.yml`).

## Troubleshooting

- **Ports 8000/3000 already in use**: stop the occupying process, or change the uvicorn
  `--host`/`--port` arguments (and the matching line in `run.bat`) for the backend, and
  `npm run dev -- -p 3001` for the frontend — then point `NEXT_PUBLIC_API_URL` at the
  backend's new address.
- **OCR is slow** (~30–40 s per image on CPU with PaddleOCR): expected; parsing is serialized.
- **Document stuck in `extracted_text_only`**: LLM structuring failed — the reason is shown on
  the document. Fix the LLM settings, then use the re-structure (retry) action.
- **Semantic search degraded**: embeddings unavailable (e.g. Ollama not running) — search
  falls back to keyword-only. After changing the embedding config, reindex documents
  (`POST /api/documents/reindex`).

## How this was built

This project follows a spec-driven, AI-orchestrated workflow: every milestone (M0→M5) starts
from a written spec (`docs/specs/`), is implemented by specialized agents (backend, frontend,
tests) under human supervision, and closes only when the full test suite is green and the
milestone's validation criteria pass on a live stack. `docs/roadmap.md` is the phase plan,
`docs/progress.md` the decision and deviation log, `Agent.md` the orchestration rules.

## Documentation

- [docs/specs/01-ingestion.md](docs/specs/01-ingestion.md) — upload, parsing, OCR, structuring, indexing
- [docs/specs/02-chat-dashboards.md](docs/specs/02-chat-dashboards.md) — agent, tools, widget contract, dashboards
- [docs/specs/03-architecture.md](docs/specs/03-architecture.md) — stack, structure, LLM abstraction, API, security
- [docs/roadmap.md](docs/roadmap.md) — phases M0→M5 and validation criteria
- [docs/progress.md](docs/progress.md) — phase status and decisions log

## License

MIT — see [LICENSE](LICENSE).