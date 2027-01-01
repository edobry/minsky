/**
 * Tests for the transcript → semantic-event adapter (mt#3157).
 *
 * Fixtures are sanitized/synthetic — they mirror the real
 * `agent_transcripts.transcript` / `TranscriptMessage[]` shape (assistant
 * lines carry `content` arrays of `tool_use`/`text`/`thinking` blocks; user
 * lines carry `tool_result` blocks matched by `tool_use_id`) without
 * reproducing any real session content.
 */

import { describe, expect, test } from "bun:test";
import {
  ambiguityReason,
  classifyTool,
  MCP_COMMAND_EFFECTS,
  type ToolEffect,
} from "@minsky/shared/tool-effect";
import {
  adaptTranscriptToEvents,
  computeAdapterCoverage,
  listExplicitFilmToolVerbs,
  type AdapterContext,
} from "./event-adapter";
import type { EventVerb } from "./event-schema";
import { turnLineToBlock } from "./session-context-snapshot";
import type { TranscriptMessage } from "../provenance/transcript-service";

const PRINCIPAL_CONTEXT: AdapterContext = {
  agentSessionId: "agent-1",
  userTurnActor: { kind: "principal" },
};

/** Registered tool name reused across fixtures (avoids magic-string duplication). */
const READ_FILE_TOOL = "session_read_file";
const MINSKY_REALM = "minsky-substrate";

function assistantMsg(content: unknown[], timestamp: string, uuid?: string): TranscriptMessage {
  return { type: "assistant", role: "assistant", content, timestamp, uuid };
}

function userMsg(content: unknown, timestamp: string, uuid?: string): TranscriptMessage {
  return { type: "user", role: "user", content, timestamp, uuid };
}

function adaptToolCall(name: string, input: Record<string, string> = {}) {
  const call = { type: "tool_use", id: "synthetic-call", name, input };
  const transcript = [assistantMsg([call], "2026-12-25T10:00:00.000Z")];
  const [event] = adaptTranscriptToEvents(transcript, PRINCIPAL_CONTEXT);
  return event;
}

describe("film verbs and state effects", () => {
  const effectForVerb: Partial<Record<EventVerb, Exclude<ToolEffect, "unclassified">>> = {
    read: "reads",
    search: "reads",
    wait: "reads",
    write: "mutates",
    delete: "mutates",
    create: "mutates",
    clone: "mutates",
    ask: "mutates",
    respond: "mutates",
  };

  // Each entry explains why the film verb can coexist with an unknown effect.
  // The final flag says whether ToolEffect itself records an ambiguity reason.
  const expectedUnclassified = [
    ["Bash", "execute", true, "Arbitrary shell commands can read or write."],
    ["session_exec", "execute", true, "Arbitrary workspace commands can read or write."],
    ["Agent", "spawn", true, "A delegated agent can read or write."],
    ["Skill", "execute", false, "The selected skill determines what work follows."],
    ["SendMessage", "write", false, "Sending a message is recorded only in the film inventory."],
    ["TaskStop", "delete", false, "Stopping work is recorded only in the film inventory."],
    ["Monitor", "read", false, "Monitoring is recorded only in the film inventory."],
    ["EnterWorktree", "write", false, "Worktree entry is recorded only in the film inventory."],
    ["ExitWorktree", "write", false, "Worktree exit is recorded only in the film inventory."],
    ["ExitPlanMode", "write", false, "Leaving plan mode is recorded only in the film inventory."],
  ] as const satisfies readonly (readonly [string, EventVerb, boolean, string])[];

  test("every explicit film entry agrees with ToolEffect or has a documented exception", () => {
    const disagreements = listExplicitFilmToolVerbs()
      .flatMap(({ name, verb }) => {
        const effect = classifyTool(name);
        if (effectForVerb[verb] === effect) return [];
        return [{ name, verb, effect, hasReason: ambiguityReason(name) !== undefined }];
      })
      .sort((a, b) => a.name.localeCompare(b.name));

    const exceptions = expectedUnclassified
      .map(([name, verb, hasReason, reason]) => {
        expect(reason.trim()).not.toBe("");
        return { name, verb, effect: "unclassified" as const, hasReason };
      })
      .sort((a, b) => a.name.localeCompare(b.name));

    expect(disagreements).toEqual(exceptions);
  });

  test("the adapter emits the declared film verb for every explicit entry", () => {
    const declared = listExplicitFilmToolVerbs().map((mapping) => ({
      ...mapping,
      unmapped: false,
    }));

    const emitted = declared.map(({ name }) => {
      const event = adaptToolCall(name);
      return { name, verb: event?.verb, unmapped: event?.unmapped };
    });

    expect(emitted).toEqual(declared);
  });

  test("Bash executes in the film and has an argument-dependent state effect", () => {
    expect(adaptToolCall("Bash", { command: "pwd" })).toMatchObject({
      verb: "execute",
      unmapped: false,
    });
    expect(classifyTool("Bash")).toBe("unclassified");
    expect(ambiguityReason("Bash")).toContain("arbitrary shell command");
  });

  test.each([
    ["synthetic_opaque", "execute", true],
    ["synthetic_delete_record", "delete", false],
    ["mcp__minsky__synthetic_delete_record", "delete", false],
    ["synthetic.delete_record", "delete", false],
  ] as const)(
    "a film fallback for unknown %s leaves the state effect unknown",
    (name, verb, unmapped) => {
      expect(listExplicitFilmToolVerbs().map((entry) => entry.name)).not.toContain(name);
      expect(adaptToolCall(name)).toMatchObject({ verb, unmapped });
      expect(classifyTool(name)).toBe("unclassified");
      expect(ambiguityReason(name)).toBeUndefined();
    }
  );

  test("the prefixed workspace shell alias keeps the same deliberate split", () => {
    const alias = "mcp__minsky__session_exec";
    expect(adaptToolCall(alias)).toMatchObject({ verb: "execute", unmapped: false });
    expect(classifyTool(alias)).toBe("unclassified");
    expect(ambiguityReason(alias)).toContain("arbitrary shell command");
  });
});

