import { describe, it, expect } from "bun:test";
import { formatSessionPrGetText } from "./pr-get-command";
import { NO_SESSION_LABEL, createRecordedPrReader } from "./pr-shared-helpers";

const TASK_ID = "mt#5427";
const PR_NUMBER = 3984;
const TASK_BRANCH = "task/mt-5427";
const MERGED = "merged";

/**
 * mt#5438. `session pr get` by task now also answers when the task's session
 * was cleaned up. The text rendering is a pure function, tested here directly:
 * a result with no `sessionId` must not print "undefined".
 */
describe("formatSessionPrGetText (mt#5438)", () => {
  const sessionFree = {
    pullRequest: {
      number: PR_NUMBER,
      title: "feat(mt#5427): example",
      taskId: TASK_ID,
      branch: TASK_BRANCH,
      status: MERGED,
      url: `https://github.com/example/repo/pull/${PR_NUMBER}`,
      createdAt: "2026-12-17T10:00:00Z",
      updatedAt: "2026-12-17T12:00:00Z",
    },
  };

  it("a result with no session says so instead of printing `undefined`", () => {
    const text = formatSessionPrGetText(sessionFree);

    expect(text).toContain(`Session:     ${NO_SESSION_LABEL}`);
    expect(text).not.toContain("undefined");
  });

  it("a result with no session still shows the task, branch, status and URL", () => {
    const text = formatSessionPrGetText(sessionFree);

    expect(text).toContain(`Task:        ${TASK_ID}`);
    expect(text).toContain(`Branch:      ${TASK_BRANCH}`);
    expect(text).toContain(`Status:      ${MERGED}`);
    expect(text).toContain(`URL:         https://github.com/example/repo/pull/${PR_NUMBER}`);
    expect(text).toContain(`[#${PR_NUMBER}]`);
  });

  it("a session-backed result still shows its session id", () => {
    const text = formatSessionPrGetText({
      pullRequest: { ...sessionFree.pullRequest, sessionId: "session-abc", status: "open" },
    });

    expect(text).toContain("Session:     session-abc");
    expect(text).not.toContain(NO_SESSION_LABEL);
  });

  it("a reviews fetch error is shown as such, never as zero reviews", () => {
    const text = formatSessionPrGetText({
      ...sessionFree,
      reviewsFetchError: "no session record",
    });

    expect(text).toContain("Reviews: COULD NOT FETCH — no session record");
    expect(text).not.toContain("Reviews (0)");
  });
});

describe("createRecordedPrReader (mt#5438)", () => {
  it("throws when there is no container, so 'not read' is never reported as 'no PR recorded'", async () => {
    const read = createRecordedPrReader({});

    await expect(read(TASK_ID)).rejects.toThrow("no SQL database connection");
  });

  it("throws when the container has no persistence provider", async () => {
    const read = createRecordedPrReader({
      container: { has: () => false, get: () => undefined } as any,
    });

    await expect(read(TASK_ID)).rejects.toThrow("no SQL database connection");
  });
});
