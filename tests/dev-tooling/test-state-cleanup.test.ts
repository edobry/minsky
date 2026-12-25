/**
 * What the `tests/setup.ts` preload does when a test process ends: it removes the state folder it
 * created (mt#5853), and it makes a `process.exit` inside that process fail the run (mt#5856).
 *
 * Each case starts a real `bun test` on a small generated test file, in a private temp folder and
 * with a built environment, and looks at how that process ended and what it left behind.
 */
/* eslint-disable custom/no-real-fs-in-tests -- the subject is which real folders a finished
   `bun test` process leaves on disk; a fake fs cannot show that */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SETUP = join(import.meta.dir, "..", "setup.ts");
const STATE_PREFIX = "minsky-test-state-";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function makeRoot(): { root: string; tmp: string } {
  const root = mkdtempSync(join(tmpdir(), "setup-cleanup-"));
  roots.push(root);
  const tmp = join(root, "tmp");
  mkdirSync(tmp);
  return { root, tmp };
}

/** Run `source` as a test file under the preload. The file reports what it saw in `seen.json`. */
async function runTestFile(
  { root, tmp }: { root: string; tmp: string },
  source: string,
  options: { args?: string[]; env?: Record<string, string> } = {}
): Promise<{ exitCode: number; output: string; seen: Record<string, unknown>; left: string[] }> {
  writeFileSync(join(root, "case.test.ts"), source);
  const seenPath = join(root, "seen.json");
  const proc = Bun.spawn(
    ["bun", "test", "--preload", SETUP, ...(options.args ?? []), "./case.test.ts"],
    {
      cwd: root,
      env: {
        PATH: process.env.PATH,
        HOME: join(root, "home"),
        TMPDIR: tmp,
        SEEN: seenPath,
        ...options.env,
      },
      stdout: "pipe",
      stderr: "pipe",
    }
  );
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return {
    exitCode,
    output: `${stdout}\n${stderr}`,
    seen: existsSync(seenPath) ? await Bun.file(seenPath).json() : {},
    left: readdirSync(tmp).filter((name) => name.startsWith(STATE_PREFIX)),
  };
}

/** Writes into the state folder, so the cleanup has a non-empty folder to remove. */
const USE_STATE_DIR = `
  const state = process.env.MINSKY_STATE_DIR ?? "";
  writeFileSync(join(state, "written-by-the-test.json"), "{}");
  writeFileSync(process.env.SEEN ?? "", JSON.stringify({ state, xdg: process.env.XDG_STATE_HOME }));
`;

const testFile = (body: string): string => `
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "bun:test";
test("case", async () => {
  ${USE_STATE_DIR}
  ${body}
});
`;

test("the preload attributes a rearmed timer and child before the next test cleans up", async () => {
  const dirs = makeRoot();
  // EOF on the pipe ends the child even if the fixture fails before cleanup.
  const start = `
    const timer = setInterval(() => {}, 60_000);
    let deadline = setTimeout(() => {}, 60_000).unref();
    const child = Bun.spawn(["bun", "-e", "await Bun.stdin.text()"], { stdin: "pipe" });
    const clean = async () => {
      clearInterval(timer);
      clearTimeout(deadline);
      child.stdin.end();
      await child.exited;
    };
  `;
  // Rearm from the first file's timer chain when the next module has loaded.
  // A process-end scan alone sees nothing because the second test clears both sets.
  writeFileSync(
    join(dirs.root, "leaking.test.ts"),
    testFile(`${start}
      globalThis.cleanPrevious = clean;
      function retry() {
        if (!globalThis.nextLoaded) return setImmediate(retry);
        clearTimeout(deadline);
        deadline = setTimeout(() => {}, 60_000).unref();
        globalThis.rearmed = true;
      }
      setImmediate(retry);
    `)
  );

  const { output, exitCode } = await runTestFile(
    dirs,
    `globalThis.nextLoaded = true;\n${testFile(`
      expect(globalThis.rearmed).toBe(true);
      await globalThis.cleanPrevious();
      ${start}
      await clean();
    `)}`,
    { args: ["./leaking.test.ts"] }
  );

  expect(exitCode).toBe(0);
  const reports = output.split("\n").filter((line) => line.startsWith("[test-leak]"));
  expect(reports).toEqual([
    expect.stringMatching(/leaking\.test\.ts interval=1 timeout=1 child=1/),
  ]);
});

