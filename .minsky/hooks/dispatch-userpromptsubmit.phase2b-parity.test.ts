/* eslint-disable custom/no-real-fs-in-tests -- fixture files must be real so Bun.spawn'd CLI subprocesses can read them */
// Fixture tests proving Phase 2b (mt#2687) migration parity: for each of the
// nine remaining UserPromptSubmit hooks, the dispatcher-path `run()` and the
// standalone `if (import.meta.main)` CLI entrypoint produce the SAME output
// for the same fixture input. Mirrors the per-task instruction ("write a
// fixture test comparing dispatcher-path output to standalone-CLI output per
// hook") — one parity test per hook below, using whichever fixture path is
// cheapest to make fully deterministic (override-audit-line path where the
// hook has a bespoke override var; functional/silent path otherwise).
//
// Timestamp handling: override-audit-line output embeds `new Date().toISOString()`
// at the moment each call executes. The CLI subprocess and the in-process
// `run()` call necessarily execute at slightly different wall-clock instants,
// so exact string equality would flake. `normalizeTimestamps` strips ISO-8601
// timestamps before comparison so the test asserts structural/content parity,
// not byte-identical timing.
//
// @see .minsky/hooks/registry.ts — GUARD_REGISTRY (Phase 2b entries)
// @see .minsky/hooks/dispatch-userpromptsubmit.ts — the dispatcher entrypoint
// @see mt#2687 — this migration

import { describe, test, expect, afterEach } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import type { ClaudeHookInput } from "./types";
import type { DispatchContext } from "./registry";
import { GUARD_REGISTRY, getGuardsForEvent } from "./registry";
import { hookChildEnv } from "./hook-child-env";
import { REGISTRATIONS } from "./test-support/registered-hooks";

/** Shared literal — the lifecycle event these fixtures all target. */
const USER_PROMPT_SUBMIT_EVENT = "UserPromptSubmit";

// ---------------------------------------------------------------------------
// 0. Registry order — LOAD-BEARING for Success Criterion 3 (byte-preserved
// injection order/shape). Guards against re-sorting GUARD_REGISTRY.
// ---------------------------------------------------------------------------

