/* eslint-disable custom/no-real-fs-in-tests -- the acceptance tests of mt#6159
 * are about the real answers of the registered file tools on a real workspace
 * folder: the bytes read back, the file written, and the rule files found in
 * that workspace's own `.claude/rules`. A mock filesystem would assert its own
 * configuration. Uses an isolated mkdtemp folder removed in afterEach, like
 * session-workspace.write-file.test.ts. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import type { z } from "zod";
import {
  SCOPED_RULE_TOOL_NAMES,
  createMemoryShownStore,
  createScopedRuleDelivery,
  type ScopedRuleDelivery,
} from "@minsky/domain/session/scoped-rule-delivery";
import { defaultScopedRuleLoader } from "@minsky/domain/session/scoped-rules";
import {
  CALLER_ACTOR_ID_PARAM,
  SCOPED_RULE_ANSWER_CHAR_BUDGET,
  filesOfSearchAnswer,
} from "./scoped-rule-answer";
import { registerSessionEditTools } from "./session-edit-tools";
import { registerSessionWorkspaceTools } from "./session-workspace";

const SESSION_ID = "test-session";
const CHAT = "com.anthropic.claude-code:conv:11111111-1111-4111-8111-111111111111";
const DOMAIN_FILE = "packages/domain/src/tasks/service.ts";
const SECOND_DOMAIN_FILE = "packages/domain/src/tasks/other.ts";
const DOCS_FILE = "docs/notes.md";
const DOMAIN_SOURCE = "export const answer = 42;\n\n// trailing spaces stay  \n";
const DB_RULE_NAME = "efficient-database-queries";
const DB_RULE_BODY = "# Efficient database queries\n\nNever do database I/O in a loop.";
const READ = "session.read_file";
const WRITE = "session.write_file";
const REPLACE = "session.search_replace";
const SEARCH = "session.grep_search";

type Answer = Record<string, unknown>;
type CapturedHandler = (args: Record<string, unknown>) => Promise<Answer>;
interface Captured {
  name: string;
  parameters?: z.ZodType;
  mcpHiddenParamKeys?: readonly string[];
  handler?: CapturedHandler;
  getHandler?: () => Promise<CapturedHandler>;
}

function makeContainer(repoDir: string) {
  const provider = {
    getSession: async () => ({ session: SESSION_ID }),
    getRepoPath: async () => repoDir,
  };
  return {
    has: (key: string) => key === "sessionProvider",
    get: () => provider,
  };
}

function register(repoDir: string, delivery: ScopedRuleDelivery) {
  const commands = new Map<string, Captured>();
  const mapper = { addCommand: (command: Captured) => void commands.set(command.name, command) };
  const container = makeContainer(repoDir);
  registerSessionWorkspaceTools(mapper as never, container as never, () => delivery);
  registerSessionEditTools(mapper as never, container as never, () => delivery);
  const call = async (tool: string, args: Record<string, unknown>): Promise<Answer> => {
    const command = commands.get(tool);
    const handler = command?.handler ?? (await command?.getHandler?.());
    if (!handler) throw new Error(`${tool} is not registered`);
    return handler({ sessionId: SESSION_ID, [CALLER_ACTOR_ID_PARAM]: CHAT, ...args });
  };
  return { commands, call };
}

function realDelivery(disabled = false): ScopedRuleDelivery {
  return createScopedRuleDelivery({
    loader: defaultScopedRuleLoader,
    store: createMemoryShownStore(),
    now: Date.now,
    disabled: () => disabled,
  });
}

/** Everything but the timestamp, which differs between two calls. */
function comparable(answer: Answer): string {
  const { timestamp: _timestamp, ...rest } = answer;
  return JSON.stringify(rest);
}

