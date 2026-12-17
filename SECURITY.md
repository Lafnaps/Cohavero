# Security Policy

## Scope and Threat Model

Cohavero is designed as a local-first web workspace (`host: 127.0.0.1` by default). The manager service binds strictly to loopback (`127.0.0.1`), and the web UI proxy enforces strict `Host` / `Origin` checks, CSP headers, attachment sandboxing, and path-boundary enforcement.

Do not expose Cohavero directly to the public internet without a separate TLS termination layer, strong authentication, and an explicit `allowedHosts` configuration.

## Security Boundaries

- **Single-writer SQLite and locks:** Instance databases, attachments, profiles, and secrets stay outside the Git repository.
- **No silent replay:** Operations with `UNKNOWN` outcomes and explicit `Stop` flags are never replayed automatically.
- **Document and artifact boundaries:** `readDocument`, `publish_result`, and `allocate_work_dir` validate real physical paths, reject symlinks/junctions, and block access to private configs, databases, and CLI profiles.
- **No bundled credentials:** This repository contains zero accounts, API keys, tokens, session transcripts, or private host configurations.

## Reporting a Vulnerability

If you discover a security vulnerability in Cohavero:

1. Do not open a public GitHub issue containing exploit details or private data.
2. Use GitHub Private Vulnerability Reporting (Security Advisories) on the repository, or contact the maintainer (`Lafnaps`) privately with:
   - affected component and file path,
   - minimal reproduction steps,
   - security impact and suggested fix (if known).
3. You will receive an acknowledgement and remediation plan before any public disclosure.
