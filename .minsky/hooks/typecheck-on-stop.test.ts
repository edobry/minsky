// Tests for typecheck-on-stop.ts (mt#5424 — bounded repeat of an unchanged failing check).
//
// Two layers: pure decision functions, then an end-to-end run of the real hook against a
// temporary project with a genuine TS2322, re-running the real compiler on every stop. The
// E2E layer must touch the real filesystem — the hook reads a /tmp state file, spawns tsgo
// in a project root, and writes its fire-log — so the no-real-fs rule is disabled for this
// file; every path it creates is under a fresh mkdtemp dir or a session id unique to the run.
/* eslint-disable custom/no-real-fs-in-tests -- see file-header note above */
import { afterAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  REPEAT_BOUND,
  computeSignature,
  decideStop,
  extractDiagnostics,
  failureIdentity,
  parseRepeatState,
  renderBlock,
  renderUnresolved,
  repeatStateFile,
  retainedRootsFile,
  rootsToRetain,
  selectRoots,
  type RootFailure,
} from "./typecheck-on-stop";
import { typecheckRootsStateFile } from "./types";

/** Marker the block reason carries from the second identical check on. */
const REPEAT_MARKER = "Unchanged error set";

const ROOT = "/work/project";
const TS2322 = `${ROOT}/src/a.ts(1,7): error TS2322: Type 'string' is not assignable to type 'number'.`;
const TS2345 = `${ROOT}/src/b.ts(3,9): error TS2345: Argument of type 'string' is not assignable to parameter of type 'number'.`;

function failure(...lines: string[]): RootFailure {
  return { root: ROOT, output: `${lines.join("\n")}\n\nFound ${lines.length} errors.` };
}

describe("rootsToRetain", () => {
  test("keeps failed and timed-out fallback roots, drops passed ones and edit-tracked ones", () => {
    expect(
      rootsToRetain({
        fallbackOrigin: new Set(["/failed", "/timedout", "/passed"]),
        failed: ["/failed", "/tracked"],
        inconclusive: ["/timedout"],
      })
    ).toEqual(["/failed", "/timedout"]);
  });

  test("an edit-tracked root that timed out is carried in the retained file too", () => {
    expect(
      rootsToRetain({ fallbackOrigin: new Set(), failed: [], inconclusive: ["/tracked-timeout"] })
    ).toEqual(["/tracked-timeout"]);
  });
});

describe("selectRoots", () => {
  test("a mount container cannot become a failing fallback root between edits", () => {
    const container = "/state/clove/mounts/d56e2868-c98d-4806-a83e-b5886b5eefff";
    const repo = `${container}/repo`;
    const options = { sessions: "/state/sessions", tracked: [], retained: [container, repo] };
    const result = selectRoots({ ...options, fallback: container });
    expect(result.roots).toEqual([repo]);
    expect([...result.fallbackOrigin]).toEqual([repo]);
    expect(selectRoots({ ...options, tracked: [container], fallback: undefined }).roots).toEqual([
      container,
      repo,
    ]);
    expect(selectRoots({ ...options, retained: [], fallback: repo }).roots).toEqual([repo]);
  });

  test("edit-tracked roots suppress the current fallback but not retained fallback roots", () => {
    const { roots, fallbackOrigin } = selectRoots({
      tracked: ["/t"],
      retained: ["/r"],
      fallback: "/cwd",
    });
    expect(roots).toEqual(["/t", "/r"]);
    expect([...fallbackOrigin]).toEqual(["/r"]);
  });

  test("a retained root that is also edit-tracked is checked once and stays fallback-origin", () => {
    const { roots, fallbackOrigin } = selectRoots({
      tracked: ["/x"],
      retained: ["/x"],
      fallback: "/cwd",
    });
    expect(roots).toEqual(["/x"]);
    expect(rootsToRetain({ fallbackOrigin, failed: [], inconclusive: ["/x"] })).toEqual(["/x"]);
  });

  test("with nothing edit-tracked, both the retained and the current fallback are checked", () => {
    expect(selectRoots({ tracked: [], retained: ["/a"], fallback: "/b" }).roots).toEqual([
      "/a",
      "/b",
    ]);
  });
});

