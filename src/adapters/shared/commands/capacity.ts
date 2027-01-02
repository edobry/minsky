/**
 * `capacity.assess` — one on-demand capacity assessment for a provider (mt#5511).
 *
 * CLI: `minsky observability capacity assess <openai|anthropic>` (provider is positional).
 * MCP: the `capacity.assess` tool, classified `reads`.
 *
 * Assess the host's own signed-in clients. Reading that account through a
 * shared daemon requires the current request's personal daemon credential.
 * This does not identify the account on a remote caller's machine.
 *
 * @see packages/domain/src/capacity/provider-assessment.ts
 */
import { z } from "zod";
import { CommandCategory, sharedCommandRegistry } from "../command-registry";
import type { SharedCommandRegistry } from "../command-registry";
import { readCodexLimits } from "@minsky/domain/capacity/codex-client";
import { liveAccountDeps } from "@minsky/domain/capacity/live-account";
import type { CodexClient } from "@minsky/domain/capacity/codex-quota";
import { collectCapacityLive, defaultCapacityStateDir } from "@minsky/domain/capacity/live";
import { createFileResetLedger, type ResetLedger } from "@minsky/domain/capacity/reset-ledger";
import type { CapacityCollectRequest, CapacitySnapshot } from "@minsky/domain/capacity/collector";
import {
  assessProviderCapacity,
  ClaudeVersionProbeError,
  parseClaudeVersion,
  type CallerTrust,
} from "@minsky/domain/capacity/provider-assessment";
import { resetDemandSchema, resetEvidenceSchema } from "@minsky/domain/capacity/reset-offers";
import {
  fileResetOfferLookup,
  withStoredResetOffers,
} from "@minsky/domain/capacity/reset-offer-assessment";
import type { ResetOfferLookup } from "@minsky/domain/capacity/reset-offer-reading";
import { refreshLedgerSchema } from "@minsky/domain/capacity/refresh-ledger";
import type { RefreshPolicyState } from "@minsky/domain/capacity/refresh-eligibility";
import { diagnosisOf, parseDiagnosticLog } from "@minsky/domain/capacity/refresh-diagnostic";
import { statSync } from "node:fs";
import { readMarkerOutcome, type MarkerRead } from "../../../commands/ops/conductor-marker";
import {
  pinsMatch,
  verifiedClaudeVersion,
  type ClaudeVersionEvidence,
} from "./claude-version-evidence";
import {
  hasDaemonHostReads,
  processMcpTransports,
  type McpServerTransport,
} from "../../../mcp/transport-locality";

export const CAPACITY_ASSESS_COMMAND_ID = "capacity.assess";
const CLAUDE_VERSION_TIMEOUT_MS = 2_000;
const CLAUDE_VERSION_MAX_BYTES = 256;

type Env = Readonly<Record<string, string | undefined>>;

export interface CapacityCommandDeps {
  readonly codexClient?: CodexClient;
  readonly env: () => Env;
  readonly transports: () => ReadonlySet<McpServerTransport>;
  readonly claudeVersion: () => Promise<string | null>;
  readonly collect: (request: CapacityCollectRequest) => Promise<CapacitySnapshot>;
  /** Read-only view of the opt-in Claude refresh ledger; absent means none is known. */
  readonly refreshPolicy?: () => Promise<RefreshPolicyState | "unreadable" | null>;
  readonly now: () => number;
  /** Retained redemptions so a replayed evidence import cannot revive a spent offer. */
  readonly resetLedger?: ResetLedger;
}

/** Optional companion reads. Each is reported only when it was supplied and verified. */
export interface RefreshPolicyExtras {
  /** `ops.json`: `enrolled` is true only when it pins the same client as the ledger. */
  readonly ops?: MarkerRead;
  /** The allowlisted diagnostic log: adds the latest attempt's diagnosis, if recorded. */
  readonly diagnostics?: MarkerRead;
}

