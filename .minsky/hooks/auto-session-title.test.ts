/* eslint-disable custom/no-real-fs-in-tests -- the guard's contract IS a fixed /tmp path shared with post-session-start.ts and the cockpit writer; each test uses a fresh random session id and removes its own files */
import { afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";

import {
  consumeSessionTitle,
  selectSessionLabel,
  sessionLabelPath,
  titleAppliedMarkerPath,
} from "./auto-session-title";

const usedIds: string[] = [];

function freshSessionId(): string {
  const id = `mt5289-test-${randomUUID()}`;
  usedIds.push(id);
  return id;
}

function line(taskId: string, title: string): string {
  return `${JSON.stringify({ taskId, title })}\n`;
}

afterEach(() => {
  for (const id of usedIds.splice(0)) {
    rmSync(sessionLabelPath(id), { force: true });
    rmSync(titleAppliedMarkerPath(id), { force: true });
  }
});

describe("selectSessionLabel", () => {
  test("a single-object file (the cockpit writer's form) yields its label", () => {
    expect(selectSessionLabel(JSON.stringify({ taskId: "ask#9", title: "Thread" }))).toEqual({
      taskId: "ask#9",
      title: "Thread",
    });
  });

  test("several lines naming the same task yield that task", () => {
    expect(selectSessionLabel(line("mt#1", "One") + line("mt#1", "One"))).toEqual({
      taskId: "mt#1",
      title: "One",
    });
  });

  test("lines naming two distinct tasks yield no label", () => {
    expect(selectSessionLabel(line("mt#1", "One") + line("mt#2", "Two"))).toBeNull();
  });

  test("an unparseable line is skipped and the rest still counts", () => {
    expect(selectSessionLabel(`not json\n${line("mt#3", "Three")}`)).toEqual({
      taskId: "mt#3",
      title: "Three",
    });
  });

  test("a file with no valid label yields none", () => {
    expect(selectSessionLabel('not json\n{"taskId":5}\n')).toBeNull();
  });
});

describe("consumeSessionTitle", () => {
  test("AT3: a single-workspace conversation gets its task title, once", () => {
    const sid = freshSessionId();
    writeFileSync(sessionLabelPath(sid), line("mt#100", "Own task"));

    expect(consumeSessionTitle(sid)).toBe("mt#100 — Own task");
    expect(existsSync(sessionLabelPath(sid))).toBe(false);
    expect(readFileSync(titleAppliedMarkerPath(sid), "utf8").trim()).toBe("mt#100");
  });

  test("AT2: with a title already applied, a later session_start for another task does not retitle", () => {
    const sid = freshSessionId();
    writeFileSync(sessionLabelPath(sid), line("mt#100", "Own task"));
    expect(consumeSessionTitle(sid)).toBe("mt#100 — Own task");

    writeFileSync(sessionLabelPath(sid), line("mt#200", "Dispatched task"));
    expect(consumeSessionTitle(sid)).toBeNull();
    // Consumed anyway, so it cannot resurface on the next prompt.
    expect(existsSync(sessionLabelPath(sid))).toBe(false);
  });

  test("a turn that started several workspaces titles nothing and records no marker", () => {
    const sid = freshSessionId();
    writeFileSync(sessionLabelPath(sid), line("mt#1", "One") + line("mt#2", "Two"));

    expect(consumeSessionTitle(sid)).toBeNull();
    expect(existsSync(sessionLabelPath(sid))).toBe(false);
    expect(existsSync(titleAppliedMarkerPath(sid))).toBe(false);
  });

  test("no label file means no title", () => {
    expect(consumeSessionTitle(freshSessionId())).toBeNull();
  });
});
