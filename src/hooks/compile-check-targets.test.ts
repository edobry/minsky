/**
 * compileCheckTargets tests (mt#2497, extended mt#2304, mt#3058).
 *
 * The pre-commit compile-check opts each target in only when its `.minsky/`
 * source dir exists. mt#2497 added `claude-agents` after reconciling the
 * source↔output drift; before that, agent outputs could drift ahead of their
 * sources unguarded. mt#2304 added `claude-hooks` after moving hook sources
 * to `.minsky/hooks/`. mt#3058 (the compile-pipeline cutover) added the three
 * former-legacy targets `claude.md`, `agents.md`, and `claude-rules` — all
 * sourced from `.minsky/rules/`, so they gate on `rules` alongside
 * `cursor-rules-ts`. These tests pin the mapping so no target's guard can be
 * silently dropped again.
 */
import { describe, test, expect } from "bun:test";
import {
  compileCheckTargets,
  compileCheckTargetsWithGateReport,
  claudeHooksCompileAffected,
  classifyCompileHooksRegenError,
} from "./pre-commit";
import {
  regenerateStagedClaudeHooks,
  parseCompileFilesWritten,
} from "./claude-hooks-compile-regen";
import type { MonolithicOwnership } from "../../packages/domain/src/compile/monolithic-ownership";

