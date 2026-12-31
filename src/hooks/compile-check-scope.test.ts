/**
 * Which commits skip the compile check, and what it still catches (mt#5934).
 */
/* eslint-disable custom/no-real-fs-in-tests -- the step reads the staged set from a real git index and compares real files; a per-test mkdtemp keeps the rule's fixed-path race from applying. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { dirname, join, relative } from "path";
import { runMinskyCompile } from "@minsky/domain/compile/compile";
import { PreCommitHook, type HookResult } from "./pre-commit";
import {
  allTargetsUpToDate,
  assertStagedCompileInputsMatchWorktree,
  commitCanChangeOutputs,
  isCompileCheckInput,
  partitionIgnoredUntrackedTargets,
} from "./compile-check-scope";

type Exec = NonNullable<ConstructorParameters<typeof PreCommitHook>[1]>;
type ExecResult = { stdout: string; stderr: string };

const REPO = join(import.meta.dir, "..", "..");
const RULE = ".minsky/rules/demo.mdc";
const RULE_OUTPUT = ".claude/rules/demo.md";
const CURSOR_RULE_OUTPUT = ".cursor/rules/demo.mdc";
const COMPILER = "packages/domain/src/compile/compile.ts";
const CONFIG = ".minsky/config.yaml";

const ruleText = (body: string) =>
  `---\ndescription: Demo\nglobs: ["**/*.ts"]\nalwaysApply: false\n---\n\n# Demo\n\n${body}\n`;

