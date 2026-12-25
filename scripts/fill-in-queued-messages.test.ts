/**
 * Where the fill-in puts a queued message in a stored transcript (mt#5947).
 * All texts are made up.
 */
import { describe, expect, test } from "bun:test";

import type { RawTurnLine } from "@minsky/domain/transcripts/transcript-source";

import { readWorkerLaunch } from "@minsky/domain/transcripts/user-line-origin";
import {
  loadWorkerLaunches,
  runFillIn,
  planChat,
  type AttachedLine,
} from "./fill-in-queued-messages";

const CONFIGURED = "--configured";
describe("loadWorkerLaunches", () => {
  test("propagates lookup failure even when the last chat is the only worker", async () => {
    const failure = new Error("unavailable launch records");
    await expect(
      loadWorkerLaunches(["regular", "agent-last"], async () => {
        throw failure;
      })
    ).rejects.toBe(failure);
  });

  test("uses a complete spawn first and an invocation for a missing spawn", async () => {
    const launches = await loadWorkerLaunches(
      ["agent-first", "agent-last", "agent-missing"],
      async () => [
        {
          chat: "agent-first",
          spawnParent: "first",
          spawnTool: "one",
          hookParent: "stale",
          hookTool: "old",
        },
        {
          chat: "agent-last",
          spawnParent: null,
          spawnTool: null,
          hookParent: "last",
          hookTool: "two",
        },
        {
          chat: "agent-missing",
          spawnParent: null,
          spawnTool: null,
          hookParent: null,
          hookTool: null,
        },
      ]
    );
    expect([...launches]).toEqual([
      ["agent-first", { parentAgentSessionId: "first", parentToolUseId: "one" }],
      ["agent-last", { parentAgentSessionId: "last", parentToolUseId: "two" }],
    ]);
  });
});

describe("runFillIn", () => {
  test("reports the destination alone even if opening the connection fails", async () => {
    const output: string[] = [];
    const address = "postgres://tester:synthetic@localhost:5433/sample?connect_timeout=bad";
    const code = await runFillIn(
      [CONFIGURED],
      async () => address,
      (line) => output.push(line),
      async () => {
        throw new Error(address);
      }
    );
    expect(code).toBe(1);
    expect(output[0]).toBe("Database: localhost:5433/sample");
    expect(output.join(" ")).not.toMatch(/tester|synthetic|postgres:|connect_timeout/);
  });

  test("rejects ambiguous targets before resolving either", async () => {
    const code = await runFillIn(
      [CONFIGURED, "--database-url", "invalid"],
      async () => {
        throw new Error("unexpected lookup");
      },
      () => {}
    );
    expect(code).toBe(2);
  });
});

const at = (second: number): string => `2026-01-01T10:00:${String(second).padStart(2, "0")}.000Z`;

const typed = (uuid: string, text: string, second: number): RawTurnLine => ({
  type: "user",
  uuid,
  timestamp: at(second),
  origin: { kind: "human" },
  message: { role: "user", content: text },
});
const says = (uuid: string, text: string, second: number): RawTurnLine => ({
  type: "assistant",
  uuid,
  timestamp: at(second),
  message: { id: `message-${uuid}`, content: [{ type: "text", text }] },
});
const results = (uuid: string, second: number): RawTurnLine => ({
  type: "user",
  uuid,
  timestamp: at(second),
  message: { role: "user", content: [{ type: "tool_result", tool_use_id: "call", content: "ok" }] },
});
const queued = (uuid: string | undefined, prompt: string, kind = "human"): RawTurnLine => ({
  type: "attachment",
  ...(uuid ? { uuid } : {}),
  timestamp: at(2),
  attachment: { type: "queued_command", prompt, origin: { kind } },
});

/** A prompt, an answer with a call, the call's result, the next answer. */
const stored = (): RawTurnLine[] => [
  typed("u0", "paint the fence", 0),
  says("a0", "on it", 1),
  results("r0", 3),
  says("a1", "blue it is", 4),
];
const places = new Map([
  ["u0", 0],
  ["a0", 1],
  ["r0", 2],
  ["a1", 5],
]);
const uuids = (lines: RawTurnLine[]) => lines.map((line) => line.uuid);
const NOWHERE = { queued: [] as AttachedLine[], parents: new Map<string, string | null>() };

