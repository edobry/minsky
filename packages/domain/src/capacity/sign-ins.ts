/**
 * The plan behind each AI sign-in on this Mac, read when asked (mt#5961).
 *
 * Claude Code's state file and Codex's sign-in name their own plan. The PR reviewer's ChatGPT
 * sign-in names none, so its verified login is compared with the one in Codex's. The reviewer
 * also reports in a small file which sign-ins it uses.
 *
 * - **Nothing private leaves this module.** Logins are compared here and dropped. A result holds
 *   a known name, a time or a fixed reason, never text from a file.
 * - **Read only.** Files are opened through `LocalFs`, which cannot write. No token is renewed
 *   and nothing is sent.
 * - **This Mac's usual places.** `CLAUDE_CONFIG_DIR`, `CODEX_HOME` and `XDG_CONFIG_HOME` of the
 *   caller are ignored: they describe the caller, and the question is about other programs.
 */
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { getMinskyStateDir } from "@minsky/shared/paths";
import { isPidAlive } from "../session/attachment";
import { CapacitySourceError } from "./collector";
import { nodeLocalFs, readClaudePlanLive, withinDeadline } from "./live";
import type { LocalFs } from "./local-sources";
import { parsePlanType, type PlanType } from "./plan-evidence";
import type { Provider } from "./types";

export type PlanUnknownReason =
  | "not-signed-in"
  | "login-not-recognized"
  | "no-login-in-sign-in"
  | "company-plan"
  | "not-visible-from-here"
  | "unreadable";

export type SignInName = "claude-code" | "codex" | "reviewer";
export type NamedPlan = Exclude<PlanType, "other">;

export type SignInPlan =
  | {
      readonly kind: "plan";
      readonly plan: NamedPlan;
      /** When the sign-in recorded the name, or null when it does not say. */
      readonly namedAt: number | null;
    }
  | {
      readonly kind: "unknown";
      readonly reason: PlanUnknownReason;
      /** The sign-in that the reason is about. */
      readonly about: SignInName;
    };

/** Every sign-in the reviewer can report for a provider, and what pays for it. */
const REPORTED_SIGN_INS = {
  openai: { "reviewer-chatgpt": "plan", "api-key": "key" },
  anthropic: {
    "claude-code": "plan",
    "claude-token": "plan",
    "claude-other-config": "plan",
    "api-key": "key",
  },
} as const satisfies Record<Provider, Record<string, "plan" | "key">>;

export type ReportedSignIn =
  | keyof (typeof REPORTED_SIGN_INS)["openai"]
  | keyof (typeof REPORTED_SIGN_INS)["anthropic"]
  | "unrecognized";

export interface ReviewerReport {
  readonly startedAt: number;
  /** The first route the reviewer reports per provider; one it does not report is absent. */
  readonly routes: Readonly<Partial<Record<Provider, ReportedSignIn>>>;
}

export interface SignIns {
  readonly claudeCode: SignInPlan;
  readonly codex: SignInPlan;
  readonly reviewerChatGpt: SignInPlan;
  /** Null unless the process that wrote the report is still running. */
  readonly reviewerReport: ReviewerReport | null;
}

export interface SignInOptions {
  readonly home?: string;
  /** Minsky's state folder, where the reviewer's report is. */
  readonly stateDir?: string;
  readonly fs?: LocalFs;
  readonly isRunning?: (pid: number) => boolean;
  readonly deadlineMs?: number;
}

const MAX_SIGN_IN_BYTES = 64 * 1024;
const OPENAI_AUTH_CLAIM = "https://api.openai.com/auth";
/** One login can hold a personal plan beside one of these. */
const COMPANY_PLANS: ReadonlySet<PlanType> = new Set(["team", "business", "enterprise", "edu"]);

type Failure = "not-signed-in" | "unreadable";

const unknown = (reason: PlanUnknownReason, about: SignInName): SignInPlan => ({
  kind: "unknown",
  reason,
  about,
});

const failureOf = (error: unknown): Failure =>
  error instanceof CapacitySourceError && error.missing ? "not-signed-in" : "unreadable";

function named(
  value: unknown,
  provider: Provider,
  namedAt: number | null,
  about: SignInName
): SignInPlan {
  const plan = parsePlanType(value, provider);
  return plan === null || plan === "other"
    ? unknown("not-visible-from-here", about)
    : { kind: "plan", plan, namedAt };
}

async function claudeCodePlan(options: SignInOptions): Promise<SignInPlan> {
  const about = "claude-code";
  try {
    const { signedIn, planName, profileAt } = await readClaudePlanLive({ ...options, env: {} });
    return signedIn
      ? named(planName, "anthropic", profileAt, about)
      : unknown("not-signed-in", about);
  } catch (error) {
    // intentional-swallow: the failure is returned as a fixed reason; its text could name a path
    return unknown(failureOf(error), about);
  }
}

/** Reads one small JSON file and hands its content to `use`; any failure becomes a reason. */
async function readJson<T>(
  path: string,
  { fs = nodeLocalFs, deadlineMs }: SignInOptions,
  use: (content: unknown) => T
): Promise<T | Failure> {
  try {
    const { text, coversFile } = await withinDeadline(deadlineMs, () =>
      fs.read(path, { from: "start", maxBytes: MAX_SIGN_IN_BYTES })
    );
    return coversFile ? use(JSON.parse(text)) : "unreadable";
  } catch (error) {
    // intentional-swallow: a parser's message can quote a token, so only a reason leaves here
    return failureOf(error);
  }
}

