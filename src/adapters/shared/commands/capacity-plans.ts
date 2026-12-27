/**
 * `capacity.plans` — which AI plan or key each program on this Mac uses (mt#5961).
 *
 * CLI: `minsky observability capacity plans [program]`. MCP: the `capacity.plans` tool, `reads`.
 *
 * Reads local sign-ins. Explicitly selecting or recording Antigravity also asks agy for limits.
 * Like `capacity.assess`, this refuses HTTP before opening files or running a subprocess.
 *
 * @see packages/domain/src/capacity/sign-ins.ts
 * @see packages/domain/src/capacity/plan-use.ts
 */
import { z } from "zod";
import { ANTIGRAVITY, antigravityPlan } from "@minsky/domain/capacity/antigravity";
import { PLAN_PROGRAMS, planUse, planUseText } from "@minsky/domain/capacity/plan-use";
import { readSignIns, type SignIns } from "@minsky/domain/capacity/sign-ins";
import { processMcpTransports, type McpServerTransport } from "../../../mcp/transport-locality";
import { CommandCategory, sharedCommandRegistry } from "../command-registry";
import type { SharedCommandRegistry } from "../command-registry";
import { createVersionRunner, resolveCallerTrust, type VersionCommandRunner } from "./capacity";

export const CAPACITY_PLANS_COMMAND_ID = "capacity.plans";

export interface PlansCommandDeps {
  readonly env: () => Readonly<Record<string, string | undefined>>;
  readonly transports: () => ReadonlySet<McpServerTransport>;
  readonly now: () => number;
  readonly signIns: () => Promise<SignIns>;
  readonly agyUsage: VersionCommandRunner;
}

// The same bounded pipe reader as the Claude version check, with room for agy's JSON envelope.
const AGY_TIMEOUT_MS = 10_000;
const AGY_MAX_BYTES = 64 * 1024;
const runUsage = createVersionRunner(
  () =>
    Bun.spawn(["agy", "usage", "--json"], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
      timeout: AGY_TIMEOUT_MS,
      killSignal: "SIGKILL",
    }),
  AGY_MAX_BYTES,
  {
    ms: AGY_TIMEOUT_MS,
    set: (callback, ms) => setTimeout(callback, ms),
    clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  }
);

async function readUsage(run: VersionCommandRunner): Promise<string | null> {
  try {
    const { exitCode, stdout } = await run();
    return exitCode === 0 ? stdout : null;
  } catch {
    // intentional-swallow: agy may be missing, and its error can include private information.
    return null;
  }
}

// Only the fixed usage command. The private Cockpit route checks owner access first.
export function readAntigravityUsage(): Promise<string | null> {
  return readUsage(runUsage);
}

const liveDeps = (): PlansCommandDeps => ({
  env: () => process.env,
  transports: () => processMcpTransports.transports(),
  now: () => Date.now(),
  signIns: () => readSignIns(),
  agyUsage: runUsage,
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
      "old it is, or why it is unknown. Selecting or recording Antigravity asks agy for live " +
      "limits. Local CLI or stdio MCP only.",
    requiresSetup: false,
    parameters: params,
    async execute({ program }, context) {
      const deps = buildDeps();
      const env = deps.env();
      if (resolveCallerTrust(context.interface, deps.transports(), env).kind !== "local") {
        return {
          kind: "unknown" as const,
          reason: "untrusted-caller" as const,
          explanation:
            "This reads the sign-ins on this Mac, so it is only served to a local CLI or a local " +
            "stdio MCP caller; this caller is not one.",
        };
      }
      const recorded = env.MINSKY_ANTIGRAVITY_PLAN === "pro";
      const includeUsage = program === ANTIGRAVITY || (program === undefined && recorded);
      const signIns = program === ANTIGRAVITY ? null : await deps.signIns();
      const stdout = includeUsage ? await readUsage(deps.agyUsage) : null;
      const now = deps.now();
      const programs = planUse(signIns, {
        now,
        program,
        antigravity: includeUsage ? antigravityPlan(stdout, recorded, now) : undefined,
      });
      return { kind: "plans" as const, programs, message: planUseText(programs) };
    },
  });
}