describe("extractDiagnostics / computeSignature", () => {
  test("locationless compiler diagnostics count, and two different ones do not share a signature", () => {
    const noInputs = "error TS18003: No inputs were found in config file 'tsconfig.json'.";
    const badOption = "error TS5023: Unknown compiler option 'nope'.";
    expect(extractDiagnostics(ROOT, `${noInputs}\n`)).toEqual([noInputs]);
    expect(computeSignature([{ root: ROOT, output: noInputs }])).not.toBe(
      computeSignature([{ root: ROOT, output: badOption }])
    );
  });

  test("a failure with no TS diagnostics is identified by its output, never by an empty set", () => {
    expect(failureIdentity(ROOT, "")).toEqual(["[unclassified] <no output>"]);
    expect(computeSignature([{ root: ROOT, output: "panic: one" }])).not.toBe(
      computeSignature([{ root: ROOT, output: "panic: two" }])
    );
  });

  test("keeps only error lines, strips the root prefix, sorts", () => {
    expect(extractDiagnostics(ROOT, failure(TS2345, TS2322).output)).toEqual([
      "src/a.ts(1,7): error TS2322: Type 'string' is not assignable to type 'number'.",
      "src/b.ts(3,9): error TS2345: Argument of type 'string' is not assignable to parameter of type 'number'.",
    ]);
  });

  test("same errors in a different order and with different summary noise share a signature", () => {
    const a = { root: ROOT, output: `${TS2322}\n${TS2345}\nFound 2 errors in 1.2s.` };
    const b = { root: ROOT, output: `${TS2345}\n${TS2322}\nFound 2 errors in 0.4s.` };
    expect(computeSignature([a])).toBe(computeSignature([b]));
  });

  test("a changed diagnostic or a different root changes the signature", () => {
    const base = computeSignature([failure(TS2322)]);
    expect(computeSignature([failure(TS2345)])).not.toBe(base);
    expect(computeSignature([{ root: "/other", output: TS2322 }])).not.toBe(base);
  });
});

describe("parseRepeatState", () => {
  test("round-trips valid state and rejects malformed input", () => {
    expect(parseRepeatState(JSON.stringify({ signature: "s", count: 2 }))).toEqual({
      signature: "s",
      count: 2,
    });
    expect(parseRepeatState(undefined)).toBeNull();
    expect(parseRepeatState("{not json")).toBeNull();
    expect(parseRepeatState(JSON.stringify({ signature: "s", count: 0 }))).toBeNull();
    expect(parseRepeatState(JSON.stringify({ signature: 1, count: 2 }))).toBeNull();
  });
});

describe("decideStop", () => {
  const failures = [failure(TS2322)];
  const signature = computeSignature(failures);

  test("first failing stop blocks with count 1", () => {
    expect(decideStop({ failures, prior: null, stopHookActive: false })).toEqual({
      kind: "block",
      signature,
      count: 1,
    });
  });

  test("unchanged errors on hook-driven continuations reach the bound and become unresolved", () => {
    let prior = null as ReturnType<typeof parseRepeatState>;
    const kinds: string[] = [];
    for (let i = 0; i < REPEAT_BOUND; i++) {
      const d = decideStop({ failures, prior, stopHookActive: i > 0 });
      kinds.push(d.kind);
      prior = { signature: d.signature, count: d.count };
    }
    expect(kinds).toEqual([...Array(REPEAT_BOUND - 1).fill("block"), "unresolved"]);
  });

  test("a harness that omits stop_hook_active still reaches the bound", () => {
    const d = decideStop({
      failures,
      prior: { signature, count: REPEAT_BOUND - 1 },
      stopHookActive: undefined,
    });
    expect(d.kind).toBe("unresolved");
  });

  test("a fresh user turn resets the count", () => {
    const d = decideStop({
      failures,
      prior: { signature, count: REPEAT_BOUND - 1 },
      stopHookActive: false,
    });
    expect(d).toEqual({ kind: "block", signature, count: 1 });
  });

  test("a changed error set resets the count", () => {
    const d = decideStop({
      failures: [failure(TS2345)],
      prior: { signature, count: REPEAT_BOUND - 1 },
      stopHookActive: true,
    });
    expect(d.kind).toBe("block");
    expect(d.count).toBe(1);
  });
});

