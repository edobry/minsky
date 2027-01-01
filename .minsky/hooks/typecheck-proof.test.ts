// Tests for typecheck-proof.ts and for its use by typecheck-on-stop.ts: a passed type check
// is reused while the tree is the same, and never otherwise.
//
// The subject is files, git and processes, so every test works on a throw-away git
// repository under a fresh mkdtemp directory, with its own state folder and HOME. The
// checker is a small shell script that counts its starts; what is tested is WHEN the hook
// starts it, not what a compiler reports (typecheck-on-stop.test.ts runs the real one).
/* eslint-disable custom/no-real-fs-in-tests -- see file-header note above */
import { afterAll, describe, expect, test } from "bun:test";
import { POLL_MS, takeMachineSlot, takeMachineSlotSync } from "../../src/utils/machine-slots";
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
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  checkEditedRoot,
  checkRootWithProof,
  fingerprintRoot,
  parseStatus,
  proofPaths,
  readProof,
  typecheckRunLogPath,
} from "./typecheck-proof";
import { repeatStateFile, retainedRootsFile } from "./typecheck-on-stop";
import { execSync, resolveTsgoBinary, typecheckRootsStateFile } from "./types";
import type { ExecOptions, ExecResult } from "./types";

const PROOF_AFTER_WAIT = "proof-after-wait";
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
  const pkg = join(
    root,
    "node_modules",
    "@typescript",
    `typescript-${process.platform}-${process.arch}`
  );
  mkdirSync(join(pkg, "lib"), { recursive: true });
  mkdirSync(control);
  const checker = join(pkg, "lib", process.platform === "win32" ? "tsc.exe" : "tsc");
  writeFileSync(checker, checkerScript(control));
  chmodSync(checker, 0o755);
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "fakets", version: "1.0.0" }));
  expect(resolveTsgoBinary(root)).toBe(checker);
  writeFileSync(join(root, ".gitignore"), "node_modules\nvirtual-*.test.ts\nout\n");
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
    checker,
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
  test("Stop reuses an edit check, then reports diagnostics if the input changes", async () => {
    const p = makeProject();
    const file = join(p.root, "a.ts");
    const edit = Bun.spawn(["bun", join(import.meta.dir, "typecheck-on-edit.ts")], {
      stdin: new Blob([
        JSON.stringify({
          session_id: p.sessionId,
          cwd: p.root,
          tool_name: "Edit",
          tool_input: { file_path: file },
        }),
      ]),
      env: { ...p.env, CLAUDE_PROJECT_DIR: p.root },
    });

    expect(await edit.exited).toBe(0);
    expect((await stop(p)).exitCode).toBe(0);
    expect(outcomes(p)).toEqual(["checked-pass", "proof"]);
    expect(starts(p)).toBe(1);

    writeFileSync(file, "const bad: number = 'wrong';");
    writeFileSync(join(p.control, "fail"), "");
    const changed = await stop(p);
    expect(changed.exitCode).toBe(2);
    expect(changed.stderr).toContain("TS2322");
    expect(outcomes(p)).toEqual(["checked-pass", "proof", "checked-fail"]);
    expect(starts(p)).toBe(2);
  });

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
            join(dirname(p.checker), "..", "package.json"),
            JSON.stringify({ name: "fakets", version: "2.0.0" })
          ),
      ],
      ["the native executable changed in place", () => appendFileSync(p.checker, "# revision\n")],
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
    expect(seen.filter((o) => o === "proof" || o === PROOF_AFTER_WAIT)).toHaveLength(9);
    expect(existsSync(proofPaths(p.root, p.env).lock)).toBe(false);
  }, 60_000);

  test("a holder that died is replaced: the next stop takes its lock and checks", async () => {
    const p = makeProject();
    const dead = Bun.spawnSync(["true"]);
    expect(dead.exitCode).toBe(0);
    const { lock } = proofPaths(p.root, p.env);
    mkdirSync(dirname(lock), { recursive: true });
    writeFileSync(
      lock,
      JSON.stringify({ pid: dead.pid, token: "gone", expiresAt: Date.now() + 60_000 })
    );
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
  test("waits for an async compiler and holds a place only during a real launch", async () => {
    const p = makeProject();
    const places = { dir: p.control, defaultLimit: 1 };
    const holder = await takeMachineSlot({ ...places, waitUntil: 0 });
    const { calls, exec } = countingExec(p);
    let at = 0;
    let heldDuringLaunch = false;
    const run = () =>
      checkRootWithProof({
        root: p.root,
        checker: p.checker,
        waitDeadlineMs: 1000,
        timeoutMs: 15_000,
        deps: {
          places,
          env: { ...p.env, CI: undefined },
          now: () => at,
          sleep(ms) {
            at += ms;
            holder.release();
          },
          exec(cmd, options) {
            if (cmd[0] === p.checker) {
              const next = takeMachineSlotSync({ ...places, waitUntil: 0 });
              heldDuringLaunch = next.without === "wait-limit";
              next.release();
              expect(options?.timeout).toBe(15_000);
            }
            return exec(cmd, options);
          },
        },
      });
    try {
      const result = run();
      expect(result).toMatchObject({ kind: "pass", via: "check", waitedForPlaceMs: POLL_MS });
      expect(heldDuringLaunch).toBe(true);
      const next = await takeMachineSlot({ ...places, waitUntil: 0 });
      try {
        expect(next.held).toBe(true);
        expect(run().via).toBe("proof");
        expect(at).toBe(POLL_MS);
        expect(calls.checker).toBe(1);
      } finally {
        next.release();
      }
    } finally {
      holder.release();
    }
  });

  test("reports a slow edit error even when every place is taken", async () => {
    const p = makeProject();
    const places = { dir: p.control, defaultLimit: 1 };
    const holder = await takeMachineSlot({ ...places, waitUntil: 0 });
    const diagnostic = "a.ts(1,7): error TS2322: wrong type";
    let elapsed = 0;
    const compileMs = 23_000;
    try {
      const result = checkEditedRoot(p.root, p.checker, {
        places,
        env: p.env,
        now: () => elapsed,
        sleep: (ms) => {
          elapsed += ms;
        },
        exec(cmd, options) {
          if (cmd[0] === "git") return execSync(cmd, options);
          expect(options?.timeout).toBeUndefined();
          elapsed += compileMs;
          return { exitCode: 2, stdout: diagnostic, stderr: "" };
        },
      });

      expect(result).toMatchObject({
        via: "check",
        kind: "fail",
        output: diagnostic,
        waitedForPlaceMs: 0,
        ranWithoutPlace: "wait-limit",
      });
      expect(elapsed).toBe(compileMs);
      expect(elapsed).toBeLessThan(30_000);
    } finally {
      holder.release();
    }
  });

  test("does not reuse a late proof for an input that changed in the queue", () => {
    const p = makeProject();
    const { proof, lock } = proofPaths(p.root, p.env);
    const fp = fingerprintRoot(p.root, p.checker);
    if (!fp.ok) throw new Error(fp.reason);
    mkdirSync(dirname(lock), { recursive: true });
    writeFileSync(lock, JSON.stringify({ pid: process.pid, token: "holder", expiresAt: 30_000 }));
    const { exec, calls } = countingExec(p, { exitCode: 2 });
    let at = 0;

    const result = checkRootWithProof({
      root: p.root,
      checker: p.checker,
      waitDeadlineMs: 1000,
      deps: {
        env: p.env,
        places: { dir: p.control, defaultLimit: 1 },
        now: () => at,
        sleep(ms) {
          at += ms;
          writeFileSync(join(p.root, "a.ts"), "const bad: number = 'wrong';");
          writeFileSync(proof, JSON.stringify({ v: 1, fingerprint: fp.value }));
          rmSync(lock);
        },
        exec(cmd, options) {
          if (cmd[0] === p.checker) expect(existsSync(lock)).toBe(true);
          return exec(cmd, options);
        },
      },
    });

    expect(result).toMatchObject({ kind: "fail", via: "check", proofWritten: false });
    expect(calls.checker).toBe(1);
    expect(existsSync(lock)).toBe(false);
  });

  test("waits for the new holder after a late proof no longer matches", () => {
    const p = makeProject();
    const { proof, lock } = proofPaths(p.root, p.env);
    const fp = fingerprintRoot(p.root, p.checker);
    if (!fp.ok) throw new Error(fp.reason);
    mkdirSync(dirname(lock), { recursive: true });
    const holder = (token: string) =>
      writeFileSync(lock, JSON.stringify({ pid: process.pid, token, expiresAt: 30_000 }));
    holder("old");
    const { exec, calls } = countingExec(p, { exitCode: 2 });
    let at = 0;
    let polls = 0;
    const result = checkRootWithProof({
      root: p.root,
      checker: p.checker,
      waitDeadlineMs: 1000,
      deps: {
        env: p.env,
        places: { dir: p.control, defaultLimit: 1 },
        now: () => at,
        sleep(ms) {
          at += ms;
          if (++polls === 1) {
            writeFileSync(join(p.root, "a.ts"), "export const a = 2;");
            writeFileSync(proof, JSON.stringify({ v: 1, fingerprint: fp.value }));
            holder("new");
          } else {
            const next = fingerprintRoot(p.root, p.checker);
            if (!next.ok) throw new Error(next.reason);
            writeFileSync(proof, JSON.stringify({ v: 1, fingerprint: next.value }));
          }
        },
        exec,
      },
    });

    expect(result).toMatchObject({ kind: "pass", via: PROOF_AFTER_WAIT });
    expect(calls.checker).toBe(0);
    expect(polls).toBe(2);
    expect(existsSync(lock)).toBe(true);
  });

  test("proof and admission waits share one deadline and a fallback reports the error", async () => {
    const p = makeProject();
    const places = { dir: p.control, defaultLimit: 1 };
    const { lock } = proofPaths(p.root, p.env);
    mkdirSync(dirname(lock), { recursive: true });
    writeFileSync(lock, JSON.stringify({ pid: process.pid, token: "holder", expiresAt: 30_000 }));
    const holder = await takeMachineSlot({ ...places, waitUntil: 0 });
    const diagnostic = "a.ts(1,7): error TS2322: wrong type";
    let at = 0;
    const deadline = 313;
    try {
      const result = checkRootWithProof({
        root: p.root,
        checker: p.checker,
        waitDeadlineMs: deadline,
        deps: {
          env: p.env,
          places,
          now: () => at,
          sleep(ms) {
            at += ms;
            rmSync(lock, { force: true });
          },
          exec: (cmd, options) =>
            cmd[0] === "git"
              ? execSync(cmd, options)
              : { exitCode: 1, stdout: diagnostic, stderr: "" },
        },
      });

      expect(at).toBe(deadline);
      expect(result).toMatchObject({
        kind: "fail",
        output: diagnostic,
        via: "check",
        ranWithoutPlace: "wait-limit",
        proofWritten: false,
      });
      expect(result.waitedMs).toBeGreaterThan(0);
      expect(result.waitedForPlaceMs).toBe(deadline - result.waitedMs);
    } finally {
      holder.release();
    }
  });

  test.each(["fail", "timeout", "throw"])("releases the place and proof lock on %s", (kind) => {
    const p = makeProject();
    const places = { dir: p.control, defaultLimit: 1 };
    const run = () =>
      checkRootWithProof({
        root: p.root,
        checker: p.checker,
        waitDeadlineMs: 0,
        deps: {
          env: p.env,
          places,
          exec(cmd, options) {
            if (cmd[0] === "git") return execSync(cmd, options);
            if (kind === "throw") throw new Error("spawn failed");
            return { exitCode: 1, stdout: "", stderr: "invalid", timedOut: kind === "timeout" };
          },
        },
      });
    if (kind === "throw") expect(run).toThrow("spawn failed");
    else expect(run()).toMatchObject({ kind, via: "check", proofWritten: false });
    const { proof, lock } = proofPaths(p.root, p.env);
    expect(readProof(proof)).toBeNull();
    expect(existsSync(lock)).toBe(false);
    const next = takeMachineSlotSync({ ...places, waitUntil: 0 });
    next.release();
    expect(next.held).toBe(true);
  });

  test("shares a pass only when the actual checker options match", () => {
    const p = makeProject();
    const commands: string[][] = [];
    const exec = (cmd: string[], options?: ExecOptions): ExecResult => {
      if (cmd[0] === "git") return execSync(cmd, options);
      commands.push(cmd);
      return { exitCode: 0, stdout: "", stderr: "" };
    };
    const run = (CI: string | undefined) =>
      checkRootWithProof({
        root: p.root,
        checker: p.checker,
        waitDeadlineMs: 0,
        deps: { exec, env: { ...p.env, CI } },
      });

    // Seed the old --noEmit-only pass, then change options without touching the tree.
    expect(run("true").via).toBe("check");
    expect(run(undefined).via).toBe("check");
    expect(run("false").via).toBe("proof");
    expect(run("1").via).toBe("check");
    expect(commands).toEqual([
      [p.checker, "--noEmit"],
      [p.checker, "--noEmit", "--checkers", "2"],
      [p.checker, "--noEmit"],
    ]);
  });

  test("waits for a live holder, and passes on the proof once it arrives", () => {
    const p = makeProject();
    const { calls, exec } = countingExec(p);
    const { proof, lock } = proofPaths(p.root, p.env);
    const fp = fingerprintRoot(p.root, p.checker);
    if (!fp.ok) throw new Error(fp.reason);
    mkdirSync(dirname(lock), { recursive: true });
    writeFileSync(lock, JSON.stringify({ pid: process.pid, token: "holder", expiresAt: 30_000 }));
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
    expect(result).toMatchObject({ kind: "pass", via: PROOF_AFTER_WAIT, waitedMs: 600 });
    expect(calls.checker).toBe(0);
  });

  test("checks for itself when the holder's proof does not come before the wait limit", () => {
    const p = makeProject();
    const { calls, exec } = countingExec(p);
    const { lock } = proofPaths(p.root, p.env);
    mkdirSync(dirname(lock), { recursive: true });
    writeFileSync(lock, JSON.stringify({ pid: process.pid, token: "holder", expiresAt: 30_000 }));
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

  test("a holder past the time it set for itself is replaced even though its pid is alive", () => {
    const p = makeProject();
    const { calls, exec } = countingExec(p);
    const { lock } = proofPaths(p.root, p.env);
    mkdirSync(dirname(lock), { recursive: true });
    writeFileSync(lock, JSON.stringify({ pid: process.pid, token: "holder", expiresAt: 25_000 }));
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

  test("a proof used at once reports no waiting, however long the fingerprint took", () => {
    const p = makeProject();
    let clock = 1_000;
    // Every command, git included, takes half a second on this clock.
    const exec = (cmd: string[], options?: ExecOptions): ExecResult => {
      clock += 500;
      return cmd[0] === "git" ? execSync(cmd, options) : { exitCode: 0, stdout: "", stderr: "" };
    };
    const run = () =>
      checkRootWithProof({
        root: p.root,
        checker: p.checker,
        waitDeadlineMs: 0,
        deps: { exec, env: p.env, now: () => clock },
      });
    expect(run()).toMatchObject({ via: "check", proofWritten: true, waitedMs: 0 });
    expect(run()).toMatchObject({ kind: "pass", via: "proof", waitedMs: 0 });
  });

  test("without a fingerprint it still queues behind a running check, then checks itself", () => {
    const p = makeProject();
    const { calls, exec } = countingExec(p, { gitTimesOut: true });
    const { proof, lock } = proofPaths(p.root, p.env);
    mkdirSync(dirname(lock), { recursive: true });
    writeFileSync(lock, JSON.stringify({ pid: process.pid, token: "holder", expiresAt: 30_000 }));
    let clock = 0;
    const result = checkRootWithProof({
      root: p.root,
      checker: p.checker,
      timeoutMs: 15_000,
      waitDeadlineMs: 2_000,
      deps: {
        exec,
        env: p.env,
        now: () => clock,
        isAlive: () => true,
        sleep: (ms) => {
          clock += ms;
          // A proof appears, but one that this caller cannot compare with anything.
          writeFileSync(proof, JSON.stringify({ v: 1, fingerprint: "0".repeat(64) }));
        },
      },
    });
    expect(result).toMatchObject({ kind: "pass", via: "check", proofWritten: false });
    expect(result.note).toContain("no fingerprint");
    expect(calls.checker).toBe(1);
    expect(clock).toBe(2_000);
  });

  test("a listed file changed and changed back during the check leaves no proof", () => {
    const p = makeProject();
    const file = join(p.root, "new.ts");
    const original = "export const k = 1;\n";
    writeFileSync(file, original);
    const exec = (cmd: string[], options?: ExecOptions): ExecResult => {
      if (cmd[0] === "git") return execSync(cmd, options);
      // The checker may have read the other content; afterwards the file looks as before.
      writeFileSync(file, "export const n: number = 'x';\n");
      writeFileSync(file, original);
      return { exitCode: 0, stdout: "", stderr: "" };
    };
    const result = checkRootWithProof({
      root: p.root,
      checker: p.checker,
      waitDeadlineMs: 0,
      deps: { exec, env: p.env },
    });
    expect(result).toMatchObject({ kind: "pass", via: "check", proofWritten: false });
    expect(result.note).toContain("changed during the check");
    expect(readProof(proofPaths(p.root, p.env).proof)).toBeNull();
  });
});

describe("fingerprintRoot Git status", () => {
  test("disables parallel preload only for the full status scan and rejects a failed scan", () => {
    const calls: string[][] = [];
    const exec = (cmd: string[]): ExecResult => {
      calls.push(cmd);
      return cmd.includes("rev-parse")
        ? { exitCode: 0, stdout: "/project\nhead", stderr: "", timedOut: false }
        : { exitCode: 1, stdout: "", stderr: "status failed", timedOut: false };
    };

    const result = fingerprintRoot("/project", "/checker", exec);

    expect(calls.filter((cmd) => cmd.includes("core.preloadIndex=false"))).toEqual([
      [
        "git",
        "-c",
        "core.preloadIndex=false",
        "--no-optional-locks",
        "status",
        "--porcelain=v2",
        "-z",
        "--untracked-files=all",
        "--ignored=matching",
      ],
    ]);
    expect(result).toEqual({ ok: false, reason: "git status failed" });
  });
});

describe("fingerprintRoot and ignored directories", () => {
  const GEN_1 = "export const g = 1;\n";
  const GEN_2 = "export const g = 2;\n";
  const value = (p: Project, maxWalkEntries?: number) => {
    const fp = fingerprintRoot(p.root, p.checker, execSync, maxWalkEntries);
    return fp.ok ? fp.value : `no fingerprint: ${fp.reason}`;
  };

  test("an ignored directory the tsconfig cannot take files from is neither walked nor counted", () => {
    const p = makeProject(); // its tsconfig names two files and nothing else
    mkdirSync(join(p.root, "out", "deep"), { recursive: true });
    writeFileSync(join(p.root, "out", "deep", "gen.ts"), GEN_1);
    const before = value(p);
    writeFileSync(join(p.root, "out", "deep", "gen.ts"), GEN_2);
    for (let i = 0; i < 20; i++) writeFileSync(join(p.root, "out", `f${i}.js`), "");
    expect(value(p)).toBe(before);
    // However large it is: not one entry of it is visited.
    expect(value(p, 0)).toBe(before);
  });

  test("one under `include` counts, one under a plain `exclude` does not", () => {
    const p = makeProject();
    writeFileSync(
      join(p.root, "tsconfig.json"),
      `{ // comments are allowed here\n "include": ["src", "svc/*/deploy.ts"], "exclude": ["src/web"] }`
    );
    for (const dir of ["src/out", "src/web/out", "svc/a/out", "elsewhere/out"]) {
      mkdirSync(join(p.root, dir), { recursive: true });
      writeFileSync(join(p.root, dir, "gen.ts"), GEN_1);
    }
    const first = value(p);
    for (const dir of ["src/web/out", "svc/a/out", "elsewhere/out"]) {
      writeFileSync(join(p.root, dir, "gen.ts"), GEN_2);
    }
    expect(value(p)).toBe(first);
    writeFileSync(join(p.root, "src/out/gen.ts"), GEN_2);
    expect(value(p)).not.toBe(first);
    // Only the reachable directory is walked, and too many entries there give no fingerprint.
    expect(value(p, 0)).toContain("no fingerprint");
  });

  test("a tsconfig that cannot be read for `include` makes every ignored directory count", () => {
    const p = makeProject();
    writeFileSync(join(p.root, "tsconfig.json"), JSON.stringify({ extends: "./base.json" }));
    mkdirSync(join(p.root, "out"));
    writeFileSync(join(p.root, "out", "gen.ts"), GEN_1);
    const first = value(p);
    writeFileSync(join(p.root, "out", "gen.ts"), GEN_2);
    expect(value(p)).not.toBe(first);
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
