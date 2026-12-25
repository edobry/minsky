/**
 * mt#6021: calls that only wait for a status do not hold up a server that has to restart.
 *
 * The server and the wait loops are the real ones. GitHub and the Ask table are fakes whose status
 * never changes, and time is a fake clock.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { clock } from "@minsky/shared/test-support/fake-clock";
import type { AskRepository } from "@minsky/domain/ask/repository";
import { blockingWaitDigest, waitForBlockingAsk } from "@minsky/domain/ask/blocking-wait";
import { BLOCKING_WAIT_KEY } from "@minsky/domain/ask/edit";
import type { Ask } from "@minsky/domain/ask/types";
import { askWaitForResponse } from "@minsky/domain/ask/wait-for-response";
import type { RepositoryBackend } from "@minsky/domain/repository/index";
import {
  sessionPrChecks,
  trimChecksResult,
} from "@minsky/domain/session/commands/pr-checks-subcommand";
import { sessionPrDrive } from "@minsky/domain/session/commands/pr-drive-subcommand";
import { sessionPrWaitForReview } from "@minsky/domain/session/commands/pr-wait-for-review-subcommand";
import type { SessionProviderInterface } from "@minsky/domain/session/types";
import { ENDED_FOR_RESTART } from "@minsky/domain/utils/server-restart";
import { formatChecksStatusLine } from "../adapters/shared/commands/session/pr-checks-command";
import { formatDriveMessage } from "../adapters/shared/commands/session/pr-drive-command";
import { formatTimeoutMessage } from "../adapters/shared/commands/session/pr-wait-for-review-command";
import { DisconnectTracker } from "./disconnect-tracker";
import { setProcessStalenessDetector } from "./staleness-detector";
import { createTestServer } from "./test-support/create-test-server";
import { getToolsCallHandler } from "./test-support/tools-call-handler";

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const SESSION = { sessionId: "waiting-session" };
const HALF_AN_HOUR = 1_800;
const RECEIPT = "00000000-0000-4000-8000-000000000000";

const CHECKS = "session.pr.checks";
const REVIEW = "session.pr.wait-for-review";
const DRIVE = "session.pr.drive";
const ASK = "asks.wait-for-response";
const ASK_WITH_RECEIPT = "asks.wait-for-response with a waiterId";
const COMMIT = "session.commit";
const QUICK = "quick";

let looks: Record<string, number>;
let reviews: object[];

beforeEach(() => {
  clock.useFakeTimers();
  looks = {};
  reviews = [];
});

afterEach(() => {
  clock.useRealTimers();
  setProcessStalenessDetector(null);
});

function look<T>(at: string, seen: T): T {
  looks[at] = (looks[at] ?? 0) + 1;
  return seen;
}

function createServer() {
  DisconnectTracker.resetForTest("restart-waits-test");
  const exits: number[] = [];
  const server = createTestServer({
    exit: (code) => exits.push(code),
    projectContext: { repositoryPath: "/mock/test-repo" },
  });
  const deps = {
    sessionDB: {
      getSession: async () => ({ session: SESSION.sessionId, pullRequest: { number: 1 } }),
    } as unknown as SessionProviderInterface,
    createBackend: async () =>
      ({
        ci: {
          getChecksForPR: async () =>
            look(CHECKS, {
              allPassed: false,
              summary: { total: 1, passed: 0, failed: 0, pending: 1 },
              checks: [{ name: "build", status: "in_progress", conclusion: null, url: null }],
            }),
        },
        review: { listReviews: async () => look(REVIEW, reviews) },
      }) as unknown as RepositoryBackend,
  };
  const ask = { id: "an-ask", state: "suspended", routingTarget: "operator" } as unknown as Ask;
  ask.metadata = { [BLOCKING_WAIT_KEY]: blockingWaitDigest(RECEIPT, ask) };
  const repo = { getById: async () => look(ASK, ask) } as unknown as AskRepository;
  const tools: Record<string, () => Promise<unknown>> = {
    [CHECKS]: async () =>
      trimChecksResult(
        await sessionPrChecks({ ...SESSION, wait: true, timeoutSeconds: HALF_AN_HOUR }, deps)
      ),
    [REVIEW]: () => sessionPrWaitForReview({ ...SESSION, timeoutSeconds: HALF_AN_HOUR }, deps),
    [DRIVE]: () => sessionPrDrive({ ...SESSION, reviewTimeoutSeconds: HALF_AN_HOUR }, deps),
    [ASK]: () => askWaitForResponse({ id: "an-ask", timeoutSeconds: HALF_AN_HOUR }, { repo }),
    [ASK_WITH_RECEIPT]: () => waitForBlockingAsk(ask.id, RECEIPT, { repo }),
    [COMMIT]: () => new Promise((done) => setTimeout(() => done("committed"), 3 * MINUTE)),
    [QUICK]: async () => "ok",
  };
  for (const [name, handler] of Object.entries(tools)) {
    server.addTool({
      name,
      description: name,
      handler: async (args, progress) => {
        if (name !== DRIVE || !args.postMerge) return handler();
        const seconds = Number(args.deployTimeoutSeconds ?? 600);
        for (const service of (args.services ?? ["a", "b", "c", "d"]) as string[]) {
          progress?.(`Waiting for deployment of ${service}`);
          await new Promise((done) => setTimeout(done, seconds * SECOND));
        }
        return "deployed";
      },
    });
  }

  const handle = getToolsCallHandler((server as unknown as { server: unknown }).server);
  const call = (name: string, args = {}) => {
    const state: { reply?: string; failed?: string } = {};
    handle({ method: "tools/call", params: { name, arguments: args } }, {}).then(
      (result) => (state.reply = (result as { content: { text: string }[] }).content[0]?.text),
      (error: unknown) => (state.failed = String(error))
    );
    return state;
  };
  /** The checkout has moved, and the next call notices it. */
  const becomeStale = () => {
    (server as unknown as { stalenessDetector: unknown }).stalenessDetector = {
      getStaleWarning: () => "loaded from commit abc01234 but the workspace is now at def56789",
      isCurrentlyStale: () => true,
    };
    call(QUICK);
  };
  return { call, exits, becomeStale };
}

