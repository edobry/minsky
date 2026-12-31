/**
 * Tests for reading the local sign-ins (mt#5961) over an in-memory filesystem. All values are
 * made up; no test opens a real sign-in or the network.
 */
import { describe, expect, test } from "bun:test";
import type { LocalFs } from "./local-sources";
import {
  CHATGPT_ROUTE,
  CLAUDE_FILE,
  CLAUDE_ROUTE,
  CODEX_FILE,
  MOCK_HOME,
  MOCK_STATE,
  NAMED_AT,
  OTHER_LOGIN,
  REPORT_FILE,
  REVIEWER_FILE,
  REVIEWER_PID,
  STARTED_AT,
  claudeState,
  codexAuth,
  leaked,
  loginClaims,
  reviewerSignIn,
  route,
  routesReport,
  signInFiles,
  signInFs,
} from "./sign-in-fixtures";
import {
  matchesCodexLogin,
  readSignIns,
  type PlanUnknownReason,
  type SignInName,
  type SignInPlan,
} from "./sign-ins";

const places = { home: MOCK_HOME, stateDir: MOCK_STATE, isRunning: () => true };
const read = (changes: Record<string, unknown> = {}) =>
  readSignIns({ ...places, fs: signInFs(signInFiles(changes)) });
const unknown = (reason: PlanUnknownReason, about: SignInName): SignInPlan => ({
  kind: "unknown",
  reason,
  about,
});
const CHATGPT_PRO: SignInPlan = { kind: "plan", plan: "pro", namedAt: NAMED_AT };
const NOT_VISIBLE = "not-visible-from-here";
const NOT_RECOGNIZED = "login-not-recognized";
const OWN_SIGN_IN = "reviewer-chatgpt";

describe("readSignIns — each sign-in's own plan name", () => {
  test("names the plan and says when the sign-in recorded it", async () => {
    expect(await read()).toEqual({
      claudeCode: { kind: "plan", plan: "ultra", namedAt: NAMED_AT },
      codex: CHATGPT_PRO,
      reviewerChatGpt: CHATGPT_PRO,
      reviewerReport: null,
    });
  });

  test("a sign-in without a plan name it knows is unknown, never a guess", async () => {
    for (const planDisplayName of [undefined, "default_claude_max_20x", "Other", 5]) {
      const { claudeCode } = await read({ [CLAUDE_FILE]: claudeState({ planDisplayName }) });
      expect(claudeCode).toEqual(unknown(NOT_VISIBLE, "claude-code"));
    }
    for (const plan of [null, "a-new-plan", 5]) {
      const { codex } = await read({ [CODEX_FILE]: codexAuth(plan) });
      expect(codex).toEqual(unknown(NOT_VISIBLE, "codex"));
    }
  });

  test("a plan name of unknown age keeps its name", async () => {
    const files = {
      [CLAUDE_FILE]: claudeState({ profileFetchedAt: undefined }),
      [CODEX_FILE]: codexAuth("pro", { iat: undefined }),
    };
    const { claudeCode, codex } = await read(files);
    expect(claudeCode).toEqual({ kind: "plan", plan: "ultra", namedAt: null });
    expect(codex).toEqual({ kind: "plan", plan: "pro", namedAt: null });
  });

  test("a missing or signed-out file is not signed in", async () => {
    const missing = { [CLAUDE_FILE]: undefined, [CODEX_FILE]: undefined };
    const signedOut = { [CLAUDE_FILE]: {}, [CODEX_FILE]: { auth_mode: "apikey", tokens: null } };
    for (const files of [missing, signedOut]) {
      expect(await read(files)).toMatchObject({
        claudeCode: unknown("not-signed-in", "claude-code"),
        codex: unknown("not-signed-in", "codex"),
      });
    }
  });

  test("a file that cannot be opened, is too large or is damaged is unreadable", async () => {
    for (const content of [Error, "x".repeat(17 * 1024 * 1024), "{"]) {
      const files = { [CLAUDE_FILE]: content, [CODEX_FILE]: content, [REVIEWER_FILE]: content };
      expect(await read(files)).toMatchObject({
        claudeCode: unknown("unreadable", "claude-code"),
        codex: unknown("unreadable", "codex"),
        reviewerChatGpt: unknown("unreadable", "reviewer"),
      });
    }
  });
});

