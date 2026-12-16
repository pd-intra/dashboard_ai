# Spec 03 — Architecture & stack

## Stack (decided)

| Area | Choice |
|---|---|
| Backend | FastAPI (Python 3.11+), Pydantic v2, async |
| Agent | **LangGraph** (`StateGraph`, `ToolNode`, checkpointer) + LangChain (chat models, tools) |
| App persistence | SQLite via SQLAlchemy 2.x |
| Agent persistence | LangGraph SQLite checkpointer (`AsyncSqliteSaver`) |
| Files | `data/uploads/` + `data/extracted/` (gitignored) |
| Parsing | pdfplumber, python-docx, PaddleOCR (PP-OCRv5) |
| Frontend | Next.js (App Router, TypeScript strict), Tailwind CSS |
| Charts | Recharts |
| Streaming | SSE (`text/event-stream`) fed by LangGraph `astream` |
| Quality | ruff + mypy (Python), ESLint (TS), pytest |

## Target structure

```
dashboard_ai/
├── Agent.md
├── docs/
│   ├── specs/
│   │   ├── 01-ingestion.md
│   │   ├── 02-chat-dashboards.md
│   │   └── 03-architecture.md
│   └── roadmap.md
├── backend/
│   ├── app/
│   │   ├── main.py           # FastAPI app, CORS, router mounting
│   │   ├── config.py         # pydantic-settings (env + runtime overrides)
│   │   ├── db.py             # SQLAlchemy session, SQLite engine
│   │   ├── models.py         # Document, Extraction, LlmSettings, Conversation, Message, Dashboard, Widget
│   │   ├── schemas.py        # Pydantic schemas (API + LLM contracts)
│   │   ├── api/              # routers: uploads, documents, chat (SSE), dashboards, settings
│   │   ├── ingestion/        # parsers (pdf/docx/image), OCR, chunking, LLM structuring
│   │   ├── llm/              # registry.py (runtime config), factory.py (config → chat model)
│   │   ├── agent/            # graph.py (StateGraph), tools.py, state.py, prompts.py
│   │   └── services/         # cross-cutting business logic
│   ├── tests/
│   └── pyproject.toml
├── frontend/
│   ├── app/                  # / (upload + documents), /chat
│   ├── components/           # UploadZone, DocumentList, ChatPanel, DashboardGrid,
│   │                         # WidgetChart, LLMSettingsModal
│   ├── lib/                  # typed API client, SSE, widget types (zod)
│   └── package.json
└── data/                     # uploads + extracted (gitignored)
```

## LLM abstraction (local by default, hot-configurable)

- No hardcoded provider: an `LLMRegistry` holds the current config
  (provider, model, `base_url`, API key), initialized from the environment and modifiable
  via the `settings` API (chat modal). The config is persisted in SQLite (`LlmSettings`)
  so it survives restarts; environment variables seed the registry on first start / when
  no stored config exists.
- `factory.py` builds the LangChain chat model from the registry:
  - `openai` (default) → `ChatOpenAI` (`langchain-openai`); the default config points at the
    local **Basalt** OpenAI-compatible endpoint (`http://127.0.0.1:8080/v1`, model `Qwen4-35B-A3B`);
  - `ollama` → `ChatOllama` (`langchain-ollama`, endpoint `localhost:11434`);
  - `anthropic` → `ChatAnthropic` (`langchain-anthropic`).
  - `init_chat_model` is an acceptable option if the registry config maps onto it.
- The LangGraph graph receives the chat model **on every run** (fetched from the registry,
  never at import time) ⇒ any config change takes effect on the next message.
- Embeddings go through the registry as well: a dedicated **embedding slot** (default
  Ollama `nomic-embed-text` at `http://localhost:11434` — user decision 2026-12-15:
  Basalt exposes no embeddings endpoint), persisted alongside the chat config and
  hot-configurable via the settings API.

## RAG / document search

- MVP: text chunks (spec 01) + structured data JSON queryable by the agent.
- Vector store: **`sqlite-vec`** (decided) — everything stays in SQLite.
- `search_documents` = hybrid search: semantic (`sqlite-vec` KNN) + keyword (SQLite
  FTS5, BM25), merged by reciprocal rank fusion; returns chunks with their source
  (document + position) plus keyword matches from structured extractions
  (entities/metrics/tables/facts).
- Indexing runs at the end of the pipeline for **both** `ready` and
  `extracted_text_only` documents (text stays queryable), plus a startup backfill for
  documents ingested before this step existed; embedding failures never block ingestion
  (keyword search keeps working). Re-chunking + re-embedding is available via
  `POST /api/documents/reindex` (e.g. after an embedding-config change).

## API (MVP surface)

| Endpoint | Method | Role |
|---|---|---|
| `/api/documents` | GET / POST | List / upload (multipart, multi-file or folder) |
| `/api/documents/{id}` | GET / DELETE | Detail (text, extraction) / delete |
| `/api/documents/{id}/retry` | POST | Re-run processing: from `error` (full re-run) or `extracted_text_only` (structuring only, text kept) |
| `/api/chat` | POST (SSE) | Send a message, stream the agent reply |
| `/api/conversations` | GET | List conversations (id, title, timestamps) |
| `/api/conversations/{id}` | GET | Conversation + its messages (restore after refresh) |
| `/api/documents/reindex` | POST | Re-chunk + re-embed all indexable documents (background, 202) |
| `/api/dashboards` | GET / POST | List / create |
| `/api/dashboards/{id}` | PUT / DELETE | Rename + widgets / delete |
| `/api/settings/llm` | GET / PUT | LLM config: chat + embedding slots (keys masked in GET) |

All datetimes on the wire are **UTC, ISO-8601 with a `Z` suffix** (e.g.
`2026-01-15T12:30:00Z`), uniform across every endpoint and identical for freshly
created and reloaded objects (user decision 2026-12-16, M5).

## Security

- No auth at MVP (single local user) — CORS restricted to the frontend origin.
- API keys: server-side only, never returned in clear.
- Uploaded files: size/type validation, sanitized paths, never executed.
