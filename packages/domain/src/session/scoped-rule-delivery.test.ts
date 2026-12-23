import { describe, expect, test } from "bun:test";
import {
  SCOPED_RULE_CHAR_LIMIT,
  SCOPED_RULE_UNKNOWN_CALLER_TTL_MS,
  SCOPED_RULE_CONVERSATION_TTL_MS,
  createMemoryShownStore,
  createScopedRuleDelivery,
  firstSentence,
  type ScopedRuleDeliveryDeps,
} from "./scoped-rule-delivery";
import type { ScopedRuleLoader } from "./scoped-rules";

const WORKSPACE = "/ws/one";
const CHAT = "com.anthropic.claude-code:conv:11111111-1111-4111-8111-111111111111";
const OTHER_CHAT = "com.anthropic.claude-code:conv:22222222-2222-4222-8222-222222222222";
const DOMAIN_FILE = "packages/domain/src/tasks/service.ts";
const SECOND_DOMAIN_FILE = "packages/domain/src/tasks/other.ts";
const DB_NAME = "efficient-database-queries";
const DB_RULE = `${DB_NAME}.md`;
const DB_BODY =
  "# Efficient database queries\n\nNever do database I/O in a loop. Use a bulk query.";
const BIG_RULE = "hook-observers.md";

function rule(paths: string[], body: string): string {
  return `---\npaths: [${paths.map((p) => `'${p}'`).join(", ")}]\n---\n${body}\n`;
}

const FILES: Record<string, string> = {
  [DB_RULE]: rule(["packages/domain/src/**"], DB_BODY),
  "constants-management.md": rule(["**/*.ts"], "# Constants\n\nExtract repeated strings."),
  [BIG_RULE]: rule(
    [".minsky/hooks/**"],
    `# Hook Observers\n\nNon-blocking hooks are indexed here. More text.\n${"x".repeat(SCOPED_RULE_CHAR_LIMIT)}`
  ),
};

function loaderOf(files: Record<string, string> | null): ScopedRuleLoader {
  return {
    listRuleFiles: () => (files === null ? null : Object.keys(files).sort()),
    readRuleFile: (_dir, name) => {
      const raw = files?.[name];
      if (raw === undefined) throw new Error(`no ${name}`);
      return raw;
    },
    fileExists: () => false,
  };
}

function setup(overrides: Partial<ScopedRuleDeliveryDeps> = {}) {
  const clock = { now: 1_000_000 };
  const delivery = createScopedRuleDelivery({
    loader: loaderOf(FILES),
    store: createMemoryShownStore(),
    now: () => clock.now,
    disabled: () => false,
    ...overrides,
  });
  return { delivery, clock };
}

const read = (file: string, caller: string | undefined = CHAT, sessionDir = WORKSPACE) => ({
  sessionDir,
  files: [file],
  caller,
  mode: "full" as const,
});

