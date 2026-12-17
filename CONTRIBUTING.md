# Contributing to Cohavero

Thank you for contributing to Cohavero. All contributions are licensed under the Apache License 2.0 (`LICENSE`).

## Requirements

- **Node.js `>= 24.22.0`** (uses built-in `node:sqlite`)
- **Python 3.14+** (optional for core UI, required for backup/restore and SQLite closure tests)
- **Git**

## Local Workflow

```bash
npm ci
npm run typecheck
npm run build
npm run test:starter
npm test
npm run check:public
```

## Coding and Style Guidelines

- **English-only core:** All source code, comments, tests, scripts, and documentation must be written in clear, idiomatic English. Non-English strings belong strictly in `ui/i18n/locales/`, `ui/i18n/server-locales/`, and `ui/i18n/help-locales/`.
- **Punctuation style:** Avoid em dashes and en dashes in code, comments, English UI copy, documentation, and commit messages. Use standard ASCII punctuation (commas, colons, semicolons, parentheses, or hyphens).
- **Public hygiene gate:** Every commit must pass `npm run check:public` (zero private paths, zero secrets, zero non-English leaks outside locale catalogs, zero unverified binaries).
- **Safety invariants:** Never weaken `Stop`, `UNKNOWN` / `noReplay`, CAS revision checks, or storage path containment rules.
- **Keep tests green and unskipped:** Do not delete or weaken existing tests. Add regression tests for every bug fix or contract change.
- **Release registry:** If you add or remove a file under `scripts/`, classify it explicitly in `scripts/package_compact_release.mjs` (`serviceScriptEntrypoints`, `serviceRuntimeSources`, or `devExcludedScripts`) and update `tests/wave5-packager-and-recovery.test.ts`.