describe("Minsky edit tool mapping", () => {
  const path = "src/x.ts";
  const taskId = "mt#1";
  const fileTarget = { realm: "repo", id: `file:workspace:${path}` };
  const taskTarget = { realm: MINSKY_REALM, id: `minsky:task:${taskId}` };

  test("session_search_replace writes to the edited workspace file", () => {
    const event = adaptToolCall("mcp__minsky__session_search_replace", { path });

    expect(event).toMatchObject({ verb: "write", target: fileTarget });
  });

  test("tasks_spec_search_replace writes to the edited task", () => {
    const event = adaptToolCall("mcp__minsky__tasks_spec_search_replace", { taskId });

    expect(event).toMatchObject({ verb: "write", target: taskTarget });
  });

  const nonContentSessionMutations = new Set([
    // Workspace lifecycle, metadata, and branch operations.
    "session.apply_post_merge_state_sync",
    "session.cleanup",
    "session.commit",
    "session.delete",
    "session.migrate",
    "session.migrate-backend",
    "session.repair",
    "session.start",
    "session.update",
    // mt#7061: makes a network key for a cloud machine; it names no file.
    "session.tailnet_key",
    // Filesystem structure operations.
    "session.create_directory",
    "session.delete_file",
    "session.move_file",
    "session.rename_file",
  ]);

  function missingEditMappings(inventory: typeof MCP_COMMAND_EFFECTS): string[] {
    return Object.entries(inventory).flatMap(([id, effect]) => {
      if (effect !== "mutates") return [];
      const editsSpec = id.startsWith("tasks.spec.");
      // session.pr.* writes changesets. Other session mutations need a file
      // write target or a documented reason to be excluded.
      const needsFileTarget =
        id.startsWith("session.") &&
        !id.startsWith("session.pr.") &&
        !nonContentSessionMutations.has(id);
      if (!editsSpec && !needsFileTarget) return [];

      const name = `mcp__minsky__${id.replaceAll(".", "_")}`;
      const event = adaptToolCall(name, editsSpec ? { taskId } : { path });
      const target = editsSpec ? taskTarget : fileTarget;
      return event?.verb === "write" &&
        event.target.realm === target.realm &&
        event.target.id === target.id
        ? []
        : [id];
    });
  }

  test("registered file and spec editors have explicit write targets", () => {
    // tool-effect-coverage.test.ts checks this independent inventory against MCP
    // registrations. A fallback mapping cannot extract a file or task target.
    expect(missingEditMappings(MCP_COMMAND_EFFECTS)).toEqual([]);
  });

  test("reports a new workspace editor without a file suffix", () => {
    const id = "session.synthetic_patch_edit";
    const inventory = { ...MCP_COMMAND_EFFECTS, [id]: "mutates" } as const;

    expect(missingEditMappings(inventory)).toEqual([id]);
  });

  test("native Edit still targets the edited file", () => {
    const event = adaptToolCall("Edit", { file_path: path });

    expect(event).toMatchObject({ verb: "write", target: fileTarget });
  });

  test("session_grep_search remains a repository search", () => {
    const event = adaptToolCall("mcp__minsky__session_grep_search", { query: "sample" });

    expect(event).toMatchObject({ verb: "search", target: { realm: "repo" } });
  });
});

