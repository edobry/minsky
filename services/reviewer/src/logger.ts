/**
 * Reviewer-local winston logger.
 *
 * Mirrors the pattern of src/utils/logger.ts in the main Minsky codebase, but
 * is a standalone module — no cross-package imports. The reviewer service is a
 * separately-deployed Docker package; keeping the logger local ensures the
 * deployment boundary stays clean.
 *
 * Mode selection:
 *   STRUCTURED — JSON lines to stdout. Activated when:
 *     1. MINSKY_LOG_MODE=STRUCTURED env var is set, OR
 *     2. stdout is not a TTY (production/CI/Docker).
 *   HUMAN      — concise human-readable lines to stdout. Default when stdout IS a TTY.
 *
 * Log level:
 *   Controlled by LOG_LEVEL env var: debug | info | warn | error. Default: info.
 *
 * Redaction contract (enforced by this module):
 *   - Bearer tokens / mcpToken values MUST NOT appear in any log line.
 *   - PEM content / privateKey MUST NOT appear.
 *   - Full provenance / authorship records MUST NOT appear; log { tier, artifactId } only.
 *   - Full task specs MUST NOT appear; log { taskId, size: spec.length } only.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import * as winston from "winston";

const { format, transports } = winston;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type LogLevel = "debug" | "info" | "warn" | "error";
export type LogContext = Record<string, unknown>;

export enum LogMode {
  HUMAN = "HUMAN",
  STRUCTURED = "STRUCTURED",
}

// ---------------------------------------------------------------------------
// Mode resolution
// ---------------------------------------------------------------------------

/**
 * Determine the active log mode.
 *
 * Priority:
 *   1. MINSKY_LOG_MODE=STRUCTURED  → STRUCTURED
 *   2. MINSKY_LOG_MODE=HUMAN       → HUMAN
 *   3. stdout is NOT a TTY         → STRUCTURED (production / Docker default)
 *   4. otherwise                   → HUMAN
 */
export function resolveLogMode(): LogMode {
  const envMode = process.env["MINSKY_LOG_MODE"];
  if (envMode === "STRUCTURED") return LogMode.STRUCTURED;
  if (envMode === "HUMAN") return LogMode.HUMAN;
  // No explicit override: auto-detect from TTY
  return process.stdout.isTTY ? LogMode.HUMAN : LogMode.STRUCTURED;
}

/**
 * Resolve the log level from the LOG_LEVEL env var.
 * Falls back to "info" for unknown values.
 */
export function resolveLogLevel(): LogLevel {
  const raw = process.env["LOG_LEVEL"];
  if (raw === "debug" || raw === "info" || raw === "warn" || raw === "error") {
    return raw;
  }
  return "info";
}

// ---------------------------------------------------------------------------
// Redaction
// ---------------------------------------------------------------------------

