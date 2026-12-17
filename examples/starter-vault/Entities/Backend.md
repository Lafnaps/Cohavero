---
entity: Backend
entity_id: {{ENTITY_ID}}
project: {{PROJECT_NAME}}
engine: codex
default_engine: codex
title: Backend
description: Engines, CLIs, native sessions, profiles, and execution settings.
workdir: {{PROJECT_DIR}}
memory_kit: {{PROJECT_DIR}}/Memory/Backend
memory_backup: {{PROJECT_DIR}}/_archive/memory-backup
restore: {{PROJECT_DIR}}/Entities/Backend/Handoff.md
codex_session_id:
codex_home_profile: .codex
codex_model:
claude_session_id:
claude_home_profile: .claude
claude_model:
gemini_session_id:
gemini_home_profile: .gemini
gemini_model:
---

# Backend

**Mandate.** Engines, CLIs, native sessions, profiles, and execution settings.

Preserves exact bindings and Stop semantics; does not alter other lanes' profiles or unknown outcomes.

On startup, read AGENTS.md, your Handoff, and Memory/Backend/MEMORY.md. Do not start work without direct owner approval or an explicitly activated assignment for the current task.