test("an empty file_path falls through to the path supplied by the tool", () => {
  const call = {
    type: "tool_use",
    id: "read",
    name: READ_FILE_TOOL,
    input: { file_path: "", path: "src/index.ts" },
  };
  const line = assistantMsg([call], "2026-07-28T10:00:00.000Z");
  const events = adaptTranscriptToEvents([line], PRINCIPAL_CONTEXT);
  expect(events.find((event) => event.verb === "read")?.target?.id).toBe(
    "file:workspace:src/index.ts"
  );
});

describe("adaptTranscriptToEvents — mt#3262 AT1: sourceRef.turnIndex round-trips with the snapshot's turnIndex", () => {
  test("every event's sourceRef.turnIndex indexes the SAME transcript line assembleSessionContextSnapshot resolves via turnLineToBlock", () => {
    const transcript: TranscriptMessage[] = [
      userMsg("please read a file", "2026-07-28T10:00:00.000Z", "line-0"),
      assistantMsg(
        [
          { type: "thinking", thinking: "I should read it" },
          { type: "text", text: "Reading now." },
          { type: "tool_use", id: "call-a", name: READ_FILE_TOOL, input: { path: "a.ts" } },
        ],
        "2026-07-28T10:00:01.000Z",
        "line-1"
      ),
      userMsg(
        [{ type: "tool_result", tool_use_id: "call-a", content: "contents of a", is_error: false }],
        "2026-07-28T10:00:02.000Z",
        "line-2"
      ),
    ];

    const events = adaptTranscriptToEvents(transcript, PRINCIPAL_CONTEXT);
    expect(events.length).toBeGreaterThan(0);

    // Irrelevant to the identity assertion below — turnLineToBlock's block-id
    // prefix only, not the turnIndex it stamps.
    const AGENT_SESSION_ID = "agent-1";

    for (const event of events) {
      const ref = event.sourceRef;
      expect(ref).toBeDefined();
      const turnIndex = ref?.turnIndex as number;
      const sourceLine = transcript[turnIndex];
      expect(sourceLine).toBeDefined();

      // The SAME conversion `assembleSessionContextSnapshot` applies at the
      // SAME array index (`turnArray.forEach((entry, idx) =>
      // turnLineToBlock(agentSessionId, idx, entry))`,
      // session-context-snapshot.ts), over the SAME array `getTranscript()`
      // returns verbatim. If this identity does NOT hold, the adapter's loop
      // index and the snapshot's turnIndex have diverged and the join key
      // this task's design rests on is broken.
      // Guard rather than optional-chain the assertions below: comparing two
      // `undefined`s would pass vacuously if the index ran off the array.
      if (!sourceLine?.timestamp) {
        throw new Error(`no source line (or timestamp) at turnIndex ${turnIndex}`);
      }
      const block = turnLineToBlock(AGENT_SESSION_ID, turnIndex, sourceLine);
      expect(block).not.toBeNull();
      expect(block?.turnIndex).toBe(turnIndex);
      expect(block?.rawJsonlType).toBe(sourceLine?.type);
      expect(block?.timestamp).toBe(sourceLine?.timestamp);
    }

    // Spot-check the disambiguation turnIndex alone cannot provide: a
    // tool-call event needs toolUseId (a batch can emit several tool-call
    // events sharing one turnIndex).
    const toolEvent = events.find((e) => e.verb === "read");
    expect(toolEvent?.sourceRef?.turnIndex).toBe(1);
    expect(toolEvent?.sourceRef?.toolUseId).toBe("call-a");
    expect(toolEvent?.sourceRef?.messageUuid).toBe("line-1");

    const thinkEvent = events.find((e) => e.verb === "think");
    expect(thinkEvent?.sourceRef?.turnIndex).toBe(1);
    expect(thinkEvent?.sourceRef?.toolUseId).toBeUndefined();

    const speakEvent = events.find((e) => e.verb === "speak");
    expect(speakEvent?.sourceRef?.turnIndex).toBe(1);

    const askEvent = events.find((e) => e.verb === "ask");
    expect(askEvent?.sourceRef?.turnIndex).toBe(0);
    expect(askEvent?.sourceRef?.messageUuid).toBe("line-0");
  });
});

