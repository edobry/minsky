/**
 * `run()` wiring for the user-prompt meaning stages.
 *
 * Separate from `retrospective-trigger-scanner.test.ts`, which pins the
 * deterministic behaviour with nomination switched off file-wide. Here both
 * ladders are handed in through `RunDeps`, so no test reaches a provider and
 * each can say exactly what the stages returned.
 */
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  NOMINATION_DISABLE_ENV_VAR,
  RUNG3_DISABLE_ENV_VAR,
  run,
  type NominatedDetection,
  type RunDeps,
} from "./retrospective-trigger-scanner";
import {
  REPORTED_SEGMENT_MAX_CHARS,
  USER_CORRECTION_CONFIRMED_INJECTS,
  USER_CORRECTION_FAMILY,
  type UserCorrectionLadderOptions,
  type UserCorrectionLadderResult,
} from "./retrospective-user-correction";
import type { DispatchContext } from "./registry";
import type { TranscriptLine } from "./transcript";
import type { ClaudeHookInput } from "./types";

const ORIGINAL_NOMINATION_DISABLE = process.env[NOMINATION_DISABLE_ENV_VAR];
const ORIGINAL_RUNG3_DISABLE = process.env[RUNG3_DISABLE_ENV_VAR];

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

beforeEach(() => {
  delete process.env[NOMINATION_DISABLE_ENV_VAR];
  delete process.env[RUNG3_DISABLE_ENV_VAR];
});

afterEach(() => {
  restoreEnv(NOMINATION_DISABLE_ENV_VAR, ORIGINAL_NOMINATION_DISABLE);
  restoreEnv(RUNG3_DISABLE_ENV_VAR, ORIGINAL_RUNG3_DISABLE);
});

afterAll(() => {
  restoreEnv(NOMINATION_DISABLE_ENV_VAR, ORIGINAL_NOMINATION_DISABLE);
  restoreEnv(RUNG3_DISABLE_ENV_VAR, ORIGINAL_RUNG3_DISABLE);
});

const HOOK_EVENT_NAME = "UserPromptSubmit";
const HOOK_INPUT: ClaudeHookInput = {
  session_id: "user-ladder-test-session",
  transcript_path: "/mock/transcript.jsonl",
  cwd: "/test",
  hook_event_name: HOOK_EVENT_NAME,
};

/** Worded outside every Rung-1 pattern, like the prompt that went undetected. */
const UNLISTED_CORRECTION = "Why are you telling me it cannot be looked up?";
/** Matches a Rung-1 pattern outright. */
const LISTED_CORRECTION = "why did you do that?";
const PLAIN_PROMPT = "Please add a dry-run flag to the migration script.";
const ASSISTANT_TEXT = "The migration script now validates its arguments.";
const APOLOGY_PHRASE = "I owe you an apology";
const ENFORCING_FIELD = "user_nomination_enforcing";
const DEGRADED_FIELD = "user_nomination_degraded";
const PROVIDER_UNAVAILABLE = "provider-unavailable";
const USER_SIGNAL_HEADER = "User correction signal detected";

function userLine(text: string): TranscriptLine {
  return { type: "user", message: { role: "user", content: text } };
}

function assistantLine(text: string): TranscriptLine {
  return { type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } };
}

function ctxWithLines(transcriptLines: TranscriptLine[]): DispatchContext {
  return {
    event: HOOK_EVENT_NAME,
    hostCapSec: 15,
    budgets: { overallBudgetMs: 9000, fetchTimeoutMs: 4950, gitTimeoutMs: 1530 },
    transcriptCandidates: ["/mock/transcript.jsonl"],
    transcriptLines,
  };
}

/** The transcript already holds the firing prompt: nothing follows it. */
function ctxFor(currentPrompt: string, assistantText = ASSISTANT_TEXT): DispatchContext {
  return ctxWithLines([
    userLine("an earlier prompt"),
    assistantLine(assistantText),
    userLine(currentPrompt),
  ]);
}

/**
 * The usual shape at prompt-submit time: the transcript ends with the turn
 * that just completed, and the firing prompt has not been written to it yet.
 */
