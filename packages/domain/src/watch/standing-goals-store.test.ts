/**
 * Where a look at the main goals reads and writes (mt#6195): the row a chat receives, the
 * statement that writes it once, the switch, and the file between looks. All data is made up.
 */
import { describe, expect, test } from "bun:test";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { MAX_WAKE_BODY_CHARS } from "../ask/wake-pending-repository";
import { parseStandstillKey, standstillKey, type GoalMessage } from "./standing-goals-speak";
import {
  advanceNotice,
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
  key: standstillKey("mt#10", 1_766_390_400_000, CONVERSATION),
  goalId: "mt#10",
  chat: "Area supervisor",
  conversationId: CONVERSATION,
  text: "Your main goal mt#10 has not moved.",
};

const FIRST_KEY = standstillKey("mt#10", 1, CONVERSATION);
const SECOND_KEY = standstillKey("mt#20", 2, CONVERSATION);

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

  test("a registered Codex notice uses its own app and stores the exact step IDs", async () => {
    const owner = {
      area: "rules",
      app: "codex" as const,
      holder: CONVERSATION,
      since: "2025-12-01T00:00:00Z",
    };
    const notice = { chat: "Rules supervisor", stepIds: ["mt#11"], owner };
    const { db, seen } = fakeDatabase([{ id: "row-1" }]);
    // A registered recipient key includes the holder's term, just like the hourly sender.
    const key = standstillKey(
      MESSAGE.goalId,
      1,
      `${CONVERSATION}:codex:rules:${Date.parse(owner.since)}`
    );
    const message = { ...MESSAGE, key, chat: notice.chat, notice };
    await insertMessage(db, message);
    const address = `com.openai.codex:conv:${CONVERSATION}`;
    expect(seen[0]?.params).toContain(address);
    expect(seen[0]?.params).toContain(
      JSON.stringify({
        ...wakePayload(message, address),
        notice,
      })
    );
  });

  test("a registered Grok notice uses the Grok agent address and round-trips through queryTold", async () => {
    const owner = {
      area: "rules",
      app: "grok" as const,
      holder: CONVERSATION,
      since: "2025-12-01T00:00:00Z",
    };
    const notice = { chat: "Rules supervisor", stepIds: ["mt#11"], owner };
    const recipient = `${CONVERSATION}:grok:rules:${Date.parse(owner.since)}`;
    const key = standstillKey(MESSAGE.goalId, 1, recipient);
    const message = { ...MESSAGE, key, chat: notice.chat, notice };
    const address = `com.spacex.grok:conv:${CONVERSATION}`;

    const writer = fakeDatabase([{ id: "row-1" }]);
    await insertMessage(writer.db, message);
    expect(writer.seen[0]?.params).toContain(address);

    const payload = wakePayload(message, address);
    const toldMs = Date.parse("2026-12-25T12:00:00Z");
    const reader = fakeDatabase([
      {
        key,
        id: "11111111-1111-4111-8111-111111111124",
        copies: 1,
        told: toldMs,
        picked_up: null,
        agent: address,
        payload,
      },
    ]);
    const record = (await queryTold(reader.db, key)).get(key);
    expect(reader.seen[0]?.params).toContain(address);
    expect(record?.uncertain).toBeUndefined();
    expect(record?.notice).toEqual(notice);
    expect(record?.agent).toBe(address);
  });

  test("a text that is too long is cut, so that the row is not dropped as a whole", () => {
    const long = wakePayload({ ...MESSAGE, text: "x".repeat(2 * MAX_WAKE_BODY_CHARS) }, AGENT);
    expect(long.reviewBody).toHaveLength(MAX_WAKE_BODY_CHARS);
  });
});

