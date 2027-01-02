/** The current Cockpit choice and the Claude week it can authorize. */
import { isDeepStrictEqual } from "node:util";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { and, eq, gte, ne, or, sql } from "drizzle-orm";
import { DrizzleAskRepository } from "@minsky/domain/ask/repository";
import type { Ask } from "@minsky/domain/ask/types";
import {
  pacePlanSchema,
  type PacePlan,
  type StoredPacePlan,
} from "@minsky/domain/capacity/pace-plan";
import { LAST_READING_MAX_AGE_MS } from "@minsky/domain/capacity/planning-balance";
import type { RecentReading } from "@minsky/domain/capacity/recent-history";
import { SHARED_SCOPE, WEEK_MINUTES } from "@minsky/domain/capacity/reset-use";
import { asksTable } from "@minsky/domain/storage/schemas/ask-schema";
import type { CommandExecutionContext } from "../command-registry";
import { resolveCurrentProjectScope } from "./asks-project-resolution";
import { trySqlDatabase } from "./resolve-sql-database";

const RESERVE = "share-reserve-five";
const LABEL = "Share with workers, keep 5% for me";
const WEEK_BALLOT = [
  { value: RESERVE, label: LABEL },
  { value: "share-no-reserve", label: "Share with workers, no personal reserve" },
  { value: "personal-week", label: "Keep this week for me" },
];
const WEEK_OPTIONS = WEEK_BALLOT.map(({ value }) => value);
const OPERATOR = "operator";
const CHOICE = "direction.decide";

type PaceAsk = Pick<
  Ask,
  | "id"
  | "shortId"
  | "projectId"
  | "kind"
  | "title"
  | "question"
  | "routingTarget"
  | "state"
  | "respondedAt"
  | "closedAt"
  | "createdAt"
  | "options"
  | "response"
  | "metadata"
  | "contextRefs"
>;

export interface PaceDecision {
  readonly ask: PaceAsk;
  readonly project: string;
  readonly superseded: boolean;
}

/** A candidate id locates evidence. No field in the submitted plan supplies permission. */
export async function livePaceDecision(
  container: CommandExecutionContext["container"],
  id: string
): Promise<PaceDecision | null> {
  const project = await resolveCurrentProjectScope(container, "capacity.pace-plan");
  if (!project) return null;
  const db = await trySqlDatabase(
    container,
    "capacity.pace-plan could not read operator decisions"
  );
  if (!db) return null;
  return readPaceDecision(db, project, id);
}

type CommitPlan = (decision: PaceDecision | null) => StoredPacePlan | null;

/** A new Ask can supersede the original, so locking just its row is insufficient.
 * Do not queue behind a writer. The callback is synchronous and SQLite also
 * refuses contention immediately. All file preparation precedes this transaction. */
export function withPaceDecision(
  db: PostgresJsDatabase,
  project: string,
  id: string,
  append: CommitPlan
): Promise<StoredPacePlan | null> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`LOCK TABLE ${asksTable} IN SHARE MODE NOWAIT`);
    const decision = await readPaceDecision(tx, project, id);
    return append(decision);
  });
}

export async function confirmPaceDecision(
  container: CommandExecutionContext["container"],
  id: string,
  append: CommitPlan
): Promise<StoredPacePlan | null> {
  const project = await resolveCurrentProjectScope(container, "capacity.pace-plan");
  if (!project) return null;
  const db = await trySqlDatabase(container, "capacity.pace-plan could not verify the decision");
  return db ? withPaceDecision(db, project, id, append) : null;
}

export async function readPaceDecision(
  db: PostgresJsDatabase,
  project: string,
  id: string
): Promise<PaceDecision | null> {
  const ask = await new DrizzleAskRepository(db).getById(id);
  if (ask?.projectId !== project || !ask.respondedAt || !ask.shortId) return null;

  // Only the recognized choice family or an explicit link establishes relevance.
  // A page of recent Asks can omit a newer answer after unrelated activity.
  const options = WEEK_OPTIONS.map(
    (value) => sql`${asksTable.options} @> ${JSON.stringify([{ value }])}::jsonb`
  );
  const links = [id, ask.shortId].map(
    (ref) => sql`${asksTable.contextRefs} @> ${JSON.stringify([{ kind: "ask", ref }])}::jsonb`
  );
  const competing = await db
    .select({ id: asksTable.id })
    .from(asksTable)
    .where(
      and(
        eq(asksTable.projectId, project),
        eq(asksTable.routingTarget, OPERATOR),
        ne(asksTable.id, id),
        gte(asksTable.respondedAt, new Date(ask.respondedAt)),
        or(and(eq(asksTable.kind, CHOICE), or(...options)), ...links)
      )
    )
    .limit(1);
  return { ask, project, superseded: competing.length !== 0 };
}