function ctxBeforePromptLands(previousPrompt: string): DispatchContext {
  return ctxWithLines([userLine(previousPrompt), assistantLine(ASSISTANT_TEXT)]);
}

const CLEAN_ASSISTANT: NominatedDetection = {
  matches: [],
  nominatedFamilies: [],
  confirmedFamilies: [],
};

const RUNG1_ASSISTANT: NominatedDetection = {
  matches: [{ family: "R1", matchedPhrase: APOLOGY_PHRASE }],
  nominatedFamilies: [],
  confirmedFamilies: [],
};

const CONFIRMED: UserCorrectionLadderResult = {
  nominated: true,
  confirmed: true,
  segment: UNLISTED_CORRECTION,
  score: 0.77,
  context: UNLISTED_CORRECTION,
  judgedTextHash: "0123456789abcdef",
  judgedTextLength: UNLISTED_CORRECTION.length,
  rung3: { attempted: true, latencyMs: 900 },
};

const REJECTED: UserCorrectionLadderResult = {
  ...CONFIRMED,
  confirmed: false,
};

const EVALUATED_CLEAN: UserCorrectionLadderResult = { nominated: false, confirmed: false };

const NOMINATION_DEGRADED: UserCorrectionLadderResult = {
  nominated: false,
  confirmed: false,
  degradedReason: PROVIDER_UNAVAILABLE,
  degradedDetail: "openai: connection refused",
};

interface Harness {
  deps: RunDeps;
  evaluations: Record<string, unknown>[];
  userCalls: Array<{ text: string; options: UserCorrectionLadderOptions | undefined }>;
}

function harness(
  userResult: UserCorrectionLadderResult,
  opts: { assistant?: NominatedDetection; injects?: boolean } = {}
): Harness {
  const evaluations: Record<string, unknown>[] = [];
  const userCalls: Harness["userCalls"] = [];
  return {
    evaluations,
    userCalls,
    deps: {
      appendEvaluationRecordFn: (_cwd, record) => {
        evaluations.push(record);
      },
      detectAssistantFn: async () => opts.assistant ?? CLEAN_ASSISTANT,
      detectUserCorrectionByMeaningFn: async (text, _deps, _confirmDeps, options) => {
        userCalls.push({ text, options });
        return userResult;
      },
      ...(opts.injects !== undefined ? { userCorrectionInjects: opts.injects } : {}),
    },
  };
}

type Calibration = Record<string, unknown> & {
  matches: Array<{
    family: string;
    phrase: string;
    rung?: string;
    phrase_is_nomination_artifact?: boolean;
  }>;
};

