/**
 * Allowlisted diagnostics for the opt-in Claude refresh (`claude-refresh-diagnostic.json`).
 *
 * The refresh ledger records only that a check halted with `unexpected-command`;
 * it cannot say whether the client timed out, exited nonzero, drifted from the
 * attestation schema or reported model activity. This module classifies a
 * command result into fixed categories and attestation FIELD NAMES only. It
 * never keeps a value, rendered output, provider text, identifier or path.
 *
 * Classification is reporting. `classifyCommand` in `claude-refresh.ts` stays
 * the sole attestation and is never relaxed here: a diagnosis can leave a check
 * halted, it can never resume one. An advanced cache timestamp is recorded as
 * `cache: "advanced"` and is not evidence of zero model turns.
 *
 * The log lives beside the ledger rather than inside it so the ledger's strict
 * schema, which older helpers also parse, is unchanged.
 */
import { z } from "zod";
import { DAY_MS, capClearsAt, commandAttestation } from "./claude-refresh";

/**
 * How the usage client ended. `timeout`: no output by the deadline. `exit-delay`:
 * output arrived but the client did not exit within the grace. `not-run`: a
 * preflight check stopped it first, or the diagnosis was reserved but never finished.
 */
export const TERMINATIONS = [
  "exit-0",
  "exit-nonzero",
  "signal",
  "timeout",
  "exit-delay",
  "output-limit",
  "not-run",
] as const;
export type Termination = (typeof TERMINATIONS)[number];

/** What stdout held, judged against the attestation. */
export const OUTPUTS = [
  "local",
  "activity",
  "error-result",
  "schema",
  "not-json",
  "empty",
  "none",
] as const;
export type OutputCategory = (typeof OUTPUTS)[number];

/** The attestation's own field names: the only names a diagnosis may report. */
export const ATTESTATION_FIELDS = [
  "type",
  "subtype",
  "local_command",
  "is_error",
  "num_turns",
  "total_cost_usd",
  "duration_api_ms",
  "usage",
  "modelUsage",
] as const;
type AttestationField = (typeof ATTESTATION_FIELDS)[number];

/**
 * Diagnoses allowed per rolling day. A diagnosis makes the same request as a
 * scheduled check, both count against the same cap of 150 attempts per rolling
 * day, and a diagnosis still waits `DIAGNOSIS_SPACING_MS` (15 minutes) after the
 * latest attempt.
 */
export const DIAGNOSIS_LIMIT = 8;
/** Minimum time after the latest attempt of any kind before a diagnosis. */
export const DIAGNOSIS_SPACING_MS = 15 * 60_000;
const MAX_RECORDS = 16;

const recordSchema = z.strictObject({
  at: z.int().nonnegative(),
  /** `check`: a scheduled tick or request halted; `diagnosis`: an explicit `--diagnose`. */
  source: z.enum(["check", "diagnosis"]),
  termination: z.enum(TERMINATIONS),
  output: z.enum(OUTPUTS),
  fields: z.array(z.enum(ATTESTATION_FIELDS)).max(ATTESTATION_FIELDS.length),
  /** The same account's cache after the command; never an attestation. */
  cache: z.enum(["advanced", "unchanged", "unverified"]),
});
export const diagnosticLogSchema = z.strictObject({
  records: z.array(recordSchema).max(MAX_RECORDS),
  /**
   * When an `unexpected-command` halt was recorded. While present, ANY halt needs
   * a verified diagnosis before `--rearm`: a diagnosis whose preflight fails
   * rewrites the halt code (`auth`, `client-changed`, `incomplete`, ...), and that
   * rewrite must not lift the zero-turn requirement. Cleared only by a rearm.
   */
  pending: z.int().nonnegative().optional(),
});
export type DiagnosticLog = z.infer<typeof diagnosticLogSchema>;
export type DiagnosticRecord = DiagnosticLog["records"][number];
export type DiagnosticRead = DiagnosticLog | "unreadable" | null;

const ACTIVITY_TOKENS = [
  "input_tokens",
  "output_tokens",
  "cache_read_input_tokens",
  "cache_creation_input_tokens",
] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
const nonzero = (value: unknown) => typeof value === "number" && value !== 0;