describe("scoped rules in file tool answers (mt#6159)", () => {
  let dir: string;

  const put = (path: string, text: string) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  };
  const putRules = () => {
    put(
      `.claude/rules/${DB_RULE_NAME}.md`,
      `---\npaths: ['packages/domain/src/**']\n---\n${DB_RULE_BODY}\n`
    );
  };

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "mt6159-")));
    put(DOMAIN_FILE, DOMAIN_SOURCE);
    put(SECOND_DOMAIN_FILE, "export const other = 1;\n");
    put(DOCS_FILE, "# Notes\n");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  test("a domain TypeScript file returns its content plus the rule; a second one only its content", async () => {
    putRules();
    const plain = await register(dir, realDelivery(true)).call(READ, { path: DOMAIN_FILE });
    const { call } = register(dir, realDelivery());

    const first = await call(READ, { path: DOMAIN_FILE });
    expect(first["content"]).toBe(DOMAIN_SOURCE);
    const { scopedRules, ...withoutRules } = first;
    expect(comparable(withoutRules)).toBe(comparable(plain));
    expect((scopedRules as { rules: Answer[] }).rules).toEqual([
      {
        name: DB_RULE_NAME,
        path: `.claude/rules/${DB_RULE_NAME}.md`,
        appliesTo: ["packages/domain/src/**"],
        content: DB_RULE_BODY,
      },
    ]);

    const second = await call(READ, { path: SECOND_DOMAIN_FILE });
    expect(Object.keys(second)).not.toContain("scopedRules");
    expect(second["content"]).toBe("export const other = 1;\n");
  });

  test("a Markdown file without a matching rule returns only its content", async () => {
    putRules();
    const plain = await register(dir, realDelivery(true)).call(READ, { path: DOCS_FILE });
    const answer = await register(dir, realDelivery()).call(READ, { path: DOCS_FILE });
    expect(comparable(answer)).toBe(comparable(plain));
  });

  test("writing without reading first: the rule is in the answer, the file is as sent", async () => {
    putRules();
    const { call } = register(dir, realDelivery());
    const text = "export const fresh = true;\n";
    const answer = await call(WRITE, { path: "packages/domain/src/fresh.ts", content: text });

    expect(answer["success"]).toBe(true);
    expect((answer["scopedRules"] as { rules: Answer[] }).rules[0]?.["name"]).toBe(DB_RULE_NAME);
    expect(readFileSync(join(dir, "packages/domain/src/fresh.ts"), "utf8")).toBe(text);
  });

  test("an edit without reading first carries the rule too", async () => {
    putRules();
    const { call } = register(dir, realDelivery());
    const answer = await call(REPLACE, { path: DOMAIN_FILE, search: "42", replace: "43" });

    expect(answer["success"]).toBe(true);
    expect(answer["scopedRules"]).toBeDefined();
    expect(readFileSync(join(dir, DOMAIN_FILE), "utf8")).toBe(DOMAIN_SOURCE.replace("42", "43"));
  });

  test("a project without .claude/rules answers as it does with delivery off", async () => {
    const off = register(dir, realDelivery(true));
    const on = register(dir, realDelivery());
    for (const path of [DOMAIN_FILE, DOCS_FILE]) {
      expect(comparable(await on.call(READ, { path }))).toBe(
        comparable(await off.call(READ, { path }))
      );
    }
    const write = { path: "packages/domain/src/new.ts", content: "export {};\n" };
    const written = await on.call(WRITE, write);
    expect(Object.keys(written).sort()).toEqual(
      ["bytesWritten", "created", "path", "resolvedPath", "session", "success", "timestamp"].sort()
    );
  });

  test("a failing delivery leaves the answer as it is", async () => {
    putRules();
    const broken: ScopedRuleDelivery = {
      deliver: () => {
        throw new Error("boom");
      },
      workerStarting: () => undefined,
    };
    const plain = await register(dir, realDelivery(true)).call(READ, { path: DOMAIN_FILE });
    const answer = await register(dir, broken).call(READ, { path: DOMAIN_FILE });
    expect(comparable(answer)).toBe(comparable(plain));
  });

  test("a failed read carries no rule", async () => {
    putRules();
    const answer = await register(dir, realDelivery()).call(READ, {
      path: "packages/domain/src/missing.ts",
    });
    expect(answer["success"]).toBe(false);
    expect(answer["scopedRules"]).toBeUndefined();
  });

  test("a read above the client's bound carries no rule, and the next answer does", async () => {
    putRules();
    put("packages/domain/src/huge.ts", "x".repeat(SCOPED_RULE_ANSWER_CHAR_BUDGET + 1));
    const { call } = register(dir, realDelivery());
    const huge = await call(READ, { path: "packages/domain/src/huge.ts" });
    expect(huge["success"]).toBe(true);
    expect(huge["scopedRules"]).toBeUndefined();
    expect((await call(READ, { path: DOMAIN_FILE }))["scopedRules"]).toBeDefined();
  });

  test("a search names the rule in one sentence and leaves the full text for the read", async () => {
    putRules();
    const { call } = register(dir, realDelivery());
    const found = await call(SEARCH, { query: "answer", files_only: false, limit: 10 });
    const pointer = (found["scopedRules"] as { rules: Answer[] } | undefined)?.rules[0];
    expect(pointer?.["summary"]).toBe("Never do database I/O in a loop.");
    expect(pointer?.["content"]).toBeUndefined();

    const read = await call(READ, { path: DOMAIN_FILE });
    expect((read["scopedRules"] as { rules: Answer[] }).rules[0]?.["content"]).toBe(DB_RULE_BODY);
  });

  test("each of the five tools declares the injected caller id and hides it", () => {
    const { commands } = register(dir, realDelivery());
    for (const tool of SCOPED_RULE_TOOL_NAMES) {
      const command = commands.get(tool);
      const shape = (command?.parameters as z.ZodObject | undefined)?.shape ?? {};
      expect(Object.keys(shape)).toContain(CALLER_ACTOR_ID_PARAM);
      expect(command?.mcpHiddenParamKeys).toContain(CALLER_ACTOR_ID_PARAM);
      expect(command?.mcpHiddenParamKeys).toContain("codexRuleView");
    }
    const listing = commands.get("session.list_directory");
    const listingShape = (listing?.parameters as z.ZodObject | undefined)?.shape ?? {};
    expect(Object.keys(listingShape)).not.toContain(CALLER_ACTOR_ID_PARAM);
  });

  test("a read that leaves no room carries a pointer, and the next small answer the whole rule", async () => {
    const body = `Never do database I/O in a loop. ${"Use one bulk query. ".repeat(250)}`.trim();
    put(
      `.claude/rules/${DB_RULE_NAME}.md`,
      `---\npaths: ['packages/domain/src/**']\n---\n${body}\n`
    );
    const big = "packages/domain/src/big.ts";
    const source = "y".repeat(SCOPED_RULE_ANSWER_CHAR_BUDGET - 3_000);
    put(big, source);
    const { call } = register(dir, realDelivery());

    const first = await call(READ, { path: big });
    expect(first["content"]).toBe(source);
    const pointer = (first["scopedRules"] as { rules: Answer[] }).rules[0];
    expect(pointer?.["content"]).toBeUndefined();
    expect(pointer?.["summary"]).toBe("Never do database I/O in a loop.");

    const edit = await call(REPLACE, { path: DOMAIN_FILE, search: "42", replace: "43" });
    expect((edit["scopedRules"] as { rules: Answer[] }).rules[0]?.["content"]).toBe(body);
  });

  test("a parent reads, a worker is started in the workspace, and its first read carries the rule", async () => {
    putRules();
    const delivery = realDelivery();
    const { call } = register(dir, delivery);
    // Parent and worker report the same conversation id.
    expect((await call(READ, { path: DOMAIN_FILE }))["scopedRules"]).toBeDefined();
    expect((await call(READ, { path: SECOND_DOMAIN_FILE }))["scopedRules"]).toBeUndefined();

    await Bun.sleep(2);
    delivery.workerStarting(dir);
    await Bun.sleep(2);

    const workers = await call(READ, { path: SECOND_DOMAIN_FILE });
    expect((workers["scopedRules"] as { rules: Answer[] }).rules[0]?.["name"]).toBe(DB_RULE_NAME);
    expect((await call(READ, { path: DOMAIN_FILE }))["scopedRules"]).toBeUndefined();
  });
});

describe("filesOfSearchAnswer", () => {
  test("reads file headers and bare paths, each once", () => {
    const text = "File: file:///ws/a.ts\nLine 3: x\nFile: file:///ws/a.ts\n/ws/b.ts\n  context";
    expect(filesOfSearchAnswer(text)).toEqual(["/ws/a.ts", "/ws/b.ts"]);
    expect(filesOfSearchAnswer(undefined)).toEqual([]);
  });
});