describe("run(): a correction worded outside the pattern list", () => {
  test("a confirmed nomination injects the user-correction reminder and is recorded as a rung-3 fire", async () => {
    const h = harness(CONFIRMED, { injects: true });
    const outcome = await run(HOOK_INPUT, ctxFor(UNLISTED_CORRECTION), h.deps);

    expect(outcome?.additionalContext).toContain(USER_SIGNAL_HEADER);
    expect(outcome?.additionalContext).toContain(UNLISTED_CORRECTION);

    const cal = outcome?.calibration as Calibration;
    expect(cal.matches).toEqual([
      {
        family: USER_CORRECTION_FAMILY,
        phrase: UNLISTED_CORRECTION,
        rung: "rung3",
        phrase_is_nomination_artifact: true,
      },
    ]);
    expect(cal["user_nominated"]).toBe(true);
    expect(cal["user_confirmed"]).toBe(true);
    expect(cal[ENFORCING_FIELD]).toBe(true);
    expect(cal["user_nomination_score"]).toBe(0.77);
    expect(cal["user_judged_text_hash"]).toBe("0123456789abcdef");
    // The assistant-turn fields describe the other ladder and stay its own.
    expect(cal["confirmed_families"]).toEqual([]);

    expect(h.evaluations).toHaveLength(1);
    expect(h.evaluations[0]?.["fired"]).toBe(true);
    expect(h.evaluations[0]?.["match_families"]).toEqual([USER_CORRECTION_FAMILY]);
    expect(h.evaluations[0]?.["user_confirmed"]).toBe(true);
  });

  test("the stages are asked about the current prompt, with the confirm stage on", async () => {
    const h = harness(CONFIRMED, { injects: true });
    await run(HOOK_INPUT, ctxFor(UNLISTED_CORRECTION), h.deps);

    expect(h.userCalls).toEqual([{ text: UNLISTED_CORRECTION, options: { confirm: true } }]);
  });

  test("with injection off, a confirmed nomination is recorded and nothing is injected", async () => {
    const h = harness(CONFIRMED, { injects: false });
    const outcome = await run(HOOK_INPUT, ctxFor(UNLISTED_CORRECTION), h.deps);

    expect(outcome?.additionalContext).toBeUndefined();
    const cal = outcome?.calibration as Calibration;
    expect(cal.matches).toEqual([]);
    expect(cal["user_nominated"]).toBe(true);
    expect(cal["user_confirmed"]).toBe(true);
    expect(cal[ENFORCING_FIELD]).toBe(false);
    expect(h.evaluations[0]?.["fired"]).toBe(false);
  });

  test("without an explicit setting, injection follows the shipped constant", async () => {
    const h = harness(CONFIRMED);
    const outcome = await run(HOOK_INPUT, ctxFor(UNLISTED_CORRECTION), h.deps);

    expect(outcome?.additionalContext !== undefined).toBe(USER_CORRECTION_CONFIRMED_INJECTS);
    expect((outcome?.calibration as Calibration)[ENFORCING_FIELD]).toBe(
      USER_CORRECTION_CONFIRMED_INJECTS
    );
  });

  test("a nomination the confirm stage rejected injects nothing and is still recorded", async () => {
    const h = harness(REJECTED, { injects: true });
    const outcome = await run(HOOK_INPUT, ctxFor(UNLISTED_CORRECTION), h.deps);

    expect(outcome?.additionalContext).toBeUndefined();
    const cal = outcome?.calibration as Calibration;
    expect(cal.matches).toEqual([]);
    expect(cal["user_nominated"]).toBe(true);
    expect(cal["user_confirmed"]).toBe(false);
    expect(cal["user_rung3"]).toEqual({ attempted: true, latencyMs: 900 });
  });

  test("a long nominated sentence is quoted as a bounded prefix", async () => {
    const longSegment = `${UNLISTED_CORRECTION} ${"and another clause ".repeat(30)}`.trim();
    const h = harness({ ...CONFIRMED, segment: longSegment }, { injects: true });
    const outcome = await run(HOOK_INPUT, ctxFor(longSegment), h.deps);

    const cal = outcome?.calibration as Calibration;
    const reported = cal.matches[0]?.phrase ?? "";
    expect(reported).toHaveLength(REPORTED_SEGMENT_MAX_CHARS);
    expect(longSegment.startsWith(reported)).toBe(true);
    expect(outcome?.additionalContext).not.toContain(longSegment);
  });
});