describe("readSignIns — the reviewer's ChatGPT login compared with Codex's", () => {
  const reviewer = async (changes: Record<string, unknown>) =>
    (await read(changes)).reviewerChatGpt;

  test("the same verified login in another case or with spaces still matches", async () => {
    const claims = loginClaims(" MADE.UP.PERSON@EXAMPLE.INVALID ");
    expect(await reviewer({ [REVIEWER_FILE]: reviewerSignIn(claims) })).toEqual(CHATGPT_PRO);
  });

  test("a different login is not recognized", async () => {
    const other = reviewerSignIn(loginClaims(OTHER_LOGIN));
    expect(await reviewer({ [REVIEWER_FILE]: other })).toEqual(unknown(NOT_RECOGNIZED, "reviewer"));
  });

  test("a sign-in without an identity token, or with an unverified login, names no login", async () => {
    const unverified = { ...loginClaims(), email_verified: false };
    for (const claims of [null, {}, unverified, { email: loginClaims().email }]) {
      expect(await reviewer({ [REVIEWER_FILE]: reviewerSignIn(claims) })).toEqual(
        unknown("no-login-in-sign-in", "reviewer")
      );
    }
  });

  test("no file is not signed in", async () => {
    expect(await reviewer({ [REVIEWER_FILE]: undefined })).toEqual(
      unknown("not-signed-in", "reviewer")
    );
  });

  test("Codex on a company plan does not say which plan the reviewer uses", async () => {
    for (const plan of ["team", "business", "enterprise", "edu"]) {
      const signIns = await read({ [CODEX_FILE]: codexAuth(plan) });
      expect(signIns.codex).toMatchObject({ kind: "plan", plan });
      expect(signIns.reviewerChatGpt).toEqual(unknown("company-plan", "codex"));
    }
  });

  test("without a usable Codex sign-in there is nothing to compare with", async () => {
    const unverified = codexAuth("pro", { email_verified: false });
    for (const codex of [undefined, unverified]) {
      expect(await reviewer({ [CODEX_FILE]: codex })).toEqual(unknown(NOT_RECOGNIZED, "reviewer"));
    }
    expect(await reviewer({ [CODEX_FILE]: "{" })).toEqual(unknown("unreadable", "codex"));
    expect(await reviewer({ [CODEX_FILE]: codexAuth("a-new-plan") })).toEqual(
      unknown(NOT_VISIBLE, "codex")
    );
  });
});

describe("readSignIns — what it touches and what it returns", () => {
  test("opens only the three sign-ins and the reviewer's report", async () => {
    const fs = signInFs(signInFiles());
    await readSignIns({ ...places, fs });
    expect([...fs.reads].sort()).toEqual(
      [CLAUDE_FILE, CODEX_FILE, REVIEWER_FILE, REPORT_FILE].sort()
    );
  });

  test("no private value is returned, also when a file is damaged", async () => {
    const { email } = loginClaims();
    const cut = (value: unknown) => JSON.stringify(value).slice(0, -20);
    const notJson = `e30.${Buffer.from(email).toString("base64url")}.x`;
    const cases = [
      {},
      { [REVIEWER_FILE]: reviewerSignIn(loginClaims(OTHER_LOGIN)) },
      { [CLAUDE_FILE]: claudeState({ planDisplayName: email }) },
      { [CODEX_FILE]: codexAuth(email) },
      { [REVIEWER_FILE]: { idToken: notJson } },
      { [REPORT_FILE]: routesReport(route("openai", "plan", email)) },
      {
        [CLAUDE_FILE]: cut(claudeState()),
        [CODEX_FILE]: cut(codexAuth()),
        [REVIEWER_FILE]: cut(reviewerSignIn()),
      },
    ];
    for (const changes of cases) {
      expect(leaked(JSON.stringify(signInFiles(changes)))).not.toEqual([]);
      expect(leaked(JSON.stringify(await read(changes)))).toEqual([]);
    }
  });

  test("a read that never returns ends as unreadable", async () => {
    const stuck: LocalFs = { readdir: async () => [], read: () => new Promise(() => {}) };
    const signIns = await readSignIns({ ...places, fs: stuck, deadlineMs: 100 });
    expect(signIns).toEqual({
      claudeCode: unknown("unreadable", "claude-code"),
      codex: unknown("unreadable", "codex"),
      reviewerChatGpt: unknown("unreadable", "reviewer"),
      reviewerReport: null,
    });
  }, 2_000);
});

