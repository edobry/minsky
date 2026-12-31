import { describe, expect, test } from "bun:test";
import type { CompileResult } from "../compile/run-checkout-compile";
import {
  SCOPED_RULE_CHAR_LIMIT,
  SCOPED_RULE_GENERATE_RETRY_MS,
  SCOPED_RULE_UNKNOWN_CALLER_TTL_MS,
  SCOPED_RULE_CONVERSATION_TTL_MS,
  createMemoryShownStore,
  createScopedRuleDelivery,
  dropExpired,
  firstSentence,
  type ScopedRuleDeliveryDeps,
} from "./scoped-rule-delivery";
import type { ScopedRuleLoader } from "./scoped-rules";

const WORKSPACE = "/ws/one";
const CHAT = "com.anthropic.claude-code:conv:11111111-1111-4111-8111-111111111111";
const OTHER_CHAT = "com.anthropic.claude-code:conv:22222222-2222-4222-8222-222222222222";
const DOMAIN_GLOB = "packages/domain/src/**";
const DOMAIN_FILE = "packages/domain/src/tasks/service.ts";
const SECOND_DOMAIN_FILE = "packages/domain/src/tasks/other.ts";
const DB_NAME = "efficient-database-queries";
const DB_RULE = `${DB_NAME}.md`;
const DB_BODY =
  "# Efficient database queries\n\nNever do database I/O in a loop. Use a bulk query.";
const BIG_RULE = "hook-observers.md";
const CONSTANTS_NAME = "constants-management";

function rule(paths: string[], body: string): string {
  return `---\npaths: [${paths.map((p) => `'${p}'`).join(", ")}]\n---\n${body}\n`;
}

