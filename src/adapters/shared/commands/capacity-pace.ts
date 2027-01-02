/**
 * The pace plan and the one pace read (mt#6285).
 *
 * CLI: `minsky observability capacity pace-plan` (record a plan; preview unless `--execute`) and
 * `minsky observability capacity pace` (the read). MCP: `capacity.pace-plan` (mutates) and
 * `capacity.pace` (reads). The Cockpit serves the same read at `POST /api/conductor/pace`.
 *
 * The personal daemon checks a separate operator decision for plan confirmation.
 * Local CLI and standalone stdio retain their behavior. The account is the one signed in to Claude
 * Code on this machine. No account token crosses the command. The only write is
 * the private local plan history, and only with `execute`. The read asks no provider anything: it
 * uses the recorded plans, the promotion history and the readings the sampler already stored.
 *
 * @see packages/domain/src/capacity/pace-read-types.ts
 * @see docs/conductor-pace.md
 */
import { lstatSync } from "node:fs";
import { homedir } from "node:os";
import { resolveClaudeJsonPath } from "@minsky/domain/mcp/claude-code-paths";
import { z } from "zod";
import { CommandCategory, sharedCommandRegistry } from "../command-registry";
import type {
  CommandExecutionContext,
  InferParams,
  SharedCommandRegistry,
} from "../command-registry";
import { defaultCapacityStateDir, signedInClaudeAccount } from "@minsky/domain/capacity/live";
import {
  NO_PACE_HISTORY,
  readPaceHistory,
  type KeptEarlierReadings,
  type PaceHistory,
} from "@minsky/domain/capacity/pace-history";
import {
  pacePlanSchema,
  planInForce,
  type StoredPacePlan,
} from "@minsky/domain/capacity/pace-plan";
import {
  createFilePacePlanStore,
  type PacePlanStore,
} from "@minsky/domain/capacity/pace-plan-store";
import { buildPaceRead } from "@minsky/domain/capacity/pace-read";
import { resetHistorySince, type LinkFor } from "@minsky/domain/capacity/pace-read-blocks";
import type {
  PaceReadResult,
  PaceReadUnknownReason,
} from "@minsky/domain/capacity/pace-read-types";
import { readPromotionEvents } from "@minsky/domain/capacity/promotion-store";
import type { PromotionEvent } from "@minsky/domain/capacity/promotions";
import { withRecentHistory } from "@minsky/domain/capacity/recent-history";
import { processMcpTransports, type McpServerTransport } from "../../../mcp/transport-locality";
import { buildEntityLink } from "../entity-link-build";
import { loadEntityLinkBases } from "../entity-links";
import { resolveCallerTrust, resolveHostReadTrust } from "./capacity";
import { confirmPaceDecision, livePaceDecision, type PaceDecision } from "./pace-decision";
import { paceRefusal, personalPacePlan, personalRequest, summaryOf } from "./personal-pace-plan";

export const CAPACITY_PACE_PLAN_COMMAND_ID = "capacity.pace-plan";
export const CAPACITY_PACE_COMMAND_ID = "capacity.pace";

type Env = Readonly<Record<string, string | undefined>>;

/** Where the read gets what it puts together. Shared by the commands and the Cockpit route. */
export interface PaceSource {
  /** The signed-in Claude account; null when none is named. Its native id never leaves here. */
  readonly account: () => Promise<{
    readonly nativeId: string;
    readonly binding: string;
  } | null>;
  readonly plans: () => PacePlanStore;
  readonly promotions: (accountBinding: string) => Promise<readonly PromotionEvent[]>;
  /**
   * `resetSince`: from where the look-back for a used reset is read (`resetHistorySince`): the
   * earliest confirmation of a reset that counts, or of one that ran out within the last week;
   * null when there is neither.
   */
  readonly history: (
    nativeAccountId: string,
    now: number,
    resetSince: number | null
  ) => Promise<PaceHistory>;
  /** The web link of an ask or a task, from the configured bases; undefined = none configured. */
  readonly linkFor: () => Promise<LinkFor>;
}

export interface PaceCommandDeps {
  readonly env: () => Env;
  readonly transports: () => ReadonlySet<McpServerTransport>;
  readonly now: () => number;
  readonly source: PaceSource;
  readonly decision?: (id: string) => Promise<PaceDecision | null>;
  readonly fenceDecision?: (
    id: string,
    append: (decision: PaceDecision | null) => StoredPacePlan | null
  ) => Promise<StoredPacePlan | null>;
  readonly captureAccount?: () => () => boolean;
}

