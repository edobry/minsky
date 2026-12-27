/**
 * Made-up sign-ins for the plan tests (mt#5961). Imported only by tests.
 *
 * `leaked` lists every made-up private value that a text contains, also in lower case, as
 * base64url and as a SHA-256 hash, so that a test can say "nothing private is in here".
 */
import { createHash } from "node:crypto";
import { CapacitySourceError } from "./collector";
import type { LocalFs } from "./local-sources";

export const MOCK_HOME = "/mock/home";
export const CLAUDE_FILE = `${MOCK_HOME}/.claude.json`;
export const CODEX_FILE = `${MOCK_HOME}/.codex/auth.json`;
export const REVIEWER_FILE = `${MOCK_HOME}/.config/minsky/reviewer-siwc.json`;
export const MOCK_STATE = "/mock/state";
export const REPORT_FILE = `${MOCK_STATE}/reviewer-ai-routes.json`;

export const LOGIN = "Made.Up.Person@example.invalid";
export const OTHER_LOGIN = "somebody.else@example.invalid";
const ACCOUNT_ID = "aabbccdd-5961-4444-8333-000000000001";
const ORGANIZATION_ID = "aabbccdd-5961-4444-8333-000000000002";
const SUBJECT = "made-up-subject-5961";
const SIGNATURE = "made-up-signature-5961";
const ACCESS_TOKEN = "made-up-access-token-5961";
const REFRESH_TOKEN = "made-up-refresh-token-5961";

const PRIVATE_VALUES = [
  LOGIN,
  OTHER_LOGIN,
  ACCOUNT_ID,
  ORGANIZATION_ID,
  SUBJECT,
  SIGNATURE,
  ACCESS_TOKEN,
  REFRESH_TOKEN,
];

const base64url = (text: string) => Buffer.from(text).toString("base64url");
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

export function leaked(text: string): string[] {
  const lower = text.toLowerCase();
  return PRIVATE_VALUES.filter((value) =>
    [value, base64url(value), sha256(value), sha256(value.toLowerCase())].some((form) =>
      lower.includes(form.toLowerCase())
    )
  );
}

/** 2026-12-21 12:00 UTC, when the made-up plan names were written. */
export const NAMED_AT = Date.UTC(2026, 11, 21, 12, 0, 0);

export function idToken(claims: Record<string, unknown>): string {
  const all = { sub: SUBJECT, iat: NAMED_AT / 1000, ...claims };
  return [base64url('{"alg":"none"}'), base64url(JSON.stringify(all)), SIGNATURE].join(".");
}

export const loginClaims = (email: string = LOGIN) => ({ email, email_verified: true });

export const claudeState = (fields: Record<string, unknown> = {}) => ({
  oauthAccount: {
    accountUuid: ACCOUNT_ID,
    organizationUuid: ORGANIZATION_ID,
    emailAddress: LOGIN,
    planDisplayName: "Ultra",
    profileFetchedAt: NAMED_AT,
    ...fields,
  },
});

export const codexAuth = (plan: unknown = "pro", claims: Record<string, unknown> = {}) => ({
  auth_mode: "chatgpt",
  tokens: {
    id_token: idToken({
      ...loginClaims(),
      "https://api.openai.com/auth": { chatgpt_plan_type: plan, chatgpt_account_id: ACCOUNT_ID },
      ...claims,
    }),
    access_token: ACCESS_TOKEN,
    refresh_token: REFRESH_TOKEN,
    account_id: ACCOUNT_ID,
  },
});

export const reviewerSignIn = (claims: Record<string, unknown> | null = loginClaims()) => ({
  hostId: SUBJECT,
  accessToken: ACCESS_TOKEN,
  refreshToken: REFRESH_TOKEN,
  ...(claims === null ? {} : { idToken: idToken(claims) }),
});

/** 2026-12-22 09:00 UTC, when the made-up reviewer started. */
export const STARTED_AT = Date.UTC(2026, 11, 22, 9, 0, 0);
export const REVIEWER_PID = 12345;

export const route = (provider: string, paidBy: string, signIn: string) => ({
  provider,
  paidBy,
  signIn,
});
export const CHATGPT_ROUTE = route("openai", "plan", "reviewer-chatgpt");
export const CLAUDE_ROUTE = route("anthropic", "plan", "claude-code");

export const routesReport = (...aiRoutes: unknown[]) => ({
  startedAt: new Date(STARTED_AT).toISOString(),
  pid: REVIEWER_PID,
  aiRoutes,
});

/** The three sign-ins in a healthy state; a test replaces or removes one by its path. */
export const signInFiles = (changes: Record<string, unknown> = {}): Record<string, unknown> => ({
  [CLAUDE_FILE]: claudeState(),
  [CODEX_FILE]: codexAuth(),
  [REVIEWER_FILE]: reviewerSignIn(),
  ...changes,
});

/** `undefined` is a missing file and `Error` one that cannot be opened; a string is raw text. */
export function signInFs(files: Record<string, unknown>): LocalFs & { readonly reads: string[] } {
  const reads: string[] = [];
  return {
    reads,
    readdir: async () => [],
    read: async (path, window) => {
      reads.push(path);
      const content = files[path];
      if (content === undefined) throw new CapacitySourceError("unavailable", true);
      if (content === Error) throw new CapacitySourceError("unavailable");
      const text = typeof content === "string" ? content : JSON.stringify(content);
      return { text, coversFile: text.length <= window.maxBytes };
    },
  };
}
