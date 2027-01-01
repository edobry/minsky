/**
 * Application-wide constants
 */

// Default port for development server
export const DEFAULT_DEV_PORT = 3000;

// Network and size constants
export const BYTES_PER_KB = 1024;
export const BYTES_PER_MB = 1024 * 1024;
export const HTTP_OK = 200;

// Time constants
export const MINUTE_IN_SECONDS = 60;

/** Oldest reading used for capacity planning. 95% of pauses were under 24 min (2026-12-22). */
export const LAST_READING_MAX_AGE_MS = 30 * 60_000;

// Timeout constants
export const DEFAULT_TIMEOUT_MS = 30000;

// The test preload uses these values without needing the logger's transports.
// Environment variable for log mode
// STRUCTURED: Full JSON logs for machine consumption (for CI/CD, integrations)
// HUMAN: Clean, human-readable logs only (default for CLI usage)
export enum LogMode {
  STRUCTURED = "STRUCTURED",
  HUMAN = "HUMAN",
}

/**
 * globalThis flag set ONLY by the in-process test preload (`tests/setup.ts`) to
 * request Console silencing (mt#2975). Exported so the preload and this module
 * share one source of truth for the key.
 */
export const TEST_LOGGER_SILENCED_FLAG = "__MINSKY_TEST_LOGGER_SILENCED__";

// RFC-4122 textual UUID shape (any version), case-insensitive, anchored. No `g` flag, so
// `.test()` carries no `lastIndex` state across calls.
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const AGENT_CONVERSATION_ID_RE = /^agent-a[0-9a-fA-F]{16}$/;

/** The Cockpit conversation route accepts UUIDs and Claude subagent IDs. */
export function looksLikeConversationId(id: string): boolean {
  return UUID_RE.test(id) || AGENT_CONVERSATION_ID_RE.test(id);
}
