/**
 * Tests for the supervisor's production wiring (mt#4571).
 *
 * Two things are worth pinning here, and they are the two the tick's own tests
 * cannot reach because the tick takes them as injected values:
 *
 *  1. `livenessFromRecord` — the mapping from `DrivenSessionStatus` onto the
 *     liveness the tick reasons about. The first version of this function was
 *     written against a GUESSED status vocabulary (it checked for an `"error"`
 *     status that does not exist and never checked `"unrecoverable"`, which
 *     does); the compiler caught it. A test that names all five real statuses
 *     is what stops the next edit from re-guessing, since four of them map to
 *     three different outcomes and only one is obvious.
 *  2. `buildSupervisedChildInstructions` — a supervised child is told nobody is
 *     reading its chat. If that sentence is ever dropped, the child politely
 *     asks a question and waits forever, and every symptom looks like a stall
 *     rather than a missing instruction.
 */
import { FakeTaskService } from "@minsky/domain/tasks/fake-task-service";
import { generateSubagentPrompt } from "@minsky/domain/session/prompt-generation";
import { describe, test, expect } from "bun:test";
import {
  buildSupervisedChildInstructions,
  livenessFromRecord,
  supervisedChildPromptParams,
} from "./task-supervision-sweep";
import type { DrivenSessionRecord, DrivenSessionStatus } from "./driven-session-host";

function recordWithStatus(status: DrivenSessionStatus): DrivenSessionRecord {
  // Only `status` is read by livenessFromRecord; the cast keeps the fixture to
  // the one field under test rather than fabricating a whole record.
  return { status } as DrivenSessionRecord;
}

describe("livenessFromRecord", () => {
  test("a running or freshly-spawned child is live", () => {
    expect(livenessFromRecord(recordWithStatus("running"))).toBe("live");
    expect(livenessFromRecord(recordWithStatus("spawned"))).toBe("live");
  });

  test("a clean exit is `exited`, which the tick reads as possibly stranded", () => {
    // `exitStatus` resolves "exited" only for code 0 or an explicit stop, so
    // this genuinely is the clean case — and a clean exit with the task still
    // open is the stranded-child signal, not a failure.
    expect(livenessFromRecord(recordWithStatus("exited"))).toBe("exited");
  });

  test("both failure statuses map to crashed, including `unrecoverable`", () => {
    // `unrecoverable` is the one the original version missed: it is terminal
    // (isTerminalStatus includes it) and it carries an unrecoverableReason such
    // as a workspace that no longer exists. Reading it as a clean exit would
    // file a real failure as a stranded child.
    expect(livenessFromRecord(recordWithStatus("crashed"))).toBe("crashed");
    expect(livenessFromRecord(recordWithStatus("unrecoverable"))).toBe("crashed");
  });

  test("`reconnecting` is unknown, so the dispatch keeps its slot", () => {
    // The session driver died and mt#3038 deliberately does not respawn it
    // eagerly. The conversation is still resumable, so settling it would
    // discard recoverable work and free a slot for a duplicate child.
    expect(livenessFromRecord(recordWithStatus("reconnecting"))).toBe("unknown");
  });

  test("a session this process has no record of is unknown, never exited", () => {
    // A restarted daemon has no in-memory record of a child it started before
    // the restart. Reading that as an exit would strand every dispatch across
    // every restart, which is precisely what this feature exists to survive.
    expect(livenessFromRecord(undefined)).toBe("unknown");
  });
});

describe("buildSupervisedChildInstructions", () => {
  const instructions = buildSupervisedChildInstructions({
    taskId: "mt#4554",
    umbrellaTaskId: "mt#4553",
  });

  test("names the skills the prompt does not carry for this child (mt#6055)", () => {
    // A `claude-code` prompt embeds no skills, and the child is started without the
    // implementer agent definition that would preload them.
    for (const skill of ["implement-task", "prepare-pr", "testing-guide", "error-handling"]) {
      expect(instructions).toContain(`/${skill}`);
    }
  });

  test("names the task and its umbrella", () => {
    expect(instructions).toContain("mt#4554");
    expect(instructions).toContain("mt#4553");
  });

  test("tells the child nobody is reading the conversation, and what to do instead", () => {
    expect(instructions).toContain("NOT reading this conversation");
    expect(instructions).toContain("asks_create");
  });

  test("states the supervisor's own bounds, so the child does not wait for it to act", () => {
    expect(instructions).toContain("will not merge for you");
  });
});

describe("supervisedChildPromptParams", () => {
  const words = "keep the blue ledger inside the harbour office";
  const spec = `## Direction (Eugene's words)\n\n2026-03-02, harbour chat: "${words}"`;
  const graphFor = (parents: string[]) => ({
    getAncestors: async () => parents,
    listChildren: async () => [],
  });
  const input = { taskId: "mt#4554", umbrellaTaskId: "mt#4553", model: null };
  const workspace = { sessionDir: "/sessions/abc", minskySessionId: "abc" };
  const taskService = new FakeTaskService({
    initialTasks: [
      { id: input.taskId, title: "ledger", status: "TODO" },
      { id: input.umbrellaTaskId, title: "office", status: "IN-PROGRESS", spec },
    ],
  });
  async function brief(graph: ReturnType<typeof graphFor>) {
    return generateSubagentPrompt(
      await supervisedChildPromptParams(
        input,
        workspace,
        { taskService, graph },
        new Date("2026-03-10")
      )
    ).prompt;
  }
  test("includes the umbrella direction in the child brief", async () => {
    const prompt = await brief(graphFor([input.umbrellaTaskId]));
    expect(prompt).toContain("## Direction this serves");
    expect(prompt).toContain(words);
  });
  test("keeps a child brief without a direction home byte identical", async () => {
    const plain = generateSubagentPrompt(
      await supervisedChildPromptParams(input, workspace)
    ).prompt;
    expect(await brief(graphFor([]))).toBe(plain);
  });
  test("still produces a brief when ancestry cannot be read", async () => {
    const prompt = await brief({
      ...graphFor([]),
      getAncestors: async () => {
        throw new Error("no graph");
      },
    });
    expect(prompt).toContain("could not be read");
  });

  test("names claude-code, so the prompt does not depend on the daemon's environment", async () => {
    // The sweep always starts a `claude` child. Detecting the harness from the
    // cockpit daemon's environment can read `standalone`, which drops the
    // scoped-rules section and embeds every skill body inline (mt#5784).
    const params = await supervisedChildPromptParams(
      { taskId: "mt#4554", umbrellaTaskId: "mt#4553", model: null },
      { sessionDir: "/sessions/abc", minskySessionId: "abc" }
    );
    expect(params.harness).toBe("claude-code");
    expect(params.taskId).toBe("4554");
    expect(params.sessionDir).toBe("/sessions/abc");
  });
});