describe("runCompileCheck", () => {
  let root: string;

  function git(...args: string[]): string {
    const identity = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
    return execFileSync("git", [...identity, "-c", "commit.gpgsign=false", ...args], {
      cwd: root,
      encoding: "utf-8",
    });
  }

  function write(path: string, text: string): void {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }

  /** Changes the rule's compiled text and leaves the generated-file banner in place. */
  function editOutput(): void {
    const text = String(readFileSync(join(root, RULE_OUTPUT)));
    write(RULE_OUTPUT, text.replace("First.", "Edited by hand."));
  }

  /** A repository whose compile outputs are up to date and committed. */
  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), "mt5934-"));
    write(RULE, ruleText("First."));
    write("src/app.ts", "export {};\n");
    write(COMPILER, "export {};\n");
    await runMinskyCompile({ workspacePath: root });
    git("init", "--quiet");
    git("add", "--all");
    git("commit", "--quiet", "--message", "base");
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  /**
   * Stands in for `bun run src/cli.ts compile [--check] [--target x]`: runs the real compiler
   * over the fixture, reported in the command's own words, without loading the CLI for each case.
   */
  function compileCli(commands: string[], opts?: { failBudgetTarget?: string }): Exec {
    return (async (command: string): Promise<ExecResult> => {
      commands.push(command);
      const check = command.includes("--check");
      const target = command.split("--target ")[1];
      const result = await runMinskyCompile({ check, target, workspacePath: root });
      const entries = result.targets ?? [{ ...result, target: target ?? "" }];
      const lines: string[] = [];
      let failed = false;
      for (const r of entries) {
        if (check && r.stale) {
          lines.push(`[compile --check] Target "${r.target}" is STALE`);
          if (r.staleFile) lines.push(`  Stale file: ${r.staleFile}`);
          lines.push(`  Run "minsky compile --target ${r.target}" to regenerate.`);
          failed = true;
        } else if (check && opts?.failBudgetTarget === r.target) {
          lines.push(`[compile] Target "${r.target}" output size: 145000 chars`);
          lines.push(`[compile --check] Target "${r.target}" EXCEEDS SIZE BUDGET`);
          lines.push(`  Size: 145000 chars (fail threshold: 140000 chars)`);
          failed = true;
        } else {
          lines.push(`[compile] Target "${r.target}": ${r.filesWritten.length} file(s) written`);
        }
      }
      const stdout = lines.join("\n");
      if (failed) throw Object.assign(new Error("Command failed"), { stdout, stderr: "" });
      return { stdout, stderr: "" };
    }) as unknown as Exec;
  }

  async function runStep(opts?: {
    failBudgetTarget?: string;
  }): Promise<{ result: HookResult; commands: string[] }> {
    const commands: string[] = [];
    const hook = new PreCommitHook(root, compileCli(commands, opts)) as unknown as {
      runCompileCheck: () => Promise<HookResult>;
    };
    return { result: await hook.runCompileCheck(), commands };
  }

  const refused = { success: false, message: expect.stringContaining("is stale") };

  const skillPath = ".minsky/skills/demo/SKILL.md";
  const skill = "---\nname: demo\ndescription: A demo.\n---\n\nFirst.\n";
  function stageSkill(ignore = ".agents/\n") {
    write(CONFIG, "compile:\n  targets: [claude-skills, codex-skills]\n");
    write(".gitignore", ignore);
    write(skillPath, skill);
    git("add", CONFIG, ".gitignore", skillPath);
  }

  test("a fresh clone needs only the tracked skill when ignored outputs have never existed", async () => {
    stageSkill();
    expect((await runStep()).result).toMatchObject(refused);
    await runMinskyCompile({ workspacePath: root, target: "claude-skills" });
    expect((await runStep()).result.success).toBe(true);
  });

  test("missing non-ignored Codex outputs still block a commit", async () => {
    stageSkill("");
    await runMinskyCompile({ workspacePath: root, target: "claude-skills" });
    expect((await runStep()).result).toMatchObject(refused);
  });

  test("a recovery copy identifies a previously generated tree even if its outputs vanished", async () => {
    stageSkill();
    await runMinskyCompile({ workspacePath: root, target: "claude-skills" });
    write(".agents/.minsky-skills/demo.md", "Saved copy.");
    expect((await runStep()).result).toMatchObject(refused);
  });

  test("an existing ignored Codex skill must still be current", async () => {
    stageSkill();
    await runMinskyCompile({ workspacePath: root });
    write(skillPath, skill.replace("First.", "Second."));
    git("add", skillPath);
    await runMinskyCompile({ workspacePath: root, target: "claude-skills" });
    expect((await runStep()).result).toMatchObject(refused);
  });

  for (const action of ["edit", "delete", "index-only edit", "index-only deletion", "refresh"]) {
    test(`a staged ${action} of just the tracked Codex skill runs the check`, async () => {
      const output = ".agents/skills/demo/SKILL.md";
      stageSkill(".agents/skills/\n");
      await runMinskyCompile({ workspacePath: root, target: "claude-skills" });
      const compiled = String(readFileSync(join(root, ".claude/skills/demo/SKILL.md")));
      write(output, compiled);
      git("add", "--force", output);
      git("commit", "--quiet", "--message", "tracked skill");
      if (action === "refresh") {
        write(output, compiled.replace("First.", "Changed."));
        git("add", "--update");
        git("commit", "--quiet", "--message", "old skill");
        write(output, compiled);
        git("add", "--update");
      } else if (action === "edit" || action === "index-only edit") {
        write(output, compiled.replace("First.", "Changed."));
        git("add", "--update");
        if (action === "index-only edit") write(output, compiled);
      } else if (action === "index-only deletion") {
        git("rm", "--cached", "--quiet", output);
      } else {
        git("rm", "--quiet", output);
      }
      expect(git("diff", "--cached", "--name-only").trim()).toBe(output);
      expect((await runStep()).result).toMatchObject(
        action === "refresh" ? { success: true } : refused
      );
    });
  }

  test("a source staged without its output is refused", async () => {
    write(RULE, ruleText("Second."));
    git("add", RULE);

    expect((await runStep()).result).toMatchObject(refused);
  });

  test("an output staged without its source is refused", async () => {
    editOutput();
    git("add", RULE_OUTPUT);

    expect((await runStep()).result).toMatchObject(refused);
  });

  test("a deleted source whose output remains is refused", async () => {
    // The only staged path is the deletion.
    git("rm", "--quiet", RULE);
    write(".minsky/rules/other.mdc", ruleText("Other."));

    expect((await runStep()).result).toMatchObject(refused);
  });

  test("a changed compiler whose outputs were not regenerated is refused", async () => {
    // The committed output is what an older compiler wrote; the current one writes another text.
    editOutput();
    git("commit", "--quiet", "--all", "--message", "outputs of the old compiler");
    write(COMPILER, "export const changed = true;\n");
    git("add", COMPILER);

    expect((await runStep()).result).toMatchObject(refused);
  });

  test("a declared output that is absent is refused (mt#6290)", async () => {
    write(CONFIG, 'compile:\n  targets: ["claude.md", "claude-rules"]\n');
    git("add", CONFIG);

    expect((await runStep()).result).toMatchObject(refused);
  });

  test("an unknown declared target is refused by name (mt#6290)", async () => {
    write(CONFIG, 'compile:\n  targets: ["claude-rulez"]\n');
    git("add", CONFIG);

    expect((await runStep()).result).toMatchObject({
      success: false,
      message: expect.stringContaining('"claude-rulez"'),
    });
  });

  test("a commit that stages none of its inputs starts no process", async () => {
    write("src/app.ts", "export const a = 1;\n");
    write("docs/guide.md", "# Guide\n");
    git("add", "src/app.ts", "docs/guide.md");

    const { result, commands } = await runStep();

    expect(result.success).toBe(true);
    expect(commands).toEqual([]);
  });

  test("up-to-date outputs take one process for all targets", async () => {
    write(RULE, ruleText("Second."));
    await runMinskyCompile({ workspacePath: root });
    git("add", "--all");

    const { result, commands } = await runStep();

    expect(result.success).toBe(true);
    expect(commands).toEqual(["bun run src/cli.ts compile --check"]);
  });

  describe("ignored untracked rules/agent targets compile in place (mt#7032)", () => {
    const RULES_GITIGNORE = [
      "/CLAUDE.md",
      "/AGENTS.md",
      ".claude/rules/",
      ".claude/agents/",
      ".cursor/rules/*.mdc",
      "",
    ].join("\n");

    function untrackRulesOutputs(): void {
      write(".cursor/rules/README.md", "# Cursor rules\n");
      write(
        CONFIG,
        'compile:\n  targets: ["cursor-rules-ts", "claude.md", "agents.md", "claude-rules"]\n'
      );
      write(".gitignore", RULES_GITIGNORE);
      git("rm", "--cached", "--quiet", "--ignore-unmatch", "CLAUDE.md", "AGENTS.md");
      git("rm", "--cached", "-r", "--quiet", "--ignore-unmatch", ".claude/rules", ".cursor/rules");
      git("add", ".gitignore", CONFIG, ".cursor/rules/README.md");
      git("commit", "--quiet", "--message", "untrack rules outputs");
    }

    test("compiles ignored rule outputs in place without staging them", async () => {
      const updatedBody = "Updated in source.";
      untrackRulesOutputs();
      write(RULE, ruleText(updatedBody));
      git("add", RULE);

      const { result } = await runStep();

      expect(result.success).toBe(true);
      expect(String(readFileSync(join(root, RULE_OUTPUT)))).toContain(updatedBody);
      expect(String(readFileSync(join(root, CURSOR_RULE_OUTPUT)))).toContain(updatedBody);
      expect(git("diff", "--cached", "--name-only").trim()).toBe(RULE);
      expect(git("status", "--short").trim()).toBe(`M  ${RULE}`);
    });

    test("rejects partially staged rule edits instead of validating unstaged bytes", async () => {
      untrackRulesOutputs();
      write(RULE, "---\ndescription: [broken\n---\n");
      git("add", RULE);
      // Fix unstaged in the working tree — must still be rejected.
      write(RULE, ruleText("Fixed only unstaged."));

      const { result, commands } = await runStep();

      expect(result.success).toBe(false);
      expect(result.message).toContain(RULE);
      expect(commands).toEqual([]);
    });

    test("rejects index-only deletion of a rule source that still sits on disk", async () => {
      untrackRulesOutputs();
      git("rm", "--cached", "--quiet", RULE);

      const { result, commands } = await runStep();

      expect(result.success).toBe(false);
      expect(result.message).toContain(RULE);
      expect(commands).toEqual([]);
    });

    test("rejects unstaged edits to sibling rule files when a rule is staged", async () => {
      const siblingRule = ".minsky/rules/sibling.mdc";
      write(siblingRule, ruleText("Sibling v1."));
      git("add", siblingRule);
      git("commit", "--quiet", "--message", "add sibling");
      untrackRulesOutputs();

      write(RULE, ruleText("Staged update."));
      git("add", RULE);
      write(siblingRule, ruleText("Unstaged trim."));

      const { result, commands } = await runStep();

      expect(result.success).toBe(false);
      expect(result.message).toContain(siblingRule);
      expect(commands).toEqual([]);
    });

    test("fails closed on unreadable rule sources even when outputs are ignored", async () => {
      untrackRulesOutputs();
      write(".minsky/rules/broken.mdc", "---\ndescription: [unterminated\n---\n");
      git("add", ".minsky/rules/broken.mdc");

      const { result } = await runStep();

      expect(result.success).toBe(false);
      // Confirm failure is caused by the unreadable rule source (mt#6318), not merely missing disk writes.
      const check = await runMinskyCompile({
        check: true,
        target: "cursor-rules-ts",
        workspacePath: root,
      });
      expect(check.stale).toBe(true);
      expect(check.staleFile).toContain("broken");
    });

    test("blocks size-budget breaches unless MINSKY_SKIP_SIZE_BUDGET=1 is set", async () => {
      const skipBudgetEnv = "MINSKY_SKIP_SIZE_BUDGET";
      untrackRulesOutputs();
      write(RULE, ruleText("Over budget."));
      git("add", RULE);

      const prev = process.env[skipBudgetEnv];
      delete process.env[skipBudgetEnv];
      try {
        const blocked = await runStep({ failBudgetTarget: "claude.md" });
        expect(blocked.result.success).toBe(false);
        expect(blocked.result.message).toContain("size budget");

        process.env[skipBudgetEnv] = "1";
        const allowed = await runStep({ failBudgetTarget: "claude.md" });
        expect(allowed.result.success).toBe(true);
        expect(allowed.result.overridden).toBe(true);
      } finally {
        if (prev === undefined) delete process.env[skipBudgetEnv];
        else process.env[skipBudgetEnv] = prev;
      }
    });

    test("keeps strict staleness enforcement for still-tracked targets alongside ignored rules", async () => {
      untrackRulesOutputs();
      write(
        CONFIG,
        'compile:\n  targets: ["claude-skills", "cursor-rules-ts", "claude.md", "agents.md", "claude-rules"]\n'
      );
      write(skillPath, skill);
      git("add", CONFIG, skillPath);

      const { result } = await runStep();

      expect(result.success).toBe(false);
      expect(result.message).toContain("claude-skills");
    });

    test("retires obsolete path-scoped rule outputs even when monolithic outputs are unchanged", async () => {
      // Keep an alwaysApply rule alongside the path-scoped RULE so deleting RULE leaves
      // .minsky/rules/ present and monolithic CLAUDE.md/AGENTS.md unchanged.
      write(
        ".minsky/rules/always.mdc",
        "---\ndescription: Always\nalwaysApply: true\n---\n\n# Always\n\nAlways on.\n"
      );
      await runMinskyCompile({ workspacePath: root });
      git("add", "--all");
      git("commit", "--quiet", "--message", "add always rule");
      untrackRulesOutputs();

      expect(existsSync(join(root, RULE_OUTPUT))).toBe(true);
      expect(existsSync(join(root, CURSOR_RULE_OUTPUT))).toBe(true);
      git("rm", "--quiet", RULE);

      const { result } = await runStep();

      expect(result.success).toBe(true);
      expect(existsSync(join(root, RULE_OUTPUT))).toBe(false);
      expect(existsSync(join(root, CURSOR_RULE_OUTPUT))).toBe(false);
    });

    test("rejects unstaged .minsky/config.yaml changes when a rule source is staged", async () => {
      untrackRulesOutputs();
      write(RULE, "---\ndescription: [broken\n---\n");
      git("add", RULE);
      // Unstaged config change attempting to drop rules targets from compile.targets.
      write(CONFIG, 'compile:\n  targets: ["claude-skills"]\n');

      const { result, commands } = await runStep();

      expect(result.success).toBe(false);
      expect(result.message).toContain(CONFIG);
      expect(commands).toEqual([]);
    });

    test("fails closed in pre-commit when agent source discovery throws an EACCES error", async () => {
      untrackRulesOutputs();
      write(
        CONFIG,
        'compile:\n  targets: ["cursor-rules-ts", "claude.md", "agents.md", "claude-rules", "claude-agents"]\n'
      );
      write(".minsky/agents/demo/agent.ts", "export default {};\n");
      git("add", CONFIG, ".minsky/agents/demo/agent.ts");

      const failingExec = (async (command: string): Promise<ExecResult> => {
        if (command.includes("claude-agents")) {
          throw Object.assign(new Error("Command failed"), {
            stdout: "",
            stderr: "Failed to read agent source directory .minsky/agents: EACCES",
          });
        }
        return { stdout: "", stderr: "" };
      }) as unknown as Exec;
      const hook = new PreCommitHook(root, failingExec) as unknown as {
        runCompileCheck: () => Promise<HookResult>;
      };

      const result = await hook.runCompileCheck();

      expect(result.success).toBe(false);
      expect(result.message).toContain("claude-agents");
    });
  });
});

