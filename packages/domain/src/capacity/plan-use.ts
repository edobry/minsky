/**
 * Which AI plan or key each program on this Mac uses (mt#5961). Pure: no I/O, no clock.
 *
 * Which sign-in or key a program uses comes from the table below, written from the code of those
 * programs. The plan behind a sign-in is read when asked (`sign-ins.ts`). An answer that rests on
 * the table says that the running program has not confirmed it. Antigravity has a local plan label
 * and reports its limits through agy.
 *
 * Free text from the sign-ins or agy never reaches these rows.
 */
import type {
  NamedPlan,
  PlanUnknownReason,
  ReportedSignIn,
  SignInName,
  SignInPlan,
  SignIns,
} from "./sign-ins";
import { GROK, grokPlan, type GrokPlan } from "./grok";
import type { Provider } from "./types";
import {
  ANTIGRAVITY,
  antigravityPlan,
  type AntigravityPlan,
} from "@minsky/domain/capacity/antigravity";

export const PLAN_PROGRAMS = [
  ANTIGRAVITY,
  GROK,
  "claude",
  "codex",
  "reviewer",
  "benchmarks",
  "embeddings",
  "summaries",
] as const;
export type PlanProgram = (typeof PLAN_PROGRAMS)[number];

type PlanSignIn = "claudeCode" | "codex" | "reviewerChatGpt";

interface Program {
  readonly program: PlanProgram;
  readonly name: string;
  readonly provider: Provider;
  /** Absent when the program uses a metered key. */
  readonly signIn?: PlanSignIn;
  /** The sign-in is this program's own, so reading it is the confirmation. */
  readonly own?: true;
  readonly how: string;
}

const CLAUDE_SIGN_IN = "It uses Claude Code's sign-in, read just now.";
const ISOLATED = "Isolated runs have a sign-in of their own, which is not compared here.";

const PROGRAMS: readonly Program[] = [
  {
    program: "claude",
    name: "Claude Code in the terminal and its workers",
    provider: "anthropic",
    signIn: "claudeCode",
    own: true,
    how: "It uses Claude Code's own sign-in, read just now.",
  },
  {
    program: "claude",
    name: "Claude desktop chats and their workers",
    provider: "anthropic",
    signIn: "claudeCode",
    how:
      "The plan is the one in Claude Code's sign-in, read just now. The desktop app has a " +
      "sign-in of its own, which is not compared here.",
  },
  {
    program: "codex",
    name: "Codex, app and command line",
    provider: "openai",
    signIn: "codex",
    own: true,
    how: "It uses Codex's own sign-in, read just now.",
  },
  {
    program: "reviewer",
    name: "PR reviewer, ChatGPT reviews",
    provider: "openai",
    signIn: "reviewerChatGpt",
    how:
      "Its sign-in and Codex's have the same verified login, compared just now. The plan is the " +
      "one that Codex's sign-in names.",
  },
  {
    program: "reviewer",
    name: "PR reviewer, Claude reviews",
    provider: "anthropic",
    signIn: "claudeCode",
    how: CLAUDE_SIGN_IN,
  },
  {
    program: "benchmarks",
    name: "Benchmarks with Codex",
    provider: "openai",
    signIn: "codex",
    how: `It uses Codex's sign-in, read just now. ${ISOLATED}`,
  },
  {
    program: "benchmarks",
    name: "Benchmarks with Claude",
    provider: "anthropic",
    signIn: "claudeCode",
    how: `${CLAUDE_SIGN_IN} ${ISOLATED}`,
  },
  {
    program: "embeddings",
    name: "Embeddings for memory, task and rule search",
    provider: "openai",
    how:
      "OpenAI is the default. Minsky's settings can name another provider or a fallback, and " +
      "they are not read here.",
  },
  {
    program: "summaries",
    name: "Conversation summaries",
    provider: "openai",
    how:
      "It uses the default AI provider in Minsky's settings, which was OpenAI when this was " +
      "written. The settings are not read here.",
  },
];

