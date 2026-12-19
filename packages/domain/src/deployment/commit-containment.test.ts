/**
 * Tests for the git-backed containment check's rule and its time limit
 * (mt#5382), on a fake git runner: no repository, no process.
 */
import { describe, expect, test } from "bun:test";
import { createGitCommitContains, type GitRunResult } from "./commit-containment";

const A = "d3d368d81c11b0c25a9b71e8215428574ce24d3f";
const B = "1057e11bff4e18b224f2d272c9e8e0daaf2b189e";

function runner(result: GitRunResult | Error): {
  run: (args: string[], timeoutMs: number) => Promise<GitRunResult>;
  calls: { args: string[]; timeoutMs: number }[];
} {
  const calls: { args: string[]; timeoutMs: number }[] = [];
  return {
    calls,
    run: async (args, timeoutMs) => {
      calls.push({ args, timeoutMs });
      if (result instanceof Error) throw result;
      return result;
    },
  };
}

describe("createGitCommitContains", () => {
  test("exit 0 is contained, exit 1 is not, anything else cannot tell", async () => {
    expect(await createGitCommitContains(runner({ exitCode: 0, stderr: "" }).run)(A, B)).toBe(true);
    expect(await createGitCommitContains(runner({ exitCode: 1, stderr: "" }).run)(A, B)).toBe(
      false
    );
    expect(
      await createGitCommitContains(runner({ exitCode: 128, stderr: "bad object" }).run)(A, B)
    ).toBeNull();
  });

  test("asks git merge-base --is-ancestor with the two commits", async () => {
    const git = runner({ exitCode: 0, stderr: "" });
    await createGitCommitContains(git.run)(A, B);
    expect(git.calls[0]?.args).toEqual(["merge-base", "--is-ancestor", A, B]);
  });

  test("gives git ten seconds when the caller names no limit", async () => {
    const git = runner({ exitCode: 0, stderr: "" });
    await createGitCommitContains(git.run)(A, B);
    expect(git.calls[0]?.timeoutMs).toBe(10_000);
  });

  test("gives git only the caller's time when that is less", async () => {
    const git = runner({ exitCode: 0, stderr: "" });
    await createGitCommitContains(git.run)(A, B, { timeoutMs: 500 });
    expect(git.calls[0]?.timeoutMs).toBe(500);
  });

  test("never gives git more than ten seconds, whatever the caller allows", async () => {
    const git = runner({ exitCode: 0, stderr: "" });
    await createGitCommitContains(git.run)(A, B, { timeoutMs: 600_000 });
    expect(git.calls[0]?.timeoutMs).toBe(10_000);
  });

  test("a git killed at the timeout cannot tell", async () => {
    const git = runner({ exitCode: null, stderr: "" });
    expect(await createGitCommitContains(git.run)(A, B, { timeoutMs: 500 })).toBeNull();
  });

  test("with no time left it cannot tell, and git is not run", async () => {
    const git = runner({ exitCode: 0, stderr: "" });
    expect(await createGitCommitContains(git.run)(A, B, { timeoutMs: 0 })).toBeNull();
    expect(await createGitCommitContains(git.run)(A, B, { timeoutMs: -5 })).toBeNull();
    expect(git.calls).toEqual([]);
  });

  test("a runner that throws cannot tell", async () => {
    const git = runner(new Error("spawn failed"));
    expect(await createGitCommitContains(git.run)(A, B)).toBeNull();
  });

  test("a value that is not a commit sha is not passed to git", async () => {
    const git = runner({ exitCode: 0, stderr: "" });
    expect(await createGitCommitContains(git.run)("HEAD; rm -rf x", B)).toBeNull();
    expect(await createGitCommitContains(git.run)(A, "main")).toBeNull();
    expect(git.calls).toEqual([]);
  });
});