const unknownRead = (reason: PaceReadUnknownReason, assembledAt: number) => ({
  kind: "unknown" as const,
  reason,
  assembledAt,
});

async function signedIn(source: PaceSource) {
  try {
    return await source.account();
  } catch {
    // intentional-swallow: file errors can carry paths; no account is one fixed reason
    return null;
  }
}

/**
 * The one read. A part that cannot be read leaves the rest standing: without the readings the
 * plan still comes back and each level says why it is unknown.
 */
export async function assemblePace(source: PaceSource, now: number): Promise<PaceReadResult> {
  const account = await signedIn(source);
  if (account === null) return unknownRead("not-signed-in", now);
  let plans: readonly StoredPacePlan[];
  try {
    plans = await source.plans().history(account.binding);
  } catch {
    // intentional-swallow: store errors can carry paths; the outcome is an explicit unknown
    return unknownRead("store-unavailable", now);
  }
  // intentional-swallow (all three below): errors can carry paths or connection details; each
  // part that cannot be read is reported as unknown with its reason by the read itself
  // The promotion history comes first: it says how far back a used reset is looked for.
  const promotionEvents = await source.promotions(account.binding).catch(() => null);
  const [history, linkFor] = await Promise.all([
    source
      .history(account.nativeId, now, resetHistorySince(promotionEvents, now))
      .catch(() => NO_PACE_HISTORY),
    source.linkFor().catch(() => undefined),
  ]);
  return buildPaceRead({
    now,
    plans,
    weekly: history.weekly,
    recent: history.recent,
    fableShare: history.fableShare,
    resetHistory: history.resetHistory,
    promotionEvents,
    ...(linkFor === undefined ? {} : { linkFor }),
  });
}

const recordParams = {
  plan: {
    schema: pacePlanSchema,
    description:
      "The plan as the principal chose it (JSON): name, why, strategy, setBy and chosenAt are " +
      "required; the rest is optional. Instants are epoch ms or ISO with an offset. See " +
      "docs/conductor-pace.md.",
    required: true,
  },
  confirmation: {
    schema: z.string(),
    description: "On the personal daemon repeat the confirmation returned by this plan's preview.",
    required: false,
  },
  execute: {
    schema: z.boolean(),
    description: "Record the plan. Without it the command only previews (dry run).",
    required: false,
  },
} as const;

const readParams = {
  json: {
    schema: z.boolean(),
    description: "Accepted so scripts can ask for JSON: the read is JSON with or without it.",
    required: false,
  },
} as const;

const isLocal = (deps: PaceCommandDeps, callerInterface: string | undefined): boolean =>
  resolveCallerTrust(callerInterface, deps.transports(), deps.env()).kind === "local";

export async function recordPacePlan(
  p: InferParams<typeof recordParams>,
  deps: PaceCommandDeps,
  callerInterface: string | undefined
) {
  const now = deps.now();
  const local = isLocal(deps, callerInterface);
  if (!local && !personalRequest(deps, callerInterface)) return paceRefusal(now);
  // Parsed again here: a caller may reach this function without the adapter's schema parsing.
  const parsed = pacePlanSchema.safeParse(p.plan);
  if (!parsed.success) {
    return {
      kind: "invalid" as const,
      // Paths and codes only: input values are never echoed back.
      issues: parsed.error.issues.map((i) => ({ path: i.path.join("."), code: i.code })),
    };
  }
  if (!local) {
    return personalPacePlan(deps, callerInterface, parsed.data, p.execute === true, p.confirmation);
  }
  const account = await signedIn(deps.source);
  if (account === null) return unknownRead("not-signed-in", now);
  try {
    const store = deps.source.plans();
    const before = planInForce(await store.history(account.binding), now);
    const replaces = before === null ? null : summaryOf(before.stored);
    if (p.execute !== true) {
      return {
        kind: "preview" as const,
        plan: parsed.data,
        replaces,
        next: "Nothing was written. Re-run with --execute to record this plan.",
      };
    }
    const stored = await store.record(account.binding, now, parsed.data);
    return {
      kind: "recorded" as const,
      plan: stored.plan,
      recordedAt: stored.recordedAt,
      replaces,
      reverse:
        replaces === null
          ? "Record another plan to replace this one; the history keeps every plan."
          : "Record the earlier plan again to return to it; the history keeps every plan.",
    };
  } catch {
    // intentional-swallow: store errors can carry paths; the outcome is an explicit unknown
    return unknownRead("store-unavailable", now);
  }
}