describe("tests/setup.ts removes the state folder it created", () => {
  const endings = [
    { ending: "passes", body: "expect(1).toBe(1);", exitCode: 0 },
    { ending: "fails", body: "expect(1).toBe(2);", exitCode: 1 },
    {
      ending: "is stopped by --timeout",
      body: "await Bun.sleep(60_000);",
      exitCode: 1,
      args: ["--timeout=200"],
    },
    { ending: "calls process.exit", body: "process.exit(3);", exitCode: 3 },
  ];

  test.each(endings)("when the test $ending", async ({ body, exitCode, args }) => {
    const where = makeRoot();
    const run = await runTestFile(where, testFile(body), { args });

    expect(run.exitCode).toBe(exitCode);
    // The folder was there and in use, so an empty result below means it was removed.
    expect(String(run.seen.state)).toStartWith(join(where.tmp, STATE_PREFIX));
    expect(run.left).toEqual([]);
  });

  test("only after a child process that the test file waits for has written to it", async () => {
    const where = makeRoot();
    writeFileSync(
      join(where.root, "late-child.ts"),
      `import { appendFileSync } from "node:fs";
       await Bun.sleep(300);
       appendFileSync(\`\${process.env.MINSKY_STATE_DIR}/late.jsonl\`, "{}\\n");`
    );
    const run = await runTestFile(
      where,
      `import { writeFileSync } from "node:fs";
       import { afterAll, expect, test } from "bun:test";
       let child: ReturnType<typeof Bun.spawn> | undefined;
       afterAll(async () => {
         const childExit = await child?.exited;
         writeFileSync(process.env.SEEN ?? "", JSON.stringify({ childExit }));
       });
       test("starts a child", () => {
         child = Bun.spawn(["bun", "./late-child.ts"], { env: process.env });
         expect(child.pid).toBeGreaterThan(0);
       });`
    );

    expect(run.exitCode).toBe(0);
    // The child does not create the folder, so it exits 0 only if the folder was still there.
    expect(run.seen.childExit).toBe(0);
    expect(run.left).toEqual([]);
  });
});

/**
 * Starts a Bun child on a script that is large enough for Bun's transpiler cache (above about
 * 50 KB), once with the environment of the test process and once with one that the test built.
 */
const START_BUN_CHILDREN = `
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "bun:test";
test("case", () => {
  const large = join(process.cwd(), "large.ts");
  writeFileSync(large, "export const filler = [\\n" + "  1234,\\n".repeat(15000) + "];\\n");
  const ownHome = join(process.cwd(), "own-home");
  mkdirSync(ownHome);
  const inherited = Bun.spawnSync(["bun", large]);
  const built = Bun.spawnSync(["bun", large], { env: { PATH: process.env.PATH, HOME: ownHome } });
  writeFileSync(
    process.env.SEEN ?? "",
    JSON.stringify({
      state: process.env.MINSKY_STATE_DIR,
      exitCodes: [inherited.exitCode, built.exitCode],
      home: readdirSync(process.env.HOME ?? ""),
      ownHome: readdirSync(ownHome),
    })
  );
});
`;

describe("tests/setup.ts keeps Bun's transpiler cache out of the homes of a run", () => {
  // The home of a test process is new and is removed with the state folder. A child that outlives
  // the run and writes its cache there afterwards would make the folder again, for good.
  test("a Bun child of a test writes no cache into the run's home or into one the test made", async () => {
    const where = makeRoot();
    const run = await runTestFile(where, START_BUN_CHILDREN);

    expect(run.exitCode).toBe(0);
    expect(run.seen.exitCodes).toEqual([0, 0]);
    expect(run.seen.home).toEqual([".config"]);
    expect(run.seen.ownHome).toEqual([]);
    expect(run.left).toEqual([]);
  });

  test("a cache folder that the caller names is used and stays the caller's", async () => {
    const where = makeRoot();
    const cache = join(where.root, "cache");
    const run = await runTestFile(where, START_BUN_CHILDREN, {
      env: { BUN_RUNTIME_TRANSPILER_CACHE_PATH: cache },
    });

    expect(run.exitCode).toBe(0);
    expect(run.seen.home).toEqual([".config"]);
    expect(readdirSync(cache).length).toBeGreaterThan(0);
  });
});

