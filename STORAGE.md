# Storage, Backups, and Release Packaging

Git stores only source code, tests, scripts, and sanitized starter templates. Instance databases, CLI profiles, tokens, logs, task artifacts, and backups always live outside the repository.

## Instance Directory Layout (Portable Mode)

`AW_CONFIG` points to the instance `config.json` (passed automatically by `npm start -- --dir <path>`). `npm run init` initializes the following subdirectories under the instance root:

- `state/` (`runtime`): service state, locks, and control metadata
- `data/`: canonical `workspace.sqlite`, optional `content.sqlite`, and attachments (`data/attachments/`)
- `logs/`: service logs
- `work/`: task work directories and published output files
- `cache/`: reproducible temporary files and build caches
- `vault/`: project manifests (`.cohavero/project.json`), Markdown charters, Handoffs, and lane memory

Changing path fields inside `config.json` does not migrate existing files. When relocating an existing instance, preserve project UUIDs, entity UUIDs, `localHostId`, messages, `Stop` records, `UNKNOWN` outcomes, and native history provenance. Never bypass path boundary checks with symlinks or junctions.

## Portable Mode vs. Strict Host Policy Mode

- **Portable mode (default):** All storage boundaries are derived strictly from the instance directories configured in `config.json` (`Knowledge = cfg.projects`, `Work = cfg.work`, `Cache = cfg.cache`). `publish_result`, `allocate_work_dir`, and `readDocument` block traversal into `data/`, `state/`, `config.json`, databases, or CLI profiles.
- **Strict mode (optional):** Operators managing dedicated multi-drive hosts can configure `storagePolicyMode: "strict"` together with an external `storagePolicyFile`, a pinned 64-hex `storagePolicySha256`, and a separate `storagePathsFile` (or an adjacent `storage-policy-trust.json` providing `policyPath`, `policySha256`, and `pathsPath`). Strict mode verifies host identity, path separation, and policy integrity and fails closed rather than degrading to portable mode if either file is missing, untrusted, or modified. See [docs/windows-services.md](docs/windows-services.md) for a minimal configuration example.

## Backups and Independent Restore

- `scripts/backup.py` exports a consistent snapshot (canonical SQLite, event bodies, attachments, and optional native sources) with SHA-256 verification receipts.
- `scripts/restore.py` restores a verified archive into a clean target directory using an explicit configuration allowlist, strips live external policy bindings and remote native sources, and marks `restorePendingEnvironmentConfirm: true` so a restored copy never collides with a live production environment.

## Compact Releases and Operations

`scripts/package_compact_release.mjs` packages a clean Git tree, compiled service entrypoints, verified dependencies, and built web assets into a compact release with `release-manifest.json`. Rollbacks switch back to a sealed previous compact generation rather than mutating live files in place.

Neither packaging nor `npm run init` installs background scheduler tasks or switches live services. Optional Windows service installation and handover procedures are documented in [docs/windows-services.md](docs/windows-services.md).