describe("planChat", () => {
  test("counts newly queued messages joined to the brief individually, excluding later turns", () => {
    const brief: RawTurnLine[] = [
      { type: "user", uuid: "u0", message: { role: "user", content: "build" } },
      queued("existing", "use blue"),
      says("a0", "yes", 4),
    ];
    const plan = planChat(
      brief,
      new Map([
        ["u0", 0],
        ["existing", 1],
        ["a0", 4],
      ]),
      [
        { place: 2, line: queued("q1", "use blue") },
        { place: 3, line: queued("q2", "use blue") },
        { place: 5, line: queued("q3", "use blue") },
      ],
      NOWHERE,
      { parentAgentSessionId: "parent", parentToolUseId: "toolu_1" }
    );

    expect(readWorkerLaunch(plan.transcript[0])).toBeUndefined();
    expect(plan).toMatchObject({ linesToInsert: 3, linesJoinedToBrief: 2 });
  });

  test("puts a captured line after the last stored line that stands before it in the file", () => {
    const plan = planChat(stored(), places, [
      { place: 3, line: queued("q1", "use blue") },
      { place: 4, line: queued("q2", "the build is done", "peer") },
    ]);

    expect(uuids(plan.transcript)).toEqual(["u0", "a0", "r0", "q1", "a1"]);
    expect(plan).toMatchObject({ linesToInsert: 1, turnsThatChange: 1, keepsItsTurns: true });
  });

  test("puts a line that only the attachments hold behind the stored line its parents lead to", () => {
    const attached = {
      queued: [
        { lineIndex: 9, parentUuid: "q1", line: queued("q2", "and close the gate") },
        { lineIndex: 7, parentUuid: "note", line: queued("q1", "use blue") },
        { lineIndex: 8, parentUuid: "q1", line: queued("q3", "the build is done", "peer") },
      ],
      // q1 hangs on a note, the note on the result line.
      parents: new Map<string, string | null>([
        ["note", "r0"],
        ["q1", "note"],
        ["q2", "q1"],
      ]),
    };

    const plan = planChat(stored(), new Map(), [], attached);

    expect(uuids(plan.transcript)).toEqual(["u0", "a0", "r0", "q1", "q2", "a1"]);
    expect(plan).toMatchObject({
      linesToInsert: 2,
      linesPlacedByParent: 2,
      linesWithoutPlace: 0,
      turnsThatChange: 1,
      keepsItsTurns: true,
    });
  });

  test("counts a line whose parents lead to no stored line, and leaves it out", () => {
    const attached = {
      queued: [
        { lineIndex: 7, parentUuid: "gone", line: queued("q1", "use blue") },
        { lineIndex: 8, parentUuid: null, line: queued("q2", "and close the gate") },
        { lineIndex: 9, parentUuid: "loop-a", line: queued("q3", "quickly") },
      ],
      parents: new Map<string, string | null>([
        ["loop-a", "loop-b"],
        ["loop-b", "loop-a"],
      ]),
    };

    const plan = planChat(stored(), new Map(), [], attached);

    expect(uuids(plan.transcript)).toEqual(["u0", "a0", "r0", "a1"]);
    expect(plan).toMatchObject({ linesToInsert: 0, linesWithoutPlace: 3 });
  });

  test("takes a line once when it is captured and attached, and never one that is stored", () => {
    const transcript = [...stored().slice(0, 3), queued("q0", "stored already"), stored()[3]];
    const attached = {
      queued: [
        { lineIndex: 6, parentUuid: "r0", line: queued("q0", "stored already") },
        { lineIndex: 7, parentUuid: "r0", line: queued("q1", "use blue") },
      ],
      parents: new Map<string, string | null>(),
    };

    const plan = planChat(
      transcript as RawTurnLine[],
      new Map([...places, ["q0", 3]]),
      [{ place: 4, line: queued("q1", "use blue") }],
      attached
    );

    expect(uuids(plan.transcript)).toEqual(["u0", "a0", "r0", "q0", "q1", "a1"]);
    expect(plan).toMatchObject({ linesToInsert: 1, linesPlacedByParent: 0 });
  });

  test("a message after the last answer becomes a new last turn, and the others keep their numbers", () => {
    const plan = planChat(stored(), places, [{ place: 6, line: queued("q1", "one more thing") }]);

    expect(uuids(plan.transcript)).toEqual(["u0", "a0", "r0", "a1", "q1"]);
    expect(plan).toMatchObject({ linesToInsert: 1, turnsThatChange: 1, keepsItsTurns: true });
  });

  test("counts his lines without an id and does not place them", () => {
    const plan = planChat(
      stored(),
      places,
      [{ place: 3, line: queued(undefined, "use blue") }],
      NOWHERE
    );

    expect(plan).toMatchObject({ linesToInsert: 0, linesWithoutId: 1 });
  });
});
