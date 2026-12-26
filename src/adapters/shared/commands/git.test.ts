import { describe, test, expect, mock } from "bun:test";
import {
  registerGitCommands,
  DEFAULT_GIT_LIMIT,
  GIT_DIFF_REVISION_PARAMS,
  GIT_LOG_REVISION_PARAMS,
  assertNoOptionLikeRevision,
  buildGitBlameArgs,
  buildGitDiffArgs,
  buildGitLogArgs,
  buildGitPathHistoryProbeArgs,
  buildGitSearchArgs,
  findOptionLikeRevision,
  isGitGrepNoMatch,
  probeGitLogPathHistory,
  renderGitCount,
} from "./git";
import { ValidationError } from "@minsky/domain/errors/index";
import { TsyringeContainer } from "@minsky/domain/composition/container";
import { FakeSessionProvider } from "@minsky/domain/session/fake-session-provider";
import { createSharedCommandRegistry } from "../command-registry";

describe("Git writes through the registry", () => {
  function fixture() {
    const registry = createSharedCommandRegistry();
    const commitChangesFromParams = mock(async () => ({ commitHash: "abc123", message: "fix" }));
    const pushFromParamsWithConfirmation = mock(async () => ({
      workdir: "/workspace",
      pushed: true,
      pushState: "landed" as const,
    }));
    const sessions = new FakeSessionProvider();
    sessions.getSessionWorkdir = async (id) => `/workspaces/${id}`;
    const container = new TsyringeContainer().set("sessionProvider", sessions);
    const mergeFromParams = mock(async () => ({
      workdir: "/workspace",
      merged: true,
      conflicts: false,
    }));
    registerGitCommands(container, registry, async () => ({
      commitChangesFromParams,
      pushFromParamsWithConfirmation,
      mergeFromParams,
    }));
    return {
      registry,
      commitChangesFromParams,
      pushFromParamsWithConfirmation,
      mergeFromParams,
      sessions,
    };
  }

  const merge = "git.merge";

  test("merges in the selected workspace or explicit repository", async () => {
    const { registry, mergeFromParams } = fixture();
    const command = registry.getCommand(merge);
    await command?.execute({ branch: "topic", session: "feature" }, {});
    await command?.execute({ branch: "topic", repo: "/repo" }, {});
    expect(mergeFromParams).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ repo: "/workspaces/feature" })
    );
    expect(mergeFromParams).toHaveBeenNthCalledWith(2, expect.objectContaining({ repo: "/repo" }));
  });

  test("validates the merge target before execution", async () => {
    const { registry } = fixture();
    const command = registry.getCommand(merge);
    await expect(command?.validate?.({ branch: "topic", session: " " }, {})).rejects.toThrow(
      "--repo or --session"
    );
  });

  test("refuses an absent, blank or unresolved target before invoking Git", async () => {
    const { registry, mergeFromParams, sessions } = fixture();
    sessions.getSessionWorkdir = async () => "";
    for (const target of [{}, { repo: " " }, { session: " " }, { session: "missing" }]) {
      await expect(
        registry.getCommand(merge)?.execute({ branch: "topic", ...target }, {})
      ).rejects.toThrow("--repo or --session");
    }
    expect(mergeFromParams).not.toHaveBeenCalled();
  });

  test("git.commit resolves a workspace selector without an explicit repository", async () => {
    const { registry, commitChangesFromParams } = fixture();
    const params = { session: "feature", message: "commit in workspace" };

    await registry.getCommand("git.commit")?.execute(params, {});

    expect(commitChangesFromParams).toHaveBeenCalledWith(
      expect.objectContaining({ repo: "/workspaces/feature", message: params.message })
    );
  });

  test("git.push resolves a workspace selector without an explicit repository", async () => {
    const { registry, pushFromParamsWithConfirmation } = fixture();

    await registry.getCommand("git.push")?.execute({ session: "pending" }, {});

    expect(pushFromParamsWithConfirmation).toHaveBeenCalledWith(
      expect.objectContaining({ repo: "/workspaces/pending" }),
      expect.any(Object)
    );
  });

  test("git.commit forwards the message, staging options and repository", async () => {
    const { registry, commitChangesFromParams } = fixture();
    const params = {
      repo: "/checkout",
      message: "stage tracked files",
      all: false,
      files: ["one.ts", "two.ts"],
      amend: true,
      noStage: false,
    };

    await registry.getCommand("git.commit")?.execute({ ...params }, { interface: "mcp" });

    expect(commitChangesFromParams).toHaveBeenCalledTimes(1);
    expect(commitChangesFromParams).toHaveBeenCalledWith(params);
  });

  test("git.push forwards the remote, confirmation bounds and cancellation signal", async () => {
    const { registry, pushFromParamsWithConfirmation } = fixture();
    const options = { repo: "/checkout", remote: "mirror", force: true, debug: false };
    const bounds = { pushTimeoutMs: 4123, verifyTimeoutMs: 987 };
    const callSignal = new AbortController().signal;

    await registry.getCommand("git.push")?.execute({ ...options, ...bounds }, { callSignal });

    expect(pushFromParamsWithConfirmation).toHaveBeenCalledTimes(1);
    expect(pushFromParamsWithConfirmation).toHaveBeenCalledWith(options, { ...bounds, callSignal });
  });
});

