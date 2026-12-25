/**
 * Regression test for mt#1025: ensure the session.pr.merge adapter
 * threads taskService and gitService from its DI deps into the
 * SessionMergeDependencies shape passed to mergeSessionPr.
 *
 * The bug: createSessionPrMergeCommand built a deps object with only
 * { sessionDB, persistenceProvider }. mt#972 Part 3 (209d95fee) had
 * removed the createConfiguredTaskService fallback in mergeSessionPr,
 * so every session_pr_merge call threw "taskService is required" until
 * this test's target (buildSessionMergeDeps) was fixed.
 *
 * mt#1475: also verifies that an explicit askRepository stub is threaded
 * through so the domain layer can emit quality.review Asks before merge.
 */

import { describe, it, expect } from "bun:test";
import { Database, type SQLQueryBindings } from "bun:sqlite";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import type { SQL } from "drizzle-orm";
import { buildSessionMergeDeps } from "./workflow-commands";
import { FakeAskRepository } from "@minsky/domain/ask/repository";
import { MergeTurn } from "@minsky/domain/session/merge-turn/merge-turn";

// Exercise the recursive statement against an isolated graph, including cycles.
function goalReader(db: Database) {
  const dialect = new SQLiteSyncDialect();
  const tx = {
    execute(query: SQL) {
      const { sql, params } = dialect.sqlToQuery(query);
      if (sql.includes("set_config")) return [];
      return db.query(sql).all(...(params as SQLQueryBindings[]));
    },
  };
  const connection = {
    transaction: (run: (executor: typeof tx) => Promise<string[]>) => run(tx),
  };
  const deps = buildSessionMergeDeps({} as Parameters<typeof buildSessionMergeDeps>[0], {
    has: (key) => key === "persistence",
    get: () => ({ getDatabaseConnection: async () => connection }),
  });
  const read = deps.readGoalsWithoutSteps;
  if (!read) throw new Error("Missing merge goal reader");
  return (taskId: string) => read(taskId, new AbortController().signal);
}

function graph() {
  const db = new Database(":memory:");
  db.run(`
    create table tasks(id text primary key, status text, tags text);
    create table task_relationships(from_task_id text, to_task_id text, type text);
    create unique index one_parent on task_relationships(from_task_id) where type = 'parent';
    insert into tasks values
      ('step','DONE',null), ('middle','CLOSED',null),
      ('first','IN-PROGRESS','["main-goal:a"]'), ('outer','TODO','["main-goal:b"]'),
      ('other','TODO','["main-goal:c"]'), ('closed','DONE','["main-goal:d"]'),
      ('unmarked','TODO','["main-goal: "]');
    insert into task_relationships values
      ('step','middle','parent'), ('middle','closed','parent'),
      ('closed','first','parent'), ('first','unmarked','parent'),
      ('unmarked','outer','parent'), ('step','other','depends');
  `);
  return db;
}

describe("merge goal reader", () => {
  it("finds the last open goal and ignores closed, unrelated and unmarked ancestors", async () => {
    using db = graph();
    expect(await goalReader(db)("step")).toEqual(["first"]);
  });

  it("terminates on a parent cycle and counts the open tasks in it", async () => {
    using db = graph();
    db.run("insert into task_relationships values ('outer','step','parent')");
    expect(await goalReader(db)("step")).toEqual([]);
  });

  it("counts a blocked sibling", async () => {
    using db = graph();
    db.run(`
      insert into tasks values ('sibling','BLOCKED',null);
      insert into task_relationships values ('sibling','middle','parent');
    `);
    expect(await goalReader(db)("step")).toEqual([]);
  });

  it("counts nested open tasks even under closed tasks", async () => {
    using db = graph();
    db.run(`
      insert into tasks values ('nested','TODO',null);
      insert into task_relationships values ('nested','closed','parent');
    `);
    expect(await goalReader(db)("step")).toEqual([]);
  });

  it("rejects incomplete graphs and unconfirmed task completion", async () => {
    using db = graph();
    const read = goalReader(db);
    await expect(read("absent")).rejects.toThrow();
    await expect(read("other")).rejects.toThrow();
    db.run("insert into task_relationships values ('unknown','first','parent')");
    await expect(read("step")).rejects.toThrow();
  });
});

describe("buildSessionMergeDeps (mt#1025)", () => {
  it("threads taskService, gitService, and sessionDB from DI deps", () => {
    const stubTaskService = { marker: "task" } as any;
    const stubGitService = { marker: "git" } as any;
    const stubSessionProvider = { marker: "persistence" } as any;

    const mergeDeps = buildSessionMergeDeps(
      {
        sessionProvider: stubSessionProvider,
        taskService: stubTaskService,
        gitService: stubGitService,
      } as any,
      undefined
    );

    expect(mergeDeps.taskService).toBe(stubTaskService);
    expect(mergeDeps.gitService).toBe(stubGitService);
    expect(mergeDeps.sessionDB).toBe(stubSessionProvider);
    expect(mergeDeps.persistenceProvider).toBeUndefined();
  });

  it("reads persistenceProvider from the container when registered", () => {
    const stubPersistence = { marker: "persistence" } as any;
    const container = {
      has: (key: string) => key === "persistence",
      get: (key: string) => (key === "persistence" ? stubPersistence : undefined),
    };

    const mergeDeps = buildSessionMergeDeps(
      { sessionProvider: {}, taskService: {}, gitService: {} } as any,
      container
    );

    expect(mergeDeps.persistenceProvider).toBe(stubPersistence);
  });

  it("omits persistenceProvider when the container has no persistence binding", () => {
    const container = {
      has: () => false,
      get: () => undefined,
    };

    const mergeDeps = buildSessionMergeDeps(
      { sessionProvider: {}, taskService: {}, gitService: {} } as any,
      container
    );

    expect(mergeDeps.persistenceProvider).toBeUndefined();
  });

  it("threads askRepository stub through when provided (mt#1475)", () => {
    const stubAskRepo = new FakeAskRepository();

    const mergeDeps = buildSessionMergeDeps(
      { sessionProvider: {}, taskService: {}, gitService: {} } as any,
      undefined,
      stubAskRepo
    );

    expect(mergeDeps.askRepository).toBe(stubAskRepo);
  });

  it("omits askRepository when not provided", () => {
    const mergeDeps = buildSessionMergeDeps(
      { sessionProvider: {}, taskService: {}, gitService: {} } as any,
      undefined
    );

    expect(mergeDeps.askRepository).toBeUndefined();
  });

  it("hands on the caller's cancellation and progress, and a merge turn", () => {
    const { signal: callSignal } = new AbortController();
    const onProgress = () => {};

    const mergeDeps = buildSessionMergeDeps(
      { sessionProvider: {}, taskService: {}, gitService: {} } as any,
      undefined,
      undefined,
      { callSignal, onProgress }
    );

    expect(mergeDeps.signal).toBe(callSignal);
    expect(mergeDeps.onProgress).toBe(onProgress);
    expect(mergeDeps.mergeTurn).toBeInstanceOf(MergeTurn);
  });
});
