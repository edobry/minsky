/**
 * `init` in a folder that already holds a rule source the compile cannot read (mt#6318).
 *
 * The rule targets then write no file at all. `init` names its targets itself and does not go
 * through the one compile call, so it has to say what happened by itself: which source, why,
 * that no rule file was written, and what to do.
 */
/* eslint-disable custom/no-real-fs-in-tests -- the subject is what the real init path and the real compile leave on disk for a broken source file; each test has its own mkdtemp folder. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { initializeProject, type InitializeProjectOptions } from "./init";

const BROKEN_RULE = "---\ndescription: [unclosed\n---\n\n# Made-up rule\n";
const RULE_FILE = "made-up-rule.mdc";
const NOT_REACHABLE = "not reachable by Claude Code";
const NO_RULE_FILE = "No rule file was written";

describe("init with a rule source the compile cannot read", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "mt6318-init-"));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function writeBrokenRule(): void {
    mkdirSync(join(root, ".minsky", "rules"), { recursive: true });
    writeFileSync(join(root, ".minsky", "rules", RULE_FILE), BROKEN_RULE);
  }

  function generated(folder: string): string[] {
    return existsSync(join(root, folder)) ? readdirSync(join(root, folder)) : [];
  }

  /** The real init, with the real compile; the developer-local phase is off. */
  async function init(
    client: NonNullable<InitializeProjectOptions["client"]>
  ): Promise<{ warnings: string[] }> {
    const warnings: string[] = [];
    await initializeProject(
      { repoPath: root, client, backend: "minsky", ruleFormat: "minsky", mcp: { enabled: false } },
      undefined,
      { info: () => {}, warn: (message) => warnings.push(message) }
    );
    return { warnings };
  }

  test("under Claude Code: one warning names the source, the reason and what to do", async () => {
    writeBrokenRule();

    const { warnings } = await init("claude-code");

    expect(generated(".claude/rules")).toEqual([]);
    // The healthy rules are not called unreachable: they were not written at all.
    expect(warnings.filter((message) => message.includes(NOT_REACHABLE))).toEqual([]);
    const about = warnings.filter((message) => message.includes('"made-up-rule"'));
    expect(about).toHaveLength(1);
    expect(about[0]).toContain(NO_RULE_FILE);
    expect(about[0]).toContain(join(".minsky", "rules", RULE_FILE));
    expect(about[0]).toContain("minsky compile");
  });

  test("under Codex: a broken source blocks AGENTS.md and reports the repair once", async () => {
    writeBrokenRule();

    const { warnings } = await init("codex");

    expect(existsSync(join(root, "AGENTS.md"))).toBe(false);
    const about = warnings.filter((message) => message.includes(RULE_FILE));
    expect(about).toHaveLength(1);
    expect(about[0]).toContain(NO_RULE_FILE);
    expect(about[0]).toContain("minsky compile");
  });

  test("under Cursor: the same warning", async () => {
    writeBrokenRule();

    const { warnings } = await init("cursor");

    expect(generated(".cursor/rules")).toEqual([]);
    const about = warnings.filter((message) => message.includes('"made-up-rule"'));
    expect(about).toHaveLength(1);
    expect(about[0]).toContain(NO_RULE_FILE);
    expect(about[0]).toContain(join(".minsky", "rules", RULE_FILE));
  });

  test("with sources that can all be read: rule files are written and nothing is said of it", async () => {
    const { warnings } = await init("claude-code");

    expect(generated(".claude/rules").length).toBeGreaterThan(0);
    expect(warnings.join("\n")).not.toContain(NO_RULE_FILE);
  });
});