describe("atomic standstill transitions", () => {
  const notice = { chat: MESSAGE.chat, stepIds: ["mt#12"] };
  const payload = { ...wakePayload(MESSAGE, AGENT), notice };
  const told = Date.parse("2026-12-25T12:00:00Z");
  const row = {
    key: MESSAGE.key,
    id: "11111111-1111-4111-8111-111111111123",
    copies: 1,
    told,
    picked_up: told,
    agent: AGENT,
    payload,
  };

  test("a drained message is not a receipt and cannot be paused", async () => {
    const { db, seen } = fakeDatabase([row]);
    const record = (await queryTold(db)).get(MESSAGE.key);
    if (!record) throw new Error("no notice");
    expect(record.receivedMs).toBeUndefined();
    expect(await advanceNotice(db, record, "pause")).toBe(false);
    expect(seen).toHaveLength(1);
  });

  test("a receipt confirmed during the start records the exact time the claim will use", async () => {
    const { db, seen } = fakeDatabase([row]);
    const record = (await queryTold(db)).get(MESSAGE.key);
    if (!record) throw new Error("no notice");
    const at = told + 125;
    expect(await advanceNotice(db, record, "receive", at)).toBe(true);
    expect(seen[1]?.params).toContain(at);
  });

  test("claim once by receipt and row identity, with a lost race allowing the start", async () => {
    const delivered = { ...row, payload: { ...payload, receivedMs: told } };
    const record = (await queryTold(fakeDatabase([delivered]).db)).get(MESSAGE.key);
    if (!record) throw new Error("no notice");
    expect(record.receivedMs).toBe(told);
    const winner = fakeDatabase([{ id: row.id }]);
    expect(await advanceNotice(winner.db, record, "pause")).toBe(true);
    expect(winner.seen[0]?.params).toContain(row.id);
    expect(winner.seen[0]?.params).toContain(MESSAGE.key);
    expect(winner.seen[0]?.text).toContain("update wake_pending");
    expect(winner.seen[0]?.text).toContain("paused");
    expect(winner.seen[0]?.text).toContain("drained_at is null");
    expect(winner.seen[0]?.text).toContain("drained_at is not null");
    expect(await advanceNotice(fakeDatabase([]).db, record, "pause")).toBe(false);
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

  test("a notice cannot create a conflicting copy under another recipient's key", async () => {
    const { db, seen } = fakeDatabase([]);
    const other = "22222222-2222-4222-8222-222222222222";

    await expect(
      insertMessage(db, {
        ...MESSAGE,
        conversationId: other,
        notice: { chat: MESSAGE.chat, stepIds: ["mt#11"] },
      })
    ).rejects.toThrow("does not address");

    expect(seen).toHaveLength(0);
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
  const TOLD = Date.parse("2026-12-22T16:00:00Z");

  test("each standstill with the time it was told and the time it was picked up", async () => {
    // The driver gives a bigint as text.
    const { db, seen } = fakeDatabase([
      { key: FIRST_KEY, told: String(TOLD), picked_up: null },
      { key: SECOND_KEY, told: TOLD + 3_600_000, picked_up: String(TOLD + 3_840_000) },
    ]);
    const told = await queryTold(db);
    expect(seen[0]?.params).toContain("main-goal:%");
    expect(told.get(FIRST_KEY)).toEqual({ key: FIRST_KEY, toldMs: TOLD, pickedUpMs: null });
    expect(told.get(SECOND_KEY)).toEqual({
      key: SECOND_KEY,
      toldMs: TOLD + 3_600_000,
      pickedUpMs: TOLD + 3_840_000,
    });
  });

  test("a hook reads only its own key and checks for newer notices to the same holder", async () => {
    const recipient = `${CONVERSATION}:codex:rules:1764547200000`;
    const key = standstillKey(MESSAGE.goalId, 1, recipient);
    const { db, seen } = fakeDatabase([{ key, told: TOLD, picked_up: null }]);

    const told = await queryTold(db, key);

    expect(told.get(key)?.toldMs).toBe(TOLD);
    expect(seen).toHaveLength(1);
    const [statement] = seen;
    expect(statement?.params).toContain(key);
    expect(statement?.params).toContain(`main-goal:${MESSAGE.goalId}:`);
    expect(statement?.params).toContain(recipient);
    expect(statement?.text).toContain("where ask_id =");
    expect(statement?.text).toContain("not exists");
    expect(statement?.text).toContain("having min(");
    expect(statement?.text).not.toContain("jsonb_agg");
    expect(statement?.params).toContain(`com.openai.codex:conv:${CONVERSATION}`);
    expect(statement?.text).toContain("drained_at is null");
    expect(statement?.text).toContain("drained_at is not null");
    expect(statement?.text).toContain("ask_id >=");
    expect(statement?.text).toContain("ask_id < ");
  });

  test("a malformed hook key cannot fall back to the hourly history", async () => {
    const { db, seen } = fakeDatabase([]);

    const told = await queryTold(db, "broken");

    expect(told.size).toBe(0);
    expect(seen).toHaveLength(0);
  });

  test("the times are asked for as numbers, not as text the driver formats", async () => {
    const { db, seen } = fakeDatabase([]);
    await queryTold(db);
    expect(seen[0]?.text).toContain("(extract(epoch from min(emitted_at)) * 1000)::bigint as told");
    expect(seen[0]?.text).toContain("(extract(epoch from min(drained_at)) * 1000)::bigint");
  });

  test("one validated snapshot survives a read, conflicting deliveries cannot authorize a pause", async () => {
    const notice = { chat: MESSAGE.chat, stepIds: ["mt#11"] };
    const payload = { ...wakePayload(MESSAGE, AGENT), notice };
    const row = { key: MESSAGE.key, told: TOLD, picked_up: TOLD, agent: AGENT, payload };
    const { db } = fakeDatabase([{ ...row, copies: 1 }]);
    expect((await queryTold(db)).get(MESSAGE.key)?.notice).toEqual(notice);
    for (const bad of [
      { ...row, copies: 2 },
      { ...row, agent: "shared" },
      { ...row, payload: { ...payload, askId: "other" } },
    ]) {
      const record = (await queryTold(fakeDatabase([bad]).db)).get(MESSAGE.key);
      expect(record?.notice).toBeUndefined();
      expect(record?.uncertain).toBe(true);
    }
  });

  test("a time that cannot be read fails the read", async () => {
    for (const told of ["soon", "", "2026-12-22 16:00:00+00"]) {
      const { db } = fakeDatabase([{ key: FIRST_KEY, told, picked_up: null }]);
      await expect(queryTold(db)).rejects.toThrow("not a time");
    }
  });
});

describe("the key of a standstill", () => {
  test("it is read back into the goal, the moment and the chat", () => {
    expect(parseStandstillKey(MESSAGE.key)).toEqual({
      goalId: "mt#10",
      sinceMs: 1_766_390_400_000,
      conversationId: CONVERSATION,
    });
  });

  test("a key of another kind, or one without a chat, is none", () => {
    expect(parseStandstillKey("aaaaaaaa-0000-4000-8000-000000000001")).toBeNull();
    expect(parseStandstillKey("main-goal:mt#10:5")).toBeNull();
    expect(parseStandstillKey(`main-goal:mt#10:soon:${CONVERSATION}`)).toBeNull();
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
