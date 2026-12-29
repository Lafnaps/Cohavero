# Cohavero repository map

Start with `node scripts/task-context.mjs src/switch-engine.ts` or use a directory or topic such as `quota`.
Look up [canonical helpers](HELPERS-INDEX.md) and review the other N-1 entries on each affected [axis](../quality/surfaces.json).

## Layer order

`src/shared` -> `src/core` -> `src/adapters` -> `src/routes` -> `ui/` -> `scripts/`

These are logical layers. Most source files still live directly under `src/`.
Read left to right from primitives to consumers. Keep runtime dependencies pointed inward and acyclic.

| Layer | Responsibility | Reference to follow |
| --- | --- | --- |
| shared | Browser-safe decisions and wire formats | `src/progress-order.ts` orders ties deterministically |
| core | Workflow, admission, state transitions | `src/lane-action-guards.ts` shares decisions between projection and enforcement |
| adapters | SQLite, filesystem, engines and child processes | `src/workflow/work-row.ts` isolates SQL row conversion |
| routes | Validate requests and invoke guarded operations | `src/manager-chat-control-routes.ts` handles chat controls |
| ui | Render projections, capture intent, localize | `ui/execution-clock.ts` injects a monotonic clock |
| scripts | Development, verification and release entry points | `scripts/test-loader.mjs` isolates CSS handling in Node tests |

## UI runtime boundary

Production `ui/ -> src/` runtime imports and re-exports are confined to these 12 browser-safe modules.
Use explicit type-only imports for other contracts. Keep Node, storage and process dependencies out of browser code.

| Concern | Shared modules |
| --- | --- |
| Models | `src/codex-speed.ts`, `src/effort.ts`, `src/model-catalog-helpers.ts` |
| Lane state | `src/lane-availability.ts`, `src/lane-view.ts`, `src/continuation-notice.ts` |
| Progress | `src/progress-order.ts`, `src/public-progress.ts` |
| Tasks | `src/task-limits.ts`, `src/workspace-summary.ts` |
| Links and localization | `src/document-links.ts`, `src/server-i18n-schema.ts` |

## File budgets

Keep orchestration thin. Extract cohesive policy, adapter or view code before crossing a ceiling.

| Guarded file | LOC ceiling |
| --- | ---: |
| `src/manager.ts` | <= 850 |
| `src/task-disposition.ts` | <= 800 |
| `src/workspace-mail.ts` | <= 500 |
| `src/manager-chat-routes.ts` | <= 600 |
| `ui/use-chat-composer.ts` | <= 280 |
| `ui/split-pane.tsx` | <= 450 |

Growth watch applies per file at >= 900 LOC in production or >= 1500 LOC in tests.
Limit net growth to <= +150 LOC per diff. Check the diff as well as current size.

- UI hotspots include `ui/main.tsx` and `ui/theme.css`.
- Execution hotspots include `src/worker-pool.ts`, `src/sidecar-audit.ts` and `src/session-rotate.ts`.
- Storage hotspots include `src/storage-routing.ts`, `src/storage-quarantine.ts`, `src/storage-usage.ts` and `src/document-reader.ts`.
