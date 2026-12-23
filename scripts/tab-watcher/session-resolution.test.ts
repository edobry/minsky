/**
 * mt#3748 — the session id a snapshot records, and what the consumer does with a bad one.
 *
 * The watcher used to recover `session_id` from `--resume <uuid>` in argv and, failing that,
 * from the newest transcript in the project dir. Every tab opened with a bare `claude` in one
 * project therefore got the SAME id (65 of 72 rows in a real pre-crash snapshot), and
 * `resume-from-snapshot.sh` fed that id straight into `claude --resume`.
 *
 * Two halves:
 *
 * - **Producer** — macOS-only, same reason as `snapshot-grouping.test.ts`: it reads the live
 *   process table. Stub `claude` processes stand in for tabs, a `ps` shim narrows the scan to
 *   them, and a fake `claude` binary answers `agents --json` from a fixture. That fixture is the
 *   seam for Claude Code's own session listing, the source the watcher now asks.
 * - **Consumer** — unguarded. Always run with `--dry-run`: the real run opens iTerm tabs through
 *   an absolute `/usr/bin/osascript`, which no PATH shim can intercept, so a failing negative
 *   control would open real windows. The guard under test sits before the planning step, which
 *   dry-run and real runs share.
 */

/* eslint-disable custom/no-real-fs-in-tests --
 * Same rationale as snapshot-grouping.test.ts: these spawn shell scripts as SUBPROCESSES, so an
 * injected fs is invisible to the code under test. Every path lives under one `mkdtempSync`
 * scratch root, handed to the scripts through their own env seams and removed in `afterEach`.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const WATCHER_SH = join(import.meta.dir, "tab-watcher.sh");
const RESUME_SH = join(import.meta.dir, "resume-from-snapshot.sh");

const isDarwin = process.platform === "darwin";
const decode = (bytes?: Uint8Array) => new TextDecoder().decode(bytes);

interface SnapshotSession {
  pid: number;
  session_id: string;
  session_id_source: string;
  jsonl: string;
}

interface Snapshot {
  session_listing: string;
  sessions: SnapshotSession[];
}

interface Stub {
  proc: ReturnType<typeof Bun.spawn>;
  pid: number;
  /** Wall clock at spawn — what Claude Code's listing reports as `startedAt` for the process. */
  startedAtMs: number;
}

let scratch: string;
let stateDir: string;
let homeDir: string;
let projectsDir: string;
let cwdDir: string;
let binDir: string;
let stubs: Stub[];

beforeEach(() => {
  // realpath: lsof reports the stub's cwd fully resolved (/private/var/...), and the transcript
  // directory name is derived from that path.
  scratch = realpathSync(mkdtempSync(join(tmpdir(), "tw-sid-")));
  stateDir = join(scratch, "state");
  // The watcher finds transcripts under $HOME/.claude/projects, so the fixture is a fake HOME
  // rather than a dedicated seam: the pre-fix watcher reads the same place, which is what
  // makes these tests fail on it for the original reason and not for a missing variable.
  homeDir = join(scratch, "home");
  projectsDir = join(homeDir, ".claude", "projects");
  // No character here but `/` and `-` needs flattening, so the pre-fix watcher resolves this
  // cwd's project dir too — which is what lets AT3 reproduce the original defect on old code.
  cwdDir = join(scratch, "workdir");
  binDir = join(scratch, "bin");
  for (const dir of [stateDir, projectsDir, cwdDir, binDir]) mkdirSync(dir, { recursive: true });
  stubs = [];
});

afterEach(() => {
  for (const stub of stubs) stub.proc.kill();
  rmSync(scratch, { recursive: true, force: true });
});

const uuid = () => crypto.randomUUID();

/** Claude Code's project-directory name for a cwd. */
const flatten = (cwd: string) => cwd.replace(/[^A-Za-z0-9]/g, "-");

