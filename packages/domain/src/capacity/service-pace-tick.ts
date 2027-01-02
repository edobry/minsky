/** One provider failing must not discard a fresh observation from another.
 * Only the existing notices collector can say that the database read was not due.
 * This composition has no issuer, sender, client or admission authority. */
import type { Database } from "bun:sqlite";
import { checksForClaude, checksForCodex, checksForSubscription } from "./service-pace-sources";
import { uncoveredProviders } from "./service-pace-watch";
import { WEEK_MINUTES, SHARED_SCOPE } from "./reset-use";
import { paceJournal } from "./service-pace-journal";
import type { PaceInput } from "./service-pace-cycle";
import type { PaceCheck, PaceSnapshot } from "./service-pace";
import type { RecentReading } from "./recent-history";

import type { ClaudeHistory } from "./service-pace-terms";

type Claude = { readonly promotionEvents?: ClaudeHistory["promotionEvents"] } & Omit<
  Parameters<typeof checksForClaude>[0],
  "now"
>;
type Subscription = Omit<Parameters<typeof checksForSubscription>[0], "now">;
type Codex = Omit<Parameters<typeof checksForCodex>[0], "now">;
export interface PaceTick extends Omit<PaceInput, "checks"> {
  readonly claude:
    | (Omit<Claude, "readings"> & { readonly readings: Claude["readings"] | "not-due" })
    | null;
  readonly codex: Codex | null;
  readonly antigravity: Subscription | null;
  readonly grok: Subscription | null;
}

function fromLastRead(prior: PaceSnapshot | undefined, subject: string | null): RecentReading[] {
  if (!subject) return [];
  const rows: RecentReading[] = [];
  for (const { row, baseline } of prior?.entries ?? []) {
    if (
      row.program !== "claude" ||
      row.subject !== subject ||
      row.coverage !== "current" ||
      !baseline ||
      baseline.subject !== subject
    )
      continue;
    const { observedAt, receivedAt, usedPercent, resetAt } = baseline;
    rows.push({ ...row.allowance, observedAt, receivedAt, usedPercent, resetAt });
  }
  return rows;
}

const expected = ["claude", "codex", "antigravity", "grok"] as const;
export function checkStoredPace(db: Database, tick: PaceTick) {
  const { now, claude, codex, notice, duties, directions } = tick;
  const journal = paceJournal(db, {
    now: () => now,
    observationId: () => crypto.randomUUID(),
    currentIssuer: () => null,
    requestId() {
      throw new Error("A comparison cannot allocate an instruction");
    },
  });
  const prior = journal.read();
  const checks: PaceCheck[] = [];
  let claudeHistory: ClaudeHistory | undefined;
  if (claude) {
    const readings =
      claude.readings === "not-due"
        ? fromLastRead(prior?.comparison.readings, claude.owner)
        : claude.readings;
    if (claude.owner && readings && claude.promotionEvents !== undefined) {
      claudeHistory = {
        owner: claude.owner,
        readings,
        plans: claude.plans,
        promotionEvents: claude.promotionEvents,
      };
    }
    const previous = prior?.comparison.readings.entries.find(
      ({ row }) =>
        row.program === "claude" &&
        row.subject === claude.owner &&
        row.allowance.scope === SHARED_SCOPE &&
        row.allowance.durationMinutes === WEEK_MINUTES
    )?.row;
    checks.push(...checksForClaude({ ...claude, previous, readings, now }));
  }
  if (codex) checks.push(...checksForCodex({ ...codex, now }));
  for (const program of ["antigravity", "grok"] as const) {
    const evidence = tick[program];
    if (evidence && evidence.plan.program === program)
      checks.push(...checksForSubscription({ ...evidence, now }));
  }
  const result = journal.record(
    {
      now,
      checks,
      notice,
      duties,
      directions,
      claudeHistory,
      contexts: tick.contexts,
      answers: tick.answers,
    },
    { revision: prior?.revision ?? 0 }
  );
  if (result.state === "unavailable" || result.state === "conflict")
    return { ...result, uncovered: [...expected] };
  const uncovered = uncoveredProviders(
    result.view.guides.map((g) => g.window),
    now
  );
  return { ...result, uncovered };
}
