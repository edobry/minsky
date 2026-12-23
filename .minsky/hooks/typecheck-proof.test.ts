// Tests for typecheck-proof.ts and for its use by typecheck-on-stop.ts: a passed type check
// is reused while the tree is the same, and never otherwise.
//
// The subject is files, git and processes, so every test works on a throw-away git
// repository under a fresh mkdtemp directory, with its own state folder and HOME. The
// checker is a small shell script that counts its starts; what is tested is WHEN the hook
// starts it, not what a compiler reports (typecheck-on-stop.test.ts runs the real one).
/* eslint-disable custom/no-real-fs-in-tests -- see file-header note above */
import { afterAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  checkRootWithProof,
  fingerprintRoot,
  parseStatus,
  proofPaths,
  readProof,
  typecheckRunLogPath,
} from "./typecheck-proof";
import { repeatStateFile, retainedRootsFile } from "./typecheck-on-stop";
import { execSync, typecheckRootsStateFile } from "./types";
import type { ExecOptions, ExecResult } from "./types";

const HOOK_PATH = join(import.meta.dir, "typecheck-on-stop.ts");
const scratch = mkdtempSync(join(tmpdir(), "typecheck-proof-"));
const home = join(scratch, "home");
mkdirSync(home);
const createdStateFiles: string[] = [];