describe("partitionIgnoredUntrackedTargets & assertStagedCompileInputsMatchWorktree", () => {
  test("classifies cursor-rules-ts as ignored+untracked even while README.md is tracked", async () => {
    const runGit = async (args: string[]): Promise<string> => {
      if (args[0] === "check-ignore") return `${args[args.length - 1]}\n`;
      if (args[0] === "ls-files") return "";
      return "";
    };
    const { inPlaceTargets, checkedTargets } = await partitionIgnoredUntrackedTargets(
      ["claude-skills", "cursor-rules-ts", "claude.md", "claude-rules", "claude-agents"],
      runGit
    );
    expect(inPlaceTargets).toEqual([
      "cursor-rules-ts",
      "claude.md",
      "claude-rules",
      "claude-agents",
    ]);
    expect(checkedTargets).toEqual(["claude-skills"]);
  });

  test("keeps a force-staged CLAUDE.md out of inPlaceTargets", async () => {
    const runGit = async (args: string[]): Promise<string> => {
      if (args[0] === "check-ignore") return `${args[args.length - 1]}\n`;
      if (args[0] === "ls-files" && args[args.length - 1] === "CLAUDE.md") return "CLAUDE.md\n";
      return "";
    };
    const { inPlaceTargets, checkedTargets } = await partitionIgnoredUntrackedTargets(
      ["claude.md", "agents.md"],
      runGit
    );
    expect(inPlaceTargets).toEqual(["agents.md"]);
    expect(checkedTargets).toEqual(["claude.md"]);
  });

  test("allows clean staged rule inputs matching the working tree", async () => {
    const runGit = async (args: string[]): Promise<string> => {
      if (args[0] === "diff" && args[1] === "--cached") return `M\0.minsky/rules/demo.mdc\0`;
      return "";
    };
    await expect(
      assertStagedCompileInputsMatchWorktree(async () => undefined, runGit)
    ).resolves.toBeUndefined();
  });
});

