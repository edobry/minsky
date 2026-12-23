/**
 * The per-provider table (mt#5496, same shape as ../vercel/providers.ts from mt#5486, copied so this study
 * has no runtime dependency on another). Both providers run the SAME task trial, grading, routing and
 * cleanup code; only this record differs. A third CLI needs a HarnessV2 adapter plus one entry here.
 */
import type { HarnessV2 } from "@ai-sdk/harness";
import { createClaudeCode } from "@ai-sdk/harness-claude-code";
import { createCodex } from "@ai-sdk/harness-codex";
import type { Step, ToolCall } from "./upstream.ts";

export type ProviderId = "claude-code" | "codex";

export type Provider = {
  id: ProviderId;
  harness: () => HarnessV2<any>;
  model: string;
  directEnv: (baseUrl: string, apiKey: string) => Record<string, string>;
  loginEnv: (token: { accessToken: string; refreshToken?: string; expiresAt?: number }) => Record<string, string>;
  shell: (command: string, workdir: string) => ToolCall;
  edit: (o: { absPath: string; relPath: string; oldLine: string; newLine: string }) => ToolCall[][];
  credentialHeader: string;
  /** The vendor host its subscription (login) mode is pinned to. */
  loginHost: string;
  /** Model API path suffix the scripted upstream answers. */
  apiPath: string;
};

export const PROVIDERS: Record<ProviderId, Provider> = {
  "claude-code": {
    id: "claude-code",
    harness: () => createClaudeCode(),
    model: "claude-sonnet-4-5",
    directEnv: (baseUrl, apiKey) => ({ ANTHROPIC_API_KEY: apiKey, ANTHROPIC_BASE_URL: baseUrl }),
    loginEnv: (t) => ({ CLAUDE_CODE_OAUTH_JSON: JSON.stringify({ claudeAiOauth: t }) }),
    shell: (command) => ({ name: "Bash", input: { command, description: "mt#5496 scripted step" } }),
    // Claude Code's Edit refuses a file it has not Read in this conversation, so Read is its own step.
    edit: ({ absPath, oldLine, newLine }) => [
      [{ name: "Read", input: { file_path: absPath } }],
      [{ name: "Edit", input: { file_path: absPath, old_string: oldLine, new_string: newLine } }],
    ],
    credentialHeader: "x-api-key",
    loginHost: "api.anthropic.com",
    apiPath: "/v1/messages",
  },
  codex: {
    id: "codex",
    harness: () => createCodex(),
    model: "gpt-5.2-codex",
    directEnv: (baseUrl, apiKey) => ({ OPENAI_API_KEY: apiKey, OPENAI_BASE_URL: `${baseUrl}/v1` }),
    loginEnv: (t) => ({
      CODEX_AUTH_JSON: JSON.stringify({
        auth_mode: "chatgpt",
        tokens: { access_token: t.accessToken, refresh_token: t.refreshToken, account_id: "acct-synthetic-mt5496" },
      }),
    }),
    shell: (command, workdir) => ({ name: "exec_command", input: { cmd: command, workdir } }),
    // Codex under this adapter declares no apply_patch tool; its shell turns an `apply_patch` heredoc into a
    // native file change (measured by mt#5486 on macOS, re-measured here on Linux).
    edit: ({ relPath, oldLine, newLine }) => [
      [{ name: "exec_command", input: { cmd: `apply_patch <<'PATCH'\n*** Begin Patch\n*** Update File: ${relPath}\n@@\n-${oldLine}\n+${newLine}\n*** End Patch\nPATCH` } }],
    ],
    credentialHeader: "authorization",
    loginHost: "chatgpt.com",
    apiPath: "/v1/responses",
  },
};

/** The marker the scripted edit appends. Its presence in a patch identifies a scripted edit, never a solve. */
export const EDIT_MARKER = "<!-- mt5496 scripted native edit; not a task solution -->";

/**
 * The scripted model for a REAL task: inspect the public repository, make one native edit to README.md
 * (chosen without reading the task, so it cannot be a solve), then show the diff. Labelled SCRIPTED wherever
 * it is reported, and graded expecting reward 0.
 */
export function taskScript(p: Provider, o: { workdir: string; absPath: string; relPath: string; oldLine: string; newLine: string }): Step[] {
  return [
    { tools: [p.shell("git status --short | head -5; git log --oneline -1; ls | head -8", o.workdir)] },
    ...p.edit(o).map((tools) => ({ tools })),
    { tools: [p.shell("git diff --stat", o.workdir)] },
    { text: "Scripted model: inspected the repository, made one native edit, showed the diff. Not a solution." },
  ];
}

/** A JWT-shaped synthetic token (unsigned) with the given expiry, for adapters that read `exp`. */
export function syntheticJwt(label: string, expSeconds: number): string {
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${b64({ alg: "none", typ: "JWT" })}.${b64({ sub: label, exp: expSeconds, note: "synthetic mt5496" })}.c3ludGhldGlj`;
}
