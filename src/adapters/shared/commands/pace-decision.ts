/** The current Cockpit choice and the Claude week it can authorize. */
import { isDeepStrictEqual } from "node:util";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { and, eq, gte, ne, or, sql } from "drizzle-orm";
import { DrizzleAskRepository } from "@minsky/domain/ask/repository";
import type { Ask } from "@minsky/domain/ask/types";
import { pacePlanSchema, type PacePlan } from "@minsky/domain/capacity/pace-plan";
import { LAST_READING_MAX_AGE_MS } from "@minsky/domain/capacity/planning-balance";
import type { RecentReading } from "@minsky/domain/capacity/recent-history";
import { SHARED_SCOPE, WEEK_MINUTES } from "@minsky/domain/capacity/reset-use";
import { asksTable } from "@minsky/domain/storage/schemas/ask-schema";
import type { CommandExecutionContext } from "../command-registry";
import { resolveCurrentProjectScope } from "./asks-project-resolution";
import { trySqlDatabase } from "./resolve-sql-database";

const RESERVE = "share-reserve-five";
const LABEL = "Share with workers, keep 5% for me";
const WEEK_OPTIONS = [RESERVE, "share-no-reserve", "personal-week"];
const OPERATOR = "operator";
const CHOICE = "direction.decide";

type PaceAsk = Pick<
  Ask,
  | "id"
  | "shortId"
  | "projectId"
  | "kind"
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
  const choices = ask.options ?? [];
  if (
    choices.length !== WEEK_OPTIONS.length ||
    !WEEK_OPTIONS.every((value) => choices.some((c) => c.value === value)) ||
    !choices.some((c) => c.value === RESERVE && c.label === LABEL)
  )
    return false;
  const at = Date.parse(ask.respondedAt);
  const end = plan.validUntil;
  if (
    end === null ||
    !Number.isFinite(at) ||
    !(Date.parse(ask.createdAt) <= at) ||
    !sameWeek(weekly, at, end, now)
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
