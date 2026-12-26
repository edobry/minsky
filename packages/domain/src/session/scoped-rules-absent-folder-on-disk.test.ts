/* eslint-disable custom/no-real-fs-in-tests -- this test is the one that runs the production loader (`defaultScopedRuleLoader`: real `existsSync`, `readdirSync`, the real source-checkout test) against a folder on disk; an injected file system would check the fake again, which `scoped-rules-absent-folder.test.ts` already does. The folder is a made-up checkout under the system's temporary directory and is removed after each test. */
/**
 * Scoped rule delivery through the real loader, in a made-up Minsky-shaped checkout on disk that
 * has a rule source and no generated rules folder (mt#6329). Only the start of the compile is
 * replaced: the stub writes the one file the compile would. The real compile is not run, because
 * it is the checkout's own `src/cli.ts`, which a made-up checkout does not have.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { MONOLITHIC_GENERATED_BANNER } from "../rules/compile/banner-constants";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CompileResult } from "../compile/run-checkout-compile";
import { createMemoryShownStore, createScopedRuleDelivery } from "./scoped-rule-delivery";
import { defaultScopedRuleLoader, findScopedRules, renderScopedRulesSection } from "./scoped-rules";

const CONFIG_FILE = ".minsky/config.yaml";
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
  write(root, CONFIG_FILE, "compile:\n  targets:\n    - claude-rules\n");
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

  const sourceRule = ".minsky/rules/widget.mdc";
  const manualRule = ".claude/rules/manual.md";

  function consumer(): string {
    const parent = mkdtempSync(join(tmpdir(), "scoped-consumer-"));
    made.push(parent);
    const root = join(parent, "project");
    write(
      root,
      sourceRule,
      `---\ndescription: Panel\nglobs: "src/widgets/**"\nalwaysApply: false\n---\n${WIDGET_BODY}\n`
    );
    return root;
  }

  test("only a genuinely absent guide permits fresh-clone discovery", () => {
    const root = consumer();
    write(root, CONFIG_FILE, "compile:\n  targets: [agents.md]\n");
    expect(findScopedRules(root, [WIDGET_FILE])?.rules).toEqual([sourceRule]);
    symlinkSync("missing-guide", join(root, "AGENTS.md"));
    expect(findScopedRules(root, [WIDGET_FILE])?.rules ?? []).toEqual([]);
  });

  test.each(["broken", "malformed", "outside"])(
    "an unreadable selection retains only handwritten rules (%s)",
    (mode) => {
      const root = consumer();
      const generated = GENERATED.replace(WIDGET_BODY, `${MONOLITHIC_GENERATED_BANNER}\nStale`);
      write(root, ".claude/rules/old.md", generated);
      write(root, manualRule, GENERATED);
      if (mode === "malformed") write(root, CONFIG_FILE, "compile: [");
      else {
        const target = join(root, "..", "selection");
        if (mode === "outside")
          write(root, "../selection", "compile:\n  targets: [claude-rules]\n");
        symlinkSync(target, join(root, CONFIG_FILE));
      }
      expect(findScopedRules(root, [WIDGET_FILE])?.rules).toEqual([manualRule]);
    }
  );

  test("a different rule name cannot make a disabled sibling eligible", () => {
    const root = consumer();
    write(root, CONFIG_FILE, "compile:\n  targets: [agents.md]\nrules:\n  disabled: [widget]\n");
    const alias = ".minsky/rules/alias.mdc";
    symlinkSync("widget.mdc", join(root, alias));
    const found = findScopedRules(root, [WIDGET_FILE]);
    expect(found?.rules).toEqual([]);
    expect(found?.unread).toContain(alias);
  });

  test("an external nested guide is reported without losing the other matches", () => {
    const root = consumer();
    write(root, manualRule, GENERATED);
    const outside = join(root, "..", "external-guide");
    const nested = "src/widgets/CLAUDE.md";
    write(root, "../external-guide", "External");
    write(root, "src/CLAUDE.md", "Local");
    mkdirSync(join(root, "src/widgets"));
    symlinkSync(outside, join(root, nested));
    const result = findScopedRules(root, [WIDGET_FILE]);
    expect(result?.claudeMdFiles).toEqual(["src/CLAUDE.md"]);
    expect(result?.rules).toEqual([manualRule]);
    expect(result?.unread).toEqual([nested]);
  });

  test.each(["indexed", "fresh", "claude"])(
    "a bad optional path cannot suppress an independent Codex match (%s)",
    (mode) => {
      const root = consumer();
      write(root, CONFIG_FILE, "compile:\n  targets: [agents.md]\n");
      const modulePath = ".minsky/rules/broken/rule.ts";
      const unread = mode === "claude" ? ".claude/rules/" : modulePath;
      if (mode === "claude") {
        mkdirSync(join(root, ".claude"));
        symlinkSync("unavailable", join(root, ".claude/rules"), "dir");
      } else {
        mkdirSync(join(root, ".minsky/rules/broken"));
        symlinkSync("missing", join(root, modulePath));
        if (mode === "fresh") {
          write(
            root,
            ".minsky/rules/broken.mdc",
            `---\ndescription: Another\nglobs: "src/widgets/**"\n---\nBlocked`
          );
        } else {
          write(
            root,
            "AGENTS.md",
            [
              MONOLITHIC_GENERATED_BANNER,
              "## File-specific rules",
              `- \`${modulePath}\` globs \`["src/widgets/**"]\``,
              `- \`${sourceRule}\``,
              "<!-- End of Minsky file-specific rules -->",
            ].join("\n")
          );
        }
      }
      const found = findScopedRules(root, [WIDGET_FILE]);
      expect(found?.rules).toEqual([sourceRule]);
      expect(found?.unread).toEqual([unread]);
      const result = createScopedRuleDelivery({
        loader: defaultScopedRuleLoader,
        store: createMemoryShownStore(),
        now: () => 9000000,
        disabled: () => false,
      }).deliver({ sessionDir: root, files: [WIDGET_FILE], caller: undefined, mode: "full" });
      expect(result?.rules.map((rule) => rule.content)).toEqual([WIDGET_BODY]);
      expect(result?.note).toContain(unread);
    }
  );

  for (const indexed of [true, false]) {
    test.each(["file", "directory", "inside"])(
      `Codex rule links stay in the workspace (${indexed ? "indexed" : "fresh"}, %s)`,
      (link) => {
        const parent = mkdtempSync(join(tmpdir(), "scoped-links-"));
        made.push(parent);
        const root = join(parent, "project");
        const sourceDir = ".minsky/rules";
        const filename = "widget.mdc";
        const source = join(sourceDir, filename);
        const target = link === "inside" ? join(root, "shared") : join(parent, "project-copy");
        write(
          target,
          filename,
          `---\ndescription: Panel\nglobs: "src/widgets/**"\nalwaysApply: false\n---\n${WIDGET_BODY}\n`
        );
        write(root, CONFIG_FILE, "compile:\n  targets: [agents.md, codex-skills]\n");
        if (indexed) {
          write(
            root,
            "AGENTS.md",
            [
              MONOLITHIC_GENERATED_BANNER,
              "## File-specific rules",
              `- \`${source}\``,
              "<!-- End of Minsky file-specific rules -->",
            ].join("\n")
          );
        }
        if (link === "directory") {
          symlinkSync(target, join(root, sourceDir), "dir");
        } else {
          mkdirSync(join(root, sourceDir));
          symlinkSync(join(target, filename), join(root, source));
        }
        const delivery = createScopedRuleDelivery({
          loader: defaultScopedRuleLoader,
          store: createMemoryShownStore(),
          now: () => 9000000,
          disabled: () => false,
        });
        const result = delivery.deliver({
          sessionDir: root,
          files: [WIDGET_FILE],
          caller: undefined,
          mode: "full",
        });
        expect(result?.rules.map((rule) => rule.content) ?? []).toEqual(
          link === "inside" ? [WIDGET_BODY] : []
        );
        if (link !== "inside") expect(JSON.stringify(result ?? {})).not.toContain(WIDGET_BODY);
      }
    );
  }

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
