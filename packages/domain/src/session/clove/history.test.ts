import { describe, expect, test } from "bun:test";
import { parseAdvertisement, restoreHistory, verifyHistory, type WorkerGit } from "./history";

const MAIN = "a".repeat(40);
const WORK = "b".repeat(40);
const BRANCH = "task/mt-7";
const ORIGIN = "https://github.com/edobry/minsky.git";
const TARGET = {
  id: "850e7ec7-2bc9-4d43-bb18-ce9ca0a04d5b",
  main: MAIN,
  commit: WORK,
  repository: ORIGIN,
  branchName: BRANCH,
  recoverFromRemoteBranch: true,
};
const MAIN_LINE = `${MAIN}\trefs/heads/main\n`;
const TASK_LINE = `${WORK}\trefs/heads/${BRANCH}\n`;
const TRACKING = "refs/remotes/origin/";
const REMOTE_MAIN = `${TRACKING}main`;
const LOCAL_TASK = `refs/heads/${BRANCH}`;
const REMOTE_TASK = `${TRACKING}${BRANCH}`;
const REV = "rev-parse";
const HEAD = "HEAD";
const FETCH = "fetch";

function worker(recovered = true) {
  const calls: string[][] = [];
  const pin = recovered ? WORK : MAIN;
  const values = new Map([
    ["--is-shallow-repository", "false"],
    ["--absolute-git-dir", "/private/repo/.git"],
    ["--show-toplevel", "/private/repo"],
    [HEAD, pin],
    ["refs/heads/main", MAIN],
    [REMOTE_MAIN, MAIN],
    [REMOTE_TASK, WORK],
    [LOCAL_TASK, pin],
    [`${TRACKING}HEAD`, REMOTE_MAIN],
  ]);
  const git: WorkerGit = async (...args) => {
    calls.push(args);
    const last = args.at(-1) ?? "";
    switch (args[0]) {
      case REV:
        return `${values.get(last)}\n`;
      case "symbolic-ref":
        return `${last === HEAD ? LOCAL_TASK : values.get(last)}\n`;
      case "remote":
        return args.length === 1 ? "origin\n" : `${ORIGIN}\n`;
      case "for-each-ref":
        if (last === REMOTE_TASK) return recovered ? `${REMOTE_TASK}\n` : "";
        return last === LOCAL_TASK ? `${recovered ? REMOTE_TASK : ""}\n` : `${REMOTE_MAIN}\n`;
      default:
        return "";
    }
  };
  return { calls, git, values };
}

describe("private worker history", () => {
  test("accepts only exact unambiguous advertised refs", () => {
    expect(parseAdvertisement(MAIN_LINE + TASK_LINE, BRANCH)).toEqual({ main: MAIN, branch: WORK });
    expect(parseAdvertisement(MAIN_LINE, BRANCH)).toEqual({ main: MAIN });
    for (const output of [MAIN_LINE + MAIN_LINE, TASK_LINE, MAIN_LINE + TASK_LINE + TASK_LINE]) {
      expect(() => parseAdvertisement(output, BRANCH)).toThrow();
    }
  });

  test("restores full history before tracking a branch that forked before the image", async () => {
    const { calls, git } = worker();
    await restoreHistory(git, TARGET, ORIGIN);
    const fetch = calls.findIndex(([command]) => command === FETCH);
    expect(fetch).toBeGreaterThanOrEqual(0);
    expect(calls[fetch]).toContain("--unshallow");
    expect(calls[fetch]).toContain("--tags");
    expect(calls.slice(fetch + 1)).toContainEqual(["checkout", "-b", BRANCH, WORK]);
    expect(calls).toContainEqual(["branch", `--set-upstream-to=${REMOTE_TASK}`, BRANCH]);
    await verifyHistory(git, TARGET, ORIGIN, "/private/repo");
  });

  test("accepts generated output only after prepare and still checks the pinned install files", async () => {
    const { git, calls } = worker();
    const generated: WorkerGit = async (...args) =>
      args[0] === "status" ? " M AGENTS.md\n" : git(...args);
    await expect(verifyHistory(generated, TARGET, ORIGIN, "/private/repo")).rejects.toThrow();
    await verifyHistory(generated, TARGET, ORIGIN, "/private/repo", "prepared");
    expect(calls.find(([verb]) => verb === "diff")).toContain("bun.lock");
  });

  test("does not set an upstream on a new task branch", async () => {
    const { git, calls } = worker(false);
    const next = { ...TARGET, recoverFromRemoteBranch: false, commit: MAIN };
    await restoreHistory(git, next, ORIGIN);
    expect(calls).toContainEqual(["checkout", "-b", BRANCH, MAIN]);
    expect(calls.flat()).not.toContain(`--set-upstream-to=${REMOTE_TASK}`);
    await verifyHistory(git, next, ORIGIN, "/private/repo");
  });

  test("stops before checkout if the supposedly new branch appeared during fetch", async () => {
    const { git, calls } = worker(false);
    const appeared: WorkerGit = (...args) =>
      args[0] === "for-each-ref" && args.at(-1) === REMOTE_TASK
        ? Promise.resolve(`${REMOTE_TASK}\n`)
        : git(...args);
    await expect(
      restoreHistory(appeared, { ...TARGET, recoverFromRemoteBranch: false, commit: MAIN }, ORIGIN)
    ).rejects.toThrow();
    expect(calls.flat()).not.toContain("checkout");
  });

  test("refuses a moved task before checkout and a shallow or wrong HEAD after checkout", async () => {
    const { git, values, calls } = worker();
    values.set(REMOTE_TASK, MAIN);
    await expect(restoreHistory(git, TARGET, ORIGIN)).rejects.toThrow();
    expect(calls.flat()).not.toContain("checkout");
    values.set(REMOTE_TASK, WORK);
    values.set(HEAD, MAIN);
    await expect(verifyHistory(git, TARGET, ORIGIN, "/private/repo")).rejects.toThrow();
    values.set(HEAD, WORK);
    values.set("--is-shallow-repository", "true");
    await expect(verifyHistory(git, TARGET, ORIGIN, "/private/repo")).rejects.toThrow();
  });
});