describe("buildGitLogArgs", () => {
  test("builds the default oneline command with a bounded limit", () => {
    const args = buildGitLogArgs({ repo: "/tmp/work" });
    const cmd = args.join(" ");

    expect(cmd).toBe("git -C '/tmp/work' log --oneline -n 20");
  });

  test("keeps behavior identical for well-formed inputs (no spaces/quotes)", () => {
    const args = buildGitLogArgs({
      repo: "/tmp/work",
      limit: 5,
      author: "eugene",
      since: "2024-01-01",
      until: "2024-02-01",
      grep: "fix",
      ref: "main",
      path: "src/domain",
      format: "short",
    });
    const cmd = args.join(" ");

    expect(cmd).toBe(
      "git -C '/tmp/work' log --format=short -n 5 --author='eugene' --since='2024-01-01' " +
        "--until='2024-02-01' --grep='fix' 'main' -- 'src/domain'"
    );
  });

  test("R2: safely quotes a path containing a space as a single shell token", () => {
    const args = buildGitLogArgs({
      repo: "/tmp/work",
      path: "src/some dir/file name.ts",
    });
    const cmd = args.join(" ");

    // The path must appear as ONE single-quoted token after `--`, not be
    // split into multiple argv entries by the embedded spaces.
    expect(cmd).toContain("-- 'src/some dir/file name.ts'");
  });

  test("R2: safely escapes an author containing a single quote character", () => {
    const args = buildGitLogArgs({
      repo: "/tmp/work",
      author: "O'Brien",
    });
    const cmd = args.join(" ");

    // POSIX single-quote escaping: each embedded `'` becomes `'\''`.
    expect(cmd).toContain("--author='O'\\''Brien'");
    // The naive (unescaped) form would break out of quoting early — must
    // NOT appear.
    expect(cmd).not.toContain("--author='O'Brien'");
  });

  test("R2: quotes a repo path containing a space", () => {
    const args = buildGitLogArgs({ repo: "/tmp/some dir/work" });
    const cmd = args.join(" ");

    expect(cmd).toContain("-C '/tmp/some dir/work'");
  });

  test("R2: quotes a ref containing shell metacharacters", () => {
    const args = buildGitLogArgs({ repo: "/tmp/work", ref: "feature; rm -rf /" });
    const cmd = args.join(" ");

    expect(cmd).toContain("'feature; rm -rf /'");
    // Unquoted, this would be interpreted as a second shell command.
    expect(cmd).not.toContain("feature; rm -rf / log");
  });

  test("falls back to a (quoted) default working directory when repo is not provided", () => {
    const args = buildGitLogArgs({});
    expect(args[0]).toBe("git");
    expect(args[1]).toBe("-C");
    // The fallback value is still shell-quoted, whatever it resolves to.
    expect(args[2]).toMatch(/^'.*'$/);
  });
});

/**
 * mt#5440. The joined command is run through a shell, so what these pin is that
 * every caller-controlled value comes out as exactly one single-quoted token —
 * including values with NO space in them, which is the shape that used to reach
 * the shell bare.
 */