const claimsSchema = z.object({
  email: z.string().optional(),
  email_verified: z.boolean().optional(),
  iat: z.number().optional(),
  [OPENAI_AUTH_CLAIM]: z
    .object({ chatgpt_plan_type: z.unknown(), chatgpt_account_id: z.unknown().optional() })
    .optional(),
});
type Claims = z.infer<typeof claimsSchema>;

/** The content of an identity token. Its signature is not checked: the file is the user's own. */
const claimsOf = (token: string): Claims =>
  claimsSchema.parse(
    JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8"))
  );

const verifiedLogin = ({ email, email_verified: verified }: Claims): string | null =>
  (verified === true && email?.trim().toLowerCase()) || null;

const codexSchema = z.object({
  auth_mode: z.literal("chatgpt"),
  tokens: z.object({ id_token: z.string() }),
});

/** Compare the adapter login in memory only. Neither identity leaves this check. */
export function matchesCodexLogin(content: unknown, account: string, email: string): boolean {
  const parsed = codexSchema.safeParse(content);
  if (!parsed.success || !email.trim()) return false;
  try {
    const claims = claimsOf(parsed.data.tokens.id_token);
    return (
      verifiedLogin(claims) === email.trim().toLowerCase() &&
      claims[OPENAI_AUTH_CLAIM]?.chatgpt_account_id === account
    );
  } catch {
    // intentional-swallow: malformed claims cannot establish identity or enter diagnostics.
    return false;
  }
}

interface CodexSignIn {
  readonly plan: SignInPlan;
  readonly login: string | null;
}

function codexSignIn(content: unknown): CodexSignIn | Failure {
  const parsed = codexSchema.safeParse(content);
  if (!parsed.success) return "not-signed-in";
  const claims = claimsOf(parsed.data.tokens.id_token);
  const namedAt = claims.iat === undefined ? null : claims.iat * 1000;
  return {
    plan: named(claims[OPENAI_AUTH_CLAIM]?.chatgpt_plan_type, "openai", namedAt, "codex"),
    login: verifiedLogin(claims),
  };
}

const reviewerSchema = z.object({ idToken: z.string().optional() });

function reviewerPlan(content: unknown, codex: CodexSignIn | Failure): SignInPlan {
  const { idToken } = reviewerSchema.parse(content);
  const login = idToken === undefined ? null : verifiedLogin(claimsOf(idToken));
  if (login === null) return unknown("no-login-in-sign-in", "reviewer");
  if (codex === "unreadable") return unknown(codex, "codex");
  if (codex === "not-signed-in" || codex.login !== login) {
    return unknown("login-not-recognized", "reviewer");
  }
  const { plan } = codex;
  return plan.kind === "plan" && COMPANY_PLANS.has(plan.plan)
    ? unknown("company-plan", "codex")
    : plan;
}

const reportSchema = z.object({
  startedAt: z.iso.datetime(),
  pid: z.int().positive(),
  aiRoutes: z.array(z.record(z.string(), z.unknown())),
});

function reviewerReport(
  content: unknown,
  isRunning: (pid: number) => boolean
): ReviewerReport | null {
  const { startedAt, pid, aiRoutes } = reportSchema.parse(content);
  if (!isRunning(pid)) return null;
  const routes: Partial<Record<Provider, ReportedSignIn>> = {};
  for (const { provider, paidBy, signIn } of aiRoutes) {
    if (provider !== "openai" && provider !== "anthropic") continue;
    const known = Object.entries(REPORTED_SIGN_INS[provider]).find(
      ([name, payment]) => name === signIn && payment === paidBy
    );
    routes[provider] ??= (known?.[0] as ReportedSignIn | undefined) ?? "unrecognized";
  }
  return { startedAt: Date.parse(startedAt), routes };
}

/** Where the PR reviewer keeps its ChatGPT sign-in (`subscriptionTokenFilePath` there). */
export const reviewerSignInPath = (home: string): string =>
  join(home, ".config", "minsky", "reviewer-siwc.json");

export async function readSignIns(options: SignInOptions = {}): Promise<SignIns> {
  const { home = homedir(), stateDir = getMinskyStateDir(), isRunning = isPidAlive } = options;
  const [claudeCode, codex, report] = await Promise.all([
    claudeCodePlan({ ...options, home }),
    readJson(join(home, ".codex", "auth.json"), options, codexSignIn),
    readJson(join(stateDir, "reviewer-ai-routes.json"), options, (content) =>
      reviewerReport(content, isRunning)
    ),
  ]);
  const reviewer = await readJson(reviewerSignInPath(home), options, (content) =>
    reviewerPlan(content, codex)
  );
  return {
    claudeCode,
    codex: typeof codex === "string" ? unknown(codex, "codex") : codex.plan,
    reviewerChatGpt: typeof reviewer === "string" ? unknown(reviewer, "reviewer") : reviewer,
    reviewerReport: typeof report === "string" ? null : report,
  };
}