describe("compileCheckTargets (mt#2497, extended mt#2304, mt#3058)", () => {
  /**
   * This repository's case: both monolithic files carry the generation banner.
   * Spelled out since mt#5003, because `claude.md` is now checked only for a
   * CLAUDE.md Minsky generated — an absent one is no longer created, so
   * demanding its freshness would be asking for a file nothing produces.
   */
  const OURS = { claudeMd: "generated", agentsMd: "generated" } as const;

  test("includes claude-agents when .minsky/agents/ is present", () => {
    expect(
      compileCheckTargets({
        skills: true,
        rules: true,
        agents: true,
        hooks: false,
        ownership: OURS,
      })
    ).toEqual([
      "claude-skills",
      "cursor-rules-ts",
      "claude.md",
      "agents.md",
      "claude-rules",
      "claude-agents",
    ]);
  });

  test("excludes claude-agents when .minsky/agents/ is absent", () => {
    const targets = compileCheckTargets({
      skills: true,
      rules: true,
      agents: false,
      hooks: false,
      ownership: OURS,
    });
    expect(targets).not.toContain("claude-agents");
    expect(targets).toEqual([
      "claude-skills",
      "cursor-rules-ts",
      "claude.md",
      "agents.md",
      "claude-rules",
    ]);
  });

  test("includes claude-hooks when .minsky/hooks/ is present", () => {
    expect(
      compileCheckTargets({
        skills: true,
        rules: true,
        agents: true,
        hooks: true,
        ownership: OURS,
      })
    ).toEqual([
      "claude-skills",
      "cursor-rules-ts",
      "claude.md",
      "agents.md",
      "claude-rules",
      "claude-agents",
      "claude-hooks",
      "cursor-hooks",
    ]);
  });

  test("excludes claude-hooks when .minsky/hooks/ is absent", () => {
    const targets = compileCheckTargets({
      skills: true,
      rules: true,
      agents: true,
      hooks: false,
      codex: false,
    });
    expect(targets).not.toContain("claude-hooks");
    expect(targets).not.toContain("cursor-hooks");
  });

  test("mt#3058: .minsky/rules/ presence opts in all four rules-sourced targets", () => {
    // cursor-rules-ts + the three former-legacy monolithic/claude-rules targets
    // all gate on `rules`. Cutover requirement: none may be silently dropped.
    expect(
      compileCheckTargets({
        skills: false,
        rules: true,
        agents: false,
        hooks: false,
        ownership: OURS,
      })
    ).toEqual(["cursor-rules-ts", "claude.md", "agents.md", "claude-rules"]);
  });

  test("mt#3058: no rules dir → none of the rules-sourced targets are checked", () => {
    const targets = compileCheckTargets({
      skills: true,
      rules: false,
      agents: false,
      hooks: false,
      codex: false,
    });
    expect(targets).toEqual(["claude-skills"]);
    for (const t of ["cursor-rules-ts", "claude.md", "agents.md", "claude-rules"]) {
      expect(targets).not.toContain(t);
    }
  });

  test("each non-rules target is independently opted in by its source dir", () => {
    expect(
      compileCheckTargets({ skills: false, rules: false, agents: true, hooks: false, codex: false })
    ).toEqual(["claude-agents"]);
    expect(
      compileCheckTargets({ skills: true, rules: false, agents: false, hooks: false, codex: false })
    ).toEqual(["claude-skills"]);
    expect(
      compileCheckTargets({ skills: false, rules: false, agents: false, hooks: true, codex: false })
    ).toEqual(["claude-hooks", "cursor-hooks"]);
  });

  test("no source dirs → empty target list (check skipped)", () => {
    expect(
      compileCheckTargets({
        skills: false,
        rules: false,
        agents: false,
        hooks: false,
        codex: false,
      })
    ).toEqual([]);
  });

  // ─── mt#4866 SC3: stay in sync with minskyCompileTargetsFromPresence ───────
  //
  // This function's own docblock says it is "kept in sync with
  // minskyCompileTargetsFromPresence". SC3 gated cursor-rules-ts and agents.md
  // on the recorded harness there, so the same gate must exist here — otherwise
  // the pre-commit check would demand outputs a bare `minsky compile` no longer
  // produces, and a claude-code project would be told they are stale forever with
  // no invocation able to refresh them.
  describe("harness gate (mt#4866 SC3)", () => {
    // `ownership` carries this repository's case — a CLAUDE.md Minsky
    // generated — which is what every test here was written under. Since
    // mt#5003 `claude.md` is selected only for that case.
    const RULES_ONLY = {
      skills: false,
      rules: true,
      agents: false,
      hooks: false,
      ownership: { claudeMd: "generated", agentsMd: "generated" },
    } as const;
    const NO_OUTPUTS = { cursorRules: false, agentsMd: false };

    test("drops cursor-rules-ts and agents.md under claude-code with no existing outputs", () => {
      expect(
        compileCheckTargets({ ...RULES_ONLY, harness: "claude-code", existingOutputs: NO_OUTPUTS })
      ).toEqual(["claude.md", "claude-rules"]);
    });

    test("keeps an output that already exists, per-target", () => {
      expect(
        compileCheckTargets({
          ...RULES_ONLY,
          harness: "claude-code",
          existingOutputs: { cursorRules: true, agentsMd: false },
        })
      ).toEqual(["cursor-rules-ts", "claude.md", "claude-rules"]);
    });

    // This repository's own case: both outputs are committed here, so the gate
    // is inert and the pre-commit check verifies exactly what it did before.
    test("with BOTH outputs present the target set is unchanged", () => {
      expect(
        compileCheckTargets({
          ...RULES_ONLY,
          harness: "claude-code",
          existingOutputs: { cursorRules: true, agentsMd: true },
        })
      ).toEqual(["cursor-rules-ts", "claude.md", "agents.md", "claude-rules"]);
    });

    test("gates nothing when no harness is recorded (additive for existing callers)", () => {
      expect(compileCheckTargets(RULES_ONLY)).toEqual([
        "cursor-rules-ts",
        "claude.md",
        "agents.md",
        "claude-rules",
      ]);
    });

    test("gates nothing for a different harness", () => {
      expect(
        compileCheckTargets({ ...RULES_ONLY, harness: "cursor", existingOutputs: NO_OUTPUTS })
      ).toEqual(["cursor-rules-ts", "claude.md", "agents.md", "claude-rules"]);
    });
  });

  // ─── mt#4986 SC3: the foreign-ownership gate, mirrored ─────────────────────
  //
  // Same lockstep argument as the harness gate above, one gate later: the
  // compile no longer writes a monolithic output the user owns, so this check
  // must stop demanding it be fresh. Without the mirror, a project with its own
  // CLAUDE.md is told at every commit that it is stale, with no invocation able
  // to refresh it — and the one that would (`--target claude.md`) is refused by
  // the writer, so the operator has no way out at all.
  describe("foreign-ownership gate (mt#4986 SC3)", () => {
    const RULES_ONLY = {
      skills: false,
      rules: true,
      agents: false,
      hooks: false,
      ownership: { claudeMd: "generated", agentsMd: "generated" },
    } as const;

    test("drops claude.md when CLAUDE.md is the user's", () => {
      expect(
        compileCheckTargets({
          ...RULES_ONLY,
          ownership: { claudeMd: "foreign", agentsMd: "generated" },
        })
      ).toEqual(["cursor-rules-ts", "agents.md", "claude-rules"]);
    });

    test("drops agents.md when AGENTS.md is the user's, even with the harness escape open", () => {
      expect(
        compileCheckTargets({
          ...RULES_ONLY,
          harness: "claude-code",
          existingOutputs: { cursorRules: true, agentsMd: true },
          ownership: { claudeMd: "generated", agentsMd: "foreign" },
        })
      ).not.toContain("agents.md");
    });

    // This repository's own case: both monolithic files carry the banner, so
    // the gate is inert and the pre-commit check verifies exactly what it did.
    test("is inert when both monolithic outputs are ours", () => {
      expect(
        compileCheckTargets({
          ...RULES_ONLY,
          ownership: { claudeMd: "generated", agentsMd: "generated" },
        })
      ).toEqual(compileCheckTargets(RULES_ONLY));
    });

    // mt#5003: the mirror must stop demanding freshness for a file the compile
    // no longer creates, or a fresh project is told it is stale at every commit
    // with no invocation able to fix it.
    test("drops claude.md when no CLAUDE.md of ours exists", () => {
      expect(
        compileCheckTargets({
          ...RULES_ONLY,
          ownership: { claudeMd: "absent", agentsMd: "generated" },
        })
      ).not.toContain("claude.md");
    });
  });
});

