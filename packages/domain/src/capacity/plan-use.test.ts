/**
 * Tests for the table of programs and its answers (mt#5961). Pure: made-up sign-ins, a fixed clock
 * and a fixed time zone.
 */
import { describe, expect, test } from "bun:test";
import { PLAN_PROGRAMS, planUse, planUseText, type PlanProgram } from "./plan-use";
import type { PlanUnknownReason, SignInPlan, SignIns } from "./sign-ins";

const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 11, 22, 20, 0, 0);
const NAMED_AT = NOW - 31 * HOUR;
const CLOCK = { now: NOW, timeZone: "UTC" };
const EXPECTED = "Expected from the code, not confirmed by the running program.";
const CHATGPT_REVIEWS = "PR reviewer, ChatGPT reviews";
const CLAUDE_REVIEWS = "PR reviewer, Claude reviews";
const CODEX = "Codex, app and command line";
const BY_PROGRAM = "reported-by-program";
const OWN_SIGN_IN = "reviewer-chatgpt";
const NOT_RECOGNIZED = "login-not-recognized";

const ultra: SignInPlan = { kind: "plan", plan: "ultra", namedAt: NAMED_AT };
const pro: SignInPlan = { kind: "plan", plan: "pro", namedAt: NAMED_AT };
const signIns = (changes: Partial<SignIns> = {}): SignIns => ({
  claudeCode: ultra,
  codex: pro,
  reviewerChatGpt: pro,
  reviewerReport: null,
  ...changes,
});
const reported = (
  routes: NonNullable<SignIns["reviewerReport"]>["routes"],
  startedAt = NOW - 11 * HOUR
) => signIns({ reviewerReport: { startedAt, routes } });

const rows = (state = signIns(), program?: PlanProgram) => planUse(state, { ...CLOCK, program });
const row = (name: string, state?: SignIns) => {
  const found = rows(state).find((r) => r.name === name);
  if (found === undefined) throw new Error(`no row named ${name}`);
  return found;
};

describe("planUse — the table", () => {
  test("lists every program with its provider, payment and plan", () => {
    expect(rows().map((r) => [r.program, r.provider, r.paidBy, r.plan])).toEqual([
      ["claude", "anthropic", "plan", "Claude Ultra"],
      ["claude", "anthropic", "plan", "Claude Ultra"],
      ["codex", "openai", "plan", "ChatGPT Pro"],
      ["reviewer", "openai", "plan", "ChatGPT Pro"],
      ["reviewer", "anthropic", "plan", "Claude Ultra"],
      ["benchmarks", "openai", "plan", "ChatGPT Pro"],
      ["benchmarks", "anthropic", "plan", "Claude Ultra"],
      ["embeddings", "openai", "key", null],
      ["summaries", "openai", "key", null],
    ]);
  });

  test("a program name narrows the list; every name has at least one row", () => {
    for (const program of PLAN_PROGRAMS) {
      const found = rows(signIns(), program);
      expect(found.length).toBeGreaterThan(0);
      expect(new Set(found.map((r) => r.program))).toEqual(new Set([program]));
    }
  });

  test("only a client that reads its own sign-in goes without the caveat", () => {
    const sure = rows().filter((r) => r.basis === "own-sign-in");
    expect(sure.map((r) => r.name)).toEqual(["Claude Code in the terminal and its workers", CODEX]);
    for (const r of rows()) expect(r.how.includes(EXPECTED)).toBe(r.basis !== "own-sign-in");
  });

  test("says where the plan name comes from and how old it is", () => {
    const codex = row(CODEX);
    expect(codex.namedAt).toBe(new Date(NAMED_AT).toISOString());
    expect(codex.how).toBe(
      "It uses Codex's own sign-in, read just now. " +
        "The plan name is from Dec 21, 2026 at 13:00 UTC (31 hours ago)."
    );
    const undated = signIns({ codex: { ...pro, namedAt: null } });
    expect(row(CODEX, undated).how).toContain("The sign-in does not say how old the plan name is.");
    const future = signIns({ codex: { ...pro, namedAt: 1e300 } });
    expect(row(CODEX, future)).toMatchObject({ namedAt: null });
  });

  test("the reviewer's ChatGPT row says that the two logins match", () => {
    expect(row(CHATGPT_REVIEWS).how).toContain(
      "Its sign-in and Codex's have the same verified login, compared just now."
    );
  });
});

