/**
 * What `init` and `setup` do about the files generated from `.minsky/`: the declared target
 * list, the marked block in `.gitignore`, and the report of which files are whose.
 *
 * The second half runs the real `init` and the real compile in made-up projects, each in its own
 * temporary folder with its own `git init`, and asks git what it sees.
 */
/* eslint-disable custom/no-real-fs-in-tests -- the subject is what git reports about the files a real init and compile leave in a project (ignored, untracked, tracked); each test has its own mkdtemp folder with its own repository. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { createMinskyCompileService } from "../compile/compile-service";
import { COMPILE_TARGET_ORDER } from "../compile/declared-targets";
import { runProcess } from "../compile/run-checkout-compile";
import { initializeProject, type InitializeProjectResult } from "../init";
import { createRealFs } from "../interfaces/real-fs";
import {
  TARGET_OUTPUT_PATHS,
  compileDeclaredTargets,
  declaredTargetsForInit,
  describeDeclaredCompile,
  describeFileOwnership,
  generateDeclaredOutputs,
  mergeDeclaredTargets,
  recordGeneratedOutputs,
} from "./generated-outputs";
import { GENERATED_BLOCK_END, GENERATED_BLOCK_START, withGeneratedIgnoreBlock } from "./gitignore";

const CLAUDE_RULES = "claude-rules";
const CLAUDE_SKILLS = "claude-skills";
const RULES_DIR = ".claude/rules/";
const SOURCES = { rules: true, skills: true, agents: false, hooks: false };
const TEST_LIMIT_MS = 90_000;

describe("the paths each compile target writes", () => {
  test("every target has its paths, and the first is the target's own output path", () => {
    const service = createMinskyCompileService();
    for (const target of COMPILE_TARGET_ORDER) {
      const [first] = TARGET_OUTPUT_PATHS[target] ?? [];
      const own = service.getTarget(target)?.defaultOutputPath("/made-up");
      expect(`/made-up/${(first ?? "missing").replace(/\/$/, "")}`).toBe(String(own));
    }
  });
});

describe("the targets init declares", () => {
  test("Claude Code: rules and skills, and CLAUDE.md only where Minsky generated one", () => {
    const choice = { client: "claude-code", ruleFormat: "minsky" as const, sources: SOURCES };
    expect(declaredTargetsForInit({ ...choice, claudeMdGenerated: false })).toEqual([
      CLAUDE_SKILLS,
      CLAUDE_RULES,
    ]);
    expect(declaredTargetsForInit({ ...choice, claudeMdGenerated: true })).toEqual([
      CLAUDE_SKILLS,
      "claude.md",
      CLAUDE_RULES,
    ]);
  });

  test("agents and hooks are declared only where the project has such sources", () => {
    expect(
      declaredTargetsForInit({
        client: "claude-code",
        ruleFormat: "minsky",
        claudeMdGenerated: false,
        sources: { rules: true, skills: false, agents: true, hooks: true },
      })
    ).toEqual([CLAUDE_RULES, "claude-agents", "claude-hooks"]);
  });

  test("Cursor gets its rules, Codex its skills, another client nothing", () => {
    const base = { ruleFormat: "minsky" as const, claudeMdGenerated: false, sources: SOURCES };
    expect(declaredTargetsForInit({ ...base, client: "cursor" })).toEqual(["cursor-rules-ts"]);
    expect(declaredTargetsForInit({ ...base, client: "codex" })).toEqual(["codex-skills"]);
    expect(declaredTargetsForInit({ ...base, client: "windsurf" })).toEqual([]);
  });

  test("a list the project already has is kept, with the harness's targets added", () => {
    expect(mergeDeclaredTargets(["agents.md", "made-up-target"], [CLAUDE_RULES])).toEqual([
      "agents.md",
      CLAUDE_RULES,
      "made-up-target",
    ]);
  });
});

describe("the marked block in .gitignore", () => {
  test("is added after the existing lines, which are kept", () => {
    const text = withGeneratedIgnoreBlock("node_modules\n", [RULES_DIR]);
    expect(text).toBe(
      `node_modules\n\n${GENERATED_BLOCK_START}\n/.claude/rules/\n${GENERATED_BLOCK_END}\n`
    );
  });

  test("a second application changes nothing, and a changed list replaces the block in place", () => {
    const once = withGeneratedIgnoreBlock("node_modules\n", [RULES_DIR]);
    expect(withGeneratedIgnoreBlock(once, [RULES_DIR])).toBe(once);

    const withLineAfter = `${once}dist\n`;
    const changed = withGeneratedIgnoreBlock(withLineAfter, [RULES_DIR, ".claude/skills/"]) ?? "";
    expect(changed.split(GENERATED_BLOCK_START).length).toBe(2);
    expect(changed.startsWith("node_modules\n")).toBe(true);
    expect(changed.endsWith(`/.claude/skills/\n${GENERATED_BLOCK_END}\ndist\n`)).toBe(true);
  });

  test("with nothing to ignore the text is left as it is", () => {
    expect(withGeneratedIgnoreBlock(null, [])).toBeNull();
    expect(withGeneratedIgnoreBlock("dist\n", [])).toBe("dist\n");
  });
});

describe("the compile setup runs", () => {
  const declared = async () => [CLAUDE_RULES];

  test("no declared list: nothing is compiled", async () => {
    let compiles = 0;
    const outcome = await compileDeclaredTargets("/made-up", {
      readDeclared: async () => undefined,
      compile: async () => {
        compiles += 1;
        return { filesWritten: [] };
      },
    });
    expect(outcome.status).toBe("no-declared-targets");
    expect(compiles).toBe(0);
  });

  test("a compile that throws is a failure with its reason and the command to run", async () => {
    const outcome = await compileDeclaredTargets("/made-up", {
      readDeclared: declared,
      compile: async () => {
        throw new Error("made-up stop");
      },
    });
    expect(outcome.status).toBe("failed");
    expect(outcome.failures).toEqual([{ subject: "compile", reason: "made-up stop" }]);
    expect(describeDeclaredCompile(outcome).join("\n")).toContain("then run: minsky compile");
  });

  test("a config that cannot be read is a failure, not 'no list'", async () => {
    const outcome = await compileDeclaredTargets("/made-up", {
      readDeclared: async () => {
        throw new Error(".minsky/config.yaml could not be parsed: made-up");
      },
    });
    expect(outcome.status).toBe("failed");
    expect(outcome.failures[0]?.subject).toBe(".minsky/config.yaml");
  });

  test("a compile that ends without an error but leaves an output out of date is a failure", async () => {
    const outcome = await compileDeclaredTargets("/made-up", {
      readDeclared: declared,
      compile: async (_root, check) =>
        check
          ? {
              filesWritten: [],
              stale: true,
              targets: [{ target: CLAUDE_RULES, stale: true, staleFile: "made-up.md" }],
            }
          : { filesWritten: ["/made-up/.claude/rules/made-up.md"] },
    });
    expect(outcome.status).toBe("failed");
    expect(outcome.failures).toEqual([
      { subject: CLAUDE_RULES, reason: "not current after the compile: made-up.md" },
    ]);
    expect(outcome.filesWritten).toEqual(["/made-up/.claude/rules/made-up.md"]);
  });
});

describe("init and setup in a made-up project", () => {
  let project: string;

  const git = (...args: string[]) =>
    runProcess(
      "git",
      ["-c", "user.name=Made Up", "-c", "user.email=made-up@example.invalid", ...args],
      { cwd: project, timeout: 20_000, env: { GIT_CONFIG_GLOBAL: "/dev/null" } }
    );
  const gitLines = (...args: string[]) =>
    git(...args)
      .stdout.split("\n")
      .filter((line) => line.length > 0);
  const read = (file: string) => readFileSync(join(project, file), "utf-8");
  const warnings: string[] = [];

  const init = (overwrite = false): Promise<InitializeProjectResult> =>
    initializeProject(
      {
        repoPath: project,
        backend: "minsky",
        ruleFormat: "minsky",
        // No client registration and no hook installation: nothing outside the project is read
        // or written.
        mcp: { enabled: false },
        client: "claude-code",
        overwrite,
      },
      createRealFs(),
      { info: () => {}, warn: (message) => void warnings.push(message) }
    );

  beforeEach(() => {
    project = mkdtempSync(join(tmpdir(), "minsky-made-up-project-"));
    warnings.length = 0;
    expect(git("init", "-q").status).toBe(0);
  });

  afterEach(() => {
    rmSync(project, { recursive: true, force: true });
  });

  test(
    "AT1: every declared output is there and ignored; git sees the sources and .gitignore only",
    async () => {
      const result = await init();

      expect(result.declaredTargets).toEqual([CLAUDE_SKILLS, CLAUDE_RULES]);
      expect(read(".minsky/config.yaml")).toContain("compile:");
      expect(result.compileFailures).toEqual([]);

      const generated = result.fileOwnership?.generatedFiles ?? [];
      expect(generated).toEqual([".claude/skills/", RULES_DIR]);
      for (const output of generated) expect(existsSync(join(project, output))).toBe(true);

      const untracked = gitLines("status", "--porcelain", "--untracked-files=all").map((line) =>
        line.slice(3)
      );
      expect(untracked.length).toBeGreaterThan(1);
      expect(
        untracked.filter((file) => file !== ".gitignore" && !file.startsWith(".minsky/"))
      ).toEqual([]);

      const ignored = gitLines("ls-files", "--others", "--ignored", "--exclude-standard");
      for (const output of generated) {
        const files = ignored.filter((file) => file.startsWith(output));
        expect(files.length).toBeGreaterThan(0);
        expect(git("check-ignore", "-q", "--", files[0] ?? "").status).toBe(0);
      }
      expect(ignored.filter((file) => !file.startsWith(".claude/"))).toEqual([]);

      const text = describeFileOwnership(result.fileOwnership ?? never()).join("\n");
      expect(text).toContain("Commit them");
      expect(text).toContain(
        "`minsky compile` after you edit a file under .minsky/ and after you pull"
      );
    },
    TEST_LIMIT_MS
  );

  test(
    "AT2: a second init leaves one block, byte for byte the same",
    async () => {
      await init();
      const first = read(".gitignore");
      await init(true);
      const second = read(".gitignore");

      expect(second).toBe(first);
      expect(second.split(GENERATED_BLOCK_START).length).toBe(2);
    },
    TEST_LIMIT_MS
  );

  test(
    "AT3: a hand-written instruction file is unchanged and not ignored",
    async () => {
      const mine = "# Made-up project notes\n\nWritten by hand.\n";
      writeFileSync(join(project, "CLAUDE.md"), mine);

      const result = await init();

      expect(read("CLAUDE.md")).toBe(mine);
      expect(result.fileOwnership?.generatedFiles).not.toContain("CLAUDE.md");
      expect(git("check-ignore", "-q", "--", "CLAUDE.md").status).toBe(1);
      expect(read(".gitignore")).not.toContain("CLAUDE.md");

      // Also when the project's list names the target that would write the file.
      const report = await recordGeneratedOutputs(
        project,
        ["claude.md", CLAUDE_RULES],
        createRealFs()
      );
      expect(report.leftAlone).toEqual(["CLAUDE.md"]);
      expect(report.generatedFiles).toEqual([RULES_DIR]);
      expect(read("CLAUDE.md")).toBe(mine);
      expect(describeFileOwnership(report).join("\n")).toContain(
        "CLAUDE.md has no Minsky banner, so it is your own file"
      );
    },
    TEST_LIMIT_MS
  );

  test(
    "AT4: tracked outputs stay tracked after setup's step, and are named with the commands",
    async () => {
      await init();
      expect(git("add", "-f", ".claude", ".minsky", ".gitignore").status).toBe(0);
      expect(git("-c", "commit.gpgsign=false", "commit", "-q", "-m", "made-up").status).toBe(0);
      const before = gitLines("ls-files");
      expect(before.some((file) => file.startsWith(RULES_DIR))).toBe(true);

      const result = await generateDeclaredOutputs(project);

      expect(result.compile.status).toBe("compiled");
      expect(gitLines("ls-files")).toEqual(before);
      expect(gitLines("status", "--porcelain")).toEqual([]);
      const tracked = result.fileOwnership?.trackedGenerated ?? [];
      expect(tracked).toEqual(before.filter((file) => file.startsWith(".claude/")));
      const text = result.lines.join("\n");
      expect(text).toContain(`${tracked.length} generated file(s) are tracked by git`);
      expect(text).toContain("Nothing was untracked or deleted");
      expect(text).toContain("git rm -r --cached -- .claude/skills .claude/rules");
    },
    TEST_LIMIT_MS
  );

  test(
    "AT5: a broken rule source is named with its reason, and the step reports a failure",
    async () => {
      await init();
      writeFileSync(
        join(project, ".minsky/rules/made-up-broken.mdc"),
        "---\ndescription: [unclosed\n---\n\n# Made-up rule\n"
      );

      const result = await generateDeclaredOutputs(project);

      expect(result.compile.status).toBe("failed");
      const [failure] = result.compile.failures;
      expect(failure?.subject).toBe("rule made-up-broken");
      expect(failure?.reason.length).toBeGreaterThan(0);
      const text = result.lines.join("\n");
      expect(text).toContain("Generating the files from .minsky/ FAILED");
      expect(text).toContain(`rule made-up-broken: ${failure?.reason}`);
      expect(text).toContain("then run: minsky compile");
    },
    TEST_LIMIT_MS
  );

  test("a project without a declared list is left as it is by setup's step", async () => {
    writeFileSync(join(project, ".gitignore"), "dist\n");

    const result = await generateDeclaredOutputs(project);

    expect(result.compile.status).toBe("no-declared-targets");
    expect(read(".gitignore")).toBe("dist\n");
    expect(existsSync(join(project, ".claude"))).toBe(false);
  });

  test("AT6: Minsky's own source checkout is left alone", async () => {
    let compiles = 0;
    const result = await generateDeclaredOutputs(project, {
      isMinskySourceCheckout: () => true,
      compile: async () => {
        compiles += 1;
        return { filesWritten: [] };
      },
    });

    expect(result.compile.status).toBe("minsky-source-checkout");
    expect(compiles).toBe(0);
    expect(existsSync(join(project, ".gitignore"))).toBe(false);
  });
});

function never(): never {
  throw new Error("the report is missing");
}