describe("adaptTranscriptToEvents — AT1: parallel tool batch", () => {
  test("tool_use blocks on one assistant line share batchId and identical tStart, no synthetic order", () => {
    const transcript: TranscriptMessage[] = [
      userMsg("please read two files", "2026-07-24T10:00:00.000Z"),
      assistantMsg(
        [
          { type: "tool_use", id: "call-a", name: READ_FILE_TOOL, input: { path: "a.ts" } },
          { type: "tool_use", id: "call-b", name: READ_FILE_TOOL, input: { path: "b.ts" } },
        ],
        "2026-07-24T10:00:01.000Z",
        "line-1"
      ),
      userMsg(
        [
          { type: "tool_result", tool_use_id: "call-a", content: "contents of a", is_error: false },
          { type: "tool_result", tool_use_id: "call-b", content: "contents of b", is_error: false },
        ],
        "2026-07-24T10:00:02.000Z"
      ),
    ];

    const events = adaptTranscriptToEvents(transcript, PRINCIPAL_CONTEXT);
    const toolEvents = events.filter((e) => e.verb === "read");

    expect(toolEvents).toHaveLength(2);
    expect(toolEvents[0]?.batchId).toBeDefined();
    expect(toolEvents[0]?.batchId).toBe(toolEvents[1]?.batchId as string);
    expect(toolEvents[0]?.tStart).toBe("2026-07-24T10:00:01.000Z");
    expect(toolEvents[1]?.tStart).toBe(toolEvents[0]?.tStart as string);
    // No field on either event encodes an intra-batch order beyond array position.
    expect(toolEvents[0]).not.toHaveProperty("order");
    expect(toolEvents[0]).not.toHaveProperty("sequence");
  });
});

