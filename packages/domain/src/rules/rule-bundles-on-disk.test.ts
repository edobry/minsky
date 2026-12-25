/**
 * Install and remove the bundles' rules and one guard in a throwaway project,
 * with the real compile, rule selection and hook registration code.
 *
 * Beside the module rather than under tests/integration/, which the pre-push
 * gate does not run. Every path is explicit and inside a temporary folder that
 * is removed afterwards.
 */

/* eslint-disable custom/no-real-fs-in-tests -- the subject is what the real code leaves on disk */
import "reflect-metadata";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
  appendFileSync,
} from "fs";
import { tmpdir } from "os";
import { dirname, join, relative, resolve } from "path";
import { parseFrontMatter } from "../text/front-matter";
import { runMinskyCompile } from "../compile/compile";
import { mergeHookRegistration } from "../setup/hook-provisioning";
import { bundleStatus, RULE_BUNDLES } from "./rule-bundles";
import {
  BEHAVIOR_BUNDLES,
  BEHAVIOR_EXPECTED,
  EXPECTATIONS,
} from "../../../../tests/dev-tooling/behavior-scenarios";

const REPO_ROOT = resolve(import.meta.dir, "../../../..");
const SHIPPED = "minsky-session-workflow";
const DESELECTED = "testing-boundaries";
const EDITED = "testing-standards";
const GUARD = "check-generated-file-edit.ts";
const COLLIDING = `.claude/rules/${SHIPPED}.md`;
const SETTINGS = ".claude/settings.local.json";

let root: string;
let workspace: string;
let installDir: string;

const read = (path: string) => readFileSync(join(workspace, path), "utf-8").toString();
const has = (path: string) => existsSync(join(workspace, path));

function write(path: string, content: string): void {
  mkdirSync(dirname(join(workspace, path)), { recursive: true });
  writeFileSync(join(workspace, path), content);
}

/** Every file in the project, by relative path. */
function snapshot(dir: string = workspace): Record<string, string> {
  const files: Record<string, string> = {};
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) Object.assign(files, snapshot(full));
    else files[relative(workspace, full)] = readFileSync(full, "utf-8").toString();
  }
  return files;
}

const compile = () => runMinskyCompile({ workspacePath: workspace, target: "claude-rules" });

const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

const OTHER_TOOL = {
  matcher: "Bash",
  hooks: [{ type: "command" as const, command: "/opt/other-tool/check.sh", timeout: 5 }],
};

/** Register the generated-file guard, or with `install: false` take it out again. */
function registerGuard(install: boolean): void {
  const ours = {
    matcher: "Edit|Write",
    hooks: [{ type: "command" as const, command: join(installDir, GUARD), timeout: 5 }],
  };
  const merged = mergeHookRegistration(
    JSON.parse(read(SETTINGS)),
    { PreToolUse: install ? [ours] : [] },
    installDir
  );
  write(SETTINGS, json(merged));
}

const FOREIGN: Record<string, string> = {
  "AGENTS.md": "# Our own notes\n",
  ".claude/rules/house-style.md": "# House style\n",
  [COLLIDING]: "# Our own session notes, same file name\n",
  ".claude/settings.json": json({ model: "x", hooks: { PreToolUse: [OTHER_TOOL] } }),
};
const ORIGINAL_LOCAL = json({ permissions: {}, hooks: { PreToolUse: [OTHER_TOOL] } });

const ruleSource = (id: string) =>
  id === SHIPPED ? `packages/domain/src/rules/corpus/${id}.mdc` : `.minsky/rules/${id}.mdc`;
const installed = [...new Set([SHIPPED, ...RULE_BUNDLES.flatMap((b) => [...b.rules])])];

const statusOf = (compiled: Record<string, string>, id: string) => {
  const found = bundleStatus({
    settings: {
      claudeSettings: [".claude/settings.json", SETTINGS].map((path) => JSON.parse(read(path))),
    },
    ruleBodies: Object.fromEntries(
      installed.map((rule) => [
        rule,
        parseFrontMatter(
          readFileSync(join(REPO_ROOT, ruleSource(rule)), "utf-8").toString(),
          ruleSource(rule)
        ).content,
      ])
    ),
    compiled,
  }).find((s) => s.id === id && s.client === "claude");
  if (!found) throw new Error(`no status for ${id}`);
  return found;
};

// A project of its own for every test. One project for the whole file made each test start from
// what the one before it left, and bun runs the tests of a file in a random order (mt#3575).
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "minsky-bundles-"));
  workspace = join(root, "project");
  installDir = join(root, "hooks");
  mkdirSync(installDir, { recursive: true });
  writeFileSync(join(installDir, GUARD), "// guard\n");
  for (const [path, content] of Object.entries(FOREIGN)) write(path, content);
  write(SETTINGS, ORIGINAL_LOCAL);
  for (const id of installed) {
    write(
      `.minsky/rules/${id}.mdc`,
      readFileSync(join(REPO_ROOT, ruleSource(id)), "utf-8").toString()
    );
  }
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** The first install into the fresh project: every test but the first starts from its result. */
async function install() {
  const result = await compile();
  registerGuard(true);
  return result;
}

