// mt#5891: a skill or a rule that names a repository file, or a Minsky tool, must name one
// that exists. Agents follow these texts step by step, so a moved path sends them nowhere.
//
// A placeholder (`<x>`, `[x]`, `{x}`, NNNN) is read as `*` and must match at least one file.
// Limits: a path is read only under the folders in PATH_REF, and one with `…`, `...`, `$` or a
// list in braces is skipped; a bare folder that code has left is caught only if it is listed in
// LEFT_FOLDERS; bare tool names are read only when backticked.

/* eslint-disable custom/no-real-fs-in-tests -- the assertions are ABOUT the real rule and
   skill sources and the real tree; a fake filesystem would only check the fixture. */

import { describe, test, expect } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { KNOWN_UNCLASSIFIED, MCP_COMMAND_EFFECTS } from "@minsky/shared/tool-effect";
import { VENDORED_SKILL_MARKER } from "../../packages/domain/src/compile/skill-listing-budget";
import { scanCommandIds } from "../../src/utils/test-utils/command-source-scan";

const ROOT = join(import.meta.dir, "../..");
const SCANNED = [".minsky/rules", ".minsky/skills"];

// The registered tool surface, from three sources because none is complete alone: the tool-effect
// table (some ids are constants the source scan cannot read), `id:` in the command sources, and
// `name:` for tools registered directly on the MCP surface. CLI-only commands are in none.
const mcpNames = (dir: string): string[] =>
  sourceFiles(dir).flatMap((path) =>
    [...String(readFileSync(path, "utf8")).matchAll(/^\s*name:\s*["'`]([a-z][\w.-]*)["'`],/gm)].map(
      (match) => match[1] as string
    )
  );
const TOOL_IDS = [
  ...Object.keys(MCP_COMMAND_EFFECTS),
  ...KNOWN_UNCLASSIFIED,
  ...scanCommandIds(),
  ...mcpNames(join(ROOT, "src/adapters/mcp")),
];
const TOOLS = new Set(TOOL_IDS.map((id) => id.replace(/\./g, "_")));
const NAMESPACES = new Set(TOOL_IDS.filter((id) => id.includes(".")).map((id) => id.split(".")[0]));

const PATH_REF =
  /(?<![\w/.~-])(?:src|packages|services|scripts|docs|tests|infra|contract|\.github|\.claude|\.minsky)\/[\w./@<>[\]{}*$…-]*/g;
/** Not checkable: the reference is cut short or depends on a variable. */
const UNCHECKABLE = /[$…]|\.\.\.|\{[^}]*$/;
/** `<id>`, `[module]`, `{svc}`, NNNN and YYYY each stand for some name. */
const PLACEHOLDERS = /<[^<>/]*>|\[[^[\]/]*\]|\{[^{},/]*\}|N{3,}|Y{4}/g;
/** Folders that still exist but no longer hold the code they used to. */
const LEFT_FOLDERS = new Set(["src/domain"]);
const MCP_REF = /mcp__minsky__([\w.-]*)/g;
/** A backticked bare name such as `tasks_search`. */
const BARE_TOOL_REF = /`([a-z]+)([_.])([a-z0-9_.-]+)(?=\\?[`(])/g;

const EXAMPLE = "an example file name";

/** Names that are meant not to resolve, each with its reason. */
export const ALLOWED: Record<string, string> = {
  session_id: "a harness field name",
  "context_window.used_percentage": "a status line field name",
  pr_url: "a result field name",
  "pr_watch.no_session_id": "a log event name",
  asks_wait_for_response: "the Codex spelling of the tool, given beside the real name",
  tasks_embeddings: "a database table",
  reviewer_webhook_events: "a database table",
  "docs/research/<topic>.md": "where research notes go; only fixtures are there today",
  ".minsky/sessions/<id>/handoff.md": "written at run time, not committed",
  ".minsky/<name>-calibration.jsonl": "written at run time, not committed",
  "tasks_embeddings.status": "a database column",
  "docs/gate": "prose: the gap between docs and gate",
  ".minsky/tasks.json": "a file a user's project may have",
  "packages/domain/src/tasks/commands/query-commands.test.ts": EXAMPLE,
  "packages/domain/src/tasks/commands/mutation-commands.test.ts": EXAMPLE,
  "packages/domain/src/new-feature.test.ts": EXAMPLE,
  "packages/domain/src/foo.ts": EXAMPLE,
  "src/adapters/bar.ts": EXAMPLE,
  "tests/[feature]-integration.test.ts": "a naming pattern that no file uses today",
};

export function findBrokenReferences(
  file: string,
  text: string,
  exists: (path: string) => boolean
): string[] {
  const broken: string[] = [];
  text.split("\n").forEach((line, index) => {
    const report = (kind: string, ref: string) => {
      if (!(ref in ALLOWED)) broken.push(`${file}:${index + 1} ${kind} ${ref}`);
    };
    for (const match of line.matchAll(PATH_REF)) {
      // Trailing punctuation and markdown emphasis are not part of the path.
      const ref = match[0].replace(/(?:[.-]|\*\*)+$/, "");
      // A bare top folder (`src/`, `docs/`) says nothing about one file.
      if (UNCHECKABLE.test(ref) || !/\/./.test(ref)) continue;
      const pattern = ref.replace(PLACEHOLDERS, "*");
      if (LEFT_FOLDERS.has(pattern.replace(/\/$/, "")) || !exists(pattern)) report("path", ref);
    }
    for (const match of line.matchAll(MCP_REF)) {
      const name = (match[1] ?? "").replace(/[.-]+$/, "");
      // Empty, or ending in `_`: the prefix of a family of tools.
      if (name === "" || name.endsWith("_")) continue;
      if (!TOOLS.has(name)) report("tool", `mcp__minsky__${name}`);
    }
    for (const match of line.matchAll(BARE_TOOL_REF)) {
      const [, namespace = "", , rest = ""] = match;
      const name = `${namespace}_${rest}`.replace(/\./g, "_");
      // A doubled underscore is the `mcp__<server>__` form, handled above.
      if (match[2] !== "_" || rest.startsWith("_") || !NAMESPACES.has(namespace)) continue;
      if (!TOOLS.has(name)) report("tool", `${namespace}_${rest}`);
    }
  });
  return broken;
}

function sourceFiles(dir: string): string[] {
  const entries = readdirSync(dir, { withFileTypes: true });
  // Vendored skills carry a sibling `_VENDORED.md` marker (mt#4514): their upstream
  // `SKILL.md` bodies describe external project paths (e.g. `src/index.css`) rather
  // than Minsky repo files, so skip upstream `SKILL.md` while still checking our own
  // `_VENDORED.md` provenance notes.
  const isVendoredSkillDir = entries.some(
    (entry) => entry.isFile() && entry.name === VENDORED_SKILL_MARKER
  );
  return entries.flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" ? [] : sourceFiles(path);
    if (isVendoredSkillDir && entry.name === "SKILL.md") return [];
    return /\.(md|mdc|ts)$/.test(entry.name) && !entry.name.endsWith(".test.ts") ? [path] : [];
  });
}