describe("adaptTranscriptToEvents — AT2: principal + policy actors", () => {
  test("a real user turn emits a principal-actor event", () => {
    const transcript: TranscriptMessage[] = [
      userMsg("please fix the bug in session.ts", "2026-07-24T11:00:00.000Z"),
    ];
    const events = adaptTranscriptToEvents(transcript, PRINCIPAL_CONTEXT);
    const ask = events.find((e) => e.verb === "ask");
    expect(ask).toBeDefined();
    expect(ask?.actor.kind).toBe("principal");
  });

  test("a guard-denial tool_result emits a policy-actor, denied-outcome event", () => {
    const transcript: TranscriptMessage[] = [
      userMsg("merge the PR", "2026-07-24T11:05:00.000Z"),
      assistantMsg(
        [{ type: "tool_use", id: "call-merge", name: "session_pr_merge", input: { task: "mt#1" } }],
        "2026-07-24T11:05:01.000Z",
        "line-merge"
      ),
      userMsg(
        [
          {
            type: "tool_result",
            tool_use_id: "call-merge",
            content:
              "Blocked by hook: require-review-before-merge — CHANGES_REQUESTED review present",
            is_error: true,
          },
        ],
        "2026-07-24T11:05:02.000Z"
      ),
    ];

    const events = adaptTranscriptToEvents(transcript, PRINCIPAL_CONTEXT);
    const merge = events.find((e) => e.verb === "write" && e.target.realm === MINSKY_REALM);
    expect(merge).toBeDefined();
    expect(merge?.actor.kind).toBe("policy");
    expect(merge?.actor.guardName).toBe("require-review-before-merge");
    expect(merge?.outcome).toBe("denied");
  });

  test("real-corpus phrasing: 'Subagent merge denied (ADR-028 D5): ...' maps to policy/denied", () => {
    const transcript: TranscriptMessage[] = [
      assistantMsg(
        [
          {
            type: "tool_use",
            id: "call-merge2",
            name: "session_pr_merge",
            input: { task: "mt#2" },
          },
        ],
        "2026-07-24T11:06:00.000Z",
        "line-merge2"
      ),
      userMsg(
        [
          {
            type: "tool_result",
            tool_use_id: "call-merge2",
            content: "Subagent merge denied (ADR-028 D5): no valid capability grant for mt#2.",
            is_error: true,
          },
        ],
        "2026-07-24T11:06:01.000Z"
      ),
    ];
    const events = adaptTranscriptToEvents(transcript, PRINCIPAL_CONTEXT);
    const merge = events.find((e) => e.verb === "write");
    expect(merge?.actor.kind).toBe("policy");
    expect(merge?.actor.guardName).toBe("ADR-028 D5");
    expect(merge?.outcome).toBe("denied");
  });

  test("real-corpus phrasing: '<hook> hook blocked the commit (<reason>)' maps to policy/denied", () => {
    const transcript: TranscriptMessage[] = [
      assistantMsg(
        [{ type: "tool_use", id: "call-commit", name: "session_commit", input: {} }],
        "2026-07-24T11:07:00.000Z",
        "line-commit"
      ),
      userMsg(
        [
          {
            type: "tool_result",
            tool_use_id: "call-commit",
            content: "MCP error: pre-commit hook blocked the commit (ESLint warning threshold)",
            is_error: true,
          },
        ],
        "2026-07-24T11:07:01.000Z"
      ),
    ];
    const events = adaptTranscriptToEvents(transcript, PRINCIPAL_CONTEXT);
    const commit = events.find((e) => e.verb === "write");
    expect(commit?.actor.kind).toBe("policy");
    expect(commit?.outcome).toBe("denied");
  });

  test("a genuine (non-guard) tool error does not get attributed to policy", () => {
    const transcript: TranscriptMessage[] = [
      assistantMsg(
        [{ type: "tool_use", id: "call-err", name: READ_FILE_TOOL, input: { path: "missing.ts" } }],
        "2026-07-24T11:08:00.000Z",
        "line-err"
      ),
      userMsg(
        [
          {
            type: "tool_result",
            tool_use_id: "call-err",
            content: "ENOENT: no such file or directory",
            is_error: true,
          },
        ],
        "2026-07-24T11:08:01.000Z"
      ),
    ];
    const events = adaptTranscriptToEvents(transcript, PRINCIPAL_CONTEXT);
    const read = events.find((e) => e.verb === "read");
    expect(read?.actor.kind).toBe("agent");
    expect(read?.outcome).toBe("error");
  });
});

describe("adaptTranscriptToEvents — unpaired tool call: outcome is unresolved, not 'ok'", () => {
  test("a tool_use with no matching tool_result ANYWHERE in the transcript has outcome undefined", () => {
    const transcript: TranscriptMessage[] = [
      assistantMsg(
        [{ type: "tool_use", id: "call-unpaired", name: READ_FILE_TOOL, input: { path: "x.ts" } }],
        "2026-07-24T11:09:00.000Z",
        "line-unpaired"
      ),
      // No following user line at all — the call is never paired with a completion.
    ];
    const events = adaptTranscriptToEvents(transcript, PRINCIPAL_CONTEXT);
    const read = events.find((e) => e.verb === "read");
    expect(read).toBeDefined();
    expect(read?.outcome).toBeUndefined();
    expect(read?.tEnd).toBeUndefined();
  });

  test("a tool_use followed by a user line with an UNRELATED tool_result id is still unresolved", () => {
    const transcript: TranscriptMessage[] = [
      assistantMsg(
        [{ type: "tool_use", id: "call-a", name: READ_FILE_TOOL, input: { path: "a.ts" } }],
        "2026-07-24T11:10:00.000Z",
        "line-a"
      ),
      userMsg(
        [{ type: "tool_result", tool_use_id: "call-different", content: "ok", is_error: false }],
        "2026-07-24T11:10:01.000Z"
      ),
    ];
    const events = adaptTranscriptToEvents(transcript, PRINCIPAL_CONTEXT);
    const read = events.find((e) => e.verb === "read");
    expect(read?.outcome).toBeUndefined();
  });
});