describe("buildGitSearchArgs (mt#5440)", () => {
  const repo = "/tmp/work";

  test("content: the pattern is the argument of -e, quoted", () => {
    const cmd = buildGitSearchArgs({ repo, pattern: "foo" }).join(" ");

    expect(cmd).toBe("git -C '/tmp/work' grep -n -e 'foo'");
  });

  test("content: flags, ref and path keep their order", () => {
    const cmd = buildGitSearchArgs({
      repo,
      pattern: "foo",
      ignoreCase: true,
      ref: "main",
      path: "src",
    }).join(" ");

    expect(cmd).toBe("git -C '/tmp/work' grep -i -n -e 'foo' 'main' -- 'src'");
  });

  test("commits: the pattern is attached to -S, quoted", () => {
    const cmd = buildGitSearchArgs({ repo, pattern: "foo", type: "commits" }).join(" ");

    expect(cmd).toBe("git -C '/tmp/work' log -n 20 --oneline -S'foo'");
  });

  test("diff: the pattern is attached to -G, quoted", () => {
    const cmd = buildGitSearchArgs({
      repo,
      pattern: "foo",
      type: "diff",
      limit: 5,
      ignoreCase: true,
      ref: "main",
      path: "src",
    }).join(" ");

    expect(cmd).toBe("git -C '/tmp/work' log -n 5 --oneline -p -i -G'foo' 'main' -- 'src'");
  });

  test.each(["content", "commits", "diff"] as const)(
    "%s: a command substitution in the pattern stays inside the quotes",
    (type) => {
      const cmd = buildGitSearchArgs({ repo, pattern: "$(touch INJECTED)", type }).join(" ");

      expect(cmd).toContain("'$(touch INJECTED)'");
      // Outside single quotes the shell would run it. Strip the quoted token and
      // nothing of the payload may remain.
      expect(cmd.replace("'$(touch INJECTED)'", "")).not.toContain("touch");
    }
  );

  test.each(["content", "commits", "diff"] as const)(
    "%s: a single quote in the pattern cannot close the quoting",
    (type) => {
      const cmd = buildGitSearchArgs({ repo, pattern: "a';touch INJECTED;'", type }).join(" ");

      // POSIX single-quote escaping: each embedded `'` becomes `'\''`.
      expect(cmd).toContain("'a'\\'';touch INJECTED;'\\'''");
    }
  );

  test("a pattern beginning with a dash is still an option ARGUMENT, never a flag", () => {
    expect(buildGitSearchArgs({ repo, pattern: "--version" }).join(" ")).toContain(
      "-e '--version'"
    );
    expect(buildGitSearchArgs({ repo, pattern: "--all", type: "commits" }).join(" ")).toContain(
      "-S'--all'"
    );
  });

  test("ref, path and repo with metacharacters are each one token", () => {
    const cmd = buildGitSearchArgs({
      repo: "/tmp/some dir;x",
      pattern: "foo",
      ref: "main;touch A",
      path: "src;touch B",
    }).join(" ");

    expect(cmd).toBe("git -C '/tmp/some dir;x' grep -n -e 'foo' 'main;touch A' -- 'src;touch B'");
  });
});

describe("buildGitDiffArgs (mt#5440)", () => {
  const repo = "/tmp/work";

  test("no refs: plain diff of the working tree", () => {
    expect(buildGitDiffArgs({ repo }).join(" ")).toBe("git -C '/tmp/work' diff");
  });

  test("a from..to range is ONE quoted token", () => {
    const cmd = buildGitDiffArgs({ repo, from: "main", to: "HEAD", stat: true }).join(" ");

    expect(cmd).toBe("git -C '/tmp/work' diff --stat 'main..HEAD'");
  });

  test("from alone, name-only, with a path after --", () => {
    const cmd = buildGitDiffArgs({ repo, from: "main", nameOnly: true, path: "src/a b.ts" }).join(
      " "
    );

    expect(cmd).toBe("git -C '/tmp/work' diff --name-only 'main' -- 'src/a b.ts'");
  });

  test("a command separator in from or to cannot split the range", () => {
    expect(buildGitDiffArgs({ repo, from: "main;touch INJECTED" }).join(" ")).toBe(
      "git -C '/tmp/work' diff 'main;touch INJECTED'"
    );
    expect(buildGitDiffArgs({ repo, from: "main", to: "HEAD;touch INJECTED" }).join(" ")).toBe(
      "git -C '/tmp/work' diff 'main..HEAD;touch INJECTED'"
    );
  });
});

