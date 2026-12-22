/**
 * Integration coverage for mt#4112: a real `minsky mcp proxy` process killing
 * and replacing a real child that has wedged its own event loop.
 *
 * This is deliberately not a unit test. The claim under test is that a bound
 * survives the case where the child cannot run ANY of its own code — no timer,
 * no signal handler, no exit hook. A fake child, or an in-process harness that
 * stubs the kill, is blind to exactly that: it would pass whether or not the
 * escalation to SIGKILL actually happens. So both processes here are real, and
 * the assertion is that the pid is GONE, not that a signal was sent.
 *
 * The fixture self-terminates on a wall-clock deadline it checks inside its own
 * spin loop (`fixtures/memory-hog-child.ts`), so a test killed mid-run cannot
 * leave the runaway behind — the mt#4098 failure this task's family began with.
 *
 * Most of the file's time is waiting: for the grace period to pass, and to see that nothing more
 * happens. So the two runs below overlap. Each has its own proxy, child and folder.
 */

/* eslint-disable custom/no-real-fs-in-tests -- see the note directly below */
/*
 * The real filesystem is unavoidable here and is not the hazard the rule
 * guards. This test spawns two real OS processes; the marker path it hands the
 * fixture is how the fixture's second run knows to come up healthy, and it must
 * be a real path because the fixture is a different process and cannot see an
 * injected mock. Each run gets its own `mkdtemp` directory and removes it
 * when it ends, so there is no shared state for a parallel run to collide with —
 * which is the interference the rule exists to prevent. `Date.now()` here
 * measures the response bound; it constructs no paths.
 */

import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";
import { readProcessMemory } from "@minsky/shared/process-memory";
import { isolatedMinsky } from "../../../src/utils/test-utils/isolated-environment";
import { overlappingWork } from "../../../src/utils/test-utils/overlapping-work";

const FIXTURE = resolve("tests/mcp/stdio-proxy/fixtures/memory-hog-child.ts");

/** Well under the fixture's ~384MB allocation, well over a bun baseline. */
const CEILING_MB = "200";
/** Fast enough to keep the test short; the real default is 30s. */
const POLL_MS = "250";

/**
 * Response bound asserted by AT3, derived rather than guessed:
 * `POLL_MS` (250) + the proxy's `CHILD_SIGTERM_GRACE_MS` (3000) is the
 * mechanism's own worst case, and a wedged child always spends the full grace
 * period because it cannot handle SIGTERM. The slack on top absorbs one
 * `footprint(1)` call (~88ms measured) plus this test's own 100ms sampling
 * granularity and CI scheduling jitter.
 */
const KILL_BOUND_MS = 8_000;

const minsky = isolatedMinsky();
const overlap = overlappingWork(4);

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Send `signal` to `pid`. Returns whether the process still existed. */
function send(pid: number, signal: number | "SIGKILL"): boolean {
  try {
    // `kill` is absent from this project's narrowed ambient `process` type, the
    // same gap `proxy.ts` and the mt#3886 proxy wiring both cast around.
    (process as unknown as { kill: (pid: number, signal: number | string) => void }).kill(
      pid,
      signal
    );
    return true;
  } catch {
    return false;
  }
}

/** Signal 0 checks existence without delivering anything. */
const isAlive = (pid: number): boolean => send(pid, 0);

/**
 * Pids the fixture has announced, oldest first — one line per run.
 *
 * A designed observable rather than a process-table scrape. Two earlier versions
 * of this helper shelled out, and both were wrong in the same way: `pgrep -P`
 * returned a transient `ps` the proxy itself spawns while resolving its harness
 * ancestry (mt#3900), and the `ps -axo` parse that replaced it coupled the test
 * to one platform's column formatting — where a `ps` that is absent, BusyBox, or
 * formatted differently yields an EMPTY list, which is indistinguishable from
 * "the proxy never spawned a child". A probe whose failure looks exactly like a
 * negative result is the shape this whole task is about (mem#704).
 *
 * The fixture announces itself instead, so the failure mode is a `waitFor`
 * timeout naming what it was waiting for.
 */
function announcedPids(pidFile: string): number[] {
  if (!existsSync(pidFile)) return [];
  return String(readFileSync(pidFile, "utf-8"))
    .split("\n")
    .map((line) => Number.parseInt(line.trim(), 10))
    .filter((pid) => Number.isFinite(pid));
}

async function waitFor<T>(probe: () => T | undefined, timeoutMs: number, what: string): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = probe();
    if (value !== undefined) return value;
    await sleep(100);
  }
  throw new Error(`timed out after ${timeoutMs}ms waiting for ${what}`);
}

/** Wait until `pid` holds more memory than the ceiling allows, and return when that was seen. */
function overCeiling(pid: number): Promise<number> {
  return waitFor(
    () => {
      const reading = readProcessMemory(pid);
      const ceilingBytes = Number(CEILING_MB) * 1024 * 1024;
      return reading.ok && reading.bytes >= ceilingBytes ? Date.now() : undefined;
    },
    20_000,
    "the child to exceed the ceiling"
  );
}

interface ProxyRun {
  proxy: ReturnType<typeof minsky.start>;
  pidFile: string;
  stdout: () => string;
}

