# Cohavero engineering standard

## Before changing or auditing code

- Read [CONTRIBUTING.md](CONTRIBUTING.md) and [docs/REPO-MAP.md](docs/REPO-MAP.md) for boundaries and file budgets.
- Run `node scripts/task-context.mjs <file-or-topic>` and consult [docs/HELPERS-INDEX.md](docs/HELPERS-INDEX.md) before adding a helper.
- Check every sibling in [quality/surfaces.json](quality/surfaces.json). Trace required policies to their tests and explain any coverage gaps.
- Stay within allowedPaths. Rule of Two - if >= 2 modules need a shared primitive outside allowedPaths, return
  `NEEDS_SHARED_HELPER: <name> - <reason>` instead of copying it.
- 1 PR = 1 type. Choose feature/fix OR refactoring/dedup OR performance. Never mix them.

## Hard limits

- Never weaken Stop, UNKNOWN, noReplay, CAS revision checks or protected paths. Recheck guards at mutation time.
- No new `any` or `as any`. No raw `execSync` or `spawn` bypassing `src/process-lifecycle.ts`.
- No direct `localStorage` in `ui/`. Use `browserStorage` from `ui/local-store.ts`.
- No raw Unicode chevron glyphs (U+2303 or U+2304). Use shared controls.
- Add regression tests. Never weaken existing assertions or use `.skip` in new tests.
- Classify every file under `scripts/` in `scripts/package_compact_release.mjs` and update its registry tests.

## Local verification

Run the affected tests and these checks from the repo root on Node 24.22+.

```sh
npm run typecheck
npm run check:public
node scripts/code-health.mjs --diff HEAD --strict
node scripts/gen-helpers-index.mjs --check --check-budget
node scripts/verify-worker.mjs
```

Report the tested revision, results, skips and unavailable checks. Auditors should cite file locations and reproducible evidence.
