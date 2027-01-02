/**
 * Unit tests for kind normalization (ADR-006)
 */
import { describe, test, expect } from "bun:test";
import { normalizeClientInfoNameToKind, isValidKind, KNOWN_KINDS } from "./kinds";

describe("normalizeClientInfoNameToKind", () => {
  const cases: Array<[string | undefined, (typeof KNOWN_KINDS)[keyof typeof KNOWN_KINDS]]> = [
    // Empirically verified (mt#953 live capture)
    ["claude-code", KNOWN_KINDS.CLAUDE_CODE],
    // Claude desktop app, Chat tab (mt#5326, observed in its mcp-server log)
    ["claude-ai", KNOWN_KINDS.CLAUDE_DESKTOP],
    // Claude desktop app, Code tab via app-configured servers (mt#5331, observed
    // in the daemon's Layer-1 fallback log)
    ["local-agent-mode-minsky", KNOWN_KINDS.CLAUDE_DESKTOP],
    ["local-agent-mode-other-server", KNOWN_KINDS.CLAUDE_DESKTOP],
    ["Local-Agent-Mode-Minsky", KNOWN_KINDS.CLAUDE_DESKTOP],
    // The bare prefix names no server and a near-miss is not the prefix
    ["local-agent-mode", KNOWN_KINDS.UNKNOWN],
    ["my-local-agent-mode-minsky", KNOWN_KINDS.UNKNOWN],
    // OpenAI Codex variants
    ["codex-tui", KNOWN_KINDS.CODEX],
    ["codex_vscode", KNOWN_KINDS.CODEX],
    // Google Antigravity (desktop app and agy CLI — observed in daemon fallback log, mt#7161)
    ["antigravity-client", KNOWN_KINDS.ANTIGRAVITY],
    ["antigravity", KNOWN_KINDS.ANTIGRAVITY],
    ["Antigravity-Client", KNOWN_KINDS.ANTIGRAVITY],
    // Other known harnesses
    ["cursor", KNOWN_KINDS.CURSOR],
    ["grok", KNOWN_KINDS.GROK],
    ["zed", KNOWN_KINDS.ZED],
    // Unknown / fallback
    ["unknown-harness", KNOWN_KINDS.UNKNOWN],
    ["", KNOWN_KINDS.UNKNOWN],
    [undefined, KNOWN_KINDS.UNKNOWN],
    // Case-insensitive matching
    ["Claude-Code", KNOWN_KINDS.CLAUDE_CODE],
    ["CURSOR", KNOWN_KINDS.CURSOR],
    // Whitespace trimming
    ["  claude-code  ", KNOWN_KINDS.CLAUDE_CODE],
  ];

  test.each(cases)("normalizes %s → %s", (input, expected) => {
    expect(normalizeClientInfoNameToKind(input)).toBe(expected);
  });
});

describe("isValidKind", () => {
  test("accepts known kinds", () => {
    for (const kind of Object.values(KNOWN_KINDS)) {
      expect(isValidKind(kind)).toBe(true);
    }
  });

  test("accepts forward-compatible reverse-domain strings", () => {
    expect(isValidKind("com.some.new-harness")).toBe(true);
    expect(isValidKind("minsky.native-subagent")).toBe(true);
    expect(isValidKind("github-app")).toBe(true);
  });

  test("rejects strings containing delimiters", () => {
    expect(isValidKind("bad:kind")).toBe(false);
    expect(isValidKind("bad@kind")).toBe(false);
  });

  test("rejects empty string", () => {
    expect(isValidKind("")).toBe(false);
  });

  test("rejects whitespace", () => {
    expect(isValidKind("bad kind")).toBe(false);
    expect(isValidKind(" ")).toBe(false);
  });
});