describe("readSignIns — what the running reviewer reported about itself", () => {
  const reported = async (file: unknown, isRunning: (pid: number) => boolean = () => true) => {
    const fs = signInFs(signInFiles({ [REPORT_FILE]: file }));
    return (await readSignIns({ ...places, fs, isRunning })).reviewerReport;
  };

  test("both routes, for a process that is still running", async () => {
    const asked: number[] = [];
    const running = (pid: number) => asked.push(pid) > 0;
    expect(await reported(routesReport(CHATGPT_ROUTE, CLAUDE_ROUTE), running)).toEqual({
      startedAt: STARTED_AT,
      routes: { openai: OWN_SIGN_IN, anthropic: "claude-code" },
    });
    expect(asked).toEqual([REVIEWER_PID]);
  });

  test("a token, another configuration or a key instead of the normal sign-in", async () => {
    for (const [paidBy, signIn] of [
      ["plan", "claude-token"],
      ["plan", "claude-other-config"],
      ["key", "api-key"],
    ] as const) {
      const file = routesReport(CHATGPT_ROUTE, route("anthropic", paidBy, signIn));
      expect((await reported(file))?.routes.anthropic).toBe(signIn);
    }
  });

  test("a report of a process that is gone does not count", async () => {
    expect(await reported(routesReport(CHATGPT_ROUTE, CLAUDE_ROUTE), () => false)).toBeNull();
  });

  test("no file, a damaged one or one of another shape is no report", async () => {
    const good = routesReport(CHATGPT_ROUTE);
    const wrong = [
      undefined,
      Error,
      "{",
      [],
      { ...good, aiRoutes: undefined },
      { ...good, aiRoutes: "openai" },
      { ...good, startedAt: "yesterday" },
    ];
    for (const file of wrong) expect(await reported(file)).toBeNull();
  });

  test("never asks about a process id that `kill` would read as a group", async () => {
    const asked: number[] = [];
    const running = (pid: number) => asked.push(pid) > 0;
    for (const pid of [0, -1, 1.5, "12345", null]) {
      expect(await reported({ ...routesReport(CHATGPT_ROUTE), pid }, running)).toBeNull();
    }
    expect(asked).toEqual([]);
  });

  test("an unknown value, or one that does not fit its provider, is marked, never repeated", async () => {
    const odd = [
      route("anthropic", "plan", "something-new"),
      route("anthropic", "plan", OWN_SIGN_IN),
      route("anthropic", "key", "claude-code"),
      route("anthropic", "plan", "constructor"),
      { provider: "anthropic" },
    ];
    for (const entry of odd) {
      expect((await reported(routesReport(CHATGPT_ROUTE, entry)))?.routes).toEqual({
        openai: OWN_SIGN_IN,
        anthropic: "unrecognized",
      });
    }
  });

  test("the first route of a provider counts; another provider is left out", async () => {
    const key = (provider: string) => route(provider, "key", "api-key");
    const file = routesReport(CHATGPT_ROUTE, key("openai"), key("google"));
    expect((await reported(file))?.routes).toEqual({ openai: OWN_SIGN_IN });
  });
});

test("a process login needs the verified email and account from one signed-in workspace", () => {
  const contents = codexAuth();
  const { email } = loginClaims();
  const id = contents.tokens.account_id;
  expect(matchesCodexLogin(contents, id, email.toUpperCase())).toBe(true);
  expect(matchesCodexLogin(contents, id, OTHER_LOGIN)).toBe(false);
  expect(matchesCodexLogin(contents, "different-account", email)).toBe(false);
  expect(matchesCodexLogin(codexAuth("pro", { email_verified: false }), id, email)).toBe(false);
  expect(
    matchesCodexLogin(
      codexAuth("pro", {
        "https://api.openai.com/auth": { chatgpt_account_id: "different-account" },
      }),
      id,
      email
    )
  ).toBe(false);
  expect(matchesCodexLogin({}, id, email)).toBe(false);
});