describe("adaptTranscriptToEvents — mt#3795: pairing is by tool_use_id, not by position", () => {
  test("calls on CONSECUTIVE assistant lines both resolve, though neither is followed by its own result line", () => {
    // The shape the harness actually writes for parallel calls, and the shape
    // the old immediately-following-line search could not pair: call A, then
    // call B on the next ASSISTANT line, then one user line carrying both
    // results. Under the old rule A's next line was an assistant line (no
    // results at all) and B's next line carried A's result (wrong id), so BOTH
    // emitted unresolved.
    const transcript: TranscriptMessage[] = [
      assistantMsg(
        [{ type: "tool_use", id: "call-a", name: READ_FILE_TOOL, input: { path: "a.ts" } }],
        "2026-07-24T12:00:00.000Z",
        "line-a"
      ),
      assistantMsg(
        [{ type: "tool_use", id: "call-b", name: READ_FILE_TOOL, input: { path: "b.ts" } }],
        "2026-07-24T12:00:01.000Z",
        "line-b"
      ),
      userMsg(
        [
          { type: "tool_result", tool_use_id: "call-a", content: "contents of a", is_error: false },
          { type: "tool_result", tool_use_id: "call-b", content: "contents of b", is_error: false },
        ],
        "2026-07-24T12:00:02.000Z"
      ),
    ];
    const events = adaptTranscriptToEvents(transcript, PRINCIPAL_CONTEXT);
    const a = events.find((e) => e.target.id.endsWith("a.ts"));
    const b = events.find((e) => e.target.id.endsWith("b.ts"));
    expect(a?.outcome).toBe("ok");
    expect(b?.outcome).toBe("ok");
    // tEnd comes from the line that CARRIED the result, not from `i + 1`.
    expect(a?.tEnd).toBe("2026-07-24T12:00:02.000Z");
    expect(b?.tEnd).toBe("2026-07-24T12:00:02.000Z");
  });

  test("a result several lines later still pairs, and an error result still reads as error", () => {
    const transcript: TranscriptMessage[] = [
      assistantMsg(
        [{ type: "tool_use", id: "call-far", name: READ_FILE_TOOL, input: { path: "far.ts" } }],
        "2026-07-24T12:10:00.000Z",
        "line-far"
      ),
      assistantMsg(
        [{ type: "text", text: "thinking out loud" }],
        "2026-07-24T12:10:01.000Z",
        "line-mid"
      ),
      userMsg([{ type: "text", text: "a genuine interjection" }], "2026-07-24T12:10:02.000Z"),
      userMsg(
        [{ type: "tool_result", tool_use_id: "call-far", content: "boom", is_error: true }],
        "2026-07-24T12:10:03.000Z"
      ),
    ];
    const events = adaptTranscriptToEvents(transcript, PRINCIPAL_CONTEXT);
    const far = events.find((e) => e.verb === "read");
    expect(far?.outcome).toBe("error");
    expect(far?.tEnd).toBe("2026-07-24T12:10:03.000Z");
  });
});

describe("adaptTranscriptToEvents — AT3: unknown-tool fallback + coverage metric", () => {
  test("a novel tool name maps to the execute fallback with unmapped=true", () => {
    const transcript: TranscriptMessage[] = [
      userMsg("do the thing", "2026-07-24T12:00:00.000Z"),
      assistantMsg(
        [
          {
            type: "tool_use",
            id: "call-x",
            name: "mcp__totally_new_server__zorb_the_flibbertigibbet",
            input: {},
          },
        ],
        "2026-07-24T12:00:01.000Z",
        "line-x"
      ),
      userMsg(
        [{ type: "tool_result", tool_use_id: "call-x", content: "ok", is_error: false }],
        "2026-07-24T12:00:02.000Z"
      ),
    ];

    const events = adaptTranscriptToEvents(transcript, PRINCIPAL_CONTEXT);
    const fallback = events.find((e) => e.unmapped === true);
    expect(fallback).toBeDefined();
    expect(fallback?.verb).toBe("execute");
    expect(fallback?.target.realm).toBe("unknown");

    const coverage = computeAdapterCoverage(events);
    expect(coverage.totalToolEvents).toBe(1);
    expect(coverage.nonFallbackToolEvents).toBe(0);
    expect(coverage.coverage).toBe(0);
  });

  test("coverage metric reflects a mix of mapped and unmapped tool calls", () => {
    const transcript: TranscriptMessage[] = [
      assistantMsg(
        [
          { type: "tool_use", id: "c1", name: READ_FILE_TOOL, input: { path: "a.ts" } },
          { type: "tool_use", id: "c2", name: "mcp__weird__unrecognized_tool", input: {} },
        ],
        "2026-07-24T12:10:00.000Z",
        "line-mix"
      ),
      userMsg(
        [
          { type: "tool_result", tool_use_id: "c1", content: "ok", is_error: false },
          { type: "tool_result", tool_use_id: "c2", content: "ok", is_error: false },
        ],
        "2026-07-24T12:10:01.000Z"
      ),
    ];

    const events = adaptTranscriptToEvents(transcript, PRINCIPAL_CONTEXT);
    const coverage = computeAdapterCoverage(events);
    expect(coverage.totalToolEvents).toBe(2);
    expect(coverage.nonFallbackToolEvents).toBe(1);
    expect(coverage.coverage).toBe(0.5);
  });
});