describe("installing and removing on disk", () => {
  test("installs the rules and the guard, leaving a file of the same name alone", async () => {
    const result = await install();

    expect(has(`.claude/rules/${EDITED}.md`)).toBe(true);
    expect(has(`.claude/rules/${DESELECTED}.md`)).toBe(true);
    expect(read(COLLIDING)).toBe(FOREIGN[COLLIDING] ?? "");
    expect(JSON.stringify(result.skippedForeignOutputs)).toContain(SHIPPED);
    const status = statusOf(snapshot(), "edit-canonical-source");
    expect(status.checks.map((c) => c.state)).toEqual(["partial"]);
  });

  test("a second install changes nothing", async () => {
    await install();
    const before = snapshot();
    await install();
    expect(snapshot()).toEqual(before);
  });

  test("replaces an edited generated file, which is intended: edits belong in the source", async () => {
    await install();
    const output = `.claude/rules/${EDITED}.md`;
    const generated = read(output);
    appendFileSync(join(workspace, output), "\nedited by hand\n");
    await compile();
    expect(read(output)).toBe(generated);
  });

  test("never puts evaluator material in what it wrote", async () => {
    await install();
    const strings: string[] = [];
    JSON.stringify([EXPECTATIONS, BEHAVIOR_BUNDLES, BEHAVIOR_EXPECTED], (_key, value) => {
      if (typeof value === "string" && value.length >= 30) strings.push(value);
      return value;
    });
    expect(strings.length).toBeGreaterThan(5);
    const written = Object.values(snapshot()).join("\n");
    expect(strings.filter((s) => written.includes(s))).toEqual([]);
    expect(Object.keys(snapshot()).filter((p) => p.endsWith("BEHAVIOR.md"))).toEqual([]);
  });

  test("removes what it installed, edited or not, and nothing else", async () => {
    await install();
    appendFileSync(join(workspace, `.claude/rules/${EDITED}.md`), "\nedited by hand\n");
    write(".minsky/config.yaml", `rules:\n  disabled: [${DESELECTED}]\n`);
    for (const id of installed.filter((id) => id !== DESELECTED)) {
      rmSync(join(workspace, `.minsky/rules/${id}.mdc`));
    }
    await compile();
    registerGuard(false);

    const left = snapshot();
    expect(
      Object.keys(left)
        .filter((p) => p.startsWith(".claude/rules/"))
        .sort()
    ).toEqual(
      Object.keys(FOREIGN)
        .filter((p) => p.startsWith(".claude/rules/"))
        .sort()
    );
    for (const [path, content] of Object.entries(FOREIGN)) expect(left[path]).toBe(content);
    expect(left[SETTINGS]).toBe(ORIGINAL_LOCAL);
    // The guard script is still on disk; that does not make it installed.
    expect(existsSync(join(installDir, GUARD))).toBe(true);
    const status = statusOf(left, "edit-canonical-source");
    expect(status.checks.map((c) => c.state)).toEqual(["not installed"]);
  });
});

const TESTS_DIR = join(REPO_ROOT, "tests");
const PRIVATE_MODULE = /behavior-(scenarios|replay|fixture)/;

/** Imports, in product sources, of anything under tests/ or of the evaluator modules. */
function reachesEvaluator(sources: Record<string, string>): string[] {
  const specifier = /(?:\bfrom|\bimport|\brequire)\s*\(?\s*["']([^"'\n]+)["']/g;
  return Object.entries(sources).flatMap(([file, text]) =>
    [...text.matchAll(specifier)]
      .map((match) => match[1] ?? "")
      .filter(
        (spec) =>
          PRIVATE_MODULE.test(spec) ||
          (spec.startsWith(".") && resolve(dirname(file), spec).startsWith(`${TESTS_DIR}/`))
      )
      .map((spec) => `${relative(REPO_ROOT, file)} -> ${spec}`)
  );
}

describe("product code and the evaluator's private material", () => {
  test("no product module imports it", () => {
    const sources = Object.fromEntries(
      ["src", "packages"].flatMap((top) =>
        [...new Bun.Glob("**/*.{ts,tsx}").scanSync({ cwd: join(REPO_ROOT, top) })]
          .filter((f) => !/node_modules|\.test\.|\.spec\.|(^|\/)tests?\//.test(f))
          .map((f) => {
            const file = join(REPO_ROOT, top, f);
            return [file, readFileSync(file, "utf-8").toString()];
          })
      )
    );
    expect(Object.keys(sources).length).toBeGreaterThan(500);
    expect(reachesEvaluator(sources)).toEqual([]);
  });

  test("the search reports an import that would reach it", () => {
    const file = join(REPO_ROOT, "packages/domain/src/rules/planted.ts");
    const planted = `import { x } from "../../../../tests/dev-tooling/behavior-scenarios";`;
    expect(reachesEvaluator({ [file]: planted })).toHaveLength(1);
  });
});
