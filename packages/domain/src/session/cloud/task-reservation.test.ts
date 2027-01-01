import { describe, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/postgres-js";
import type { Sql } from "postgres";
import type { SessionRecord } from "../types";
import {
  postgresTaskReservationStore,
  reserveTaskWorkspace,
  type TaskReservationStore,
} from "./task-reservation";

test("only the outer commit can authorize a provider launch", async () => {
  // Keep Drizzle's actual transaction boundary. The client only supplies begin,
  // so trying to open a savepoint or issue a query would fail this test.
  const client = {
    options: { parsers: {}, serializers: {} },
    begin: (run: (tx: object) => Promise<void>) => run({}),
  };
  const db = drizzle(client as unknown as Sql);
  expect(() => postgresTaskReservationStore(db)).not.toThrow();
  await db.transaction(async (tx) => {
    expect(() => postgresTaskReservationStore(tx)).toThrow("top-level");
  });
});

const primary = "10000000-0000-4000-8000-000000000001";
const secondary = "20000000-0000-4000-8000-000000000002";
const taskId = "mt#170";

function proposal(sessionId = primary, task = taskId): SessionRecord {
  return {
    sessionId,
    projectId: "30000000-0000-4000-8000-000000000003",
    repoName: "example",
    repoUrl: "https://example.invalid/sample/repo",
    taskId: task,
    createdAt: "2026-01-01T00:00:00.000Z",
  };
}

/** Each connection holds its own staged write and shares only locks and committed rows. */
function fixture() {
  const rows: SessionRecord[] = [];
  const locks = new Set<string>();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const calls: string[] = [];
  type Mode = "normal" | "pause" | "throw-lock" | "throw-read" | "throw-write" | "lose-reply";
  const connection = (mode: Mode = "normal"): TaskReservationStore => ({
    async transaction(decide) {
      let held: string | undefined;
      let staged: SessionRecord | undefined;
      calls.push("begin");
      try {
        const result = await decide({
          async tryLock(task) {
            calls.push(`lock ${task}`);
            if (mode === "throw-lock") throw new Error("lock failed");
            if (locks.has(task)) return false;
            locks.add(task);
            held = task;
            return true;
          },
          async findWorkspace(task) {
            calls.push(`read ${task}`);
            if (mode === "throw-read") throw new Error("lookup failed");
            return rows.find((row) => row.taskId === task)?.sessionId;
          },
          async insert(record) {
            calls.push(`insert ${record.taskId}`);
            if (mode === "throw-write") throw new Error("write failed");
            staged = record;
          },
        });
        if (mode === "pause") {
          entered.resolve();
          await release.promise;
        }
        if (staged) rows.push(staged);
        if (mode === "lose-reply") throw new Error("reply lost");
        return result;
      } finally {
        if (held) locks.delete(held);
      }
    },
  });
  return { rows, entered, release, calls, connection };
}

describe("reserveTaskWorkspace", () => {
  test("only a committed creator can proceed while another task is independent", async () => {
    const { rows, entered, release, calls, connection } = fixture();
    const first = reserveTaskWorkspace(connection("pause"), proposal());
    let returned = false;
    const observed = first.then((value) => {
      returned = true;
      return value;
    });
    try {
      await entered.promise;
      expect(returned).toBe(false);
      expect(rows).toHaveLength(0);
      const contender = { ...proposal(secondary), projectId: secondary };
      expect(await reserveTaskWorkspace(connection(), contender)).toEqual({ kind: "busy" });
      expect(calls).toEqual([
        "begin",
        "lock mt#170",
        "read mt#170",
        "insert mt#170",
        "begin",
        "lock mt#170",
      ]);
      expect(await reserveTaskWorkspace(connection(), proposal(secondary, "mt#171"))).toEqual({
        kind: "reserved",
        workspaceId: secondary,
      });
      expect(rows.map((row) => row.taskId)).toEqual(["mt#171"]);
      expect(returned).toBe(false);
    } finally {
      release.resolve();
    }
    expect(await observed).toEqual({ kind: "reserved", workspaceId: primary });
    expect(rows.filter((row) => row.taskId === taskId)).toEqual([proposal()]);
    for (const id of [primary, secondary]) {
      expect(await reserveTaskWorkspace(connection(), proposal(id))).toEqual({
        kind: "existing",
        workspaceId: primary,
      });
    }
    expect(rows).toHaveLength(2);
  });

  test("qualified aliases match an existing local workspace across projects", async () => {
    const { rows, connection, calls } = fixture();
    rows.push({ ...proposal(primary, "md#170"), projectId: undefined });
    expect(await reserveTaskWorkspace(connection(), proposal(secondary, "#170"))).toEqual({
      kind: "existing",
      workspaceId: primary,
    });
    expect(calls).toEqual(["begin", "lock md#170", "read md#170"]);
    expect(rows).toHaveLength(1);
  });

  test("the canonical task, workspace and project are fixed before the transaction", async () => {
    const { rows, connection } = fixture();
    const record = proposal(primary, " 170 ");
    const result = reserveTaskWorkspace(connection(), record);
    record.taskId = "mt#other";
    record.sessionId = secondary;
    record.projectId = secondary;
    expect(await result).toEqual({ kind: "reserved", workspaceId: primary });
    expect(rows).toEqual([proposal(primary, "md#170")]);
  });

  test("a commit without a reply is never retried or taken over", async () => {
    const { rows, calls, connection } = fixture();
    await expect(reserveTaskWorkspace(connection("lose-reply"), proposal())).rejects.toThrow(
      "reply lost"
    );
    expect(calls.filter((step) => step === "begin")).toHaveLength(1);
    expect(await reserveTaskWorkspace(connection(), proposal(secondary))).toEqual({
      kind: "existing",
      workspaceId: primary,
    });
    expect(rows).toEqual([proposal()]);
  });

  for (const [mode, failure] of [
    ["throw-lock", "lock failed"],
    ["throw-read", "lookup failed"],
    ["throw-write", "write failed"],
  ] as const) {
    test(`${failure} leaves no reservation`, async () => {
      const { connection, rows, calls } = fixture();
      await expect(reserveTaskWorkspace(connection(mode), proposal())).rejects.toThrow(failure);
      expect(rows).toHaveLength(0);
      expect(calls.filter((step) => step === "begin")).toHaveLength(1);
    });
  }

  test("missing or invalid task and workspace identity never reach storage", async () => {
    const { connection, calls } = fixture();
    for (const record of [
      { ...proposal(), taskId: undefined },
      proposal(primary, " "),
      proposal(primary, "invalid/id"),
      proposal(" "),
      { ...proposal(), projectId: "" },
    ]) {
      await expect(reserveTaskWorkspace(connection(), record)).rejects.toThrow("identity");
    }
    expect(calls).toEqual([]);
  });
});
