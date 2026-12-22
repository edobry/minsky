// mt#5891: a skill or a rule that names a repository file, or a Minsky tool, must name one
// that exists. Agents follow these texts step by step, so a moved path sends them nowhere.

/* eslint-disable custom/no-real-fs-in-tests -- the assertions are ABOUT the real rule and
   skill sources and the real tree; a fake filesystem would only check the fixture. */

import { describe, test, expect } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { scanCommandIds } from "../../src/utils/test-utils/command-source-scan";

const ROOT = join(import.meta.dir, "../..");
const SCANNED = [".minsky/rules", ".minsky/skills"];

// Three sources, because none is complete alone: the generated CLI manifest (some ids are
// constants the source scan cannot read), `id:` in the command sources, and `name:` for tools
// registered directly on the MCP surface.
interface ManifestNode {
  name: string;
  subcommands?: ManifestNode[];
}
const manifestIds = (node: ManifestNode, prefix: string): string[] => [
  prefix,
  ...(node.subcommands ?? []).flatMap((child) =>
    manifestIds(child, prefix ? `${prefix}.${child.name}` : child.name)
  ),
];
const MANIFEST = JSON.parse(
  String(readFileSync(join(ROOT, "src/generated/completion-manifest.json"), "utf8"))
) as ManifestNode;
const mcpNames = (dir: string): string[] =>
  sourceFiles(dir).flatMap((path) =>
    [...String(readFileSync(path, "utf8")).matchAll(/^\s*name:\s*["'`]([a-z][\w.-]*)["'`],/gm)].map(
      (match) => match[1] as string
    )
  );
const TOOL_IDS = [
  ...manifestIds(MANIFEST, ""),
  ...scanCommandIds(),
  ...mcpNames(join(ROOT, "src/adapters/mcp")),
];
const TOOLS = new Set(TOOL_IDS.map((id) => id.replace(/\./g, "_")));
const NAMESPACES = new Set(TOOL_IDS.filter((id) => id.includes(".")).map((id) => id.split(".")[0]));

const PATH_REF =
  /(?<![\w/.~-])(?:src|packages|services|scripts|docs|\.minsky)\/[\w./@<>[\]{}*$…-]*/g;
/** A reference with one of these is a pattern or a placeholder, not one file. */
const PLACEHOLDER = /[<>[\]{}*$…]|\.\.\.|NNN|YYYY/;
const MCP_REF = /mcp__minsky__([\w.-]*)/g;
/** A backticked bare name such as `tasks_search`. */
const BARE_TOOL_REF = /`([a-z]+)([_.])([a-z0-9_.-]+)(?=[`(])/g;

const EXAMPLE = "an example file name";

/** Names that are meant not to resolve, each with its reason. */
export const ALLOWED: Record<string, string> = {
  session_id: "a harness field name",
  "context_window.used_percentage": "a status line field name",
  pr_url: "a result field name",
  "pr_watch.no_session_id": "a log event name",
  asks_wait_for_response: "the Codex spelling of the tool, given beside the real name",
  tasks_embeddings: "a database table",
  "tasks_embeddings.status": "a database column",
  "docs/gate": "prose: the gap between docs and gate",
  ".minsky/tasks.json": "a file a user's project may have",
  "packages/domain/src/tasks/commands/query-commands.test.ts": EXAMPLE,
  "packages/domain/src/tasks/commands/mutation-commands.test.ts": EXAMPLE,
  "packages/domain/src/new-feature.test.ts": EXAMPLE,
  "src/domain/foo.ts": EXAMPLE,
  "src/adapters/bar.ts": EXAMPLE,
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
      const ref = match[0].replace(/[.-]+$/, "");
      // A bare top folder (`src/`, `docs/`) says nothing about one file.
      if (PLACEHOLDER.test(ref) || !/\/./.test(ref)) continue;
      if (!exists(ref)) report("path", ref);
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
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" ? [] : sourceFiles(path);
    return /\.(md|mdc|ts)$/.test(entry.name) && !entry.name.endsWith(".test.ts") ? [path] : [];
  });
}

const inRepo = (path: string) => existsSync(join(ROOT, path));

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
    ].join("\n");
    expect(findBrokenReferences("skill.md", copy, inRepo)).toEqual([
      "skill.md:2 path services/x/railway.config.ts",
      "skill.md:3 tool mcp__minsky__tasks_nope",
      "skill.md:3 tool observability_reviewer_events",
    ]);
  });
});
