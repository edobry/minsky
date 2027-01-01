/** A passive check an independent observer can run even if the entire evaluator stopped.
 * Each key denotes one private duty. Only its owner supplies deadlines and verified proof.
 * A gap stays open across missed ticks until there is new evidence for the same obligation. */
import type { WindowState } from "./service-pace";
import { FABLE_SCOPE, SHARED_SCOPE, WEEK_MINUTES } from "./reset-use";

type Kind = "collection" | "evaluator" | "delivery";

type Proof =
  | "bound-reading"
  | "external-checkpoint"
  | "current-insertion"
  | "historical-insertion"
  | "accepted"
  | "self-report";

export interface PaceDuty {
  readonly kind: Kind;
  readonly key: string;
  readonly after: number;
  readonly dueAt: number | null;
  readonly proof: { readonly kind: Proof; readonly at: number } | null;
}

const required: Record<Kind, Proof> = {
  collection: "bound-reading",
  evaluator: "external-checkpoint",
  delivery: "current-insertion",
};

export interface DutyStatus extends Omit<PaceDuty, "proof"> {
  readonly status: "unverified" | "pending" | "overdue" | "covered";
  readonly completedAt: number | null;
  readonly gapOpen: boolean;
  /** The first missed observation, retained when the next check is late. */
  readonly missedAt?: number;
}

interface Change {
  readonly index: number;
  readonly reason: `${Kind}-missed` | `${Kind}-recovered`;
}

const instant = (n: number) => Number.isSafeInteger(n) && n > 0 && n <= 8.64e15;
const identity = (d: Pick<PaceDuty, "kind" | "key">) => JSON.stringify([d.kind, d.key]);

function inspect(now: number, duty: PaceDuty, prior: DutyStatus | undefined): DutyStatus {
  const { kind, key, proof } = duty;
  const outstanding = prior && (prior.status === "pending" || prior.gapOpen);
  const after = Math.max(duty.after, prior?.after ?? 0);
  const dueAt =
    outstanding && prior.dueAt !== null
      ? Math.min(prior.dueAt, duty.dueAt ?? prior.dueAt)
      : duty.dueAt;
  const valid =
    instant(now) &&
    key.trim().length > 0 &&
    instant(after) &&
    dueAt !== null &&
    instant(dueAt) &&
    (outstanding || dueAt >= after);
  const missedAt =
    prior?.gapOpen && prior.missedAt !== undefined && instant(prior.missedAt)
      ? prior.missedAt
      : now;
  const current =
    valid &&
    proof?.kind === required[kind] &&
    instant(proof.at) &&
    proof.at >= after &&
    proof.at <= now &&
    (!prior?.gapOpen || proof.at > Math.max(missedAt, prior.completedAt ?? 0));
  const status = !valid ? "unverified" : current ? "covered" : now >= dueAt ? "overdue" : "pending";
  const gapOpen = !current && (status === "overdue" || !!prior?.gapOpen);
  return {
    kind,
    key,
    after,
    dueAt: current ? duty.dueAt : dueAt,
    status,
    gapOpen,
    ...(gapOpen ? { missedAt } : {}),
    completedAt: current ? proof.at : (prior?.completedAt ?? null),
  };
}

export function inspectPaceDuties(
  now: number,
  duties: readonly PaceDuty[],
  previous: readonly DutyStatus[] = []
) {
  const before = new Map(previous.map((item) => [identity(item), item]));
  const expected = new Map<string, PaceDuty>();
  for (const duty of duties) {
    const key = identity(duty);
    expected.set(key, expected.has(key) ? { ...duty, proof: null } : duty);
  }
  // A vanished job cannot report its own overdue result. Keep the independently
  // recorded schedule until its obligation closes, even across an empty tick.
  for (const [key, item] of before) {
    if (!expected.has(key) && (item.gapOpen || item.status === "pending")) {
      expected.set(key, {
        kind: item.kind,
        key: item.key,
        after: item.after,
        dueAt: item.dueAt,
        proof: null,
      });
    }
  }
  const items: DutyStatus[] = [];
  const changes: Change[] = [];
  for (const [key, duty] of expected) {
    const old = before.get(key);
    const row = inspect(now, duty, old);
    if (row.gapOpen && !old?.gapOpen)
      changes.push({ index: items.length, reason: `${row.kind}-missed` });
    if (row.status === "covered" && old?.gapOpen)
      changes.push({ index: items.length, reason: `${row.kind}-recovered` });
    items.push(row);
  }
  return { items, changes };
}

const providers = ["claude", "codex", "antigravity", "grok"] as const;
const missingEvidence = new Set([
  "entitlement-unverified",
  "billing-unverified",
  "window-unverified",
  "plan-unavailable",
  "plan-period-unverified",
  "shared-unverified",
  "trial-ended",
  "controls-unverified",
]);

/** Required native windows only. No five-hour meter is fabricated for a weekly-only account. */
export function uncoveredProviders(windows: readonly WindowState[], now: number) {
  return providers.filter((program) => {
    const rows = windows.filter((w) => w.program === program);
    if (
      rows.some(
        (w) =>
          w.coverage !== "current" ||
          w.usedPercent === null ||
          w.expiresAt === null ||
          w.expiresAt <= now ||
          w.resetAt === null ||
          w.resetAt <= now ||
          (w.expectedBy !== null && w.expectedBy <= now) ||
          w.holds.some((h) => missingEvidence.has(h))
      )
    )
      return true;
    const supplied = (scope: string, duration = WEEK_MINUTES) =>
      rows.some((w) => w.allowance.scope === scope && w.allowance.durationMinutes === duration);
    if (program === "claude") return !supplied(SHARED_SCOPE) || !supplied(FABLE_SCOPE);
    if (program === "antigravity")
      return ["gemini", "3p"].some((s) => !supplied(s) || !supplied(s, 300));
    return !supplied(program === "codex" ? "none" : "all");
  });
}