describe("Phase 2b parity: UserPromptSubmit registry order", () => {
  test("matches the pre-migration settings.json UserPromptSubmit block's relative order", () => {
    const names = getGuardsForEvent(GUARD_REGISTRY, USER_PROMPT_SUBMIT_EVENT).map((r) => r.name);
    expect(names).toEqual([
      "auto-session-title",
      "inject-current-time",
      "inject-git-state",
      "inject-prod-state",
      // mt#3997 — registered immediately before inject-dispatch-watchdog
      "inject-memory-capture",
      // mt#7045 — a new injector, kept with its family.
      "cloud-reconnect",
      "inject-dispatch-watchdog",
      // mt#3564 — registered immediately before memory-search. Not part of the
      // Phase 2a/2b legacy-settings.json migration this test otherwise pins
      // byte-for-byte; it is a new state injector, and its position among the
      // other injectors carries no meaning beyond keeping the family contiguous
      // (the merged block is ordered by contextPriority, not array position).
      "inject-ask-responses",
      // mt#5930 — a new injector, kept with its family.
      "inject-turn-starter",
      "memory-search",
      "skill-staleness-detector",
      "mcp-daemon-staleness-detector",
      "substrate-bypass-detector",
      // mt#3601 — sits immediately before retrospective-trigger-scanner: the two
      // are the fire/complete pair on one family, and keeping them adjacent is
      // what makes the ordering readable. It sends a note since mt#6093; the
      // merged block is ordered by contextPriority, not by this position.
      "retrospective-completeness-detector",
      "retrospective-trigger-scanner",
      "pre-narration-detector",
      "causal-premise-detector",
      "negative-existence-claim-detector",
      // mt#2428 — appended after its nearest sibling rather than at the block's
      // end. This list pins RELATIVE order against the pre-migration
      // settings.json block; a guard registered after that migration has no
      // pre-migration position to preserve, so placement beside the detector it
      // most resembles is the readable choice.
      "secret-request-in-chat-detector",
      "code-mechanism-assertion-detector",
      "ask-routing-deferral-detector",
      // mt#3125 — root-tier sibling of the guidance-detector family above
      // (fires on the batch itself, not a downstream symptom surface); new
      // guard, not part of the Phase 2a/2b legacy-settings.json migration
      // this test otherwise pins byte-for-byte; appended after the preserved
      // legacy order.
      "constructed-identifier-batch-detector",
      // mt#2459 — operator-deferral prose surface, sibling of
      // ask-routing-deferral above (that one covers a deferred DECISION, this
      // one a deferred ACTION); new guard, not part of the Phase 2a/2b
      // legacy-settings.json migration this test otherwise pins byte-for-byte.
      // Its PreToolUse sibling (operator-deferral-ask-surface) is not listed
      // here — this manifest covers UserPromptSubmit only.
      "operator-deferral-detector",
      // mt#2812 — new guard, not part of the Phase 2a/2b legacy-settings.json
      // migration this test otherwise pins byte-for-byte; appended after the
      // preserved legacy order.
      "guard-health-escalation-detector",
      // mt#2824 — silent-stretch-detector is a NEW guard authored directly
      // onto the framework (not a Phase 2b migration), appended after the
      // pre-migration order this test otherwise byte-preserves.
      "silent-stretch-detector",
      // mt#2870 — wall-of-text-detector, silent-stretch's over-signaling
      // sibling; same new-guard-appended-after-legacy-order rationale.
      "wall-of-text-detector",
      // mt#2923 — build-claim-injection-detector, the mt#2707-RFC
      // build/deploy-claim seam detector; same new-guard-appended-after-
      // legacy-order rationale as its calibration-first siblings above.
      "build-claim-injection-detector",
      // mt#4291 — context-fill gauge. Same new-guard-appended-after-legacy-order
      // rationale as the siblings above: this is an ADDITION at the tail, not a
      // re-sort, and every pre-existing name keeps its relative position — which
      // is the property this assertion exists to guard.
      "context-fill-gauge",
      // mt#4701 — appended at the TAIL of PROMPT_SCAN_GUARDS, so every existing
      // co-firing sequence above is byte-identical; it lands here rather than
      // last because the cadence detector below is deliberately relocated.
      "cross-turn-hedge-detector",
      // calibration-review-cadence-detector is relocated to stay the true
      // LAST entry across the mt#2812 x mt#2824 merge (2026-07-16) — see
      // registry.ts's comment on this registration.
      "calibration-review-cadence-detector",
    ]);
  });

  // PR #2036 R1 hardening: the pinned list above implies this, but assert the
  // documented last-entry invariant directly so a future re-order that also
  // edits the pinned list cannot silently drop it
  // (docs/architecture/hooks/calibration-review-cadence-detector.md: "the
  // LAST entry").
  test("calibration-review-cadence-detector remains the LAST UserPromptSubmit guard", () => {
    const names = getGuardsForEvent(GUARD_REGISTRY, USER_PROMPT_SUBMIT_EVENT).map((r) => r.name);
    expect(names[names.length - 1]).toBe("calibration-review-cadence-detector");
  });
});

// ---------------------------------------------------------------------------
// Shared fixture helpers
// ---------------------------------------------------------------------------

function makeCtx(): DispatchContext {
  return {
    event: USER_PROMPT_SUBMIT_EVENT,
    hostCapSec: 15,
    budgets: { overallBudgetMs: 9000, fetchTimeoutMs: 4950, gitTimeoutMs: 1530 },
    transcriptCandidates: [],
    transcriptLines: [],
  };
}

function makeInput(overrides: Partial<ClaudeHookInput> = {}): ClaudeHookInput {
  return {
    session_id: "phase2b-parity-session",
    cwd: tmpdir(),
    hook_event_name: USER_PROMPT_SUBMIT_EVENT,
    ...overrides,
  };
}

