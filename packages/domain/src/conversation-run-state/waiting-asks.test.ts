import { describe, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/pg-proxy";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { readConversationWaitingAsks, type ConversationWaitingAsksTarget } from "./waiting-asks";

const CONVERSATION = "0f2c7a52-8a55-4b0e-9c39-0d1f6f3f7a11";
const PROJECT = "3ac3d147-2b6f-4cf9-a52a-2b6e32d3c5fe";
const OTHER_PROJECT = "7be1a0c4-52b7-4a0e-8d6e-6a2f6f0f9b22";
const FILER = `com.anthropic.claude-code:conv:${CONVERSATION}`;
const OPERATOR = "operator";

const TARGET: ConversationWaitingAsksTarget = {
  agentSessionId: CONVERSATION,
  harness: "claude_code",
  projectId: PROJECT,
};

interface StoredAsk {
  id: string;
  shortId: string | null;
  title: string;
  question: string;
  routingTarget: string | null;
  filedByAgentId: string | null;
  projectId: string | null;
  kind: string;
  state: string;
  /** The marker as JSON text; null when the key is absent. */
  waitMarker: string | null;
  adoptedMarker?: string | null;
  hasReceipt?: boolean;
}

function storedAsk(id: string, overrides: Partial<StoredAsk> = {}): StoredAsk {
  return {
    id,
    shortId: `ask#${id}`,
    title: `Title ${id}`,
    question: `Question ${id}`,
    routingTarget: OPERATOR,
    filedByAgentId: FILER,
    projectId: PROJECT,
    kind: "direction.decide",
    state: "suspended",
    waitMarker: "true",
    ...overrides,
  };
}

/**
 * A real Drizzle query builder over canned rows. The rows come back unfiltered,
 * so what a test sees excluded was excluded by the function; the recorded
 * statements show what the database is asked for.
 */
function databaseWith(rows: StoredAsk[]) {
  const statements: { sql: string; params: unknown[] }[] = [];
  const db = drizzle(async (sql, params) => {
    statements.push({ sql, params });
    return {
      rows: rows.map((row) => [
        row.id,
        row.shortId,
        row.title,
        row.question,
        row.routingTarget,
        row.filedByAgentId,
        row.projectId,
        row.kind,
        row.state,
        row.waitMarker,
        row.adoptedMarker ?? null,
        row.hasReceipt ?? false,
      ]),
    };
  }) as unknown as PostgresJsDatabase;
  return { db, statements };
}

async function readIds(rows: StoredAsk[], target = TARGET) {
  const { asks, incomplete } = await readConversationWaitingAsks(databaseWith(rows).db, target);
  return { ids: asks.map((ask) => ask.id), incomplete };
}

describe("readConversationWaitingAsks", () => {
  test("a Codex transcript selects its own filer when Claude Code uses the same native id", async () => {
    const rows = [
      storedAsk("1"),
      storedAsk("2", { filedByAgentId: `com.openai.codex:conv:${CONVERSATION}` }),
    ];
    expect(await readIds(rows, { ...TARGET, harness: "codex" })).toEqual({
      ids: ["2"],
      incomplete: false,
    });
  });

  test("returns only the safe fields of an Ask the conversation waits on", async () => {
    const { db } = databaseWith([storedAsk("1")]);

    expect(await readConversationWaitingAsks(db, TARGET)).toEqual({
      asks: [
        {
          id: "1",
          shortId: "ask#1",
          title: "Title 1",
          question: "Question 1",
          routingTarget: OPERATOR,
        },
      ],
      incomplete: false,
    });
  });

  test("reports a complete zero when the conversation filed nothing", async () => {
    expect(await readIds([])).toEqual({ ids: [], incomplete: false });
  });

  describe("wait marker", () => {
    test("a later verified wait can follow a nonblocking or legacy create", async () => {
      expect(
        await readIds([
          storedAsk("1", { waitMarker: "false", adoptedMarker: "true" }),
          storedAsk("2", { waitMarker: null, adoptedMarker: "true" }),
          storedAsk("3", { waitMarker: "false", adoptedMarker: '"true"' }),
          storedAsk("4", { waitMarker: "false", adoptedMarker: "true", state: "closed" }),
          storedAsk("5", { waitMarker: "false", adoptedMarker: "true", filedByAgentId: "other" }),
          storedAsk("6", { waitMarker: "true", adoptedMarker: "true" }),
        ])
      ).toEqual({ ids: ["1", "2", "6"], incomplete: false });
    });

    test("an unrecorded foreground wait cannot be distinguished from a receipt alone", async () => {
      const candidate = { waitMarker: "false", hasReceipt: true };
      const rows = [storedAsk("1", candidate)];
      expect(await readIds(rows)).toEqual({ ids: [], incomplete: true });
      expect(await readIds([...rows, storedAsk("2")])).toEqual({ ids: ["2"], incomplete: true });
      expect(await readIds([storedAsk("1", { ...candidate, adoptedMarker: "true" })])).toEqual({
        ids: ["1"],
        incomplete: false,
      });
    });

    test("a receipt on another route cannot become an operator wait", async () => {
      const row = storedAsk("1", { waitMarker: "false", hasReceipt: true, routingTarget: "peer" });
      expect(await readIds([row])).toEqual({ ids: [], incomplete: false });
    });

    test("false means the create did not block", async () => {
      expect(await readIds([storedAsk("1", { waitMarker: "false" })])).toEqual({
        ids: [],
        incomplete: false,
      });
    });

    test.each([null, '"true"', "1", "null"])("%p is unknown, not a wait", async (waitMarker) => {
      expect(await readIds([storedAsk("1"), storedAsk("2", { waitMarker })])).toEqual({
        ids: ["1"],
        incomplete: true,
      });
    });
  });

  describe("lifecycle and kind", () => {
    test.each(["detected", "classified", "routed", "suspended"])(
      "an Ask in state %s is waiting",
      async (state) => {
        expect(await readIds([storedAsk("1", { state })])).toEqual({
          ids: ["1"],
          incomplete: false,
        });
      }
    );

    test.each(["responded", "closed", "cancelled", "expired"])(
      "an Ask in state %s is neither waiting nor unknown",
      async (state) => {
        const rows = [storedAsk("1", { state }), storedAsk("2", { state, waitMarker: null })];
        expect(await readIds(rows)).toEqual({ ids: [], incomplete: false });
      }
    );

    test("a notice is neither waiting nor unknown", async () => {
      const kind = "coordination.notify";
      const rows = [storedAsk("1", { kind }), storedAsk("2", { kind, waitMarker: null })];
      expect(await readIds(rows)).toEqual({ ids: [], incomplete: false });
    });
  });

  describe("filer identity", () => {
    test.each([
      ["another provider with the same id", `com.openai.codex:conv:${CONVERSATION}`],
      ["another scope", `com.anthropic.claude-code:proc:${CONVERSATION}`],
      ["a subagent of the conversation", `${FILER}/task:a1`],
      ["a longer id", `${FILER}0`],
      ["no filer", null],
    ])("leaves out an Ask filed by %s", async (_label, filedByAgentId) => {
      expect(await readIds([storedAsk("1", { filedByAgentId })])).toEqual({
        ids: [],
        incomplete: false,
      });
    });

    test.each([
      ["an unsupported harness", { harness: "minsky_native" }],
      ["an inherited property name as harness", { harness: "constructor" }],
      ["an empty id", { agentSessionId: "" }],
      ["an id with a space", { agentSessionId: `${CONVERSATION} ` }],
      ["an id with a parent suffix", { agentSessionId: `${CONVERSATION}@${FILER}` }],
      ["a subagent id", { agentSessionId: `${CONVERSATION}/task:a1` }],
      ["an id that is a whole agent id", { agentSessionId: FILER }],
    ])("%s is incomplete and asks the database nothing", async (_label, overrides) => {
      const { db, statements } = databaseWith([storedAsk("1")]);

      const result = await readConversationWaitingAsks(db, { ...TARGET, ...overrides });

      expect(result).toEqual({ asks: [], incomplete: true });
      expect(statements).toEqual([]);
    });
  });

  describe("project", () => {
    test("leaves out another project's Ask", async () => {
      expect(await readIds([storedAsk("1", { projectId: OTHER_PROJECT })])).toEqual({
        ids: [],
        incomplete: false,
      });
    });

    test("an Ask without a project is unknown, unless it did not block", async () => {
      expect(await readIds([storedAsk("1", { projectId: null })])).toEqual({
        ids: [],
        incomplete: true,
      });
      expect(await readIds([storedAsk("1", { projectId: null, waitMarker: "false" })])).toEqual({
        ids: [],
        incomplete: false,
      });
    });

    test("an unknown transcript project cannot authorize a cross-project read", async () => {
      // Even with a matching provider address, the project boundary is missing.
      const { db, statements } = databaseWith([
        storedAsk("1"),
        storedAsk("2", { projectId: null }),
      ]);
      expect(await readConversationWaitingAsks(db, { ...TARGET, projectId: null })).toEqual({
        asks: [],
        incomplete: true,
      });
      expect(statements).toHaveLength(0);
    });
  });

  test("puts operator Asks first and keeps the stored order within each group", async () => {
    const rows = [
      storedAsk("1", { routingTarget: null }),
      storedAsk("2"),
      storedAsk("3", { routingTarget: "com.openai.codex:conv:peer" }),
      storedAsk("4"),
    ];
    expect((await readIds(rows)).ids).toEqual(["2", "4", "1", "3"]);
  });

  describe("database", () => {
    test("sends one read, narrowed to the filer, project, open states and ordered", async () => {
      const { db, statements } = databaseWith([storedAsk("1"), storedAsk("2")]);

      await readConversationWaitingAsks(db, TARGET);

      expect(statements).toHaveLength(1);
      const [statement] = statements;
      expect(statement?.sql).toStartWith("select ");
      expect(statement?.sql).toContain('order by "asks"."created_at" asc, "asks"."id" asc');
      expect(statement?.params).toEqual(
        expect.arrayContaining([
          FILER,
          PROJECT,
          "coordination.notify",
          "suspended",
          "conversationWaitAtCreate",
          "conversationWaitAdopted",
          "blockingWaitDigest",
        ])
      );
      expect(statement?.params).not.toContain("responded");
    });

    test("does not select the answer or the whole metadata", async () => {
      const { db, statements } = databaseWith([]);

      await readConversationWaitingAsks(db, TARGET);

      const selected = statements[0]?.sql.split(" from ")[0] ?? "";
      expect(selected).toContain('"question"');
      expect(selected).not.toContain('"response"');
      expect(selected).not.toMatch(/"metadata"(?! ->)/);
    });

    test("lets a database failure reach the caller", async () => {
      const db = drizzle(async () => {
        throw new Error("connection lost");
      }) as unknown as PostgresJsDatabase;

      const failure = await readConversationWaitingAsks(db, TARGET).then(
        () => null,
        (error: unknown) => error
      );

      expect(failure).toBeInstanceOf(Error);
    });
  });
});