const inRepo = (path: string) =>
  path.includes("*") || path.includes("{")
    ? !new Bun.Glob(path.replace(/\/$/, ""))
        .scanSync({ cwd: ROOT, dot: true, onlyFiles: false })
        .next().done
    : existsSync(join(ROOT, path));

describe("rules and skills name only things that exist (mt#5891)", () => {
  test("no missing file path and no unregistered tool", () => {
    const broken = SCANNED.flatMap((dir) => sourceFiles(join(ROOT, dir))).flatMap((path) =>
      findBrokenReferences(relative(ROOT, path), readFileSync(path, "utf8") as string, inRepo)
    );
    expect(broken).toEqual([]);
  });

  test("a missing path or tool is reported with file and line", () => {
    const copy = [
      "# A skill",
      "Edit `services/x/railway.config.ts`.",
      "Call `mcp__minsky__tasks_nope` or `observability_reviewer_events`.",
      "See `packages/domain/src/<module>.ts` and `mcp__minsky__tasks_search`.",
      "Configs are in `services/*/railway.config.ts`.",
      "Tests go in `src/domain/[module].test.ts`, under `src/domain/`.",
      "A .ts skill: \\`observability_reviewer_events\\`, and `mcp__minsky__cockpit_start`.",
      "Run `tests/gone.test.ts` with `infra/gone.ts` and `.github/workflows/gone.yml`.",
      "Generated: `.claude/{rules,agents,hooks}/`, `.claude/gone.json`, `contract/gone.ts`.",
    ].join("\n");
    expect(findBrokenReferences("skill.md", copy, inRepo)).toEqual([
      "skill.md:2 path services/x/railway.config.ts",
      "skill.md:3 tool mcp__minsky__tasks_nope",
      "skill.md:3 tool observability_reviewer_events",
      "skill.md:5 path services/*/railway.config.ts",
      "skill.md:6 path src/domain/[module].test.ts",
      "skill.md:6 path src/domain/",
      "skill.md:7 tool mcp__minsky__cockpit_start",
      "skill.md:7 tool observability_reviewer_events",
      "skill.md:8 path tests/gone.test.ts",
      "skill.md:8 path infra/gone.ts",
      "skill.md:8 path .github/workflows/gone.yml",
      "skill.md:9 path .claude/gone.json",
      "skill.md:9 path contract/gone.ts",
    ]);
  });
});
