/**
 * Shared Debug Commands
 *
 * This module contains shared debug command implementations that can be
 * registered in the shared command registry and exposed through
 * multiple interfaces (CLI, MCP).
 */

import { z } from "zod";
import { sharedCommandRegistry, CommandCategory, defineCommand } from "../command-registry";
import { log } from "@minsky/shared/logger";
import { readProcessPriority, reportPriority } from "@minsky/shared/process-priority";
import { DisconnectTracker } from "../../../mcp/disconnect-tracker";
import { SubagentDispatchTracker } from "../../../mcp/subagent-dispatch-tracker";
import { GuardHealthTracker } from "../../../mcp/guard-health-tracker";
import { EmbeddingsHealthTracker } from "@minsky/domain/ai/embeddings-health-tracker";
import { getSourceFreshness } from "../../../mcp/source-freshness";
import { getLastGithubRateLimitSnapshot } from "@minsky/domain/repository/github-rate-limit-state";
import { getPoolerSaturation } from "@minsky/domain/persistence/raw-sql-pooler-guard";

/** Bun extends the Node.js process with uptime() and memoryUsage() */
interface BunProcess {
  uptime?(): number;
  memoryUsage?(): { rss: number; heapTotal: number; heapUsed: number; external: number };
}

/**
 * Utility function to format bytes
 */
function formatBytes(bytes: number): string {
  const BYTES_PER_KB = 1024;
  if (bytes === 0) return "0 Bytes";

  const k = BYTES_PER_KB;
  const dm = 2;
  const sizes = ["Bytes", "KB", "MB", "GB"];

  const i = Math.floor(Math.log(bytes) / Math.log(k));

  return `${parseFloat((bytes / Math.pow(k, i)).toFixed(dm))} ${sizes[i]}`;
}

/**
 * Parameters for debug.listMethods command
 */
const debugListMethodsParams = {
  // No parameters needed
};

/**
 * Parameters for debug.echo command
 */
const debugEchoParams = {
  message: {
    schema: z.string().optional(),
    description: "Message to echo back",
    required: false,
  },
  // Allow any additional properties for flexible testing
};

/**
 * Parameters for debug.systemInfo command
 */
const debugSystemInfoParams = {
  // No parameters needed
};

/**
 * Register the debug commands in the shared command registry
 */
