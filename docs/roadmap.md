# Roadmap — dashboard_ai

Rule: **one phase at a time**; user validation before moving to the next.
Each phase ends with passing tests.

| Phase | Deliverable | Validation criteria |
|---|---|---|
| **M0** — Scaffold | FastAPI backend + Next.js frontend running, healthcheck, `docs/` tree in place | `uvicorn` and `npm run dev` OK; home page shows API status |
| **M1** — Ingestion | Upload (files/folder), parsing, OCR, statuses, list, delete (spec 01) | One file of each type uploaded → status `ready`, text visible |
| **M2** — LLM & config | `LLMRegistry` + LangChain factory + `settings` API + modal in chat (spec 03) | Model change effective hot; default LLM (Basalt) active on fresh install |
| **M3** — LangGraph chat/RAG | `StateGraph` + SQLite checkpointer + SSE + `search_documents` / `list_documents` tools (spec 02) | Question about an ingested document → grounded answer; conversation restored after refresh |
| **M3bis** — Chat markdown | Markdown rendering of assistant messages (safe subset, no raw HTML) + prompt nudge | Assistant reply with markdown (lists/bold/code/tables) renders formatted; raw HTML never executes |
| **M4** — Dashboards | Dashboard tools → widget contract → Recharts rendering + persistence (spec 02) | "Build me a sales dashboard" → ≥ 2 interactive charts, restored after refresh |
| **M5** — Polish | Error handling, retries, tests, README, `.env.example` | Full journey without crash; `pytest` green |

## Decided

- System prompt & UI language: **English** (agent replies mirror the user's language).
- Default LLM (user decision, 2026-12-15, supersedes "Ollama by default"): **Basalt** —
  local OpenAI-compatible endpoint (`http://127.0.0.1:8080/v1`, model `Qwen4-35B-A3B`);
  Ollama remains a supported provider, configurable from the chat.
- OCR engine (M1): **PaddleOCR (PP-OCRv5)** — languages `eng+fra` (configurable);
  CPU inference, Windows support, Apache-2.0. Alternative considered: docTR (torch-based,
  heavier). Vision LLM complement rejected for MVP (YAGNI).
- Vector store (M3): **`sqlite-vec`** — everything stays in SQLite.
- Dashboard layout (M4): **simple stacked grid** for MVP; drag & drop out of scope.

## Open questions

None — all decided (see above). If a new question arises during a phase, ask the user
before deciding; do not decide alone.
