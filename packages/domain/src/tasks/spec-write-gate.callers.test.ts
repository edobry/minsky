/* eslint-disable custom/no-real-fs-in-tests --
 * This test exists to read the real source tree: it looks for code that
 * writes a task's text without passing the gate. A fake file system would
 * defeat it.
 */
/**
 * Nothing writes the text of an existing task past the gate.
 *
 * `spec-write-gate.ts` refuses a text that loses part of the plan. That only
 * holds while every writer passes it. This test reads the production sources
 * and fails when a file writes a task's text and is not listed below. To add
 * a writer: route it through `updateTaskSpecFromParams`, or list it here with
 * the reason why the gate does not apply to it.
 *
 * Not covered: scripts under `scripts/` and SQL typed by hand.
 */
import { describe, expect, test } from "bun:test";
import { Glob } from "bun";
import { existsSync, readFileSync } from "fs";
import { join } from "path";

/** Files that may write a task's text themselves, and why. */
const KNOWN_WRITERS: Record<string, string> = {
  "packages/domain/src/tasks/spec-write-gate.ts": "the gate itself",
  "packages/domain/src/tasks/minskyTaskBackend.ts":
    "the storage: creates the text of a new task, and holds the two writes the gate calls",
  "packages/domain/src/tasks/multi-backend-service.ts":
    "passes the gate's write on to the backend that owns the task",
  "packages/domain/src/tasks/remainder-expiry-store.ts":
    "appends one section to the end of the text and removes nothing",
  "packages/domain/src/tasks/work-package-transfers-projection.ts":
    "renders the Transfers section again from its log; the rest of the text is not its to change",
};

const WRITES: Array<{ what: string; pattern: RegExp }> = [
  { what: "writes the text table", pattern: /\.(?:insert|update)\(\s*taskSpecsTable\s*\)/ },
  { what: "writes the text table in SQL", pattern: /\b(?:update|insert into)\s+task_specs\b/i },
  { what: "calls setTaskMetadata", pattern: /\.setTaskMetadata\??\.?\(/ },
  { what: "calls replaceTaskSpec", pattern: /\.replaceTaskSpec\??\.?\(/ },
  { what: "calls updateTask with a text", pattern: /\.updateTask\??\.?\([^;]*\bspec\b/ },
];

function findProjectRoot(): string {
  let dir = import.meta.dir;
  while (dir !== "/" && !existsSync(join(dir, "bunfig.toml"))) dir = join(dir, "..");
  return dir;
}

function findWriters(): Map<string, string[]> {
  const root = findProjectRoot();
  const found = new Map<string, string[]>();
  for (const pattern of ["src/**/*.ts", "packages/*/src/**/*.ts", "services/*/src/**/*.ts"]) {
    for (const file of new Glob(pattern).scanSync({ cwd: root })) {
      if (/\.(?:test|spec)\.ts$|\.d\.ts$|\/migrations\/|node_modules/.test(file)) continue;
      // Comments are dropped, so that prose about a write is not taken for one.
      const code = readFileSync(join(root, file), "utf8")
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/^\s*\/\/.*$/gm, "");
      const hits = WRITES.filter((w) => w.pattern.test(code)).map((w) => w.what);
      if (hits.length > 0) found.set(file, hits);
    }
  }
  return found;
}

describe("writers of a task's text", () => {
  const writers = findWriters();

  test("the scan sees the sources at all", () => {
    expect(writers.has("packages/domain/src/tasks/spec-write-gate.ts")).toBe(true);
  });

  test("every file that writes a task's text is the gate or a named exception", () => {
    const unlisted = [...writers]
      .filter(([file]) => !(file in KNOWN_WRITERS))
      .map(([file, hits]) => `${file}: ${hits.join(", ")}`);
    expect(unlisted).toEqual([]);
  });

  test("every named exception still writes, so the list does not go stale", () => {
    const stale = Object.keys(KNOWN_WRITERS).filter((file) => !writers.has(file));
    expect(stale).toEqual([]);
  });

  test("the three commands that change a text call the gate", () => {
    const root = findProjectRoot();
    for (const file of [
      "src/adapters/mcp/task-edit-tools.ts",
      "src/adapters/shared/commands/tasks/edit-commands.ts",
    ]) {
      expect(readFileSync(join(root, file), "utf8")).toContain("updateTaskSpecFromParams(");
    }
  });
});
