/**
 * Adds the matching path-scoped rules to the answers of the workspace file
 * tools (mt#6159). The one place those five tools are wrapped.
 *
 * The rules go into their own field. The handler's answer, the file's content
 * included, is passed on as it is, and a failure here leaves it untouched.
 */
import { z } from "zod";
import { log } from "@minsky/shared/logger";
import { getLoggableErrorSummary } from "@minsky/domain/errors/index";
import {
  SCOPED_RULES_FIELD,
  SCOPED_RULE_SEARCH_TOOL,
  SCOPED_RULE_TOOL_NAMES,
  defaultScopedRuleDelivery,
  type ScopedRuleDelivery,
} from "@minsky/domain/session/scoped-rule-delivery";
import type { CommandMapper } from "../../mcp/command-mapper";

/** Injected by the server for these tools (`CALLER_ACTOR_ID_TOOL_NAMES`), never by the caller. */
export const CALLER_ACTOR_ID_PARAM = "callerActorId";

type Command = Parameters<CommandMapper["addCommand"]>[0];
type Handler = NonNullable<Command["handler"]>;
export type ScopedRuleMapper = Pick<CommandMapper, "addCommand">;

const SCOPED_TOOLS: ReadonlySet<string> = new Set(SCOPED_RULE_TOOL_NAMES);
/**
 * How many characters of text an answer and its rules may have together.
 *
 * The bound that matters is the client's, not the server's 2 MiB: Claude Code
 * saves an MCP text result of more than 50,000 characters to a file and shows
 * the model only that file's path (its documentation, "MCP output limits and
 * warnings"; its other limit, 25,000 tokens, is reached later for text like
 * this). Rules that pushed a read over that line would take the file's content
 * out of the agent's sight. The answer travels as JSON, where a line break or a
 * quote takes two characters, and a rule that does not fit still costs a
 * pointer of a few hundred, so a fifth of the 50,000 is kept free.
 *
 * A rule that does not fit arrives as a pointer and whole with the next answer
 * that has room. An answer that is itself above the budget gets nothing added.
 */
export const SCOPED_RULE_ANSWER_CHAR_BUDGET = 40_000;
const FILE_LINE = /^(?:File: )?(?:file:\/\/)?(\/.+)$/;

/** The files a search answer names: `File: file://<path>` headers, or bare paths. */
export function filesOfSearchAnswer(results: unknown): string[] {
  if (typeof results !== "string") return [];
  const files = new Set<string>();
  for (const line of results.split("\n")) {
    const path = FILE_LINE.exec(line)?.[1];
    if (path) files.add(path);
  }
  return [...files];
}

function textChars(answer: Record<string, unknown>): number {
  let chars = 0;
  for (const value of Object.values(answer)) {
    if (typeof value === "string") chars += value.length;
  }
  return chars;
}

function withRules(
  tool: string,
  handler: Handler,
  workspaceOf: (sessionId: string) => Promise<string>,
  delivery: () => ScopedRuleDelivery
): Handler {
  return async (args, ...rest) => {
    const { [CALLER_ACTOR_ID_PARAM]: caller, codexRuleView, ...ownArgs } = args;
    const answer = await handler(ownArgs, ...rest);
    try {
      if (typeof answer !== "object" || answer === null || answer["success"] !== true) {
        return answer;
      }
      const sessionId = ownArgs["sessionId"];
      if (typeof sessionId !== "string") return answer;
      const search = tool === SCOPED_RULE_SEARCH_TOOL;
      const path = ownArgs["path"];
      const files = search
        ? filesOfSearchAnswer(answer["results"])
        : typeof path === "string"
          ? [path]
          : [];
      const roomChars = SCOPED_RULE_ANSWER_CHAR_BUDGET - textChars(answer);
      if (files.length === 0 || roomChars < 0) return answer;

      const block = delivery().deliver({
        sessionDir: await workspaceOf(sessionId),
        files,
        caller: typeof caller === "string" ? caller : undefined,
        view: codexRuleView === true ? "codex" : undefined,
        mode: search ? "pointer" : "full",
        roomChars,
      });
      return block ? { ...answer, [SCOPED_RULES_FIELD]: block } : answer;
    } catch (error) {
      log.debug("Scoped rules not added to a file tool answer", {
        tool,
        error: getLoggableErrorSummary(error),
      });
      return answer;
    }
  };
}

/**
 * A mapper that registers the five file tools with their rules attached and
 * every other tool unchanged.
 */
export function scopedRuleMapper(
  mapper: ScopedRuleMapper,
  workspaceOf: (sessionId: string) => Promise<string>,
  delivery: () => ScopedRuleDelivery = defaultScopedRuleDelivery
): ScopedRuleMapper {
  return {
    addCommand(command) {
      if (!SCOPED_TOOLS.has(command.name) || !(command.parameters instanceof z.ZodObject)) {
        mapper.addCommand(command);
        return;
      }
      const { handler, getHandler } = command;
      mapper.addCommand({
        ...command,
        // Declared so the server's injected value passes the undeclared-parameter check.
        parameters: command.parameters.extend({
          [CALLER_ACTOR_ID_PARAM]: z.string().optional(),
          codexRuleView: z.boolean().optional(),
        }),
        mcpHiddenParamKeys: [
          ...(command.mcpHiddenParamKeys ?? []),
          CALLER_ACTOR_ID_PARAM,
          "codexRuleView",
        ],
        handler: handler && withRules(command.name, handler, workspaceOf, delivery),
        getHandler:
          getHandler &&
          (async () => withRules(command.name, await getHandler(), workspaceOf, delivery)),
      });
    },
  };
}
