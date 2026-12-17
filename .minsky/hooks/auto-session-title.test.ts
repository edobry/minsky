/* eslint-disable custom/no-real-fs-in-tests -- the guard's contract IS a fixed /tmp path shared with post-session-start.ts and the cockpit writer; each test uses a fresh random session id and removes its own files */
import { afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";

import {
  consumeSessionTitle,
  selectSessionLabel,
  sessionLabelPath,
  titleAppliedMarkerPath,
} from "./auto-session-title";
import { sessionLabelLine } from "./post-session-start";

const usedIds: string[] = [];
const OWN_TASK_TITLE = "mt#100 — Own task";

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

    expect(consumeSessionTitle(sid)).toBe(OWN_TASK_TITLE);
    expect(existsSync(sessionLabelPath(sid))).toBe(false);
    expect(readFileSync(titleAppliedMarkerPath(sid), "utf8").trim()).toBe("mt#100");
  });

  test("AT2: with a title already applied, a later session_start for another task does not retitle", () => {
    const sid = freshSessionId();
    writeFileSync(sessionLabelPath(sid), line("mt#100", "Own task"));
    expect(consumeSessionTitle(sid)).toBe(OWN_TASK_TITLE);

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

describe("consumeSessionTitle — failure and interleaving paths", () => {
  test("cockpit single-object label followed by an appended record keeps both records", () => {
    const sid = freshSessionId();
    // The cockpit writer's exact bytes: one object, no trailing newline.
    writeFileSync(sessionLabelPath(sid), JSON.stringify({ taskId: "ask#9", title: "Thread" }));
    appendFileSync(sessionLabelPath(sid), sessionLabelLine("mt#7", "X"));
    // Two distinct tasks were recorded, so no title — the point is that neither
    // record was lost to a `}{` join (which would have parsed as zero labels).
    expect(selectSessionLabel(readFileSync(sessionLabelPath(sid), "utf8"))).toBeNull();
    expect(
      readFileSync(sessionLabelPath(sid), "utf8")
        .split("\n")
        .filter((l) => l.trim()).length
    ).toBe(2);
  });

  test("no title when the at-most-once marker cannot be written", () => {
    const sid = freshSessionId();
    writeFileSync(sessionLabelPath(sid), line("mt#100", "Own task"));
    const marker = `/tmp/mt5289-missing-dir-${sid}/marker`;

    expect(consumeSessionTitle(sid, { label: sessionLabelPath(sid), marker })).toBeNull();
    expect(existsSync(sessionLabelPath(sid))).toBe(false);
  });

  test("an append landing after the label is claimed survives for the next prompt", () => {
    const sid = freshSessionId();
    const paths = { label: sessionLabelPath(sid), marker: titleAppliedMarkerPath(sid) };
    writeFileSync(paths.label, line("mt#100", "Own task"));

    const title = consumeSessionTitle(sid, {
      ...paths,
      onClaimed: () => appendFileSync(paths.label, line("mt#200", "Late task")),
    });

    expect(title).toBe(OWN_TASK_TITLE);
    // Not deleted unread: the late record is still on disk for the next prompt,
    // where the marker then discards it.
    expect(readFileSync(paths.label, "utf8")).toContain("mt#200");
    expect(consumeSessionTitle(sid, paths)).toBeNull();
  });
});
