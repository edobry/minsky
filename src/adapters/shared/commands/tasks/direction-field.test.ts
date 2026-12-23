/**
 * The field `directions` in the answers of the task commands: what it holds and
 * when it is shown. Every text is made up.
 */
import { describe, test, expect } from "bun:test";
import { FakeTaskService } from "@minsky/domain/tasks/fake-task-service";
import type { Task } from "@minsky/domain/tasks/types";
import { directionsField, type DirectionFieldDeps } from "./direction-field";
import { createDirectionShown, DIRECTION_SHOW_AGAIN_MS } from "./direction-shown";

const HEADING = "## Direction (Eugene's words)";
const LIST = [
  HEADING,
  "",
  "### D1. Boats are painted before they are launched",
  "> paint every boat before it goes into the water",
  "— 2026-03-02 10:15 EST, chat harbor-1",
  "State: decided.",
  "### D2. One ledger for all moorings",
  "> keep a single ledger for the moorings",
  "— 2026-03-04 09:00 EST, ask#12",
  "State: leaning.",
  "Carried by: nobody.",
].join("\n");

const umbrella: Task = { id: "mt#100", title: "Harbour", status: "IN-PROGRESS", spec: LIST };
const child: Task = {
  id: "mt#101",
  title: "Paint the dinghies",
  status: "READY",
  spec: "## Summary\n",
};
const loner: Task = { id: "mt#200", title: "Order a ledger", status: "TODO", spec: "## Summary\n" };

const D1 = 'D1 [decided] "paint every boat before it goes into the water" — Mar 2';
const D2 = 'D2 [leaning] "keep a single ledger for the moorings" — Mar 4 · nobody carries it';

function harbour(tasks: Task[] = [umbrella, child, loner]) {
  let reads = 0;
  const deps = (): DirectionFieldDeps => ({
    taskService: new FakeTaskService({ initialTasks: tasks }),
    graph: {
      getAncestors: async (id: string) => {
        reads++;
        return id === "mt#101" ? ["mt#100"] : [];
      },
      listChildren: async () => [],
    },
  });
  return { deps, shown: createDirectionShown(), reads: () => reads };
}

const AT = new Date("2026-03-10T12:00:00Z");
const later = (ms: number) => new Date(AT.getTime() + ms);

