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
  type ClaudeProcess,
} from "../src/adapters/shared/commands/session/claude-cloud";

const LIMIT_MS = 45_000;
const UNKNOWN_SESSION = "session_01AAAAAAAAAAAAAAAAAAAAAA";

function spawnInTerminal(command: ClaudeCommand): ClaudeProcess {
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter();
  // A separate constant because the installed bun-types do not declare `terminal` yet.
  const options = {
    cwd: command.directory,
    timeout: LIMIT_MS,
    terminal: {
      // Wide enough that the program does not wrap the session's link.
      cols: 250,
      rows: 50,
      data: (_terminal: unknown, chunk: Uint8Array) => void writer.write(new Uint8Array(chunk)),
      exit: () => void writer.close(),
    },
  };
  const child = Bun.spawn([command.program, ...command.args], options);
  return { output: readable, exited: child.exited.then(() => child.exitCode) };
}

function spawnWithPipes(command: ClaudeCommand): ClaudeProcess {
  const child = Bun.spawn([command.program, ...command.args], {
    cwd: command.directory,
    timeout: LIMIT_MS,
    stdin: new Blob([command.stdin ?? ""]),
    stdout: "pipe",
    stderr: "ignore",
  });
  return { output: child.stdout, exited: child.exited.then(() => child.exitCode) };
}

const deps = {
  spawn: (command: ClaudeCommand) =>
    command.terminal ? spawnInTerminal(command) : spawnWithPipes(command),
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
