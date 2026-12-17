# Optional Windows Services and Compact Releases

By default, Cohavero runs in the foreground via `npm start`. Background service registration is never performed by `npm run init`, `npm start`, or `npm run build`.

If you want to run Cohavero as persistent supervised background tasks on Windows 10/11 (Tier 1), use the optional packaging and installation scripts described below.

## Compact Releases

`scripts/package_compact_release.mjs` builds a self-contained generation directory containing:

- compiled service entrypoints (`manager`, `web`, `storage-backup`, `codex-native-write`),
- explicit runtime scripts classified in `RELEASE_REGISTRY`,
- built UI assets (`dist/`),
- verified production dependencies,
- `release-manifest.json` with SHA-256 checksums for every packaged file.

Every script in `scripts/` must be explicitly categorized in `RELEASE_REGISTRY` (`serviceScriptEntrypoints`, `serviceRuntimeSources`, or `devExcludedScripts`); unknown or missing files cause packaging to fail closed.

## Supervised Execution and Maintenance

- `scripts/Install-Workspace.ps1` installs a verified compact generation into an instance root and registers optional Windows Task Scheduler tasks.
- `scripts/guardian.py` supervises `manager` and `web` with explicit lockfiles and graceful shutdown handling.
- `scripts/Invoke-ManagerHandover.ps1` performs an explicit, quiesced generation switch: it waits for active turns and backups to finish (never killing an in-flight turn), freezes scheduling, switches the generation pointer atomically, and resumes.
- `scripts/Start-WorkspaceMaintenance.ps1` / `scripts/Invoke-WorkspaceMaintenance.ps1` run periodic maintenance tasks headless via `conhost.exe --headless` so console windows do not steal desktop focus.
- `scripts/Emergency-Run.ps1` provides an emergency terminal launch path strictly when the web service is stopped (never concurrently with `web`/`manager`).

## External Strict Storage Policy (Advanced)

In standard open-source deployments, Cohavero operates in **portable mode**: all paths stay inside the instance directory configured in `config.json`.

Multi-host or enterprise operators who want pinned per-host volume routing and strict path validation must configure both a policy file and a separate host paths file (either directly in `config.json` or via an adjacent `storage-policy-trust.json` trust record):

- `storagePolicyMode: "strict"`
- `storagePolicyFile: "<absolute-path-to-storage-policy.json>"`
- `storagePolicySha256: "<64-hex-sha256-of-storage-policy.json>"` (required in strict mode unless supplied by `storage-policy-trust.json`)
- `storagePathsFile: "<absolute-path-to-storage-paths.json>"` (must be a distinct file from `storagePolicyFile`, unless supplied as `pathsPath` in `storage-policy-trust.json`)

Minimal sanitized example (`config.json` excerpt):

```json
{
  "storagePolicyMode": "strict",
  "storagePolicyFile": "C:\\Cohavero\\policy\\storage-policy.json",
  "storagePolicySha256": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  "storagePathsFile": "C:\\Cohavero\\policy\\storage-paths.json"
}
```

Corresponding `storage-paths.json` (must match the host's physical hostname, place `Work`, `Cache`, `Runtime`, and an existing regular `Helper` file strictly inside `Root`, and keep `Knowledge` and `Archives` distinct; place `Archives` on a separate physical volume when `requireSeparateArchivesVolume: true` is set in `storage-policy.json`):

```json
{
  "Version": 1,
  "Directive": "STORAGE-POLICY-V1",
  "HostName": "WORKSTATION-01",
  "Knowledge": "C:\\Cohavero\\Vault\\Projects",
  "Root": "C:\\Cohavero\\Data",
  "Work": "C:\\Cohavero\\Data\\Work",
  "Cache": "C:\\Cohavero\\Data\\Cache",
  "Runtime": "C:\\Cohavero\\Data\\State",
  "Archives": "C:\\Cohavero\\Archives",
  "Helper": "C:\\Cohavero\\Data\\Helpers\\storage-helper.ps1"
}
```

Matching `storage-policy.json` (whose SHA-256 digest is pinned via `storagePolicySha256` or `storage-policy-trust.json`):

```json
{
  "version": 1,
  "directive": "STORAGE-POLICY-V1",
  "requireSeparateArchivesVolume": false,
  "hosts": {
    "WORKSTATION-01": {
      "knowledge": "C:\\Cohavero\\Vault\\Projects",
      "root": "C:\\Cohavero\\Data",
      "work": "C:\\Cohavero\\Data\\Work",
      "cache": "C:\\Cohavero\\Data\\Cache",
      "runtime": "C:\\Cohavero\\Data\\State",
      "archives": "C:\\Cohavero\\Archives",
      "helper": "C:\\Cohavero\\Data\\Helpers\\storage-helper.ps1"
    }
  }
}
```

In `strict` mode, Cohavero verifies the pinned policy SHA-256, separate paths file, and physical host identity before admitting path or agent operations and fails closed rather than silently falling back to `portable` mode if the policy or paths file is missing or tampered with.
