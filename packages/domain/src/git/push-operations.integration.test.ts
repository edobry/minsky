/* eslint-disable custom/no-real-fs-in-tests -- integration: real git, hook and process behavior */
/**
 * What a push leaves behind, against a real git, a real `pre-push` hook and a bare repository in a
 * temp directory (mt#3881). The recorded pids are what the assertions check, so they see the
 * processes themselves and not a report about them.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync, spawn } from "child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { execAsync } from "@minsky/shared/exec";
import { createPushClaimer } from "./push-claims";
import { pushWithConfirmation, verifyRemoteRefAdvanced } from "./push-operations";
import { clockShiftSource } from "../../../../tests/clock-shift";
import {
  pushFromParamsWithConfirmation,
  statusFromParams,
  type PushWithConfirmationConfig,
  type PushWithConfirmationResult,
} from "../git";
import {
  BRANCH,
  git,
  hookRunning,
  isAlive,
  letHooksGo,
  makePushFixture,
  markerDirectory,
  markerNamesPush,
  markers,
  pidsIn,
  pushRecorded,
  remoteHead,
  removePushFixtures,
  survivors,
  until,
  type PushFixture,
} from "./test-utils/push-fixture";

const REF_NAME_FORMAT = "--format=%(refname)";
const FAR_LIMIT_MS = 60_000;

// A child does not load the test preload, and it judges times that this process judges too.
const SHIFT_CLOCK = clockShiftSource();

afterEach(removePushFixtures);

/** A push in a process of its own, begun at `startAtMs`. It prints its result as one line of JSON. */
function pushInOtherProcess(fixture: PushFixture, startAtMs = 0) {
  const script = `
    import "reflect-metadata";
    ${SHIFT_CLOCK}
    const { pushFromParamsWithConfirmation } = await import("${import.meta.dir}/../git");
    await Bun.sleep(Math.max(0, ${startAtMs} - Date.now()));
    const result = await pushFromParamsWithConfirmation({ repo: "${fixture.work}" });
    console.log("RESULT " + JSON.stringify(result));
    process.exit(0);
  `;
  const child = spawn("bun", ["-e", script], { stdio: ["ignore", "pipe", "inherit"] });
  const result = new Promise<PushWithConfirmationResult | null>((resolve) => {
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
    child.once("close", () => {
      const line = output.split("\n").find((candidate) => candidate.startsWith("RESULT "));
      resolve(line ? (JSON.parse(line.slice(7)) as PushWithConfirmationResult) : null);
    });
  });
  return { child, result };
}

/**
 * A push in another process that may be killed now: its hook runs, and the marker names it.
 *
 * The hook alone is too early. The starter writes the push into the marker after it has started
 * it, and killed before that it leaves a marker that names no push. The next push is then not
 * refused: it starts a second run, whose hook waits for the test that waits for the push.
 */
async function runningPushInOtherProcess(fixture: PushFixture) {
  const other = pushInOtherProcess(fixture);
  await hookRunning(fixture);
  await pushRecorded(fixture);
  return other;
}

const push = (fixture: PushFixture, config: PushWithConfirmationConfig = {}) =>
  pushFromParamsWithConfirmation(
    { repo: fixture.work },
    { pushTimeoutMs: FAR_LIMIT_MS, ...config }
  );

