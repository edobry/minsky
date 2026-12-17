/**
 * Helpers shared by the SessionEnd hooks (guard-events ingest, transcript
 * ingest, work-package claim release). Not a hook itself: it registers no
 * event and is only imported by them.
 *
 * Imports node stdlib only. transcript-ingest-on-session-end.ts is part of the
 * vendorable observability baseline, so everything it imports must stay inside
 * `.minsky/hooks/` and node stdlib (self-containment.test.ts, mt#3503).
 */

import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Resolve the Minsky state directory from an injected env. `MINSKY_STATE_DIR`
 * wins when non-blank; otherwise `~/.local/state/minsky`. Deliberately not
 * `getMinskyStateDirWithOverride`: that reads the real process env and applies
 * XDG rules, while the hooks take `env` as a dependency and trim the override.
 */
export function resolveStateDir(env: Record<string, string | undefined>): string {
  const stateDir = env.MINSKY_STATE_DIR;
  return stateDir && stateDir.trim().length > 0
    ? stateDir
    : join(homedir(), ".local", "state", "minsky");
}