describe("claudeHooksCompileAffected (mt#2977)", () => {
  test("true when a .minsky/hooks source is staged", () => {
    expect(claudeHooksCompileAffected([".minsky/hooks/check-branch-fresh.ts"])).toBe(true);
  });

  test("false when ONLY a .claude/hooks output is staged (sources-only gate, PR #2223)", () => {
    expect(claudeHooksCompileAffected([".claude/hooks/check-branch-fresh.ts"])).toBe(false);
  });

  test("true when hooks paths are mixed with unrelated staged files", () => {
    expect(
      claudeHooksCompileAffected(["src/foo.ts", "README.md", ".minsky/hooks/registry.ts"])
    ).toBe(true);
  });

  test("false when no hooks source is staged", () => {
    expect(claudeHooksCompileAffected(["src/hooks/pre-commit.ts", ".minsky/rules/foo.mdc"])).toBe(
      false
    );
  });

  test("false for an empty staged set", () => {
    expect(claudeHooksCompileAffected([])).toBe(false);
  });

  test("matches only a real path prefix, not an incidental substring", () => {
    expect(
      claudeHooksCompileAffected(["docs/.minsky-hooks-notes.md", "vendor/.claude/hooks.ts"])
    ).toBe(false);
  });
});

describe("classifyCompileHooksRegenError (mt#2977)", () => {
  test("surfaces stderr detail in logLines and message", () => {
    const { logLines, message } = classifyCompileHooksRegenError({
      stderr: "SyntaxError: unexpected token\n  at registry.ts:12",
      stdout: "",
    });
    expect(message).toContain("SyntaxError: unexpected token");
    expect(logLines[0]).toContain("claude-hooks compile regeneration failed");
    expect(logLines.some((l) => l.includes("compile failure"))).toBe(true);
  });

  test("falls through to stdout when stderr is empty", () => {
    const { message } = classifyCompileHooksRegenError({ stderr: "", stdout: "compile boom" });
    expect(message).toContain("compile boom");
  });

  test("uses Error.message when neither stderr nor stdout is present", () => {
    const { message } = classifyCompileHooksRegenError(new Error("spawn failed"));
    expect(message).toContain("spawn failed");
  });
});

