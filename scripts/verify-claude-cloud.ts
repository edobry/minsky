#!/usr/bin/env bun
/**
 * Checks `runClaudeCloudRequest` against the installed `claude` program. The unit tests use a
 * recorded process, so they cannot notice a new version that prints something else.
 *
 * Default: one message to a session that does not exist. Nothing is started.
 * `--start`: also starts ONE cloud session and sends it one message. That uses the signed-in
 * plan. The session gets the repository and branch of the current directory, which must be on
 * GitHub, and is asked to change nothing.
 *
 * Usage: bun scripts/verify-claude-cloud.ts [--start]
 * Prints one JSON line per check. Exit codes: 0 = pass or skip, 1 = fail.
 */
import {
  runClaudeCloudRequest,
  type ClaudeCloudResult,
  type ClaudeCommand,
} from "../src/adapters/shared/commands/session/claude-cloud";
import { spawnClaude } from "../src/adapters/shared/commands/session/claude-process";

const LIMIT_MS = 45_000;
const UNKNOWN_SESSION = "session_01AAAAAAAAAAAAAAAAAAAAAA";

const deps = {
  spawn: (command: ClaudeCommand) => spawnClaude(command, LIMIT_MS),
  now: Date.now,
};

let failed = false;
function check(name: string, result: ClaudeCloudResult, outcome: string, issue?: string): void {
  const pass =
    result.outcome === outcome && (issue ? result.issues.some((found) => found === issue) : true);
  failed ||= !pass;
  console.log(JSON.stringify({ check: name, pass, ...result }));
}

const status = Bun.spawnSync(["claude", "auth", "status"], { timeout: LIMIT_MS });
if (!status.success) {
  console.log("SKIP: the claude program is missing or signed out");
  process.exit(0);
}

const directory = process.cwd();
const launchId = crypto.randomUUID();
check(
  "message to a session that does not exist",
  await runClaudeCloudRequest(
    { kind: "follow-up", launchId, directory, sessionId: UNKNOWN_SESSION, brief: "check" },
    deps
  ),
  "rejected",
  "session_not_found"
);

if (process.argv.includes("--start")) {
  const quiet = "Do not run commands and do not change files.";
  const started = await runClaudeCloudRequest(
    { kind: "start", launchId, directory, brief: `Connection check. ${quiet} Reply READY.` },
    deps
  );
  check("start", started, "created");
  if (started.sessionId) {
    const sessionId = started.sessionId;
    const brief = `Second connection check. ${quiet} Reply READY again.`;
    check(
      "message to the new session",
      await runClaudeCloudRequest(
        { kind: "follow-up", launchId, directory, sessionId, brief },
        deps
      ),
      "accepted"
    );
  }
}
process.exit(failed ? 1 : 0);
