import os from "node:os";
import type { Config } from "./config.ts";
import type { EntitySpec } from "./types.ts";
import type {RunSnapshot} from './entity-session.ts';

// Compatibility projection: no census, RUN discovery or liveness claim.
export function sessionOverview(
  cfg: Config,
  specs: EntitySpec[],
  snapshot: RunSnapshot,
) {
  return {
    host: os.hostname(),
    checkedAt: snapshot.checkedAt,
    error: null,
    terminals: [],
    problems: [],
    discovery: 'disabled_web_only',
  };
}
