/**
 * `compile.targets`: the project's declared list of what a bare compile writes (mt#6290).
 */
/* eslint-disable custom/no-real-fs-in-tests -- the targets load definition modules from disk, so they cannot run over an in-memory fs; a per-test mkdtemp keeps the rule's fixed-path race from applying. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "fs";
import realFs from "fs/promises";
import { tmpdir } from "os";
import { dirname, join, relative } from "path";
import { probeMinskyCompileTargets, runMinskyCompile } from "./compile";
import { createMinskyCompileService } from "./compile-service";
import { COMPILE_TARGET_ORDER } from "./declared-targets";
import { readShortTextSetting } from "./short-text";
import { loadShortTextScopes } from "./short-text-scopes";
import { configurationSchema } from "../configuration/schemas";
import { PROJECT_CHECKS, runProjectDoctorChecks } from "../doctor/project-checks";

const REPO = join(import.meta.dir, "..", "..", "..", "..");
const CONFIG = ".minsky/config.yaml";

const REPO_TARGETS = [
  "claude-skills",
  "codex-skills",
  "cursor-rules-ts",
  "claude.md",
  "agents.md",
  "claude-rules",
  "claude-agents",
  "claude-hooks",
  "cursor-hooks",
  "codex-hooks",
  "codex-agents",
  "antigravity-rules",
  "antigravity-hooks",
];

const rule = (name: string, frontmatter: string) =>
  `---\ndescription: ${name}\n${frontmatter}\n---\n\n# ${name}\n\nBody of ${name}.\n`;

const declare = (targets: unknown) => `compile:\n  targets: ${JSON.stringify(targets)}\n`;

let root: string;

function write(path: string, text: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

const read = (path: string) => String(readFileSync(join(root, path)));

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "mt6290-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("a project with only rule sources", () => {
  beforeEach(() => {
    write(".minsky/rules/always.mdc", rule("always", "alwaysApply: true"));
    write(".minsky/rules/scoped.mdc", rule("scoped", 'globs: ["**/*.ts"]\nalwaysApply: false'));
  });

  test("writes a declared output that does not exist yet", async () => {
    write(CONFIG, declare(["claude.md"]));

    await runMinskyCompile({ workspacePath: root });

    expect(read("CLAUDE.md")).toContain("Body of always.");
    expect(existsSync(join(root, ".claude/rules"))).toBe(false);
  });

  test("compiles claude.md before claude-rules, whatever order the list has", async () => {
    write(CONFIG, declare(["claude-rules", "claude.md"]));

    const result = await runMinskyCompile({ workspacePath: root });

    expect(result.targets?.map((t) => t.target)).toEqual(["claude.md", "claude-rules"]);
    expect(readdirSync(join(root, ".claude/rules"))).toEqual(["scoped.md"]);
  });

  test("claude-rules without claude.md carries the always-apply rules itself", async () => {
    write(CONFIG, declare(["claude-rules"]));

    await runMinskyCompile({ workspacePath: root });

    expect(readdirSync(join(root, ".claude/rules")).sort()).toEqual(["always.md", "scoped.md"]);
    expect(existsSync(join(root, "CLAUDE.md"))).toBe(false);
  });

  test("refuses claude-rules without claude.md beside a generated CLAUDE.md", async () => {
    write(CONFIG, declare(["claude.md"]));
    await runMinskyCompile({ workspacePath: root });
    write(CONFIG, declare(["claude-rules"]));

    await expect(runMinskyCompile({ workspacePath: root })).rejects.toThrow(
      "claude-rules but not claude.md"
    );
    expect(existsSync(join(root, ".claude/rules"))).toBe(false);
  });

  test("a leftover CLAUDE.md does not change what claude-rules writes", async () => {
    write(CONFIG, declare(["claude.md"]));
    await runMinskyCompile({ workspacePath: root });
    write(CONFIG, declare(["claude-rules"]));

    await runMinskyCompile({ workspacePath: root, target: "claude-rules" });

    expect(readdirSync(join(root, ".claude/rules")).sort()).toEqual(["always.md", "scoped.md"]);
  });

  test("refuses a config file that cannot be parsed, and names it", async () => {
    write(CONFIG, "compile:\n  targets: [claude.md\n");

    await expect(runMinskyCompile({ workspacePath: root })).rejects.toThrow(
      ".minsky/config.yaml could not be parsed"
    );
    expect(existsSync(join(root, ".claude"))).toBe(false);
  });

  test("refuses a config file that cannot be read, and names it", async () => {
    // A folder where the file belongs: the read fails, and not because nothing is there.
    mkdirSync(join(root, CONFIG));

    await expect(runMinskyCompile({ workspacePath: root })).rejects.toThrow(
      ".minsky/config.yaml could not be read"
    );
  });

  test("leaves a hand-written CLAUDE.md alone even when claude.md is declared", async () => {
    write(CONFIG, declare(["claude.md"]));
    write("CLAUDE.md", "# Mine\n");

    const result = await runMinskyCompile({ workspacePath: root });

    expect(read("CLAUDE.md")).toBe("# Mine\n");
    expect(result.skippedForeignOutputs?.map((s) => s.path)).toEqual([join(root, "CLAUDE.md")]);
    // Nothing undeclared is compiled in its place.
    expect(result.definitionsIncluded).toEqual([]);
    expect(existsSync(join(root, ".claude"))).toBe(false);
  });

  test("without the key, selects by what is there and keeps a hand-written CLAUDE.md", async () => {
    write("CLAUDE.md", "# Mine\n");

    await runMinskyCompile({ workspacePath: root });

    expect(await probeMinskyCompileTargets(root, fsDeps())).toEqual([
      "cursor-rules-ts",
      "agents.md",
      "claude-rules",
    ]);
    expect(read("CLAUDE.md")).toBe("# Mine\n");
    expect(existsSync(join(root, ".codex"))).toBe(false);
  });

  test("refuses a name that is not a compile target, and names it", async () => {
    write(CONFIG, declare(["claude.md", "claude-rulez"]));

    await expect(runMinskyCompile({ workspacePath: root })).rejects.toThrow('"claude-rulez"');
    expect(existsSync(join(root, "CLAUDE.md"))).toBe(false);
  });

  test("refuses a declared target that has no sources, and names it", async () => {
    write(CONFIG, declare(["claude-agents"]));

    await expect(runMinskyCompile({ workspacePath: root })).rejects.toThrow(
      "claude-agents (no .minsky/agents)"
    );
  });

  test.each([[[]], ["claude.md"], [[1]]])("refuses %p as a list", async (value) => {
    write(CONFIG, declare(value));

    await expect(runMinskyCompile({ workspacePath: root })).rejects.toThrow("compile.targets");
  });

  test("the compile check calls a missing declared output stale", async () => {
    write(CONFIG, declare(["claude.md", "claude-rules"]));

    const result = await runMinskyCompile({ workspacePath: root, check: true });

    expect(result.targets?.map((t) => [t.target, t.stale])).toEqual([
      ["claude.md", true],
      ["claude-rules", true],
    ]);
  });
});

