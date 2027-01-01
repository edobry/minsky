/**
 * `capacity.plans` — which AI plan or key each program on this Mac uses (mt#5961).
 *
 * CLI: `minsky observability capacity plans [program]`. MCP: the `capacity.plans` tool, `reads`.
 *
 * Reads local sign-ins. Explicitly selecting or recording Antigravity also asks agy for limits.
 * Read host state only through a verified host route, as for `capacity.assess`.
 *
 * @see packages/domain/src/capacity/sign-ins.ts
 * @see packages/domain/src/capacity/plan-use.ts
 */
import { z } from "zod";
import { GROK, grokPlan } from "@minsky/domain/capacity/grok";
import { readGrokUsage } from "./grok-usage";
import { ANTIGRAVITY, antigravityPlan } from "@minsky/domain/capacity/antigravity";
import { PLAN_PROGRAMS, planUse, planUseText } from "@minsky/domain/capacity/plan-use";
import { readSignIns, type SignIns } from "@minsky/domain/capacity/sign-ins";
import { processMcpTransports, type McpServerTransport } from "../../../mcp/transport-locality";
import { CommandCategory, sharedCommandRegistry } from "../command-registry";
import type { SharedCommandRegistry } from "../command-registry";
import { createVersionRunner, resolveHostReadTrust, type VersionCommandRunner } from "./capacity";

export const CAPACITY_PLANS_COMMAND_ID = "capacity.plans";

export interface PlansCommandDeps {
  readonly env: () => Readonly<Record<string, string | undefined>>;
  readonly transports: () => ReadonlySet<McpServerTransport>;
  readonly now: () => number;
  readonly signIns: () => Promise<SignIns>;
  readonly agyUsage: VersionCommandRunner;
  readonly grokUsage?: () => Promise<string | null>;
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
  grokUsage: readGrokUsage,
});

const params = {
  program: {
    schema: z.enum(PLAN_PROGRAMS),
    description: `Choose ${PLAN_PROGRAMS.join(", ")}. Select grok for live Grok Build limits. Defaults to locally recorded programs.`,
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
      "limits. Select grok for Grok Build weekly usage. Local CLI, stdio MCP or authenticated personal daemon.",
    requiresSetup: false,
    parameters: params,
    async execute({ program }, context) {
      const deps = buildDeps();
      const env = deps.env();
      if (resolveHostReadTrust(context.interface, deps.transports(), env).kind !== "local") {
        return {
          kind: "unknown" as const,
          reason: "untrusted-caller" as const,
          explanation:
            "Reading this Mac's sign-ins requires local stdio MCP, the authenticated personal daemon or a local CLI.",
        };
      }
      if (program === GROK) {
        const raw = await deps.grokUsage?.().catch(() => {
          // intentional-swallow: local CLI errors may include private configuration.
          return null;
        });
        const now = deps.now();
        const programs = planUse(null, { now, program, grok: grokPlan(raw ?? null, now) });
        return { kind: "plans" as const, programs, message: planUseText(programs) };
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