/** Start a proxy over the fixture, let `observe` watch it, and leave no process or folder behind. */
async function withProxy<T>(
  extraEnv: Record<string, string>,
  observe: (run: ProxyRun) => Promise<T>
): Promise<T> {
  const runDir = mkdtempSync(join(tmpdir(), "mt4112-"));
  const pidFile = join(runDir, "child-pids");

  const proxy = minsky.start(
    ["mcp", "proxy", "--child-command", "bun", "--child-args", JSON.stringify([FIXTURE])],
    {
      env: {
        MT4112_PIDFILE: pidFile,
        MINSKY_MCP_MEMORY_CEILING_MB: CEILING_MB,
        MINSKY_MCP_MEMORY_CEILING_POLL_MS: POLL_MS,
        // The proxy's own ceiling and the capture watcher are not under test
        // here and would only add noise (and `footprint` calls) to the run.
        MINSKY_MCP_MEMORY_CAPTURE_MB: "100000",
        ...extraEnv,
      },
    }
  );
  let out = "";
  proxy.stdout?.on("data", (chunk: Buffer | string) => {
    out += String(chunk);
  });

  try {
    if (proxy.pid === undefined) throw new Error("the proxy process failed to spawn");
    return await observe({ proxy, pidFile, stdout: () => out });
  } finally {
    // The proxy first, so that it does not replace the child. A wedged child does not notice that
    // its proxy is gone: left alone it takes a whole core until its own deadline, 60s after start.
    proxy.kill("SIGKILL");
    const lastChild = announcedPids(pidFile).at(-1);
    if (lastChild !== undefined) send(lastChild, "SIGKILL");
    rmSync(runDir, { recursive: true, force: true });
  }
}

/** What the kill test asserts on. Two processes: the proxy and its current child. */
const wedgedChildReplaced = overlap(
  () =>
    withProxy({}, async ({ proxy, pidFile, stdout }) => {
      const firstChild = await waitFor(() => announcedPids(pidFile)[0], 30_000, "the first child");

      // Time from the moment the child is actually OVER the ceiling — not from
      // spawn — so the assertion measures the mechanism's response and not the
      // fixture's allocation speed.
      const overCeilingAt = await overCeiling(firstChild);

      await waitFor(() => (isAlive(firstChild) ? undefined : true), KILL_BOUND_MS, "the kill");
      const killedAt = Date.now();
      const firstChildAlive = isAlive(firstChild);

      const secondChild = await waitFor(
        () => announcedPids(pidFile).find((pid) => pid !== firstChild),
        20_000,
        "the replacement child"
      );
      proxy.stdin?.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: "mt4112-probe", method: "ping" })}\n`
      );
      await waitFor(
        () => (stdout().includes("mt4112-probe") ? true : undefined),
        20_000,
        "a response from the replacement child"
      );

      // Many poll intervals, in which a healthy replacement must be left alone.
      await sleep(2_000);
      return {
        firstChild,
        firstChildAlive,
        killedAfterMs: killedAt - overCeilingAt,
        secondChild,
        secondChildAlive: isAlive(secondChild),
      };
    }),
  2
);

/** What the negative control asserts on. Two processes, as above. */
const ceilingDisabled = overlap(
  () =>
    withProxy({ MINSKY_MCP_DISABLE_MEMORY_CEILING_EXIT: "1" }, async ({ pidFile }) => {
      const firstChild = await waitFor(() => announcedPids(pidFile)[0], 30_000, "the first child");
      await overCeiling(firstChild);
      await sleep(KILL_BOUND_MS);
      return { firstChildAlive: isAlive(firstChild) };
    }),
  2
);

describe("mt#4112 — the proxy bounds a wedged child's memory", () => {
  test("kills the wedged child within the stated bound and serves from its replacement", async () => {
    const seen = await wedgedChildReplaced();

    // AT2: gone, not signalled.
    expect(seen.firstChildAlive).toBe(false);
    // AT3.
    expect(seen.killedAfterMs).toBeLessThanOrEqual(KILL_BOUND_MS);
    // AT2, the half that "it is gone" does not establish on its own: SIGKILL
    // is what ended it, not SIGTERM. A child that could run its own handler
    // would exit in milliseconds; this one cannot, so it has to sit through
    // the full `CHILD_SIGTERM_GRACE_MS` (3000) first. The slack below the
    // grace period absorbs this test's own 100ms sampling granularity and one
    // `footprint(1)` call, both of which can make the crossing look later
    // than the proxy saw it.
    expect(seen.killedAfterMs).toBeGreaterThanOrEqual(2_500);

    // AT4: a replacement exists and actually serves. It answered a request, or the run above
    // would have failed.
    expect(seen.secondChild).not.toBe(seen.firstChild);

    // AT6: the healthy replacement is left alone across many poll intervals.
    expect(seen.secondChildAlive).toBe(true);
  }, 90_000);

  test("negative control: with the ceiling disabled the same child survives", async () => {
    const { firstChildAlive } = await ceilingDisabled();

    // This is the pre-change behavior: over the ceiling, event loop wedged,
    // and nothing stops it. Without this run, the assertion above would be
    // compatible with the child having died for some unrelated reason.
    expect(firstChildAlive).toBe(true);
  }, 90_000);
});