describe("directionsField", () => {
  test("a child of an umbrella with a list is shown the umbrella's lines", async () => {
    const { deps, shown } = harbour();
    const field = await directionsField("mt#101", deps, {
      conversation: "chat-a",
      when: "once",
      now: AT,
      shown,
    });
    expect(field).toEqual({ home: "mt#100", lines: [D2, D1], more: 0 });
  });

  test("opening it again in the same conversation does not show them, and reads nothing", async () => {
    const { deps, shown, reads } = harbour();
    const ask = (conversation: string, now: Date) =>
      directionsField("mt#101", deps, { conversation, when: "once", now, shown });

    expect(await ask("chat-a", AT)).toBeDefined();
    const readsAfterFirst = reads();
    expect(await ask("chat-a", later(60_000))).toBeUndefined();
    expect(reads()).toBe(readsAfterFirst);

    // Another conversation has not seen them.
    expect((await ask("chat-b", later(60_000)))?.lines).toEqual([D2, D1]);
    // After the hour they are shown again.
    expect(await ask("chat-a", later(DIRECTION_SHOW_AGAIN_MS - 1))).toBeUndefined();
    expect((await ask("chat-a", later(DIRECTION_SHOW_AGAIN_MS + 60_000)))?.lines).toEqual([D2, D1]);
  });

  test("another task of the same home is not shown the lines a second time", async () => {
    const { deps, shown } = harbour();
    const opts = { conversation: "chat-a", when: "once", now: AT, shown } as const;
    expect(await directionsField("mt#101", deps, opts)).toBeDefined();
    expect(await directionsField("mt#100", deps, opts)).toBeUndefined();
  });

  test("without a conversation id the lines are always shown", async () => {
    const { deps, shown } = harbour();
    const opts = { conversation: undefined, when: "once", now: AT, shown } as const;
    expect(await directionsField("mt#101", deps, opts)).toBeDefined();
    expect(await directionsField("mt#101", deps, opts)).toBeDefined();
  });

  test("creating and starting always show, and count as shown for a later opening", async () => {
    const { deps, shown } = harbour();
    const always = { conversation: "chat-a", when: "always", now: AT, shown } as const;
    expect(await directionsField("mt#101", deps, always)).toBeDefined();
    expect(await directionsField("mt#101", deps, always)).toBeDefined();
    expect(
      await directionsField("mt#101", deps, { ...always, when: "once", now: later(1000) })
    ).toBeUndefined();
  });

  test("handing a task out shows the lines and lets the next opening show them again", async () => {
    // A worker carries its parent's conversation id, so the parent's mark would hide the
    // lines from the worker's first look at its task.
    const { deps, shown } = harbour();
    const base = { conversation: "chat-a", now: AT, shown } as const;
    expect(await directionsField("mt#101", deps, { ...base, when: "once" })).toBeDefined();
    expect(await directionsField("mt#101", deps, { ...base, when: "handing-out" })).toBeDefined();
    expect(await directionsField("mt#101", deps, { ...base, when: "once" })).toBeDefined();
    expect(await directionsField("mt#101", deps, { ...base, when: "once" })).toBeUndefined();
  });

  test("a task without an umbrella shows its direction once it carries the tag", async () => {
    const before = harbour();
    const opts = { conversation: "chat-a", when: "once", now: AT } as const;
    expect(
      await directionsField("mt#200", before.deps, { ...opts, shown: before.shown })
    ).toBeUndefined();

    const tagged = harbour([umbrella, { ...loner, tags: ["serves:mt#100#D1"] }]);
    // The same conversation, moments later: a task that had no home is looked up again.
    const field = await directionsField("mt#200", tagged.deps, {
      ...opts,
      now: later(1000),
      shown: before.shown,
    });
    expect(field).toEqual({ home: "mt#100", lines: [D1, D2], more: 0 });
  });

  test("more lines than shown: the hint names the command that prints all", async () => {
    const { deps, shown } = harbour();
    const field = await directionsField("mt#101", deps, {
      conversation: "chat-a",
      when: "always",
      now: AT,
      shown,
      max: 1,
    });
    expect(field).toEqual({
      home: "mt#100",
      lines: [D2],
      more: 1,
      hint: "and 1 more: minsky tasks direction list mt#100",
    });
  });

  test("a list that cannot be read says so, in the field, and is asked for again next time", async () => {
    const shown = createDirectionShown();
    const broken = (): DirectionFieldDeps => {
      throw new Error("TaskGraphService not available");
    };
    const opts = { conversation: "chat-a", when: "once", now: AT, shown } as const;
    const field = await directionsField("mt#101", broken, opts);
    expect(field).toEqual({
      home: null,
      lines: [],
      more: 0,
      couldNotLook: "TaskGraphService not available",
    });
    expect(await directionsField("mt#101", broken, opts)).toBeDefined();
  });

  test("a failing read inside the lookup never throws", async () => {
    const shown = createDirectionShown();
    const deps = (): DirectionFieldDeps => ({
      taskService: new FakeTaskService({ initialTasks: [child] }),
      graph: {
        getAncestors: async () => {
          throw new Error("connection lost");
        },
        listChildren: async () => [],
      },
    });
    const field = await directionsField("mt#101", deps, { when: "always", now: AT, shown });
    expect(field?.couldNotLook).toContain("connection lost");
    expect(field?.lines).toEqual([]);
  });
});

describe("createDirectionShown", () => {
  test("old marks are dropped, so the memory does not grow with every conversation", () => {
    const shown = createDirectionShown();
    for (let i = 0; i < 50; i++) shown.record(`chat-${i}`, "mt#100", AT);
    expect(shown.size()).toBe(50);
    shown.record("chat-new", "mt#100", later(DIRECTION_SHOW_AGAIN_MS + 1));
    expect(shown.size()).toBe(1);
  });
});