/** Spawn the standalone CLI entrypoint for `hookFilename`, feed it `input` on stdin. */
async function invokeHookCli(
  hookFilename: string,
  // Plain ClaudeHookInput, not `& Record<string, unknown>`: the intersection was
  // unsatisfiable by every caller (an interface without an index signature is not
  // assignable to Record<string, unknown>), and no caller passes extra keys — the
  // body only JSON-stringifies this onto the child's stdin. mt#2900.
  input: ClaudeHookInput,
  env: Record<string, string> = {},
  args: string[] = []
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const hookPath = isAbsolute(hookFilename) ? hookFilename : join(import.meta.dir, hookFilename);
  const proc = Bun.spawn(["bun", "run", hookPath, ...args], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    // mt#3528: same class as the e2e canary — this helper's callers `JSON.parse`
    // the spawned hook's stdout, so the child must not inherit the harness's
    // `MINSKY_LOG_MODE=STRUCTURED`, which routes the logger onto stdout and
    // corrupts the payload. Not currently failing here (the guards this file
    // exercises do not import a module that logs at info), but it is the same
    // latent defect, so it is patched in the same round rather than waiting for
    // an unrelated import to make it visible.
    env: hookChildEnv(env),
  });
  proc.stdin.write(JSON.stringify(input));
  proc.stdin.end();
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  const exitCode = await proc.exited;
  // Every silent case must distinguish a successful invocation from a failed launch.
  expect(exitCode).toBe(0);
  return { exitCode, stdout, stderr };
}

/** Strip ISO-8601 timestamps so a live-clock audit line can be compared across two calls. */
function normalizeTimestamps(s: string): string {
  return s.replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z/g, "<TS>");
}

