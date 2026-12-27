/**
 * `session.grep_search` must treat caller strings as text, never as ripgrep
 * options (mt#6281).
 *
 * A query of `-uuu` used to reach ripgrep as the "search everything" option, and
 * the fixed search target `.` then became the pattern: every line of every file
 * came back, ignored files included.
 *
 * The real handler runs real ripgrep over a temp tree, because the fault is in
 * how rg parses its arguments.
 */
/* eslint-disable custom/no-real-fs-in-tests -- ripgrep searches the real filesystem; a real temp tree IS the contract under test */
import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import fs from "fs";
import os from "os";
import path from "path";
import { registerSessionWorkspaceTools } from "./session-workspace";

const IGNORED_MARKER = "MADE_UP_IGNORED_MARKER";
const IGNORED_FILE = "ignored-notes.txt";
const VISIBLE_FILE = "visible.md";

/** Each is a line of the visible file AND a query that starts with a dash. */
const DASH_QUERIES = ["-uuu", "--files", "-e x", "--pre=cat", "--hidden", "-v"];

type Handler = (args: Record<string, unknown>) => Promise<Record<string, unknown>>;

let workspace: string;
let search: Handler;

beforeAll(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "grep-search-arguments-"));
  // ripgrep honors .gitignore only inside a repository; an empty `.git` is enough.
  fs.mkdirSync(path.join(workspace, ".git"));
  fs.writeFileSync(path.join(workspace, ".gitignore"), `${IGNORED_FILE}\n`);
  fs.writeFileSync(path.join(workspace, IGNORED_FILE), `${IGNORED_MARKER}\n`);
  fs.writeFileSync(path.join(workspace, VISIBLE_FILE), `${DASH_QUERIES.join("\n")}\n`);

  const handlers = new Map<string, Handler>();
  const provider = {
    getSession: async () => ({ session: "test-session" }),
    getRepoPath: async () => workspace,
  };
  registerSessionWorkspaceTools(
    {
      addCommand: (cmd: { name: string; handler: Handler }) => handlers.set(cmd.name, cmd.handler),
    } as never,
    { has: () => true, get: () => provider } as never
  );
  const handler = handlers.get("session.grep_search");
  if (!handler) throw new Error("session.grep_search handler not registered");
  search = handler;
});

afterAll(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
});

/** The handler with the schema defaults the MCP layer would fill in. */
function run(args: Record<string, unknown>): Promise<Record<string, unknown>> {
  return search({
    sessionId: "test-session",
    case_sensitive: false,
    files_only: false,
    limit: 50,
    max_context_lines: 0,
    ...args,
  });
}

describe("session.grep_search arguments that start with a dash (mt#6281)", () => {
  test.each(DASH_QUERIES)("query %p is searched for as text", async (query) => {
    const result = await run({ query });

    expect(result.success).toBe(true);
    // Exactly the one matching line: a query read as an option returns other lines too.
    const lineNumber = DASH_QUERIES.indexOf(query) + 1;
    expect(result.results).toBe(
      `File: file://${path.join(workspace, VISIBLE_FILE)}\nLine ${lineNumber}: ${query}`
    );
  });

  test("files_only with a dash query lists only the files that contain it", async () => {
    const result = await run({ query: "-uuu", files_only: true });

    expect(result.success).toBe(true);
    expect(result.results).toBe(path.join(workspace, VISIBLE_FILE));
  });

  test("an include_pattern that starts with a dash is read as a glob", async () => {
    const result = await run({ query: "uuu", include_pattern: "-uuu" });

    expect(result.success).toBe(true);
    expect(result.results).toBe("");
  });

  test("an exclude_pattern that starts with a dash is read as a glob", async () => {
    const result = await run({ query: "uuu", exclude_pattern: "-uuu" });

    expect(result.success).toBe(true);
    expect(String(result.results)).toContain(": -uuu");
    expect(String(result.results)).not.toContain(IGNORED_MARKER);
  });
});
