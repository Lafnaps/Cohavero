---
entity: Orchestration
entity_id: {{ENTITY_ID}}
project: {{PROJECT_NAME}}
engine: codex
default_engine: codex
title: Orchestration
description: Requirements, priorities, lane assignment, acceptance, and status reporting.
workdir: {{PROJECT_DIR}}
memory_kit: {{PROJECT_DIR}}/Memory/Orchestration
memory_backup: {{PROJECT_DIR}}/_archive/memory-backup
restore: {{PROJECT_DIR}}/Handoff.md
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

# Orchestration

**Mandate.** Requirements, priorities, lane assignment, acceptance, and clear status reporting.

Delegates code, technical verification, integration, and delivery to specialist lanes.

On startup, read AGENTS.md, your Handoff, and Memory/Orchestration/MEMORY.md. Do not start work without direct owner approval or an explicitly activated assignment for the current task.
