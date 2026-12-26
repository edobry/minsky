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
import { processMcpTransports, type McpServerTransport } from "../../../../mcp/transport-locality";
import { CommandCategory, defineCommand } from "../../command-registry";
import { resolveCallerTrust } from "../capacity";
import { outputFormatParams } from "./task-parameters";
import { collectWorkerReadings, workerRoots } from "./sizing-usage";

const command = "tasks.sizing-feedback";
interface Request extends ReadScopeInput {
  scope?: ReadScopeSummary;
  caller?: string;
}
type Unavailable = { summary: { state: "unavailable"; reason: string } };
export type FeedbackReader = (request: Request) => Promise<FeedbackReport | Unavailable>;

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
  }
): FeedbackReader {
  return async (request) => {
    const provider = getProvider?.();
    if (!isSqlCapable(provider)) return unavailable("storage-unavailable");
    const db = await provider.getDatabaseConnection();
    if (!db) return unavailable("storage-unavailable");
    const scope = request.scope ?? summarizeReadScope(await resolveReadScope(request, db, command));
    if (scope.kind !== "scoped" || !scope.projectId) return unavailable("single-project-required");
    const history = await readFeedbackTasks(scope.projectId, async (statement) =>
      Array.from(await db.execute<FeedbackRow>(statement))
    );
    const caller = resolveCallerTrust(request.caller, sources.transports(), process.env);
    const usage =
      caller.kind === "local"
        ? await sources.collect(history.tasks, workerRoots(caller.env))
        : { workers: [], issues: ["local-usage-unavailable"] };
    return buildSizingFeedback({ ...history, ...usage });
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

export function feedbackLine(summary: FeedbackReport["summary"] | Unavailable["summary"]) {
  if (summary.state === "unavailable") return `Sizing feedback unavailable (${summary.reason})`;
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
      });
      const message = feedbackLine(result.summary);
      if (!("cases" in result)) return { message, ...result };
      const { cases, ...report } = result;
      return { message, ...report, ...(params.details && { cases }) };
    },
  });
}