describe("allTargetsUpToDate", () => {
  const run = (exec: () => Promise<ExecResult>) =>
    allTargetsUpToDate(["a", "b"], "/repo", exec as unknown as Exec, 1000);
  const line = (target: string) => `[compile] Target "${target}": 1 file(s) written`;

  test("needs every target named in the output, not only a zero exit", async () => {
    const both = `${line("a")}\n${line("b")}`;

    expect(await run(async () => ({ stdout: both, stderr: "" }))).toBe(true);
    expect(await run(async () => ({ stdout: line("a"), stderr: "" }))).toBe(false);
    expect(await run(async () => ({ stdout: "", stderr: "" }))).toBe(false);
  });

  test("a run that fails or is killed confirms nothing", async () => {
    const killed = Object.assign(new Error("Command failed"), { killed: true, signal: "SIGTERM" });

    expect(await run(() => Promise.reject(killed))).toBe(false);
  });
});

test("the check runs when the staged files cannot be read", async () => {
  expect(await commitCanChangeOutputs(() => Promise.reject(new Error("no git")))).toBe(true);
  expect(await commitCanChangeOutputs(async () => "")).toBe(false);
});

test("a folder entry covers what is below it, a file entry only itself", () => {
  expect(isCompileCheckInput(".minsky/rules/a.mdc")).toBe(true);
  expect(isCompileCheckInput("package.json")).toBe(true);
  expect(isCompileCheckInput("services/site/package.json")).toBe(false);
  expect(isCompileCheckInput("src/commands/compile-other/a.ts")).toBe(false);
});

