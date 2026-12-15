# References — architectural inspiration

Recognized open-source **applications** cloned (shallow + sparse, `references/`, gitignored, ~150 MB total)
as architectural references. They are inspiration, **not** a code source.

## Rules

1. **Specs win**: `Agent.md` and `docs/specs/*` always take precedence over any reference.
2. **Adapt, never copy-paste**: borrow structures, layering, naming, and error-handling patterns;
   rewrite for our stack (FastAPI + SQLAlchemy 2.x async + SQLite, LangGraph, SSE, Pydantic v2,
   Next.js App Router, Tailwind, Recharts, TS strict).
3. **Study before designing**: read 2–3 key files of the relevant repo before creating a new module.
4. `references/` is gitignored and never imported by project code.
5. Star counts are approximate (Dec 2026).

## Catalog

| Repo | Upstream | Local path (sparse) | Used by |
|---|---|---|---|
| open-webui | github.com/open-webui/open-webui (~150k★) | `references/open-webui` (`backend/`, `test/`) | `backend-dev` |
| khoj | github.com/khoj-ai/khoj (~32k★) | `references/khoj` | `backend-dev`, `tests` |
| gpt-researcher | github.com/assafelovic/gpt-researcher (~20k★) | `references/gpt-researcher` (`backend/`, `frontend/`) | `backend-dev`, `frontend-dev` |
| rag-web-ui | github.com/rag-web-ui/rag-web-ui (~3k★) | `references/rag-web-ui` | `frontend-dev`, `tests` |
| lobe-chat | github.com/lobehub/lobehub (~50k★) | `references/lobe-chat` (`src/`) | `frontend-dev`, `tests` |

### open-webui — self-hosted AI platform, Ollama-first (FastAPI backend)

Study:
- `backend/open_webui/main.py` — FastAPI app assembly (mounting, middleware, lifespan)
- `backend/open_webui/config.py` + `env.py` — configuration and env handling patterns
- `backend/open_webui/routers/` — one module per domain (`chats.py`, `files.py`, `knowledge.py`, `retrieval.py`, `configs.py`…)
- `backend/open_webui/models/` — SQLAlchemy models organization
- `backend/open_webui/retrieval/` — RAG retrieval pipeline (vector + keyword)
- `backend/open_webui/utils/` — shared utilities

Do not borrow: Svelte frontend, auth/multi-user machinery, WebSocket (we use SSE).
Note: this repo has **no pytest suite** (root `test/` holds fixtures only; e2e is Playwright) — not a test reference.

### khoj — FastAPI + RAG "second brain" (document ingestion)

Study:
- `src/khoj/main.py` + `src/khoj/configure.py` — app wiring and settings
- `src/khoj/routers/` — API routers per feature (`api.py`, `api_chat.py`, `api_content.py`…)
- `src/khoj/processor/` — content pipeline (`embeddings.py`, `content/`, `conversation/`, `image/`) → our ingestion stages
- `src/khoj/search_type/` — search strategies (hybrid search)
- `tests/` + `pytest.ini` + `tests/conftest.py` + `tests/helpers.py` — **main pytest reference**
  (~25 `test_*.py` modules covering ingestion, search, agents, conversations)

### gpt-researcher — FastAPI + LangGraph + Next.js research agent (closest full-stack match)

Study:
- `backend/run_server.py` + `backend/server/app.py` — FastAPI entrypoint, CORS, static serving
- `backend/server/websocket_manager.py` + `backend/server/server_utils.py` — streaming progress to client
  (they use WebSocket; **adapt the pattern to our SSE**)
- `backend/chat/` + `backend/memory/` — agent chat and conversation memory
- `langgraph.json` (repo root) — LangGraph app declaration
- `frontend/nextjs/app/` — App Router route groups; `components/`, `hooks/`, `lib/`, `config/`,
  `tailwind.config.ts`, zod usage — app wiring

Do not borrow: WebSocket transport, research-domain logic.
Note: this repo has **no pytest suite** — not a test reference.

### rag-web-ui — Next.js 14 + Tailwind + shadcn chat/RAG app (closest stack match)

Study:
- `backend/app/` — clean FastAPI layering: `main.py`, `api/`, `core/`, `db/`, `models/`, `schemas/`,
  `services/`, `startup/` (+ `alembic/` migrations) — a direct template for our `backend/app/` split
- `backend/tests/` — minimal pytest example (layout only)
- `frontend/src/app/` — App Router pages (`dashboard/`, `login/`, `register/`);
  `frontend/src/components/`, `frontend/src/lib/` — document management + chat UI closest to our M1/M3 UX
- `frontend/jest.config.ts` + `frontend/jest.setup.ts` — React Testing Library setup
  (they use **Jest**; adapt to Vitest)

Do not borrow: MySQL/ChromaDB/MinIO (we use SQLite), JWT auth (MVP has none).

### lobe-chat (lobehub) — large-scale Next.js chat app

Local sparse checkout: `src/` only. Current architecture is a hybrid (Next.js shell + React Router SPA),
so study **organization patterns**, not stack choices:
- `vitest.config.mts` (repo root) + colocated `src/utils/*.test.ts` and `src/utils/__tests__/*.test.ts`
  — **Vitest reference**
- `src/features/`, `src/components/`, `src/hooks/`, `src/services/`, `src/store/` — feature-based organization
- TS strictness, naming conventions

Do not borrow: zustand/tRPC/Drizzle, SPA routing, i18n machinery. Their root `AGENTS.md` is for **their**
repo only — ignore it.

## Not cloned — use official docs via webfetch when needed

- Recharts chart patterns: https://recharts.org (widget charts)
- Vitest: https://vitest.dev — React Testing Library: https://testing-library.com/docs/react-testing-library/intro/
- LangGraph (StateGraph, checkpointer, `astream`): https://langchain-ai.github.io/langgraph/
- FastAPI (SSE, dependencies, lifespan): https://fastapi.tiangolo.com