// Patterns that must NEVER appear in emitted log output.
const BEARER_RE = /Bearer\s+\S+/gi;
// Match an entire PEM block (header + base64 body + footer). [\s\S] handles
// the multi-line body without needing the /s flag. Lazy quantifier (*?) so
// adjacent PEM blocks don't get coalesced into one match.
const PEM_BLOCK_RE = /-----BEGIN [^-]+-----[\s\S]*?-----END [^-]+-----/g;
// Credentials embedded in URLs (postgres://user:pass@host, redis://, https://, // gitleaks:allow
// any scheme). DB client errors can echo full DSNs (mt#2463 R1) — mask the
// userinfo, keep scheme + host so the log line stays diagnostic.
const URL_CREDENTIALS_RE = /([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@/gi;
// libpq-style key/value conninfo strings ("host=x password=y") and generic
// password=... fragments that DB drivers include in error messages.
const PASSWORD_KV_RE = /\bpassword=[^\s&]+/gi;

/**
 * Redact sensitive values from a string before it is logged.
 *
 * - "Bearer <token>" → "Bearer ***"
 * - Full PEM blocks (BEGIN through END) → "[REDACTED PEM]"
 * - URL userinfo credentials ("scheme://user:pass@") → "scheme://***:***@"
 * - "password=<value>" fragments → "password=***"
 */
export function redactString(value: string): string {
  return value
    .replace(BEARER_RE, "Bearer ***")
    .replace(PEM_BLOCK_RE, "[REDACTED PEM]")
    .replace(URL_CREDENTIALS_RE, "$1***:***@")
    .replace(PASSWORD_KV_RE, "password=***");
}

/**
 * Walk a log-context object and redact known-sensitive keys in-place on a
 * shallow copy. Sensitive keys: mcpToken, retriggerToken, privateKey,
 * authorization, Authorization, providerApiKey.
 *
 * Returns a new shallow-copy object — never mutates the caller's object.
 */
export function redactContext(ctx: LogContext): LogContext {
  const SENSITIVE_KEYS = new Set([
    "mcpToken",
    "retriggerToken",
    "privateKey",
    "authorization",
    "Authorization",
    "providerApiKey",
  ]);
  const result: LogContext = {};
  for (const [key, value] of Object.entries(ctx)) {
    if (SENSITIVE_KEYS.has(key)) {
      result[key] = "***";
    } else if (typeof value === "string") {
      result[key] = redactString(value);
    } else {
      result[key] = value;
    }
  }
  return result;
}

// ---------------------------------------------------------------------------
// Logger factory
// ---------------------------------------------------------------------------

export interface ReviewerLogger {
  child: (context: LogContext) => ReviewerLogger;
  debug: (message: string, context?: LogContext) => void;
  info: (message: string, context?: LogContext) => void;
  warn: (message: string, context?: LogContext) => void;
  error: (message: string, context?: LogContext) => void;
  mode: LogMode;
}

/**
 * Create a reviewer-local winston logger.
 *
 * @param modeOverride  Force a specific mode (used in tests).
 * @param levelOverride Force a specific level (used in tests).
 */
export function createLogger(
  modeOverride?: LogMode,
  levelOverride?: LogLevel,
  sink?: (level: LogLevel, message: string, context?: LogContext) => void
): ReviewerLogger {
  const mode = modeOverride ?? resolveLogMode();
  const level = levelOverride ?? resolveLogLevel();

  // STRUCTURED: JSON lines to stdout.
  const structuredFormat = format.combine(
    format.timestamp(),
    format.errors({ stack: true }),
    format.json()
  );

  // HUMAN: concise label + message + optional context JSON.
  const humanFormat = format.combine(
    format.colorize(),
    format.printf((info) => {
      const {
        level: lvl,
        message,
        timestamp: _ts,
        ...rest
      } = info as {
        level: string;
        message: unknown;
        timestamp?: unknown;
        [key: string]: unknown;
      };
      const msg = typeof message === "string" ? message : JSON.stringify(message);
      const keys = Object.keys(rest);
      const suffix =
        keys.length > 0
          ? ` ${JSON.stringify(Object.fromEntries(keys.map((k) => [k, rest[k]])))}`
          : "";
      return `${lvl}: ${msg}${suffix}`;
    })
  );

  const activeFormat = mode === LogMode.STRUCTURED ? structuredFormat : humanFormat;

  const winstonLogger = winston.createLogger({
    level,
    format: activeFormat,
    transports: [new transports.Console({ stderrLevels: [] })],
    exitOnError: false,
  });

  function emit(lvl: LogLevel, message: string, context?: LogContext): void {
    const redactedMsg = redactString(message);
    const redactedCtx = context ? redactContext(context) : undefined;
    if (sink) return sink(lvl, redactedMsg, redactedCtx);
    if (redactedCtx !== undefined) {
      winstonLogger[lvl](redactedMsg, redactedCtx);
    } else {
      winstonLogger[lvl](redactedMsg);
    }
  }

  function build(bound?: LogContext): ReviewerLogger {
    // Earlier bindings win, even if an event or a deeper child repeats a key.
    const fields = (context?: LogContext) => (bound ? { ...context, ...bound } : context);
    return {
      child: (context) => build({ ...context, ...bound }),
      debug: (message, context) => emit("debug", message, fields(context)),
      info: (message, context) => emit("info", message, fields(context)),
      warn: (message, context) => emit("warn", message, fields(context)),
      error: (message, context) => emit("error", message, fields(context)),
      mode,
    };
  }
  return build();
}

// ---------------------------------------------------------------------------
// Default singleton (lazy)
// ---------------------------------------------------------------------------

let _defaultLogger: ReviewerLogger | null = null;

function getDefaultLogger(): ReviewerLogger {
  if (!_defaultLogger) {
    _defaultLogger = createLogger();
  }
  return _defaultLogger;
}

/**
 * TEST-ONLY: reset the cached default logger so the next access re-initialises
 * it from the current environment variables. Call in beforeEach after mutating
 * process.env.
 */
export function _resetDefaultLoggerForTests(): void {
  _defaultLogger = null;
}

const activeLogger = new AsyncLocalStorage<ReviewerLogger>();

/** A concrete logger can be passed to callbacks even when the caller later changes context. */
export function currentLogger(): ReviewerLogger {
  return activeLogger.getStore() ?? getDefaultLogger();
}

export function withLogger<T>(logger: ReviewerLogger | undefined, run: () => T): T {
  if (!logger || logger === log || logger === activeLogger.getStore()) return run();
  return activeLogger.run(logger, run);
}

// Only propagate IDs produced by GitHub or this service. The webhook header is
// untrusted and must not be copied verbatim onto every provider and tool event.
const deliveryPatterns = [
  /^(?:recovered-)?(?:synthetic-|retrigger-)?[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}/i,
  /^(?:recovered-)?sweeper-\d{13}-\d{1,10}/i,
  /^(?:recovered-)?(?:inflight-skip-[ab]|kill-test|smoke-webhook-events)-\d{13}/,
];

export function deliveryIdForLog(deliveryId: string): string {
  // A valid prefix is insufficient, even if only a line terminator follows.
  return deliveryPatterns.some((pattern) => pattern.exec(deliveryId)?.[0] === deliveryId)
    ? deliveryId
    : "unknown";
}

export function withReviewLogger<T>(
  deliveryId: string,
  prNumber: number,
  run: (logger: ReviewerLogger) => T,
  root: ReviewerLogger = getDefaultLogger(),
  nextId: () => string = () => crypto.randomUUID()
): T {
  const bound = root.child({
    delivery_id: deliveryIdForLog(deliveryId),
    pr_number: prNumber,
    review_attempt: nextId(),
  });
  return activeLogger.run(bound, () => run(bound));
}

/**
 * Module-level logger proxy. All reviewer-service modules import this and call
 * `log.info(...)`, `log.error(...)`, etc.
 */
export const log: ReviewerLogger = new Proxy({} as ReviewerLogger, {
  get(_target, prop) {
    // ReviewerLogger doesn't structurally overlap Record<string|symbol, unknown>
    // for TS's narrowing, so we route through `unknown` to satisfy the cast.
    // The double-cast is intentional for proxy passthrough; the linter's
    // 'no-excessive-as-unknown' heuristic doesn't apply here.
    // eslint-disable-next-line custom/no-excessive-as-unknown
    return (currentLogger() as unknown as Record<string | symbol, unknown>)[
      prop as string | symbol
    ];
  },
});
