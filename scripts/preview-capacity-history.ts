#!/usr/bin/env bun
/**
 * Preview or explicitly import local capacity history.
 *
 * Reads ONLY the paths passed as flags — nothing is discovered automatically —
 * and prints one JSON report of counts, coverage, duplicates and exclusions.
 * Only --import-local writes to Postgres. Account ids are
 * held in memory to dedupe and detect conflicts and are never printed; neither
 * are paths, transcript content or credentials. Error output is fixed codes.
 *
 * Codex receipt times are reported as unavailable: the adapter is given a
 * synthetic receipt equal to each event's own timestamp solely so it can
 * validate the event (see `history-preview.ts`).
 *
 * Usage:
 *   bun scripts/preview-capacity-history.ts \
 *     [--codex-active <dir|file>]... [--codex-archived <dir|file>]... \
 *     [--import-local] [--claude-cost <claude-history-v6.report-memo.json>]
 *
 * Directories are walked for `*.jsonl`, without following symlinks, in sorted
 * order. Exit 0 = report printed; 2 = usage, bound or read error.
 * Operator reference: docs/conductor-history.md.
 */
import type { ClaudeConsumption } from "../packages/domain/src/capacity/history-store";
import { importHistory } from "../packages/domain/src/capacity/history-import";
import { lstat, opendir } from "node:fs/promises";
import { parseArgs } from "node:util";
import {
  FileBudgetExceeded,
  TraversalLimitExceeded,
  collectJsonlFiles,
  createCodexHistoryPreview,
  type EntryKind,
  type FileTree,
  previewClaudeCost,
  readBoundedText,
  splitLines,
  type CodexOrigin,
} from "../packages/domain/src/capacity/history-preview";

const MAX_CODEX_FILES = 100_000;
const MAX_LINE_CHARS = 4 * 1024 * 1024;
const MAX_CLAUDE_BYTES = 64 * 1024 * 1024;
const USAGE =
  "usage: bun scripts/preview-capacity-history.ts [--codex-active <path>]... " +
  "[--codex-archived <path>]... [--claude-cost <file>] [--import-local]";

class InputError extends Error {}

const kindOf = (entry: {
  isSymbolicLink(): boolean;
  isFile(): boolean;
  isDirectory(): boolean;
}): EntryKind =>
  entry.isSymbolicLink()
    ? "other"
    : entry.isFile()
      ? "file"
      : entry.isDirectory()
        ? "directory"
        : "other";

/** Local filesystem, read incrementally: `opendir` yields one entry at a time. */
const localTree: FileTree = {
  kind: async (path) => kindOf(await lstat(path)),
  async *entries(dir) {
    for await (const entry of await opendir(dir)) yield { name: entry.name, kind: kindOf(entry) };
  },
};

async function previewCodex(active: readonly string[], archived: readonly string[]) {
  // One budget for both origins, charged before each file is retained.
  const budget = { remaining: MAX_CODEX_FILES };
  const groups: Array<[CodexOrigin, readonly string[]]> = [
    ["active", await collectJsonlFiles(active, budget, localTree)],
    ["archived", await collectJsonlFiles(archived, budget, localTree)],
  ];
  const history = createCodexHistoryPreview();
  for (const [origin, paths] of groups) {
    for (const path of paths) {
      await history.addFile(origin, splitLines(Bun.file(path).stream(), MAX_LINE_CHARS));
    }
  }
  return history;
}

async function previewClaude(path: string, rows?: ClaudeConsumption[]) {
  const info = await lstat(path);
  if (!info.isFile()) throw new InputError("claude-not-a-regular-file");
  // The limit is enforced while reading, so a file that grows or is replaced
  // after the check above still cannot be buffered past it.
  const text = await readBoundedText(Bun.file(path).stream(), MAX_CLAUDE_BYTES);
  if (text === null) throw new InputError("claude-file-too-large");
  return previewClaudeCost(text, rows);
}

async function main(): Promise<number> {
  let values;
  try {
    ({ values } = parseArgs({
      options: {
        "codex-active": { type: "string", multiple: true },
        "codex-archived": { type: "string", multiple: true },
        "import-local": { type: "boolean" },
        "claude-cost": { type: "string" },
      },
      strict: true,
    }));
  } catch {
    // intentional-swallow: the parser message can quote arguments, which may be paths.
    console.error(USAGE);
    return 2;
  }
  const active = values["codex-active"] ?? [];
  const archived = values["codex-archived"] ?? [];
  const claudePath = values["claude-cost"];
  if (active.length === 0 && archived.length === 0 && claudePath === undefined) {
    console.error(USAGE);
    return 2;
  }

  try {
    const history =
      active.length + archived.length > 0 ? await previewCodex(active, archived) : null;
    const codex = history?.report() ?? null;
    const rows: ClaudeConsumption[] = [];
    const write = values["import-local"];
    const claude =
      claudePath === undefined ? null : await previewClaude(claudePath, write ? rows : undefined);
    if (write) {
      if (codex?.excludedOverLimit || codex?.records.oversized)
        throw new InputError("partial-preview");
      if (claude?.kind === "rejected") throw new InputError(claude.reason);
      try {
        // This one-shot process emits only its own JSON. The shared configuration
        // loader can log raw paths on both success and failure.
        const { log, setProcessRole } = await import("@minsky/shared/logger");
        setProcessRole("one-shot-command");
        log._internal.programLogger.silent = true;
        log._internal.agentLogger.silent = true;
        const { withLocalHistoryStore } = await import(
          "../packages/domain/src/capacity/local-history-store"
        );
        const key = history
          ? await (await import("../packages/domain/src/capacity/live")).readCapacityKey()
          : null;
        const writes = await withLocalHistoryStore((store) =>
          importHistory(history, rows, key, store)
        );
        console.log(
          JSON.stringify(
            { mode: "import-local", persisted: true, codex, claudeConsumption: claude, writes },
            null,
            2
          )
        );
        return 0;
      } catch {
        // intentional-swallow: database and key failures may include paths or credentials.
        throw new InputError("import-failed");
      }
    }
    const report = {
      mode: "dry-run",
      persisted: false,
      codex,
      claudeConsumption: claude,
    };
    console.log(JSON.stringify(report, null, 2));
    return 0;
  } catch (error) {
    // intentional-swallow: fs errors quote paths, so only a fixed code is printed.
    const fixedCode =
      error instanceof InputError ||
      error instanceof FileBudgetExceeded ||
      error instanceof TraversalLimitExceeded;
    const reason = fixedCode ? error.message : "read-failed";
    console.log(JSON.stringify({ ok: false, reason }));
    return 2;
  }
}

process.exit(await main());
