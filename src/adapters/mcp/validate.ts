/**
 * MCP adapter for validate commands (lint and typecheck)
 */
import type { CommandMapper } from "../../mcp/command-mapper";
import { registerToolsCommandsWithMcp } from "./shared-command-integration";
import { readRulePointer } from "../shared/commands/read-rule-pointer";

/**
 * Registers validate tools (lint, typecheck) with the MCP command mapper
 */
export function registerValidateTools(
  commandMapper: CommandMapper,
  container?: import("@minsky/domain/composition/types").AppContainerInterface
): void {
  registerToolsCommandsWithMcp(commandMapper, {
    container,
    commandOverrides: {
      "validate.lint": {
        description:
          "Run ESLint and return structured results. Do not make repeated attempts to " +
          "hand-fix minor formatting that the project's linter autofix handles (spacing, " +
          "trailing commas, import sorting, indentation) when the code is otherwise correct: " +
          `${readRulePointer("ai-linter-autofix-guideline")}.`,
      },
      "validate.typecheck": {
        description:
          "The explicit type check. In the Minsky repository, never run `bun run tsc` by " +
          "hand, and in Claude Code its hooks run the checker by themselves. Runs the " +
          "TypeScript type checker and returns structured results.",
      },
    },
  });
}
