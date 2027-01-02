/**
 * Grok Build conversation identity writer (mt#7281).
 *
 * Baseline hook: node stdlib and same-directory imports only. The digest and
 * tool-name rules must match the shared Grok conversation-record consumer.
 */
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { ClaudeHookInput } from "./types";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface GrokHookFs {
  mkdir(dir: string): void;
  writeFile(file: string, data: string): void;
  rename(from: string, to: string): void;
}

const REAL_FS: GrokHookFs = {
  mkdir: (dir) => void fs.mkdirSync(dir, { recursive: true }),
  writeFile: (file, data) => fs.writeFileSync(file, data),
  rename: (from, to) => fs.renameSync(from, to),
};

function canonicalHookArgs(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalHookArgs).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined && item !== null)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalHookArgs(item)}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export function hookArgumentsDigest(args: unknown): string {
  const given = args !== null && typeof args === "object" ? (args as Record<string, unknown>) : {};
  const own = Object.fromEntries(Object.entries(given).filter(([key]) => key !== "callerActorId"));
  return createHash("sha256").update(canonicalHookArgs(own)).digest("hex").slice(0, 32);
}

export function registeredToolName(tool: string): string {
  const bare = tool.replace(/^mcp__minsky__/, "").replace(/^MCP:/, "");
  if (bare.includes(".")) return bare;
  return bare.replaceAll("_", ".").replace(".for.response", "-for-response");
}

export function grokBuildEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.MOLTEN_GLASS_SESSION_ID) return true;
  return Object.keys(env).some((key) => key.startsWith("MOLTEN_GLASS_"));
}

export function writeGrokHookIdentity(
  input: ClaudeHookInput | null,
  stateDir: string,
  env: NodeJS.ProcessEnv = process.env,
  io: GrokHookFs = REAL_FS
): void {
  if (!input || !grokBuildEnv(env)) return;
  const conversationId = input.session_id;
  if (typeof conversationId !== "string" || !UUID_RE.test(conversationId)) return;
  const record = JSON.stringify({
    conversationId: conversationId.toLowerCase(),
    at: Date.now(),
  });
  try {
    const tool =
      "tool_name" in input && typeof (input as { tool_name?: unknown }).tool_name === "string"
        ? (input as { tool_name: string }).tool_name
        : "";
    if (tool) {
      const rawArgs = (input as { tool_input?: unknown }).tool_input;
      const args = rawArgs && typeof rawArgs === "object" ? rawArgs : {};
      const digest = hookArgumentsDigest(args);
      const normalized = registeredToolName(tool);
      const dir = path.join(stateDir, "grok-conversation-records");
      io.mkdir(dir);
      const file = path.join(dir, `${normalized}.${digest}.${randomUUID()}`);
      io.writeFile(`${file}.tmp`, record);
      io.rename(`${file}.tmp`, `${file}.json`);
    }
    const joinKey = env.CURSOR_CONVERSATION_ID;
    if (typeof joinKey === "string" && UUID_RE.test(joinKey)) {
      const cliDir = path.join(stateDir, "grok-cli-conversation", "by-cursor");
      io.mkdir(cliDir);
      io.writeFile(path.join(cliDir, `${joinKey.toLowerCase()}.json`), record);
    }
  } catch {
    // intentional-swallow: identity recording is best-effort and must not fail the hook.
  }
}