describe("a push that is stopped", () => {
  test("at its limit, leaves no process behind and says that it failed", async () => {
    const fixture = await makePushFixture();

    let result = await push(fixture, { pushTimeoutMs: 3_000 });
    // A busy machine may need longer than that to reach the hook.
    if (pidsIn(fixture.hookRuns).length === 0)
      result = await push(fixture, { pushTimeoutMs: 20_000 });

    expect(pidsIn(fixture.hookRuns)).toHaveLength(1);
    expect(survivors(fixture)).toEqual([]);
    expect(result).toMatchObject({ pushed: false, pushState: "failed", pushTimedOut: true });
    expect(result.pushUnconfirmed).toBeUndefined();
    expect(remoteHead(fixture)).toBeNull();
    expect(markers(fixture)).toEqual([]);
  }, 40_000);

  test("because its caller is gone, leaves no process behind, and the next push goes through", async () => {
    const fixture = await makePushFixture();
    const caller = new AbortController();
    const first = push(fixture, { callSignal: caller.signal });
    await hookRunning(fixture);

    caller.abort();
    const result = await first;

    expect(survivors(fixture)).toEqual([]);
    expect(result).toMatchObject({ pushed: false, pushState: "failed" });
    expect(result.pushTimedOut).toBeUndefined();

    letHooksGo(fixture);
    expect(await push(fixture)).toMatchObject({ pushed: true, pushState: "landed" });
    expect(pidsIn(fixture.hookRuns)).toHaveLength(2);
  }, 40_000);

  test("does not start at all when its caller is gone already", async () => {
    const fixture = await makePushFixture();
    const result = await push(fixture, { callSignal: AbortSignal.abort() });
    expect(result).toMatchObject({ pushed: false, pushState: "failed" });
    expect(pidsIn(fixture.hookRuns)).toEqual([]);
  }, 40_000);

  test("after the commit arrived, says that it landed", async () => {
    const fixture = await makePushFixture();
    letHooksGo(fixture);
    // The remote has moved its branch when this hook runs, and git still waits for it.
    const arrived = join(fixture.root, "arrived");
    const hook = join(fixture.remote, "hooks", "post-receive");
    writeFileSync(hook, `#!/bin/sh\necho $$ > '${arrived}'\nsleep 30\n`, { mode: 0o755 });
    const caller = new AbortController();

    const running = push(fixture, { callSignal: caller.signal });
    await until("the commit has arrived", () => pidsIn(arrived).length === 1);
    caller.abort();

    expect(await running).toMatchObject({
      pushed: true,
      pushState: "landed",
      pushConfirmedVia: "remote-check",
    });
    expect(pidsIn(arrived).filter(isAlive)).toEqual([]);
  }, 40_000);
});