const PLAN_LABELS: Readonly<Record<NamedPlan, string>> = {
  free: "Free",
  go: "Go",
  plus: "Plus",
  pro: "Pro",
  prolite: "Pro Lite",
  team: "Team",
  business: "Business",
  enterprise: "Enterprise",
  edu: "Edu",
  max: "Max",
  ultra: "Ultra",
};
const PLAN_FAMILY: Readonly<Record<Provider, string>> = { openai: "ChatGPT", anthropic: "Claude" };
const KEY_OWNER: Readonly<Record<Provider, string>> = { openai: "OpenAI", anthropic: "Anthropic" };

const SIGN_IN_LABELS: Readonly<Record<SignInName, string>> = {
  "claude-code": "Claude Code's sign-in",
  codex: "Codex's ChatGPT sign-in",
  reviewer: "The reviewer's ChatGPT sign-in",
};

const WHY_UNKNOWN: Readonly<Record<PlanUnknownReason, (signIn: string) => string>> = {
  "not-signed-in": (signIn) => `${signIn} was not found on this Mac.`,
  "login-not-recognized": () => "No other ChatGPT sign-in read here has the reviewer's login.",
  "no-login-in-sign-in": (signIn) => `${signIn} holds no verified login to compare.`,
  "company-plan": () =>
    "The logins match, but Codex is on a company plan, and one login can hold a personal plan " +
    "beside it.",
  "not-visible-from-here": (signIn) => `${signIn} names no plan that this command knows.`,
  unreadable: (signIn) => `${signIn} could not be read.`,
};

/** Claude sign-ins of the reviewer that this Mac's normal one says nothing about. */
const OTHER_CLAUDE_SIGN_INS: Readonly<Partial<Record<ReportedSignIn, string>>> = {
  "claude-token":
    "It uses a Claude token instead of this Mac's normal one, and a token names no account.",
  "claude-other-config":
    "It uses another Claude configuration instead of this Mac's normal one, which is not read " +
    "here.",
};

const EXPECTED = "Expected from the code, not confirmed by the running program.";
const NOT_LISTED = "The running reviewer did not list this route when it started.";

export type PlanUseRow = SignInRow | AntigravityPlan | GrokPlan;

interface SignInRow {
  readonly program: PlanProgram;
  readonly name: string;
  readonly provider: Provider;
  readonly paidBy: "plan" | "key" | "unknown";
  readonly plan: string | null;
  /** Only when the plan is unknown. */
  readonly reason?: PlanUnknownReason;
  /** What says that the program uses this sign-in or key. */
  readonly basis: "own-sign-in" | "reported-by-program" | "expected-from-code";
  /** When the sign-in recorded the plan name (ISO), or null when that is not known. */
  readonly namedAt: string | null;
  readonly how: string;
}

export interface PlanUseOptions {
  readonly grok?: GrokPlan | undefined;
  readonly antigravity?: AntigravityPlan | undefined;
  readonly now: number;
  readonly program?: PlanProgram | undefined;
  /** For the times in the sentences. Default: this process's own. */
  readonly timeZone?: string;
}

const HOUR_MS = 3_600_000;
const HOURS_BEFORE_DAYS = 48;

function when(at: number, { now, timeZone }: PlanUseOptions): string {
  const format = (parts: Intl.DateTimeFormatOptions) =>
    new Intl.DateTimeFormat("en-US", {
      ...parts,
      ...(timeZone === undefined ? {} : { timeZone }),
    }).format(at);
  // Two formats: what stands between a date and a time differs from system to system.
  const date = format({ year: "numeric", month: "short", day: "numeric" });
  const clock = format({
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZoneName: "short",
  });
  const time = `${date} at ${clock}`;
  const hours = Math.floor((now - at) / HOUR_MS);
  if (hours < 1) return `${time} (less than an hour ago)`;
  const [count, unit] =
    hours < HOURS_BEFORE_DAYS ? [hours, "hour"] : [Math.floor(hours / 24), "day"];
  return `${time} (${count} ${unit}${count === 1 ? "" : "s"} ago)`;
}

type Answer = Pick<SignInRow, "paidBy" | "plan" | "reason" | "namedAt" | "how">;

const keyAnswer = (how: string): Answer => ({ paidBy: "key", plan: null, namedAt: null, how });
const unknownAnswer = (reason: PlanUnknownReason, how: string): Answer => ({
  paidBy: "unknown",
  plan: null,
  reason,
  namedAt: null,
  how,
});

