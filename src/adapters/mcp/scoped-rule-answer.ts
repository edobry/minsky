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
 * Above this many characters of text an answer gets no rules: the server spools
 * a response over 2 MiB instead of sending it, and the rules must not be what
 * pushes a large read over that bound. They arrive with the next answer.
 */
export const SCOPED_RULE_MAX_ANSWER_CHARS = 400_000;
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
    const { [CALLER_ACTOR_ID_PARAM]: caller, ...ownArgs } = args;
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
      if (files.length === 0 || textChars(answer) > SCOPED_RULE_MAX_ANSWER_CHARS) return answer;

      const block = delivery().deliver({
        sessionDir: await workspaceOf(sessionId),
        files,
        caller: typeof caller === "string" ? caller : undefined,
        mode: search ? "pointer" : "full",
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
        parameters: command.parameters.extend({ [CALLER_ACTOR_ID_PARAM]: z.string().optional() }),
        mcpHiddenParamKeys: [...(command.mcpHiddenParamKeys ?? []), CALLER_ACTOR_ID_PARAM],
        handler: handler && withRules(command.name, handler, workspaceOf, delivery),
        getHandler:
          getHandler &&
          (async () => withRules(command.name, await getHandler(), workspaceOf, delivery)),
      });
    },
  };
}
