/* eslint-disable custom/no-real-fs-in-tests -- this test is the one that runs the production loader (`defaultScopedRuleLoader`: real `existsSync`, `readdirSync`, the real source-checkout test) against a folder on disk; an injected file system would check the fake again, which `scoped-rules-absent-folder.test.ts` already does. The folder is a made-up checkout under the system's temporary directory and is removed after each test. */
/**
 * Scoped rule delivery through the real loader, in a made-up Minsky-shaped checkout on disk that
 * has a rule source and no generated rules folder (mt#6329). Only the start of the compile is
 * replaced: the stub writes the one file the compile would. The real compile is not run, because
 * it is the checkout's own `src/cli.ts`, which a made-up checkout does not have.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CompileResult } from "../compile/run-checkout-compile";
import { createMemoryShownStore, createScopedRuleDelivery } from "./scoped-rule-delivery";
import { defaultScopedRuleLoader, renderScopedRulesSection } from "./scoped-rules";

const WIDGET_FILE = "src/widgets/panel.ts";
const WIDGET_BODY = "# Widget layout\n\nA made-up rule: keep a panel under forty lines.";
const GENERATED = `---\npaths: ['src/widgets/**']\n---\n${WIDGET_BODY}\n`;

const made: string[] = [];

function write(root: string, relativePath: string, text: string): void {
  const path = join(root, relativePath);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
}

/** A folder that passes the source-checkout test and has one rule source, nothing generated. */
function madeUpCheckout(): string {
  const root = mkdtempSync(join(tmpdir(), "minsky-scoped-rules-"));
  made.push(root);
  write(root, "src/cli.ts", "");
  write(root, "package.json", JSON.stringify({ name: "@edobry/minsky" }));
  write(root, ".minsky/config.yaml", "compile:\n  targets:\n    - claude-rules\n");
  write(root, ".minsky/rules/widget-layout.mdc", `---\nglobs: ['src/widgets/**']\n---\n`);
  return root;
}

afterEach(() => {
  for (const root of made.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("scoped rules in a checkout on disk without the generated rules folder", () => {
  test("the real loader finds no folder, the read says so, and the rule comes once the folder is written", async () => {
    const root = madeUpCheckout();
    expect(defaultScopedRuleLoader.listRuleFiles(root)).toBeNull();
    expect(defaultScopedRuleLoader.rulesAreGenerated?.(root)).toBe(true);

    const started: string[] = [];
    const delivery = createScopedRuleDelivery({
      loader: defaultScopedRuleLoader,
      store: createMemoryShownStore(),
      now: () => 9_000_000,
      disabled: () => false,
      generateRules: async (sessionDir): Promise<CompileResult> => {
        started.push(sessionDir);
        write(sessionDir, ".claude/rules/widget-layout.md", GENERATED);
        return { ok: true, detail: "" };
      },
    });
    const read = () =>
      delivery.deliver({ sessionDir: root, files: [WIDGET_FILE], caller: undefined, mode: "full" });

    const first = read();
    expect(first?.rules).toEqual([]);
    expect(first?.note).toContain("could not be loaded: .claude/rules/ is not in this workspace");
    expect(started).toEqual([root]);

    for (let turn = 0; turn < 10; turn++) await Promise.resolve();

    const second = read();
    expect(second?.rules.map((rule) => rule.name)).toEqual(["widget-layout"]);
    expect(second?.rules[0]?.content).toBe(WIDGET_BODY);
    expect(started).toHaveLength(1);
  });

  test("the worker's prompt says the rules could not be listed", () => {
    const root = madeUpCheckout();
    expect(renderScopedRulesSection(root, [WIDGET_FILE], false)).toContain(
      "could not be listed: `.claude/rules/` is not in this workspace"
    );
  });

  test("a folder that is no Minsky checkout gets nothing and starts nothing", () => {
    const root = mkdtempSync(join(tmpdir(), "minsky-scoped-rules-"));
    made.push(root);
    write(root, ".minsky/rules/widget-layout.mdc", "");
    let started = 0;
    const delivery = createScopedRuleDelivery({
      loader: defaultScopedRuleLoader,
      store: createMemoryShownStore(),
      now: () => 9_000_000,
      disabled: () => false,
      generateRules: async () => {
        started++;
        return { ok: true, detail: "" };
      },
    });

    expect(
      delivery.deliver({ sessionDir: root, files: [WIDGET_FILE], caller: undefined, mode: "full" })
    ).toBeNull();
    expect(started).toBe(0);
    expect(renderScopedRulesSection(root, [WIDGET_FILE], false)).toBe("");
  });
});
