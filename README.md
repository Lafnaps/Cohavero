# Cohavero

Cohavero is a local-first web workspace for coordinating multiple AI coding agent lanes (Codex, Claude, and Gemini) with durable SQLite conversation history, explicit `Stop` and `UNKNOWN` safety invariants, inter-lane work routing, and a multilingual web UI (`en`, `ru`, `ar` RTL, `zh-CN`).

All conversations, project charters, memory files, attachments, and credentials stay on your machine outside this repository.

## Key Features

- **Multi-lane web workspace:** Organize projects and specialist lanes (`Orchestration`, `Backend`, `Frontend`, `Storage`, `Release`, or your own roles), each backed by plain Markdown charters and memory files.
- **Durable history and reconciliation:** Canonical SQLite storage (`node:sqlite`) paired with native CLI session history readers, ETag/304 conditional caching, and explicit history reconciliation.
- **Safety-first execution control:** Manual mode by default. `Stop` takes priority over queued or scheduled work, operations with `UNKNOWN` outcomes are never replayed blindly, and one lane never mutates another lane's session, profile, or working directory.
- **Multi-engine support:** Works with Codex CLI (`codex`), Claude Code (`claude`), and Google Antigravity / Gemini CLI (`agy`), plus OpenAI-compatible local model servers. The UI also boots cleanly with zero CLIs installed so you can inspect the workspace and configure providers at your own pace.
- **Native multilingual UI:** English by default, with lazy-loaded Russian, Arabic (RTL with Western digits), and Simplified Chinese UI/help/server message catalogs. Switching languages updates the UI in place with zero API refetches.

## Requirements

- **Node.js `>= 24.22.0`** (uses built-in `node:sqlite`)
- **Git**
- **Python 3.14+** (optional for running the UI; required for backup/restore scripts and SQLite storage closure tests)
- **Provider CLIs (optional at startup):** Install and sign in to `codex`, `claude`, and/or `agy` whenever you are ready to run live agent turns. Cohavero ships with zero accounts, API keys, tokens, or bundled profiles.

### Platform Support

| Tier | Platform | Status |
|---|---|---|
| **Tier 1** | Windows 10 / 11 (x64) | Primary verified release target (init, launcher, UI, Playwright, backup/restore, optional Task Scheduler services) |
| **Tier 2** | Linux / macOS | Experimental (`npm run init`, `npm start`, UI, and core SQLite runtime are cross-platform; Windows-only service scripts live separately under `docs/windows-services.md`) |

## Quick Start (5 Minutes)

```bash
git clone https://github.com/Lafnaps/Cohavero.git
cd Cohavero
npm ci
npm run build
npm run init
npm start
```

Open **http://127.0.0.1:47830** in your browser.

To place the instance data in a custom directory (or run multiple isolated instances on custom ports):

```bash
npm run init -- --dir /path/to/my-instance --port 47830 --manager-port 47831
npm start -- --dir /path/to/my-instance
```

On Windows PowerShell 7, `scripts/Init-CohaveroInstance.ps1` is also available as a thin wrapper around `scripts/init-instance.mjs`.

Press **Ctrl+C** in the terminal to perform an ordered graceful shutdown (`web` first, then `manager`).

## What `npm run init` Creates

`npm run init` requires a fresh empty directory (it refuses non-empty targets and symlinks so existing data can never be overwritten) and creates:

- `config.json`: full portable instance configuration (`testMode: false`, `host: "127.0.0.1"`)
- `data/workspace.sqlite`: empty canonical SQLite database with distinct personal and starter project UUIDs
- `state/`, `logs/`, `work/`, `cache/`: runtime state, logs, task artifacts, and temporary cache
- `vault/Starter/`: starter project manifest (`.cohavero/project.json`), Markdown charters (`Entities/*.md`), Handoff, task board, and memory folders (plain Markdown/JSON; no third-party note app required)
- `database-bootstrap.json` and `initialization.json`: bootstrap verification receipts

### Starter Roles

| Lane | Responsibility |
|---|---|
| `Orchestration` | Requirements, priorities, lane assignment, acceptance, and status reporting |
| `Backend` | Application services, APIs, runtime integration, and backend verification |
| `Frontend` | User interface, navigation, accessibility, and browser verification |
| `Storage` | Data models, migrations, archives, and integrity verification |
| `Release` | Builds, packaging, backups, and release verification |

## Configuring Providers

### Codex and Claude

1. Install `codex` and/or `claude` and sign in using the provider's own CLI login flow.
2. Cohavero discovers CLI profiles under `userRoot` (your home directory by default) without copying credentials.
3. If an executable is not on your `PATH`, pass `--codex <path>` or `--claude <path>` to `npm run init` (or edit `config.json` while Cohavero is stopped).

### Google Gemini (`agy`)

