/**
 * The field `directions` in the answers of the task commands: what it holds and
 * when it is shown. Every text is made up.
 */
import { describe, test, expect } from "bun:test";
import { FakeTaskService } from "@minsky/domain/tasks/fake-task-service";
import type { Task } from "@minsky/domain/tasks/types";
import { directionsField, type DirectionFieldDeps } from "./direction-field";
import {
  createDirectionShown,
  DIRECTION_LOOK_AGAIN_MS,
  DIRECTION_SHOW_AGAIN_MS,
} from "./direction-shown";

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

const SERVES_D1 = "serves:mt#100#D1";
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

    const tagged = harbour([umbrella, { ...loner, tags: [SERVES_D1] }]);
    const shown = before.shown;
    // Another conversation sees the tagged task's lines at once.
    expect(
      await directionsField("mt#200", tagged.deps, { ...opts, conversation: "chat-b", shown })
    ).toEqual({ home: "mt#100", lines: [D1, D2], more: 0 });
    // The conversation that opened it before the tag looks again after a few minutes.
    const soon = { ...opts, now: later(DIRECTION_LOOK_AGAIN_MS + 1), shown };
    expect(await directionsField("mt#200", tagged.deps, soon)).toEqual({
      home: "mt#100",
      lines: [D1, D2],
      more: 0,
    });
  });

  test("a task that serves no list is not looked up again at every opening", async () => {
    const { deps, shown, reads } = harbour();
    const open = (now: Date, conversation = "chat-a") =>
      directionsField("mt#200", deps, { conversation, when: "once", now, shown });

    expect(await open(AT)).toBeUndefined();
    const readsAfterFirst = reads();
    expect(readsAfterFirst).toBeGreaterThan(0);
    // The next openings in the conversation read nothing.
    expect(await open(later(1000))).toBeUndefined();
    expect(await open(later(DIRECTION_LOOK_AGAIN_MS - 1))).toBeUndefined();
    expect(reads()).toBe(readsAfterFirst);
    // After a few minutes it is looked up again, so that a new tag or list shows.
    expect(await open(later(DIRECTION_LOOK_AGAIN_MS + 1))).toBeUndefined();
    expect(reads()).toBeGreaterThan(readsAfterFirst);
    // Another conversation knows nothing yet and looks for itself.
    const readsBeforeOther = reads();
    expect(await open(later(DIRECTION_LOOK_AGAIN_MS + 2), "chat-b")).toBeUndefined();
    expect(reads()).toBeGreaterThan(readsBeforeOther);
  });

  test("starting a task looks even when an opening just found no list", async () => {
    const before = harbour();
    const opts = { conversation: "chat-a", now: AT, shown: before.shown } as const;
    expect(await directionsField("mt#200", before.deps, { ...opts, when: "once" })).toBeUndefined();

    const tagged = harbour([umbrella, { ...loner, tags: [SERVES_D1] }]);
    const started = await directionsField("mt#200", tagged.deps, { ...opts, when: "always" });
    expect(started?.lines).toEqual([D1, D2]);
  });

  test("a list that is there and cannot be read is said once per conversation at an opening", async () => {
    const unread: Task = {
      ...umbrella,
      spec: [HEADING, "", '- "paint every boat before it goes into the water"'].join("\n"),
    };
    const { deps, shown, reads } = harbour([unread, child, loner]);
    const open = (now: Date, conversation = "chat-a") =>
      directionsField("mt#101", deps, { conversation, when: "once", now, shown });

    const first = await open(AT);
    expect(first?.home).toBe("mt#100");
    expect(first?.lines).toEqual([]);
    expect(first?.couldNotLook).toContain("mt#100 holds a direction list that could not be read");
    // Said once: the list stays unread until somebody rewrites it.
    const readsAfterFirst = reads();
    expect(await open(later(1000))).toBeUndefined();
    expect(reads()).toBe(readsAfterFirst);
    expect(await open(later(DIRECTION_LOOK_AGAIN_MS + 1))).toBeUndefined();
    // Another conversation is told, and so is this one after the hour.
    expect((await open(later(2000), "chat-b"))?.couldNotLook).toBeDefined();
    expect((await open(later(DIRECTION_SHOW_AGAIN_MS + 1000)))?.couldNotLook).toBeDefined();
    // Starting or handing out says it every time.
    for (const when of ["always", "handing-out"] as const) {
      const said = await directionsField("mt#101", deps, {
        conversation: "chat-a",
        when,
        now: later(3000),
        shown,
      });
      expect(said?.couldNotLook).toBeDefined();
    }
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

  test("retries a tagged list on the next opening after a failed home read", async () => {
    const { deps, shown } = harbour([umbrella, { ...loner, tags: [SERVES_D1] }]);
    const options = { when: "once", conversation: "chat-a", now: AT, shown } as const;
    const { taskService, graph } = deps();
    const failing = () => ({
      graph,
      taskService: {
        getTask: taskService.getTask.bind(taskService),
        getTasks: taskService.getTasks.bind(taskService),
        getTaskSpecContent: taskService.getTaskSpecContent.bind(taskService),
        async getTaskSpecTexts(ids: string[]) {
          if (ids.includes(umbrella.id)) throw new Error("connection lost");
          return { [loner.id]: loner.spec ?? "" };
        },
      },
    });
    const first = await directionsField(loner.id, failing, options);
    expect(first?.couldNotLook).toContain("connection lost");
    expect((await directionsField(loner.id, deps, options))?.lines).toContain(D1);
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

  test("what was found for a task is remembered: a home for the hour, no list for a few minutes", () => {
    const shown = createDirectionShown();
    expect(shown.knownHome("chat-a", "mt#101", AT)).toBeUndefined();
    shown.rememberHome("chat-a", "mt#101", "mt#100", AT);
    shown.rememberHome("chat-a", "mt#200", null, AT);
    expect(shown.knownHome("chat-a", "MT#101", later(DIRECTION_SHOW_AGAIN_MS - 1))).toBe("mt#100");
    expect(shown.knownHome("chat-a", "mt#101", later(DIRECTION_SHOW_AGAIN_MS))).toBeUndefined();
    expect(shown.knownHome("chat-a", "mt#200", later(DIRECTION_LOOK_AGAIN_MS - 1))).toBeNull();
    expect(shown.knownHome("chat-a", "mt#200", later(DIRECTION_LOOK_AGAIN_MS))).toBeUndefined();
    // Another conversation, and a caller without one, know nothing.
    expect(shown.knownHome("chat-b", "mt#200", AT)).toBeUndefined();
    shown.rememberHome(null, "mt#300", null, AT);
    expect(shown.knownHome(null, "mt#300", AT)).toBeUndefined();
  });

  test("a task without a list does not stay in the memory either", () => {
    const shown = createDirectionShown();
    for (let i = 0; i < 50; i++) shown.rememberHome(`chat-${i}`, "mt#200", null, AT);
    expect(shown.size()).toBe(50);
    shown.rememberHome("chat-new", "mt#200", null, later(DIRECTION_LOOK_AGAIN_MS + 1));
    expect(shown.size()).toBe(1);
  });
});
