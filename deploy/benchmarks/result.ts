/** The records the wrappers write, and what a trial counts as. */
import type { Role } from "./scripts";
import type { SuiteProfile } from "./suite-profile";

/** Every way a trial can end without a score. The wrappers write some of these by name. */
export const UNSCORED_REASONS = [
  "launch failed",
  "image did not start",
  "git refused the project directory",
  "wrapper step failed",
  "starting tree differs",
  "diff did not apply",
  "final tree differs",
  "no reward",
  "reward unreadable",
  "reward without test evidence",
  "reward disagrees with test evidence",
  "out of memory",
  "time limit",
  "network not in the required state",
  "record missing or unreadable",
  "submission over the size cap",
  "submission failed its checks",
  "worker removal unverified",
  "teardown unverified",
] as const;

export type UnscoredReason = (typeof UNSCORED_REASONS)[number];

export interface WrapperRecord {
  role: Role;
  outcome: "ok" | "failed";
  reason: string;
  detail: string;
  baseTree?: string;
  finalTree?: string;
  payloadSha256?: string;
  payloadBytes?: number;
  peakMemoryBytes?: number;
  elapsedSec?: number;
  solveExit?: number;
  ignoredChanged?: number;
  testExit?: number;
  rewardFile?: string;
  rewardText?: string;
  verifierReason?: string;
}

export function parseRecord(message: string | undefined, role: Role): WrapperRecord | undefined {
  if (!message) return undefined;
  try {
    const value = JSON.parse(message) as WrapperRecord & { v?: number };
    const known = value?.v === 1 && value.role === role;
    return known && (value.outcome === "ok" || value.outcome === "failed") ? value : undefined;
  } catch {
    // intentional-swallow: a cut or foreign message is an unreadable record
    return undefined;
  }
}

export function recordedReason(record: WrapperRecord): UnscoredReason {
  const known = UNSCORED_REASONS.find((reason) => reason === record.reason);
  return known ?? "record missing or unreadable";
}

export type Reward = Record<string, number>;

export interface Verdict {
  outcome: "scored" | "scored-no-change" | "unscored";
  reason?: UnscoredReason;
  reward?: Reward;
}

const unscored = (reason: UnscoredReason, reward?: Reward): Verdict => ({
  outcome: "unscored",
  reason,
  ...(reward ? { reward } : {}),
});

/** Parsed as Harbor's verifier parses it: a finite number, or a JSON object of finite numbers. */
export function parseReward(file: string, text: string): Reward | undefined {
  if (file === "reward.txt") {
    const trimmed = text.trim();
    const value = Number(trimmed);
    const decimal = /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/.test(trimmed);
    return decimal && Number.isFinite(value) ? { reward: value } : undefined;
  }
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
    const entries = Object.values(value);
    const finite = entries.every((v) => typeof v === "number" && Number.isFinite(v));
    return finite && entries.length > 0 ? (value as Reward) : undefined;
  } catch {
    // intentional-swallow: unparseable is the answer
    return undefined;
  }
}

/** The one number the evidence is compared with. */
function headline(reward: Reward): number | undefined {
  const values = Object.values(reward);
  return reward["reward"] ?? (values.length === 1 ? values[0] : undefined);
}

type Evidence = "passing" | "failing" | "absent" | "unreadable";

/** From the pytest summary lines that the grader picked out of the test output. */
function pytestEvidence(text: string): Evidence {
  const lines = text.split("\n");
  const totals = lines.filter((line) => /^=+ .+ in [\d.]+s.*=+$/.test(line));
  if (totals.length === 0) return "absent";
  const failed = totals.some((line) => /\b\d+ (failed|errors?)\b/.test(line));
  if (failed || lines.includes("PASS_TO_PASS regression detected")) return "failing";
  // pytest exits 0 when every test is skipped. The first run is the tests that have to pass.
  return /\b[1-9]\d* passed\b/.test(totals[0] ?? "") ? "passing" : "absent";
}