describe("rendering", () => {
  const failures = [failure(TS2322)];

  test("first block carries the diagnostic and no repeat note", () => {
    const out = renderBlock(failures, { kind: "block", signature: "s", count: 1 });
    expect(out.decision).toBe("block");
    expect(out.reason).toContain("error TS2322");
    expect(out.reason).toContain("Total: 1 error(s)");
    expect(out.reason).not.toContain(REPEAT_MARKER);
  });

  test("a repeated block names the check number and the bound", () => {
    const out = renderBlock(failures, { kind: "block", signature: "s", count: 2 });
    expect(out.reason).toContain(`check 2 of ${REPEAT_BOUND}`);
  });

  test("unresolved ends the turn, names the error, and never claims a pass", () => {
    const out = renderUnresolved(failures, {
      kind: "unresolved",
      signature: "s",
      count: REPEAT_BOUND,
    });
    expect(out.continue).toBe(false);
    expect(out.systemMessage).toContain("UNRESOLVED");
    expect(out.systemMessage).toContain("did NOT pass");
    expect(out.stopReason).toContain("error TS2322");
  });
});

// ---------------------------------------------------------------------------
// E2E: the real hook, the real compiler, a real TS2322
// ---------------------------------------------------------------------------

const REPO_ROOT = resolve(import.meta.dir, "..", "..");
const HOOK_PATH = join(import.meta.dir, "typecheck-on-stop.ts");
const TSGO = join(REPO_ROOT, "node_modules", ".bin", "tsgo");

const scratch = mkdtempSync(join(tmpdir(), "mt5424-typecheck-stop-"));
const stateDir = join(scratch, "state");
const createdStateFiles: string[] = [];

afterAll(() => {
  for (const f of createdStateFiles) {
    rmSync(f, { force: true });
    rmSync(repeatStateFile(f), { force: true });
    rmSync(retainedRootsFile(f), { force: true });
  }
  rmSync(scratch, { recursive: true, force: true });
});

function makeProject(name: string, source: string): string {
  const root = join(scratch, name);
  rmSync(root, { recursive: true, force: true });
  mkdirSync(root, { recursive: true });
  // One small standard library: the default loads 82 declaration files, most of them for the DOM,
  // and each of the 22 hook runs below would check them all again.
  const compilerOptions = { strict: true, noEmit: true, lib: ["es5"] };
  writeFileSync(join(root, "tsconfig.json"), JSON.stringify({ compilerOptions, files: ["a.ts"] }));
  writeFileSync(join(root, "a.ts"), source);
  symlinkSync(join(REPO_ROOT, "node_modules"), join(root, "node_modules"));
  return root;
}

interface HookRun {
  exitCode: number;
  stdout: Record<string, unknown>;
  stderr: string;
}

