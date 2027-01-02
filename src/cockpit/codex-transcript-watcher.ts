/**
 * Cockpit watcher for Codex rollout files (mt#7292).
 *
 * Watches `$CODEX_HOME/sessions` and `archived_sessions` the way the Claude
 * watcher watches `~/.claude/projects`. Existing files are seeded at their
 * current end so history already on disk is left for the sweep. A later append
 * reloads that conversation's parts and stores them with `ingestCodexConversation`.
 */
import { watch as fsWatch, type Dirent, type FSWatcher } from "node:fs";
import { promises as fsp } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { zstdDecompressSync } from "node:zlib";

import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";

import { log } from "@minsky/shared/logger";
import { getLoggableErrorSummary } from "@minsky/domain/errors/index";
import { isSqlCapable } from "@minsky/domain/persistence/types";
import { parseRolloutName } from "@minsky/domain/capacity/local-sources";
import { ingestCodexConversation } from "@minsky/domain/transcripts/codex-ingest";
import { isCodexRollout, type CodexRolloutPart } from "@minsky/domain/transcripts/codex-rollout";
import { parseJsonlLine, readField } from "@minsky/domain/transcripts/transcript-line-fields";
import { readJsonlObjects } from "@minsky/domain/transcripts/jsonl-lines";

const JSONL_EXT = ".jsonl";
const ZSTD_EXT = ".jsonl.zst";
const ROLLOUT_DIRS = ["sessions", "archived_sessions"] as const;
const DEFAULT_DEBOUNCE_MS = 400;

export type DbGetter = () => Promise<PostgresJsDatabase | null>;

export interface CodexTranscriptWatcherDeps {
  /** Codex home. Defaults to `$CODEX_HOME` or `~/.codex`. */
  codexHome?: string;
  debounceMs?: number;
  getDb?: DbGetter;
  /** Test seam: store one conversation's parts. */
  ingestConversation?: (parts: readonly CodexRolloutPart[]) => Promise<number>;
}