function showsActivity(value: Record<string, unknown>): boolean {
  if (["num_turns", "total_cost_usd", "duration_api_ms"].some((k) => nonzero(value[k]))) {
    return true;
  }
  const usage = value.usage;
  if (isRecord(usage) && ACTIVITY_TOKENS.some((k) => nonzero(usage[k]))) return true;
  return isRecord(value.modelUsage) && Object.keys(value.modelUsage).length > 0;
}

/** Classify raw stdout. Pure, never throws, and returns no value from the output. */
export function diagnoseOutput(bytes: Uint8Array | null): {
  output: OutputCategory;
  fields: AttestationField[];
} {
  if (bytes === null) return { output: "none", fields: [] };
  if (bytes.byteLength === 0) return { output: "empty", fields: [] };
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    // intentional-swallow: undecodable or unparseable output is the category itself.
    return { output: "not-json", fields: [] };
  }
  const shape = commandAttestation.shape;
  const fields = ATTESTATION_FIELDS.filter(
    (name) => !isRecord(value) || !shape[name].safeParse(value[name]).success
  );
  if (fields.length === 0) return { output: "local", fields };
  if (isRecord(value) && showsActivity(value)) return { output: "activity", fields };
  if (
    isRecord(value) &&
    (value.is_error === true || (typeof value.subtype === "string" && value.subtype !== "success"))
  ) {
    return { output: "error-result", fields };
  }
  return { output: "schema", fields };
}

export function parseDiagnosticLog(raw: string | null): DiagnosticRead {
  if (raw === null) return null;
  try {
    const parsed = diagnosticLogSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : "unreadable";
  } catch {
    // intentional-swallow: a corrupt log is reported as unreadable, never as no failure.
    return "unreadable";
  }
}

/**
 * Record one attempt, dropping entries older than a day and keeping the newest.
 * An attempt is identified by its timestamp and source, so a diagnosis's result
 * REPLACES its own reservation row rather than adding a second one.
 */
export function recordDiagnostic(
  log: DiagnosticRead,
  record: DiagnosticRecord,
  now: number,
  opts: { pending?: number } = {}
): DiagnosticLog {
  const prior = typeof log === "object" && log !== null ? log : null;
  const recent = (prior?.records ?? []).filter(
    (r) => r.at > now - DAY_MS && !(r.at === record.at && r.source === record.source)
  );
  const pending = opts.pending ?? prior?.pending;
  return {
    records: [...recent, record].slice(-MAX_RECORDS),
    ...(pending === undefined ? {} : { pending }),
  };
}

/** The log after an explicit rearm: history kept, requirement lifted. */
export function clearPending(log: DiagnosticLog): DiagnosticLog {
  return { records: log.records };
}

/**
 * Whether `--rearm` must see a verified diagnosis first: the ledger is halted with
 * `unexpected-command`, or halted with any code while an `unexpected-command`
 * requirement is pending, or the log cannot be read (fail closed).
 */
export function requiresDiagnosis(halted: string | null, log: DiagnosticRead): boolean {
  if (halted === null) return false;
  if (halted === "unexpected-command" || log === "unreadable") return true;
  return log !== null && log.pending !== undefined;
}

/**
 * A diagnosis whose client exited 0 with a local, zero-model-turn attestation AND
 * whose post-command cache read matched the ledger owner (`cache` is not
 * `unverified`). Whether the cache advanced is irrelevant to verification.
 */
function isVerified(record: DiagnosticRecord): boolean {
  return (
    record.source === "diagnosis" &&
    record.termination === "exit-0" &&
    record.output === "local" &&
    record.cache !== "unverified"
  );
}

/** The record describing the ledger's latest attempt, or null when none does. */
export function diagnosisOf(
  log: DiagnosticRead,
  attempts: readonly number[]
): DiagnosticRecord | null {
  if (log === null || log === "unreadable" || attempts.length === 0) return null;
  const latest = Math.max(...attempts);
  const matching = log.records.filter((r) => r.at === latest);
  return matching[matching.length - 1] ?? null;
}

/**
 * Whether `--rearm` may clear the halt. Only `unexpected-command` is gated: its
 * latest attempt must be a diagnosis whose client exited 0 with a local,
 * zero-model-turn attestation. Every other halt keeps the existing procedure.
 */
