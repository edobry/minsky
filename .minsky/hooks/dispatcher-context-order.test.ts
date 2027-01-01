// Which notes lead the merged block, and which are dropped for space (mt#6046).
//
// Ordering is read from the REAL registry: only each guard's module is stubbed.
// Every prompt guard not named in ONLY_INFORMS must come before the informing
// notes, so a registration that loses its place fails here.

import { describe, test, expect } from "bun:test";
import {
  runDispatcher,
  composeAdditionalContext,
  MERGED_CONTEXT_BUDGET_CHARS,
  DEFAULT_CONTEXT_PRIORITY,
  DEADLINE_NOTICE_PRIORITY,
} from "./dispatcher";
import { GUARD_REGISTRY } from "./registry";
import { ACTION_REQUEST_PRIORITY } from "./registry-effects";
import { prodStateOutcome } from "./inject-prod-state";
import type { HookOutput } from "./types";
import { baseInput, stubContext } from "./test-support/dispatcher-harness";

const EVENT = "UserPromptSubmit";
const PROD_STATE = "inject-prod-state";

// The pin, not the source: each guard's place is written at its registration.
const ONLY_INFORMS = [
  "inject-current-time",
  "inject-git-state",
  PROD_STATE,
  "inject-memory-capture",
  "context-fill-gauge",
  "memory-search",
  "calibration-review-cadence-detector",
];
// These contribute no note.
const NO_NOTE = ["auto-session-title"];
const PROMPT_GUARDS = GUARD_REGISTRY.filter((r) => r.event === EVENT);
const ASKING = PROMPT_GUARDS.map((r) => r.name).filter(
  (name) => !ONLY_INFORMS.includes(name) && !NO_NOTE.includes(name)
);

async function emit(
  texts: Record<string, string>,
  places: Record<string, number | undefined> = {}
): Promise<string> {
  const written: HookOutput[] = [];
  const registrations = GUARD_REGISTRY.filter((r) => r.name in texts).map((r) => ({
    ...r,
    module: () =>
      Promise.resolve({
        run: () => ({
          additionalContext: texts[r.name] as string,
          contextPriority: places[r.name],
        }),
      }),
  }));
  expect(registrations).toHaveLength(Object.keys(texts).length);
  await runDispatcher(EVENT, {
    hookFilename: "dispatch-userpromptsubmit.ts",
    registrations,
    // As a real event does. Without a chat record the dispatcher skips the guards that read it.
    readInputFn: () => Promise.resolve(baseInput({ transcript_path: "/made-up/chat.jsonl" })),
    writeOutputFn: (o) => written.push(o),
    logCalibrationRecordFn: () => {},
    recordFireLogFn: () => {},
    resolveDispatchContextFn: () => stubContext(),
  });
  return written[0]?.hookSpecificOutput?.additionalContext ?? "";
}

const informing = {
  "inject-current-time": "TIME",
  "inject-git-state": "GIT",
  "memory-search": "MEMORY-EXCERPT",
};

describe("notes that ask for an action come before notes that inform (mt#6046)", () => {
  test("the ask reminder comes first", async () => {
    const out = await emit({ ...informing, "ask-routing-deferral-detector": "FILE-AN-ASK" });
    expect(out).toBe("FILE-AN-ASK\n\nTIME\n\nGIT\n\nMEMORY-EXCERPT");
  });

  test.each(ASKING)("%s comes before the notes that inform", async (name) => {
    const out = await emit({ ...informing, [name]: "ASK" });
    expect(out).toBe("ASK\n\nTIME\n\nGIT\n\nMEMORY-EXCERPT");
  });

  test("no prompt guard outranks the notice about a check that ran out of time", () => {
    for (const reg of PROMPT_GUARDS) {
      expect(reg.contextPriority ?? DEFAULT_CONTEXT_PRIORITY).toBeLessThan(
        DEADLINE_NOTICE_PRIORITY
      );
    }
  });

  test("a severely stale prod state asks, so it comes before the notes that inform", async () => {
    const now = Date.parse("2026-01-02T00:00:00.000Z");
    const record = (checkedAt: string) => ({ checkedAt, ledgerRows: 1, latestAppliedAtMs: null });
    const severe = prodStateOutcome(record("2026-01-01T00:00:00.000Z"), now);
    const fresh = prodStateOutcome(record("2026-01-02T00:00:00.000Z"), now);
    expect(severe.contextPriority).toBe(ACTION_REQUEST_PRIORITY);
    expect(fresh.contextPriority).toBeUndefined();

    const out = await emit(
      { ...informing, [PROD_STATE]: "PROD" },
      { [PROD_STATE]: severe.contextPriority }
    );
    expect(out).toBe("PROD\n\nTIME\n\nGIT\n\nMEMORY-EXCERPT");
  });

  test("over the size limit the reminder stays and the memory excerpt goes", async () => {
    const memory = "M".repeat(MERGED_CONTEXT_BUDGET_CHARS - 400);
    const reminder = "A".repeat(600);
    const out = await emit({
      ...informing,
      "memory-search": memory,
      "ask-routing-deferral-detector": reminder,
    });
    expect(out).toContain(reminder);
    expect(out).not.toContain(memory);
    expect(out).toContain("omitted");
    expect(out).not.toContain("asked for an action");
  });

  test("a dropped note that asked for an action is named as one", () => {
    const out = composeAdditionalContext(
      [
        { guardName: "first-ask", priority: ACTION_REQUEST_PRIORITY, text: "K".repeat(120) },
        { guardName: "second-ask", priority: ACTION_REQUEST_PRIORITY, text: "A".repeat(400) },
        { guardName: "state-note", priority: 10, text: "S".repeat(40) },
      ],
      450
    );
    expect(out).toContain("1 of them asked for an action: second-ask.");
  });
});