describe("regenerateStagedClaudeHooks orchestration (mt#2977 AT#1-3)", () => {
  const projectRoot = "/repo";
  const HOOK_SRC = ".minsky/hooks/registry.ts";
  const HOOK_OUT = ".claude/hooks/registry.ts";

  function makeDeps(cfg: {
    stagedOut: string;
    statusOut?: string;
    execThrows?: unknown;
    addThrows?: boolean;
    /** The compile's reported `filesWritten`; `null` = stdout carries no report. */
    written?: string[] | null;
  }) {
    const calls = { exec: 0, add: 0, addedPaths: [] as string[], logs: [] as string[] };
    const written =
      cfg.written === undefined
        ? [`${projectRoot}/${HOOK_OUT}`, `${projectRoot}/.claude/hooks/newhook.ts`]
        : cfg.written;
    const runGit = async (args: string[]): Promise<string> => {
      if (args.includes("--cached")) return cfg.stagedOut;
      if (args[0] === "add") {
        calls.add++;
        calls.addedPaths.push(...args.slice(args.indexOf("--") + 1));
        if (cfg.addThrows) throw new Error("add failed");
        return "";
      }
      // git status --porcelain -- .claude/hooks/
      return cfg.statusOut ?? "";
    };
    const exec = async (): Promise<unknown> => {
      calls.exec++;
      if (cfg.execThrows !== undefined) throw cfg.execThrows;
      return { stdout: written === null ? "" : JSON.stringify({ filesWritten: written }) };
    };
    const logLine = (l: string) => calls.logs.push(l);
    return {
      deps: {
        projectRoot,
        runGit,
        exec,
        logLine,
        exists: (path?: string) => typeof path === "string" && path.includes(".cursor"),
      },
      calls,
    };
  }

  test("AT#2: no hooks staged → skips, never compiles", async () => {
    const { deps, calls } = makeDeps({ stagedOut: "src/foo.ts\nREADME.md" });
    const result = await regenerateStagedClaudeHooks(deps);
    expect(result.success).toBe(true);
    expect(result.message).toContain("skipping regen");
    expect(calls.exec).toBe(0);
    expect(calls.add).toBe(0);
  });

  test("AT#1: hooks staged + output drifted → regenerates and restages", async () => {
    const { deps, calls } = makeDeps({ stagedOut: HOOK_SRC, statusOut: ` M ${HOOK_OUT}` });
    const result = await regenerateStagedClaudeHooks(deps);
    expect(result.success).toBe(true);
    expect(result.message).toContain("regenerated and staged");
    expect(calls.exec).toBe(2);
    expect(calls.add).toBe(1);
  });

  test("AT#1: brand-new (untracked) hook output is staged (PR #2223 R2)", async () => {
    const { deps, calls } = makeDeps({
      stagedOut: HOOK_SRC,
      statusOut: "?? .claude/hooks/newhook.ts",
    });
    const result = await regenerateStagedClaudeHooks(deps);
    expect(result.success).toBe(true);
    expect(result.message).toContain("regenerated and staged");
    expect(calls.add).toBe(1);
  });

  test("hooks staged but output already up-to-date → no restage", async () => {
    const { deps, calls } = makeDeps({ stagedOut: HOOK_SRC, statusOut: "" });
    const result = await regenerateStagedClaudeHooks(deps);
    expect(result.success).toBe(true);
    expect(result.message).toContain("up-to-date");
    expect(calls.exec).toBe(2);
    expect(calls.add).toBe(0);
  });

  test("already-staged-clean output (M  status) is NOT restaged", async () => {
    const { deps, calls } = makeDeps({ stagedOut: HOOK_SRC, statusOut: `M  ${HOOK_OUT}` });
    const result = await regenerateStagedClaudeHooks(deps);
    expect(result.success).toBe(true);
    expect(result.message).toContain("up-to-date");
    expect(calls.add).toBe(0);
  });

  test("AT#3: compile failure → fails loudly, no restage", async () => {
    const { deps, calls } = makeDeps({
      stagedOut: HOOK_SRC,
      execThrows: { stderr: "SyntaxError: boom" },
    });
    const result = await regenerateStagedClaudeHooks(deps);
    expect(result.success).toBe(false);
    expect(result.message).toContain("compile regeneration failed");
    expect(calls.add).toBe(0);
    expect(calls.logs.some((l) => l.includes("SyntaxError: boom"))).toBe(true);
  });

  test("an untracked file the compile did not write is NOT staged (mt#3854 R1)", async () => {
    // A scratch file sitting in a hook output directory is dirty in the same
    // porcelain listing as the real outputs; only the compile's own report can
    // tell them apart.
    const { deps, calls } = makeDeps({
      stagedOut: HOOK_SRC,
      statusOut: [` M ${HOOK_OUT}`, "?? .codex/hooks/scratch-notes.ts"].join("\n"),
    });
    const result = await regenerateStagedClaudeHooks(deps);
    expect(result.success).toBe(true);
    expect(calls.addedPaths).toEqual([HOOK_OUT]);
    expect(calls.logs.some((l) => l.includes("Left unstaged") && l.includes("scratch-notes"))).toBe(
      true
    );
  });

  test("parseCompileFilesWritten reads the report past log lines that contain braces", () => {
    const stdout = [
      '[compile] withholding "x": reason with {braces} in it',
      JSON.stringify({ filesWritten: ["/r/.codex/hooks/a.ts"] }, null, 2),
    ].join("\n");
    expect(parseCompileFilesWritten(stdout)).toEqual(["/r/.codex/hooks/a.ts"]);
    expect(parseCompileFilesWritten("no report here")).toBeNull();
  });

  test("a compile that reports no filesWritten fails loudly and stages nothing", async () => {
    const { deps, calls } = makeDeps({
      stagedOut: HOOK_SRC,
      statusOut: ` M ${HOOK_OUT}`,
      written: null,
    });
    const result = await regenerateStagedClaudeHooks(deps);
    expect(result.success).toBe(false);
    expect(result.message).toContain("filesWritten");
    expect(calls.add).toBe(0);
  });

  test("AT#3: restage failure → fails loudly", async () => {
    const { deps } = makeDeps({
      stagedOut: HOOK_SRC,
      statusOut: ` M ${HOOK_OUT}`,
      addThrows: true,
    });
    const result = await regenerateStagedClaudeHooks(deps);
    expect(result.success).toBe(false);
    expect(result.message).toContain("Could not stage regenerated claude-hooks output");
  });
});