describe("run(): the deterministic result stays authoritative", () => {
  test("a prompt Rung 1 already matched never reaches the meaning stages", async () => {
    const h = harness(CONFIRMED, { injects: true });
    const outcome = await run(HOOK_INPUT, ctxFor(LISTED_CORRECTION), h.deps);

    expect(h.userCalls).toHaveLength(0);
    const cal = outcome?.calibration as Calibration;
    expect(cal.matches).toHaveLength(1);
    expect(cal.matches[0]?.family).toBe(USER_CORRECTION_FAMILY);
    expect(cal.matches[0]?.rung).toBe("rung1");
    // Not evaluated is a different statement from evaluated-and-clean.
    expect("user_nominated" in cal).toBe(false);
  });

  test("a degraded nomination stage leaves an assistant-side Rung-1 fire exactly as it was", async () => {
    const degraded = harness(NOMINATION_DEGRADED, { assistant: RUNG1_ASSISTANT, injects: true });
    const healthy = harness(EVALUATED_CLEAN, { assistant: RUNG1_ASSISTANT, injects: true });

    const degradedOutcome = await run(HOOK_INPUT, ctxFor(PLAIN_PROMPT), degraded.deps);
    const healthyOutcome = await run(HOOK_INPUT, ctxFor(PLAIN_PROMPT), healthy.deps);

    const healthyContext = healthyOutcome?.additionalContext ?? "";
    expect(healthyContext).toContain(APOLOGY_PHRASE);
    expect(degradedOutcome?.additionalContext ?? "").toBe(healthyContext);
    const degradedCal = degradedOutcome?.calibration as Calibration;
    const healthyCal = healthyOutcome?.calibration as Calibration;
    expect(degradedCal.matches).toEqual(healthyCal.matches);
    expect(degradedCal[DEGRADED_FIELD]).toBe(PROVIDER_UNAVAILABLE);
    expect(degradedCal["user_nomination_degraded_detail"]).toBe("openai: connection refused");
  });

  test("a degraded nomination stage with nothing else to report is still recorded, never silent", async () => {
    const h = harness(NOMINATION_DEGRADED, { injects: true });
    const outcome = await run(HOOK_INPUT, ctxFor(PLAIN_PROMPT), h.deps);

    expect(outcome?.additionalContext).toBeUndefined();
    const cal = outcome?.calibration as Calibration;
    expect(cal.matches).toEqual([]);
    expect(cal["user_nominated"]).toBe(false);
    expect(cal[DEGRADED_FIELD]).toBe(PROVIDER_UNAVAILABLE);
    expect(h.evaluations[0]?.[DEGRADED_FIELD]).toBe(PROVIDER_UNAVAILABLE);
  });

  test("a degraded confirm stage injects nothing and records which stage failed", async () => {
    const h = harness(
      {
        ...REJECTED,
        rung3: { attempted: true, degraded: true, degradedReason: "provider-error", latencyMs: 80 },
      },
      { injects: true }
    );
    const outcome = await run(HOOK_INPUT, ctxFor(UNLISTED_CORRECTION), h.deps);

    expect(outcome?.additionalContext).toBeUndefined();
    expect((outcome?.calibration as Calibration)["user_rung3"]).toMatchObject({
      degraded: true,
      degradedReason: "provider-error",
    });
  });

  test("a prompt the stages evaluated and found clean yields no outcome and one evaluation record", async () => {
    const h = harness(EVALUATED_CLEAN, { injects: true });
    const outcome = await run(HOOK_INPUT, ctxFor(PLAIN_PROMPT), h.deps);

    expect(outcome).toBeNull();
    expect(h.evaluations).toHaveLength(1);
    expect(h.evaluations[0]?.["user_nominated"]).toBe(false);
    expect(h.evaluations[0]?.["fired"]).toBe(false);
  });
});

describe("run(): kill switches", () => {
  test("the nomination kill switch keeps the meaning stages from running at all", async () => {
    process.env[NOMINATION_DISABLE_ENV_VAR] = "1";
    const h = harness(CONFIRMED, { injects: true });
    const outcome = await run(HOOK_INPUT, ctxFor(UNLISTED_CORRECTION), h.deps);

    expect(h.userCalls).toHaveLength(0);
    expect(outcome).toBeNull();
    expect("user_nominated" in (h.evaluations[0] ?? {})).toBe(false);
  });

  test("the confirm kill switch runs nomination only", async () => {
    process.env[RUNG3_DISABLE_ENV_VAR] = "1";
    const h = harness(REJECTED, { injects: true });
    await run(HOOK_INPUT, ctxFor(UNLISTED_CORRECTION), h.deps);

    expect(h.userCalls).toEqual([{ text: UNLISTED_CORRECTION, options: { confirm: false } }]);
  });
});

describe("run(): the two ladders overlap in time", () => {
  test("the user-prompt stages have started before the assistant-turn scan finishes", async () => {
    let releaseAssistant: (value: NominatedDetection) => void = () => undefined;
    const assistantGate = new Promise<NominatedDetection>((resolve) => {
      releaseAssistant = resolve;
    });
    let userStartedBeforeAssistantFinished: boolean | undefined;
    let userStarted = false;

    const deps: RunDeps = {
      appendEvaluationRecordFn: () => undefined,
      detectAssistantFn: async () => {
        const detection = await assistantGate;
        userStartedBeforeAssistantFinished = userStarted;
        return detection;
      },
      detectUserCorrectionByMeaningFn: async () => {
        userStarted = true;
        return CONFIRMED;
      },
      userCorrectionInjects: true,
    };

    const pending = run(HOOK_INPUT, ctxFor(UNLISTED_CORRECTION), deps);
    // Let run() reach its first await; the assistant scan is still gated.
    await Promise.resolve();
    await Promise.resolve();
    expect(userStarted).toBe(true);

    releaseAssistant(CLEAN_ASSISTANT);
    const outcome = await pending;

    expect(userStartedBeforeAssistantFinished).toBe(true);
    expect(outcome?.additionalContext).toContain(USER_SIGNAL_HEADER);
  });
});

