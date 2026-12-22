/**
 * End-to-end CLI test for `minsky security check-credentials` (mt#4022).
 *
 * Exercises the ACTUAL binary (bun src/cli.ts) so the test asserts on the
 * full path: stdin/--file -> resolveInputText -> classifyCredentialCheck ->
 * exitCodeForOutcome -> the real `process.exit()` call. A pure-unit test
 * (security.test.ts) cannot observe real exit-code behavior, since the
 * command calls `process.exit()` on the CLI interface — that call would
 * kill the test runner if exercised in-process (see security.test.ts's doc
 * comment). This file is the correct boundary for that.
 *
 * It is also the enforcement point for the hardest constraint in mt#4022:
 * "the check must print no matched text on ANY path, including its error
 * paths." Every test below captures the REAL combined stdout+stderr of the
 * subprocess and asserts the injected secret substring is absent — this is
 * tested, not assumed, per the mt#4022 dispatch instructions.
 *
 * All credential values below are SYNTHETIC — never a real credential.
 */

import { describe, test, expect } from "bun:test";
import { isolatedMinsky } from "../../../utils/test-utils/isolated-environment";
import { overlappingWork } from "../../../utils/test-utils/overlapping-work";

const minsky = isolatedMinsky();
// Two, because a run computes all the time: it is a new process that mostly loads the CLI.
const overlap = overlappingWork(2);

const RUN_TIMEOUT_MS = 15_000;
const MISSING_FILE = "/nonexistent/path/does-not-exist.txt";

const FAKE_UNMASKED_PG_URL = "postgresql://fakeuser:fakepassword@db.example.invalid:5432/mydb";

interface CliResult {
  stdout: string;
  stderr: string;
  status: number;
}

/** Register one run of the command. The returned function waits for its end. */
function cli(args: string[], input = ""): () => Promise<CliResult> {
  return overlap(() => runCli(args, input));
}

function runCli(args: string[], input: string): Promise<CliResult> {
  // The in-process harness (tests/setup.ts) sets MINSKY_LOG_MODE=STRUCTURED on
  // process.env for ITS OWN logger. That is an env var, so unlike the
  // globalThis silencing flag it crosses the process boundary: a spawned CLI
  // inherits it and — correctly, per resolveDiagnosticSink, where STRUCTURED
  // outranks the one-shot `discard` — prints its boot diagnostics as JSON on
  // stdout. `--quiet`'s "prints nothing" contract is about the DEFAULT mode an
  // operator's shell gives the command, which is what this test asserts, so
  // the harness's mode must not reach the child (mt#3835).
  const child = minsky.start(["security", "check-credentials", ...args], {
    env: { MINSKY_LOG_MODE: undefined },
  });
  let stdout = "";
  let stderr = "";
  child.stdout?.on("data", (chunk: Buffer | string) => (stdout += String(chunk)));
  child.stderr?.on("data", (chunk: Buffer | string) => (stderr += String(chunk)));
  // A command that ends without reading its input breaks this pipe. Its status and output tell.
  child.stdin?.on("error", () => {});
  child.stdin?.end(input);

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`the command did not end within ${RUN_TIMEOUT_MS}ms`));
    }, RUN_TIMEOUT_MS);
    child.on("error", reject);
    // "close", not "exit": only then has all output arrived.
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ stdout, stderr, status: code ?? -1 });
    });
  });
}

describe("minsky security check-credentials (mt#4022, end-to-end CLI)", () => {
  const clean = cli([], "just an ordinary line of output, nothing secret");
  test("clean input -> exit 0, prints OK", async () => {
    const { stdout, status } = await clean();
    expect(status).toBe(0);
    expect(stdout).toContain("OK: no unmasked credential shapes detected.");
  });

  // AT1: synthetic unmasked credential -> hit, non-zero exit, and the
  // check's OWN output never contains the credential text (grep -c style
  // assertion via string containment on the captured output).
  const unmasked = cli([], FAKE_UNMASKED_PG_URL);
  test("AT1: unmasked credential -> exit 1, and the matched text never appears in output", async () => {
    const { stdout, stderr, status } = await unmasked();
    expect(status).toBe(1);
    const combined = stdout + stderr;
    expect(combined).toContain("CREDENTIAL DETECTED");
    expect(combined).toContain("postgres-url-credentials");
    // The critical assertion: no matched text on the hit path.
    expect(combined).not.toContain("fakeuser");
    expect(combined).not.toContain("fakepassword");
    expect(combined).not.toContain(FAKE_UNMASKED_PG_URL);
  });

  // AT2 (mem#972 regression): real db:migrate-shaped masked output -> clean.
  const migrateOutput = [
    "=== bun run db:migrate ===",
    "Connecting to postgresql://***:***@db.internal.example:5432/minsky",
    "Migration status: up to date",
  ].join("\n");
  const masked = cli([], migrateOutput);
  test("AT2 (mem#972): masked db:migrate-shaped output -> exit 0, not a hit", async () => {
    const { stdout, status } = await masked();
    expect(status).toBe(0);
    expect(stdout).toContain("OK: no unmasked credential shapes detected.");
  });

  // AT3 (mem#808 regression): both scheme spellings of a real credential hit.
  const shortScheme = cli([], "postgres://fakeuser:fakepassword@db.example.invalid:5432/mydb");
  test("AT3 (mem#808): postgres:// unmasked -> exit 1", async () => {
    const { status } = await shortScheme();
    expect(status).toBe(1);
  });

  test("AT3 (mem#808): postgresql:// unmasked -> exit 1", async () => {
    const { status } = await unmasked();
    expect(status).toBe(1);
  });

  // AT4: simulate an internal failure (unreadable input) -> non-zero exit
  // DISTINGUISHABLE from both clean (0) and hit (1) — never a silent pass.
  const unreadable = cli(["--file", MISSING_FILE]);
  test("AT4: unreadable --file input -> exit 2, distinct from clean (0) and hit (1)", async () => {
    const { stdout, stderr, status } = await unreadable();
    expect(status).toBe(2);
    expect(status).not.toBe(0);
    expect(status).not.toBe(1);
    const combined = stdout + stderr;
    expect(combined).toContain("did not complete");
    // Never leaks any part of a caught error's raw message beyond our own
    // fixed string — belt-and-braces alongside the classify-layer test.
    expect(combined).not.toContain("ENOENT");
  });

  const quietClean = cli(["--quiet"], "nothing to see here");
  test("--quiet suppresses all output on the clean path, exit code still 0", async () => {
    const { stdout, stderr, status } = await quietClean();
    expect(status).toBe(0);
    expect(stdout).toBe("");
    expect(stderr).toBe("");
  });

  // Criterion 1 / AT1 restated as the exact "grep -c on the check's own
  // output" acceptance test the spec names.
  const quietHit = cli(["--quiet"], FAKE_UNMASKED_PG_URL);
  test("--quiet on a hit: exit 1, and grep -c on combined output for the credential is 0", async () => {
    const { stdout, stderr, status } = await quietHit();
    expect(status).toBe(1);
    const combined = stdout + stderr;
    expect(combined).toBe("");
    // The literal AT1 phrasing: grep -c on the check's own output finds 0
    // occurrences of the credential.
    const occurrences = combined.split("fakepassword").length - 1;
    expect(occurrences).toBe(0);
  });

  const quietError = cli(["--quiet", "--file", MISSING_FILE]);
  test("--quiet suppresses output on the error path too, exit code still 2", async () => {
    const { stdout, stderr, status } = await quietError();
    expect(status).toBe(2);
    expect(stdout).toBe("");
    expect(stderr).toBe("");
  });
});
