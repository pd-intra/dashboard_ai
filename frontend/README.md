# dashboard_ai — frontend

The web UI of dashboard_ai: upload and inspect ingested documents, chat with the
BI agent, and view the dashboards it builds. Next.js (App Router) + TypeScript
(strict) + Tailwind + Recharts, tested with Vitest + Testing Library.

Project overview, prerequisites, setup and how to run (double-click `run.bat`
at the repository root, or `npm run dev` here): see the
[root README](../README.md).

## Scripts

| Command | Purpose |
|---|---|
| `npm run dev` | Dev server on <http://localhost:3000> (hot reload) |
| `npm run build` / `npm start` | Production build / serve |
| `npm test` | Vitest run (`vitest run --passWithNoTests`) |
| `npm run test:watch` | Vitest watch mode |
| `npm run lint` | ESLint (eslint-config-next) |
| `npx tsc --noEmit` | TypeScript strict check |

## Layout

| Path | Contents |
|---|---|
| `app/` | App Router pages: `/` (documents home + upload) and `/chat` |
| `components/` | UI components (`UploadZone`, `DocumentList`, `ChatPanel`, `DashboardGrid`, `WidgetChart`, `LLMSettingsModal`, …) |
| `hooks/` | State hooks (`useDocuments`, `useChat`, `useDashboards`, `useFocusTrap`) |
| `lib/` | Typed API client, SSE reader, zod-validated wire contracts (`types.ts`, `chatTypes.ts`, `widgets.ts`) |
| `test/` | Shared test setup (`setup.ts`) and fixture factories (`fixtures.ts`) |

## Conventions

- TypeScript strict; every payload crossing the wire is validated with zod in
  `lib/` before it reaches the UI.
- Tailwind for styling (no component library); everything in English.
- Colocated `*.test.ts(x)` files next to the code they test; shared fixtures
  live in `test/fixtures.ts`.
- Widget/dashboard wire contract: [docs/specs/02-chat-dashboards.md](../docs/specs/02-chat-dashboards.md);
  API surface and architecture: [docs/specs/03-architecture.md](../docs/specs/03-architecture.md);
  phase plan: [docs/roadmap.md](../docs/roadmap.md).