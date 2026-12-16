# Spec 02 — Chat & dashboards (step 2)

## Goal

The user chats with an agent that queries the ingested documents and **builds
dashboards**: interactive charts generated on demand, displayed side by side with the chat.

## Agent (LangGraph)

- `StateGraph` (Python):
  - `agent` node: chat model call with `bind_tools([...])`;
  - `tools` node: `ToolNode` (parallel execution + error handling);
  - conditional edge `should_continue`: `tool_calls` → `tools` → `agent`, otherwise `END`.
  - The `create_react_agent` prebuilt is acceptable as a starting point if it covers the need.
- **Checkpointer**: `AsyncSqliteSaver` (`langgraph.checkpoint.sqlite.aio`), keyed by
  `thread_id` = conversation id ⇒ persistence, resume after refresh.
- **Streaming**: `astream` (`messages` mode for LLM tokens, `updates`/`custom` modes for
  tool events and widget specs) relayed to the frontend as **SSE**.
- **System prompt**: written in English; the agent replies in the language of the user's
  latest message (default English). Role: BI agent. Rules: widget contract (§ below),
  "answer from ingested documents and cite sources".

## Tools

| Tool | Role |
|---|---|
| `search_documents(query)` | RAG search + structured data across ingested documents |
| `list_documents()` | List available documents (name, date, status) |
| `create_dashboard(title, widgets)` | Create (or replace) a dashboard with a list of widgets |
| `update_dashboard(dashboard_id, widgets)` | Update an existing dashboard |
| `remove_widget(dashboard_id, widget_id)` | Remove a widget |

Dashboards are **scoped to the conversation** that created them (`thread_id`):
the dashboard tools tie every write to the current conversation (and only see
their own conversation's dashboards), the SSE `dashboard` events carry the
`conversation_id`, and the `/chat` dashboard panel lists only the selected
conversation's dashboards ("New chat" starts an empty panel). Dashboards
created before this scoping (no conversation) are never shown again.

## Widget contract (critical)

The agent **never** renders HTML/JS: it emits JSON specs validated by the backend
(Pydantic) then the frontend (zod). Type whitelist: `bar | line | pie | area | kpi | table`.

```json
{
  "type": "bar",
  "title": "Sales per month",
  "data": [{ "label": "Jan", "value": 120 }],
  "config": { "xKey": "label", "yKey": "value", "color": "#2563eb", "unit": "€" }
}
```

- A dashboard = ordered widget list + simple grid layout.
- Invalid widget ⇒ visible error on the frontend, no crash; the agent receives the
  failure reason as a tool result and can correct it.
- Charts need magnitudes: a `pie` — and likewise `bar|line|area` — with no
  numeric value on the resolved `yKey` renders an isolated error card
  "Invalid widget: no numeric values for \"<yKey>\"." (never a crash, never a
  blank chart).
- A `pie` ignores `config.color`: slices use the built-in palette (one color
  per data row). `config.color` applies to single-series charts only
  (`bar`, `line`, `area`).

## Frontend rendering

- **Message rendering (M3bis)**: assistant messages render as **markdown**
  (`react-markdown` + `remark-gfm` + `remark-breaks`: paragraphs, lists, bold/italic,
  inline code, fenced code blocks, tables, blockquotes, links; a single newline inside
  a paragraph becomes `<br>` — chat-style line breaks, user decision 2026-12-16).
  User messages stay plain text.
  Safety: raw HTML in model output is **never rendered** (no `rehype-raw`); links
  open in a new tab with `rel="noopener noreferrer"`. The system prompt instructs
  the agent to format answers in markdown.
- `/chat` page: `ChatPanel` (streamed messages, tool-call state) + `DashboardGrid`.
- `bar|line|pie|area` → Recharts charts; `kpi` → value card; `table` → table.
- MVP interactions: tooltips, legend, responsive. (Click-to-drill: out of MVP scope.)
- Dashboard management: rename, delete, reload on startup (SQLite persistence).

## LLM configuration (from the chat)

- `LLMSettingsModal` accessible from the chat: provider (`ollama` default / `openai` /
  `anthropic`), model, base URL (Ollama endpoint), API key.
- Stored server-side in the `LLMRegistry` (spec 03), **hot-reloaded**: the next message
  uses the new config.
- Keys never returned in clear by the API (masked display).

## Acceptance criteria

- [ ] "Build me a sales dashboard" from ingested invoices → ≥ 2 interactive charts rendered.
- [ ] Refresh → conversation and dashboards restored (checkpointer + persistence).
- [ ] Ollama → OpenAI switch from the modal → next reply uses the new provider.
- [ ] Question about an ingested document → answer grounded in content, source cited.
- [ ] Invalid widget → graceful error, agent corrects or apologizes, no crash.
