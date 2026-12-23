/**
 * Tests for the git-backed containment check's rule and its time limit
 * (mt#5382), on a fake git runner: no repository, no process.
 */
import { describe, expect, test } from "bun:test";
import {
  createChangedFilesReader,
  createCheckoutHeadReader,
  createGitCommitContains,
  createGitRunnerIn,
  type GitRunResult,
} from "./commit-containment";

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
    expect(
      await createGitCommitContains(runner({ exitCode: 0, stdout: "", stderr: "" }).run)(A, B)
    ).toBe(true);
    expect(
      await createGitCommitContains(runner({ exitCode: 1, stdout: "", stderr: "" }).run)(A, B)
    ).toBe(false);
    expect(
      await createGitCommitContains(
        runner({ exitCode: 128, stdout: "", stderr: "bad object" }).run
      )(A, B)
    ).toBeNull();
  });

  test("asks git merge-base --is-ancestor with the two commits", async () => {
    const git = runner({ exitCode: 0, stdout: "", stderr: "" });
    await createGitCommitContains(git.run)(A, B);
    expect(git.calls[0]?.args).toEqual(["merge-base", "--is-ancestor", A, B]);
  });

  test("gives git ten seconds when the caller names no limit", async () => {
    const git = runner({ exitCode: 0, stdout: "", stderr: "" });
    await createGitCommitContains(git.run)(A, B);
    expect(git.calls[0]?.timeoutMs).toBe(10_000);
  });

  test("gives git only the caller's time when that is less", async () => {
    const git = runner({ exitCode: 0, stdout: "", stderr: "" });
    await createGitCommitContains(git.run)(A, B, { timeoutMs: 500 });
    expect(git.calls[0]?.timeoutMs).toBe(500);
  });

  test("never gives git more than ten seconds, whatever the caller allows", async () => {
    const git = runner({ exitCode: 0, stdout: "", stderr: "" });
    await createGitCommitContains(git.run)(A, B, { timeoutMs: 600_000 });
    expect(git.calls[0]?.timeoutMs).toBe(10_000);
  });

  test("a git killed at the timeout cannot tell", async () => {
    const git = runner({ exitCode: null, stdout: "", stderr: "" });
    expect(await createGitCommitContains(git.run)(A, B, { timeoutMs: 500 })).toBeNull();
  });

  test("with no time left it cannot tell, and git is not run", async () => {
    const git = runner({ exitCode: 0, stdout: "", stderr: "" });
    expect(await createGitCommitContains(git.run)(A, B, { timeoutMs: 0 })).toBeNull();
    expect(await createGitCommitContains(git.run)(A, B, { timeoutMs: -5 })).toBeNull();
    expect(git.calls).toEqual([]);
  });

  test("a runner that throws cannot tell", async () => {
    const git = runner(new Error("spawn failed"));
    expect(await createGitCommitContains(git.run)(A, B)).toBeNull();
  });

  test("a value that is not a commit sha is not passed to git", async () => {
    const git = runner({ exitCode: 0, stdout: "", stderr: "" });
    expect(await createGitCommitContains(git.run)("HEAD; rm -rf x", B)).toBeNull();
    expect(await createGitCommitContains(git.run)(A, "main")).toBeNull();
    expect(git.calls).toEqual([]);
  });
});

describe("createGitCommitContains remembers a positive answer, and only that", () => {
  test("a second ask for the same pair runs no git and gives the same answer", async () => {
    const git = runner({ exitCode: 0, stdout: "", stderr: "" });
    const contains = createGitCommitContains(git.run);
    expect(await contains(A, B, { timeoutMs: 500 })).toBe(true);
    // Asked again with no time left at all: still answered, from the first result.
    expect(await contains(A, B, { timeoutMs: 0 })).toBe(true);
    expect(await contains(A.toUpperCase(), B)).toBe(true);
    expect(git.calls.length).toBe(1);
  });

  test("'not contained' is asked again every time, and a later 'contained' wins", async () => {
    // A shallow checkout hides the path between two commits it does hold, so
    // git says "not contained". After the checkout is deepened, a later
    // invocation in the same long-lived process must see the new answer.
    let exitCode = 1;
    let runs = 0;
    const contains = createGitCommitContains(async () => {
      runs += 1;
      return { exitCode, stdout: "", stderr: "" };
    });

    expect(await contains(A, B)).toBe(false);
    expect(await contains(A, B)).toBe(false);
    expect(runs).toBe(2);

    exitCode = 0; // the checkout was deepened
    expect(await contains(A, B)).toBe(true);
    expect(runs).toBe(3);

    // Now positive, it is remembered.
    expect(await contains(A, B)).toBe(true);
    expect(runs).toBe(3);
  });

  test("keeps 512 answers, and drops the oldest only when one more arrives", async () => {
    const git = runner({ exitCode: 0, stdout: "", stderr: "" });
    const contains = createGitCommitContains(git.run);
    const commit = (n: number) => n.toString(16).padStart(40, "0");
    for (let n = 0; n < 512; n++) await contains(commit(n), B);

    await contains(commit(0), B);
    expect(git.calls.length).toBe(512);

    await contains(commit(512), B);
    await contains(commit(0), B);
    expect(git.calls.length).toBe(514);
  });

  test("the answer is per direction: A in B says nothing about B in A", async () => {
    const git = runner({ exitCode: 0, stdout: "", stderr: "" });
    const contains = createGitCommitContains(git.run);
    await contains(A, B);
    await contains(B, A);
    expect(git.calls.length).toBe(2);
  });

  test("'cannot tell' is never remembered: git is asked again", async () => {
    let exitCode: number | null = null;
    const calls: number[] = [];
    const contains = createGitCommitContains(async (_args, timeoutMs) => {
      calls.push(timeoutMs);
      return { exitCode, stdout: "", stderr: "" };
    });
    expect(await contains(A, B, { timeoutMs: 500 })).toBeNull();
    exitCode = 0;
    expect(await contains(A, B)).toBe(true);
    expect(calls).toEqual([500, 10_000]);
  });

  test("each check built keeps its own answers", async () => {
    const first = runner({ exitCode: 0, stdout: "", stderr: "" });
    const second = runner({ exitCode: 1, stdout: "", stderr: "" });
    expect(await createGitCommitContains(first.run)(A, B)).toBe(true);
    expect(await createGitCommitContains(second.run)(A, B)).toBe(false);
  });
});

