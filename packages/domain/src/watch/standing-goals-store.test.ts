/**
 * Where a look at the main goals reads and writes (mt#6195): the row a chat receives, the
 * statement that writes it once, the switch, and the file between looks. All data is made up.
 */
import { describe, expect, test } from "bun:test";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { MAX_WAKE_BODY_CHARS } from "../ask/wake-pending-repository";
import type { GoalMessage } from "./standing-goals-speak";
import {
  insertMessage,
  MESSAGES_SETTING,
  parseMemory,
  queryTold,
  readMessagesSwitch,
  switchFrom,
  wakePayload,
} from "./standing-goals-store";

const CONVERSATION = "11111111-1111-4111-8111-111111111111";
const AGENT = `com.anthropic.claude-code:conv:${CONVERSATION}`;
const MESSAGE: GoalMessage = {
  key: "main-goal:mt#10:1766390400000",
  goalId: "mt#10",
  chat: "Area supervisor",
  conversationId: CONVERSATION,
  text: "Your main goal mt#10 has not moved.",
};

const FIRST_KEY = "main-goal:mt#10:1";

/** A database that records each statement and answers with `rows`. */
function fakeDatabase(rows: unknown[]) {
  const dialect = new PgDialect();
  const seen: Array<{ text: string; params: unknown[] }> = [];
  const db = {
    execute: async (query: SQL) => {
      const built = dialect.sqlToQuery(query);
      seen.push({ text: built.sql.replace(/\s+/g, " ").trim(), params: built.params });
      return rows;
    },
  } as unknown as PostgresJsDatabase;
  return { db, seen };
}

describe("the row a chat receives", () => {
  test("it is addressed to the conversation and carries the text, with no ask behind it", () => {
    expect(wakePayload(MESSAGE, AGENT)).toEqual({
      kind: "goal.standstill",
      askId: MESSAGE.key,
      agentId: AGENT,
      parentTaskId: "mt#10",
      reviewBody: MESSAGE.text,
      reviewState: "standing-still",
      reviewAuthor: "minsky:main-goal-check",
      prNumber: 0,
    });
  });

  test("a text that is too long is cut, so that the row is not dropped as a whole", () => {
    const long = wakePayload({ ...MESSAGE, text: "x".repeat(2 * MAX_WAKE_BODY_CHARS) }, AGENT);
    expect(long.reviewBody).toHaveLength(MAX_WAKE_BODY_CHARS);
  });
});

describe("writing it once", () => {
  test("one statement that writes only when no row has the key", async () => {
    const { db, seen } = fakeDatabase([{ id: "row-1" }]);
    expect(await insertMessage(db, MESSAGE)).toBe(true);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.text).toContain("insert into wake_pending (agent_id, ask_id, payload_json)");
    expect(seen[0]?.text).toContain("pg_try_advisory_xact_lock(hashtext(");
    expect(seen[0]?.text).toContain("not exists (select 1 from wake_pending where ask_id =");
    expect(seen[0]?.params).toContain(AGENT);
    expect(seen[0]?.params).toContain(MESSAGE.key);
  });

  test("when the row is there already, it says that it wrote nothing", async () => {
    const { db } = fakeDatabase([]);
    expect(await insertMessage(db, MESSAGE)).toBe(false);
  });

  test("a chat without a conversation id is refused, not written to nobody", async () => {
    const { db, seen } = fakeDatabase([]);
    await expect(insertMessage(db, { ...MESSAGE, conversationId: "chat 3" })).rejects.toThrow(
      "no conversation id"
    );
    expect(seen).toEqual([]);
  });
});

describe("reading what was told", () => {
  test("each standstill with the time it was told and the time it was picked up", async () => {
    const { db, seen } = fakeDatabase([
      { key: FIRST_KEY, told: "2026-12-22T16:00:00Z", picked_up: null },
      {
        key: "main-goal:mt#20:2",
        told: new Date("2026-12-22T17:00:00Z"),
        picked_up: "2026-12-22T17:04:00Z",
      },
    ]);
    const told = await queryTold(db);
    expect(seen[0]?.params).toContain("main-goal:%");
    expect(told.get(FIRST_KEY)).toEqual({
      key: FIRST_KEY,
      toldMs: Date.parse("2026-12-22T16:00:00Z"),
      pickedUpMs: null,
    });
    expect(told.get("main-goal:mt#20:2")?.pickedUpMs).toBe(Date.parse("2026-12-22T17:04:00Z"));
  });

  test("a time that cannot be read fails the read", async () => {
    const { db } = fakeDatabase([{ key: FIRST_KEY, told: "soon", picked_up: null }]);
    await expect(queryTold(db)).rejects.toThrow("not a time");
  });
});

describe("the switch", () => {
  test("only an explicit false is off", () => {
    expect(switchFrom(false)).toEqual({ state: "off" });
    expect(switchFrom(true)).toEqual({ state: "on" });
    expect(switchFrom(undefined)).toEqual({ state: "on" });
    expect(switchFrom("no").state).toBe("unknown");
  });

  test("it is read anew each time, so a change needs no restart", async () => {
    let value: unknown = true;
    const load = async () => ({
      has: (path: string) => path === MESSAGES_SETTING,
      get: <T>() => value as T,
    });
    expect(await readMessagesSwitch(load)).toEqual({ state: "on" });
    value = false;
    expect(await readMessagesSwitch(load)).toEqual({ state: "off" });
  });

  test("a configuration that cannot be read is unknown, never on", async () => {
    const result = await readMessagesSwitch(async () => {
      throw new Error("bad yaml");
    });
    expect(result).toEqual({ state: "unknown", reason: expect.stringContaining("bad yaml") });
  });

  test("an unset key is on", async () => {
    const load = async () => ({ has: () => false, get: <T>() => undefined as T });
    expect(await readMessagesSwitch(load)).toEqual({ state: "on" });
  });
});

describe("the file between looks", () => {
  test("it is read back as it was written", () => {
    const memory = {
      lastLookMs: 5,
      marks: { "Area supervisor": "mt#10" },
      gaps: [{ fromMs: 1, toMs: 5 }],
      markChanges: [],
    };
    expect(parseMemory(JSON.stringify(memory))).toEqual(memory);
  });

  test("a file that is not a record of looks fails the read", () => {
    expect(() => parseMemory("[]")).toThrow("no time of the last look");
    expect(() => parseMemory("{")).toThrow();
  });
});