/** `null` when there is no ledger; `"unreadable"` when it is present but not trustworthy. */
export function parseRefreshPolicy(
  raw: string | null,
  extras: RefreshPolicyExtras = {}
): RefreshPolicyState | "unreadable" | null {
  if (raw === null) return null;
  try {
    // The worker's own strict schema: a ledger it would refuse is never reported usable.
    // Only the counters eligibility needs are kept; the pin and the rest are dropped.
    const parsed = refreshLedgerSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) return "unreadable";
    const { enabled, halted, account, attempts, failures, checkedAt, observedAt } = parsed.data;
    const diagnosis =
      extras.diagnostics?.kind === "ok"
        ? diagnosisOf(parseDiagnosticLog(extras.diagnostics.raw), attempts)
        : null;
    return {
      enabled,
      halted,
      account,
      attempts,
      failures,
      checkedAt,
      observedAt,
      ...(extras.ops === undefined ? {} : { enrolled: pinsMatch(extras.ops, parsed.data.pin) }),
      ...(diagnosis === null
        ? {}
        : {
            diagnosis: {
              source: diagnosis.source,
              termination: diagnosis.termination,
              output: diagnosis.output,
              fields: diagnosis.fields,
              cache: diagnosis.cache,
            },
          }),
    };
  } catch {
    // intentional-swallow: an unparseable ledger is reported as unreadable, never as fresh budget
    return "unreadable";
  }
}

/** A missing ledger is not enrolled; one that is present but unsafe to read is unreadable. */
export function refreshPolicyOf(
  read: MarkerRead,
  extras: RefreshPolicyExtras = {}
): RefreshPolicyState | "unreadable" | null {
  if (read.kind === "missing") return null;
  if (read.kind === "unsafe") return "unreadable";
  return parseRefreshPolicy(read.raw, extras);
}

/** Local CLI in a process serving no HTTP, or MCP in a stdio-only process. */
export function resolveCallerTrust(
  callerInterface: string | undefined,
  transports: ReadonlySet<McpServerTransport>,
  env: Env
): CallerTrust {
  if (transports.has("http")) return { kind: "untrusted" };
  if (callerInterface === "cli") return { kind: "local", env };
  if (callerInterface === "mcp" && transports.has("stdio")) return { kind: "local", env };
  return { kind: "untrusted" };
}

/** Explicit opt-in for host capacity and model reads. All other commands
 * retain the transport-only rule, including writes inside an authorized request.
 */
export function resolveHostReadTrust(
  callerInterface: string | undefined,
  transports: ReadonlySet<McpServerTransport>,
  env: Env
): CallerTrust {
  if (
    callerInterface === "mcp" &&
    transports.size === 1 &&
    transports.has("http") &&
    hasDaemonHostReads()
  ) {
    return { kind: "local", env };
  }
  return resolveCallerTrust(callerInterface, transports, env);
}

export type VersionCommandRunner = () => Promise<{
  exitCode: number | null;
  stdout: string;
  failure?: "timeout" | "interrupted";
}>;

export interface VersionProcess {
  readonly stdout: ReadableStream<Uint8Array>;
  readonly exited: Promise<number>;
  readonly signalCode?: string | null;
  kill(): void;
}