/** Lets time pass in steps, with whatever each step wakes up settling before the next. */
async function pass(ms: number): Promise<void> {
  for (let left = ms; left > 0; left -= SECOND) {
    clock.advanceTimersByTime(Math.min(left, SECOND));
    for (let turn = 0; turn < 60; turn++) await Promise.resolve();
  }
}

/** The reply of a wait that ended early: it says so, and nothing in it reads as an outcome. */
const NOT_FINISHED = {
  [CHECKS]: { allPassed: false, summary: { pending: 1 } },
  [REVIEW]: { matched: false },
  [DRIVE]: { state: "NOT_FINISHED", lastSeenReviews: [] },
  [ASK]: { resolved: false, terminal: false, lastState: "suspended" },
};

describe("a server that has to restart ends its waits (mt#6021)", () => {
  test.each([
    [4, 600],
    [3, HALF_AN_HOUR],
  ])(
    "%i sequential waits of %i seconds survive a restart hold without a client token",
    async (count, seconds) => {
      const { call, exits, becomeStale } = createServer();
      const state = call(
        DRIVE,
        seconds === HALF_AN_HOUR
          ? { postMerge: true, services: ["a", "b", "c"], deployTimeoutSeconds: seconds }
          : { postMerge: true }
      );
      await pass(SECOND);
      becomeStale();
      await pass((count * seconds - 2) * SECOND);
      expect(exits).toEqual([]);
      await pass(2 * SECOND);
      expect(state.reply).toBe("deployed");
      // Let the restart poll observe completion and flush the reply.
      await pass(SECOND);
      expect(exits).toEqual([0]);
    }
  );

  test("running waits return at once, a commit finishes, then the server restarts", async () => {
    const { call, exits, becomeStale } = createServer();
    const waits = [CHECKS, REVIEW, DRIVE, ASK].map((name) => ({ name, ...{ state: call(name) } }));
    const commit = call(COMMIT);
    await pass(MINUTE);
    expect(waits.map(({ state }) => state)).toEqual([{}, {}, {}, {}]);

    becomeStale();
    await pass(2 * SECOND);
    for (const { name, state } of waits) {
      const reply = JSON.parse(state.reply ?? "null");
      expect(reply).toMatchObject(NOT_FINISHED[name as keyof typeof NOT_FINISHED]);
      expect(reply.notFinished).toContain("restarts");
      expect(reply.timedOut).toBeUndefined();
    }
    expect(commit).toEqual({});
    expect(exits).toEqual([]);

    await pass(2 * MINUTE);
    expect(commit.reply).toBe("committed");
    expect(exits).toEqual([0]);
  });

  test.each([CHECKS, REVIEW, DRIVE, ASK])(
    "%s returns after one look when it starts while the restart is due",
    async (name) => {
      const { call, becomeStale } = createServer();
      call(COMMIT);
      becomeStale();
      await pass(SECOND);

      const wait = call(name);
      await pass(SECOND);
      expect(JSON.parse(wait.reply ?? "null").notFinished).toContain("restarts");
      expect(Object.values(looks)).toEqual([1]);
    }
  );

  test("a wait with a receipt returns after one look, and asks for a call in a minute", async () => {
    const { call, becomeStale } = createServer();
    call(COMMIT);
    const running = call(ASK_WITH_RECEIPT);
    await pass(SECOND);
    // It reads the Ask once to check the receipt, and then once for each look.
    expect(looks[ASK]).toBe(2);
    becomeStale();
    await pass(SECOND);
    expect(looks[ASK]).toBe(2);

    const late = call(ASK_WITH_RECEIPT);
    await pass(SECOND);
    expect(looks[ASK]).toBe(4);
    for (const { reply } of [running, late]) {
      const wait = JSON.parse(reply ?? "null");
      expect(wait).toMatchObject({ status: "pending", approved: false, waiterId: RECEIPT });
      expect(wait.notFinished).toContain("restarts");
      expect(wait.next).toContain("about a minute");
      expect(wait.next).toContain("waiterId");
    }
  });

  test("an outcome that is already there is reported as such", async () => {
    const { call, becomeStale } = createServer();
    reviews = [{ reviewId: 1, state: "APPROVED", submittedAt: "2099-01-01T00:00:00Z", body: "" }];
    call(COMMIT);
    becomeStale();
    await pass(SECOND);

    const review = call(REVIEW);
    const drive = call(DRIVE);
    await pass(SECOND);
    expect(JSON.parse(review.reply ?? "null")).toMatchObject({ matched: true });
    expect(review.reply).not.toContain("notFinished");
    // The review is in, the checks are not: still no outcome, but the caller sees how far it got.
    expect(JSON.parse(drive.reply ?? "null")).toMatchObject({
      state: "NOT_FINISHED",
      review: { state: "APPROVED" },
      checks: { summary: { pending: 1 } },
    });
  });
});

describe("the text of a wait that ended early (mt#6021)", () => {
  const ended = { ...ENDED_FOR_RESTART, elapsedMs: 1_000 };
  test.each([
    [
      CHECKS,
      formatChecksStatusLine({
        ...ended,
        allPassed: false,
        summary: { failed: 0, pending: 1 },
      }),
    ],
    [
      REVIEW,
      formatTimeoutMessage({
        ...ended,
        matched: false,
        pollCount: 1,
        sinceUsed: "2026-12-22T00:00:00.000Z",
        lastSeenReviews: [],
        finalCheckPerformed: false,
        reviewerCheckRunState: null,
      }),
    ],
    [DRIVE, formatDriveMessage({ ...ended, state: "NOT_FINISHED" })],
  ])("%s says so, and nothing else", (_name, text) => {
    expect(text).toBe(`⏳ ${ENDED_FOR_RESTART.notFinished}`);
  });
});