/** Temporarily set/unset env vars for the duration of `fn`, then restore. */
async function withEnv<T>(
  overrides: Record<string, string | undefined>,
  fn: () => T | Promise<T>
): Promise<T> {
  const prev: Record<string, string | undefined> = {};
  for (const key of Object.keys(overrides)) {
    prev[key] = process.env[key];
    const val = overrides[key];
    if (val === undefined) delete process.env[key];
    else process.env[key] = val;
  }
  try {
    return await fn();
  } finally {
    for (const key of Object.keys(overrides)) {
      const val = prev[key];
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
  }
}

const tmpDirs: string[] = [];
function makeTmpDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

// The skill staleness hook closes over a fixed diagnostic path, even for silent inputs.
// Stage the same source for run() and the CLI, relocating only that constant.
// Verify the binding before either entry point can write or rotate anything.
function stageDiagnosticHook(filename: string, originalLog: string) {
  const home = makeTmpDir("phase2b-hook-");
  const hooks = join(home, ".minsky", "hooks");
  mkdirSync(hooks, { recursive: true });
  for (const dependency of ["node_modules", "packages"]) {
    symlinkSync(join(import.meta.dir, "../..", dependency), join(home, dependency), "dir");
  }
  symlinkSync(join(import.meta.dir, "types.ts"), join(hooks, "types.ts"));

  const path = join(hooks, filename);
  const log = join(home, "diagnostic.log");
  const source = readFileSync(join(import.meta.dir, filename), "utf8");
  const binding = `export const LOG_PATH = ${JSON.stringify(originalLog)};`;
  const parts = source.split(binding);
  expect(parts).toHaveLength(2);
  writeFileSync(path, parts.join(`export const LOG_PATH = ${JSON.stringify(log)};`));
  return { path, log, home };
}

/** Shared test title for the override-audit-line parity shape (4 hooks reuse it). */
const OVERRIDE_PARITY_TITLE =
  "override audit line matches between run() and CLI (timestamp-normalized)";

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 1. auto-session-title — functional path (scalar sessionTitle, no timestamp)
// ---------------------------------------------------------------------------

describe("Phase 2b parity: auto-session-title", () => {
  test("dispatcher run() and CLI produce the same sessionTitle for the same label file content", async () => {
    const { run, sessionLabelPath, titleAppliedMarkerPath } = await import("./auto-session-title");

    // The hook prefixes the same id differently for labels and at-most-once markers.
    // A slash in the id puts both kinds of file under private directories (mt#6228).
    const labelPrefix = dirname(sessionLabelPath("/"));
    const labelDir = mkdtempSync(`${labelPrefix}phase2b-`);
    tmpDirs.push(labelDir);
    const fixtureId = labelDir.slice(labelPrefix.length);
    const markerDir = titleAppliedMarkerPath(fixtureId);
    // Only register the marker directory for cleanup if we created it exclusively.
    mkdirSync(markerDir, { mode: 0o700 });
    tmpDirs.push(markerDir);

    const cliSessionId = `${fixtureId}/cli`;
    const runSessionId = `${fixtureId}/run`;
    const label = JSON.stringify({ taskId: "mt#9999", title: "Parity fixture" });
    writeFileSync(sessionLabelPath(cliSessionId), label);
    writeFileSync(sessionLabelPath(runSessionId), label);

    const cliResult = await invokeHookCli(
      "auto-session-title.ts",
      makeInput({ session_id: cliSessionId })
    );
    const outcome = run(makeInput({ session_id: runSessionId }), makeCtx());

    expect(outcome?.sessionTitle).toBe("mt#9999 — Parity fixture");
    const cliOutput = JSON.parse(cliResult.stdout) as {
      hookSpecificOutput?: { sessionTitle?: string };
    };
    const runSessionTitle = outcome?.sessionTitle;
    expect(runSessionTitle).toBeDefined();
    expect(cliOutput.hookSpecificOutput?.sessionTitle).toBe(runSessionTitle as string);
  });
});

// ---------------------------------------------------------------------------
// 2. inject-current-time — override-audit-line path
// ---------------------------------------------------------------------------

describe("Phase 2b parity: inject-current-time", () => {
  test(OVERRIDE_PARITY_TITLE, async () => {
    const { run, TIME_INJECTION_OVERRIDE_ENV } = await import("./inject-current-time");
    const input = makeInput();

    const cliResult = await invokeHookCli("inject-current-time.ts", input, {
      [TIME_INJECTION_OVERRIDE_ENV]: "1",
    });
    const outcome = await withEnv({ [TIME_INJECTION_OVERRIDE_ENV]: "1" }, () =>
      run(input, makeCtx())
    );

    expect(normalizeTimestamps(cliResult.stdout)).toBe(
      normalizeTimestamps(outcome?.auditLines?.[0] ?? "")
    );
    expect(cliResult.stdout).toContain("[inject-current-time] override active");
  });
});

// ---------------------------------------------------------------------------
// 3. inject-git-state — override-audit-line path
// ---------------------------------------------------------------------------

describe("Phase 2b parity: inject-git-state", () => {
  test(OVERRIDE_PARITY_TITLE, async () => {
    const { run, GIT_STATE_INJECTION_OVERRIDE_ENV } = await import("./inject-git-state");
    const input = makeInput();

    const cliResult = await invokeHookCli("inject-git-state.ts", input, {
      [GIT_STATE_INJECTION_OVERRIDE_ENV]: "1",
    });
    const outcome = await withEnv({ [GIT_STATE_INJECTION_OVERRIDE_ENV]: "1" }, () =>
      run(input, makeCtx())
    );

    expect(normalizeTimestamps(cliResult.stdout)).toBe(
      normalizeTimestamps(outcome?.auditLines?.[0] ?? "")
    );
    expect(cliResult.stdout).toContain("[inject-git-state] override active");
  });
});

// ---------------------------------------------------------------------------
// 4. inject-prod-state — override-audit-line path + content-parity (UNKNOWN)
// ---------------------------------------------------------------------------

describe("Phase 2b parity: inject-prod-state", () => {
  test(OVERRIDE_PARITY_TITLE, async () => {
    const { run, PROD_STATE_INJECTION_OVERRIDE_ENV } = await import("./inject-prod-state");
    const input = makeInput();

    const cliResult = await invokeHookCli("inject-prod-state.ts", input, {
      [PROD_STATE_INJECTION_OVERRIDE_ENV]: "1",
    });
    const outcome = await withEnv({ [PROD_STATE_INJECTION_OVERRIDE_ENV]: "1" }, () =>
      run(input, makeCtx())
    );

    expect(normalizeTimestamps(cliResult.stdout)).toBe(
      normalizeTimestamps(outcome?.auditLines?.[0] ?? "")
    );
  });

  test("UNKNOWN-cache content is byte-identical between run() and CLI (no cache file present)", async () => {
    const { run } = await import("./inject-prod-state");
    const stateDir = makeTmpDir("mt2687-prod-state-");
    const input = makeInput();

    const cliResult = await invokeHookCli("inject-prod-state.ts", input, {
      MINSKY_STATE_DIR: stateDir,
    });
    const outcome = await withEnv({ MINSKY_STATE_DIR: stateDir }, () => run(input, makeCtx()));

    const cliOutput = JSON.parse(cliResult.stdout) as {
      hookSpecificOutput?: { additionalContext?: string };
    };
    expect(outcome?.additionalContext).toContain("UNKNOWN");
    const runAdditionalContext = outcome?.additionalContext;
    expect(runAdditionalContext).toBeDefined();
    expect(cliOutput.hookSpecificOutput?.additionalContext).toBe(runAdditionalContext as string);
  });
});

// ---------------------------------------------------------------------------
// 5. inject-dispatch-watchdog — override-audit-line path + silent-parity
// ---------------------------------------------------------------------------

describe("Phase 2b parity: inject-dispatch-watchdog", () => {
  test(OVERRIDE_PARITY_TITLE, async () => {
    const { run, DISPATCH_WATCHDOG_INJECTION_OVERRIDE_ENV } = await import(
      "./inject-dispatch-watchdog"
    );
    const input = makeInput();

    const cliResult = await invokeHookCli("inject-dispatch-watchdog.ts", input, {
      [DISPATCH_WATCHDOG_INJECTION_OVERRIDE_ENV]: "1",
    });
    const outcome = await withEnv({ [DISPATCH_WATCHDOG_INJECTION_OVERRIDE_ENV]: "1" }, () =>
      run(input, makeCtx())
    );

    expect(normalizeTimestamps(cliResult.stdout)).toBe(
      normalizeTimestamps(outcome?.auditLines?.[0] ?? "")
    );
  });

  test("both silent when no cache file is present", async () => {
    const { run } = await import("./inject-dispatch-watchdog");
    const stateDir = makeTmpDir("mt2687-dispatch-watchdog-");
    const input = makeInput();

    const cliResult = await invokeHookCli("inject-dispatch-watchdog.ts", input, {
      MINSKY_STATE_DIR: stateDir,
    });
    const outcome = await withEnv({ MINSKY_STATE_DIR: stateDir }, () => run(input, makeCtx()));

    expect(outcome).toBeNull();
    expect(cliResult.stdout.trim()).toBe("");
  });
});

// ---------------------------------------------------------------------------
// 6. memory-search — trivial-prompt content parity (no network call)
// ---------------------------------------------------------------------------

describe("Phase 2b parity: memory-search", () => {
  test("only the tracked argument identifies Claude on the prompt dispatcher", async () => {
    const home = realpathSync(makeTmpDir("phase2b-client-"));
    const hooks = join(home, ".claude", "hooks");
    mkdirSync(hooks, { recursive: true });
    for (const dir of ["node_modules", "packages"]) {
      symlinkSync(join(import.meta.dir, "../..", dir), join(home, dir), "dir");
    }
    for (const dep of ["types.ts", "cloud-join-message.ts"]) {
      symlinkSync(join(import.meta.dir, dep), join(hooks, dep));
    }
    // Keep the real entry and local writer. Route only a made-up trivial prompt to
    // this guard instead of invoking the other guards or any telemetry provider.
    for (const file of ["dispatch-userpromptsubmit.ts", "memory-search.ts"]) {
      writeFileSync(join(hooks, file), readFileSync(join(import.meta.dir, file)));
    }
    writeFileSync(
      join(hooks, "dispatcher.ts"),
      `import { run } from "./memory-search";
       export async function runDispatcher(event, {readInputFn}) {
         await run(await readInputFn(), ${JSON.stringify(makeCtx())}, {
           emit: async () => {},
           spawn: () => { throw new Error("unexpected lookup") }
         });
       }`
    );
    const registered = REGISTRATIONS.find(
      (item) =>
        item.event === USER_PROMPT_SUBMIT_EVENT && item.hook === "dispatch-userpromptsubmit.ts"
    );
    if (!registered) throw new Error("Missing prompt dispatcher");
    const [file, ...args] = registered.command.split(" ");
    expect(file?.replace("$CLAUDE_PROJECT_DIR", home)).toBe(join(hooks, registered.hook));
    expect(args).toEqual(["--minsky-claude-entry"]);
    const input = { ...makeInput({ prompt: "ok" }), client: "antigravity" };
    const env = { HOME: home, MINSKY_STATE_DIR: home, MINSKY_CLIENT: "claude-code" };
    for (const flags of [args, [], [...args, "extra"]]) {
      const result = await invokeHookCli(join(hooks, registered.hook), input, env, flags);
      expect(result.stdout.trim()).toBe("");
    }
    const log = readFileSync(join(home, "memory-search", "diagnostics.jsonl"), "utf8");
    const labels = log
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line).client);
    expect(labels).toEqual(["claude-code", "unknown", "unknown"]);
  });

  test("both silent on a trivial (affirmative) prompt", async () => {
    const { run, memoryLogPath } = await import("./memory-search");
    // macOS's temp path starts with /var, a symlink. Exercise a trusted physical path.
    const home = realpathSync(makeTmpDir("phase2b-memory-"));
    const env = { HOME: home, MINSKY_STATE_DIR: home, BRAINTRUST_API_KEY: "" };
    // The hook now resolves its log under the per-invocation state directory.
    const log = join(home, "memory-search", "diagnostics.jsonl");
    expect(await withEnv(env, () => memoryLogPath())).toBe(log);
    const input = makeInput({ prompt: "ok" });
    const cliResult = await invokeHookCli("memory-search.ts", input, env);
    const outcome = await withEnv(env, () => run(input, makeCtx()));

    expect(outcome).toBeNull();
    expect(cliResult.stdout.trim()).toBe("");
  });
});

