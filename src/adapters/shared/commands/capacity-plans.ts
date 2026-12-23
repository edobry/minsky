/**
 * `capacity.plans` — which AI plan or key each program on this Mac uses (mt#5961).
 *
 * CLI: `minsky observability capacity plans [program]`. MCP: the `capacity.plans` tool, `reads`.
 *
 * Opens the local sign-ins, compares two logins in memory and returns plan names, times and fixed
 * reasons. It writes nothing, renews no token and makes no request. Like `capacity.assess` it
 * serves only the CLI, or MCP in a process that serves stdio and nothing else; a process serving
 * HTTP is refused before a file is opened.
 *
 * @see packages/domain/src/capacity/sign-ins.ts
 * @see packages/domain/src/capacity/plan-use.ts
 */
import { z } from "zod";
import { PLAN_PROGRAMS, planUse, planUseText } from "@minsky/domain/capacity/plan-use";
import { readSignIns, type SignIns } from "@minsky/domain/capacity/sign-ins";
import { processMcpTransports, type McpServerTransport } from "../../../mcp/transport-locality";
import { CommandCategory, sharedCommandRegistry } from "../command-registry";
import type { SharedCommandRegistry } from "../command-registry";
import { resolveCallerTrust } from "./capacity";

export const CAPACITY_PLANS_COMMAND_ID = "capacity.plans";

export interface PlansCommandDeps {
  readonly env: () => Readonly<Record<string, string | undefined>>;
  readonly transports: () => ReadonlySet<McpServerTransport>;
  readonly now: () => number;
  readonly signIns: () => Promise<SignIns>;
}

const liveDeps = (): PlansCommandDeps => ({
  env: () => process.env,
  transports: () => processMcpTransports.transports(),
  now: () => Date.now(),
  signIns: () => readSignIns(),
});

const params = {
  program: {
    schema: z.enum(PLAN_PROGRAMS),
    description: `Only this program: ${PLAN_PROGRAMS.join(", ")}. Default: all.`,
    required: false,
  },
} as const;

export function registerCapacityPlansCommand(
  registry: SharedCommandRegistry = sharedCommandRegistry,
  buildDeps: () => PlansCommandDeps = liveDeps
): void {
  registry.registerCommand({
    id: CAPACITY_PLANS_COMMAND_ID,
    category: CommandCategory.OBSERVABILITY,
    name: "plans",
    description:
      "Say which AI plan or metered key each program on this Mac uses, how that is known and how " +
      "old it is, or why it is unknown. Reads the local sign-ins when asked; returns no login, " +
      "account id or balance and makes no request. Local CLI or stdio MCP only.",
    requiresSetup: false,
    parameters: params,
    async execute({ program }, context) {
      const deps = buildDeps();
      if (resolveCallerTrust(context.interface, deps.transports(), deps.env()).kind !== "local") {
        return {
          kind: "unknown" as const,
          reason: "untrusted-caller" as const,
          explanation:
            "This reads the sign-ins on this Mac, so it is only served to a local CLI or a local " +
            "stdio MCP caller; this caller is not one.",
        };
      }
      const programs = planUse(await deps.signIns(), { now: deps.now(), program });
      return { kind: "plans" as const, programs, message: planUseText(programs) };
    },
  });
}
