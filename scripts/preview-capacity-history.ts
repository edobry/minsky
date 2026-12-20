#!/usr/bin/env bun
/**
 * Dry-run preview of a historical capacity import (mt#5512).
 *
 * Reads ONLY the paths passed as flags — nothing is discovered automatically —
 * and prints one JSON report of counts, coverage, duplicates and exclusions.
 * Nothing is written anywhere: no cache, no database, no file. Account ids are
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
 *     [--claude-cost <claude-history-v6.report-memo.json>]
 *
 * Directories are walked for `*.jsonl`, without following symlinks, in sorted
 * order. Exit 0 = report printed; 2 = usage, bound or read error.
 * Operator reference: docs/conductor-history.md.
 */
import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import {
  createCodexHistoryPreview,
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
  "[--codex-archived <path>]... [--claude-cost <file>]";

class InputError extends Error {}

async function collectJsonl(root: string, out: string[]): Promise<void> {
  const info = await lstat(root);
  if (info.isSymbolicLink()) return;
  if (info.isFile()) {
    out.push(root);
  } else if (info.isDirectory()) {
    const entries = await readdir(root, { withFileTypes: true });
    for (const entry of entries) {
      const path = join(root, entry.name);
      if (entry.isDirectory()) await collectJsonl(path, out);
      else if (entry.isFile() && entry.name.endsWith(".jsonl")) out.push(path);
    }
  }
  if (out.length > MAX_CODEX_FILES) throw new InputError("too-many-files");
}

async function codexFiles(roots: readonly string[]): Promise<string[]> {
  const out: string[] = [];
  for (const root of roots) await collectJsonl(root, out);
  return [...new Set(out)].sort();
}

async function previewCodex(active: readonly string[], archived: readonly string[]) {
  const history = createCodexHistoryPreview();
  const groups: Array<[CodexOrigin, readonly string[]]> = [
    ["active", active],
    ["archived", archived],
  ];
  for (const [origin, roots] of groups) {
    for (const path of await codexFiles(roots)) {
      await history.addFile(origin, splitLines(Bun.file(path).stream(), MAX_LINE_CHARS));
    }
  }
  return history.report();
}

async function previewClaude(path: string) {
  const info = await lstat(path);
  if (!info.isFile()) throw new InputError("claude-not-a-regular-file");
  // The limit is enforced while reading, so a file that grows or is replaced
  // after the check above still cannot be buffered past it.
  const text = await readBoundedText(Bun.file(path).stream(), MAX_CLAUDE_BYTES);
  if (text === null) throw new InputError("claude-file-too-large");
  return previewClaudeCost(text);
}

async function main(): Promise<number> {
  let values;
  try {
    ({ values } = parseArgs({
      options: {
        "codex-active": { type: "string", multiple: true },
        "codex-archived": { type: "string", multiple: true },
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
    const codex = active.length + archived.length > 0 ? await previewCodex(active, archived) : null;
    const claude = claudePath === undefined ? null : await previewClaude(claudePath);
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
    const reason = error instanceof InputError ? error.message : "read-failed";
    console.log(JSON.stringify({ ok: false, reason }));
    return 2;
  }
}

process.exit(await main());
