/**
 * MCP adapter for validate commands (lint and typecheck)
 */
import type { CommandMapper } from "../../mcp/command-mapper";
import { registerToolsCommandsWithMcp } from "./shared-command-integration";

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
          "Run ESLint and return structured results. Do not spend turns hand-fixing " +
          "formatting that the linter fixes by itself (spacing, trailing commas, import " +
          "order, indentation): `.minsky/rules/ai-linter-autofix-guideline.mdc`.",
      },
      "validate.typecheck": {
        description:
          "The explicit type check; never run `bun run tsc` by hand. In Claude Code, hooks " +
          "run the checker by themselves. Runs the TypeScript type checker and returns " +
          "structured results.",
      },
    },
  });
}