const FILES: Record<string, string> = {
  [DB_RULE]: rule([DOMAIN_GLOB], DB_BODY),
  [`${CONSTANTS_NAME}.md`]: rule(["**/*.ts"], "# Constants\n\nExtract repeated strings."),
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
    expect(first?.rules.map((r) => r.name)).toEqual([CONSTANTS_NAME, DB_NAME]);
    const db = first?.rules.find((r) => r.name === DB_NAME);
    expect(db?.content).toBe(DB_BODY);
    expect(db?.path).toBe(`.claude/rules/${DB_RULE}`);
    expect(db?.appliesTo).toEqual([DOMAIN_GLOB]);

    expect(delivery.deliver(read(SECOND_DOMAIN_FILE))).toBeNull();
  });

  // A shared daemon must never let the first client choose the next client's rules.
  test.each([true, false])(
    "isolates rules and shown entries across views (Codex first %p)",
    (codexFirst) => {
      const additional = "additional.md";
      const loader: ScopedRuleLoader = {
        ...loaderOf({ ...FILES, [additional]: rule(["**/*.ts"], "Short guide only.") }),
        listRuleFiles: (_dir, _unread, view) =>
          view === "codex" ? [DB_RULE, additional] : [DB_RULE],
      };
      const { delivery } = setup({ loader });
      const request = (codex: boolean) => ({
        ...read(DOMAIN_FILE),
        caller: undefined,
        view: codex ? ("codex" as const) : undefined,
      });

      for (const codex of [codexFirst, !codexFirst]) {
        const block = delivery.deliver(request(codex));
        const expected = codex ? [DB_NAME, "additional"] : [DB_NAME];
        expect(block?.rules.map((r) => r.name)).toEqual(expected);
        expect(delivery.deliver(request(codex))).toBeNull();
      }
    }
  );

  // mt#6670: the Claude request starts a compile before short Codex opens its first file.
  test.each(["running", "partial failure", "failure without output"])(
    "delivers independent Codex sources during a Claude compile (%s)",
    async (state) => {
      const source = `${DB_NAME}.mdc`;
      const extra = `${CONSTANTS_NAME}.md`;
      const available = loaderOf({
        ...FILES,
        [source]: `---\ndescription: Database\nalwaysApply: true\n---\n${DB_BODY}\n`,
      });
      const sources = [{ id: DB_NAME, patterns: [DOMAIN_GLOB], markdown: true as const }];
      let short = true;
      let compiled: string[] | null = null;
      let compile = Promise.withResolvers<CompileResult>();
      let starts = 0;
      const loader: ScopedRuleLoader = {
        ...available,
        rulesAreGenerated: () => true,
        listRuleFiles: (_dir, _unread, view) =>
          short && view === "codex" ? [...sources, ...(compiled ?? [])] : compiled,
        listCodexSources: () => (short ? sources : null),
      };
      const { delivery, clock } = setup({
        loader,
        generateRules: () => {
          starts++;
          return compile.promise;
        },
      });
      const claude = read(DOMAIN_FILE);
      const codex = { ...claude, view: "codex" as const };
      const started = delivery.deliver(claude);
      expect(started?.rules).toEqual([]);
      if (state !== "failure without output") compiled = [extra];
      if (state !== "running") {
        compile.resolve({ ok: false, detail: "stopped" });
        await compile.promise;
        compile = Promise.withResolvers<CompileResult>();
      }

      const first = delivery.deliver({ ...codex, roomChars: 0 });
      expect(first?.rules.map((r) => r.path)).toEqual([`.minsky/rules/${source}`]);
      expect(delivery.deliver({ ...codex, files: ["README.md"] })).toBeNull();
      expect(first?.rules[0]?.content).toBeUndefined();
      expect(delivery.deliver(codex)?.rules.map((r) => r.content)).toEqual([DB_BODY]);
      expect(delivery.deliver(codex)).toBeNull();

      // A source read neither clears Claude's pending attempt nor resets its retry delay.
      short = false;
      const waiting = delivery.deliver(claude);
      expect(waiting?.rules).toEqual([]);
      expect(delivery.deliver(codex)).toEqual(waiting);
      expect(starts).toBe(1);
      if (state !== "running") {
        expect(waiting?.note).toContain("stopped");
        clock.now += SCOPED_RULE_GENERATE_RETRY_MS;
        expect(delivery.deliver(claude)).toEqual(started);
        expect(starts).toBe(2);
      }

      // On success the additional rule must be available immediately in both views.
      short = true;
      compiled = [extra];
      compile.resolve({ ok: true, detail: "" });
      await compile.promise;
      expect(delivery.deliver(codex)?.rules.map((r) => r.name)).toEqual([CONSTANTS_NAME]);
      expect(delivery.deliver(claude)?.rules.map((r) => r.name)).toEqual([CONSTANTS_NAME]);
    }
  );

  test("a source shown during compilation does not hide a later handwritten override", async () => {
    const source = `${DB_NAME}.mdc`;
    const override = "Use this project's bulk query helper.";
    const compile = Promise.withResolvers<CompileResult>();
    let completed = false;
    const { delivery } = setup({
      loader: {
        ...loaderOf({
          [source]: `---\ndescription: Database\nalwaysApply: true\n---\n${DB_BODY}\n`,
          [DB_RULE]: rule([DOMAIN_GLOB], override),
        }),
        rulesAreGenerated: () => true,
        listRuleFiles: () => (completed ? [DB_RULE] : null),
        listCodexSources: () => [{ id: DB_NAME, patterns: [DOMAIN_GLOB], markdown: true }],
      },
      generateRules: () => compile.promise,
    });
    const codex = { ...read(DOMAIN_FILE), view: "codex" as const };

    expect(delivery.deliver(read(DOMAIN_FILE))?.rules).toEqual([]);
    expect(delivery.deliver(codex)?.rules.map((r) => r.content)).toEqual([DB_BODY]);
    expect(delivery.deliver(codex)).toBeNull();

    completed = true;
    compile.resolve({ ok: true, detail: "" });
    await compile.promise;
    expect(delivery.deliver(codex)?.rules).toEqual([
      {
        name: DB_NAME,
        path: `.claude/rules/${DB_RULE}`,
        appliesTo: [DOMAIN_GLOB],
        content: override,
      },
    ]);
    expect(delivery.deliver(codex)).toBeNull();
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

  test("source globs respect exclusions and never opt in unrelated files", () => {
    const loader = loaderOf({
      "selected.mdc": [
        "---",
        "description: Production files",
        "globs: ['packages/domain/**', '!**/*.test.ts']",
        "alwaysApply: false",
        "---",
        DB_BODY,
      ].join("\n"),
    });
    const { delivery } = setup({ loader });

    expect(delivery.deliver(read("docs/overview.md"))).toBeNull();
    expect(delivery.deliver(read("packages/domain/src/tasks/service.test.ts"))).toBeNull();
    expect(delivery.deliver(read(DOMAIN_FILE))?.rules[0]?.content).toBe(DB_BODY);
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

  test("a caller of the module can remember a conversation for longer, an unknown one not", () => {
    const { delivery, clock } = setup({ conversationTtlMs: Number.POSITIVE_INFINITY });
    delivery.deliver(read(DOMAIN_FILE));
    delivery.deliver({ ...read(DOMAIN_FILE), caller: undefined });
    clock.now += 100 * SCOPED_RULE_CONVERSATION_TTL_MS;
    expect(delivery.deliver(read(DOMAIN_FILE))).toBeNull();
    expect(delivery.deliver({ ...read(DOMAIN_FILE), caller: undefined })?.rules).toHaveLength(2);
  });

  test("when nobody can say whether a conversation was condensed, the hour counts and the fault is told", () => {
    const faults: unknown[] = [];
    const { delivery, clock } = setup({
      conversationTtlMs: Number.POSITIVE_INFINITY,
      renewedAt: () => {
        throw new Error("record not readable");
      },
      onFault: (error) => faults.push(error),
    });
    delivery.deliver(read(DOMAIN_FILE));
    clock.now += SCOPED_RULE_CONVERSATION_TTL_MS - 1;
    expect(delivery.deliver(read(DOMAIN_FILE))).toBeNull();
    clock.now += 2;
    expect(delivery.deliver(read(DOMAIN_FILE))?.rules).toHaveLength(2);
    expect(faults.map(String)).toEqual([
      "Error: record not readable",
      "Error: record not readable",
    ]);
  });

  test("a store that cannot be read or written costs the rules, and the fault is told", () => {
    const broken = () => {
      throw new Error("disk full");
    };
    for (const store of [
      { get: broken, put: () => {} },
      { get: () => ({}), put: broken },
    ]) {
      const faults: unknown[] = [];
      const { delivery } = setup({ store, onFault: (error) => faults.push(error) });
      expect(delivery.deliver(read(DOMAIN_FILE))).toBeNull();
      expect(faults.map(String)).toEqual(["Error: disk full"]);
    }
  });

  test("a rule file that cannot be read is told, also when no rule comes", () => {
    const faults: unknown[] = [];
    const { delivery } = setup({
      loader: { ...loaderOf(FILES), listRuleFiles: () => ["gone.md"] },
      onFault: (error) => faults.push(error),
    });
    expect(delivery.deliver(read(DOMAIN_FILE))).toBeNull();
    expect(faults.map(String)).toEqual(["Error: .claude/rules/gone.md: no gone.md"]);
  });

  test("a caller of the module can name its own note, and tell rules apart by their text", () => {
    const files = { ...FILES };
    const { delivery, clock } = setup({
      loader: loaderOf(files),
      note: "House rules.",
      shownKey: ({ name, body }) => `${name} ${body}`,
    });
    expect(delivery.deliver(read(DOMAIN_FILE))?.note).toBe("House rules.");
    files[DB_RULE] = rule([DOMAIN_GLOB], `${DB_BODY} And more.`);
    // Longer than the texts of a workspace are kept.
    clock.now += 60_000;
    const again = delivery.deliver(read(DOMAIN_FILE));
    expect(again?.rules.map((r) => r.name)).toEqual([DB_NAME]);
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
    expect(delivery.deliver(read(DOMAIN_FILE))?.rules.map((r) => r.name)).toEqual([CONSTANTS_NAME]);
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

describe("when a rule comes again (mt#6159 review)", () => {
  const CONVERSATION = "11111111-1111-4111-8111-111111111111";

  test("after the conversation was condensed, the rule comes again, once", () => {
    const renewed = new Map<string, number>();
    const { delivery, clock } = setup({ renewedAt: (id) => renewed.get(id) ?? 0 });
    expect(delivery.deliver(read(DOMAIN_FILE))?.rules).toHaveLength(2);

    // A condensing that happened before the rule was shown changes nothing.
    renewed.set(CONVERSATION, clock.now - 1);
    expect(delivery.deliver(read(DOMAIN_FILE))).toBeNull();

    clock.now += 20 * 60 * 1000;
    renewed.set(CONVERSATION, clock.now - 1000);
    expect(delivery.deliver(read(SECOND_DOMAIN_FILE))?.rules).toHaveLength(2);
    expect(delivery.deliver(read(DOMAIN_FILE))).toBeNull();
    // Another conversation's condensing is not this one's.
    renewed.set("22222222-2222-4222-8222-222222222222", clock.now + 1);
    expect(delivery.deliver(read(DOMAIN_FILE))).toBeNull();
  });

  test("a parent reads, a worker is started, and the worker's first read carries the rule", () => {
    const { delivery, clock } = setup();
    expect(delivery.deliver(read(DOMAIN_FILE))?.rules).toHaveLength(2);
    delivery.deliver(read(DOMAIN_FILE, CHAT, "/ws/two"));

    clock.now += 60_000;
    delivery.workerStarting(WORKSPACE);
    clock.now += 5_000;
    // The worker reports its parent's conversation id.
    expect(delivery.deliver(read(SECOND_DOMAIN_FILE))?.rules).toHaveLength(2);
    expect(delivery.deliver(read(DOMAIN_FILE))).toBeNull();
    // The start of a worker in one workspace does not repeat anything in another.
    expect(delivery.deliver(read(DOMAIN_FILE, CHAT, "/ws/two"))).toBeNull();

    // A second worker for the same workspace gets them too.
    clock.now += 60_000;
    delivery.workerStarting(`${WORKSPACE}/`);
    expect(delivery.deliver(read(DOMAIN_FILE))?.rules).toHaveLength(2);
  });

  test("the start of a worker also renews a workspace whose caller names no conversation", () => {
    const { delivery, clock } = setup();
    delivery.deliver(read(DOMAIN_FILE, undefined));
    clock.now += 1_000;
    delivery.workerStarting(WORKSPACE);
    expect(delivery.deliver(read(DOMAIN_FILE, undefined))?.rules).toHaveLength(2);
  });

  test("a failing signal or store never throws, and nothing is repeated because of it", () => {
    const { delivery } = setup({
      renewedAt: () => {
        throw new Error("EIO");
      },
    });
    expect(delivery.deliver(read(DOMAIN_FILE))?.rules).toHaveLength(2);
    expect(delivery.deliver(read(DOMAIN_FILE))).toBeNull();

    const broken = setup({
      store: {
        get: () => ({}),
        put: () => {
          throw new Error("disk");
        },
      },
    });
    expect(() => broken.delivery.workerStarting(WORKSPACE)).not.toThrow();
  });

  test("a rule that does not fit the answer arrives as a pointer, and whole with the next one", () => {
    const { delivery } = setup();
    const tight = delivery.deliver({ ...read(DOMAIN_FILE), roomChars: DB_BODY.length - 1 });
    const pointed = tight?.rules.find((r) => r.name === DB_NAME);
    expect(pointed?.content).toBeUndefined();
    expect(pointed?.summary).toBe("Never do database I/O in a loop.");
    // The short rule fitted and is not repeated; the pointer is not repeated either.
    expect(tight?.rules.find((r) => r.name === CONSTANTS_NAME)?.content).toBeDefined();
    expect(delivery.deliver({ ...read(DOMAIN_FILE), roomChars: 10 })).toBeNull();

    const roomy = delivery.deliver({ ...read(DOMAIN_FILE), roomChars: 50_000 });
    expect(roomy?.rules.map((r) => r.name)).toEqual([DB_NAME]);
    expect(roomy?.rules[0]?.content).toBe(DB_BODY);
    expect(delivery.deliver(read(DOMAIN_FILE))).toBeNull();
  });

  test("the rules kept per workspace are dropped once they are too old to be used", () => {
    const cache = new Map([
      ["/ws/old", { at: 1_000 }],
      ["/ws/fresh", { at: 9_000 }],
    ]);
    dropExpired(cache, 10_000, 5_000);
    expect([...cache.keys()]).toEqual(["/ws/fresh"]);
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