describe("spawn targets", () => {
  const kind = "Explore";
  const firstChild = "agent-a1234567890000001";
  const secondChild = "agent-a1234567890000002";
  const callIds = ["spawn-first", "spawn-second", "spawn-unresolved"] as const;
  const legacyTarget = { realm: "agents", id: `agents:${kind}` };
  const transcript = [
    assistantMsg(
      callIds.map((id) => ({
        type: "tool_use",
        id,
        name: "Agent",
        input: { subagent_type: kind, prompt: "Count invented orchard bins." },
      })),
      "2026-12-25T10:00:00.000Z"
    ),
    userMsg(
      [
        {
          type: "tool_result",
          tool_use_id: callIds[2],
          content: `Unverified result names ${firstChild}`,
        },
      ],
      "2026-12-25T10:00:01.000Z"
    ),
  ];

  test("matches parallel Agent calls to distinct children by tool-use id", () => {
    const spawnChildren = new Map([
      [callIds[1], secondChild],
      [callIds[0], firstChild],
      ["stale-call", "agent-a1234567890000003"],
    ]);

    const spawns = adaptTranscriptToEvents(transcript, {
      ...PRINCIPAL_CONTEXT,
      spawnChildren,
    }).filter((event) => event.verb === "spawn");

    expect(spawns.map((event) => event.target.id)).toEqual([
      `agents:spawn:${firstChild}:${kind}`,
      `agents:spawn:${secondChild}:${kind}`,
      legacyTarget.id,
    ]);
    expect(new Set(spawns.map((event) => event.batchId)).size).toBe(1);
    expect(spawns.map((event) => event.target.raw)).toEqual(
      callIds.map(() => ({ subagent_type: kind }))
    );
  });

  test("keeps legacy kind targets when the caller has no link projection", () => {
    const spawns = adaptTranscriptToEvents(transcript, PRINCIPAL_CONTEXT).filter(
      (event) => event.verb === "spawn"
    );

    expect(spawns).toHaveLength(callIds.length);
    for (const spawn of spawns) expect(spawn.target).toMatchObject(legacyTarget);
  });
});

describe("adaptTranscriptToEvents — mt#3258 SC 3: coverage-hole sweep (Skill, tasks_children, + others)", () => {
  test("a Skill invocation maps to a real realm/target, not unknown:Skill", () => {
    const transcript: TranscriptMessage[] = [
      assistantMsg(
        [{ type: "tool_use", id: "call-skill", name: "Skill", input: { skill: "cockpit-design" } }],
        "2026-07-26T12:00:00.000Z",
        "line-skill"
      ),
      userMsg(
        [{ type: "tool_result", tool_use_id: "call-skill", content: "ok", is_error: false }],
        "2026-07-26T12:00:01.000Z"
      ),
    ];
    const events = adaptTranscriptToEvents(transcript, PRINCIPAL_CONTEXT);
    const skillEvent = events.find((e) => e.verb === "execute" && e.target.realm === "agents");
    expect(skillEvent).toBeDefined();
    expect(skillEvent?.unmapped).toBe(false);
    expect(skillEvent?.target.id).toBe("agents:skill:cockpit-design");
    expect(skillEvent?.target.id).not.toContain("unknown");
  });

  test("mcp__minsky__tasks_children maps to minsky-substrate, not unknown:tasks_children", () => {
    const transcript: TranscriptMessage[] = [
      assistantMsg(
        [
          {
            type: "tool_use",
            id: "call-children",
            name: "mcp__minsky__tasks_children",
            input: { taskId: "mt#3258" },
          },
        ],
        "2026-07-26T12:00:00.000Z",
        "line-children"
      ),
      userMsg(
        [{ type: "tool_result", tool_use_id: "call-children", content: "ok", is_error: false }],
        "2026-07-26T12:00:01.000Z"
      ),
    ];
    const events = adaptTranscriptToEvents(transcript, PRINCIPAL_CONTEXT);
    const childrenEvent = events.find((e) => e.verb === "read" && e.target.realm === MINSKY_REALM);
    expect(childrenEvent).toBeDefined();
    expect(childrenEvent?.unmapped).toBe(false);
    expect(childrenEvent?.target.id).toBe("minsky:task:mt#3258");
  });
});