describe("scoped rule delivery", () => {
  test("the first matching file carries the rules, a second one carries nothing", () => {
    const { delivery } = setup();

    const first = delivery.deliver(read(DOMAIN_FILE));
    expect(first?.rules.map((r) => r.name)).toEqual(["constants-management", DB_NAME]);
    const db = first?.rules.find((r) => r.name === DB_NAME);
    expect(db?.content).toBe(DB_BODY);
    expect(db?.path).toBe(`.claude/rules/${DB_RULE}`);
    expect(db?.appliesTo).toEqual(["packages/domain/src/**"]);

    expect(delivery.deliver(read(SECOND_DOMAIN_FILE))).toBeNull();
  });

  test("a file no rule matches carries nothing", () => {
    const { delivery } = setup();
    expect(delivery.deliver(read("docs/notes.md"))).toBeNull();
  });

  test("an absolute path inside the workspace matches like a relative one", () => {
    const { delivery } = setup();
    const block = delivery.deliver(read(`${WORKSPACE}/${DOMAIN_FILE}`));
    expect(block?.rules).toHaveLength(2);
  });

  test("a project without a rules folder gets nothing", () => {
    const { delivery } = setup({ loader: loaderOf(null) });
    expect(delivery.deliver(read(DOMAIN_FILE))).toBeNull();
  });

  test("a rule above the limit arrives as name, one sentence and path", () => {
    const { delivery } = setup();
    const block = delivery.deliver(read(".minsky/hooks/guard.ts"));
    const big = block?.rules.find((r) => r.name === "hook-observers");
    expect(big?.content).toBeUndefined();
    expect(big?.summary).toBe("Non-blocking hooks are indexed here.");
    expect(big?.path).toBe(`.claude/rules/${BIG_RULE}`);
    expect(big?.omitted).toContain("session_read_file");
  });

  test("another conversation gets the rule again", () => {
    const { delivery } = setup();
    delivery.deliver(read(DOMAIN_FILE));
    expect(delivery.deliver(read(DOMAIN_FILE, OTHER_CHAT))?.rules).toHaveLength(2);
  });

  test("the same conversation gets it again in another workspace", () => {
    const { delivery } = setup();
    delivery.deliver(read(DOMAIN_FILE));
    expect(delivery.deliver(read(DOMAIN_FILE, CHAT, "/ws/two"))?.rules).toHaveLength(2);
  });

  test("a conversation gets it again only after its window has passed", () => {
    const { delivery, clock } = setup();
    delivery.deliver(read(DOMAIN_FILE));
    clock.now += SCOPED_RULE_CONVERSATION_TTL_MS - 1;
    expect(delivery.deliver(read(DOMAIN_FILE))).toBeNull();
    clock.now += 2;
    expect(delivery.deliver(read(DOMAIN_FILE))?.rules).toHaveLength(2);
  });

  test("an unknown caller is remembered per workspace for one hour", () => {
    const { delivery, clock } = setup();
    const unknown = "unknown:hash:abcdef";
    expect(delivery.deliver(read(DOMAIN_FILE, unknown))?.rules).toHaveLength(2);
    expect(delivery.deliver({ ...read(DOMAIN_FILE), caller: undefined })).toBeNull();
    expect(delivery.deliver(read(DOMAIN_FILE, "com.anthropic.claude-code:proc:a1b2"))).toBeNull();
    clock.now += SCOPED_RULE_UNKNOWN_CALLER_TTL_MS + 1;
    expect(delivery.deliver(read(DOMAIN_FILE, unknown))?.rules).toHaveLength(2);
  });

  test("a search names the rule once and does not use up the full text", () => {
    const { delivery } = setup();
    const search = { ...read(DOMAIN_FILE), mode: "pointer" as const };

    const pointed = delivery.deliver(search);
    const db = pointed?.rules.find((r) => r.name === DB_NAME);
    expect(db?.content).toBeUndefined();
    expect(db?.summary).toBe("Never do database I/O in a loop.");
    expect(delivery.deliver(search)).toBeNull();

    const full = delivery.deliver(read(DOMAIN_FILE));
    expect(full?.rules.find((r) => r.name === DB_NAME)?.content).toBe(DB_BODY);
    expect(delivery.deliver(search)).toBeNull();
  });

  test("the switch turns it off and back on without a new instance", () => {
    let off = true;
    const { delivery } = setup({ disabled: () => off });
    expect(delivery.deliver(read(DOMAIN_FILE))).toBeNull();
    off = false;
    expect(delivery.deliver(read(DOMAIN_FILE))?.rules).toHaveLength(2);
  });

  test("an unreadable rule file is left out and the others still arrive", () => {
    const loader = loaderOf(FILES);
    const { delivery } = setup({
      loader: {
        ...loader,
        readRuleFile: (dir, name) => {
          if (name === DB_RULE) throw new Error("EACCES");
          return loader.readRuleFile(dir, name);
        },
      },
    });
    expect(delivery.deliver(read(DOMAIN_FILE))?.rules.map((r) => r.name)).toEqual([
      "constants-management",
    ]);
  });

  test("a failing store or loader never throws", () => {
    const failing = setup({
      store: {
        get: () => {
          throw new Error("disk");
        },
        put: () => {
          throw new Error("disk");
        },
      },
    });
    expect(failing.delivery.deliver(read(DOMAIN_FILE))).toBeNull();

    const noList = setup({
      loader: {
        ...loaderOf(FILES),
        listRuleFiles: () => {
          throw new Error("EIO");
        },
      },
    });
    expect(noList.delivery.deliver(read(DOMAIN_FILE))).toBeNull();
  });
});

describe("firstSentence", () => {
  test("skips headings, comments and tables", () => {
    const body = "<!-- Generated. -->\n# Title\n\n| a | b |\n\n**Bold start** of it. Second.";
    expect(firstSentence(body)).toBe("**Bold start** of it.");
  });

  test("cuts a long first line", () => {
    expect(firstSentence(`# T\n\n${"word ".repeat(100)}`).length).toBeLessThanOrEqual(201);
  });
});
