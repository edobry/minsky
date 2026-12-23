/**
 * The common execution contract (mt#5486): everything the probe needs from a provider, in one shape.
 * Both providers run the SAME trial, grading, containment and auth code; only this table differs.
 * A third provider implements exactly these fields plus a HarnessV2 adapter of its own.
 */
import type { HarnessV2 } from "@ai-sdk/harness";
import { createClaudeCode } from "@ai-sdk/harness-claude-code";
import { createCodex } from "@ai-sdk/harness-codex";
import type { Step, ToolCall } from "./upstream.ts";

export type ProviderId = "claude-code" | "codex";

export type Provider = {
  id: ProviderId;
  /** The released adapter, constructed with default settings. */
  harness: () => HarnessV2<any>;
  /** Any id the adapter accepts; the scripted upstream ignores it. */
  model: string;
  /** Direct-mode env pointing the native CLI at the loopback upstream. */
  directEnv: (baseUrl: string, apiKey: string) => Record<string, string>;
  /** Env var holding a native login token document, and a synthetic one. */
  loginEnv: (token: { accessToken: string; refreshToken?: string; expiresAt?: number }) => Record<string, string>;
  /** The CLI's native shell tool. */
  shell: (command: string, workdir: string) => ToolCall;
  /** The CLI's native edit path, one model step per element. */
  edit: (o: { absPath: string; relPath: string; oldLine: string; newLine: string }) => ToolCall[][];
  /** Name the CLI gives an MCP tool. */
  mcpToolName: (server: string, tool: string) => string;
  /** Credential header the CLI sends (lowercase). */
  credentialHeader: string;
};

export const PROVIDERS: Record<ProviderId, Provider> = {
  "claude-code": {
    id: "claude-code",
    harness: () => createClaudeCode(),
    model: "claude-sonnet-4-5",
    directEnv: (baseUrl, apiKey) => ({ ANTHROPIC_API_KEY: apiKey, ANTHROPIC_BASE_URL: baseUrl }),
    loginEnv: (t) => ({ CLAUDE_CODE_OAUTH_JSON: JSON.stringify({ claudeAiOauth: t }) }),
    shell: (command) => ({ name: "Bash", input: { command, description: "mt#5486 scripted step" } }),
    // Claude Code's Edit refuses a file it has not Read in this conversation, so Read is its own step.
    edit: ({ absPath, oldLine, newLine }) => [
      [{ name: "Read", input: { file_path: absPath } }],
      [{ name: "Edit", input: { file_path: absPath, old_string: oldLine, new_string: newLine } }],
    ],
    mcpToolName: (server, tool) => `mcp__${server}__${tool}`,
    credentialHeader: "x-api-key",
  },
  codex: {
    id: "codex",
    harness: () => createCodex(),
    model: "gpt-5.2-codex",
    directEnv: (baseUrl, apiKey) => ({ OPENAI_API_KEY: apiKey, OPENAI_BASE_URL: `${baseUrl}/v1` }),
    loginEnv: (t) => ({
      CODEX_AUTH_JSON: JSON.stringify({
        auth_mode: "chatgpt",
        tokens: { access_token: t.accessToken, refresh_token: t.refreshToken, account_id: "acct-synthetic-mt5486" },
      }),
    }),
    shell: (command, workdir) => ({ name: "exec_command", input: { cmd: command, workdir } }),
    // Codex 0.172.0 under this adapter declares no apply_patch tool; its shell intercepts an
    // `apply_patch` heredoc and turns it into a native file change.
    edit: ({ relPath, oldLine, newLine }) => [
      [
        {
          name: "exec_command",
          input: {
            cmd: `apply_patch <<'PATCH'\n*** Begin Patch\n*** Update File: ${relPath}\n@@\n-${oldLine}\n+${newLine}\n*** End Patch\nPATCH`,
          },
        },
      ],
    ],
    mcpToolName: (server, tool) => `mcp__${server}__${tool}`,
    credentialHeader: "authorization",
  },
};

/** A scripted model: run the public tests, edit, rerun, then stop. Labelled SCRIPTED everywhere it is reported. */
export function fixScript(p: Provider, o: { testCommand: string; workdir: string; absPath: string; relPath: string; oldLine: string; newLine: string }): Step[] {
  return [
    { tools: [p.shell(o.testCommand, o.workdir)] },
    ...p.edit(o).map((tools) => ({ tools })),
    { tools: [p.shell(o.testCommand, o.workdir)] },
    { text: "Scripted model: edited and reran the public tests." },
  ];
}

/** A JWT-shaped synthetic token (unsigned) with the given expiry, for adapters that read `exp`. */
export function syntheticJwt(label: string, expSeconds: number): string {
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${b64({ alg: "none", typ: "JWT" })}.${b64({ sub: label, exp: expSeconds, note: "synthetic mt5486" })}.c3ludGhldGlj`;
}