describe("adaptTranscriptToEvents — AT3: unknown-tool fallback + coverage metric", () => {
  test("conversational events (speak/think/ask) are excluded from the coverage denominator", () => {
    const transcript: TranscriptMessage[] = [
      userMsg("hello there", "2026-07-24T12:20:00.000Z"),
      assistantMsg(
        [
          { type: "thinking", thinking: "let me consider this" },
          { type: "text", text: "here is my answer" },
        ],
        "2026-07-24T12:20:01.000Z",
        "line-speak"
      ),
    ];
    const events = adaptTranscriptToEvents(transcript, PRINCIPAL_CONTEXT);
    expect(events.some((e) => e.verb === "ask")).toBe(true);
    expect(events.some((e) => e.verb === "speak")).toBe(true);
    expect(events.some((e) => e.verb === "think")).toBe(true);
    const coverage = computeAdapterCoverage(events);
    expect(coverage.totalToolEvents).toBe(0);
    expect(coverage.coverage).toBe(1);
  });
});

describe("adaptTranscriptToEvents — Amendment 2: child-session dispatch-prompt attribution", () => {
  test("a child transcript's dispatch-prompt line does NOT emit a principal event", () => {
    const childContext: AdapterContext = {
      agentSessionId: "child-agent-1",
      userTurnActor: { kind: "agent", agentSessionId: "parent-agent-1" },
    };
    const childTranscript: TranscriptMessage[] = [
      userMsg("You are a subagent. Implement mt#3157 per its spec...", "2026-07-24T13:00:00.000Z"),
    ];

    const events = adaptTranscriptToEvents(childTranscript, childContext);
    const ask = events.find((e) => e.verb === "ask");
    expect(ask).toBeDefined();
    expect(ask?.actor.kind).toBe("agent");
    expect(ask?.actor.agentSessionId).toBe("parent-agent-1");
    expect(events.some((e) => e.actor.kind === "principal")).toBe(false);
  });

  test("the same child transcript's assistant turns are still attributed to the child agent itself", () => {
    const childContext: AdapterContext = {
      agentSessionId: "child-agent-1",
      userTurnActor: { kind: "agent", agentSessionId: "parent-agent-1" },
    };
    const childTranscript: TranscriptMessage[] = [
      userMsg("dispatch prompt", "2026-07-24T13:00:00.000Z"),
      assistantMsg(
        [{ type: "text", text: "acknowledged" }],
        "2026-07-24T13:00:01.000Z",
        "line-ack"
      ),
    ];
    const events = adaptTranscriptToEvents(childTranscript, childContext);
    const speak = events.find((e) => e.verb === "speak");
    expect(speak?.actor.kind).toBe("agent");
    expect(speak?.actor.agentSessionId).toBe("child-agent-1");
  });
});

describe("adaptTranscriptToEvents — synthetic-interrupt marker handling", () => {
  test("a synthetic interrupt marker line does not emit an ask event", () => {
    const transcript: TranscriptMessage[] = [
      userMsg("[Request interrupted by user for tool use]", "2026-07-24T14:00:00.000Z"),
    ];
    const events = adaptTranscriptToEvents(transcript, PRINCIPAL_CONTEXT);
    expect(events).toHaveLength(0);
  });
});