export function registerDebugCommands(registry = sharedCommandRegistry): void {
  // Register debug.listMethods command
  registry.registerCommand(
    defineCommand({
      id: "debug.listMethods",
      category: CommandCategory.DEBUG,
      name: "listMethods",
      description: "List all registered methods for debugging",
      requiresSetup: false,
      parameters: debugListMethodsParams,
      execute: async (params, context) => {
        log.debug("Executing debug.listMethods command", { params });

        // An MCP request with no catalog must not inherit the broader CLI registry.
        const methods =
          context.interface === "mcp"
            ? (context.getMcpCatalog?.() ?? [])
            : registry.getAllCommands();
        const methodNames = methods.map((method) => method.id).sort();

        log.debug("Listing all registered methods", {
          count: methodNames.length,
          methods: methodNames,
        });

        return {
          methods: methodNames,
          count: methodNames.length,
          interface: context.interface || "unknown",
        };
      },
    })
  );

  // Register debug.echo command
  registry.registerCommand(
    defineCommand({
      id: "debug.echo",
      category: CommandCategory.DEBUG,
      name: "echo",
      description: "Echo back the provided parameters (for testing communication)",
      requiresSetup: false,
      parameters: debugEchoParams,
      execute: async (params, context) => {
        log.debug("Executing debug.echo command", { params });

        log.debug("Debug echo request", {
          params,
          context,
        });

        return {
          success: true,
          timestamp: new Date().toISOString(),
          echo: params,
          interface: context.interface || "unknown",
        };
      },
    })
  );

  // Register debug.systemInfo command
  registry.registerCommand(
    defineCommand({
      id: "debug.systemInfo",
      category: CommandCategory.DEBUG,
      name: "systemInfo",
      description: "Get system information for diagnostics",
      requiresSetup: false,
      parameters: debugSystemInfoParams,
      execute: async (params, context) => {
        log.debug("Executing debug.systemInfo command", { params });

        // Get basic system info for diagnostics
        //
        // Runtime identification (mt#4718). `process.version` is NOT the running
        // runtime: Bun shims it to the Node version it claims compatibility with,
        // so emitting it as `nodejs.version` named a Node build that is not
        // running and need not even be installed. Measured 2026-08-29 on the
        // machine serving this daemon: the tool reported v24.3.0 (Bun's shim)
        // while the installed Node was v23.4.0.
        //
        // `process.versions.bun` is the discriminator — present only under Bun.
        // Verified in BOTH runtimes rather than assumed (2026-08-29):
        //   bun 1.3.14   -> versions.bun "1.3.14", versions.node "24.3.0", version "v24.3.0"
        //   node v23.4.0 -> versions.bun undefined, versions.node "23.4.0", version "v23.4.0"
        //
        // Every read below tolerates a missing field. This is a diagnostics
        // handler: it must degrade to "unknown" rather than throw, since a
        // caller reaching for system info is often already debugging something.
        const versions = process.versions as Partial<Record<string, string>> | undefined;
        const rawProcessVersion = process.version as string | undefined;
        const bunVersion = versions?.bun;
        const runtimeName = bunVersion ? "bun" : "node";
        const runtimeVersion = bunVersion ?? versions?.node ?? rawProcessVersion ?? "unknown";
        // The Node API version this runtime implements. Under Bun this is a
        // compatibility CLAIM rather than a running binary; under Node it
        // restates `version`. Kept so the old signal stays available under a
        // name that does not misrepresent it.
        const nodeCompat = rawProcessVersion ?? (versions?.node ? `v${versions.node}` : "unknown");
        const platform = process.platform;
        const arch = process.arch;
        const bunProcess = process as BunProcess;
        const uptime = Math.round(bunProcess.uptime?.() ?? 0);
        const memory = bunProcess.memoryUsage?.() ?? {
          rss: 0,
          heapTotal: 0,
          heapUsed: 0,
          external: 0,
        };

        // mt#1645: include MCP disconnect cadence in system info.
        // Uses the process-wide DisconnectTracker singleton; if no MCP server
        // has been started in this process the tracker falls back to a default
        // server name so the call never throws.
        const disconnectSummary = DisconnectTracker.getInstance("minsky").getSummary();

        // mt#1738: include subagent dispatch cadence in system info.
        // Uses the SubagentDispatchTracker singleton. If no DB-backed instance
        // has been set via setInstance(), the singleton returns a no-op tracker
        // that produces zero-filled aggregates (same pattern as DisconnectTracker).
        // Both getCadence() and getEscalation() are fail-safe (catch + log).
        const dispatchTracker = SubagentDispatchTracker.getInstance();
        const [dispatchCadence, dispatchEscalation] = await Promise.all([
          dispatchTracker.getCadence(),
          dispatchTracker.getEscalation(),
        ]);

        // mt#2265: asks count-by-state — the stuck-pipeline detector. Wired
        // by the MCP start-command; zero-filled `available: false` on the CLI
        // path or before the DB connection resolves. Fail-safe (never throws).
        const { getAskStateCounts } = await import("@minsky/domain/ask/state-counts-provider");
        const askStateCounts = await getAskStateCounts();

        const priority = await readProcessPriority();

        // Return formatted system information
        return {
          runtime: {
            name: runtimeName,
            version: runtimeVersion,
            nodeCompat,
            platform,
            arch,
            uptime,
          },
          /**
           * Whether macOS runs the commands this process starts slower than
           * normal programs (mt#5965). `state: "low"` explains slow commits and
           * time-outs that look like a busy machine. Null when not known, which
           * includes every other system.
           */
          priority: priority ? reportPriority(priority) : null,
          memory: {
            rss: formatBytes(memory.rss),
            heapTotal: formatBytes(memory.heapTotal),
            heapUsed: formatBytes(memory.heapUsed),
            external: formatBytes(memory.external),
          },
          /**
           * MCP disconnect cadence (mt#1645).
           *
           * Recurrence-threshold escalation rule:
           *   > 1 disconnect per active session  → file a structural-fix task
           *   > 3 disconnects per active day     → file a structural-fix task
           *
           * Calibrate thresholds after week-1 observation. The 2026-05-07 planning
           * session for this task already observed 3 disconnects in ~70 minutes,
           * exceeding the "1 per active session" baseline. The structural-fix task
           * (auto-reconnect / keepalive) is already justified based on that data.
           *
           * `escalation` field values:
           *   "none"    = below both thresholds — no action needed
           *   "session" = > 1 disconnect this session — file structural-fix task
           *   "daily"   = > 3 disconnects in last 24h — file structural-fix task
           */
          mcpDisconnects: disconnectSummary,
          /**
           * Subagent dispatch cadence (mt#1738).
           *
           * Aggregates from the `subagent_invocations` table (mt#1735/1736).
           * Populated once the DB-backed tracker is wired by the MCP start-command.
           * Returns zero-filled aggregates on the CLI path (no Postgres) or before
           * the DB connection is resolved.
           *
           * `escalation` field values (calibrated first-week defaults):
           *   "none"    = below all thresholds
           *   "session" = > SESSION_PARTIAL_UNCOMMITTED_THRESHOLD (2) partial-uncommitted
           *               outcomes in the most recent parent session
           *   "daily"   = > DAILY_PARTIAL_UNCOMMITTED_THRESHOLD (5) partial-uncommitted
           *               outcomes in last 24h, OR > DAILY_RATE_LIMITED_THRESHOLD (3)
           *               rate-limited outcomes in last 24h
           *
           * When escalation is non-"none", file or update the structural-fix follow-up
           * task (mt#1728 or a successor). See .minsky/rules/subagent-dispatch-cadence.mdc
           * for threshold derivation and SQL inspection patterns.
           */
          subagentDispatches: {
            ...dispatchCadence,
            escalation: dispatchEscalation,
          },
          /**
           * Guard-health cadence (mt#2812).
           *
           * Reads the guard-health JSONL log
           * (~/.local/state/minsky/guard-health-log.jsonl), written by
           * .minsky/hooks/dispatcher.ts's guard-loop catch block (automatic,
           * for every ADR-028-migrated guard) and by standalone hooks that
           * call the shared recordGuardError/recordGuardCheckSkip helper
           * (.minsky/hooks/guard-health.ts) directly.
           *
           * `byGuard[name]` — per-guard failure counts (24h/7d, errors + check-skips), consecutive-
           * failure streak, and that guard's own escalation tier.
           * `criticalGuards` / `attentionGuards` — guard names currently at
           * each tier (disjoint sets).
           *
           * `escalation` field values (thresholds grounded in the mt#2812
           * spec's explicit calibration + decision-defaults.mdc's 24h
           * burst-detection window):
           *   "none"      = no guard has 2+ consecutive errors/check-skips
           *   "attention" = at least one guard has 2+ consecutive failures
           *   "critical"  = at least one guard has 3+ consecutive failures —
           *                 "a gate that errors on 3+ consecutive fires is
           *                 already pathological per this week's data"
           *
           * When escalation is "critical", the guard-health-escalation-
           * detector UserPromptSubmit guard (.minsky/hooks/
           * guard-health-escalation-detector.ts) also injects an operator/
           * agent-facing warning naming the dead gate(s) every turn.
           */
          guardHealth: GuardHealthTracker.getInstance().getSummary(),
          /**
           * Asks count-by-state (mt#2265).
           *
           * The stuck-pipeline detector: a growing `detected` count means the
           * advancement path (persist-at-create in `createAsk` + the cockpit
           * advancement sweep) is not running. Before this signal, 3,195 asks
           * sat in `detected` for 5+ weeks and were only found by manual DB
           * probe (mt#2257). `available: false` = no DB wired in this context
           * (CLI path) — counts are zero-filled, not meaningful.
           */
          asks: askStateCounts,
          embeddingsHealth: EmbeddingsHealthTracker.getInstance().getSummary(),
          /**
           * Pooler saturation (mt#4308).
           *
           * The signal that did not exist on 2026-08-19, when an
           * `ECHECKOUTTIMEOUT` mid-write was the FIRST notice that the Supavisor
           * client budget (200 for this project's compute tier) had been
           * exhausted, and nothing aggregated it — so the recurrence read as an
           * unrelated flake. `everSaturated: true` survives the burst that
           * caused it, which `inFlight`/`queued` alone do not once things settle.
           *
           * COVERAGE BOUND: observes the mt#2773-guarded `.unsafe()` path only.
           * Drizzle's driver traffic and `sql.begin()` transactions reach the raw
           * client untouched and contend for the same pool, so `saturated: true`
           * is sufficient evidence of pressure but its absence is NOT evidence
           * of headroom. `null` means no pool has been opened in this process.
           */
          poolerSaturation: getPoolerSaturation(),
          /**
           * Loaded-source freshness (mt#2335).
           *
           * Whether the running daemon's code is current with the repo HEAD.
           * `bundleFresh: false` means a bundle rebuild is PENDING (benign
           * latency after a merge — see memory `0e39c87e`), NOT necessarily a
           * permanent staleness bug. Lets an agent distinguish rebuild-latency
           * from real staleness without the multi-step `dist/.build-stamp` vs
           * `git rev-parse HEAD` shell probe.
           */
          sourceFreshness: getSourceFreshness(),
          /**
           * GitHub REST rate-limit state (mt#2888).
           *
           * Last-observed `x-ratelimit-remaining` / `x-ratelimit-limit` /
           * `x-ratelimit-reset` snapshot, captured from EVERY Octokit
           * request (success or failure) this process has made — see
           * `github-rate-limit-state.ts` / `createOctokit`'s request hooks.
           * `null` when no Octokit request has been made yet this process
           * (not an error — just no data captured so far). Lets an agent
           * check remaining quota before a heavy parallel-agent workstream
           * rather than discovering exhaustion via a hard 403/429 failure.
           */
          githubRateLimit: getLastGithubRateLimitSnapshot(),
          timestamp: new Date().toISOString(),
          interface: context.interface || "unknown",
        };
      },
    })
  );
}