test("the doctor reports a declared output that is missing", async () => {
  write(".minsky/rules/always.mdc", rule("always", "alwaysApply: true"));
  write(CONFIG, declare(["claude.md"]));

  const diagnostics = await runProjectDoctorChecks(
    { workspacePath: root, config: {} },
    {
      resolveCallerHarness: () => "claude-code",
      readOriginUrl: () => null,
      appCoverage: async () => [],
      tokenRepoAccess: async (repo) => ({ state: "push" as const, repo }),
    }
  );

  const compiled = diagnostics.find((d) => d.check === PROJECT_CHECKS.compiled);
  expect(compiled?.status).toBe("error");
  expect(compiled?.message).toContain("stale or missing: claude.md");
});

function fsDeps() {
  return realFs as unknown as Parameters<typeof probeMinskyCompileTargets>[1];
}

test("the order list names every registered target", () => {
  expect([...COMPILE_TARGET_ORDER].sort()).toEqual(
    createMinskyCompileService().getAvailableTargets().sort()
  );
});

test("the configuration schema knows the key", () => {
  const parsed = configurationSchema.parse({ compile: { targets: ["claude.md"] } });

  expect(parsed.compile).toEqual({ targets: ["claude.md"] });
  expect(configurationSchema.safeParse({ compile: { target: [] } }).success).toBe(false);
});

