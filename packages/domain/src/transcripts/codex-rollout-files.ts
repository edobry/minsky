/**
 * Finds Codex rollout files on disk and reads their records.
 *
 * Codex stores chats under `$CODEX_HOME/sessions` and `archived_sessions`,
 * including dated `YYYY/MM/DD` folders. A continued chat has more than one
 * file; the filename timestamp orders them. Compressed `.jsonl.zst` files
 * are the same records after zstd.
 */
import { promises as fs, type Dirent } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { zstdDecompressSync } from "node:zlib";

import { parseRolloutName } from "../capacity/local-sources";
import { parseJsonlLine, readField } from "./transcript-line-fields";
import { readJsonlObjects } from "./jsonl-lines";
import type { CodexRolloutPart } from "./codex-rollout";
import { isCodexRollout } from "./codex-rollout";

const JSONL_EXT = ".jsonl";
const ZSTD_EXT = ".jsonl.zst";
const ROLLOUT_DIRS = ["sessions", "archived_sessions"] as const;

export interface CodexRolloutFile {
  path: string;
  timestamp: string;
  continuationId?: string;
}

export interface DiscoveredCodexConversation {
  conversationId: string;
  files: CodexRolloutFile[];
}

export function resolveCodexHome(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir()
): string {
  const configured = env.CODEX_HOME?.trim();
  return configured ? configured : join(home, ".codex");
}

function rolloutBasename(name: string): string | null {
  if (name.endsWith(ZSTD_EXT)) return name.slice(0, -4);
  if (name.endsWith(JSONL_EXT)) return name;
  return null;
}

async function walkRolloutFiles(dir: string, found: string[]): Promise<void> {
  let entries: Dirent[];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      await walkRolloutFiles(path, found);
      continue;
    }
    if (!entry.isFile()) continue;
    if (rolloutBasename(entry.name)) found.push(path);
  }
}

function compareFiles(a: CodexRolloutFile, b: CodexRolloutFile): number {
  if (a.timestamp !== b.timestamp) return a.timestamp < b.timestamp ? -1 : 1;
  const left = a.continuationId ?? "";
  const right = b.continuationId ?? "";
  if (left !== right) return left < right ? -1 : 1;
  return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
}

export async function discoverCodexConversations(
  codexHome: string = resolveCodexHome()
): Promise<DiscoveredCodexConversation[]> {
  const paths: string[] = [];
  for (const folder of ROLLOUT_DIRS) {
    await walkRolloutFiles(join(codexHome, folder), paths);
  }
  const grouped = new Map<string, CodexRolloutFile[]>();
  for (const path of paths) {
    const parsed = parseRolloutName(rolloutBasename(basename(path)) ?? "");
    if (!parsed) continue;
    const files = grouped.get(parsed.conversationId) ?? [];
    files.push({
      path,
      timestamp: parsed.timestamp,
      ...(parsed.continuationId ? { continuationId: parsed.continuationId } : {}),
    });
    grouped.set(parsed.conversationId, files);
  }
  return [...grouped.entries()]
    .map(([conversationId, files]) => ({
      conversationId,
      files: files.sort(compareFiles),
    }))
    .sort((a, b) => (a.conversationId < b.conversationId ? -1 : 1));
}

async function readZstdRecords(path: string): Promise<unknown[]> {
  const compressed = await fs.readFile(path);
  const text = new TextDecoder().decode(zstdDecompressSync(compressed));
  const records: unknown[] = [];
  for (const line of text.split("\n")) {
    const parsed = parseJsonlLine(line.trim());
    if (parsed) records.push(parsed);
  }
  return records;
}

async function readPlainRecords(path: string): Promise<unknown[]> {
  const records: unknown[] = [];
  for await (const record of readJsonlObjects(path, undefined, { throwOnOpenError: true })) {
    records.push(record);
  }
  return records;
}

export async function readCodexRolloutRecords(path: string): Promise<unknown[]> {
  return path.endsWith(ZSTD_EXT) ? readZstdRecords(path) : readPlainRecords(path);
}

export async function loadCodexConversationParts(
  conversation: DiscoveredCodexConversation
): Promise<CodexRolloutPart[]> {
  const parts: CodexRolloutPart[] = [];
  for (const file of conversation.files) {
    const records = await readCodexRolloutRecords(file.path);
    if (!isCodexRollout(records[0])) {
      throw new Error(`Missing Codex conversation identity in ${file.path}`);
    }
    const id = readField(readField(records[0], "payload"), "id");
    if (id !== conversation.conversationId) {
      throw new Error(`Conflicting Codex conversation identity in ${file.path}`);
    }
    parts.push({ records });
  }
  return parts;
}
