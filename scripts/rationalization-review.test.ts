/**
 * Isolation tests for scripts/rationalization-review.ts (mt#2901 review R1
 * BLOCKING #2). Spawns the REAL script as a subprocess with `MINSKY_STATE_DIR`
 * / `CLAUDE_PROJECT_DIR` pointed at an isolated temp directory (never the
 * developer's real `~/.local/state/minsky/` — mt#2876 discipline) and asserts
 * the configured state dir's fire-log content is unchanged (checksum
 * before/after) across a dry run, and that `--execute` appends EXACTLY the
 * one expected self-review record and nothing else.
 *
 * This is the structural verification that the canary suite's own subprocess
 * isolation (see the script's module doc comment) does not leak into —
 * or get leaked into by — this script's real-state reads/writes: if the
 * canary subprocess's env somehow bled back into this process, or if this
 * script's real reads/writes ran against the wrong directory, either test
 * below would fail.
 *
 * @see mt#2901 — this task
 * @see scripts/rationalization-review.ts — the script under test
 */

/* eslint-disable custom/no-real-fs-in-tests -- this test's ENTIRE PURPOSE is
   proving a real-fs isolation property (a spawned subprocess never touches a
   directory outside the one it was configured to use) — a real mkdtemp
   scratch directory, real seed/checksum reads, and a real subprocess spawn
   are the point, not something to mock away. Mirrors
   .minsky/hooks/guard-health-write-isolation.test.ts's identical rationale
   for the identical class of regression test. */

import { describe, test, expect } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { privateHomeEnvironment } from "../src/utils/test-utils/private-home";

const SCRIPT_PATH = join(import.meta.dir, "rationalization-review.ts");
const SEED_RECORD = `${JSON.stringify({
  timestamp: "2026-01-01T00:00:00.000Z",
  guardName: "seed-guard",
  event: "PreToolUse",
  decision: "allow",
  durationMs: 1,
})}\n`;

interface RunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

async function runScript(
  stateDir: string,
  args: string[],
  env: Record<string, string>,
  cwd: string
): Promise<RunResult> {
  const proc = Bun.spawn([process.execPath, SCRIPT_PATH, ...args], {
    cwd,
    env: { ...env, MINSKY_STATE_DIR: stateDir, CLAUDE_PROJECT_DIR: stateDir },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exitCode, stdout, stderr };
}

interface ReviewReport {
  caveats: string[];
  panel: { rows: Array<{ canaryStatus: string }> };
}

/** Both the review and its canary child see the same private database endpoint. */
async function observeReview(root: string, args: string[], source: "project" | "environment") {
  // Stands in for a database that is restarting: it takes the connection and drops it.
  let connections = 0;
  const database = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open(socket) {
        connections += 1;
        socket.end();
      },
      data() {},
    },
  });

  let project: string | undefined;
  try {
    const url = `postgresql://u:synthetic@127.0.0.1:${database.port}/db`;
    // Only the project case supplies a committed configuration. No database
    // variable can mask a guard finding the endpoint via the working directory.
    if (source === "project") {
      project = mkdtempSync(join(tmpdir(), "review-project-"));
      writeFileSync(join(project, "package.json"), "{}");
      mkdirSync(join(project, ".minsky"));
      writeFileSync(
        join(project, ".minsky/config.yaml"),
        `persistence:\n  backend: postgres\n  postgres:\n    connectionString: "${url}"\n`
      );
      symlinkSync(import.meta.dir, join(project, "scripts"), "dir");
    }
    const cwd = project ?? process.cwd();
    const env = privateHomeEnvironment(root, {
      PATH: process.env["PATH"],
      XDG_CONFIG_HOME: join(root, "config"),
      XDG_STATE_HOME: join(root, "state"),
      BUN_OPTIONS: "--no-env-file",
      MINSKY_TEST_IGNORE_LOCAL_FILES_IN: cwd,
      MINSKY_LOG_MODE: "STRUCTURED",
      MINSKY_PERSISTENCE_BACKEND: project ? undefined : "postgres",
      MINSKY_PERSISTENCE_POSTGRES_URL: project ? undefined : url,
    });
    const result = await runScript(root, args, env, cwd);
    return { connections, result };
  } finally {
    database.stop(true);
    if (project) rmSync(project, { recursive: true, force: true });
  }
}