describe("regenerateStagedClaudeHooks — the Codex hook list (mt#4431)", () => {
  const LIST = ".codex/hooks.json";
  const WITHHELD = ".codex/hooks.withheld.md";
  const SETTINGS = ".claude/settings.json";
  const listWith = (timeout: number) =>
    JSON.stringify({
      hooks: { Stop: [{ hooks: [{ command: '"/x/.codex/hooks/closing.ts"', timeout }] }] },
    });

  function makeDeps(staged: string, opts: { codex?: boolean; head?: string; index?: string } = {}) {
    const calls = { targets: [] as string[], added: [] as string[], logs: [] as string[] };
    const deps = {
      projectRoot: "/repo",
      exists: (path?: string) => {
        if (typeof path === "string" && path.includes(".codex")) return opts.codex ?? true;
        return true;
      },
      logLine: (l: string) => calls.logs.push(l),
      runGit: async (args: string[]): Promise<string> => {
        if (args.includes("--cached")) return staged;
        if (args[0] === "add") {
          calls.added.push(...args.slice(args.indexOf("--") + 1));
          return "";
        }
        if (args[0] === "show") {
          if (args[1] === `:${LIST}`) return opts.index ?? listWith(5);
          if (opts.head === undefined) throw new Error("path does not exist in HEAD");
          return opts.head;
        }
        // The two files must be in the pathspec, or git would never report them.
        return [LIST, WITHHELD]
          .filter((f) => args.includes(f))
          .map((f) => ` M ${f}`)
          .join("\n");
      },
      exec: async (command: string): Promise<unknown> => {
        calls.targets.push(command.split(" ").at(-1) ?? "");
        return {
          stdout: JSON.stringify({ filesWritten: [`/repo/${LIST}`, `/repo/${WITHHELD}`] }),
        };
      },
    };
    return { deps, calls };
  }

  test("a staged Claude list regenerates and restages both files, and only for Codex", async () => {
    const { deps, calls } = makeDeps(SETTINGS, { head: listWith(5) });
    expect((await regenerateStagedClaudeHooks(deps)).success).toBe(true);
    expect(calls.targets).toEqual(["cursor-hooks", "codex-hooks"]);
    expect(calls.added).toEqual([LIST, WITHHELD]);
  });

  test("so does each file the list is made from", async () => {
    for (const name of ["contract", "policy", "manifest"]) {
      const { deps, calls } = makeDeps(`packages/domain/src/compile/targets/codex-hook-${name}.ts`);
      await regenerateStagedClaudeHooks(deps);
      // Updating expectation: Codex generator sources do not regenerate Cursor hooks.
      expect([name, calls.targets]).toEqual([name, ["codex-hooks"]]);
    }
  });

  test("without a .codex folder a staged Claude list costs nothing", async () => {
    const { deps, calls } = makeDeps(SETTINGS, { codex: false });
    expect((await regenerateStagedClaudeHooks(deps)).message).toContain("up-to-date");
    // Updating expectation: Cursor regen still runs when .cursor hook outputs exist.
    expect(calls.targets).toEqual(["cursor-hooks"]);
  });

  test("a staged Cursor adapter regenerates cursor-hooks", async () => {
    const { deps, calls } = makeDeps("packages/domain/src/compile/grok-hook-adapter.ts");
    await regenerateStagedClaudeHooks(deps);
    expect(calls.targets).toContain("cursor-hooks");
  });

  test("a changed entry prints the trust notice; an unchanged list prints none", async () => {
    const notice = (logs: string[]) => logs.filter((l) => l.includes("off in Codex"));
    const changed = makeDeps(SETTINGS, { head: listWith(5), index: listWith(30) });
    await regenerateStagedClaudeHooks(changed.deps);
    expect(notice(changed.calls.logs)).toHaveLength(1);

    const same = makeDeps(SETTINGS, { head: listWith(5), index: listWith(5) });
    await regenerateStagedClaudeHooks(same.deps);
    expect(notice(same.calls.logs)).toEqual([]);
  });
});

