/* eslint-disable custom/no-real-fs-in-tests -- the subject is what each script does in a real tree without the generated folders */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  copyFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { dirname, join, resolve } from "path";

const REPO = resolve(import.meta.dir, "..");
const LIMIT_MS = 30_000;
const COMMAND = "bun run src/cli.ts compile";
const LISTING = "skill-listing-budget.ts";
const MEASURE = "measure-ka-rung2-nomination.ts";
const SAMPLE_SKILL = ".claude/skills/sample/SKILL.md";

/** One made-up calibration record that loaded the made-up skill. */
const RECORD = JSON.stringify({ loadedSkills: ["sample"], matchedTextExcerpt: "made up" });

/** A compile that fails, so that no test depends on what the real one writes. */
const FAILURE = "made-up compile failure";
const COMPILE_FAILS = `console.error("${FAILURE}"); process.exit(3);`;

/** A compile that writes one made-up skill. */
const COMPILE_WRITES_A_SKILL = `
  import { mkdirSync, writeFileSync } from "fs";
  mkdirSync(".claude/skills/sample", { recursive: true });
  writeFileSync(".claude/skills/sample/SKILL.md", "---\\nname: sample\\ndescription: made up\\n---\\n");
`;

let root: string;
let home: string;

/**
 * A checkout with no generated folder: the script under test, the helper, links to the packages
 * it imports, and a made-up command line in place of the real compile.
 */
function checkout(script: string, compile: string): void {
  mkdirSync(join(root, "scripts", "lib"), { recursive: true });
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src", "cli.ts"), compile);
  copyFileSync(join(REPO, "scripts", script), join(root, "scripts", script));
  cpSync(
    join(REPO, "scripts", "lib", "ensure-generated.ts"),
    join(root, "scripts", "lib", "ensure-generated.ts")
  );
  for (const linked of ["packages", "node_modules", "tsconfig.json", "package.json"]) {
    symlinkSync(join(REPO, linked), join(root, linked));
  }
  // The hook sources are the real ones, which scripts import. The skill and the agent are made up,
  // so that the outputs asked for are known.
  write(".minsky/skills/sample/SKILL.md", "made up");
  write(".minsky/agents/sample/agent.ts", "// made up");
  symlinkSync(join(REPO, ".minsky", "hooks"), join(root, ".minsky", "hooks"));
}

