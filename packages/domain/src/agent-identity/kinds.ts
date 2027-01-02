/**
 * Kind normalization table for agent identity (ADR-006).
 *
 * Maps `clientInfo.name` values to reverse-domain `kind` strings.
 * Used by the Layer 1 ascribed resolver and the format module.
 */

/**
 * Known kind values per ADR-006 normalization table.
 * These are the canonical kind strings used in agentId format.
 */
export const KNOWN_KINDS = {
  CLAUDE_CODE: "com.anthropic.claude-code",
  CLAUDE_DESKTOP: "com.anthropic.claude-desktop",
  CODEX: "com.openai.codex",
  ANTIGRAVITY: "com.google.antigravity",
  CURSOR: "com.cursor.cursor",
  GROK: "com.spacex.grok",
  ZED: "app.zed.zed",
  MINSKY_NATIVE_SUBAGENT: "minsky.native-subagent",
  GITHUB_APP: "github-app",
  UNKNOWN: "unknown",
} as const;

export type KnownKind = (typeof KNOWN_KINDS)[keyof typeof KNOWN_KINDS];

/**
 * Mapping from clientInfo.name values to reverse-domain kind strings.
 * Empirically verified: claude-code from live capture (Claude Code 2.1.117);
 * antigravity-client from live daemon fallback logs (mt#7161).
 * Other entries from published docs or expected convention.
 */
const CLIENT_INFO_NAME_TO_KIND: Record<string, KnownKind> = {
  // Claude Code — empirically confirmed from live capture (mt#953)
  "claude-code": KNOWN_KINDS.CLAUDE_CODE,
  // Claude desktop app, Chat tab — observed in its mcp-server log (mt#5326).
  "claude-ai": KNOWN_KINDS.CLAUDE_DESKTOP,
  // OpenAI Codex — from OpenAI docs
  "codex-tui": KNOWN_KINDS.CODEX,
  codex_vscode: KNOWN_KINDS.CODEX,
  // Google Antigravity (desktop app and `agy` CLI) — observed in daemon fallback log (mt#7161)
  "antigravity-client": KNOWN_KINDS.ANTIGRAVITY,
  antigravity: KNOWN_KINDS.ANTIGRAVITY,
  // Cursor — expected convention (clientInfo.name not yet empirically verified)
  cursor: KNOWN_KINDS.CURSOR,
  // Grok Build currently reports clientInfo.name "Cursor"; the shim rewrites
  // that to grok when MOLTEN_GLASS_* is in the shim environment (mt#6883).
  grok: KNOWN_KINDS.GROK,
  // Zed — expected convention (clientInfo.name not yet empirically verified)
  zed: KNOWN_KINDS.ZED,
};

/**
 * Prefix of the `clientInfo.name` the Claude desktop app uses for MCP servers
 * declared in its own config when it routes Code-tab tool calls through them
 * (`local-agent-mode-<server name>`; observed as `local-agent-mode-minsky` in
 * the daemon's Layer-1 fallback log, mt#5331). The app runs one such
 * connection per server for all Code-tab conversations and sends no
 * per-conversation `_meta` key, so these calls cannot be told apart by
 * conversation (upstream ask: mt#5341).
 */
const CLAUDE_DESKTOP_LOCAL_AGENT_PREFIX = "local-agent-mode-";

/**
 * Validate that a string is a valid kind value.
 * Accepts any reverse-domain string — not just ones in the table —
 * so that forward-compatible format round-trips pass validation.
 *
 * A valid kind:
 * - Non-empty
 * - No whitespace
 * - Only printable ASCII except `:` and `@` (reserved as delimiters in the format)
 */
export function isValidKind(kind: string): boolean {
  if (!kind || kind.length === 0) return false;
  // Must not contain format delimiters or whitespace
  return /^[^\s:@]+$/.test(kind);
}

/**
 * Normalize a clientInfo.name to a reverse-domain kind string.
 *
 * Returns the known kind if recognized, otherwise "unknown".
 * The "unknown" fallback ensures a valid agentId is always produced
 * even for harnesses not yet in the normalization table.
 */
export function normalizeClientInfoNameToKind(clientInfoName: string | undefined): KnownKind {
  if (!clientInfoName) return KNOWN_KINDS.UNKNOWN;
  const normalized = clientInfoName.trim().toLowerCase();
  const exact = CLIENT_INFO_NAME_TO_KIND[normalized];
  if (exact) return exact;
  if (normalized.startsWith(CLAUDE_DESKTOP_LOCAL_AGENT_PREFIX)) return KNOWN_KINDS.CLAUDE_DESKTOP;
  return KNOWN_KINDS.UNKNOWN;
}
