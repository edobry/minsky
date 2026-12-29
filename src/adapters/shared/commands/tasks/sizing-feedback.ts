import { z } from "zod";
import { isSqlCapable, type PersistenceProvider } from "@minsky/domain/persistence/types";
import {
  resolveReadScope,
  summarizeReadScope,
  type ReadScopeInput,
  type ReadScopeSummary,
} from "@minsky/domain/project/read-scope";
import {
  buildSizingFeedback,
  type FeedbackReport,
} from "@minsky/domain/tasks/task-sizing-feedback";
import {
  readFeedbackTasks,
  type FeedbackRow,
} from "@minsky/domain/tasks/task-sizing-feedback-store";
import {
  buildSizingHistory,
  measurementTarget,
  type HistoryRow,
  type HistoryReport,
  type HistoryWindow,
} from "@minsky/domain/tasks/task-sizing-history";
import { readHistoryTasks } from "@minsky/domain/tasks/task-sizing-history-store";
import { processMcpTransports, type McpServerTransport } from "../../../../mcp/transport-locality";
import { CommandCategory, defineCommand } from "../../command-registry";
import { resolveCallerTrust } from "../capacity";
import { outputFormatParams } from "./task-parameters";
import { collectWorkerReadings, workerRoots } from "./sizing-usage";

const command = "tasks.sizing-feedback";
interface Request extends ReadScopeInput, HistoryWindow {
  history?: boolean;
  direct?: boolean;
  scope?: ReadScopeSummary;
  caller?: string;
}
type Unavailable = { summary: { state: "unavailable"; reason: string } };
export type FeedbackReader = (
  request: Request
) => Promise<FeedbackReport | HistoryReport | Unavailable>;

interface Sources {
  transports: () => ReadonlySet<McpServerTransport>;
  collect: typeof collectWorkerReadings;
}

function unavailable(reason: string): Unavailable {
  return { summary: { state: "unavailable", reason } };
}

/** Scope must be positive. An unresolved directory must never fall through to all projects. */
export function feedbackFrom(
  getProvider?: () => PersistenceProvider,
  sources: Sources = {
    transports: () => processMcpTransports.transports(),
    collect: collectWorkerReadings,
  },
  nowMs: () => number = Date.now
): FeedbackReader {
  return async (request) => {
    const { since, until } = request;
    if (!request.history && (request.direct || since !== undefined || until !== undefined))
      return unavailable("history-required");
    if (since && until && since >= until) return unavailable("invalid-creation-range");
    const provider = getProvider?.();
    if (!isSqlCapable(provider)) return unavailable("storage-unavailable");
    const db = await provider.getDatabaseConnection();
    if (!db) return unavailable("storage-unavailable");
    const scope = request.scope ?? summarizeReadScope(await resolveReadScope(request, db, command));
    if (scope.kind !== "scoped" || !scope.projectId) return unavailable("single-project-required");
    const caller = resolveCallerTrust(request.caller, sources.transports(), process.env);
    const measure = async (tasks: Parameters<Sources["collect"]>[0]) =>
      caller.kind === "local"
        ? sources.collect(tasks, workerRoots(caller.env), undefined, request.direct)
        : { workers: [], issues: ["local-usage-unavailable"] };
    if (request.history) {
      const measuredAt = nowMs();
      const history = await readHistoryTasks(
        scope.projectId,
        { since, until },
        async (statement) =>
          Array.from(await db.execute<HistoryRow & Record<string, unknown>>(statement)),
        measuredAt
      );
      const usage = await measure(history.rows.map((row) => measurementTarget(row, measuredAt)));
      return buildSizingHistory({ ...history, ...usage, measuredAt, since, until });
    }
    const history = await readFeedbackTasks(scope.projectId, async (statement) =>
      Array.from(await db.execute<FeedbackRow>(statement))
    );
    return buildSizingFeedback({ ...history, ...(await measure(history.tasks)) });
  };
}

export async function safeFeedback(read: FeedbackReader, input: Request) {
  try {
    return await read(input);
  } catch {
    // intentional-swallow: report the failure without echoing SQL or private worker paths
    return unavailable("feedback-read-failed");
  }
}

export function feedbackLine(
  summary: FeedbackReport["summary"] | HistoryReport["summary"] | Unavailable["summary"]
) {
  if (summary.state === "unavailable") return `Sizing feedback unavailable (${summary.reason})`;
  if ("kind" in summary) {
    const { tasks, merged, withoutForecast, withoutUsage } = summary.coverage;
    const detail =
      summary.coverage.directOnly === undefined
        ? ""
        : ` · ${summary.coverage.directOnly} with partial usage only · ${summary.coverage.withoutAnyUsage} without token counts`;
    return `Sizing history · ${tasks} created · ${merged} merged · ${withoutForecast} without forecasts · ${withoutUsage} without a complete worker${detail}${summary.truncated ? " · partial history" : ""} · advisory only`;
  }
  const { coverage: c, outcomes: o } = summary;
  return `Sizing feedback · ${c.eligible} eligible · ${c.metered} measured (${c.codex} Codex, ${c.claude} Claude) · ${o.approvedAtOpen}/${o.reviewedAtOpen} opening approvals · ${o.revised} revised · advisory only`;
}

export function createTasksSizingFeedbackCommand(read: FeedbackReader) {
  return defineCommand({
    id: command,
    category: CommandCategory.TASKS,
    name: "sizing-feedback",
    description:
      "Compare recorded forecasts with worker usage, opening reviews and revisions in one project. Local CLI or stdio MCP for worker usage.",
    readsPresence: true,
    parameters: {
      ...outputFormatParams,
      workspace: {
        schema: z.string().optional(),
        required: false,
        description: "Workspace path for the project",
      },
      repo: {
        schema: z.string().optional(),
        required: false,
        description: "Project repository path or owner/name",
      },
      direct: {
        schema: z.boolean().optional(),
        required: false,
        description:
          "With --history, also read local transcripts for individually attributable responses",
      },
      history: {
        schema: z.boolean().optional(),
        required: false,
        description:
          "Track implementation tasks from creation through merge, grouped by day and forecast version",
      },
      since: {
        schema: z.iso.date().optional(),
        required: false,
        description: "With --history, include tasks created on or after this UTC date (YYYY-MM-DD)",
      },
      until: {
        schema: z.iso.date().optional(),
        required: false,
        description: "With --history, exclude tasks created on or after this UTC date (YYYY-MM-DD)",
      },
      details: {
        schema: z.boolean().optional(),
        required: false,
        description: "Include per-task forecasts, outcomes and worker measurements",
      },
    },
    async execute(params, ctx) {
      const result = await safeFeedback(read, {
        workspace: params.workspace,
        repo: params.repo,
        caller: ctx.interface,
        history: params.history,
        direct: params.direct,
        since: params.since,
        until: params.until,
      });
      const message = feedbackLine(result.summary);
      if (!("cases" in result)) return { message, ...result };
      const { cases, ...report } = result;
      return { message, ...report, ...(params.details && { cases }) };
    },
  });
}