describe("createCheckoutHeadReader", () => {
  test("returns the sha git prints", async () => {
    const git = runner({ exitCode: 0, stdout: A, stderr: "" });
    expect(await createCheckoutHeadReader(git.run)()).toBe(A);
    expect(git.calls[0]).toEqual({ args: ["rev-parse", "HEAD"], timeoutMs: 10_000 });
  });

  test("gives git only the caller's time when that is less", async () => {
    const git = runner({ exitCode: 0, stdout: A, stderr: "" });
    await createCheckoutHeadReader(git.run)(750);
    expect(git.calls[0]?.timeoutMs).toBe(750);
  });

  test("git missing or failing to start is 'cannot say', never a throw", async () => {
    const git = runner(new Error("Executable not found in $PATH: git"));
    expect(await createCheckoutHeadReader(git.run)()).toBeNull();
  });

  test("a non-zero exit, a kill at the timeout and output that is not a sha are all 'cannot say'", async () => {
    expect(
      await createCheckoutHeadReader(
        runner({ exitCode: 128, stdout: "", stderr: "not a repo" }).run
      )()
    ).toBeNull();
    expect(
      await createCheckoutHeadReader(runner({ exitCode: null, stdout: A, stderr: "" }).run)()
    ).toBeNull();
    expect(
      await createCheckoutHeadReader(runner({ exitCode: 0, stdout: "HEAD", stderr: "" }).run)()
    ).toBeNull();
  });

  test("with no time left it cannot say, and git is not run", async () => {
    const git = runner({ exitCode: 0, stdout: A, stderr: "" });
    expect(await createCheckoutHeadReader(git.run)(0)).toBeNull();
    expect(git.calls).toEqual([]);
  });
});

describe("createChangedFilesReader (mt#5483)", () => {
  test("lists the files git names, and an identical pair is an empty list, not a failure", async () => {
    const changed = runner({ exitCode: 0, stdout: "src/a.ts\0docs/b c.md\0", stderr: "" });
    expect(await createChangedFilesReader(changed.run)(A, B)).toEqual(["src/a.ts", "docs/b c.md"]);
    expect(changed.calls[0]?.args).toEqual([
      "diff",
      "--name-only",
      "--no-renames",
      "-z",
      A,
      B,
      "--",
    ]);
    expect(
      await createChangedFilesReader(runner({ exitCode: 0, stdout: "", stderr: "" }).run)(A, B)
    ).toEqual([]);
  });

  test("cannot say when git fails, cannot start, or is given no time or no sha", async () => {
    const failing = runner({ exitCode: 128, stdout: "", stderr: "bad object" });
    expect(await createChangedFilesReader(failing.run)(A, B)).toBeNull();
    expect(await createChangedFilesReader(runner(new Error("ENOENT")).run)(A, B)).toBeNull();
    const unused = runner({ exitCode: 0, stdout: "src/a.ts", stderr: "" });
    expect(await createChangedFilesReader(unused.run)(A, B, 0)).toBeNull();
    expect(await createChangedFilesReader(unused.run)("HEAD~1", B)).toBeNull();
    expect(unused.calls).toEqual([]);
  });
});

describe("createGitRunnerIn (mt#5483)", () => {
  test("runs git in the named checkout, passing the timeout through", async () => {
    const inner = runner({ exitCode: 0, stdout: A, stderr: "" });
    const head = await createCheckoutHeadReader(createGitRunnerIn("/repo", inner.run))(1234);
    expect(head).toBe(A);
    expect(inner.calls).toEqual([{ args: ["-C", "/repo", "rev-parse", "HEAD"], timeoutMs: 1234 }]);
  });
});