async function runHook(
  sessionId: string,
  root: string,
  stopHookActive: boolean,
  opts: { seed?: boolean } = {}
): Promise<HookRun> {
  const stateFile = typecheckRootsStateFile(sessionId, undefined);
  if (!createdStateFiles.includes(stateFile)) createdStateFiles.push(stateFile);
  // seed=false exercises the cwd fallback: no tracked-roots file, the hook checks `cwd`.
  if (opts.seed !== false) writeFileSync(stateFile, `${root}\n`);
  const proc = Bun.spawn(["bun", HOOK_PATH], {
    stdin: new Blob([
      JSON.stringify({
        session_id: sessionId,
        cwd: root,
        hook_event_name: "Stop",
        stop_hook_active: stopHookActive,
      }),
    ]),
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, MINSKY_STATE_DIR: stateDir },
  });
  const [text, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exitCode, stdout: text ? (JSON.parse(text) as Record<string, unknown>) : {}, stderr };
}

function fireLogDecisions(sessionId: string): string[] {
  const path = join(stateDir, "fire-log.jsonl");
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf-8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as { guardName: string; sessionId?: string; decision: string })
    .filter((r) => r.guardName === "typecheck-on-stop" && r.sessionId === sessionId)
    .map((r) => r.decision);
}

const BROKEN = `const x: number = "not a number";\nexport { x };\n`;
const FIXED = `const x: number = 1;\nexport { x };\n`;
const OTHER_ERROR = `const y: string = 42;\nexport { y };\n`;