`--gemini` sets only the `agy` executable path. To enable a Gemini profile, stop Cohavero, add `gemini` and `geminiProfiles` to `config.json`, and restart:

```json
{
  "gemini": "C:/Tools/agy/agy.exe",
  "geminiProfiles": [
    {
      "id": ".gemini",
      "path": "C:/CohaveroProfiles/gemini",
      "appDataDir": "cohavero-gemini",
      "model": "MODEL_ID_FROM_AGY_MODELS",
      "effort": "EFFORT_FROM_AGY_MODELS"
    }
  ]
}
```

- `path` must be a real directory (not a symlink or junction).
- `appDataDir` is the child directory name under `path` (native sessions live in `path/appDataDir/conversations`).
- Sign in with the same flags runtime uses: `agy --gemini-dir <path> --app-data-dir <appDataDir>`, and use real model/effort IDs reported by `agy models`.

### Optional Owner Reply Language

By default, entity bootstrap prompts use neutral English (`Reply in the owner language.`). To hint a preferred reply language for agent turns (independent of the UI language selector), pass `--owner-language ru` (or any BCP-47 tag / language name) during `npm run init` or set `"ownerLanguage"` in `config.json`.

## Context for workers and audits

Global and project rules can opt in with `applyToWorkers: true`. The default is off.
The manager filters these rules by engine and project policy, then includes up to
4,000 characters in global and project order. Lane rules stay with the lane.
Permanent lanes also receive up to 2,000 characters from `KB/INDEX.md` when present.

Each item in `start_workers`, a single `start_worker` request and `start_audit` can
select `skills` (up to 8 names) and `kbRefs` (up to 5 Markdown paths relative to `KB/`).
For example, `{"skills":["review"],"kbRefs":["design/overview.md"]}` selects one
skill and one note. Skill bodies share a 12,288-byte limit. Notes share a 16,384-byte
limit. Read-only companion files from `references/` and `scripts/` are staged outside
the checkout and included as text, with a separate 16,384-byte limit. Linked files,
restricted filenames, secret-like values and oversized selections stop delivery.
Worker reports can end with `## Learned Pitfalls` and up to three short bullets.
These notes appear in the worker result and the parent notification.

## Running Codex workers in WSL 2

On Windows, add the names of trusted distributions to `workerPool.allowedWslDistros`
in the host configuration. The list starts empty. Set `workerPool.wslCodexPath` to
the absolute Linux executable path if it differs from `/usr/local/bin/codex`.
Tools preserves both host settings when you save the pool.

Each distribution needs Bash, Python 3, a working Codex installation with its
matching helpers (including `codex-code-mode-host` for models that use it), and
the default drive mounts under `/mnt`. Use a trusted Linux account. Each run
stages a private copy of the selected profile's authentication file and removes
it before verification. The CLI runs with the requested workspace sandbox.
Verification runs as the distribution user in a separate Bash process with its
own temporary directory. Only use trusted verification commands.

Set `wslDistro` on `start_workers` to select the default distribution for the
batch. Individual items and `start_worker` can set their own distribution.
Automatic selection then considers only Codex profiles. Windows still creates
the worktree, checks the allowed paths before and after verification, and
commits the result. Use `$TMPDIR` for Linux build outputs.

A worktree item with a `verifyCommand` can set `verifyTimeoutSeconds` from 30
through 900. The default is 300 seconds. The worker timeout caps this value on
both Windows and Linux.

## Optional ephemeral storage

In strict mode, set `ephemeralScratch` on the host in the storage policy and
`EphemeralScratch` in the paths document to the same dedicated absolute directory.
Keep it separate from every permanent storage role. Update the policy digest when
changing a pinned policy. An available volume needs 20 GiB free by default.
The manager recreates the directory as needed and falls back to Cache if the volume
is unavailable. See `driftReport.ephemeralScratch` in `GET /api/hygiene/status`.

Turn temp files, scratch, audits and worker worktrees can use this directory. To
keep worker files in Cache, turn off `workerPool.useEphemeralScratch` in Tools.
This setting defaults to true. Work, archives, runtime state and backups stay on
their configured volumes. Startup and periodic maintenance retire missing records
and remove only managed, idle scratch directories older than 24 hours.

## Verification and Development

```bash
npm run typecheck      # TypeScript check
npm run build          # Typecheck + Vite production UI build
npm run test:starter   # Isolated starter bootstrap + 4-locale bundle graph check
npm test               # Full isolated unit & integration test suite
npm run check:public   # Public repository hygiene gate (zero private data / dashes / secrets)
```

For storage layout, backups, compact releases, and optional Windows background services, see [STORAGE.md](STORAGE.md), [docs/windows-services.md](docs/windows-services.md), [SECURITY.md](SECURITY.md), and [CONTRIBUTING.md](CONTRIBUTING.md).

## License

Licensed under the [Apache License 2.0](LICENSE). Copyright 2026 Lafnaps.