afterAll(() => {
  for (const f of createdStateFiles) {
    rmSync(f, { force: true });
    rmSync(repeatStateFile(f), { force: true });
    rmSync(retainedRootsFile(f), { force: true });
  }
  rmSync(scratch, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): void {
  const r = Bun.spawnSync(
    [
      "git",
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "core.hooksPath=/dev/null",
      ...args,
    ],
    { cwd, env: { ...process.env, HOME: home }, stderr: "pipe" }
  );
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr.toString()}`);
}

interface Project {
  root: string;
  /** Files here steer the fake checker; it is outside the repository. */
  control: string;
  stateDir: string;
  checker: string;
  sessionId: string;
  env: NodeJS.ProcessEnv;
}

/** A checker that records each start and can be told to fail, to wait, or to edit a file. */
function checkerScript(control: string): string {
  return [
    "#!/bin/sh",
    `C='${control}'`,
    'echo start >> "$C/starts"',
    'if [ -e "$C/wait-for-gate" ]; then while [ ! -e "$C/gate" ]; do sleep 0.05; done; fi',
    'if [ -e "$C/edit-during" ]; then rm "$C/edit-during"; echo "// edited mid-check" >> a.ts; fi',
    "if [ -e \"$C/fail\" ]; then echo \"a.ts(1,7): error TS2322: Type 'string' is not assignable to type 'number'.\"; exit 1; fi",
    "exit 0",
    "",
  ].join("\n");
}

let projectCount = 0;
function makeProject(): Project {
  const base = join(scratch, `p${++projectCount}`);
  const root = join(base, "repo");
  const control = join(base, "control");
  const stateDir = join(base, "state");
  const pkg = join(root, "node_modules", "fakets");
  mkdirSync(join(pkg, "bin"), { recursive: true });
  mkdirSync(join(root, "node_modules", ".bin"));
  mkdirSync(control);
  const checker = join(pkg, "bin", "tsgo");
  writeFileSync(checker, checkerScript(control));
  chmodSync(checker, 0o755);
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "fakets", version: "1.0.0" }));
  symlinkSync("../fakets/bin/tsgo", join(root, "node_modules", ".bin", "tsgo"));
  writeFileSync(join(root, ".gitignore"), "node_modules\nvirtual-*.test.ts\n");
  writeFileSync(join(root, "tsconfig.json"), JSON.stringify({ files: ["a.ts", "c.ts"] }));
  writeFileSync(join(root, "a.ts"), "export const a = 1;\n");
  writeFileSync(join(root, "c.ts"), "export const c = 1;\n");
  writeFileSync(join(root, "bun.lock"), "lock 1\n");
  git(root, "init", "-q");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "init");
  const sessionId = `proof-test-${randomUUID()}`;
  createdStateFiles.push(typecheckRootsStateFile(sessionId, undefined));
  return {
    root,
    control,
    stateDir,
    checker: join(root, "node_modules", ".bin", "tsgo"),
    sessionId,
    env: { ...process.env, HOME: home, MINSKY_STATE_DIR: stateDir },
  };
}

function starts(p: Project): number {
  const file = join(p.control, "starts");
  return existsSync(file) ? readFileSync(file, "utf-8").split("\n").filter(Boolean).length : 0;
}

function outcomes(p: Project): string[] {
  const file = typecheckRunLogPath(p.env);
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf-8")
    .split("\n")
    .filter(Boolean)
    .map((l) => (JSON.parse(l) as { outcome: string }).outcome);
}

/** One Stop of a turn that edited nothing: the hook falls back to `cwd`, as every chat does. */
async function stop(p: Project): Promise<{ exitCode: number; stderr: string }> {
  const proc = Bun.spawn(["bun", HOOK_PATH], {
    stdin: new Blob([
      JSON.stringify({
        session_id: p.sessionId,
        cwd: p.root,
        hook_event_name: "Stop",
        stop_hook_active: false,
      }),
    ]),
    stdout: "pipe",
    stderr: "pipe",
    env: p.env,
  });
  const [, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exitCode, stderr };
}

/** Wait for a condition that another process brings about; the test's own timeout bounds it. */
async function until(condition: () => boolean): Promise<void> {
  while (!condition()) await Bun.sleep(20);
}

// ---------------------------------------------------------------------------
// The hook: when does the checker start?
// ---------------------------------------------------------------------------

describe("typecheck-on-stop reuses a pass for an unchanged tree", () => {
  test("two stops in a row without a change start the checker once, and the log says which", async () => {
    const p = makeProject();
    expect((await stop(p)).exitCode).toBe(0);
    expect((await stop(p)).exitCode).toBe(0);
    expect((await stop(p)).exitCode).toBe(0);
    expect(starts(p)).toBe(1);
    expect(outcomes(p)).toEqual(["checked-pass", "proof", "proof"]);
  });

  test("every change that can alter the result starts the checker again, exactly once", async () => {
    const p = makeProject();
    await stop(p);
    expect(starts(p)).toBe(1);

    const changes: Array<[string, () => void | Promise<void>]> = [
      [
        "a tracked file edited",
        () => appendFileSync(join(p.root, "a.ts"), "export const b = 2;\n"),
      ],
      ["a new file", () => writeFileSync(join(p.root, "new.ts"), "export const n = 1;\n")],
      ["a tracked file deleted", () => rmSync(join(p.root, "c.ts"))],
      [
        "a tsconfig changed",
        () => writeFileSync(join(p.root, "tsconfig.json"), JSON.stringify({ files: ["a.ts"] })),
      ],
      ["another commit", () => git(p.root, "commit", "-q", "-am", "second")],
      ["the lockfile changed", () => writeFileSync(join(p.root, "bun.lock"), "lock 2\n")],
      [
        "another checker version",
        () =>
          writeFileSync(
            join(p.root, "node_modules", "fakets", "package.json"),
            JSON.stringify({ name: "fakets", version: "2.0.0" })
          ),
      ],
      ["a package installed", () => mkdirSync(join(p.root, "node_modules", "left-pad"))],
      [
        "an ignored source file",
        () => writeFileSync(join(p.root, "virtual-x.test.ts"), "export const v = 1;\n"),
      ],
      [
        "an edit that keeps size and modification time",
        async () => {
          // A file git already lists as new: nothing but its content can tell the edit.
          const file = join(p.root, "new.ts");
          // A whole-second time that can be set again exactly. Setting it changes no content,
          // so the proof still holds.
          const fixed = new Date(1_700_000_000_000);
          utimesSync(file, fixed, fixed);
          const startsBefore = starts(p);
          await stop(p);
          expect(starts(p)).toBe(startsBefore);
          const before = statSync(file);
          const text = readFileSync(file, "utf-8");
          writeFileSync(file, text.replace("const n = 1", "const n = 7"));
          utimesSync(file, fixed, fixed);
          expect(statSync(file).size).toBe(before.size);
          expect(statSync(file).mtimeMs).toBe(before.mtimeMs);
        },
      ],
    ];

    let expected = 1;
    for (const [name, change] of changes) {
      await change();
      expect((await stop(p)).exitCode).toBe(0);
      expect(`${name}: ${starts(p)}`).toBe(`${name}: ${++expected}`);
      // ...and the new state is proven in its turn.
      await stop(p);
      expect(`${name}, again: ${starts(p)}`).toBe(`${name}, again: ${expected}`);
    }

    // A file the checker never reads does not cost a check.
    writeFileSync(join(p.root, "notes.md"), "notes\n");
    await stop(p);
    expect(starts(p)).toBe(expected);
  }, 120_000);

  test("a tree with a type error blocks every time; a failure is never reused", async () => {
    const p = makeProject();
    writeFileSync(join(p.control, "fail"), "");
    const first = await stop(p);
    const second = await stop(p);
    expect([first.exitCode, second.exitCode]).toEqual([2, 2]);
    expect(second.stderr).toContain("error TS2322");
    expect(starts(p)).toBe(2);
    expect(outcomes(p)).toEqual(["checked-fail", "checked-fail"]);
    expect(readProof(proofPaths(p.root, p.env).proof)).toBeNull();
  });

  test("a file edited while the checker runs leaves no proof for the state that was never checked", async () => {
    const p = makeProject();
    writeFileSync(join(p.control, "edit-during"), "");
    expect((await stop(p)).exitCode).toBe(0);
    expect(readProof(proofPaths(p.root, p.env).proof)).toBeNull();
    await stop(p);
    expect(starts(p)).toBe(2);
    expect(outcomes(p)).toEqual(["checked-pass", "checked-pass"]);
  });

  test("ten stops at the same moment without a proof start the checker once", async () => {
    const p = makeProject();
    writeFileSync(join(p.control, "wait-for-gate"), "");
    const runs = Array.from({ length: 10 }, () => stop(p));
    // The one holder is inside the checker; nothing lets it finish before this is seen.
    await until(() => starts(p) >= 1);
    writeFileSync(join(p.control, "gate"), "");
    const results = await Promise.all(runs);
    expect(results.map((r) => r.exitCode)).toEqual(Array.from({ length: 10 }, () => 0));
    expect(starts(p)).toBe(1);
    const seen = outcomes(p);
    expect(seen.filter((o) => o === "checked-pass")).toHaveLength(1);
    expect(seen.filter((o) => o === "proof" || o === "proof-after-wait")).toHaveLength(9);
    expect(existsSync(proofPaths(p.root, p.env).lock)).toBe(false);
  }, 60_000);

  test("a holder that died is replaced: the next stop takes its lock and checks", async () => {
    const p = makeProject();
    const dead = Bun.spawnSync(["true"]);
    expect(dead.exitCode).toBe(0);
    const { lock } = proofPaths(p.root, p.env);
    mkdirSync(dirname(lock), { recursive: true });
    writeFileSync(lock, JSON.stringify({ pid: dead.pid, token: "gone", startedAt: Date.now() }));
    expect((await stop(p)).exitCode).toBe(0);
    expect(starts(p)).toBe(1);
    expect(outcomes(p)).toEqual(["checked-pass"]);
    expect(existsSync(lock)).toBe(false);
    await stop(p);
    expect(starts(p)).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// The library, with the clock and the checker replaced
// ---------------------------------------------------------------------------

/** An exec that answers for the checker itself and passes git through to the real one. */
function countingExec(p: Project, opts: { gitTimesOut?: boolean; exitCode?: number } = {}) {
  const calls = { checker: 0 };
  const exec = (cmd: string[], options?: ExecOptions): ExecResult => {
    if (cmd[0] === "git") {
      return opts.gitTimesOut
        ? { exitCode: 1, stdout: "", stderr: "", timedOut: true }
        : execSync(cmd, options);
    }
    calls.checker++;
    return { exitCode: opts.exitCode ?? 0, stdout: "", stderr: "" };
  };
  return { calls, exec };
}

describe("checkRootWithProof", () => {
  test("waits for a live holder, and passes on the proof once it arrives", () => {
    const p = makeProject();
    const { calls, exec } = countingExec(p);
    const { proof, lock } = proofPaths(p.root, p.env);
    const fp = fingerprintRoot(p.root, p.checker);
    if (!fp.ok) throw new Error(fp.reason);
    mkdirSync(dirname(lock), { recursive: true });
    writeFileSync(lock, JSON.stringify({ pid: process.pid, token: "holder", startedAt: 0 }));
    let clock = 0;
    const result = checkRootWithProof({
      root: p.root,
      checker: p.checker,
      timeoutMs: 15_000,
      waitDeadlineMs: 20_000,
      deps: {
        exec,
        env: p.env,
        now: () => clock,
        isAlive: () => true,
        sleep: (ms) => {
          clock += ms;
          // The holder finishes on the third poll.
          if (clock === 600) writeFileSync(proof, JSON.stringify({ v: 1, fingerprint: fp.value }));
        },
      },
    });
    expect(result).toMatchObject({ kind: "pass", via: "proof-after-wait", waitedMs: 600 });
    expect(calls.checker).toBe(0);
  });

  test("checks for itself when the holder's proof does not come before the wait limit", () => {
    const p = makeProject();
    const { calls, exec } = countingExec(p);
    const { lock } = proofPaths(p.root, p.env);
    mkdirSync(dirname(lock), { recursive: true });
    writeFileSync(lock, JSON.stringify({ pid: process.pid, token: "holder", startedAt: 0 }));
    let clock = 0;
    const result = checkRootWithProof({
      root: p.root,
      checker: p.checker,
      timeoutMs: 15_000,
      waitDeadlineMs: 20_000,
      deps: {
        exec,
        env: p.env,
        now: () => clock,
        isAlive: () => true,
        sleep: (ms) => (clock += ms),
      },
    });
    expect(result.kind).toBe("pass");
    expect(result.via).toBe("check");
    expect(calls.checker).toBe(1);
    expect(clock).toBe(20_000);
    // The other holder's lock is not ours to remove.
    expect(existsSync(lock)).toBe(true);
  });

  test("a holder older than its time limit is replaced even though its pid is alive", () => {
    const p = makeProject();
    const { calls, exec } = countingExec(p);
    const { lock } = proofPaths(p.root, p.env);
    mkdirSync(dirname(lock), { recursive: true });
    writeFileSync(lock, JSON.stringify({ pid: process.pid, token: "holder", startedAt: 0 }));
    const result = checkRootWithProof({
      root: p.root,
      checker: p.checker,
      timeoutMs: 15_000,
      waitDeadlineMs: 0,
      deps: { exec, env: p.env, now: () => 25_001, isAlive: () => true, sleep: () => undefined },
    });
    expect(result).toMatchObject({ kind: "pass", via: "check", proofWritten: true });
    expect(calls.checker).toBe(1);
    expect(existsSync(lock)).toBe(false);
  });

  test("a damaged proof, a failure and a timeout all lead to a check and store nothing", () => {
    const p = makeProject();
    const { proof } = proofPaths(p.root, p.env);
    mkdirSync(dirname(proof), { recursive: true });
    writeFileSync(proof, '{"v":1,"fingerprint":"not a hash"');
    const failing = countingExec(p, { exitCode: 2 });
    const run = (exec: typeof failing.exec) =>
      checkRootWithProof({
        root: p.root,
        checker: p.checker,
        waitDeadlineMs: 0,
        deps: { exec, env: p.env },
      });
    expect(run(failing.exec).kind).toBe("fail");
    expect(run(failing.exec).kind).toBe("fail");
    expect(failing.calls.checker).toBe(2);
    expect(readProof(proof)).toBeNull();

    const timingOut = (cmd: string[], options?: ExecOptions): ExecResult =>
      cmd[0] === "git"
        ? execSync(cmd, options)
        : { exitCode: 1, stdout: "", stderr: "", timedOut: true };
    expect(run(timingOut).kind).toBe("timeout");
    expect(readProof(proof)).toBeNull();
  });

  test("without git, with git timing out, or with no state folder, it checks every time", () => {
    const p = makeProject();

    const slowGit = countingExec(p, { gitTimesOut: true });
    for (let i = 0; i < 2; i++) {
      const r = checkRootWithProof({
        root: p.root,
        checker: p.checker,
        waitDeadlineMs: 0,
        deps: { exec: slowGit.exec, env: p.env },
      });
      expect(r).toMatchObject({ kind: "pass", via: "check", proofWritten: false });
      expect(r.note).toContain("no fingerprint");
    }
    expect(slowGit.calls.checker).toBe(2);

    // Not a repository at all.
    const plain = join(scratch, `plain-${randomUUID()}`);
    mkdirSync(plain);
    expect(fingerprintRoot(plain, p.checker).ok).toBe(false);

    // A state folder that cannot be created: its parent is a file.
    const blocker = join(scratch, `blocker-${randomUUID()}`);
    writeFileSync(blocker, "");
    const noState = countingExec(p);
    for (let i = 0; i < 2; i++) {
      const r = checkRootWithProof({
        root: p.root,
        checker: p.checker,
        waitDeadlineMs: 0,
        deps: { exec: noState.exec, env: { ...p.env, MINSKY_STATE_DIR: join(blocker, "state") } },
      });
      expect(r).toMatchObject({ kind: "pass", via: "check", proofWritten: false });
    }
    expect(noState.calls.checker).toBe(2);
  });
});

describe("parseStatus", () => {
  test("reads changed, renamed, unmerged, untracked and ignored records, spaces in paths included", () => {
    const z = [
      "# branch.oid abc",
      "1 .M N... 100644 100644 100644 aaa bbb src/with space.ts",
      "2 R. N... 100644 100644 100644 aaa bbb R100 new name.ts",
      "old name.ts",
      "u UU N... 100644 100644 100644 100644 aaa bbb ccc both.ts",
      "? fresh.ts",
      "! node_modules/",
      "",
    ].join("\0");
    expect(parseStatus(z)).toEqual({
      changed: ["src/with space.ts", "new name.ts", "old name.ts", "both.ts", "fresh.ts"],
      ignored: ["node_modules/"],
    });
    expect(() => parseStatus("x what")).toThrow();
  });
});
