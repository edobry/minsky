/* eslint-disable custom/no-real-fs-in-tests -- the guard's contract IS a fixed /tmp path shared with post-session-start.ts and the cockpit writer; each test uses a fresh random session id and removes its own files */
import { afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";

import {
  consumeSessionTitle,
  generatedTitleMarkerPath,
  hasDeliberateTitle,
  parseLabelFile,
  readStartedTaskIds,
  readTranscriptTitleState,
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

describe("existing conversation title (mt#5347)", () => {
  const titleRecord = (t: string) => JSON.stringify({ type: "custom-title", customTitle: t });
  const promptRecord = (p: string, isMeta = false) =>
    JSON.stringify({ type: "user", ...(isMeta ? { isMeta: true } : {}), message: { content: p } });

  function transcriptFile(sid: string, lines: string[]): string {
    const path = `/tmp/mt5347-transcript-${sid}.jsonl`;
    writeFileSync(path, `${lines.join("\n")}\n`);
    transcriptFiles.push(path);
    return path;
  }
  const transcriptFiles: string[] = [];
  afterEach(() => {
    for (const f of transcriptFiles.splice(0)) rmSync(f, { force: true });
  });

  test("readTranscriptTitleState takes the LAST title and the first non-meta prompt", () => {
    const state = readTranscriptTitleState(
      [
        promptRecord("<local-command-caveat>…", true),
        promptRecord("do mt#1 please"),
        titleRecord("do mt#1"),
        promptRecord("second prompt"),
        titleRecord("Renamed"),
      ].join("\n")
    );
    expect(state).toEqual({ currentTitle: "Renamed", firstPrompt: "do mt#1 please" });
  });

  test("records written with spaced JSON are still read", () => {
    const spaced = [
      '{"type": "user", "message": {"content": "do mt#1 please"}}',
      '{"type": "custom-title", "customTitle": "do mt#1"}',
    ].join("\n");
    expect(readTranscriptTitleState(spaced)).toEqual({
      currentTitle: "do mt#1",
      firstPrompt: "do mt#1 please",
    });
  });

  test("hasDeliberateTitle: the app's first-prompt placeholder is replaceable, anything else is kept", () => {
    expect(hasDeliberateTitle({ currentTitle: null, firstPrompt: "x" })).toBe(false);
    expect(hasDeliberateTitle({ currentTitle: "do mt#1", firstPrompt: "do mt#1 please" })).toBe(
      false
    );
    expect(hasDeliberateTitle({ currentTitle: "Renamed by hand", firstPrompt: "do mt#1" })).toBe(
      true
    );
    expect(hasDeliberateTitle({ currentTitle: "mt#5 — Task", firstPrompt: "mt#5" })).toBe(true);
  });

  test("AT2: a deliberate existing title is kept and the label is consumed", () => {
    const sid = freshSessionId();
    writeFileSync(sessionLabelPath(sid), line("mt#100", "Own task"));
    const transcript = transcriptFile(sid, [
      promptRecord("do mt#1"),
      titleRecord("Renamed by hand"),
    ]);

    expect(
      consumeSessionTitle(sid, {
        label: sessionLabelPath(sid),
        marker: titleAppliedMarkerPath(sid),
        transcript,
      })
    ).toBeNull();
    expect(existsSync(sessionLabelPath(sid))).toBe(false);
  });

  test("AT3: the app's placeholder title is replaced by the relay title", () => {
    const sid = freshSessionId();
    writeFileSync(sessionLabelPath(sid), line("mt#100", "Own task"));
    const transcript = transcriptFile(sid, [
      promptRecord("do mt#1 please"),
      titleRecord("do mt#1"),
    ]);

    expect(
      consumeSessionTitle(sid, {
        label: sessionLabelPath(sid),
        marker: titleAppliedMarkerPath(sid),
        transcript,
      })
    ).toBe(OWN_TASK_TITLE);
  });

  test("AT4: an absent transcript does not block titling", () => {
    const sid = freshSessionId();
    writeFileSync(sessionLabelPath(sid), line("mt#100", "Own task"));
    expect(
      consumeSessionTitle(sid, {
        label: sessionLabelPath(sid),
        marker: titleAppliedMarkerPath(sid),
        transcript: `/tmp/mt5347-no-such-transcript-${sid}.jsonl`,
      })
    ).toBe(OWN_TASK_TITLE);
  });
});

describe("generated conversation titles (mt#5415)", () => {
  const titleRecord = (t: string) => JSON.stringify({ type: "custom-title", customTitle: t });
  const promptRecord = (p: string) => JSON.stringify({ type: "user", message: { content: p } });
  const startRecord = (task: string) =>
    JSON.stringify({
      type: "assistant",
      message: {
        content: [{ type: "tool_use", name: "mcp__minsky__session_start", input: { task } }],
      },
    });
  const generatedLine = (t: string) => `\n${JSON.stringify({ conversationTitle: t })}\n`;

  const files: string[] = [];
  afterEach(() => {
    for (const f of files.splice(0)) rmSync(f, { force: true });
  });

  function setup(lines: string[]) {
    const sid = freshSessionId();
    const transcript = `/tmp/mt5415-transcript-${sid}.jsonl`;
    writeFileSync(transcript, `${lines.join("\n")}\n`);
    files.push(transcript, generatedTitleMarkerPath(sid));
    const paths = {
      label: sessionLabelPath(sid),
      marker: titleAppliedMarkerPath(sid),
      generatedMarker: generatedTitleMarkerPath(sid),
      transcript,
    };
    return { sid, paths };
  }

  test("parseLabelFile separates task labels from generated titles", () => {
    const parsed = parseLabelFile(
      `${line("mt#1", "One")}${generatedLine("Sidebar fix")}not json\n{"conversationTitle":"  "}\n`
    );
    expect(parsed.taskLabels).toEqual([{ taskId: "mt#1", title: "One" }]);
    expect(parsed.generatedTitles).toEqual(["Sidebar fix"]);
  });

  test("readStartedTaskIds collects distinct session_start tasks", () => {
    const ids = readStartedTaskIds(
      [startRecord("mt#1"), startRecord("mt#1"), startRecord("mt#2"), promptRecord("x")].join("\n")
    );
    expect([...ids].sort()).toEqual(["mt#1", "mt#2"]);
  });

  test("a placeholder-titled conversation takes the generated title verbatim and records it", () => {
    const { sid, paths } = setup([promptRecord("mt#5356 look at this"), titleRecord("mt#5356")]);
    const generated = "Session title sweeper gaps";
    writeFileSync(paths.label, generatedLine(generated));

    expect(consumeSessionTitle(sid, paths)).toBe(generated);
    expect(readFileSync(paths.generatedMarker, "utf8").trim()).toBe(generated);
    expect(existsSync(paths.marker)).toBe(false);
  });

  test("the last generated title in the file wins", () => {
    const { sid, paths } = setup([promptRecord("hi")]);
    writeFileSync(paths.label, `${generatedLine("First")}${generatedLine("Second")}`);
    expect(consumeSessionTitle(sid, paths)).toBe("Second");
  });

  test("an orchestrating conversation (2+ started tasks) gets no generated title", () => {
    const { sid, paths } = setup([promptRecord("go"), startRecord("mt#1"), startRecord("mt#2")]);
    writeFileSync(paths.label, generatedLine("Orchestration"));
    expect(consumeSessionTitle(sid, paths)).toBeNull();
  });

  test("a renamed conversation keeps its title", () => {
    const { sid, paths } = setup([promptRecord("mt#5 do it"), titleRecord("My own name")]);
    writeFileSync(paths.label, generatedLine("Generated"));
    expect(consumeSessionTitle(sid, paths)).toBeNull();
  });

  test("a task-titled conversation (applied marker) keeps its title", () => {
    const { sid, paths } = setup([promptRecord("hi")]);
    writeFileSync(paths.marker, "mt#1\n");
    writeFileSync(paths.label, generatedLine("Generated"));
    expect(consumeSessionTitle(sid, paths)).toBeNull();
  });

  test("a task label in the same file wins over a generated title", () => {
    const { sid, paths } = setup([promptRecord("hi")]);
    writeFileSync(paths.label, `${generatedLine("Generated")}${line("mt#100", "Own task")}`);
    expect(consumeSessionTitle(sid, paths)).toBe(OWN_TASK_TITLE);
  });

  test("a generated title is replaced by a later generated title", () => {
    const { sid, paths } = setup([promptRecord("hi"), titleRecord("Old generated")]);
    writeFileSync(paths.generatedMarker, "Old generated\n");
    writeFileSync(paths.label, generatedLine("New generated"));
    expect(consumeSessionTitle(sid, paths)).toBe("New generated");
  });

  test("a generated title is replaced by a later single-task label", () => {
    const { sid, paths } = setup([promptRecord("hi"), titleRecord("Old generated")]);
    writeFileSync(paths.generatedMarker, "Old generated\n");
    writeFileSync(paths.label, line("mt#100", "Own task"));
    expect(consumeSessionTitle(sid, paths)).toBe(OWN_TASK_TITLE);
  });

  test("a JSON null or non-object line is skipped and the next label still applies", () => {
    const { sid, paths } = setup([promptRecord("hi")]);
    writeFileSync(paths.label, `null\n5\n[1]\n${line("mt#100", "Own task")}`);
    expect(consumeSessionTitle(sid, paths)).toBe(OWN_TASK_TITLE);
  });

  test("a generated title is not applied when the transcript cannot be read", () => {
    const { sid, paths } = setup([promptRecord("hi")]);
    writeFileSync(paths.label, generatedLine("Generated"));
    const missing = { ...paths, transcript: `/tmp/mt5415-no-such-${sid}.jsonl` };
    expect(consumeSessionTitle(sid, missing)).toBeNull();
    const absent = { ...paths, transcript: undefined };
    writeFileSync(paths.label, generatedLine("Generated"));
    expect(consumeSessionTitle(sid, absent)).toBeNull();
    expect(existsSync(paths.generatedMarker)).toBe(false);
  });

  test("a generated title equal to the current title is not re-emitted", () => {
    const { sid, paths } = setup([promptRecord("hi"), titleRecord("Same")]);
    writeFileSync(paths.generatedMarker, "Same\n");
    writeFileSync(paths.label, generatedLine("Same"));
    expect(consumeSessionTitle(sid, paths)).toBeNull();
  });
});