describe("buildGitBlameArgs (mt#5440)", () => {
  const repo = "/tmp/work";

  test("the path always follows --, quoted", () => {
    expect(buildGitBlameArgs({ repo, path: "src/a.ts" }).join(" ")).toBe(
      "git -C '/tmp/work' blame -- 'src/a.ts'"
    );
  });

  test("line range, then ref, then the path", () => {
    const cmd = buildGitBlameArgs({
      repo,
      path: "src/a.ts",
      ref: "main",
      startLine: 3,
      endLine: 9,
    }).join(" ");

    expect(cmd).toBe("git -C '/tmp/work' blame -L 3,9 'main' -- 'src/a.ts'");
  });

  test("a start line alone blames that one line", () => {
    expect(buildGitBlameArgs({ repo, path: "src/a.ts", startLine: 3 }).join(" ")).toContain(
      "-L 3,3"
    );
  });

  test("a path with a space and a command separator is one token", () => {
    const cmd = buildGitBlameArgs({ repo, path: "src/a b;touch INJECTED.ts" }).join(" ");

    expect(cmd).toBe("git -C '/tmp/work' blame -- 'src/a b;touch INJECTED.ts'");
  });

  test("a line value that is not a number never reaches the shell as text", () => {
    const cmd = buildGitBlameArgs({
      repo,
      path: "src/a.ts",
      startLine: "1;touch INJECTED" as unknown as number,
    }).join(" ");

    expect(cmd).not.toContain("touch");
    expect(cmd).toContain("-L NaN,NaN");
  });
});

/**
 * Quoting keeps a value in one argument; it does not stop git reading that
 * argument as an option. These pin the second half.
 */
describe("option-shaped revisions (mt#5440)", () => {
  /** `git diff` and `git log` both accept this flag, and it writes a file. */
  const OUTPUT_FLAG = "--output=INJECTED";

  test("an ordinary revision is not flagged", () => {
    expect(findOptionLikeRevision({ ref: "main" }, GIT_LOG_REVISION_PARAMS)).toBeUndefined();
    expect(
      findOptionLikeRevision({ from: "HEAD~3", to: "origin/main" }, GIT_DIFF_REVISION_PARAMS)
    ).toBeUndefined();
  });

  test("an absent or empty revision is not flagged", () => {
    expect(findOptionLikeRevision({}, GIT_DIFF_REVISION_PARAMS)).toBeUndefined();
    expect(findOptionLikeRevision({ from: "" }, GIT_DIFF_REVISION_PARAMS)).toBeUndefined();
  });

  test("a revision that git would read as --output is flagged, by name", () => {
    expect(findOptionLikeRevision({ from: OUTPUT_FLAG }, GIT_DIFF_REVISION_PARAMS)).toEqual({
      name: "from",
      value: OUTPUT_FLAG,
    });
    expect(
      findOptionLikeRevision({ from: "main", to: OUTPUT_FLAG }, GIT_DIFF_REVISION_PARAMS)
    ).toEqual({ name: "to", value: OUTPUT_FLAG });
  });

  test("the case reproduced live: git.log ref --max-count=0", () => {
    expect(findOptionLikeRevision({ ref: "--max-count=0" }, GIT_LOG_REVISION_PARAMS)).toEqual({
      name: "ref",
      value: "--max-count=0",
    });
  });

  test("only the named parameters are checked: a pattern may begin with a dash", () => {
    expect(
      findOptionLikeRevision({ pattern: "--version", ref: "main" }, GIT_LOG_REVISION_PARAMS)
    ).toBeUndefined();
  });

  test("the validate phase throws ValidationError naming the parameter", () => {
    expect(() =>
      assertNoOptionLikeRevision({ from: OUTPUT_FLAG }, GIT_DIFF_REVISION_PARAMS)
    ).toThrow(ValidationError);
    expect(() =>
      assertNoOptionLikeRevision({ from: OUTPUT_FLAG }, GIT_DIFF_REVISION_PARAMS)
    ).toThrow(/'from'/);
  });

  test("the validate phase passes an ordinary revision", () => {
    expect(() =>
      assertNoOptionLikeRevision({ from: "main", to: "HEAD" }, GIT_DIFF_REVISION_PARAMS)
    ).not.toThrow();
  });
});