describe("tests/setup.ts leaves an inherited state folder alone", () => {
  const INHERITED = `${STATE_PREFIX}parent`;

  const callers = [
    { set: "MINSKY_STATE_DIR only", names: ["MINSKY_STATE_DIR"] },
    { set: "both variables", names: ["MINSKY_STATE_DIR", "XDG_STATE_HOME"] },
  ];

  test.each(callers)("when the caller set $set", async ({ names }) => {
    const where = makeRoot();
    const inherited = join(where.tmp, INHERITED);
    mkdirSync(inherited);
    const env = Object.fromEntries(names.map((name) => [name, inherited]));
    const run = await runTestFile(where, testFile("expect(1).toBe(1);"), { env });

    expect(run.exitCode).toBe(0);
    expect(run.seen.state).toBe(inherited);
    // Its own folder, made for a variable the caller left out, is gone; the caller's is not.
    expect(run.left).toEqual([INHERITED]);
    expect(existsSync(join(inherited, "written-by-the-test.json"))).toBe(true);
  });
});

describe("tests/setup.ts makes a process.exit inside a test process fail the run", () => {
  test("when a test calls it with exit code 0", async () => {
    const run = await runTestFile(makeRoot(), testFile("process.exit(0);"));

    expect(run.exitCode).toBe(1);
    expect(run.output).toContain("process.exit(0) was called inside the test process");
    expect(run.output).toMatch(/Called from:\n +at .*case\.test\.ts:\d+/);
    expect(run.left).toEqual([]);
  });

  test("and names the earlier test file whose timer calls it", async () => {
    const where = makeRoot();
    // Each callback ends in a tail call, as in src/mcp/server.ts, so the stack at the call is empty
    // and only the timers lead back to this file. It leaves once the later file's test runs.
    writeFileSync(
      join(where.root, "earlier.test.ts"),
      `import { expect, test } from "bun:test";
       const leave = (): never => process.exit(0);
       const poll = (): unknown => setTimeout(() => (globalThis.caseRuns ? leave() : poll()), 5);
       test("starts a timer", () => {
         setTimeout(() => poll(), 5);
         expect(leave).toBeFunction();
       });`
    );
    const run = await runTestFile(
      where,
      testFile("globalThis.caseRuns = true; await Bun.sleep(5_000);"),
      { args: ["./earlier.test.ts"] }
    );

    expect(run.exitCode).toBe(1);
    expect(run.output).toMatch(/while \S*case\.test\.ts ran\.\n/);
    expect(run.output).toMatch(
      /The first timer in that chain was a timer created while \S*earlier\.test\.ts ran:\n +at .*earlier\.test\.ts:5:/
    );
  });

  test("but leaves a script alone that only loads the preload", async () => {
    const { root, tmp } = makeRoot();
    // Plain scripts still get the child environment wrapper, with no test hooks to drain records.
    writeFileSync(
      join(root, "script.ts"),
      `const child = Bun.spawn([process.execPath, "-e",
         "process.exit(process.env.MINSKY_TEST_IGNORE_LOCAL_FILES_IN ? 0 : 1)"
       ], { env: {} });
       process.exit(await child.exited);`
    );
    const script = Bun.spawn(["bun", "--preload", SETUP, "./script.ts"], {
      cwd: root,
      env: { PATH: process.env.PATH, HOME: join(root, "home"), TMPDIR: tmp },
      stdout: "ignore",
      stderr: "pipe",
    });

    expect(await new Response(script.stderr).text()).toBe("");
    expect(await script.exited).toBe(0);
  });
});