describe("observing a push after a lost reply", () => {
  const observe = (fixture: PushFixture) =>
    statusFromParams({ repo: fixture.work, pushEvidence: true }).then((r) => r.pushEvidence);

  test("a pinned push updates the configured tracking ref for the published branch", async () => {
    const fixture = await makePushFixture();
    letHooksGo(fixture);
    expect((await push(fixture)).pushed).toBe(true);
    expect(
      git(fixture.work, "for-each-ref", "--format=%(objectname)", `refs/remotes/origin/${BRANCH}`)
    ).toBe(git(fixture.work, "rev-parse", "HEAD"));
  }, 40000);

  test("reports the active hook and the exact landed commit without another launch", async () => {
    const fixture = await makePushFixture();
    const commit = git(fixture.work, "rev-parse", "HEAD");
    const first = push(fixture);
    await hookRunning(fixture);
    const active = await observe(fixture);
    letHooksGo(fixture);
    await first;
    const landed = await observe(fixture);
    expect(active).toMatchObject({
      branch: BRANCH,
      localCommit: commit,
      activity: "running",
      runningCommit: commit,
      remoteState: "absent",
    });
    expect(landed).toMatchObject({
      localCommit: commit,
      remoteCommit: commit,
      remoteState: "matches",
      activity: "idle",
      lastAttempt: { commit, result: "pushed" },
    });
    expect(pidsIn(fixture.hookRuns)).toHaveLength(1);
    git(fixture.work, "commit", "--allow-empty", "-m", "later");
    expect(await observe(fixture)).toMatchObject({
      remoteCommit: commit,
      remoteState: "different",
      lastAttempt: null,
    });
  }, 40000);

  test("prevents a push if it cannot record the owner", async () => {
    const fixture = await makePushFixture();
    writeFileSync(markerDirectory(fixture), "unavailable");
    letHooksGo(fixture);
    const result = await push(fixture);
    expect(result).toMatchObject({ pushed: false, pushState: "unknown", pushUnconfirmed: true });
    expect(pidsIn(fixture.hookRuns)).toEqual([]);
    expect(remoteHead(fixture)).toBeNull();
    expect(await observe(fixture)).toMatchObject({ activity: "unknown" });
  }, 40000);

  test("keeps the gate failure without storing the output", async () => {
    const fixture = await makePushFixture();
    writeFileSync(
      join(fixture.root, "hooks", "pre-push"),
      "#!/bin/sh\necho 'Tests must pass before pushing' >&2\necho private-diagnostic >&2\nexit 1\n"
    );
    const result = await push(fixture);
    const report = await observe(fixture);
    expect(result.pushState).toBe("failed");
    expect(report).toMatchObject({
      activity: "idle",
      remoteState: "absent",
      lastAttempt: { result: "hook-failed" },
    });
    expect(JSON.stringify(report)).not.toContain("private-diagnostic");
  }, 40000);

  test("a corrupt owner record cannot license a second hook", async () => {
    const fixture = await makePushFixture();
    const first = push(fixture);
    await hookRunning(fixture);
    await pushRecorded(fixture);
    const [path] = markers(fixture);
    if (!path) throw Error("missing marker");
    letHooksGo(fixture);
    await first;
    writeFileSync(path, "{");
    expect(await observe(fixture)).toMatchObject({ activity: "unknown", remoteState: "matches" });
    expect(await push(fixture)).toMatchObject({ pushState: "unknown", pushUnconfirmed: true });
    expect(pidsIn(fixture.hookRuns)).toHaveLength(1);
  }, 40000);

  test("an unreachable origin leaves a retry unconfirmed without launching a hook", async () => {
    const fixture = await makePushFixture();
    git(fixture.work, "remote", "set-url", "origin", join(fixture.root, "missing.git"));
    expect(await observe(fixture)).toMatchObject({ remoteState: "unknown", remoteCommit: null });
    expect(await push(fixture, { resume: true })).toMatchObject({
      pushState: "unknown",
      pushUnconfirmed: true,
    });
    expect(pidsIn(fixture.hookRuns)).toEqual([]);
  }, 40000);

  test("an ordinary push refuses a cached branch from a different checkout", async () => {
    const fixture = await makePushFixture();
    letHooksGo(fixture);
    const result = await push(fixture, { branch: "task/previous" });
    expect(result.pushed).toBe(false);
    expect(pidsIn(fixture.hookRuns)).toEqual([]);
    expect(git(fixture.remote, "branch", "--list")).toBe("");
  }, 40000);

  test("a replacement commit cannot inherit the checks of a clean retry", async () => {
    const fixture = await makePushFixture();
    const expectedSha = git(fixture.work, "rev-parse", "HEAD");
    git(fixture.work, "commit", "--allow-empty", "-m", "replacement");
    letHooksGo(fixture);
    const result = await push(fixture, { resume: true, expectedSha });
    expect(result).toMatchObject({ pushed: false, pushState: "unknown" });
    expect(pidsIn(fixture.hookRuns)).toEqual([]);
    expect(remoteHead(fixture)).toBeNull();
  }, 40000);

  test("failed publication of a receipt leaves an unresolved attempt", async () => {
    const fixture = await makePushFixture();
    letHooksGo(fixture);
    const result = await pushWithConfirmation(
      { repoPath: fixture.work },
      {
        requireClaim: true,
        execAsync,
        claimPush: async (request) => {
          const claim = await createPushClaimer(execAsync)(request);
          const [marker] = markers(fixture);
          if (!marker) throw new Error("Expected the push claim before publishing its receipt");
          const receipt = marker.slice(0, -5).replace(/\/([^/]+)$/, "-$1.result");
          mkdirSync(receipt);
          return claim;
        },
      }
    );
    expect(result.pushed).toBe(true);
    expect(markers(fixture)).toHaveLength(1);
    expect(await observe(fixture)).toMatchObject({ activity: "unknown", lastAttempt: null });
  }, 40000);

  test("a stale branch after a handover cannot push the current branch under a different claim", async () => {
    const fixture = await makePushFixture();
    letHooksGo(fixture);
    const result = await push(fixture, { resume: true, branch: "task/previous" });
    expect(result).toMatchObject({ pushed: false, pushState: "unknown", pushUnconfirmed: true });
    expect(pidsIn(fixture.hookRuns)).toEqual([]);
    expect(remoteHead(fixture)).toBeNull();
  }, 40000);

  test("a checkout move after validation prevents publication of either commit", async () => {
    const fixture = await makePushFixture();
    const commit = git(fixture.work, "rev-parse", "HEAD");
    letHooksGo(fixture);
    let moved = false;
    const result = await pushWithConfirmation(
      { repoPath: fixture.work },
      {
        requireClaim: true,
        claimPush: createPushClaimer(execAsync),
        execAsync: async (command, options) => {
          if (command.endsWith(" remote") && !moved) {
            moved = true;
            git(fixture.work, "commit", "--allow-empty", "-m", "replacement");
            git(fixture.work, "switch", "-c", "other");
          }
          return execAsync(command, options);
        },
      },
      { resume: true }
    );
    expect(moved).toBe(true);
    // A pinned ref alone still permits the hook to test the wrong checkout.
    expect(git(fixture.work, "rev-parse", "HEAD")).not.toBe(commit);
    expect(result.pushed).toBe(false);
    expect(pidsIn(fixture.hookRuns)).toEqual([]);
    expect(remoteHead(fixture)).toBeNull();
    expect(git(fixture.remote, "branch", REF_NAME_FORMAT)).toBe("");
  }, 40000);

  test("a retarget invalidates the receipt for the same local commit", async () => {
    const fixture = await makePushFixture();
    letHooksGo(fixture);
    expect((await push(fixture)).pushed).toBe(true);
    const other = join(fixture.root, "new.git");
    git(fixture.root, "init", "--bare", other);
    git(fixture.work, "remote", "set-url", "origin", other);
    expect(await observe(fixture)).toMatchObject({ remoteState: "absent", lastAttempt: null });
  }, 40000);

  test.each(["before", "after"])(
    "a retarget %s the remote read cannot redirect a retry",
    async (when) => {
      const fixture = await makePushFixture();
      letHooksGo(fixture);
      const other = join(fixture.root, "replacement.git");
      git(fixture.root, "init", "--bare", other);
      let changed = false;
      const result = await pushWithConfirmation(
        { repoPath: fixture.work },
        {
          requireClaim: true,
          claimPush: createPushClaimer(execAsync),
          execAsync: async (command, options) => {
            if (changed || !command.includes(" ls-remote ")) return execAsync(command, options);
            const reply = when === "after" ? await execAsync(command, options) : undefined;
            git(fixture.work, "remote", "set-url", "origin", other);
            changed = true;
            return reply ?? execAsync(command, options);
          },
        },
        { resume: true }
      );
      expect(changed).toBe(true);
      expect(result).toMatchObject({ pushed: false, pushUnconfirmed: true });
      expect(pidsIn(fixture.hookRuns)).toEqual([]);
      expect(remoteHead(fixture)).toBeNull();
      expect(git(other, "branch", REF_NAME_FORMAT)).toBe("");
    },
    40000
  );

  test("a retarget at Git launch cannot redirect the pinned source and destination", async () => {
    const fixture = await makePushFixture();
    letHooksGo(fixture);
    const commit = git(fixture.work, "rev-parse", "HEAD");
    const other = join(fixture.root, "redirect.git");
    git(fixture.root, "init", "--bare", other);
    let pins: unknown;
    const result = await pushWithConfirmation(
      { repoPath: fixture.work },
      {
        requireClaim: true,
        claimPush: createPushClaimer(execAsync),
        execAsync: async (command, options) => {
          if (command.includes(" push ")) {
            const env = options?.env as Record<string, string>;
            pins = [env.MINSKY_EXPECTED_PUSH_BRANCH, env.MINSKY_EXPECTED_PUSH_HEAD];
            git(fixture.work, "remote", "set-url", "origin", other);
          }
          return execAsync(command, options);
        },
      },
      { resume: true }
    );
    expect(pins).toEqual([BRANCH, commit]);
    expect(result).toMatchObject({ pushed: false, pushUnconfirmed: true });
    expect(remoteHead(fixture)).toBe(commit);
    expect(git(fixture.remote, "branch", REF_NAME_FORMAT)).toBe(`refs/heads/${BRANCH}`);
    expect(git(other, "branch", REF_NAME_FORMAT)).toBe("");
    expect(await observe(fixture)).toMatchObject({ remoteState: "absent", lastAttempt: null });
  }, 40000);

  test("a replaced owner during final checkout verification prevents the hook", async () => {
    const fixture = await makePushFixture();
    letHooksGo(fixture);
    let replaced = false;
    const result = await pushWithConfirmation(
      { repoPath: fixture.work },
      {
        requireClaim: true,
        claimPush: createPushClaimer(execAsync),
        execAsync: async (command, options) => {
          if (!replaced && command.endsWith(" remote")) {
            const [marker] = markers(fixture);
            if (!marker) throw new Error("Missing fixture owner");
            writeFileSync(
              marker,
              JSON.stringify({ ...JSON.parse(readFileSync(marker, "utf8")), token: "replacement" })
            );
            replaced = true;
          }
          return execAsync(command, options);
        },
      },
      { resume: true }
    );
    expect(replaced).toBe(true);
    expect(result.pushed).toBe(false);
    expect(pidsIn(fixture.hookRuns)).toEqual([]);
    expect(remoteHead(fixture)).toBeNull();
    expect(markers(fixture)).toHaveLength(1);
  }, 40000);

  test("a completed hook between observations invalidates an earlier absence", async () => {
    const fixture = await makePushFixture();
    const running = push(fixture);
    await hookRunning(fixture);
    let finished = false;
    const result = await statusFromParams(
      { repo: fixture.work, pushEvidence: true },
      async (...args) => {
        const reply = await verifyRemoteRefAdvanced(...args);
        letHooksGo(fixture);
        await running;
        finished = true;
        return reply;
      }
    );
    if (!finished) letHooksGo(fixture);
    await running;
    expect(result.pushEvidence).toMatchObject({ remoteState: "unknown", remoteCommit: null });
    expect(remoteHead(fixture)).toBe(git(fixture.work, "rev-parse", "HEAD"));
  }, 40000);

  test("a fetch-only match with another push destination cannot confirm a resume", async () => {
    const fixture = await makePushFixture();
    letHooksGo(fixture);
    await push(fixture);
    const other = join(fixture.root, "other.git");
    git(fixture.root, "init", "--bare", other);
    git(fixture.work, "remote", "set-url", "--push", "origin", other);
    const result = await push(fixture, { resume: true });
    expect(result).toMatchObject({ pushed: false, pushState: "unknown", pushUnconfirmed: true });
    expect(await observe(fixture)).toMatchObject({ remoteState: "unknown", remoteCommit: null });
    expect(pidsIn(fixture.hookRuns)).toHaveLength(1);
  }, 40000);

  test("retargeting during the final checkout read invalidates a matching remote", async () => {
    const fixture = await makePushFixture();
    letHooksGo(fixture);
    const commit = git(fixture.work, "rev-parse", "HEAD");
    await push(fixture);
    const other = join(fixture.root, "later.git");
    git(fixture.root, "init", "--bare", other);
    let observed = false;
    const result = await pushWithConfirmation(
      { repoPath: fixture.work },
      {
        requireClaim: true,
        claimPush: createPushClaimer(execAsync),
        execAsync: async (command, options) => {
          const response = await execAsync(command, options);
          if (command.includes(" ls-remote ")) observed = true;
          if (observed && command.endsWith(" rev-parse HEAD")) {
            git(fixture.work, "remote", "set-url", "origin", other);
          }
          return response;
        },
      },
      { resume: true }
    );
    expect(git(fixture.work, "remote", "get-url", "origin")).toBe(other);
    expect(remoteHead(fixture)).toBe(commit);
    expect(git(other, "branch", REF_NAME_FORMAT)).toBe("");
    expect(pidsIn(fixture.hookRuns)).toHaveLength(1);
    expect(result).toMatchObject({ pushed: false, pushState: "unknown", pushUnconfirmed: true });
  }, 40000);

  test("a clean resume sees a late landing before starting another hook", async () => {
    const fixture = await makePushFixture();
    letHooksGo(fixture);
    await push(fixture);
    const result = await push(fixture, { resume: true });
    expect(result).toMatchObject({ pushed: true, pushConfirmedVia: "remote-check" });
    expect(pidsIn(fixture.hookRuns)).toHaveLength(1);
  }, 40000);
});