function write(path: string, text: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

/** What a checkout holds without a compile: a skill that is committed as it is. */
function vendoredSkillOnly(): void {
  write(".claude/skills/vendored/SKILL.md", "---\nname: vendored\ndescription: made up\n---\n");
}

/** Runs the copy with a home of its own, so that nothing of the operator's is read. */
function run(script: string, args: string[] = []): { exit: number | null; output: string } {
  const ran = Bun.spawnSync([process.execPath, join(root, "scripts", script), ...args], {
    cwd: root,
    env: { PATH: process.env.PATH ?? "", HOME: home, CLAUDE_CONFIG_DIR: join(home, "claude") },
    timeout: LIMIT_MS,
  });
  return { exit: ran.exitCode, output: `${ran.stdout}${ran.stderr}` };
}

function expectNamed(exit: number | null, output: string, path: string): void {
  expect(exit).not.toBe(0);
  expect(output).toContain(`Generated files are absent or empty: ${path}.`);
  expect(output).toContain(COMMAND);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "no-generated-"));
  home = mkdtempSync(join(tmpdir(), "no-generated-home-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

describe("a script that generates first, in a checkout without the generated folders", () => {
  test.each([
    [LISTING, SAMPLE_SKILL],
    ["verify-knowledge-acquisition-detector.ts", ".claude/skills/engineering-writing/SKILL.md"],
    ["verify-ready-chain-walk-hook.ts", ".claude/hooks/drive-ready-to-implementation.ts"],
    ["smoke-skill-staleness-hook.ts", ".claude/hooks/skill-staleness-detector.ts"],
  ])("%s fails with the file and the command when the compile fails", (script, path) => {
    checkout(script, COMPILE_FAILS);
    const { exit, output } = run(script);
    expectNamed(exit, output, path);
    expect(output).toContain(FAILURE);
  });

  // These reach a database, or a file of the operator's, when they get further. The folder is
  // asked for first, so here they stop before either.
  test.each([
    ["replay-retrospective-trigger-corpus.ts", ["--probe"], "retrospective-trigger-scanner"],
    ["replay-stale-state-assertion-gate.ts", [], "turn-end-stale-state-assertion-scan"],
    ["verify-conversation-pid-mapping.ts", [], "session-start"],
    ["verify-pr-author-link.ts", ["--e2e"], "stamp-pr-author-link"],
    ["verify-session-creator-link.ts", ["--e2e"], "stamp-session-creator-link"],
    ["verify-unasked-direction-scan-lookup.ts", ["--e2e"], "post-merge-unasked-direction-scan"],
  ])("%s fails with the hook and the command when the compile fails", (script, args, hook) => {
    checkout(script, COMPILE_FAILS);
    mkdirSync(join(root, "src", "utils"), { recursive: true });
    symlinkSync(
      join(REPO, "src", "utils", "safe-truncate.ts"),
      join(root, "src", "utils", "safe-truncate.ts")
    );
    const { exit, output } = run(script, args);
    expectNamed(exit, output, `.claude/hooks/${hook}.ts`);
    expect(output).toContain(FAILURE);
  });

  test("the skill listing check does not pass on the vendored skills alone", () => {
    checkout(LISTING, COMPILE_FAILS);
    vendoredSkillOnly();
    const { exit, output } = run(LISTING, ["--check"]);
    expectNamed(exit, output, SAMPLE_SKILL);
    expect(output).not.toContain("OK:");
  });

  test("the native smoke check stops at vendored skills and no hooks", () => {
    checkout("lib/native-skill-check.ts", COMPILE_FAILS);
    cpSync(
      join(REPO, "scripts", "lib", "native-distribution-smoke.ts"),
      join(root, "scripts", "lib", "native-distribution-smoke.ts")
    );
    write(
      "scripts/run-smoke.ts",
      `import { verifyNativeAssets } from "./lib/native-distribution-smoke";
       await verifyNativeAssets("no-executable", ${JSON.stringify(root)}, {});`
    );
    vendoredSkillOnly();
    const { exit, output } = run("run-smoke.ts");
    expect(exit).not.toBe(0);
    expect(output).toContain("Generated files are absent or empty: .claude/hooks/");
    expect(output).toContain(SAMPLE_SKILL);
    expect(output).toContain(FAILURE);
  });

  test("the skill listing report compiles, then counts what was written", () => {
    checkout(LISTING, COMPILE_WRITES_A_SKILL);
    const { exit, output } = run(LISTING);
    expect(output).toContain("Skills: 1\n");
    expect(exit).toBe(0);
  });
});

describe("a script that only reads, in a checkout without the generated folders", () => {
  test("the usage report asks for the agent files, not for a folder with any file", () => {
    checkout("report-transcript-usage.ts", COMPILE_FAILS);
    write(".claude/agents/hand-written.md", "made up");
    const { exit, output } = run("report-transcript-usage.ts");
    expectNamed(exit, output, ".claude/agents/sample.md");
    expect(output).not.toContain(FAILURE);
  });

  test("the measurement does not pass over a record whose skill is not generated", () => {
    checkout(MEASURE, COMPILE_FAILS);
    vendoredSkillOnly();
    write("log.jsonl", RECORD);
    const { exit, output } = run(MEASURE, ["--log", join(root, "log.jsonl")]);
    expect(exit).not.toBe(0);
    expect(output).toContain(`Generated files are absent or empty: `);
    expect(output).toContain(SAMPLE_SKILL);
    expect(output).toContain(COMMAND);
    expect(output).not.toContain(FAILURE);
  });

  test("the measurement does not recommend a compile for another skill root", () => {
    checkout(MEASURE, COMPILE_FAILS);
    write("log.jsonl", RECORD);
    write("elsewhere/vendored/SKILL.md", "made up");
    const args = ["--log", join(root, "log.jsonl"), "--skill-root", join(root, "elsewhere")];
    const { exit, output } = run(MEASURE, args);
    expect(exit).not.toBe(0);
    expect(output).toContain("lacks skills the records loaded");
    expect(output).not.toContain(COMMAND);
  });
});