test("embedded Grok adapter text matches the runnable adapter source", () => {
  const source = readFileSync(
    join(REPO, "packages/domain/src/compile/grok-hook-adapter.ts"),
    "utf8"
  );
  const embedded = readFileSync(
    join(REPO, "packages/domain/src/compile/grok-hook-adapter.txt"),
    "utf8"
  );
  // Updating expectation: the embeddable copy omits the shebang so the compile import walk can parse it.
  expect(embedded).toBe(source.replace(/^#!\/usr\/bin\/env bun\n/, ""));
});

describe("this repository, with its generated outputs removed", () => {
  const CURSOR_HOOK_LIST = ".cursor/hooks.json";
  const CURSOR_HOOK_DIR = ".cursor/hooks";
  const CURSOR_HOOK_ADAPTER = ".cursor/hooks/grok-hook-adapter.ts";
  const CURSOR_HOOK_WITHHELD = ".cursor/hooks.withheld.md";
  const TRACKED_OUTPUT_ROOTS = [
    ".claude/skills",
    ".claude/hooks",
    ".codex",
    CURSOR_HOOK_LIST,
    CURSOR_HOOK_DIR,
    CURSOR_HOOK_WITHHELD,
  ];
  const UNTRACKED_OUTPUT_ROOTS = [
    "CLAUDE.md",
    "AGENTS.md",
    ".claude/rules",
    ".cursor/rules",
    ".claude/agents",
  ];
  const OUTPUT_ROOTS = [...UNTRACKED_OUTPUT_ROOTS, ...TRACKED_OUTPUT_ROOTS];
  /** Under an output root, and written by no compile. */
  // Updating expectation per mt#4514: the two reference files under
  // `.claude/skills/{analyze-adjacent-product,marketing-site-design}/references/`
  // now compile from `.minsky/skills/` and are no longer excluded here.
  const NOT_COMPILED = [".claude/settings.json", ".cursor/mcp.json", ".cursor/rules/README.md"];

  const source = ".minsky/hooks/example.ts";
  const claudeHook = ".claude/hooks/example.ts";
  const codexHook = ".codex/hooks/example.ts";

  test("accepts a complete new hook for comparison and ignores its test file", () => {
    const files = new Set([source, claudeHook, codexHook, ".minsky/hooks/example.test.ts"]);
    expect(unstagedHookOutputs(files)).toEqual([claudeHook, codexHook]);
    expect(unstagedHookOutputs(new Set())).toEqual([]);
  });

  test.each(
    [
      [source],
      [claudeHook],
      [codexHook],
      [source, claudeHook],
      [source, codexHook],
      [claudeHook, codexHook],
    ].map((files) => ({ files }))
  )("rejects a partially staged or missing hook set %j", ({ files }) => {
    expect(() => unstagedHookOutputs(new Set(files))).toThrow("Incomplete hook set for example.ts");
  });

  // copySources sees new hooks too. Compare both generated copies before staging only
  // when the source and both copies are untracked. Check all three directions because
  // tracked() alone would accept staged outputs whose source had never been staged.
  function unstagedHookOutputs(files: ReadonlySet<string>): string[] {
    const names = new Set<string>();
    for (const file of files) {
      const name = /^\.(?:minsky|claude|codex)\/hooks\/([^/]+\.ts)$/.exec(file)?.[1];
      if (name && !name.endsWith(".test.ts")) names.add(name);
    }
    const outputs: string[] = [];
    for (const name of names) {
      const copies = [`.claude/hooks/${name}`, `.codex/hooks/${name}`];
      const missing = [`.minsky/hooks/${name}`, ...copies].filter((file) => !files.has(file));
      if (missing.length) {
        throw new Error(
          `Incomplete hook set for ${name}. Missing or staged: ${missing.join(", ")}`
        );
      }
      outputs.push(...copies);
    }
    return outputs;
  }

  // copySources includes new skills before staging. Count a new output only while both
  // halves are untracked. Staging a source alone must still fail, as must stale content.
  function unstagedOutputs(): string[] {
    const files = new Set(
      execFileSync(
        "git",
        [
          "ls-files",
          "-z",
          "--others",
          "--exclude-standard",
          "--",
          ".minsky/skills",
          ".claude/skills",
          ".minsky/hooks",
          ".claude/hooks",
          ".codex/hooks",
          CURSOR_HOOK_LIST,
          CURSOR_HOOK_DIR,
          CURSOR_HOOK_WITHHELD,
        ],
        { cwd: REPO, encoding: "utf-8" }
      ).split("\0")
    );
    const pairs: string[] = [];
    for (const file of files) {
      const name = /^\.minsky\/skills\/([^/]+)\/(?:SKILL\.md|skill\.ts|content\.md)$/.exec(
        file
      )?.[1];
      if (!name) continue;
      const output = `.claude/skills/${name}/SKILL.md`;
      if (files.has(output)) pairs.push(output);
    }
    const cursorOutputs = [CURSOR_HOOK_LIST, CURSOR_HOOK_ADAPTER, CURSOR_HOOK_WITHHELD].filter(
      (file) => files.has(file)
    );
    return [...pairs, ...unstagedHookOutputs(files), ...cursorOutputs];
  }

  // Updating expectation per mt#4514: all 62 skills (including the 14 vendored
  // skills) now have `.minsky/skills/<name>/` sources, so no `.claude/skills/`
  // exemption filter is needed here.
  const tracked = (roots = TRACKED_OUTPUT_ROOTS) =>
    execFileSync("git", ["ls-files", "-z", "--", ...roots], {
      cwd: REPO,
      encoding: "utf-8",
    })
      .split("\0")
      .filter(Boolean)
      .filter((file) => !NOT_COMPILED.includes(file))
      .sort();

  /**
   * The scoped files `compile.shortText` adds: nothing while it is off. Those on disk count beside
   * the tracked ones, so that the check holds on the change that turns the setting on, before the
   * files are staged. One that is not on disk is not listed, so a checkout without it still fails.
   */
  async function scopedOutputs(): Promise<string[]> {
    if (!(await readShortTextSetting(REPO, fsDeps()))) return [];
    return Object.keys(await loadShortTextScopes(REPO, fsDeps()))
      .map((id) => `.claude/rules/${id}.md`)
      .filter((file) => existsSync(join(REPO, file)));
  }

  const written = (roots = OUTPUT_ROOTS) =>
    roots
      .flatMap((entry) => {
        if (entry.endsWith(".md") || entry.endsWith(".json")) {
          return existsSync(join(root, entry)) ? [entry] : [];
        }
        if (!existsSync(join(root, entry))) return [];
        return readdirSync(join(root, entry), { recursive: true, withFileTypes: true })
          .filter((item) => item.isFile())
          .map((item) => relative(root, join(item.parentPath, item.name)));
      })
      .filter((file) => !NOT_COMPILED.includes(file))
      .sort();

  function copySources(): void {
    cpSync(join(REPO, ".minsky"), join(root, ".minsky"), { recursive: true });
    mkdirSync(join(root, ".claude"));
    cpSync(join(REPO, ".claude", "settings.json"), join(root, ".claude", "settings.json"));
    // cursor-hooks emits supervisor-mail entries only when this script exists.
    const mailDeliver = join("scripts", "supervisor-handover", "grok-mail", "deliver.sh");
    if (existsSync(join(REPO, mailDeliver))) {
      mkdirSync(join(root, "scripts", "supervisor-handover", "grok-mail"), { recursive: true });
      cpSync(join(REPO, mailDeliver), join(root, mailDeliver));
    }
    // Definition modules import from these.
    for (const dir of ["packages", "src", "node_modules"]) {
      symlinkSync(join(REPO, dir), join(root, dir));
    }
  }

  test("a bare compile writes the same files with the same content", async () => {
    copySources();

    await runMinskyCompile({ workspacePath: root });

    // Still-tracked output trees (.claude/skills, .claude/hooks, .codex) must match git index.
    const expectedTracked = [...new Set([...tracked(), ...unstagedOutputs()])].sort();
    expect(written(TRACKED_OUTPUT_ROOTS)).toEqual(expectedTracked);
    const differentTracked = expectedTracked.filter(
      (file) => read(file) !== String(readFileSync(join(REPO, file)))
    );
    expect(differentTracked).toEqual([]);

    // Rules and agent outputs are untracked/gitignored (mt#7032): verify none are git-tracked,
    // verify the clean temp compile writes the expected trees and matches REPO disk outputs
    // byte-for-byte, and verify `--check` passes cleanly on the fresh compile.
    expect(tracked(UNTRACKED_OUTPUT_ROOTS)).toEqual([]);
    const untrackedWritten = written(UNTRACKED_OUTPUT_ROOTS);
    expect(untrackedWritten).toContain("CLAUDE.md");
    expect(untrackedWritten).toContain("AGENTS.md");
    for (const expectedScoped of await scopedOutputs()) {
      expect(untrackedWritten).toContain(expectedScoped);
    }
    const differentUntracked = untrackedWritten.filter(
      (file) =>
        !existsSync(join(REPO, file)) || read(file) !== String(readFileSync(join(REPO, file)))
    );
    expect(differentUntracked).toEqual([]);
    for (const target of [
      "cursor-rules-ts",
      "claude.md",
      "agents.md",
      "claude-rules",
      "claude-agents",
    ]) {
      const targetCheck = await runMinskyCompile({ workspacePath: root, target, check: true });
      expect({ target, stale: targetCheck.stale }).toEqual({ target, stale: false });
    }

    // Codex outputs are ignored. Compare the clean build with the verified Claude skills,
    // including references, without depending on the developer's installed skills.
    const claude = ".claude/skills/";
    const codex = ".agents/skills/";
    const skills = expectedTracked.filter((file) => file.startsWith(claude));
    const codexPath = (file: string) => file.replace(claude, codex);
    expect(skills.length).toBeGreaterThan(0);
    expect(written([codex])).toEqual(skills.map(codexPath));
    expect(skills.filter((file) => read(file) !== read(codexPath(file)))).toEqual([]);
    const check = await runMinskyCompile({
      workspacePath: root,
      target: "codex-skills",
      check: true,
    });
    expect(check.stale).toBe(false);
  }, 60_000);

  test("declares both skills targets alongside the other repository outputs", async () => {
    expect(await probeMinskyCompileTargets(REPO, fsDeps())).toEqual(REPO_TARGETS);
  });

  test("without the key, the same copy selects what presence selects", async () => {
    copySources();
    rmSync(join(root, CONFIG));

    expect(await probeMinskyCompileTargets(root, fsDeps())).toEqual([
      "claude-skills",
      "cursor-rules-ts",
      "agents.md",
      "claude-rules",
      "claude-agents",
      "claude-hooks",
      "cursor-hooks",
    ]);
  });
});
