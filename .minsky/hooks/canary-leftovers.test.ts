/* eslint-disable custom/no-real-fs-in-tests -- what is under test is which files the real guard
   canaries leave behind, some of them written by a process of its own. A mock fs sees neither.
   Every test writes under one mkdtemp directory, removed at the end, or under the home folder that
   tests/setup.ts made for this run. */
/**
 * What a guard canary may leave behind, and what two test runs may share (mt#5859).
 */
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { formatCanaryResult, runGuardCanary, summarizeCanaryResults } from "./canary-runner";
import { GUARD_REGISTRY } from "./registry";
import type { GuardModule, GuardRegistration } from "./registry";
import { sessionLabelPath, titleAppliedMarkerPath } from "./auto-session-title";
import { resolveBaselinePath } from "./skill-staleness-detector";
import type { ToolHookInput } from "./types";

const repoRoot = join(import.meta.dir, "../..");
const root = mkdtempSync(join(tmpdir(), "mt5859-leftovers-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function registration(name: string): GuardRegistration {
  const reg = GUARD_REGISTRY.find((entry) => entry.name === name);
  if (!reg) throw new Error(`no registration named ${name}`);
  return reg;
}

describe("a canary whose cleanup fails", () => {
  const REASON = "cannot remove the marker";
  const reg = (answer: boolean): GuardRegistration => ({
    ...registration("auto-session-title"),
    name: "mt5859-cleanup-fails",
    module: () =>
      Promise.resolve<GuardModule>({ run: () => (answer ? { sessionTitle: "title" } : null) }),
    canary: {
      input: {},
      expects: "sessionTitle",
      cleanup: () => Promise.reject(new Error(REASON)),
    },
  });

  test("is reported as a cleanup problem, not as a guard that did not fire", async () => {
    const result = await runGuardCanary(reg(true));

    expect(result.passed).toBe(true);
    expect(result.error).toBeUndefined();
    expect(result.cleanupError).toBe(REASON);
    expect(formatCanaryResult(result)).toStartWith("[PASS]");
    expect(formatCanaryResult(result)).toContain(`(cleanup failed: ${REASON})`);
    expect(summarizeCanaryResults([result])).toMatchObject({
      failed: 0,
      cleanupFailed: 1,
      allPassed: false,
    });
  });

  test("still says that the guard did not fire, when it did not", async () => {
    const result = await runGuardCanary(reg(false));

    expect(result.passed).toBe(false);
    expect(result.cleanupError).toBe(REASON);
  });
});

describe("the skill-staleness canary", () => {
  test("leaves no baseline behind when its setup throws halfway", async () => {
    const reg = registration("skill-staleness-detector");
    const real = await reg.module();
    let baseline = "";
    const result = await runGuardCanary(reg, () =>
      Promise.resolve<GuardModule>({
        run: async (input, ctx) => {
          await real.run(input, ctx);
          baseline = resolveBaselinePath(input.cwd, input.session_id);
          expect(existsSync(baseline)).toBe(true);
          throw new Error("setup stops here");
        },
      })
    );

    expect(result.error).toBe("setup stops here");
    expect(existsSync(dirname(baseline))).toBe(false);
  });
});

describe("the title canary", () => {
  test("removes its marker and label files, which carry the process id", async () => {
    const reg = registration("auto-session-title");
    const real = await reg.module();
    let session = "";
    let markedDuringRun = false;
    const result = await runGuardCanary(reg, () =>
      Promise.resolve<GuardModule>({
        run: async (input: ToolHookInput, ctx) => {
          const outcome = await real.run(input, ctx);
          session = input.session_id;
          markedDuringRun = existsSync(titleAppliedMarkerPath(session));
          return outcome;
        },
      })
    );

    expect(result.passed).toBe(true);
    expect(session).toEndWith(`-${process.pid}`);
    expect(markedDuringRun).toBe(true);
    expect(existsSync(titleAppliedMarkerPath(session))).toBe(false);
    expect(existsSync(sessionLabelPath(session))).toBe(false);
  });

  test("fires in two processes at the same time, 20 times over", async () => {
    const script = join(root, "title-canary.ts");
    writeFileSync(
      script,
      `import { runGuardCanary } from ${JSON.stringify(join(import.meta.dir, "canary-runner"))};
import { GUARD_REGISTRY } from ${JSON.stringify(join(import.meta.dir, "registry"))};
const reg = GUARD_REGISTRY.find((entry) => entry.name === "auto-session-title");
const real = await reg.module();
let go = () => {};
process.on("message", () => go());
// Setup has written the label file by now. Waits until the other process has written its own.
const together = async (input, ctx) => {
  await new Promise((resolve) => { go = resolve; process.send("ready"); });
  return real.run(input, ctx);
};
for (let round = 0; round < 20; round++) {
  const result = await runGuardCanary(reg, async () => ({ run: together }));
  process.send(result.passed ? "fired" : "silent");
}
process.exit(0);
`
    );
    const verdicts: unknown[] = [];
    let waiting: Array<{ send(message: string): void }> = [];
    const start = () =>
      Bun.spawn([process.execPath, script], {
        cwd: repoRoot,
        env: { ...process.env },
        stderr: "pipe",
        ipc(message, child) {
          if (message !== "ready") return void verdicts.push(message);
          waiting.push(child);
          if (waiting.length < 2) return;
          for (const other of waiting) other.send("go");
          waiting = [];
        },
      });
    const children = [start(), start()];
    // A child that ends early would leave the other one waiting for it.
    const codes = await Promise.all(
      children.map(async (child) => {
        const code = await child.exited;
        if (code !== 0) for (const other of children) other.kill();
        return code;
      })
    );

    expect(codes).toEqual([0, 0]);
    expect(verdicts).toEqual(Array.from({ length: 40 }, () => "fired"));
  }, 60_000);
});

describe("the canaries as `scripts/run-guard-canaries.ts` runs them", () => {
  test("write nothing to the state folder under the home folder", async () => {
    const home = join(root, "home");
    mkdirSync(home);
    const child = Bun.spawn(
      [process.execPath, "scripts/run-guard-canaries.ts", "--no-persist", "--json"],
      {
        cwd: repoRoot,
        // Nothing inherited: the point is what happens with only a home folder.
        env: { HOME: home, TMPDIR: root, PATH: `${dirname(process.execPath)}:/usr/bin:/bin` },
        stdout: "pipe",
        stderr: "pipe",
      }
    );
    const [stdout, exitCode] = await Promise.all([new Response(child.stdout).text(), child.exited]);

    expect(JSON.parse(stdout)).toMatchObject({ failed: 0, cleanupFailed: 0 });
    expect(exitCode).toBe(0);
    expect(existsSync(join(home, ".local", "state"))).toBe(false);
  }, 90_000);
});