describe("a second push of the same branch", () => {
  test("is refused and told which push is running", async () => {
    const fixture = await makePushFixture();
    const pushedCommit = git(fixture.work, "rev-parse", "HEAD");
    const first = push(fixture);
    await hookRunning(fixture);
    git(fixture.work, "commit", "--allow-empty", "-m", "second", "--no-verify");

    const second = await push(fixture);

    expect(pidsIn(fixture.hookRuns)).toHaveLength(1);
    expect(second).toMatchObject({
      pushed: false,
      pushState: "in-flight",
      runningPush: {
        branch: BRANCH,
        remote: "origin",
        commit: pushedCommit,
        ownerPid: process.pid,
      },
    });
    expect(second.pushDetail).toContain(`a push of ${BRANCH} is already running`);
    expect(second.pushDetail).toContain(`process ${second.runningPush?.command?.pid}`);

    letHooksGo(fixture);
    expect(await first).toMatchObject({ pushed: true, pushState: "landed" });
    expect(remoteHead(fixture)).toBe(pushedCommit);
    expect(await push(fixture)).toMatchObject({ pushed: true, pushState: "landed" });
    expect(remoteHead(fixture)).toBe(git(fixture.work, "rev-parse", "HEAD"));
  }, 40_000);

  test("does not block a push of another branch", async () => {
    const fixture = await makePushFixture();
    const first = push(fixture);
    await hookRunning(fixture);
    git(fixture.work, "checkout", "-b", "task/y");

    const second = push(fixture);
    await hookRunning(fixture, 2);

    letHooksGo(fixture);
    expect((await first).pushed).toBe(true);
    expect((await second).pushed).toBe(true);
  }, 40_000);

  // The contenders share the shifted start time. Lock age still follows the host filesystem.
  test("of several that start at the same instant, exactly one runs", async () => {
    const fixture = await makePushFixture();
    const startAtMs = Date.now() + 2_500;
    const others = [startAtMs, startAtMs].map((at) => pushInOtherProcess(fixture, at));
    await Bun.sleep(startAtMs - Date.now());
    const own = [push(fixture), push(fixture), push(fixture)];
    await hookRunning(fixture);
    // Every other one ends by itself, because it is refused.
    const all = [...own, ...others.map((other) => other.result)];
    let refused = 0;
    for (const one of all) void one.then((result) => (refused += result?.pushed === false ? 1 : 0));
    await until("four pushes were refused", () => refused === 4, 20_000);

    expect(pidsIn(fixture.hookRuns)).toHaveLength(1);
    letHooksGo(fixture);
    const states = (await Promise.all(all)).map((result) => result?.pushState).sort();
    expect(states).toEqual(["in-flight", "in-flight", "in-flight", "in-flight", "landed"]);
  }, 40_000);
});