/** Repository files that `entries` load when they run, found by following their imports. */
function loadedFiles(entries: string[]): string[] {
  const seen = new Set<string>();
  const queue = entries.map((entry) => join(REPO, entry));
  for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
    if (seen.has(file)) continue;
    seen.add(file);
    if (!/\.[cm]?[jt]sx?$/.test(file)) continue;
    const source = String(readFileSync(file)).replace(/^#!.*/, "");
    const loader = file.endsWith("x") ? "tsx" : "ts";
    for (const { path } of new Bun.Transpiler({ loader }).scanImports(source)) {
      if (/^(\.|@minsky\/)/.test(path)) queue.push(Bun.resolveSync(path, dirname(file)));
    }
  }
  return [...seen].map((file) => relative(REPO, file));
}

test("the compile command and the definitions it runs load nothing outside the list", () => {
  const definitions = ["skills", "agents"].flatMap((kind) =>
    readdirSync(join(REPO, ".minsky", kind), { recursive: true })
      .map((path) => join(".minsky", kind, String(path)))
      .filter((path) => path.endsWith(".ts"))
  );
  const files = loadedFiles(["src/commands/compile/index.ts", ...definitions]);

  expect(files).toContain(COMPILER);
  expect(files.filter((file) => !isCompileCheckInput(file))).toEqual([]);
});