describe("E2E: real compiler, repeated unchanged TS2322 (mt#5424 acceptance tests)", () => {
  test("the pinned tsgo binary is installed (the E2E below runs the real compiler)", () => {
    expect(existsSync(TSGO)).toBe(true);
  });

  test("AT1+AT2: blocks with the diagnostic, then ends the turn as UNRESOLVED at the bound", async () => {
    const sessionId = `mt5424-${randomUUID()}`;
    const root = makeProject("repeat", BROKEN);

    const runs: HookRun[] = [];
    for (let i = 0; i < REPEAT_BOUND; i++) {
      runs.push(await runHook(sessionId, root, i > 0));
    }

    // AT1: the first stop blocks with an actionable diagnostic.
    expect(runs[0]?.exitCode).toBe(2);
    expect(runs[0]?.stdout.decision).toBe("block");
    expect(String(runs[0]?.stdout.reason)).toContain("error TS2322");
    // mt#5431: on exit 2 the reason must be on stderr — Codex reads only stderr there, and
    // with stderr empty it records the hook as Failed and ends the turn.
    expect(runs[0]?.stderr).toContain("error TS2322");
    expect(runs[0]?.stderr).toBe(String(runs[0]?.stdout.reason));

    // AT2: blocks until the bound, then a loud unresolved end — never a clean pass.
    for (let i = 1; i < REPEAT_BOUND - 1; i++) {
      expect(runs[i]?.exitCode).toBe(2);
      expect(String(runs[i]?.stdout.reason)).toContain(`check ${i + 1} of ${REPEAT_BOUND}`);
    }
    const last = runs[REPEAT_BOUND - 1];
    expect(last?.exitCode).toBe(0);
    expect(last?.stdout.continue).toBe(false);
    expect(String(last?.stdout.stopReason)).toContain("error TS2322");
    expect(String(last?.stdout.systemMessage)).toContain("UNRESOLVED");
    // An unattended runner may read only systemMessage: it must name the diagnostic too.
    expect(String(last?.stdout.systemMessage)).toContain("error TS2322");
    expect(fireLogDecisions(sessionId)).toEqual([...Array(REPEAT_BOUND - 1).fill("deny"), "warn"]);
  }, 60_000);

  test("AT3: a changed diagnostic resets, a fix passes and clears state, a new session starts fresh", async () => {
    const sessionId = `mt5424-${randomUUID()}`;
    const root = makeProject("recover", BROKEN);

    await runHook(sessionId, root, false);
    const second = await runHook(sessionId, root, true);
    expect(String(second.stdout.reason)).toContain(`check 2 of ${REPEAT_BOUND}`);

    // A different error resets the count to 1: fresh feedback, no repeat note.
    writeFileSync(join(root, "a.ts"), OTHER_ERROR);
    const changed = await runHook(sessionId, root, true);
    expect(changed.exitCode).toBe(2);
    expect(String(changed.stdout.reason)).not.toContain(REPEAT_MARKER);

    // Fixing it allows the stop and removes the repeat state.
    writeFileSync(join(root, "a.ts"), FIXED);
    const clean = await runHook(sessionId, root, true);
    expect(clean.exitCode).toBe(0);
    expect(clean.stdout).toEqual({});
    expect(existsSync(repeatStateFile(typecheckRootsStateFile(sessionId, undefined)))).toBe(false);

    // Another session over a broken root inherits nothing: its first stop is check 1.
    writeFileSync(join(root, "a.ts"), BROKEN);
    const otherSession = `mt5424-${randomUUID()}`;
    await runHook(sessionId, root, false);
    await runHook(sessionId, root, true);
    const fresh = await runHook(otherSession, root, true);
    expect(fresh.exitCode).toBe(2);
    expect(String(fresh.stdout.reason)).not.toContain(REPEAT_MARKER);
  }, 60_000);

  test("a root reached through the cwd fallback stays tracked after an unresolved end", async () => {
    const sessionId = `mt5424-${randomUUID()}`;
    const broken = makeProject("fallback-broken", BROKEN);
    const clean = makeProject("fallback-clean", FIXED);
    const stateFile = typecheckRootsStateFile(sessionId, undefined);

    for (let i = 0; i < REPEAT_BOUND; i++) {
      await runHook(sessionId, broken, i > 0, { seed: false });
    }
    expect(readFileSync(retainedRootsFile(stateFile), "utf-8")).toContain(broken);
    // The edit-tracked roots file is NOT used for it: that would suppress a later cwd fallback.
    expect(existsSync(stateFile)).toBe(false);

    // A later stop from an unrelated clean cwd re-checks the tracked root, it does not allow.
    const later = await runHook(sessionId, clean, false, { seed: false });
    expect(later.exitCode).toBe(2);
    expect(String(later.stdout.reason)).toContain("error TS2322");
  }, 60_000);

  test("alternating between two different config failures never reaches the bound", async () => {
    const sessionId = `mt5424-${randomUUID()}`;
    const root = makeProject("config-failures", FIXED);
    // Both print ONLY a locationless TS18003 (no file position), differing in the include path.
    const noInputs = JSON.stringify({ compilerOptions: { noEmit: true }, include: ["nope/*.ts"] });
    const badOption = JSON.stringify({ compilerOptions: { noEmit: true }, include: ["zzz/*.ts"] });

    const exits: number[] = [];
    for (const config of [noInputs, badOption, noInputs, badOption]) {
      writeFileSync(join(root, "tsconfig.json"), config);
      exits.push((await runHook(sessionId, root, exits.length > 0)).exitCode);
    }
    expect(exits).toEqual([2, 2, 2, 2]);
  }, 60_000);

  test("a retained fallback root, once fixed, does not stop the current cwd from being checked", async () => {
    const sessionId = `mt5424-${randomUUID()}`;
    const first = makeProject("fallback-first", BROKEN);
    const second = makeProject("fallback-second", OTHER_ERROR);

    for (let i = 0; i < REPEAT_BOUND; i++) {
      await runHook(sessionId, first, i > 0, { seed: false });
    }
    // The first project is fixed outside the agent; the next Stop arrives from a broken one.
    writeFileSync(join(first, "a.ts"), FIXED);
    const next = await runHook(sessionId, second, false, { seed: false });
    expect(next.exitCode).toBe(2);
    expect(String(next.stdout.reason)).toContain("error TS2322");
    expect(String(next.stdout.reason)).toContain(second);
    // The fixed first root is dropped from retention; the broken current one is retained.
    const retained = readFileSync(
      retainedRootsFile(typecheckRootsStateFile(sessionId, undefined)),
      "utf-8"
    );
    expect(retained).toContain(second);
    expect(retained).not.toContain(first);
  }, 60_000);
});
