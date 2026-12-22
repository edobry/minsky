// Which notes lead the merged block, and which are dropped for space (mt#6046).
//
// Ordering is read from the REAL registry: only each guard's module is stubbed,
// so these fail if a registration loses its place.

import { describe, test, expect } from "bun:test";
import { runDispatcher, composeAdditionalContext, MERGED_CONTEXT_BUDGET_CHARS } from "./dispatcher";
import { GUARD_REGISTRY } from "./registry";
import { ACTION_REQUEST_PRIORITY } from "./registry-effects";
import type { HookOutput } from "./types";
import { baseInput, stubContext } from "./test-support/dispatcher-harness";

const EVENT = "UserPromptSubmit";

async function emit(texts: Record<string, string>): Promise<string> {
  const written: HookOutput[] = [];
  const registrations = GUARD_REGISTRY.filter((r) => r.name in texts).map((r) => ({
    ...r,
    module: () => Promise.resolve({ run: () => ({ additionalContext: texts[r.name] as string }) }),
  }));
  expect(registrations).toHaveLength(Object.keys(texts).length);
  await runDispatcher(EVENT, {
    hookFilename: "dispatch-userpromptsubmit.ts",
    registrations,
    readInputFn: () => Promise.resolve(baseInput()),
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