export function rearmVerified(
  halted: string | null,
  log: DiagnosticRead,
  attempts: readonly number[]
): boolean {
  if (!requiresDiagnosis(halted, log)) return true;
  const latest = diagnosisOf(log, attempts);
  return latest !== null && isVerified(latest);
}

export type DiagnosisGate =
  | { kind: "allowed" }
  | { kind: "refused"; reason: "diagnostics" | "not-unexpected-command" | "clock" }
  | { kind: "waiting"; reason: "cap" | "spacing" | "diagnosis-limit"; earliestAt: number };

/** Whether one explicit diagnosis may run now. Pure; starts nothing. */
export function diagnosisGate(
  ledger: { enabled: boolean; halted: string | null; attempts: readonly number[] },
  log: DiagnosticRead,
  now: number
): DiagnosisGate {
  // A disabled ledger stays disabled; diagnosing it is itself the explicit action.
  if (log === "unreadable") return { kind: "refused", reason: "diagnostics" };
  if (!requiresDiagnosis(ledger.halted, log)) {
    return { kind: "refused", reason: "not-unexpected-command" };
  }
  const previous = Math.max(0, ...ledger.attempts);
  if (previous > now) return { kind: "refused", reason: "clock" };
  const cap = capClearsAt(ledger.attempts, now);
  if (cap !== null) return { kind: "waiting", reason: "cap", earliestAt: cap };
  if (now - previous < DIAGNOSIS_SPACING_MS) {
    return { kind: "waiting", reason: "spacing", earliestAt: previous + DIAGNOSIS_SPACING_MS };
  }
  const diagnoses = recentDiagnoses(log, now);
  if (diagnoses.length >= DIAGNOSIS_LIMIT) {
    const oldest = diagnoses[diagnoses.length - DIAGNOSIS_LIMIT] as number;
    return { kind: "waiting", reason: "diagnosis-limit", earliestAt: oldest + DAY_MS };
  }
  return { kind: "allowed" };
}

// Distinct diagnosis timestamps: a log written before reservations were replaced
// in place can hold two rows for one diagnosis, and that is still one slot.
function recentDiagnoses(log: DiagnosticRead, now: number): number[] {
  if (log === null || log === "unreadable") return [];
  const ats = log.records
    .filter((r) => r.source === "diagnosis" && r.at > now - DAY_MS)
    .map((r) => r.at);
  return [...new Set(ats)].sort((a, b) => a - b);
}

interface StatusLedger {
  enabled: boolean;
  halted: string | null;
  outcome: string;
  gate: string;
  checkedAt: number;
  observedAt: number;
  attempts: readonly number[];
}

/**
 * The `--status` line. While halted, the ledger's last outcome belongs to an
 * earlier check, so it is reported as `priorOutcome` and never as `outcome`.
 * `checks` is `stopped` whenever automatic checks do not run.
 */
export function statusOf(state: StatusLedger, log: DiagnosticRead, now: number) {
  const { enabled, halted, outcome, gate, checkedAt, observedAt } = state;
  const base = {
    checks: enabled && halted === null ? ("enabled" as const) : ("stopped" as const),
    enabled,
    halted,
    gate,
    checkedAt,
    observedAt,
    attempts24h: state.attempts.filter((t) => t > now - DAY_MS).length,
  };
  if (halted === null) return { ...base, outcome };
  // A verified diagnosis is a positive result, so it is never labelled a failure.
  const latest = diagnosisOf(log, state.attempts);
  const categories =
    latest === null
      ? null
      : {
          source: latest.source,
          termination: latest.termination,
          output: latest.output,
          fields: latest.fields,
          cache: latest.cache,
        };
  const lastFailure =
    latest === null || categories === null
      ? {}
      : isVerified(latest)
        ? { lastDiagnosis: { ...categories, verified: true as const } }
        : { lastFailure: categories };
  return {
    ...base,
    priorOutcome: outcome,
    diagnoses24h: recentDiagnoses(log, now).length,
    rearm: rearmVerified(halted, log, state.attempts)
      ? ("allowed" as const)
      : ("requires-diagnosis" as const),
    ...(log === "unreadable" ? { diagnostics: "unreadable" as const } : {}),
    ...lastFailure,
  };
}
