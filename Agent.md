# Agent.md — dashboard_ai

> Entry point. Read this file first, then the specs it references.
> Decisions recorded here only change on explicit request from the user.

## Vision

An app that builds dashboards **automatically** via an AI agent, from a folder of documents
provided by the user. Two steps:

1. **Ingestion** — the user uploads their files (PDF, Word, images); the app extracts
   text and structured data.
2. **Chat → Dashboard** — the user chats with an agent (LangGraph) that queries the
   ingested data and builds interactive dashboards.

MVP: a single local user, no authentication.

## Specs

| File | Contents |
|---|---|
| [docs/specs/01-ingestion.md](docs/specs/01-ingestion.md) | Step 1: upload, parsing, OCR, structuring, indexing |
| [docs/specs/02-chat-dashboards.md](docs/specs/02-chat-dashboards.md) | Step 2: LangGraph agent, tools, widgets, dashboards |
| [docs/specs/03-architecture.md](docs/specs/03-architecture.md) | Stack, structure, LLM abstraction, widget contract, API, security |
| [docs/roadmap.md](docs/roadmap.md) | Phases M0→M5, validation criteria, open questions |
| [docs/references.md](docs/references.md) | Reference apps cloned in `references/`: what to study, what to borrow |

## Stack (decided)

- **Backend**: FastAPI (Python 3.11+) + SQLite/SQLAlchemy
- **Agent**: **LangGraph** (tool-calling loop, SQLite checkpointer, streaming)
- **LLM**: **Basalt** by default (local OpenAI-compatible endpoint `http://127.0.0.1:8080/v1`,
  model `Qwen4-35B-A3B`), **configurable from the chat** (Ollama/OpenAI/Anthropic supported too)
- **Frontend**: Next.js (App Router, TS strict) + Tailwind + Recharts

## Conventions

- **Everything in English**: docs, code, identifiers, comments, UI text, LLM prompts.
- Python: type hints, async I/O, ruff, mypy, pytest — TypeScript: strict.
- No secrets in the repo (`.env.example`); API keys stored server-side only.
- YAGNI: no new dependency without justification.

## Rules for agents

1. Read the relevant spec before acting; **one roadmap phase at a time**, user validation
   before moving to the next.
2. Any decision that changes a spec ⇒ update the spec in the same session.
3. Each phase ends with passing tests, an updated `docs/progress.md`, and a git commit.
4. Doubt about an open question (roadmap §Open questions) ⇒ ask the user instead of
   deciding alone.

## Subagents

Implementation is delegated to three project subagents (defined in `.opencode/agents/`),
one roadmap phase at a time:

| Agent | Edit scope | Role |
|---|---|---|
| `backend-dev` | `backend/**` | FastAPI, SQLAlchemy, LangGraph agent, ingestion, LLM registry |
| `frontend-dev` | `frontend/**` | Next.js App Router, Tailwind, Recharts widgets, SSE client |
| `tests` | test files only | pytest (backend) + Vitest/RTL (frontend); never production code |

Rules:
- Subagents read `Agent.md`, the relevant specs, and `docs/references.md` before acting.
- Architectural inspiration comes from the open-source apps cloned in `references/`
  (gitignored, catalog in `docs/references.md`); specs always take precedence, never copy-paste.
- Only the main agent edits `docs/**` and `Agent.md` (spec changes are user-validated decisions).
- Each phase ends with passing tests (test files are owned by the `tests` subagent).