describe("a push whose process has ended before it", () => {
  test("goes on and lands, and the next push is told about it", async () => {
    const fixture = await makePushFixture();
    const other = await runningPushInOtherProcess(fixture);

    other.child.kill("SIGKILL");
    expect(await other.result).toBeNull();
    const refused = await push(fixture);

    expect(refused).toMatchObject({ pushState: "in-flight", runningPush: { ownerPid: null } });
    expect(refused.pushDetail).toContain("whose starter has ended, so it finishes by itself");
    expect(pidsIn(fixture.hookRuns)).toHaveLength(1);

    letHooksGo(fixture);
    await until("the orphaned push ends", () => {
      const pid = refused.runningPush?.command?.pid;
      return pid !== undefined && !isAlive(pid);
    });
    expect(remoteHead(fixture)).toBe(git(fixture.work, "rev-parse", "HEAD"));
    expect(await push(fixture)).toMatchObject({ pushed: true, pushState: "landed" });
    expect(markers(fixture)).toEqual([]);
  }, 40_000);

  test("is stopped by the next push when it is past its limit", async () => {
    const fixture = await makePushFixture();
    const other = await runningPushInOtherProcess(fixture);
    other.child.kill("SIGKILL");
    await other.result;
    const [marker] = markers(fixture);
    if (!marker) throw new Error("the running push left no marker");
    const content = JSON.parse(readFileSync(marker, "utf8")) as Record<string, unknown>;
    writeFileSync(marker, JSON.stringify({ ...content, limitAt: new Date(0).toISOString() }));
    const orphans = survivors(fixture);

    const next = push(fixture);
    await hookRunning(fixture, 2);

    expect(orphans).toHaveLength(2);
    expect(orphans.filter(isAlive)).toEqual([]);
    letHooksGo(fixture);
    expect(await next).toMatchObject({ pushed: true, pushState: "landed" });
  }, 40_000);

  test("leaves a marker that exactly one of several pushes replaces", async () => {
    const fixture = await makePushFixture();
    const first = push(fixture);
    await hookRunning(fixture);
    const [marker] = markers(fixture);
    if (!marker) throw new Error("the running push left no marker");
    const content = JSON.parse(readFileSync(marker, "utf8")) as Record<string, unknown>;
    letHooksGo(fixture);
    await first;
    rmSync(fixture.letGo);
    // A process that has ended for certain.
    const ended = execFileSync("sh", ["-c", "echo $$"]).toString().trim();
    writeFileSync(
      marker,
      JSON.stringify({ ...content, token: "left-over", ownerPid: Number(ended) })
    );

    const pushes = [push(fixture), push(fixture), push(fixture)];
    await hookRunning(fixture, 2);
    letHooksGo(fixture);

    const states = (await Promise.all(pushes)).map((result) => result.pushState).sort();
    expect(states).toEqual(["in-flight", "in-flight", "landed"]);
    expect(pidsIn(fixture.hookRuns)).toHaveLength(2);
  }, 40_000);
});