async function runFileReview(
  root: string,
  source: "project" | "environment",
  ...args: string[]
): Promise<RunResult> {
  const { connections, result } = await observeReview(
    root,
    ["--json", "--no-database", ...args],
    source
  );
  expect(connections).toBe(0);
  const report = JSON.parse(result.stdout) as ReviewReport;
  expect(report.caveats).toContain(
    "recurrencesSinceDone is n/a for every guard: database access was disabled."
  );
  expect(report.panel.rows.map((row) => row.canaryStatus)).toContain("PASS");
  return result;
}

describe("scripts/rationalization-review.ts isolation (mt#2876 discipline)", () => {
  test("dry run (default, no --execute) never mutates the configured state dir's fire-log", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "mt2901-rr-isolation-dry-"));
    const logPath = join(stateDir, "fire-log.jsonl");
    writeFileSync(logPath, SEED_RECORD);
    const before = readFileSync(logPath, "utf-8");

    try {
      const result = await runFileReview(stateDir, "project");
      expect(result.exitCode).toBe(0);
      expect(() => JSON.parse(result.stdout)).not.toThrow();

      const after = readFileSync(logPath, "utf-8");
      expect(after).toBe(before);
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  }, 60000);

  test("--execute appends exactly ONE self-review record to the configured state dir, nothing else", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "mt2901-rr-isolation-exec-"));
    const logPath = join(stateDir, "fire-log.jsonl");
    writeFileSync(logPath, SEED_RECORD);

    try {
      const result = await runFileReview(stateDir, "environment", "--execute");
      expect(result.exitCode).toBe(0);

      const lines = readFileSync(logPath, "utf-8")
        .trim()
        .split("\n")
        .filter((l) => l.length > 0);
      // The seed record + exactly one new self-review record.
      expect(lines).toHaveLength(2);
      expect(lines[0]).toBe(SEED_RECORD.trim());

      const appended = JSON.parse(lines[1] ?? "{}") as {
        guardName?: string;
        event?: string;
        decision?: string;
      };
      expect(appended.guardName).toBe("rationalization-review");
      expect(appended.event).toBe("Review");
      expect(appended.decision).toBe("allow");
      // The confirmation is for a person, so the JSON stays the only thing on stdout.
      expect(() => JSON.parse(result.stdout)).not.toThrow();
      expect(result.stderr).toContain("Self-review fire-log record written");
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  }, 60000);

  test("an unreachable database leaves one JSON object on stdout and says so", async () => {
    const root = mkdtempSync(join(tmpdir(), "mt2901-rr-no-database-"));
    const logPath = join(root, "fire-log.jsonl");
    writeFileSync(logPath, SEED_RECORD);
    try {
      const { connections, result } = await observeReview(root, ["--json"], "project");
      expect(connections).toBeGreaterThan(0);
      expect(result.exitCode).toBe(0);
      const report = JSON.parse(result.stdout) as ReviewReport;
      // The canary run is a second process that reports in JSON. It needs the same stdout.
      expect(report.panel.rows.map((row) => row.canaryStatus)).toContain("PASS");
      expect(report.caveats.join("\n")).toContain("task database could not be read");
      expect(result.stderr).toContain("PostgreSQL");
      expect(readFileSync(logPath, "utf-8")).toBe(SEED_RECORD);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 60000);

  test("the canary subprocess never writes anything into the CALLER's configured state dir", async () => {
    // A stricter variant of the dry-run test: this state dir has NOTHING in
    // it at all (not even a seed file) — if the canary subprocess's own
    // isolation leaked (wrote a priming fixture, a stray file, etc.) into
    // the caller's env instead of its own temp sandbox, this would produce
    // an unexpected file/directory here.
    const stateDir = mkdtempSync(join(tmpdir(), "mt2901-rr-isolation-empty-"));

    try {
      const result = await runFileReview(stateDir, "environment");
      expect(result.exitCode).toBe(0);

      const { readdirSync } = await import("node:fs");
      const entries = readdirSync(stateDir);
      expect(entries).toEqual([]);
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  }, 60000);
});