// ---------------------------------------------------------------------------
// 7. skill-staleness-detector — opt-out silent parity
// ---------------------------------------------------------------------------

describe("Phase 2b parity: skill-staleness-detector", () => {
  test("both silent when opted out", async () => {
    const original = await import("./skill-staleness-detector");
    const fixture = stageDiagnosticHook("skill-staleness-detector.ts", original.LOG_PATH);
    const { run, OPT_OUT_ENV, LOG_PATH } = (await import(fixture.path)) as typeof original;
    expect(LOG_PATH).toBe(fixture.log);
    const input = makeInput();
    const env = { HOME: fixture.home, [OPT_OUT_ENV]: "1" };

    const cliResult = await invokeHookCli(fixture.path, input, env);
    const outcome = await withEnv(env, () => run(input, makeCtx()));

    expect(outcome).toBeNull();
    expect(cliResult.stdout.trim()).toBe("");
  });
});

// ---------------------------------------------------------------------------
// 8. mcp-daemon-staleness-detector — opt-out silent parity
// ---------------------------------------------------------------------------

describe("Phase 2b parity: mcp-daemon-staleness-detector", () => {
  test("both silent when opted out", async () => {
    const { run, OPT_OUT_ENV } = await import("./mcp-daemon-staleness-detector");
    const input = makeInput();

    const cliResult = await invokeHookCli("mcp-daemon-staleness-detector.ts", input, {
      [OPT_OUT_ENV]: "1",
    });
    const outcome = await withEnv({ [OPT_OUT_ENV]: "1" }, () => run(input, makeCtx()));

    expect(outcome).toBeNull();
    expect(cliResult.stdout.trim()).toBe("");
  });
});

// ---------------------------------------------------------------------------
// 9. calibration-review-cadence-detector — override-audit-line path
// ---------------------------------------------------------------------------

describe("Phase 2b parity: calibration-review-cadence-detector", () => {
  test(OVERRIDE_PARITY_TITLE, async () => {
    const { run, OVERRIDE_ENV_VAR } = await import("./calibration-review-cadence-detector");
    const input = makeInput();

    const cliResult = await invokeHookCli("calibration-review-cadence-detector.ts", input, {
      [OVERRIDE_ENV_VAR]: "1",
    });
    const outcome = await withEnv({ [OVERRIDE_ENV_VAR]: "1" }, () => run(input, makeCtx()));

    expect(normalizeTimestamps(cliResult.stdout)).toBe(
      normalizeTimestamps(outcome?.auditLines?.[0] ?? "")
    );
    expect(cliResult.stdout).toContain("[calibration-review-cadence-detector] override active");
  });
});