// What the tests above wait for before they kill a push's starter, against files written by hand.
describe("the check that a marker names its push", () => {
  const MARKER = "0123456789abcdef.json";
  const UNRECORDED = { token: "one", startedAt: "2026-01-01T00:00:00.000Z", ownerPid: 4242 };
  const RECORDED = { ...UNRECORDED, command: { pid: 4343, startedAtMs: 0, ownGroup: true } };

  async function fixtureWith(files: Record<string, object>): Promise<PushFixture> {
    const fixture = await makePushFixture();
    mkdirSync(markerDirectory(fixture));
    for (const [name, content] of Object.entries(files)) {
      writeFileSync(join(markerDirectory(fixture), name), JSON.stringify(content));
    }
    return fixture;
  }

  test("says no while the starter has not recorded the push", async () => {
    expect(markerNamesPush(await fixtureWith({ [MARKER]: UNRECORDED }))).toBe(false);
  });

  test("says yes once the starter has recorded the push", async () => {
    expect(markerNamesPush(await fixtureWith({ [MARKER]: RECORDED }))).toBe(true);
  });

  // A starter killed between writing the draft and putting it in the marker's place leaves both.
  test("does not take a draft of the next marker for the marker", async () => {
    const fixture = await fixtureWith({ [MARKER]: UNRECORDED, [`${MARKER}.one`]: RECORDED });
    expect(markerNamesPush(fixture)).toBe(false);
  });
});