interface RolloutFile {
  path: string;
  timestamp: string;
  continuationId?: string;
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

function compareFiles(a: RolloutFile, b: RolloutFile): number {
  if (a.timestamp !== b.timestamp) return a.timestamp < b.timestamp ? -1 : 1;
  const left = a.continuationId ?? "";
  const right = b.continuationId ?? "";
  if (left !== right) return left < right ? -1 : 1;
  return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
}

async function walkRolloutFiles(dir: string, found: string[]): Promise<void> {
  let entries: Dirent[];
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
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

async function listConversationFiles(
  codexHome: string,
  conversationId: string
): Promise<RolloutFile[]> {
  const paths: string[] = [];
  for (const folder of ROLLOUT_DIRS) {
    await walkRolloutFiles(join(codexHome, folder), paths);
  }
  const files: RolloutFile[] = [];
  for (const path of paths) {
    const parsed = parseRolloutName(rolloutBasename(basename(path)) ?? "");
    if (!parsed || parsed.conversationId !== conversationId) continue;
    files.push({
      path,
      timestamp: parsed.timestamp,
      ...(parsed.continuationId ? { continuationId: parsed.continuationId } : {}),
    });
  }
  return files.sort(compareFiles);
}

async function readZstdRecords(path: string): Promise<unknown[]> {
  const compressed = await fsp.readFile(path);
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

async function loadParts(
  files: readonly RolloutFile[],
  conversationId: string
): Promise<CodexRolloutPart[]> {
  const parts: CodexRolloutPart[] = [];
  for (const file of files) {
    const records = file.path.endsWith(ZSTD_EXT)
      ? await readZstdRecords(file.path)
      : await readPlainRecords(file.path);
    if (!isCodexRollout(records[0])) {
      throw new Error(`Missing Codex conversation identity in ${file.path}`);
    }
    const id = readField(readField(records[0], "payload"), "id");
    if (id !== conversationId) {
      throw new Error(`Conflicting Codex conversation identity in ${file.path}`);
    }
    parts.push({ records });
  }
  return parts;
}

export class CodexTranscriptWatcher {
  readonly home: string;
  private readonly seen = new Map<string, number>();
  private readonly ingestConversation: (parts: readonly CodexRolloutPart[]) => Promise<number>;
  private readonly getDb: DbGetter;
  private stopped = false;
  private ready = false;

  constructor(deps: CodexTranscriptWatcherDeps = {}) {
    this.home = deps.codexHome ?? resolveCodexHome();
    this.getDb = deps.getDb ?? (() => defaultGetDb());
    this.ingestConversation = deps.ingestConversation ?? ((parts) => this.defaultIngest(parts));
  }

  stop(): void {
    this.stopped = true;
  }

  /** Record existing files at their current size. Does not ingest history. */
  async seedExisting(): Promise<number> {
    const paths: string[] = [];
    for (const folder of ROLLOUT_DIRS) {
      await walkRolloutFiles(join(this.home, folder), paths);
    }
    let count = 0;
    for (const path of paths) {
      try {
        const stat = await fsp.stat(path);
        if (!stat.isFile()) continue;
        this.seen.set(path, stat.size);
        count += 1;
      } catch {
        // intentional-swallow: a file that vanished during seed is not history to keep
      }
    }
    this.ready = true;
    return count;
  }

  async processFile(rolloutPath: string): Promise<number> {
    if (this.stopped) return 0;
    const parsed = parseRolloutName(rolloutBasename(basename(rolloutPath)) ?? "");
    if (!parsed) return 0;
    let size: number;
    try {
      size = (await fsp.stat(rolloutPath)).size;
    } catch {
      return 0;
    }
    const previous = this.seen.get(rolloutPath);
    if (!this.ready) {
      this.seen.set(rolloutPath, size);
      return 0;
    }
    if (previous !== undefined && size <= previous) return 0;
    const files = await listConversationFiles(this.home, parsed.conversationId);
    if (files.length === 0) return 0;
    const parts = await loadParts(files, parsed.conversationId);
    const ingested = await this.ingestConversation(parts);
    this.seen.set(rolloutPath, size);
    return ingested;
  }

  private async defaultIngest(parts: readonly CodexRolloutPart[]): Promise<number> {
    const db = await this.getDb();
    // sql-capability-message: defaultGetDb already logged describePersistenceUnavailability
    if (!db) {
      throw new Error("the database is not available");
    }
    const saved = await ingestCodexConversation(db, parts);
    return saved.appended;
  }
}

async function defaultGetDb(): Promise<PostgresJsDatabase | null> {
  try {
    const { getSharedPersistenceService } = await import("./shared-persistence");
    const svc = await getSharedPersistenceService();
    const provider = svc.getProvider();
    if (!isSqlCapable(provider)) {
      const { describePersistenceUnavailability } = await import(
        "@minsky/domain/persistence/unconfigured-provider"
      );
      log.warn("cockpit codex-transcript-watcher: DB unavailable", {
        message: describePersistenceUnavailability(provider),
      });
      return null;
    }
    return await provider.getDatabaseConnection();
  } catch (err) {
    log.warn("cockpit codex-transcript-watcher: DB acquisition failed", {
      error: getLoggableErrorSummary(err),
    });
    return null;
  }
}

/**
 * Start the Codex watcher. Fail-open: a missing home or a watch that cannot
 * start logs and returns a stop function.
 */
export function startCodexTranscriptWatcher(deps: CodexTranscriptWatcherDeps = {}): () => void {
  const core = new CodexTranscriptWatcher(deps);
  const debounceMs = deps.debounceMs ?? DEFAULT_DEBOUNCE_MS;
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  let stopped = false;

  const enqueue = (abs: string) => {
    if (stopped) return;
    const existing = timers.get(abs);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      timers.delete(abs);
      void core.processFile(abs).catch((err) =>
        log.warn("cockpit codex-transcript-watcher: processFile failed", {
          rolloutPath: abs,
          error: getLoggableErrorSummary(err),
        })
      );
    }, debounceMs);
    if (typeof timer === "object" && "unref" in timer) timer.unref();
    timers.set(abs, timer);
  };

  const watchers: FSWatcher[] = [];
  void core
    .seedExisting()
    .catch((err) =>
      log.warn("cockpit codex-transcript-watcher: seed failed", {
        error: getLoggableErrorSummary(err),
      })
    )
    .then(() => {
      if (stopped) return;
      for (const folder of ROLLOUT_DIRS) {
        const dir = join(core.home, folder);
        try {
          const watcher = fsWatch(dir, { recursive: true }, (_eventType, filename) => {
            if (!filename) return;
            const name = basename(filename);
            if (!rolloutBasename(name)) return;
            enqueue(join(dir, filename));
          });
          watcher.on("error", (err) =>
            log.warn("cockpit codex-transcript-watcher: watch error", {
              error: getLoggableErrorSummary(err),
            })
          );
          watchers.push(watcher);
        } catch (err) {
          log.warn("cockpit codex-transcript-watcher: failed to start watch (sweep backstops)", {
            dir,
            error: getLoggableErrorSummary(err),
          });
        }
      }
    });

  return () => {
    stopped = true;
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
    core.stop();
    for (const watcher of watchers) watcher.close();
  };
}