/** A budget for the whole probe: spawn, every stdout read and the exit wait. */
export interface ProbeDeadline {
  readonly ms: number;
  set(callback: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

const timerDeadline: ProbeDeadline = {
  ms: CLAUDE_VERSION_TIMEOUT_MS,
  set: (callback, ms) => setTimeout(callback, ms),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

type VersionOutput = Awaited<ReturnType<VersionCommandRunner>>;
const NO_VERSION: VersionOutput = { exitCode: null, stdout: "" };

async function readBounded(
  proc: VersionProcess,
  reader: ReadableStreamDefaultReader<Uint8Array>,
  maxBytes: number,
  stop: () => void
): Promise<VersionOutput> {
  const decoder = new TextDecoder();
  let stdout = "";
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      stop();
      return NO_VERSION;
    }
    stdout += decoder.decode(value, { stream: true });
  }
  stdout += decoder.decode();
  const exitCode = await proc.exited;
  // A native kill can win the race with the JS deadline. A signal alone cannot say why.
  if (proc.signalCode) return { ...NO_VERSION, failure: "interrupted" };
  return { exitCode, stdout };
}

/**
 * Reads at most `maxBytes` of stdout within `deadline.ms`. Excess output or an
 * expired deadline kills the process, cancels the read without waiting on it
 * and yields no output. The deadline covers the read itself, so a descendant
 * that keeps the pipe open after the child exits cannot stall the probe.
 */
export function createVersionRunner(
  spawn: () => VersionProcess,
  maxBytes: number = CLAUDE_VERSION_MAX_BYTES,
  deadline: ProbeDeadline = timerDeadline
): VersionCommandRunner {
  return async () => {
    const proc = spawn();
    const reader = proc.stdout.getReader();
    const stop = () => {
      proc.kill();
      // intentional-swallow: cancellation is best effort and never awaited
      reader.cancel().catch(() => undefined);
    };
    let handle: unknown;
    const expired = new Promise<VersionOutput>((resolve) => {
      handle = deadline.set(() => {
        resolve({ ...NO_VERSION, failure: "timeout" });
        stop();
      }, deadline.ms);
    });
    try {
      return await Promise.race([readBounded(proc, reader, maxBytes, stop), expired]);
    } finally {
      deadline.clear(handle);
    }
  };
}

/** Fixed argv, no shell, killed at the timeout. */
const runClaudeVersion = createVersionRunner(() =>
  Bun.spawn(["claude", "--version"], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
    timeout: CLAUDE_VERSION_TIMEOUT_MS,
    killSignal: "SIGKILL",
  })
);

const liveVersionEvidence: ClaudeVersionEvidence = {
  executable: () => Bun.which("claude"),
  stat: (path) => statSync(path),
  uid: () => process.getuid?.(),
  marker: readMarkerOutcome,
  now: () => Date.now(),
};

export function readVerifiedClaudeVersion(): string | null {
  return verifiedClaudeVersion(liveVersionEvidence);
}

export async function readClaudeVersion(
  run: VersionCommandRunner = runClaudeVersion,
  // An injected runner has its own environment and must not consult this Mac's files.
  evidence: ClaudeVersionEvidence | undefined = run === runClaudeVersion
    ? liveVersionEvidence
    : undefined
): Promise<string | null> {
  const verified = evidence ? verifiedClaudeVersion(evidence) : null;
  return verified ?? probeClaudeVersion(run);
}

/** Only the result from the actual executable can outlive an enrollment change. */
export async function probeClaudeVersion(
  run: VersionCommandRunner = runClaudeVersion
): Promise<string | null> {
  let output: VersionOutput;
  try {
    output = await run();
  } catch {
    // intentional-swallow: an absent or failing CLI means the version is unknown
    return null;
  }
  if (output.failure === "timeout") throw new ClaudeVersionProbeError("version-timeout");
  if (output.failure === "interrupted") throw new ClaudeVersionProbeError("version-interrupted");
  return output.exitCode === 0 ? parseClaudeVersion(output.stdout) : null;
}

export function liveCodexClient(): CodexClient {
  const { readCodexMeta, deadlineMs } = liveAccountDeps();
  return { read: readCodexLimits, readMeta: readCodexMeta, deadlineMs };
}

const liveDeps = (): CapacityCommandDeps => ({
  codexClient: liveCodexClient(),
  env: () => process.env,
  transports: () => processMcpTransports.transports(),
  claudeVersion: () => readClaudeVersion(),
  collect: (request) => collectCapacityLive(request),
  refreshPolicy: async () =>
    refreshPolicyOf(readMarkerOutcome("claude-refresh.json"), {
      ops: readMarkerOutcome("ops.json"),
      diagnostics: readMarkerOutcome("claude-refresh-diagnostic.json"),
    }),
  now: () => Date.now(),
  resetLedger: createFileResetLedger(defaultCapacityStateDir()),
});