const ESCAPES: Record<string, string> = {
  "\\": "\\",
  "'": "'",
  '"': '"',
  n: "\n",
  t: "\t",
  r: "\r",
};

/** SWE-bench Pro's config holds its lists as JSON, or as the text of a Python list of strings. */
export function parseStringList(value: unknown): string[] | undefined {
  if (Array.isArray(value)) {
    return value.every((v) => typeof v === "string") ? (value as string[]) : undefined;
  }
  if (typeof value !== "string") return undefined;
  try {
    return parseStringList(JSON.parse(value) as unknown[]);
  } catch {
    // intentional-swallow: not JSON, so read it as a Python list below
  }
  const body = /^\s*\[([\s\S]*)\]\s*$/.exec(value)?.[1]?.trim();
  if (body === undefined) return undefined;
  const item = /\s*(?:'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)")\s*(?:,|$)/y;
  const out: string[] = [];
  while (item.lastIndex < body.length) {
    const match = item.exec(body);
    if (!match) return undefined;
    const raw = match[1] ?? match[2] ?? "";
    // An escape outside this table would be guessed at, so the list counts as unreadable.
    if ([...raw.matchAll(/\\(.)/g)].some((m) => !((m[1] ?? "") in ESCAPES))) return undefined;
    out.push(raw.replace(/\\(.)/g, (_, c: string) => ESCAPES[c] ?? c));
  }
  return out;
}

/** The same question its tests/test.sh asks: did every required test pass? */
function sweEvidence(text: string, testConfig: string | undefined): Evidence {
  try {
    const results = (JSON.parse(text) as { tests?: { name: string; status: string }[] }).tests;
    if (!Array.isArray(results) || results.length === 0) return "absent";
    const config = JSON.parse(testConfig ?? "") as Record<string, unknown>;
    const failToPass = parseStringList(config["fail_to_pass"] ?? []);
    const passToPass = parseStringList(config["pass_to_pass"] ?? []);
    if (!failToPass || !passToPass) return "unreadable";
    const required = [...failToPass, ...passToPass];
    // With no test required, "every required test passed" would hold for any results.
    if (required.length === 0) return "absent";
    const passed = new Set(results.filter((t) => t.status === "PASSED").map((t) => t.name));
    return required.every((name) => passed.has(name)) ? "passing" : "failing";
  } catch {
    // intentional-swallow: evidence or config that does not parse is unreadable evidence
    return "unreadable";
  }
}

export interface ClassifyInput {
  evidenceKind: SuiteProfile["testEvidence"];
  /** Set when the trial failed outside the grader's record. It wins over everything else. */
  failure?: UnscoredReason;
  grader?: WrapperRecord;
  evidence?: string;
  /** The task's tests/config.json, which only SWE-bench Pro's evidence needs. */
  testConfig?: string;
}

export function classify(input: ClassifyInput): Verdict {
  const { grader } = input;
  if (input.failure) return unscored(input.failure);
  if (!grader) return unscored("record missing or unreadable");
  if (grader.outcome === "failed") return unscored(recordedReason(grader));

  const reward = parseReward(grader.rewardFile ?? "", grader.rewardText ?? "");
  const value = reward && headline(reward);
  if (!reward || value === undefined) return unscored("reward unreadable");

  const noChange =
    input.evidenceKind === "pytest-summary" &&
    grader.verifierReason?.trim() === "no_agent_code_change";
  if (noChange && value === 0) return { outcome: "scored-no-change", reward };

  const evidence = !input.evidence?.trim()
    ? "absent"
    : input.evidenceKind === "pytest-summary"
      ? pytestEvidence(input.evidence)
      : sweEvidence(input.evidence, input.testConfig);
  if (evidence === "absent" || evidence === "unreadable") {
    return unscored("reward without test evidence", reward);
  }
  const agrees = (value === 1 && evidence === "passing") || (value === 0 && evidence === "failing");
  return agrees
    ? { outcome: "scored", reward }
    : unscored("reward disagrees with test evidence", reward);
}