describe("buildGitPathHistoryProbeArgs (mt#4422)", () => {
  test("builds a rev-list count over all refs, with the pathspec after --", () => {
    const cmd = buildGitPathHistoryProbeArgs({ repo: "/tmp/work", path: "src/domain" }).join(" ");

    expect(cmd).toBe("git -C '/tmp/work' rev-list --all --count -- 'src/domain'");
  });

  test("quotes a pathspec containing spaces as a single token", () => {
    const cmd = buildGitPathHistoryProbeArgs({
      repo: "/tmp/work",
      path: "a.ts b.ts",
    }).join(" ");

    // The whole thing is ONE pathspec — which is exactly why such a call
    // matches nothing and why this probe is what catches it.
    expect(cmd).toContain("-- 'a.ts b.ts'");
  });
});

/**
 * The DECISION is what these assert — count 0 rejects, count > 0 allows, a
 * broken probe allows — with the subprocess injected, so nothing here touches a
 * real repository.
 *
 * What is deliberately NOT asserted here is git's own behaviour: that
 * `git log -- <pathspec>` exits 0 with empty output on an unmatched pathspec,
 * and that a deleted file still reports history. A double reproducing those
 * would be asserting a model of git rather than git (ADR-036). That half is
 * checked against a real repository by
 * `scripts/verify-git-log-path-precondition.ts`, whose live output is in the PR.
 */
describe("probeGitLogPathHistory (mt#4422)", () => {
  const repo = "/tmp/work";

  /** An injected probe that reports `count` commits, recording the command. */
  function probeReturning(count: string) {
    const calls: string[] = [];
    return {
      calls,
      exec: async (cmd: string) => {
        calls.push(cmd);
        return { stdout: `${count}\n` };
      },
    };
  }

  test("AT1: reports unmatched for a pathspec no commit has ever touched (count 0)", async () => {
    const verdict = await probeGitLogPathHistory(
      { repo, path: "src/never-existed.ts" },
      probeReturning("0")
    );

    expect(verdict).toEqual({ checked: true, matched: false, commitCount: 0 });
  });

  test("AT1 negative control: a pathspec WITH history is reported matched", async () => {
    // The control that matters: an implementation that reported everything
    // unmatched would pass AT1 and fail here.
    const verdict = await probeGitLogPathHistory(
      { repo, path: "src/real.ts" },
      probeReturning("73")
    );

    expect(verdict).toEqual({ checked: true, matched: true, commitCount: 73 });
  });

  test("AT2: a DELETED path reports matched — history, not current tracking, decides", async () => {
    // The real fixture behind this: a deleted file reports
    // `ls-files --error-unmatch` exit 1 while `rev-list --all --count` is > 0.
    // Using ls-files would report it unmatched — the false positive this pins
    // against, and the reason `git log` must still return its commits.
    const verdict = await probeGitLogPathHistory(
      { repo, path: "packages/deleted.ts" },
      probeReturning("2")
    );

    expect(verdict).toEqual({ checked: true, matched: true, commitCount: 2 });
  });

  test("AT3: no path supplied — the probe never runs at all", async () => {
    const probe = probeReturning("0");
    const verdict = await probeGitLogPathHistory({ repo }, probe);

    expect(verdict).toEqual({ checked: false, reason: "no-path" });
    // Not merely the right verdict: the subprocess was never spawned, which is
    // what keeps the common no-path call free.
    expect(probe.calls).toHaveLength(0);
  });

  test("AT4: a space-separated path LIST reports unmatched, and went out as ONE pathspec", async () => {
    const probe = probeReturning("0");
    const verdict = await probeGitLogPathHistory({ repo, path: "a.ts b.ts" }, probe);

    expect(verdict).toEqual({ checked: true, matched: false, commitCount: 0 });
    // Why it can never match: quoted as a single filename containing a space.
    expect(probe.calls[0]).toContain("-- 'a.ts b.ts'");
  });

  test("a broken probe reports checked:false — NOT matched:false", async () => {
    // The distinction the verdict type exists for: "I could not find out" must
    // not be reported as "nothing ever touched this path" (mem#704).
    const verdict = await probeGitLogPathHistory(
      { repo, path: "src/real.ts" },
      {
        exec: async () => {
          throw new Error("fatal: not a git repository");
        },
      }
    );

    expect(verdict).toEqual({ checked: false, reason: "probe-unavailable" });
  });

  test("a non-numeric count is the probe failing a second way, not an unmatched path", async () => {
    const verdict = await probeGitLogPathHistory(
      { repo, path: "src/real.ts" },
      probeReturning("not-a-number")
    );

    expect(verdict).toEqual({ checked: false, reason: "probe-unavailable" });
  });
});

