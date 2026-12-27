import { MINUTE, PRODUCTION } from "./backup-alarm";

const BOUND = 5 * MINUTE; // MOVE.md §15
const INVALID = "Invalid incident evidence";
const iso = (ms: number) => new Date(ms).toISOString();
const fingerprint = (value: string) => new Bun.CryptoHasher("sha256").update(value).digest("hex");

function requireValid(valid: unknown): asserts valid {
  if (!valid) throw new Error(INVALID);
}

function holder(value: string) {
  requireValid(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value));
  return fingerprint(value.toLowerCase());
}

function instant(value: unknown) {
  requireValid(typeof value === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value));
  requireValid(Number.isFinite(Date.parse(value)) && iso(Date.parse(value)) === value);
  return value;
}

function count(value: unknown) {
  requireValid(typeof value === "number" && Number.isSafeInteger(value) && value >= 0);
  return value;
}

function flag(value: unknown) {
  requireValid(typeof value === "boolean");
  return value;
}

function digest(value: unknown) {
  requireValid(typeof value === "string" && /^[a-f0-9]{64}$/.test(value));
  return value;
}

function optional<T>(value: unknown, parse: (v: unknown) => T) {
  return value === null ? null : parse(value);
}

function label(value: unknown, choices: string[]) {
  requireValid(typeof value === "string" && choices.includes(value));
  return value;
}
const READ = ["ok", "timeout", "failed"];
const LIFECYCLES = [
  "unavailable",
  "absent",
  "node-inspect-timeout",
  "inconclusive",
  "created",
  "running",
  "restarting",
  "removing",
  "paused",
  "exited",
  "dead",
  "recent-start",
];

function fields(value: unknown) {
  requireValid(typeof value === "object" && value !== null && !Array.isArray(value));
  return value as Record<string, unknown>;
}

function windowCoverage(value: unknown) {
  const v = fields(value);
  const firstAt = optional(v.firstAt, instant);
  const lastAt = optional(v.lastAt, instant);
  requireValid(firstAt === null ? lastAt === null : lastAt && firstAt <= lastAt);
  return {
    firstAt,
    lastAt,
    status: label(v.status, [...READ, "partial", "invalid"]),
    entries: count(v.entries),
    rejected: count(v.rejected),
  };
}

function coverage(value: unknown) {
  const v = fields(value);
  requireValid(Array.isArray(v.previous) && v.previous.length <= 2);
  return {
    list: label(v.list, READ),
    inspect: label(v.inspect, READ),
    backup: label(v.backup, [...READ, "invalid"]),
    match: label(v.match, ["name-only", "name-and-id"]),
    init: windowCoverage(v.init),
    console: windowCoverage(v.console),
    current: windowCoverage(v.current),
    rotations: label(v.rotations, READ),
    previous: v.previous.map(windowCoverage),
  };
}

// Reconstruct every field. Even a valid saved record can contain extra private data.
function project(value: unknown) {
  const v = fields(value);
  requireValid(v.version === 1 && v.scope === PRODUCTION);
  const sample = {
    version: 1,
    scope: PRODUCTION,
    capturedAt: instant(v.capturedAt),
    lifecycle: label(v.lifecycle, LIFECYCLES),
    coverage: coverage(v.coverage),
    vmFirstAt: optional(v.vmFirstAt, instant),
    vmLastAt: optional(v.vmLastAt, instant),
    nodeExitCleanupErrorAt: optional(v.nodeExitCleanupErrorAt, instant),
    attemptedAt: optional(v.attemptedAt, instant),
    holder: digest(v.holder),
    node: optional(v.node, digest),
    system: optional(v.system, digest),
    startedAt: optional(v.startedAt, instant),
    databaseAnswered: flag(v.databaseAnswered),
    sampledAt: optional(v.sampledAt, instant),
    protectedThrough: optional(v.protectedThrough, count),
    protectedAt: optional(v.protectedAt, instant),
    firstAt: optional(v.firstAt, instant),
    lastAt: optional(v.lastAt, instant),
    complete: flag(v.complete),
    sent: count(v.sent),
    replies: count(v.replies),
    unmatched: count(v.unmatched),
    lastSentAt: optional(v.lastSentAt, instant),
    lastReplyAt: optional(v.lastReplyAt, instant),
  };
  const {
    capturedAt,
    attemptedAt,
    firstAt,
    lastAt,
    sent,
    replies,
    unmatched,
    lastSentAt,
    lastReplyAt,
  } = sample;
  requireValid(!attemptedAt || attemptedAt <= capturedAt);
  requireValid((firstAt === null && lastAt === null) || (firstAt && lastAt && firstAt <= lastAt));
  requireValid(unmatched <= sent && sent - unmatched <= replies);
  for (const [n, at] of [
    [sent, lastSentAt],
    [replies, lastReplyAt],
  ] as const) {
    requireValid(n === 0 ? at === null : at && firstAt && lastAt && firstAt <= at && at <= lastAt);
  }
  return sample;
}