/** Establish a shared week at the time of the decision AND at confirmation.
 * Ignore model-specific quotas. The history adapter selects the signed-in account. */
function sameWeek(
  weekly: readonly RecentReading[] | null,
  choice: number,
  end: number,
  now: number
): boolean {
  if (!weekly || choice > now || now >= end || choice < end - WEEK_MINUTES * 60_000) return false;
  const shared = weekly.filter(
    (r) => r.scope === SHARED_SCOPE && r.durationMinutes === WEEK_MINUTES
  );
  const before = shared.filter((r) => r.observedAt <= choice && r.receivedAt <= choice);
  const witness = before.reduce<RecentReading | undefined>(
    (a, b) => (!a || b.observedAt > a.observedAt ? b : a),
    undefined
  );
  if (!witness || choice - witness.observedAt > LAST_READING_MAX_AGE_MS) return false;
  const since = shared.filter((r) => r.observedAt >= witness.observedAt);
  return (
    since.every(
      (r) =>
        r.limitId === witness.limitId &&
        r.resetAt === end &&
        r.usedPercent !== null &&
        r.observedAt <= r.receivedAt &&
        r.receivedAt <= now
    ) && since.some((r) => r.observedAt >= choice && now - r.observedAt <= LAST_READING_MAX_AGE_MS)
  );
}

function choseReserve(payload: unknown): boolean {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false;
  const choice = payload as Record<string, unknown>;
  return (
    choice.chosen === RESERVE &&
    choice.option === RESERVE &&
    Object.keys(choice).every((key) => key === "chosen" || key === "option")
  );
}

/** Match the issued weekly ballot exactly. Its reset comes from the account's
 * shared reading. Never infer permission from a keyword or an option alone. */
function isClaudeWeek(ask: PaceAsk, end: number): boolean {
  if (end % 60_000 !== 0 || ask.title !== "How should Conductor use Claude’s new week?")
    return false;
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  }).formatToParts(end);
  const field = (name: string) => parts.find((p) => p.type === name)?.value;
  const minutes = field("minute") === "00" ? "" : `:${field("minute")}`;
  const period = field("dayPeriod") === "AM" ? "a.m." : "p.m.";
  const reset = `${field("month")} ${field("day")} at ${field("hour")}${minutes} ${period} Eastern`;
  return (
    ask.question ===
    `How should Conductor allocate Claude until ${reset}? ` +
      "Your previous five-point reserve ended at today’s refill. " +
      "I recommend sharing the new week with eligible workers while keeping the last five percentage points for you. " +
      "Sharing leaves less for your own work. All options allow $0 in extra charges, with no credits, paid fallback or manual resets. " +
      "Existing holds still apply. I’ll keep general Claude assignments paused until you answer and revisit this if conditions change."
  );
}

export function approvedPaceDecision(
  plan: PacePlan,
  decision: PaceDecision,
  weekly: readonly RecentReading[] | null,
  now: number
): boolean {
  const { ask, project, superseded } = decision;
  if (
    superseded !== false ||
    !project ||
    ask.projectId !== project ||
    ask.kind !== CHOICE ||
    ask.routingTarget !== OPERATOR ||
    ask.state !== "closed" ||
    ask.response?.responder !== OPERATOR ||
    ask.response.answeredVia !== "cockpit-remote" ||
    !choseReserve(ask.response.payload) ||
    !ask.shortId ||
    !ask.respondedAt ||
    ask.closedAt !== ask.respondedAt ||
    ask.metadata?.editHistory !== undefined
  )
    return false;
  // This ballot has no option descriptions. An added qualification or duplicate
  // label changes what the operator was offered.
  if (!isDeepStrictEqual(ask.options, WEEK_BALLOT)) return false;
  const at = Date.parse(ask.respondedAt);
  const end = plan.validUntil;
  if (
    end === null ||
    !Number.isFinite(at) ||
    !(Date.parse(ask.createdAt) <= at) ||
    !sameWeek(weekly, at, end, now) ||
    !isClaudeWeek(ask, end)
  )
    return false;
  const approved = pacePlanSchema.parse({
    name: LABEL,
    why: LABEL,
    strategy: "other",
    setBy: "Eugene",
    source: { kind: "ask", id: ask.id, at },
    ask: ask.shortId,
    chosenAt: at,
    validUntil: end,
    reservePoints: 5,
    stopLinePercent: 95,
  });
  return isDeepStrictEqual(plan, approved);
}