const capacityAssessParams = {
  provider: {
    schema: z.enum(["openai", "anthropic"]),
    description: "Provider whose signed-in local client to assess: openai (Codex) or anthropic.",
    required: true,
  },
  model: {
    schema: z.string().max(64),
    description:
      "Model: fable, opus, sonnet or haiku. Any other name is treated as unknown, so " +
      "model-scoped allowances stay possible constraints.",
    required: false,
  },
  estimates: {
    schema: z.record(z.string(), z.number().nonnegative().nullable()),
    description:
      'Estimated percentage points per allowance, keyed "<scope>/<durationMinutes>", ' +
      'e.g. {"all/10080":5,"all/300":20} for Claude or {"none/10080":5} for Codex. ' +
      "null states the demand is unknown; omitted allowances count as missing demand.",
    required: false,
  },
  resetEvidence: {
    schema: resetEvidenceSchema,
    description:
      "Operator-supplied, time-limited Fable reset-offer evidence (JSON): recordedAt, scope " +
      '("model:fable"), weeklyResetAt, scopedResetAt, accountBinding (copy from a prior ' +
      "assessment), usedPercentAtRecording, offers (null = unknown, [] = known zero), terms and " +
      "optional confirmedUsed. Reported as operator-supplied, never live. The reading of the " +
      "usage page that capacity reset-offers stored is reported beside it as resetOffers, " +
      "with its age.",
    required: false,
  },
  resetDemand: {
    schema: resetDemandSchema,
    description:
      "Work to compare under no reset, reset first and work first: scopedPoints, sharedPoints " +
      "and optional durationMinutes until completion. Needs a scoped model.",
    required: false,
  },
} as const;

export function registerCapacityCommands(
  registry: SharedCommandRegistry = sharedCommandRegistry,
  buildDeps: () => CapacityCommandDeps = liveDeps,
  // This machine's stored reading of unused limit resets is read only beside the live
  // dependencies: a caller that injects its own gets none unless it passes one.
  resetOffers: ResetOfferLookup | undefined = buildDeps === liveDeps
    ? fileResetOfferLookup(defaultCapacityStateDir())
    : undefined
): void {
  registry.registerCommand({
    id: CAPACITY_ASSESS_COMMAND_ID,
    category: CommandCategory.OBSERVABILITY,
    name: "assess",
    description:
      "Assess capacity for one provider from the signed-in local client: sanitized observations, " +
      "fit for the stated estimates, a suggested action and an explanation, or an explicit unknown " +
      "reason. Advisory only; changes no settings. Local CLI, stdio MCP or authenticated personal daemon.",
    requiresSetup: false,
    parameters: capacityAssessParams,
    async execute(params, context) {
      const deps = buildDeps();
      const caller = resolveHostReadTrust(context.interface, deps.transports(), deps.env());
      const assessment = await assessProviderCapacity(
        {
          provider: params.provider,
          ...(params.model === undefined ? {} : { model: params.model }),
          ...(params.estimates === undefined ? {} : { estimates: params.estimates }),
          ...(params.resetEvidence === undefined ? {} : { resetEvidence: params.resetEvidence }),
          ...(params.resetDemand === undefined ? {} : { resetDemand: params.resetDemand }),
        },
        {
          caller,
          claudeVersion: deps.claudeVersion,
          collect: deps.collect,
          ...(deps.codexClient ? { codexClient: deps.codexClient } : {}),
          ...(deps.refreshPolicy === undefined ? {} : { refreshPolicy: deps.refreshPolicy }),
          now: deps.now,
          ...(deps.resetLedger === undefined ? {} : { resetLedger: deps.resetLedger }),
        }
      );
      return withStoredResetOffers(assessment, resetOffers, deps.now());
    },
  });
}
