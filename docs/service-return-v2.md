# Retired: `service-return-v2` observer (decommissioned in G109)

The `prepare-service-return-v2.py`, `observe-service-return-v2.py`, and
`arm-observer-v2.ps1` scripts were retired in Generation 109 after the
`external-delivery` executor was decommissioned in Generation 106b/108.

## Operator procedure for historical results and unknown outcomes

- **Do not** stage, bind, arm, or replay any historical `workspace-update/v1`
  intent or sealed bundle.
- To inspect historical external-delivery jobs and `UNKNOWN` outcomes, use the
  read-only endpoints `get_external_delivery` (backed by the immutable archive
  v2) and `get_application_status` (`src/application-notices.ts`).
- To inspect historical host-switch receipts, use the retained read-only
  transition reader `scripts/Read-WorkspaceDeliveryTransition.ps1`
  (`scripts/read_delivery_transition.py`).
- Previously sealed bundles and receipts remain read-only archive evidence; the
  server's `continue_after_update` route preserves fail-closed `409` /
  `notAccepted: true` refusal semantics and read-only duplicate/watchdog
  recognition.
- For current generation rollouts, use the explicit `handover-arm` /
  `handover-resume` workflow with compact releases (`scripts/package_compact_release.mjs`).