describe("run(): which prompt is judged", () => {
  const MATCH_FAMILIES = "match_families";

  test("the submitted prompt is judged when the transcript does not hold it yet", async () => {
    const h = harness(CONFIRMED, { injects: true });
    const outcome = await run(
      { ...HOOK_INPUT, prompt: UNLISTED_CORRECTION },
      ctxBeforePromptLands(PLAIN_PROMPT),
      h.deps
    );

    expect(h.userCalls.map((c) => c.text)).toEqual([UNLISTED_CORRECTION]);
    expect(outcome?.additionalContext).toContain(UNLISTED_CORRECTION);
  });

  test("a correction in the PREVIOUS prompt is not read as the submitted one", async () => {
    const h = harness(EVALUATED_CLEAN);
    const outcome = await run(
      { ...HOOK_INPUT, prompt: PLAIN_PROMPT },
      ctxBeforePromptLands(LISTED_CORRECTION),
      h.deps
    );

    // Rung 1 matched nothing in the submitted prompt, so the stages were asked
    // about it — and about it alone.
    expect(h.userCalls.map((c) => c.text)).toEqual([PLAIN_PROMPT]);
    expect(outcome).toBeNull();
    expect(h.evaluations[0]?.[MATCH_FAMILIES]).toEqual([]);
  });

  test("the submitted prompt is judged once when the transcript already holds it", async () => {
    const h = harness(EVALUATED_CLEAN);
    await run({ ...HOOK_INPUT, prompt: UNLISTED_CORRECTION }, ctxFor(UNLISTED_CORRECTION), h.deps);

    expect(h.userCalls.map((c) => c.text)).toEqual([UNLISTED_CORRECTION]);
  });

  test("a conversation's first prompt is judged with no transcript lines at all", async () => {
    const h = harness(CONFIRMED, { injects: false });
    const outcome = await run(
      { ...HOOK_INPUT, prompt: UNLISTED_CORRECTION },
      ctxWithLines([]),
      h.deps
    );

    expect(h.userCalls.map((c) => c.text)).toEqual([UNLISTED_CORRECTION]);
    expect(h.evaluations).toHaveLength(1);
    expect(h.evaluations[0]?.["user_confirmed"]).toBe(true);
    expect(outcome?.additionalContext).toBeUndefined();
  });

  test("a listed correction in the submitted prompt fires Rung 1 before the transcript holds it", async () => {
    const h = harness(EVALUATED_CLEAN);
    const outcome = await run(
      { ...HOOK_INPUT, prompt: LISTED_CORRECTION },
      ctxBeforePromptLands(PLAIN_PROMPT),
      h.deps
    );

    expect(outcome?.additionalContext).toContain(USER_SIGNAL_HEADER);
    expect(h.userCalls).toHaveLength(0);
  });

  test("with no prompt on the event and none landed, the previous prompt is not judged", async () => {
    const h = harness(CONFIRMED, { injects: true });
    const outcome = await run(HOOK_INPUT, ctxBeforePromptLands(LISTED_CORRECTION), h.deps);

    expect(h.userCalls).toHaveLength(0);
    expect(outcome).toBeNull();
    expect(h.evaluations[0]?.[MATCH_FAMILIES]).toEqual([]);
  });

  test("no prompt and no transcript is nothing to evaluate", async () => {
    const h = harness(CONFIRMED, { injects: true });
    const outcome = await run(HOOK_INPUT, ctxWithLines([]), h.deps);

    expect(outcome).toBeNull();
    expect(h.userCalls).toHaveLength(0);
    expect(h.evaluations).toHaveLength(0);
  });
});
