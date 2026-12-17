# Cohavero i18n Canonical Glossary (`en` / `ru` / `ar` / `zh-CN`)

Canonical UI language: **`en`**. Additional UI locales: **`ru`**, **`ar`** (RTL layout, Western digits `0-9` via `ar-u-nu-latn`), and **`zh-CN`** (Simplified Chinese).

All UI catalogs (`ui/i18n/locales/{en,ru,ar,zh-CN}/*.ts`, `ui/i18n/server-locales/*.ts`, and `ui/i18n/help-locales/*.ts`) must follow the unified terminology below. Technical identifiers (`RUN`, `Codex`, `Claude`, `Gemini`, model/profile names, filesystem paths, and error codes) are never translated and must be isolated as LTR fragments when rendered in RTL (`ar`) layouts.

| Concept / Critical Distinction | Canonical `en` Term | Localization Notes (`en`, `ru`, `ar`, `zh-CN`) |
|---|---|---|
| Project | Project | Top-level workspace container in the sidebar and project overview. |
| Entity | Entity | Persistent role/agent identity within a project. |
| Lane | Lane | Execution track bound to an entity or conversation. |
| Charter | Charter | Role definition and boundaries for an entity. |
| Chat / Conversation | Chat | Interactive conversation thread in the web UI. |
| **Task (owner goal)** | **Task** | Must stay distinct from delegated **Assignment** across all 4 locales. |
| **Assignment (delegated Work)** | **Assignment** | Delegated work item between lanes; must not use the same term as **Task**. |
| **Stop (hard stop lane/project)** | **Stop** | Explicit hard stop on a lane or project; distinct from **Paused**. |
| **Paused (held by owner / manual)** | **Paused** | Held state awaiting owner resumption; distinct from active **Stop** action. |
| **Resume (clear pause/stop)** | **Resume** | Lifts a pause or stop without forcing automatic mode. |
| **Continue one step (manual single step)** | **Continue one step** | Explicit single-step manual continuation; must not imply auto-continue. |
| **Result unconfirmed (UNKNOWN/noReplay)** | **Result unconfirmed** | Uncertain outcome requiring reconciliation; distinct from **Not accepted**. |
| **Not accepted (confirmed refusal)** | **Not accepted** | Server confirmed the action was rejected and safe to decide again. |
| Reconcile history | Reconcile history | Verify web chat state against native session history. |
| Confirm & unlock input | Confirm and unlock input | Explicit owner confirmation that unlocks sending without auto-retry. |
| Split view | Split view | Side-by-side dual-chat layout. |
| Progress (side panel) | Progress | Intermediate steps, tool events, and execution feed. |
| Tasks (side panel) | Tasks | Structured owner goals, plan steps, and published files. |
| Details / Inspector (side panel, no "Right") | Details | Avoid directional words ("Right"/"Left") so RTL (`ar`) stays accurate. |
| Quota | Quota | Account rate-limit and usage windows. |
| Engine / Model / Account (Profile) | Engine / Model / Account | Keep the three concepts distinct; isolate profile IDs in LTR in `ar`. |
| External terminal | Terminal (RUN) | Keep `(RUN)` untranslated and isolated as LTR in `ar`. |
| Send now (steer/interrupt) | Now | Immediate delivery into or interrupting the active turn. |
| Send after current step (queue) | After step | Queued delivery after the current turn finishes. |
| Queued | Queued | Waiting in the delivery or dispatch queue. |
| Running | Running | Actively executing a turn. |
| Waiting for you | Waiting for you | Blocked on an owner reply, decision, or confirmation. |
| Waiting for colleagues | Waiting for colleagues | Waiting on delegated assignments from other lanes. |
| Needs check | Needs check | Requires owner verification or reconciliation. |
| Scroll to bottom / Jump to latest | Scroll to bottom / Latest | Jump controls for message and progress feeds. |
| Update UI | Update UI | Prompt to reload when a newer frontend build is served. |
| Settings | Settings | Chat and workspace configuration. |
| Help | Help | Built-in documentation and troubleshooting reference. |
| Archive | Archive | Archived chats and historical transcript libraries. |
| Search | Search | Full-text history and quick-switch search. |
| Auto (browser language) | Auto (browser) | Automatic locale detection from browser preferences. |
