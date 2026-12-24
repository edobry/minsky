/**
 * What `init` and `setup` do about the files generated from `.minsky/`: the declared target
 * list, the marked block in `.gitignore`, and the report of which files are whose.
 *
 * The second half runs the real `init` and the real compile in made-up projects, each in its own
 * temporary folder with its own `git init`, and asks git what it sees.
 */
/* eslint-disable custom/no-real-fs-in-tests -- the subject is what git reports about the files a real init and compile leave in a project (ignored, untracked, tracked); each test has its own mkdtemp folder with its own repository. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { runMinskyCompile } from "../compile/compile";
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
  type FileOwnershipReport,
} from "./generated-outputs";
import { GENERATED_BLOCK_END, GENERATED_BLOCK_START, withGeneratedIgnoreBlock } from "./gitignore";

const CLAUDE_RULES = "claude-rules";
const CLAUDE_SKILLS = "claude-skills";
const RULES_DIR = ".claude/rules/";
const CONFIG_FILE = ".minsky/config.yaml";
const ALL_UNTRACKED = "--untracked-files=all";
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
  const RULE_FILE = ".claude/rules/made-up.md";
  const SKILL_FILE = ".claude/skills/made-up/SKILL.md";
  const blockOf = (...paths: string[]) => withGeneratedIgnoreBlock("node_modules\n", paths).text;

  test("is added after the existing lines, which are kept", () => {
    expect(blockOf(RULE_FILE)).toBe(
      `node_modules\n\n${GENERATED_BLOCK_START}\n/${RULE_FILE}\n${GENERATED_BLOCK_END}\n`
    );
  });

  test("a second application changes nothing, and a changed list replaces the block in place", () => {
    const once = blockOf(RULE_FILE);
    expect(withGeneratedIgnoreBlock(once, [RULE_FILE]).text).toBe(once);

    const withLineAfter = `${once}dist\n`;
    const changed = withGeneratedIgnoreBlock(withLineAfter, [RULE_FILE, SKILL_FILE]).text ?? "";
    expect(changed.split(GENERATED_BLOCK_START).length).toBe(2);
    expect(changed.startsWith("node_modules\n")).toBe(true);
    expect(changed.endsWith(`/${SKILL_FILE}\n${GENERATED_BLOCK_END}\ndist\n`)).toBe(true);
  });

  test("with nothing to ignore and no block the text is left as it is", () => {
    expect(withGeneratedIgnoreBlock(null, []).text).toBeNull();
    expect(withGeneratedIgnoreBlock("dist\n", []).text).toBe("dist\n");
  });

  test("with nothing left to ignore the old block is removed, and the other lines stay", () => {
    const withBlock = `${blockOf("AGENTS.md")}dist\n`;
    expect(withGeneratedIgnoreBlock(withBlock, []).text).toBe("node_modules\ndist\n");
  });

  test("a block without its end line is damaged: nothing changes, however often it runs", () => {
    // The end line was lost in a hand edit; `dist` and `.env` are the user's own lines.
    const damaged = `node_modules\n${GENERATED_BLOCK_START}\n/${RULE_FILE}\ndist\n.env\n`;

    const first = withGeneratedIgnoreBlock(damaged, [RULE_FILE, SKILL_FILE]);
    expect(first.text).toBe(damaged);
    expect(first.damagedAtLine).toBe(2);
    const second = withGeneratedIgnoreBlock(first.text, [RULE_FILE, SKILL_FILE]);
    expect(second.text).toBe(damaged);
    expect(withGeneratedIgnoreBlock(damaged, []).text).toBe(damaged);
  });

  test("an end line without a start, and a marker twice, are damaged too", () => {
    const endOnly = `dist\n${GENERATED_BLOCK_END}\n`;
    expect(withGeneratedIgnoreBlock(endOnly, [RULE_FILE])).toEqual({
      text: endOnly,
      damagedAtLine: 2,
    });
    const twice = `${blockOf(RULE_FILE)}.env\n${GENERATED_BLOCK_END}\n`;
    expect(withGeneratedIgnoreBlock(twice, [SKILL_FILE]).text).toBe(twice);
  });
});

describe("what the report says", () => {
  const report = (over: Partial<FileOwnershipReport>): FileOwnershipReport => ({
    ownFiles: [".gitignore", CONFIG_FILE],
    generatedFiles: [".claude/rules/made-up.md"],
    generatedIn: [{ path: RULES_DIR, files: 1 }],
    handWritten: [],
    trackedGenerated: [],
    ignoreBlock: "unchanged",
    localConfigIgnored: true,
    ...over,
  });
  const text = (over: Partial<FileOwnershipReport>) =>
    describeFileOwnership(report(over)).join("\n");

  test("git could not say which files are tracked: the text says so, not 'none'", () => {
    expect(text({ trackedGenerated: null })).toContain(
      "Whether git tracks any of the generated files could not be checked"
    );
    expect(text({ trackedGenerated: [] })).not.toContain("could not be checked");
  });

  test("the local config file: what git says about it here", () => {
    expect(text({ localConfigIgnored: true })).toContain("Git ignores it here.");
    expect(text({ localConfigIgnored: false })).toContain("Git does NOT ignore it here");
    expect(text({ localConfigIgnored: null })).toContain(
      "Git could not say whether it is ignored here"
    );
  });

  test("a damaged block is named with its line", () => {
    expect(text({ ignoreBlock: "damaged", damagedBlockLine: 7 })).toContain(
      ".gitignore was NOT changed: line 7 is a marker"
    );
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
    expect(outcome.failures[0]?.subject).toBe(CONFIG_FILE);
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
      expect(read(CONFIG_FILE)).toContain("compile:");
      expect(result.compileFailures).toEqual([]);

      const generated = result.fileOwnership?.generatedFiles ?? [];
      expect(result.fileOwnership?.generatedIn.map((place) => place.path)).toEqual([
        ".claude/skills/",
        RULES_DIR,
      ]);
      expect(result.fileOwnership?.handWritten).toEqual([]);
      for (const output of generated) expect(existsSync(join(project, output))).toBe(true);
      // The block names files, never a folder: a folder line would hide the user's own files.
      const blockLines = read(".gitignore")
        .split("\n")
        .filter((line) => line.startsWith("/"));
      expect(blockLines).toEqual(generated.map((file) => `/${file}`));
      expect(blockLines.filter((line) => line.endsWith("/"))).toEqual([]);

      const untracked = gitLines("status", "--porcelain", ALL_UNTRACKED).map((line) =>
        line.slice(3)
      );
      expect(untracked.length).toBeGreaterThan(1);
      expect(
        untracked.filter((file) => file !== ".gitignore" && !file.startsWith(".minsky/"))
      ).toEqual([]);

      const ignored = gitLines("ls-files", "--others", "--ignored", "--exclude-standard");
      expect(generated.length).toBeGreaterThan(1);
      expect([...ignored].sort()).toEqual([...generated].sort());
      expect(git("check-ignore", "-q", "--", generated[0] ?? "").status).toBe(0);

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
      expect(report.handWritten).toEqual(["CLAUDE.md"]);
      expect(report.generatedFiles).not.toContain("CLAUDE.md");
      expect(read("CLAUDE.md")).toBe(mine);
      expect(describeFileOwnership(report).join("\n")).toContain(
        "1 file(s) there are not generated by Minsky. They are your own"
      );
    },
    TEST_LIMIT_MS
  );

  test(
    "a hand-written rule and skill beside the generated ones stay the user's: seen by git, in neither list, not in the command",
    async () => {
      await init();
      const ownRule = ".claude/rules/made-up-house-style.md";
      const ownSkill = ".claude/skills/made-up-own/SKILL.md";
      const laterRule = ".claude/rules/made-up-later.md";
      mkdirSync(join(project, ".claude/skills/made-up-own"), { recursive: true });
      writeFileSync(join(project, ownRule), "# House style\n\nWritten by hand.\n");
      writeFileSync(join(project, ownSkill), "---\nname: made-up-own\n---\n\nBy hand.\n");
      // The project tracks its own files and, from before, the generated ones.
      expect(git("add", "-f", ".claude", ".minsky", ".gitignore").status).toBe(0);
      expect(git("-c", "commit.gpgsign=false", "commit", "-q", "-m", "made-up").status).toBe(0);
      writeFileSync(join(project, laterRule), "# Added later\n\nNot yet tracked.\n");

      const result = await generateDeclaredOutputs(project);

      expect(result.compile.status).toBe("compiled");
      const ownership = result.fileOwnership ?? never();
      const mine = [ownRule, laterRule, ownSkill];
      expect([...ownership.handWritten].sort()).toEqual([...mine].sort());
      const text = result.lines.join("\n");
      const command = result.lines.find((line) => line.includes("git rm --cached")) ?? "";
      expect(command.length).toBeGreaterThan(0);
      expect(text).not.toContain("git rm -r");
      for (const file of mine) {
        expect(ownership.generatedFiles).not.toContain(file);
        expect(ownership.trackedGenerated ?? []).not.toContain(file);
        expect(command).not.toContain(file);
        expect(git("check-ignore", "-q", "--", file).status).toBe(1);
      }
      expect(read(ownRule)).toBe("# House style\n\nWritten by hand.\n");
      // The new hand-written rule is offered by git for adding, not hidden.
      expect(gitLines("status", "--porcelain", ALL_UNTRACKED)).toEqual([`?? ${laterRule}`]);

      // Running the printed command untracks the generated files and leaves the user's tracked.
      const files = command.trim().split(" ").slice(4);
      expect(files).toEqual(ownership.trackedGenerated ?? []);
      expect(git("rm", "-q", "--cached", "--", ...files).status).toBe(0);
      const stillTracked = gitLines("ls-files");
      expect(stillTracked).toContain(ownRule);
      expect(stillTracked).toContain(ownSkill);
      expect(existsSync(join(project, files[0] ?? "missing"))).toBe(true);
    },
    TEST_LIMIT_MS
  );

  test(
    "init --overwrite with a declared claude.md and no CLAUDE.md on disk: always-loaded rules land in one place",
    async () => {
      await init();
      writeFileSync(
        join(project, ".minsky/rules/made-up-always.mdc"),
        "---\ndescription: Made-up always rule\nalwaysApply: true\n---\n\n# Made-up always rule\n\nMADE-UP-ALWAYS-BODY\n"
      );
      const configFile = join(project, CONFIG_FILE);
      const config = parseYaml(readFileSync(configFile, "utf-8")) as {
        compile: { targets: string[] };
      };
      config.compile.targets = [CLAUDE_SKILLS, "claude.md", CLAUDE_RULES];
      writeFileSync(configFile, stringifyYaml(config));
      // A fresh clone: the generated files are not committed, so none is on disk.
      rmSync(join(project, ".claude"), { recursive: true, force: true });
      expect(existsSync(join(project, "CLAUDE.md"))).toBe(false);

      const result = await init(true);

      expect(result.compileFailures).toEqual([]);
      expect(result.declaredTargets).toEqual([CLAUDE_SKILLS, "claude.md", CLAUDE_RULES]);
      expect(read("CLAUDE.md")).toContain("MADE-UP-ALWAYS-BODY");
      const ruleFiles = readdirSync(join(project, ".claude/rules"));
      expect(ruleFiles.length).toBeGreaterThan(0);
      expect(ruleFiles).not.toContain("made-up-always.md");
      const inBoth = ruleFiles.filter((file) =>
        read(`.claude/rules/${file}`).includes("MADE-UP-ALWAYS-BODY")
      );
      expect(inBoth).toEqual([]);
      expect(result.fileOwnership?.generatedFiles).toContain("CLAUDE.md");

      // The bare compile, which has the order right, finds nothing to change in what init wrote.
      const check = await runMinskyCompile({ workspacePath: project, check: true });
      expect(check.stale ?? false).toBe(false);
    },
    TEST_LIMIT_MS
  );

  test(
    "init names a skill source it could not read",
    async () => {
      await init();
      const broken = join(project, ".minsky/skills/made-up-broken");
      mkdirSync(broken, { recursive: true });
      writeFileSync(join(broken, "SKILL.md"), "---\nname: made-up-broken\n---\n\nBody.\n");
      writeFileSync(join(broken, "skill.ts"), "export default {};\n");

      const result = await init(true);

      const failure = result.compileFailures.find(
        (entry) => entry.subject === "skill made-up-broken"
      );
      expect(failure?.reason).toContain("ambiguous canonical source");
      expect(warnings.join("\n")).toContain('the skill source "made-up-broken" could not be read');
      // The files of the first run stay ignored although this compile did not finish.
      expect(
        gitLines("status", "--porcelain", ALL_UNTRACKED).filter((line) =>
          line.slice(3).startsWith(".claude/")
        )
      ).toEqual([]);
    },
    TEST_LIMIT_MS
  );

  test("an instruction file that was generated and is now hand-written is no longer ignored", async () => {
    mkdirSync(join(project, ".minsky"), { recursive: true });
    writeFileSync(join(project, ".gitignore"), "dist\n");
    writeFileSync(
      join(project, "AGENTS.md"),
      "<!-- Generated by minsky compile. Do not edit directly. -->\n\n# Made-up\n"
    );
    const first = await recordGeneratedOutputs(project, ["agents.md"], createRealFs());
    expect(first.generatedFiles).toEqual(["AGENTS.md"]);
    expect(git("check-ignore", "-q", "--", "AGENTS.md").status).toBe(0);

    writeFileSync(join(project, "AGENTS.md"), "# My own notes\n\nWritten by hand.\n");
    const second = await recordGeneratedOutputs(project, ["agents.md"], createRealFs());

    expect(second.generatedFiles).toEqual([]);
    expect(second.handWritten).toEqual(["AGENTS.md"]);
    expect(second.ignoreBlock).toBe("removed");
    expect(read(".gitignore")).toBe("dist\n");
    expect(git("check-ignore", "-q", "--", "AGENTS.md").status).toBe(1);
    expect(describeFileOwnership(second).join("\n")).toContain("not changed, not ignored");
  });

  test(
    "a damaged block in the project's .gitignore: the file is not changed and the line is named",
    async () => {
      await init();
      const damaged = read(".gitignore").replace(`${GENERATED_BLOCK_END}\n`, "dist\n.env\n");
      writeFileSync(join(project, ".gitignore"), damaged);

      const first = await generateDeclaredOutputs(project);
      const second = await generateDeclaredOutputs(project);

      expect(read(".gitignore")).toBe(damaged);
      expect(first.fileOwnership?.ignoreBlock).toBe("damaged");
      const line = damaged.split("\n").indexOf(GENERATED_BLOCK_START) + 1;
      expect(second.lines.join("\n")).toContain(`.gitignore was NOT changed: line ${line} is`);
    },
    TEST_LIMIT_MS
  );

  test(
    "setup's step says what git does with the local config file, and that no repository could be asked",
    async () => {
      await init();
      const ignored = await generateDeclaredOutputs(project);
      expect(ignored.fileOwnership?.localConfigIgnored).toBe(true);

      writeFileSync(
        join(project, ".gitignore"),
        read(".gitignore")
          .split("\n")
          .filter((line) => !line.includes("config.local.yaml"))
          .join("\n")
      );
      const notIgnored = await generateDeclaredOutputs(project);
      expect(notIgnored.fileOwnership?.localConfigIgnored).toBe(false);
      expect(notIgnored.lines.join("\n")).toContain("Git does NOT ignore it here");

      rmSync(join(project, ".git"), { recursive: true, force: true });
      const noRepository = await generateDeclaredOutputs(project);
      expect(noRepository.fileOwnership?.trackedGenerated).toBeNull();
      expect(noRepository.lines.join("\n")).toContain("could not be checked");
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
      expect([...tracked].sort()).toEqual(
        before.filter((file) => file.startsWith(".claude/")).sort()
      );
      const text = result.lines.join("\n");
      expect(text).toContain(`${tracked.length} generated file(s) are tracked by git`);
      expect(text).toContain("Nothing was untracked or deleted");
      // Updating test expectation: the command names the generated files one by one, where it
      // named their folders (`git rm -r --cached -- .claude/skills .claude/rules`). A folder
      // also holds the user's own files, which the command must not untrack.
      expect(text).toContain(`  git rm --cached -- ${tracked.join(" ")}`);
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