type Sample = ReturnType<typeof project>;
type Evidence = Omit<Sample, "version" | "scope" | "holder" | "node" | "system" | "attemptedAt">;

export function observation(
  owner: string,
  attempt: string | undefined,
  id: string | undefined,
  system: string | undefined,
  evidence: Evidence
) {
  return project({
    ...evidence,
    version: 1,
    scope: PRODUCTION,
    holder: holder(owner),
    attemptedAt: attempt ?? null,
    node: id ? fingerprint(id) : null,
    system: system ? fingerprint(system) : null,
  });
}

function decision(first: Sample, later: Sample, owner: string, start: string, elapsed: number) {
  const conflict =
    first.holder !== holder(owner) ||
    first.holder !== later.holder ||
    (first.node && later.node && first.node !== later.node) ||
    (first.system && later.system && first.system !== later.system) ||
    first.sent > 1 ||
    later.sent > 1 ||
    (first.lastSentAt && later.lastSentAt && first.lastSentAt !== later.lastSentAt);
  if (conflict) return "resolve-conflict";
  const now = Date.parse(start) + elapsed;
  const fresh = (at: string) => Date.parse(at) <= now && now - Date.parse(at) <= 2 * MINUTE; // BACKUP.md
  if (
    fresh(later.capturedAt) &&
    ((["running", "recent-start"].includes(later.lifecycle) &&
      later.startedAt &&
      later.startedAt >= start &&
      later.startedAt <= iso(now)) ||
      (later.databaseAnswered &&
        later.sampledAt &&
        later.sampledAt >= start &&
        fresh(later.sampledAt)))
  )
    return "verify-recovery";
  return elapsed >= BOUND ? "reconcile-now" : "check-progress";
}

export async function compare(
  args: string[],
  nowMs: number,
  read: (path: string) => Promise<string>
) {
  requireValid(args.length === 4);
  async function load(path: string) {
    try {
      return project(JSON.parse(await read(path)));
    } catch {
      throw new Error(INVALID);
    }
  }
  const first = await load(args[1]);
  const later = await load(args[2]);
  const start = first.attemptedAt;
  requireValid(
    start &&
      !later.attemptedAt &&
      first.capturedAt <= later.capturedAt &&
      later.capturedAt <= iso(nowMs)
  );
  const elapsedMs = nowMs - Date.parse(start);
  const outcome = decision(first, later, args[3], start, elapsedMs);
  const guidance = {
    "resolve-conflict": "Stop. Resolve ownership, target or competing operations before acting.",
    "verify-recovery":
      "Check possible recovery before any further repair. A start or database answer alone is insufficient.",
    "reconcile-now":
      "Deadline reached. Reconcile actual state now and decide the next recovery step immediately within existing authority. Record any concrete safety hold, owner and next check.",
    "check-progress": "Check progress now and reassess at the original deadline.",
  };
  return {
    decision: outcome,
    guidance: guidance[outcome],
    deadline: iso(Date.parse(start) + BOUND),
    elapsedMs,
    first,
    later,
    checks: [
      "Confirm current owner, scope, original node, volume and database identity independently.",
      "Reconcile outstanding requests and replies against actual lifecycle and service state. Never replay on missing evidence or an error.",
      "Verify current workload readiness, task read, affected dependents and fresh clean advancing backup before release.",
      "Manual decision only. Use existing authority within scope. This comparison grants none.",
    ],
  };
}