describe("planUse — unknown", () => {
  test("each reason is a fixed code with a sentence that names the sign-in by its role", () => {
    const sentences: Record<PlanUnknownReason, string> = {
      "not-signed-in": "The reviewer's ChatGPT sign-in was not found on this Mac.",
      "login-not-recognized": "No other ChatGPT sign-in read here has the reviewer's login.",
      "no-login-in-sign-in": "The reviewer's ChatGPT sign-in holds no verified login to compare.",
      "company-plan":
        "The logins match, but Codex is on a company plan, and one login can hold a personal " +
        "plan beside it.",
      "not-visible-from-here":
        "The reviewer's ChatGPT sign-in names no plan that this command knows.",
      unreadable: "The reviewer's ChatGPT sign-in could not be read.",
    };
    for (const [reason, sentence] of Object.entries(sentences)) {
      const reviewerChatGpt = {
        kind: "unknown",
        reason: reason as PlanUnknownReason,
        about: "reviewer",
      } as const;
      expect(row(CHATGPT_REVIEWS, signIns({ reviewerChatGpt }))).toMatchObject({
        paidBy: "unknown",
        plan: null,
        reason,
        namedAt: null,
        how: `${sentence} ${EXPECTED}`,
      });
    }
  });

  test("an unknown Claude plan is unknown for every program that uses it", () => {
    const claudeCode = {
      kind: "unknown",
      reason: "not-visible-from-here",
      about: "claude-code",
    } as const;
    const claude = rows(signIns({ claudeCode })).filter((r) => r.provider === "anthropic");
    expect(claude).toHaveLength(4);
    for (const r of claude) expect(r).toMatchObject({ paidBy: "unknown", plan: null });
  });
});

describe("planUse — with a report of the running reviewer", () => {
  const REPORTED =
    "Reported by the reviewer when it started, on Dec 22, 2026 at 09:00 UTC (11 hours ago).";

  test("both normal sign-ins are confirmed, for the reviewer's rows only", () => {
    const state = reported({ openai: OWN_SIGN_IN, anthropic: "claude-code" });
    for (const [name, plan] of [
      [CHATGPT_REVIEWS, "ChatGPT Pro"],
      [CLAUDE_REVIEWS, "Claude Ultra"],
    ] as const) {
      const r = row(name, state);
      expect(r).toMatchObject({ paidBy: "plan", plan, basis: BY_PROGRAM });
      expect(r.how).toContain(REPORTED);
      expect(r.how).not.toContain(EXPECTED);
    }
    const others = rows(state).filter((r) => r.program !== "reviewer");
    expect(others).toEqual(rows().filter((r) => r.program !== "reviewer"));
  });

  test("a confirmed sign-in whose login is not recognized stays unknown", () => {
    const state = {
      ...reported({ openai: OWN_SIGN_IN }),
      reviewerChatGpt: {
        kind: "unknown",
        reason: NOT_RECOGNIZED,
        about: "reviewer",
      } as const,
    };
    expect(row(CHATGPT_REVIEWS, state)).toMatchObject({
      paidBy: "unknown",
      plan: null,
      basis: BY_PROGRAM,
    });
  });

  test("another Claude sign-in than the normal one is not this Mac's plan", () => {
    for (const signIn of ["claude-token", "claude-other-config"] as const) {
      const r = row(CLAUDE_REVIEWS, reported({ anthropic: signIn }));
      expect(r).toMatchObject({
        paidBy: "unknown",
        plan: null,
        reason: NOT_RECOGNIZED,
        namedAt: null,
        basis: BY_PROGRAM,
      });
      expect(r.how).toContain("instead of this Mac's normal one");
      expect(r.how).toContain(REPORTED);
    }
  });

  test("a metered key is no plan", () => {
    const r = row(CLAUDE_REVIEWS, reported({ anthropic: "api-key" }));
    expect(r).toMatchObject({ paidBy: "key", plan: null, basis: BY_PROGRAM });
    expect(r.how).toBe(`It uses a metered Anthropic key. ${REPORTED}`);
  });

  test("an unknown value, or a start in the future, leaves the row unconfirmed", () => {
    const plain = row(CLAUDE_REVIEWS);
    expect(row(CLAUDE_REVIEWS, reported({ anthropic: "unrecognized" }))).toEqual(plain);
    expect(row(CLAUDE_REVIEWS, reported({ anthropic: "claude-code" }, NOW + HOUR))).toEqual(plain);
  });

  test("a route that the reviewer left out says so", () => {
    const r = row(CLAUDE_REVIEWS, reported({ openai: OWN_SIGN_IN }));
    expect(r).toMatchObject({ paidBy: "plan", basis: "expected-from-code" });
    expect(r.how).toContain("The running reviewer did not list this route when it started.");
    expect(r.how).toContain(EXPECTED);
  });
});

describe("planUseText", () => {
  test("puts the answer on the first line and the grounds below it", () => {
    const claudeCode = { kind: "unknown", reason: "unreadable", about: "claude-code" } as const;
    expect(planUseText(rows(signIns({ claudeCode }), "reviewer"))).toBe(
      [
        "PR reviewer, ChatGPT reviews: ChatGPT Pro plan",
        "  Its sign-in and Codex's have the same verified login, compared just now. The plan is the " +
          "one that Codex's sign-in names. The plan name is from Dec 21, 2026 at 13:00 UTC " +
          `(31 hours ago). ${EXPECTED}`,
        "PR reviewer, Claude reviews: unknown (unreadable)",
        `  Claude Code's sign-in could not be read. ${EXPECTED}`,
      ].join("\n")
    );
    expect(planUseText(rows(signIns(), "embeddings"))).toStartWith(
      "Embeddings for memory, task and rule search: metered OpenAI key, no plan\n"
    );
  });
});
