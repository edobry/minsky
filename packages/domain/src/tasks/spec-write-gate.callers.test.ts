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
 * Not covered: scripts under `scripts/`, SQL typed by hand, and a call of
 * `updateTask` that is spread over several statements or made under another name.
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
  "packages/domain/src/tasks/commands/mutation-commands.ts":
    "its updateTask payload holds a title only; a text takes the gate a few lines above",
  "packages/domain/src/tasks/closing-gate.ts":
    "at a merge it adds one line about open boxes and removes nothing; a refusal has no place there",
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
];

/**
 * `updateTask(id, payload)`: a payload written out as an object is a write of
 * the text only when it names `spec`. A payload held in a variable cannot be
 * read here, so it counts as a write and the file must be listed.
 */
const UPDATE_TASK = /\.updateTask\??\.?\(\s*[^,()]+,\s*([^;]*?)\)\s*;/g;

function writesIn(source: string): string[] {
  // Comments are dropped, so that prose about a write is not taken for one.
  const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  const hits = WRITES.filter((w) => w.pattern.test(code)).map((w) => w.what);
  for (const call of code.matchAll(UPDATE_TASK)) {
    const payload = (call[1] ?? "").trim();
    if (!payload.startsWith("{")) hits.push("calls updateTask with a payload it cannot read");
    else if (/\bspec\b/.test(payload)) hits.push("calls updateTask with a text");
  }
  return [...new Set(hits)];
}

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
      const hits = writesIn(readFileSync(join(root, file), "utf8"));
      if (hits.length > 0) found.set(file, hits);
    }
  }
  return found;
}

describe("what the scan takes for a write", () => {
  test("updateTask with a payload held in a variable", () => {
    expect(writesIn("const updates = { spec };\nawait service.updateTask(id, updates);")).toEqual([
      "calls updateTask with a payload it cannot read",
    ]);
  });

  test("updateTask with a text written out", () => {
    expect(writesIn("await service.updateTask?.(id, { title, spec: next });")).toEqual([
      "calls updateTask with a text",
    ]);
  });

  test("not updateTask with a payload that visibly has no text", () => {
    expect(writesIn("await service.updateTask(id, { title: updates.title });")).toEqual([]);
  });
});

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
