import {
  DEFAULT_HARNESS_KIND,
  DEFAULT_TRANSPORT_ID,
  HARNESS_KIND_CLAUDE_CODE_ACP,
  HARNESS_KIND_CODEX,
  TRANSPORT_ID_ACP,
  TRANSPORT_ID_CLAUDE_PER_REPLY,
} from "@minsky/domain/storage/schemas/driven-session-defaults";
import type { DriverAuthMode } from "./driver-transport";

export function driveTransport(harness: string): string {
  return harness === HARNESS_KIND_CODEX || harness === HARNESS_KIND_CLAUDE_CODE_ACP
    ? TRANSPORT_ID_ACP
    : DEFAULT_TRANSPORT_ID;
}

/** Used before allocating a workspace and again when restoring an untrusted persisted row. */
export function driveSelectionError(
  harness: string,
  transport: string,
  mode: DriverAuthMode,
  model?: string | null
): string | null {
  if (mode !== "subscription" && mode !== "api-key") return "Unknown drive authentication mode";
  const perReply = transport === TRANSPORT_ID_CLAUDE_PER_REPLY;
  if (transport !== DEFAULT_TRANSPORT_ID && transport !== TRANSPORT_ID_ACP && !perReply) {
    return `Unknown transport_id "${transport}"`;
  }
  if (
    harness !== DEFAULT_HARNESS_KIND &&
    harness !== HARNESS_KIND_CODEX &&
    harness !== HARNESS_KIND_CLAUDE_CODE_ACP
  ) {
    return `Unsupported drive harness "${harness}"`;
  }
  if (transport !== driveTransport(harness) && !(perReply && harness === DEFAULT_HARNESS_KIND)) {
    return `Use ${driveTransport(harness)} for ${harness} instead of ${transport}.`;
  }
  if (harness === HARNESS_KIND_CLAUDE_CODE_ACP && mode === "subscription") {
    return "Claude subscriptions require the local claude-code harness (ADR-047).";
  }
  if (model && transport === TRANSPORT_ID_ACP) {
    return `The selected Claude dispatch model cannot be requested through ${harness}. Omit model to use its own default.`;
  }
  return null;
}

/**
 * Strip billing, gateway and automatic login overrides from a copy only. A subscription drive gets
 * no key at all. For API access the transport adds the configured key afterwards, and configuration
 * reads `OPENAI_API_KEY` and `ANTHROPIC_API_KEY` of the service before any config file.
 */
export function driveEnvironment(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = { ...base };
  for (const name of [
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_BASE_URL",
    "CLAUDE_CODE_USE_BEDROCK",
    "CLAUDE_CODE_USE_VERTEX",
    "CLAUDE_CODE_USE_FOUNDRY",
    "OPENAI_API_KEY",
    "CODEX_API_KEY",
    "OPENAI_BASE_URL",
    "OPENAI_API_BASE",
    "CODEX_ACCESS_TOKEN",
    "CODEX_CONFIG",
    "DEFAULT_AUTH_REQUEST",
    "MODEL_PROVIDER",
    "CODEX_PATH",
  ])
    delete env[name];
  return env;
}