/**
 * mt#5440, review round 1. A commit limit is a number on the normal path, but a
 * caller that reaches a builder without the parameter schema can pass text, and
 * `String(limit)` put that text into the shell command unquoted.
 */
describe("renderGitCount (mt#5440)", () => {
  const SHELL_PAYLOAD = "5;touch INJECTED";

  /** What the shell leaves alone: the only characters the text of a number can hold. */
  const SHELL_INERT = /^[0-9A-Za-z.+-]+$/;

  test("a number is rendered exactly as String() renders it, as before", () => {
    expect(renderGitCount(7, DEFAULT_GIT_LIMIT)).toBe("7");
    expect(renderGitCount(-3, DEFAULT_GIT_LIMIT)).toBe("-3");
    expect(renderGitCount(1.5, DEFAULT_GIT_LIMIT)).toBe("1.5");
  });

  // Review round 2: an explicit zero is a real request for no commits. It must
  // not be mistaken for an omitted limit and replaced by the default.
  test("an explicit zero stays zero; only an omitted limit takes the default", () => {
    expect(renderGitCount(0, DEFAULT_GIT_LIMIT)).toBe("0");
    expect(renderGitCount("0", DEFAULT_GIT_LIMIT)).toBe("0");
    expect(renderGitCount(undefined, DEFAULT_GIT_LIMIT)).toBe(String(DEFAULT_GIT_LIMIT));
  });

  test("a string of digits alone is accepted as that number", () => {
    expect(renderGitCount("12", DEFAULT_GIT_LIMIT)).toBe("12");
    expect(renderGitCount("007", DEFAULT_GIT_LIMIT)).toBe("7");
  });

  test("anything that is not a number or a digit string becomes the fallback", () => {
    const fallback = String(DEFAULT_GIT_LIMIT);
    const notCounts: unknown[] = [
      SHELL_PAYLOAD,
      "$(touch INJECTED)",
      "--output=INJECTED",
      "",
      "abc",
      "1.5",
      "-3",
      "1e3",
      null,
      undefined,
      {},
      ["9"],
      true,
    ];

    for (const value of notCounts) {
      expect(renderGitCount(value, DEFAULT_GIT_LIMIT)).toBe(fallback);
    }
  });

  test("whatever goes in, nothing the shell interprets comes out", () => {
    const anything: unknown[] = [
      SHELL_PAYLOAD,
      "`touch INJECTED`",
      "a b",
      "a|b",
      0,
      -3,
      1.5,
      1e21,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      null,
      undefined,
      {},
    ];

    for (const value of anything) {
      expect(renderGitCount(value, DEFAULT_GIT_LIMIT)).toMatch(SHELL_INERT);
    }
  });

  test("git.search commits and diff: a text limit never reaches the command", () => {
    for (const type of ["commits", "diff"] as const) {
      const cmd = buildGitSearchArgs({
        repo: "/tmp/work",
        pattern: "foo",
        type,
        limit: SHELL_PAYLOAD as unknown as number,
      }).join(" ");

      expect(cmd).toContain(`-n ${DEFAULT_GIT_LIMIT} `);
      expect(cmd).not.toContain("INJECTED");
    }
  });

  test("git.log: a text limit never reaches the command", () => {
    const cmd = buildGitLogArgs({
      repo: "/tmp/work",
      limit: SHELL_PAYLOAD as unknown as number,
    }).join(" ");

    expect(cmd).toContain(`-n ${DEFAULT_GIT_LIMIT}`);
    expect(cmd).not.toContain("INJECTED");
  });

  // Review round 2, at the builders: explicit zero versus omitted.
  test("git.log and git.search: limit 0 asks git for zero commits, an omitted limit for the default", () => {
    const repo = "/tmp/work";

    expect(buildGitLogArgs({ repo, limit: 0 }).join(" ")).toContain("-n 0");
    expect(buildGitLogArgs({ repo }).join(" ")).toContain(`-n ${DEFAULT_GIT_LIMIT}`);

    for (const type of ["commits", "diff"] as const) {
      expect(buildGitSearchArgs({ repo, pattern: "foo", type, limit: 0 }).join(" ")).toContain(
        "-n 0 "
      );
      expect(buildGitSearchArgs({ repo, pattern: "foo", type }).join(" ")).toContain(
        `-n ${DEFAULT_GIT_LIMIT} `
      );
    }
  });

  test("a numeric limit is still honored", () => {
    expect(
      buildGitSearchArgs({ repo: "/tmp/work", pattern: "foo", type: "commits", limit: 3 }).join(" ")
    ).toContain("-n 3 ");
    expect(buildGitLogArgs({ repo: "/tmp/work", limit: 3 }).join(" ")).toContain("-n 3");
  });
});