function writeTranscript(projectDirName: string, sessionId: string): string {
  const dir = join(projectsDir, projectDirName);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${sessionId}.jsonl`);
  writeFileSync(path, "{}\n");
  return path;
}

/**
 * A process the watcher accepts as a claude CLI: `sleep` re-labelled so its argv starts with a
 * `<path>/claude` word (see snapshot-grouping.test.ts for why the label never touches disk).
 * `resumeId` puts `--resume <id>` into that argv, the launch-time id the watcher falls back to.
 */
async function spawnStub(resumeId?: string, cwd = cwdDir): Promise<Stub> {
  const label = `/tw-stub-${uuid()}/claude${resumeId ? ` --resume ${resumeId}` : ""}`;
  // The watcher compares the listing to ps lstart, which uses the host clock.
  const startedAtMs = Math.floor(performance.timeOrigin + performance.now());
  const proc = Bun.spawn(["bash", "-c", 'exec -a "$0" sleep 300', label], {
    cwd,
    stdout: "ignore",
    stderr: "ignore",
  });
  const stub = { proc, pid: proc.pid, startedAtMs };
  stubs.push(stub);
  for (let i = 0; i < 150; i++) {
    const seen = decode(Bun.spawnSync(["ps", "-o", "command=", "-p", String(proc.pid)]).stdout);
    if (seen.trim().startsWith(label)) return stub;
    await Bun.sleep(20);
  }
  throw new Error("stub claude process never took on its claude argv0");
}

/** One row of `claude agents --json`, shaped like the real thing. */
function listed(stub: Stub, sessionId: string, startedAt = stub.startedAtMs) {
  return { pid: stub.pid, sessionId, startedAt, cwd: cwdDir, kind: "interactive", status: "idle" };
}

/**
 * A fake `claude` that answers `agents --json` — and only that, so a watcher invoking it with
 * any other arguments reads as an unavailable listing instead of passing by accident.
 */
function claudeListing(entries: unknown): string {
  writeFileSync(join(scratch, "listing.json"), JSON.stringify(entries));
  return fakeClaude('[ "$1" = agents ] && [ "$2" = --json ] || exit 64\ncat "$TW_LISTING"');
}

function fakeClaude(body: string): string {
  const path = join(binDir, "claude");
  writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return path;
}

function runWatcher(claudeBin: string) {
  // Narrow the watcher's whole-process-table scan to this test's stubs; pass every other `ps`
  // call through. Without it any real claude on the machine would be a candidate.
  writeFileSync(
    join(binDir, "ps"),
    [
      "#!/bin/sh",
      'case "$*" in',
      '  *-axww*) exec /bin/ps -o pid=,command= -p "$TW_STUB_PIDS" ;;',
      '  *) exec /bin/ps "$@" ;;',
      "esac",
      "",
    ].join("\n"),
    { mode: 0o755 }
  );
  const env: Record<string, string | undefined> = {
    ...process.env,
    HOME: homeDir,
    TAB_WATCHER_STATE_DIR: stateDir,
    TAB_WATCHER_FORCE_EMPTY_DUMP: "1",
    TAB_WATCHER_CLAUDE_BIN: claudeBin,
    CLAUDE_BIN_PATTERN: "/sleep$",
    TW_LISTING: join(scratch, "listing.json"),
    TW_STUB_PIDS: stubs.map((s) => s.pid).join(","),
    PATH: `${binDir}:${process.env.PATH ?? ""}`,
  };
  // A developer's own override would point the watcher away from the fixture HOME.
  delete env.CLAUDE_CONFIG_DIR;
  const proc = Bun.spawnSync(["bash", WATCHER_SH], { env });
  if (proc.exitCode !== 0)
    throw new Error(`watcher exited ${proc.exitCode}: ${decode(proc.stderr)}`);
  const snapshot: Snapshot = JSON.parse(readFileSync(join(stateDir, "snapshot.json"), "utf8"));
  const forPid = (pid: number) => {
    const row = snapshot.sessions.find((s) => s.pid === pid);
    if (!row) throw new Error(`no snapshot row for stub pid ${pid}`);
    return row;
  };
  return { snapshot, forPid };
}

describe.skipIf(!isDarwin)("producer: where session_id comes from", () => {
  test("ten processes in one project each get their own listed id (AT1)", async () => {
    const wanted = new Map<number, string>();
    for (let i = 0; i < 10; i++) wanted.set((await spawnStub()).pid, uuid());
    // One transcript in the shared project dir, newer than everything: the file the old
    // fallback handed to all ten.
    writeTranscript(flatten(cwdDir), uuid());

    const { snapshot, forPid } = runWatcher(
      claudeListing(stubs.map((s) => listed(s, wanted.get(s.pid) ?? "")))
    );

    expect(snapshot.sessions).toHaveLength(10);
    expect(new Set(snapshot.sessions.map((s) => s.session_id)).size).toBe(10);
    for (const [pid, sessionId] of wanted) {
      expect(forPid(pid).session_id).toBe(sessionId);
      expect(forPid(pid).session_id_source).toBe("claude-agents");
    }
    expect(snapshot.session_listing).toBe("ok");
  });

  test("records nothing, not a neighbour's transcript, when no source names the session (AT3)", async () => {
    const a = await spawnStub();
    const b = await spawnStub();
    writeTranscript(flatten(cwdDir), uuid());

    const { forPid } = runWatcher(claudeListing([]));

    for (const stub of [a, b]) {
      expect(forPid(stub.pid).session_id).toBe("");
      expect(forPid(stub.pid).session_id_source).toBe("");
      expect(forPid(stub.pid).jsonl).toBe("");
    }
  });

  test("prefers the listed id over a stale --resume id in argv (the /clear case)", async () => {
    const launchedWith = uuid();
    const current = uuid();
    const stub = await spawnStub(launchedWith);

    const { forPid } = runWatcher(claudeListing([listed(stub, current)]));

    expect(forPid(stub.pid).session_id).toBe(current);
    expect(forPid(stub.pid).session_id_source).toBe("claude-agents");
  });

  test("does not trust a listing row whose start time belongs to another process (AT5)", async () => {
    const stub = await spawnStub();
    const anHourOff = stub.startedAtMs - 3_600_000;

    const { forPid } = runWatcher(claudeListing([listed(stub, uuid(), anHourOff)]));

    expect(forPid(stub.pid).session_id).toBe("");
  });

  test("falls back to argv, and says so, when the listing is unavailable (AT6)", async () => {
    const launchedWith = uuid();
    const resumed = await spawnStub(launchedWith);
    const bare = await spawnStub();

    const { snapshot, forPid } = runWatcher(fakeClaude("exit 1"));

    expect(snapshot.session_listing).toBe("unavailable");
    expect(forPid(resumed.pid).session_id).toBe(launchedWith);
    expect(forPid(resumed.pid).session_id_source).toBe("argv");
    expect(forPid(bare.pid).session_id).toBe("");
  });

  test("treats unparseable listing output as unavailable instead of failing the run", async () => {
    const stub = await spawnStub();

    const { snapshot, forPid } = runWatcher(fakeClaude("echo 'not json'"));

    expect(snapshot.session_listing).toBe("unavailable");
    expect(forPid(stub.pid).session_id).toBe("");
  });

  // The listing is another program's output. Whatever it prints, the cycle must still write a
  // snapshot: a watcher that dies on a malformed reply records nothing at all, which is worse
  // than the ids it was trying to improve. `runWatcher` throws on a non-zero exit, so each of
  // these also asserts the run survived.
  test.each([
    ["bytes that are not UTF-8", "printf '\\377\\376\\200[]'"],
    ["JSON nested past the parser's depth", "printf '%*s' 200000 '' | tr ' ' '['"],
    ["a JSON value that is not a list", "echo '{\"pid\": 1}'"],
    ["nothing at all", "true"],
  ])("treats %s from the listing as unavailable and still falls back to argv", async (_, body) => {
    const launchedWith = uuid();
    const resumed = await spawnStub(launchedWith);

    const { snapshot, forPid } = runWatcher(fakeClaude(body));

    expect(snapshot.session_listing).toBe("unavailable");
    expect(forPid(resumed.pid).session_id).toBe(launchedWith);
    expect(forPid(resumed.pid).session_id_source).toBe("argv");
  });

  test("reads a good listing even when the command also writes non-UTF-8 to stderr", async () => {
    const stub = await spawnStub();
    const sessionId = uuid();
    writeFileSync(join(scratch, "listing.json"), JSON.stringify([listed(stub, sessionId)]));

    const { snapshot, forPid } = runWatcher(
      fakeClaude("printf '\\377\\376 warning\\n' >&2\ncat \"$TW_LISTING\"")
    );

    expect(snapshot.session_listing).toBe("ok");
    expect(forPid(stub.pid).session_id).toBe(sessionId);
  });

  test("ignores listing rows of the wrong shape without discarding the good ones", async () => {
    const good = await spawnStub();
    const bad = await spawnStub();
    const sessionId = uuid();

    const { snapshot, forPid } = runWatcher(
      claudeListing([
        null,
        7,
        "row",
        { ...listed(bad, uuid()), pid: String(bad.pid) },
        { ...listed(bad, uuid()), sessionId: "$(touch /tmp/x)" },
        { ...listed(bad, uuid()), startedAt: "just now" },
        { ...listed(bad, uuid()), startedAt: null },
        listed(good, sessionId),
      ])
    );

    expect(snapshot.session_listing).toBe("ok");
    expect(forPid(good.pid).session_id).toBe(sessionId);
    expect(forPid(bad.pid).session_id).toBe("");
  });

  test("never assigns one id to two processes: argv twins are both blanked", async () => {
    const shared = uuid();
    const a = await spawnStub(shared);
    const b = await spawnStub(shared);

    const { forPid } = runWatcher(fakeClaude("exit 1"));

    expect(forPid(a.pid).session_id).toBe("");
    expect(forPid(b.pid).session_id).toBe("");
  });

  test("never assigns one id to two processes: the listed holder keeps it over an argv claim", async () => {
    const shared = uuid();
    const holder = await spawnStub();
    const staleClaim = await spawnStub(shared);

    const { forPid } = runWatcher(claudeListing([listed(holder, shared)]));

    expect(forPid(holder.pid).session_id).toBe(shared);
    expect(forPid(staleClaim.pid).session_id).toBe("");
  });

  test("locates the transcript by the documented directory name, else by a unique id match", async () => {
    // The dot is the point: Claude Code flattens EVERY non-alphanumeric character to `-`, and
    // the watcher used to replace only `/`, so it never found this project's transcripts.
    const dottedCwd = join(scratch, "work.dir");
    mkdirSync(dottedCwd);
    const documented = await spawnStub(undefined, dottedCwd);
    const elsewhere = await spawnStub();
    const neverPrompted = await spawnStub();
    const ids = { documented: uuid(), elsewhere: uuid(), neverPrompted: uuid() };
    const documentedPath = writeTranscript(flatten(dottedCwd), ids.documented);
    // A project dir this cwd does not flatten to — the >200-character truncate-and-hash case.
    const elsewherePath = writeTranscript("some-truncated-name-1a2b3c", ids.elsewhere);

    const { forPid } = runWatcher(
      claudeListing([
        listed(documented, ids.documented),
        listed(elsewhere, ids.elsewhere),
        listed(neverPrompted, ids.neverPrompted),
      ])
    );

    expect(forPid(documented.pid).jsonl).toBe(documentedPath);
    expect(forPid(elsewhere.pid).jsonl).toBe(elsewherePath);
    // A process that has not been prompted yet has an id and no transcript. The id is real and
    // is recorded; the transcript is not invented.
    expect(forPid(neverPrompted.pid).session_id).toBe(ids.neverPrompted);
    expect(forPid(neverPrompted.pid).jsonl).toBe("");
  });
});

describe("consumer: a snapshot whose ids cannot be trusted", () => {
  const ID_A = "aaaaaaaa-0000-4000-8000-000000000001";
  const ID_B = "bbbbbbbb-0000-4000-8000-000000000002";
  const ID_C = "cccccccc-0000-4000-8000-000000000003";

  /**
   * Entries with real transcripts on disk, so nothing but the guard keeps them out of the plan.
   * Shaped like the fixed watcher's output unless `legacy` drops the two provenance fields.
   */
  function snapshotOf(
    sessionIds: string[],
    { legacy = false, source = "claude-agents" } = {}
  ): string {
    const sessions = sessionIds.map((sessionId, i) => ({
      pid: 1000 + i,
      session_id: sessionId,
      ...(legacy ? {} : { session_id_source: sessionId ? source : "" }),
      cwd: cwdDir,
      jsonl: sessionId ? writeTranscript(flatten(cwdDir), sessionId) : "",
      tty: `ttys${900 + i}`,
      iterm_window_id: "",
      iterm_tab_title: "",
      uptime_sec: 1,
    }));
    const path = join(stateDir, "given.json");
    writeFileSync(
      path,
      JSON.stringify({
        timestamp: "2026-12-17T12:00:00Z",
        ...(legacy ? {} : { session_listing: "ok" }),
        sessions,
      })
    );
    return path;
  }

  function runResume(snapshotPath: string, ...flags: string[]) {
    const proc = Bun.spawnSync(
      ["bash", RESUME_SH, "--snapshot", snapshotPath, "--dry-run", ...flags],
      { env: { ...process.env, TAB_WATCHER_STATE_DIR: stateDir } }
    );
    return {
      exitCode: proc.exitCode ?? -1,
      stdout: decode(proc.stdout),
      stderr: decode(proc.stderr),
    };
  }

  test("refuses a snapshot that gives one id to two tabs, and plans nothing (AT4)", () => {
    const result = runResume(snapshotOf([ID_A, ID_A, ID_B]));

    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain("more than one tab");
    expect(result.stderr).toContain("--skip-duplicates");
    expect(result.stdout).not.toContain("TAB");
  });

  test("--skip-duplicates restores only the unambiguous sessions (AT4)", () => {
    const result = runResume(snapshotOf([ID_A, ID_A, ID_B]), "--skip-duplicates");

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain(`TAB ${ID_B.slice(0, 8)}`);
    expect(result.stdout).not.toContain(ID_A.slice(0, 8));
    expect(result.stderr).toContain("2 entries");
  });

  test("plans every session when all ids are distinct", () => {
    const result = runResume(snapshotOf([ID_A, ID_B, ID_C]));

    expect(result.exitCode).toBe(0);
    for (const id of [ID_A, ID_B, ID_C]) expect(result.stdout).toContain(`TAB ${id.slice(0, 8)}`);
    expect(result.stderr).not.toContain("session id");
  });

  test("warns that a legacy snapshot's ids are a guess even when none repeat", () => {
    // Distinct ids pass the duplicate guard, and a pre-fix watcher still wrote each one as
    // "newest transcript in the project" — one un-resumed tab per project is all it takes.
    const result = runResume(snapshotOf([ID_A, ID_B], { legacy: true }));

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain("before the watcher checked session ids");
    expect(result.stdout).toContain(`TAB ${ID_A.slice(0, 8)}`);
  });

  test("warns when ids are launch-time values Claude Code did not confirm", () => {
    const result = runResume(snapshotOf([ID_A, ID_B], { source: "argv" }));

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain("2 session id(s) are the --resume value");
  });

  test("warns how many sessions had no recorded id, and still restores the rest (AT7)", () => {
    const result = runResume(snapshotOf([ID_A, "", ""]));

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain("2 session(s) have no recorded session id");
    expect(result.stdout).toContain(`TAB ${ID_A.slice(0, 8)}`);
  });
});