// ─── mt#573 SC8: the two mirrored mappings, pinned against each other ────────
//
// `compileCheckTargetsWithGateReport` (this file's subject) and
// `minskyCompileTargetsWithGateReport` (`packages/domain/src/compile/compile.ts`)
// are parallel implementations of one decision: which targets does a bare
// `minsky compile` produce, and therefore which may `--check` call stale? The
// duplication is deliberate — importing the domain module would drag
// `createMinskyCompileService` and every compile target into a hook that runs on
// every commit — but until now nothing asserted they AGREE.
//
// They have had to be edited in lockstep three times (mt#4866's harness gate,
// mt#4986's foreign-ownership gate, mt#5003's absent-CLAUDE.md gate), each time
// by an author who happened to remember. The existing tests above check
// individual cases on the hook side only, so a divergence introduced on either
// side passes them. This walks the ENTIRE input space instead: a disagreement in
// any of the 1,728 combinations fails, naming the input.
//
// Why now: SC3 makes `.minsky/rules/` exist in a Cursor project where it did
// not before, which flips `present.rules` — an input BOTH mappings read. That
// change needs no edit to either one, and this test is what makes "needs no
// edit" a verified claim rather than an inspection.
describe("mt#573 SC8 — the pre-commit mapping matches the domain mapping exactly", () => {
  /**
   * All FOUR `MonolithicOwnership` variants (PR #3651 R1).
   *
   * This listed three and omitted `"absent"` — which is the DEFAULT the mapping
   * falls back to and the whole subject of mt#5003's "do not create a
   * CLAUDE.md" gate, so the most important case was the missing one. The
   * `satisfies` below turns the next omission into a compile error rather than
   * a silently narrower sweep: adding a variant to the union makes this
   * assignment fail until the value is listed here.
   */
  const OWNERSHIP_VALUES = ["absent", "generated", "foreign", "unreadable"] as const;
  const _exhaustive: readonly MonolithicOwnership[] = OWNERSHIP_VALUES;
  type OwnershipCovered = (typeof OWNERSHIP_VALUES)[number];
  const _covers: MonolithicOwnership extends OwnershipCovered ? true : never = true;
  void _exhaustive;
  void _covers;

  const HARNESS_VALUES = [undefined, "claude-code", "cursor"] as const;

  test("a declared list gives both the same targets, over what presence would pick", async () => {
    const { minskyCompileTargetsWithGateReport } = await import(
      "../../packages/domain/src/compile/compile"
    );
    const present = {
      skills: true,
      rules: true,
      agents: true,
      hooks: true,
      harness: "claude-code",
      codex: false,
      ownership: { claudeMd: "absent", agentsMd: "foreign" },
      declared: ["codex-hooks", "claude-rules", "claude.md", "agents.md"],
    } as const;

    const hook = compileCheckTargetsWithGateReport(present);
    const domain = minskyCompileTargetsWithGateReport(present);

    expect(hook.targets).toEqual(["claude.md", "claude-rules", "codex-hooks"]);
    expect(domain.targets).toEqual(hook.targets);
    expect(hook.gatedOut).toEqual(["agents.md"]);
    expect(domain.gatedOut.map((g) => g.target)).toEqual(hook.gatedOut);
  });

  test("every combination of inputs produces the same targets and the same gated-out set", async () => {
    // A deep relative path, matching how `pre-commit.ts` itself reaches the
    // domain package (`monolithicOwnershipForCheck` imports
    // `../../packages/domain/src/compile/monolithic-ownership` the same way).
    // There is no `@minsky/domain` path alias to use: the repo declares none,
    // and `tsconfig.hooks.json` includes only the hook trees. Diverging from the
    // module under test would be the inconsistency, not the fix.
    const { minskyCompileTargetsWithGateReport } = await import(
      "../../packages/domain/src/compile/compile"
    );

    // Collected rather than asserted in the loop, so a failure shows the
    // MISMATCHING combinations as a list instead of stopping at the first one
    // with two strings that share an identical prefix (PR #3651 R1).
    const mismatches: Array<{
      where: Record<string, unknown>;
      field: "targets" | "gatedOut";
      hook: string[];
      domain: string[];
    }> = [];
    let compared = 0;
    for (const skills of [false, true]) {
      for (const rules of [false, true]) {
        for (const agents of [false, true]) {
          for (const hooks of [false, true]) {
            for (const harness of HARNESS_VALUES) {
              for (const cursorRules of [false, true]) {
                for (const agentsMdExists of [false, true]) {
                  for (const claudeMd of OWNERSHIP_VALUES) {
                    for (const agentsMd of OWNERSHIP_VALUES) {
                      const present = {
                        skills,
                        rules,
                        agents,
                        hooks,
                        harness,
                        existingOutputs: { cursorRules, agentsMd: agentsMdExists },
                        ownership: { claudeMd, agentsMd },
                      };
                      const hook = compileCheckTargetsWithGateReport(present);
                      const domain = minskyCompileTargetsWithGateReport(present);

                      if (hook.targets.join(",") !== domain.targets.join(",")) {
                        mismatches.push({
                          where: present,
                          field: "targets",
                          hook: hook.targets,
                          domain: domain.targets,
                        });
                      }
                      // The domain side carries a reason per gated target and
                      // this one carries only the name, so compare the names.
                      const domainGated = domain.gatedOut.map((g) => g.target);
                      if (hook.gatedOut.join(",") !== domainGated.join(",")) {
                        mismatches.push({
                          where: present,
                          field: "gatedOut",
                          hook: hook.gatedOut,
                          domain: domainGated,
                        });
                      }
                      compared += 1;
                    }
                  }
                }
              }
            }
          }
        }
      }
    }

    expect(mismatches).toEqual([]);

    // Guards the vacuous pass: a refactor that made the loops iterate nothing
    // would otherwise report success having compared no cases at all.
    // 16 source-dir combinations x 3 harnesses x 4 existing-output combinations
    // x 16 ownership pairs.
    expect(compared).toBe(3072);
  });
});