function planAnswer(program: Program, found: SignInPlan, options: PlanUseOptions): Answer {
  if (found.kind === "unknown") {
    const { reason, about } = found;
    return unknownAnswer(reason, WHY_UNKNOWN[reason](SIGN_IN_LABELS[about]));
  }
  const { plan, namedAt } = found;
  const at = namedAt !== null && namedAt > 0 && namedAt <= options.now ? namedAt : null;
  const age =
    at === null
      ? "The sign-in does not say how old the plan name is."
      : `The plan name is from ${when(at, options)}.`;
  return {
    paidBy: "plan",
    plan: `${PLAN_FAMILY[program.provider]} ${PLAN_LABELS[plan]}`,
    namedAt: at === null ? null : new Date(at).toISOString(),
    how: `${program.how} ${age}`,
  };
}

const answerOf = (program: Program, signIns: SignIns, options: PlanUseOptions): Answer =>
  program.signIn === undefined
    ? keyAnswer(program.how)
    : planAnswer(program, signIns[program.signIn], options);

/** The answer for a reviewer row, and whether the running reviewer reported it. */
function reviewerAnswer(
  program: Program,
  signIns: SignIns,
  options: PlanUseOptions
): { answer: Answer; reportedAt: number | null } {
  const expected = answerOf(program, signIns, options);
  const report = signIns.reviewerReport;
  if (report === null || report.startedAt > options.now) {
    return { answer: expected, reportedAt: null };
  }
  const signIn = report.routes[program.provider];
  if (signIn === "unrecognized") return { answer: expected, reportedAt: null };
  if (signIn === undefined) {
    return { answer: { ...expected, how: `${expected.how} ${NOT_LISTED}` }, reportedAt: null };
  }
  const other = OTHER_CLAUDE_SIGN_INS[signIn];
  if (other !== undefined) {
    return {
      answer: unknownAnswer("login-not-recognized", other),
      reportedAt: report.startedAt,
    };
  }
  return {
    answer:
      signIn === "api-key"
        ? keyAnswer(`It uses a metered ${KEY_OWNER[program.provider]} key.`)
        : expected,
    reportedAt: report.startedAt,
  };
}

function rowOf(program: Program, signIns: SignIns, options: PlanUseOptions): SignInRow {
  const { answer, reportedAt } =
    program.program === "reviewer"
      ? reviewerAnswer(program, signIns, options)
      : { answer: answerOf(program, signIns, options), reportedAt: null };
  const row = { program: program.program, name: program.name, provider: program.provider };
  if (program.own) return { ...row, ...answer, basis: "own-sign-in" };
  return reportedAt === null
    ? { ...row, ...answer, basis: "expected-from-code", how: `${answer.how} ${EXPECTED}` }
    : {
        ...row,
        ...answer,
        basis: "reported-by-program",
        how: `${answer.how} Reported by the reviewer when it started, on ${when(reportedAt, options)}.`,
      };
}

export function planUse(signIns: SignIns | null, options: PlanUseOptions): PlanUseRow[] {
  if (options.program === GROK) return [options.grok ?? grokPlan(null, options.now)];
  if (options.program === ANTIGRAVITY) {
    return [options.antigravity ?? antigravityPlan(null, false, options.now)];
  }
  if (!signIns) throw new Error("This plan query requires local sign-ins");
  const rows: PlanUseRow[] = PROGRAMS.filter(
    ({ program }) => options.program === undefined || program === options.program
  ).map((program) => rowOf(program, signIns, options));
  if (options.program === undefined && options.antigravity) rows.push(options.antigravity);
  return rows;
}

function headline(row: PlanUseRow): string {
  if (row.paidBy === "plan") return `${row.plan} plan`;
  if (row.paidBy === "key") return `metered ${KEY_OWNER[row.provider]} key, no plan`;
  return `unknown (${row.reason})`;
}

/** The rows as plain text: the answer first, how it is known on the line below. */
export const planUseText = (rows: readonly PlanUseRow[]): string =>
  rows.map((row) => `${row.name}: ${headline(row)}\n  ${row.how}`).join("\n");