export async function readPace(
  deps: PaceCommandDeps,
  callerInterface: string | undefined
): Promise<PaceReadResult> {
  const now = deps.now();
  if (resolveHostReadTrust(callerInterface, deps.transports(), deps.env()).kind !== "local") {
    return unknownRead("untrusted-caller", now);
  }
  return assemblePace(deps.source, now);
}

/**
 * The plan history and the promotion history kept in one state directory. Reading either opens the
 * private file for reading only and creates nothing, whether the file is missing, empty or holds
 * the tables of only one of them.
 */
export const filePaceRecords = (stateDir: string): Pick<PaceSource, "plans" | "promotions"> => ({
  plans: () => createFilePacePlanStore(stateDir),
  // Not `PromotionStore.events`: that one opens the file for writing and brings its tables.
  promotions: (accountBinding) => readPromotionEvents(stateDir, accountBinding),
});

/**
 * Kept for the life of the process, so the Cockpit server loads the readings from before this week
 * once for the page's repeated requests, not on each of them. Memory only.
 */
const earlierReadings: KeptEarlierReadings = new Map();

export const livePaceSource = (): PaceSource => ({
  account: () => signedInClaudeAccount(),
  ...filePaceRecords(defaultCapacityStateDir()),
  history: (nativeAccountId, now, resetSince) =>
    withRecentHistory((sql) =>
      readPaceHistory(sql, nativeAccountId, now, resetSince, earlierReadings)
    ),
  linkFor: async () => {
    const bases = await loadEntityLinkBases();
    return (kind, id) => buildEntityLink(kind, id, bases);
  },
});

/** Watch the same generation of the signed-in state that the existing
 * selective reader verifies. No file contents or paths leave the adapter. */
function captureAccount(): () => boolean {
  const path = resolveClaudeJsonPath(process.env, homedir());
  const generation = lstatSync(path, { bigint: true });
  return () => {
    if (!generation.isFile() || resolveClaudeJsonPath(process.env, homedir()) !== path)
      return false;
    const current = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    return (
      !!current &&
      current.isFile() &&
      current.dev === generation.dev &&
      current.ino === generation.ino &&
      current.ctimeNs === generation.ctimeNs &&
      current.mtimeNs === generation.mtimeNs &&
      current.size === generation.size
    );
  };
}

export const livePaceDeps = (
  container?: CommandExecutionContext["container"]
): PaceCommandDeps => ({
  decision: (id) => livePaceDecision(container, id),
  fenceDecision: (id, append) => confirmPaceDecision(container, id, append),
  captureAccount,
  env: () => process.env,
  transports: () => processMcpTransports.transports(),
  now: () => Date.now(),
  source: livePaceSource(),
});

export function registerCapacityPaceCommands(
  registry: SharedCommandRegistry = sharedCommandRegistry,
  buildDeps: (container?: CommandExecutionContext["container"]) => PaceCommandDeps = livePaceDeps
): void {
  registry.registerCommand({
    id: CAPACITY_PACE_PLAN_COMMAND_ID,
    category: CommandCategory.OBSERVABILITY,
    name: "pace-plan",
    description:
      "Record the pace plan the principal chose for the Claude week: strategy, daily share, stop " +
      "line, reserve, course, priority and who works or rests. Previews by default; --execute " +
      "records. A new plan replaces the one before, which stays in the history. Advisory: " +
      "starts, stops and spends nothing. Personal MCP requires the current operator choice and preview confirmation.",
    requiresSetup: false,
    parameters: recordParams,
    async execute(params, context) {
      return recordPacePlan(params, buildDeps(context.container), context.interface);
    },
  });
  registry.registerCommand({
    id: CAPACITY_PACE_COMMAND_ID,
    category: CommandCategory.OBSERVABILITY,
    name: "pace",
    description:
      "One read of where the Claude week stands: the pace plan in force, the shared week, Fable " +
      "and five-hour levels with their age, the measured pace, today's share, the recorded " +
      "reset and a forecast of when each line is reached, as ranges. Unknown values carry " +
      "their reason. Reads stored readings only; asks no provider. Changes nothing. Includes authenticated personal daemon access.",
    requiresSetup: false,
    parameters: readParams,
    async execute(_params, context) {
      return readPace(buildDeps(context.container), context.interface);
    },
  });
}