/**
 * mt#5440, review round 1. The three builders this task added take the
 * repository as a required input and read no ambient state: the same input
 * gives the same output whatever the process working directory is.
 */
describe("git builders do not read the working directory (mt#5440)", () => {
  test("the repository in the command is the one passed in", () => {
    const commands = [
      buildGitSearchArgs({ repo: "/tmp/work", pattern: "foo" }).join(" "),
      buildGitDiffArgs({ repo: "/tmp/work", from: "main" }).join(" "),
      buildGitBlameArgs({ repo: "/tmp/work", path: "src/a.ts" }).join(" "),
    ];

    for (const cmd of commands) expect(cmd).toStartWith("git -C '/tmp/work' ");
  });

  // The type makes `repo` required. A caller that defeats the type gets an
  // error, where the builders used to substitute the process working directory.
  test("a missing repo is an error, not a silent fall back to the working directory", () => {
    const builds = [
      () => buildGitSearchArgs({ pattern: "foo" } as never),
      () => buildGitDiffArgs({} as never),
      () => buildGitBlameArgs({ path: "src/a.ts" } as never),
    ];

    for (const build of builds) expect(build).toThrow();
  });
});

/**
 * mt#5440, review round 1. `git grep` exits 1 when nothing matched. The handler
 * used to look for the text "exit code 1" in the error message, which the exec
 * layer does not write, so a content search with no match came back as a
 * failure instead of an empty success.
 */
describe("isGitGrepNoMatch (mt#5440)", () => {
  /** An error shaped like the one execAsync rejects with: a numeric `code`. */
  function execError(code: number | string | null): Error {
    return Object.assign(new Error("Command failed: git grep"), { code });
  }

  test("exit status 1 on a content search is a no-match", () => {
    expect(isGitGrepNoMatch(execError(1), "content")).toBe(true);
    expect(isGitGrepNoMatch(execError(1), undefined)).toBe(true);
  });

  test("exit status 1 on a commits or diff search is a real failure", () => {
    expect(isGitGrepNoMatch(execError(1), "commits")).toBe(false);
    expect(isGitGrepNoMatch(execError(1), "diff")).toBe(false);
  });

  test("any other exit status is a real failure", () => {
    expect(isGitGrepNoMatch(execError(2), "content")).toBe(false);
    expect(isGitGrepNoMatch(execError(128), "content")).toBe(false);
    expect(isGitGrepNoMatch(execError(null), "content")).toBe(false);
  });

  test("a string code is a Node error identifier, not an exit status", () => {
    expect(isGitGrepNoMatch(execError("1"), "content")).toBe(false);
    expect(isGitGrepNoMatch(execError("ENOENT"), "content")).toBe(false);
  });

  test("the old text match is gone: an error that only SAYS exit code 1 is a failure", () => {
    expect(isGitGrepNoMatch(new Error("exit code 1"), "content")).toBe(false);
  });

  test("a non-error value is a failure", () => {
    expect(isGitGrepNoMatch(null, "content")).toBe(false);
    expect(isGitGrepNoMatch("exit code 1", "content")).toBe(false);
  });
});
