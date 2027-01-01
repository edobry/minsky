import { describe, test, expect } from "bun:test";
import { getMinskyStateDir, getSessionsDir } from "@minsky/shared/paths";
import {
  findMissingSessionPaths,
  collectStrings,
  buildDenialReason,
  findMissingInToolInput,
  OVERRIDE_ENV_VAR,
  run,
} from "./check-guessed-session-path";
import { ordinaryDeletionDirectory } from "@minsky/domain/session/clove/workspace-path";
import type { DispatchContext } from "./registry";
import type { ToolHookInput } from "./types";

const RECOVERY_GUIDE = "docs/clove-pilot.md#ownership-and-recovery";
const SESSION_ID = "deadbeef-0000-0000-0000-000000000000";
const NONEXISTENT = `/Users/x/.local/state/minsky/sessions/${SESSION_ID}`;

// ---------------------------------------------------------------------------
// findMissingSessionPaths
// ---------------------------------------------------------------------------

describe("findMissingSessionPaths", () => {
  // mt#6583: a similarly named directory in application code is not a workspace.
  test("ignores unrelated minsky/sessions and minsky/clove/mounts directories", () => {
    const unrelated = [
      "/repo/fixtures/minsky/sessions/new",
      "/repo/minsky/clove/mounts/new/repo",
      `${getMinskyStateDir()}-copy/minsky/sessions/next`,
    ];
    const lookedUp: string[] = [];
    const result = findMissingSessionPaths(`mkdir -p ${unrelated.join(" ")}`, (path) => {
      lookedUp.push(path);
      return false;
    });
    expect(result).toEqual([]);
    expect(lookedUp).toEqual([]);
  });

  test("checks both custom XDG workspace roots and retains the legacy logical marker", () => {
    const previous = process.env.XDG_STATE_HOME;
    const xdg = "/custom/xdg+state";
    process.env.XDG_STATE_HOME = xdg;
    try {
      const logical = `${xdg}/minsky/sessions/${SESSION_ID}`;
      const repo = `${xdg}/minsky/clove/mounts/${SESSION_ID}/repo`;
      const command = `cd "${logical}/src"; cd "${repo}/src"; cd ${NONEXISTENT}`;
      expect(findMissingSessionPaths(command, () => false)).toEqual([
        { path: logical, sessionId: SESSION_ID },
        { path: repo, sessionId: SESSION_ID },
        { path: NONEXISTENT, sessionId: SESSION_ID },
      ]);
    } finally {
      if (previous === undefined) delete process.env.XDG_STATE_HOME;
      else process.env.XDG_STATE_HOME = previous;
    }
  });

  test("an existing mount directory alone cannot validate a guessed workspace", () => {
    const repo = `${getMinskyStateDir()}/clove/mounts/${SESSION_ID}/repo`;
    const command = `cd "${repo}/src"`;
    // An existing but unverified allocation needs inspection, not another start.
    const missing = findMissingSessionPaths(
      command,
      () => true,
      () => undefined
    );
    expect(missing).toEqual([{ path: repo, sessionId: SESSION_ID, reason: "unverified" }]);
    expect(
      findMissingSessionPaths(
        command,
        () => true,
        () => `${getSessionsDir()}/${SESSION_ID}`
      )
    ).toEqual([]);
  });

  const reservedId = "d56e2868-c98d-4806-a83e-b5886b5eefff";
  const logicalPath = `${getSessionsDir()}/${reservedId}`;
  const mountPath = `${getMinskyStateDir()}/clove/mounts/${reservedId}/repo`;

  test("a deletion directory needs positive ownership and no managed reservation", () => {
    const path = `${logicalPath}.deleting`;
    const sessions = getSessionsDir();
    const probe = {
      directoryDevice: () => 4,
      reserved: (candidate: string, id: string) => candidate !== logicalPath || id !== reservedId,
      canonical: (candidate: string) => candidate,
    };
    expect(ordinaryDeletionDirectory(path, sessions, probe)).toBe(true);
    expect(ordinaryDeletionDirectory(path, sessions, { ...probe, reserved: () => true })).toBe(
      false
    );
    expect(
      ordinaryDeletionDirectory(path, sessions, { ...probe, canonical: () => mountPath })
    ).toBe(false);
    expect(ordinaryDeletionDirectory(mountPath, sessions, probe)).toBe(false);
  });

  test("an existing ordinary deletion directory is distinct from an unresolved allocation", () => {
    const path = `${logicalPath}.deleting`;
    const inspect = (ordinary: boolean, exists = true) =>
      findMissingSessionPaths(
        `ls ${path}`,
        () => exists,
        (candidate) => (ordinary && candidate === logicalPath ? logicalPath : undefined),
        () => false,
        (candidate) => ordinary && candidate === path
      );
    expect(inspect(true)).toEqual([]);
    expect(inspect(false)).toEqual([
      { path, sessionId: `${reservedId}.deleting`, reason: "unverified" },
    ]);
    // An absent ordinary cleanup directory is a missing path, not a kept Clove allocation.
    expect(inspect(true, false)).toEqual([{ path, sessionId: `${reservedId}.deleting` }]);
  });

  test.each([logicalPath, mountPath])(
    "directs a reserved workspace with a missing checkout at %s to recovery",
    (path) => {
      // The owner record exists, but neither the logical link nor its target is available.
      const refs = findMissingSessionPaths(
        `cd ${path}`,
        () => false,
        (candidate) => (candidate === logicalPath ? undefined : candidate)
      );
      expect(refs).toEqual([{ path, sessionId: reservedId, reason: "unverified" }]);
      const message = buildDenialReason(refs);
      expect(message).toContain(RECOVERY_GUIDE);
      expect(message).not.toContain("guessed id");
      expect(message).not.toContain(OVERRIDE_ENV_VAR);
    }
  );

  test.each([logicalPath, mountPath])(
    "a confirmed release at %s remains unusable without sending the caller to recovery",
    (path) => {
      const refs = findMissingSessionPaths(
        `cd ${path}`,
        () => false,
        () => undefined,
        (candidate, sessions) => candidate === path && sessions === getSessionsDir()
      );
      expect(refs).toEqual([{ path, sessionId: reservedId, reason: "released" }]);
      const message = buildDenialReason(refs);
      expect(message).toContain("released");
      expect(message).toContain("session_dir");
      expect(message).not.toContain("Keep the allocation");
      expect(message).not.toContain(RECOVERY_GUIDE);
      expect(message).not.toContain(OVERRIDE_ENV_VAR);
    }
  );

  test("a missing physical path without an allocation still reports a guessed id", () => {
    const refs = findMissingSessionPaths(
      `cd ${mountPath}`,
      () => false,
      (candidate) => (candidate === logicalPath ? logicalPath : undefined)
    );
    expect(refs).toEqual([{ path: mountPath, sessionId: reservedId }]);
    expect(buildDenialReason(refs)).toContain("session_dir");
  });

  test("directs an unverified existing workspace to ownership recovery", () => {
    const logical = `${getSessionsDir()}/${SESSION_ID}`;
    const refs = findMissingSessionPaths(
      `cd ${logical}`,
      () => true,
      () => undefined
    );
    const message = buildDenialReason(refs);

    expect(message).toContain(logical);
    expect(message).toContain(RECOVERY_GUIDE);
    expect(message).not.toContain("does not exist");
    expect(message).not.toContain("session_start");
    expect(message).not.toContain(OVERRIDE_ENV_VAR);
  });

  test("keeps missing and unverified paths separate in the same denial", () => {
    const repo = `${getMinskyStateDir()}/clove/mounts/${SESSION_ID}/repo`;
    const refs = findMissingSessionPaths(
      `cd ${NONEXISTENT}; cd ${repo}`,
      (path) => path === repo,
      () => undefined
    );
    const message = buildDenialReason(refs);
    expect(message).toContain(NONEXISTENT);
    expect(message).toContain(repo);
    expect(message).toContain("session_dir");
    expect(message).toContain(RECOVERY_GUIDE);
    expect(message).not.toContain(OVERRIDE_ENV_VAR);
  });

  test("absolute nonexistent session path → reported", () => {
    const cmd = `cd ${NONEXISTENT}/src && ls`;
    const missing = findMissingSessionPaths(cmd, () => false);
    expect(missing.length).toBe(1);
    expect(missing[0]?.path).toBe(NONEXISTENT);
    expect(missing[0]?.sessionId).toBe(SESSION_ID);
  });

  test("existing session path → not reported", () => {
    const cmd = `cd ${NONEXISTENT}/src`;
    expect(findMissingSessionPaths(cmd, () => true).length).toBe(0);
  });

  test("quoted path matches (quotes excluded from path)", () => {
    const cmd = `cd "${NONEXISTENT}/src"`;
    const missing = findMissingSessionPaths(cmd, () => false);
    expect(missing[0]?.path).toBe(NONEXISTENT);
  });

  test("non-session command → empty", () => {
    expect(findMissingSessionPaths("ls -la /tmp && echo hi", () => false).length).toBe(0);
  });

  test("relative (non-absolute) session path → skipped", () => {
    const cmd = "cat state/minsky/sessions/abc/foo.txt";
    expect(findMissingSessionPaths(cmd, () => false).length).toBe(0);
  });

  test("two distinct missing paths → both reported, deduped", () => {
    const a = "/Users/x/.local/state/minsky/sessions/aaaa/x";
    const b = "/Users/x/.local/state/minsky/sessions/bbbb/y";
    const cmd = `cd ${a} && cd ${b} && cd ${a}`;
    const missing = findMissingSessionPaths(cmd, () => false);
    expect(missing.length).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// Where a path ends and where it starts (mt#5841)
// ---------------------------------------------------------------------------

const SESSIONS_ROOT = "/Users/x/.local/state/minsky/sessions";
const REAL = `${SESSIONS_ROOT}/0f0f0f0f-1111-2222-3333-444444444444`;
const onlyRealExists = (p: string) => p === REAL;
const MADE_UP_IDS = [SESSION_ID, "my-session", "mt-572", "mt#572", "mt%23572", "task_mt_572"];

describe("a shell character or punctuation right after the id", () => {
  const followers: Array<[string, (path: string) => string]> = [
    ["semicolon", (p) => `cd ${p}; ls`],
    ["double ampersand", (p) => `cd ${p}&& ls`],
    ["pipe", (p) => `ls ${p}| wc -l`],
    ["closing paren", (p) => `(cd ${p}) && ls`],
    ["backtick", (p) => `echo \`ls ${p}\``],
    ["redirect", (p) => `ls ${p}>out.txt`],
    ["comma", (p) => `look in ${p}, then stop`],
    ["end of a sentence", (p) => `the workspace is ${p}.`],
    ["ellipsis", (p) => `still reading ${p}...`],
  ];

  test.each(followers)("%s: a real folder is allowed", (_name, command) => {
    expect(findMissingSessionPaths(command(REAL), onlyRealExists)).toEqual([]);
  });

  test.each(followers)("%s: a made-up id is refused under its own name", (_name, command) => {
    for (const sessionId of MADE_UP_IDS) {
      const path = `${SESSIONS_ROOT}/${sessionId}`;
      expect(findMissingSessionPaths(command(path), onlyRealExists)).toEqual([{ path, sessionId }]);
    }
  });

  test("the denial message shows the id without the trailing character", () => {
    const missing = findMissingInToolInput(
      { command: `cd ${SESSIONS_ROOT}/my-session; ls` },
      onlyRealExists
    );
    expect(buildDenialReason(missing)).toContain(
      `  - ${SESSIONS_ROOT}/my-session  (sessionId: my-session)\n`
    );
  });
});

describe("shell syntax written against the start of the path", () => {
  const prefixes = ["$(", "<(", ">(", "$(<", "<", ">", "2>", ">>", "FOO=", "--dir=", "DIR=$("];

  test.each(prefixes)("%s: a real folder is allowed", (prefix) => {
    expect(findMissingSessionPaths(`x ${prefix}${REAL}/f`, onlyRealExists)).toEqual([]);
  });

  test.each(prefixes)("%s: a made-up id is refused", (prefix) => {
    const path = `${SESSIONS_ROOT}/my-session`;
    expect(findMissingSessionPaths(`x ${prefix}${path}/f`, onlyRealExists)).toEqual([
      { path, sessionId: "my-session" },
    ]);
  });

  // One token, two absolute paths: each is checked on its own (mt#6067).
  const joined: Array<[string, (a: string, b: string) => string]> = [
    ["semicolon", (a, b) => `cd ${a};${b}/run.sh`],
    ["double ampersand", (a, b) => `cd ${a}&&${b}/run.sh`],
    ["pipe", (a, b) => `${a}/list|${b}/filter`],
    ["path list", (a, b) => `x ${a}/bin:${b}/lib`],
    ["comma", (a, b) => `x ${a}/a,${b}/b`],
    ["redirect", (a, b) => `${a}/run.sh>${b}/out.txt`],
  ];

  test.each(joined)("two real folders joined by a %s are allowed", (_name, command) => {
    expect(findMissingSessionPaths(command(REAL, REAL), onlyRealExists)).toEqual([]);
  });

  test.each(joined)(
    "a made-up id joined by a %s is refused under its own name",
    (_name, command) => {
      const path = `${SESSIONS_ROOT}/my-session`;
      const refused = [{ path, sessionId: "my-session" }];
      expect(findMissingSessionPaths(command(REAL, path), onlyRealExists)).toEqual(refused);
      expect(findMissingSessionPaths(command(path, REAL), onlyRealExists)).toEqual(refused);
    }
  );

  // A plain `(` or a backtick is how notes and PR text quote a path, often one
  // to a finished workspace, so a path written right after one is left alone.
  test.each([
    ["backticked", (p: string) => `the work was in \`${p}\`, now deleted`],
    ["parenthesised", (p: string) => `the old workspace (${p}) is gone`],
    ["both", (p: string) => `the old workspace (\`${p}\`) is gone`],
  ])("a deleted folder, %s in prose, passes", (_name, prose) => {
    const command = `cat <<'EOF' > notes.md\n${prose(`${SESSIONS_ROOT}/${SESSION_ID}`)}\nEOF`;
    expect(findMissingSessionPaths(command, () => false)).toEqual([]);
  });

  test("a made-up path later inside a backtick command is still refused", () => {
    const path = `${SESSIONS_ROOT}/my-session`;
    expect(findMissingSessionPaths(`echo \`cat ${path}\``, onlyRealExists)).toEqual([
      { path, sessionId: "my-session" },
    ]);
  });

  // These cannot be resolved from the text, or are not one local path. All are
  // allowed even though no folder here exists.
  test.each([
    ["home shorthand", "ls ~/.local/state/minsky/sessions/abc"],
    ["variable", "ls $HOME/.local/state/minsky/sessions/abc"],
    ["command substitution", "ls $(pwd)/state/minsky/sessions/abc"],
    ["backtick substitution", "ls `pwd`/state/minsky/sessions/abc"],
    ["relative", "ls ./x/state/minsky/sessions/abc"],
    ["remote host", "scp f host:/home/u/.local/state/minsky/sessions/abc"],
    ["remote host after a flag", "x --to=host:/home/u/.local/state/minsky/sessions/abc"],
    ["search path list", `PATH=/usr/bin:${REAL}/bin ls`],
    ["two assignments", `A=${REAL};B=${REAL}`],
    ["variable as the id", `ls ${SESSIONS_ROOT}/$ID`],
    ["placeholder", `grep 'sessions/<id>' ${SESSIONS_ROOT}/<id>`],
    ["parent folder", `ls ${SESSIONS_ROOT}/..`],
  ])("%s: left alone", (_name, command) => {
    expect(findMissingSessionPaths(command, () => false)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// collectStrings / findMissingInToolInput / buildDenialReason
// ---------------------------------------------------------------------------

describe("tool_input scanning", () => {
  test("collectStrings extracts string values only", () => {
    const strings = collectStrings({ command: "x", timeout: 5, flag: true });
    expect(strings).toEqual(["x"]);
  });

  test("findMissingInToolInput finds path in command", () => {
    const missing = findMissingInToolInput({ command: `cd ${NONEXISTENT}` }, () => false);
    expect(missing.length).toBe(1);
  });

  test("buildDenialReason names the path, sessionId, and override", () => {
    const reason = buildDenialReason([{ path: NONEXISTENT, sessionId: SESSION_ID }]);
    expect(reason).toContain(NONEXISTENT);
    expect(reason).toContain(SESSION_ID);
    expect(reason).toContain(OVERRIDE_ENV_VAR);
  });
});

// ---------------------------------------------------------------------------
// E2E (Bun.spawn) — deny / allow / override / fail-open
// ---------------------------------------------------------------------------

async function invokeHook(
  stdinPayload: string,
  env: Record<string, string> = {}
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const hookPath = new URL("check-guessed-session-path.ts", import.meta.url).pathname;
  const proc = Bun.spawn(["bun", "run", hookPath], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, ...env },
  });
  proc.stdin.write(stdinPayload);
  proc.stdin.end();
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  const exitCode = await proc.exited;
  return { exitCode, stdout, stderr };
}

function makeInput(command: string): string {
  return JSON.stringify({
    session_id: "test",
    cwd: "/tmp",
    hook_event_name: "PreToolUse",
    tool_name: "Bash",
    tool_input: { command },
  });
}

// ---------------------------------------------------------------------------
// run() — dispatcher-compatible pure function (ADR-028 D1/D2 — mt#2650)
// ---------------------------------------------------------------------------

const STUB_CTX: DispatchContext = {
  event: "PreToolUse",
  hostCapSec: 15,
  budgets: { overallBudgetMs: 9000, fetchTimeoutMs: 4950, gitTimeoutMs: 1530 },
  transcriptCandidates: [],
  transcriptLines: [],
};

function makeToolInput(command: string): ToolHookInput {
  return {
    session_id: "sess-run-test",
    cwd: "/tmp",
    hook_event_name: "PreToolUse",
    tool_name: "Bash",
    tool_input: { command },
  };
}

describe("run() (dispatcher-compatible)", () => {
  test("nonexistent session path -> denies with the standard reason", () => {
    const outcome = run(makeToolInput(`cd ${NONEXISTENT}/src && ls`), STUB_CTX);
    expect(outcome?.deny?.reason).toContain(NONEXISTENT);
    expect(outcome?.deny?.reason).toContain(SESSION_ID);
  });

  test("non-session command -> null (silent allow)", () => {
    expect(run(makeToolInput("ls -la /tmp"), STUB_CTX)).toBeNull();
  });

  test("legacy per-guard override env var suppresses the deny and returns an audit line", () => {
    process.env[OVERRIDE_ENV_VAR] = "1";
    try {
      const outcome = run(makeToolInput(`cd ${NONEXISTENT}`), STUB_CTX);
      expect(outcome?.deny).toBeUndefined();
      expect(outcome?.auditLines?.[0]).toContain("OVERRIDE");
      expect(outcome?.auditLines?.[0]).toContain("ack=1");
    } finally {
      delete process.env[OVERRIDE_ENV_VAR];
    }
  });
});

describe("check-guessed-session-path E2E", () => {
  test("nonexistent session path → deny", async () => {
    const { exitCode, stdout } = await invokeHook(makeInput(`cd ${NONEXISTENT}/src && ls`));
    expect(exitCode).toBe(0);
    expect(stdout).toContain('"permissionDecision":"deny"');
  });

  test("non-session command → allow (no output)", async () => {
    const { exitCode, stdout } = await invokeHook(makeInput("ls -la /tmp"));
    expect(exitCode).toBe(0);
    expect(stdout.trim()).toBe("");
  });

  test("override env var → allow + audit line, no deny", async () => {
    const { exitCode, stdout } = await invokeHook(makeInput(`cd ${NONEXISTENT}`), {
      [OVERRIDE_ENV_VAR]: "1",
    });
    expect(exitCode).toBe(0);
    expect(stdout).toContain("OVERRIDE");
    expect(stdout).not.toContain("permissionDecision");
  });

  test("malformed stdin → fail-open (exit 0, no deny)", async () => {
    const { exitCode, stdout } = await invokeHook("not json at all");
    expect(exitCode).toBe(0);
    expect(stdout).not.toContain('"deny"');
  });
});
