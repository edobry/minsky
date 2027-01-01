#!/usr/bin/env bun
/**
 * Counts what saving Antigravity's chats would store, and stores nothing.
 *
 *   bun scripts/preview-antigravity-import.ts          for reading
 *   bun scripts/preview-antigravity-import.ts --json   for a program
 *
 * It runs the Cockpit's own pass (`src/cockpit/antigravity-capture.ts`) with a storage that only
 * counts, so it reads, translates, filters and marks each chat as the import would. A second pass
 * with the clock an hour ahead brings the chats that the first one puts off. It
 * opens no database but Antigravity's own, for reading, and prints no text of a chat: only
 * numbers, folder names and chat ids.
 */
import "reflect-metadata";
import { homedir, tmpdir } from "node:os";
import type { ConversationId } from "@minsky/domain/ids";
import { projectAntigravityConversation } from "@minsky/domain/transcripts/antigravity-ingest";
import { extractTurns } from "@minsky/domain/transcripts/turn-extractor";
import {
  AntigravityCapture,
  antigravityFiles,
  type AntigravityFiles,
  type ChatStorage,
} from "../src/cockpit/antigravity-capture";

interface Counts {
  chats: number;
  lines: number;
  turns: number;
  calls: number;
  /** Characters of prompts and answers, which is what search vectors are made from. */
  characters: number;
  prompts: { person: number; unknown: number };
}

const noCounts = (): Counts => ({
  ...{ chats: 0, lines: 0, turns: 0, calls: 0, characters: 0 },
  prompts: { person: 0, unknown: 0 },
});

export interface ImportPreview {
  /** Chats with a record on disk. */
  seen: number;
  total: Counts;
  /**
   * Counted in `total`, but stored ten minutes later: Antigravity's index or the proof of who wrote
   * a prompt is missing. Their prompts are unknown.
   */
  late: number;
  /** By the chat's folder. Folders below a temporary one count together. */
  folders: Record<string, Counts>;
  /** Passwords the filter takes out, by kind. */
  redactions: Record<string, number>;
  failed: { id: string; reason: string }[];
}

/** After this time the pass waits for nothing any more: ten minutes for facts, five for a retry. */
const LATER_MS = 60 * 60_000;

const TEMPORARY = ["/tmp", "/private/tmp", "/var/folders", "/private/var/folders", tmpdir()];

const isWithin = (root: string, path: string): boolean =>
  path === root || path.startsWith(root.endsWith("/") ? root : `${root}/`);

function folderName(cwd: string | undefined, home: string): string {
  if (!cwd) return "(none)";
  if (TEMPORARY.some((root) => isWithin(root, cwd))) return "(temporary folders)";
  if (cwd.includes("/minsky/sessions/")) return "(task workspaces)";
  return isWithin(home, cwd) ? `~${cwd.slice(home.length)}` : cwd;
}

/** How often the filter's marker stands in a text, by the kind of password. */
function markersIn(text: string): Map<string, number> {
  const found = new Map<string, number>();
  for (const [, kind = ""] of text.matchAll(/\[REDACTED:([\w.-]+):/g))
    found.set(kind, (found.get(kind) ?? 0) + 1);
  return found;
}

interface CountedChat {
  folder: string;
  counts: Counts;
  redactions: Map<string, number>;
}

function countChat(
  id: ConversationId,
  records: string[],
  typedByThePerson: ReadonlySet<string>,
  folder: string
): CountedChat {
  const lines = projectAntigravityConversation(id, records, typedByThePerson);
  const turns = extractTurns(lines);
  const origins = lines
    .filter((line) => line.type === "user")
    .map((line) => (line["origin"] as { kind: string }).kind);
  // A chat about the filter, or one that read a stored chat, holds markers of its own.
  const before = markersIn(records.join("\n"));
  const redactions = markersIn(JSON.stringify(lines));
  for (const [kind, count] of redactions)
    redactions.set(kind, Math.max(0, count - (before.get(kind) ?? 0)));
  return {
    folder,
    redactions,
    counts: {
      chats: 1,
      lines: lines.length,
      turns: turns.length,
      calls: turns.reduce((sum, turn) => sum + (turn.toolCalls?.length ?? 0), 0),
      characters: turns
        .flatMap((turn) => [turn.userText, turn.assistantText])
        .reduce((sum, text) => sum + (text?.length ?? 0), 0),
      prompts: {
        person: origins.filter((kind) => kind === "human").length,
        unknown: origins.filter((kind) => kind === "unknown").length,
      },
    },
  };
}

function add(sum: Counts, { prompts, ...counts }: Counts): void {
  for (const key of ["chats", "lines", "turns", "calls", "characters"] as const)
    sum[key] += counts[key];
  sum.prompts.person += prompts.person;
  sum.prompts.unknown += prompts.unknown;
}

export async function previewImport(
  files: AntigravityFiles,
  home: string,
  nowMs: number = Date.now()
): Promise<ImportPreview> {
  // By chat, because the second pass brings the rest of a chat whose last prompt was young.
  const counted = new Map<string, CountedChat>();
  const counting: ChatStorage = {
    storedDigests: async () => new Map(),
    async save(id, records, typedByThePerson, { cwd }) {
      const chat = countChat(id, records, typedByThePerson, folderName(cwd, home));
      counted.set(id, chat);
      return chat.counts.lines;
    },
  };
  let now = nowMs;
  const capture = new AntigravityCapture(files, () => now);
  const { waiting } = await capture.pass(counting);
  now += LATER_MS;
  const { seen, failed } = await capture.pass(counting);

  const preview: ImportPreview = {
    ...{ seen, late: waiting, failed },
    ...{ total: noCounts(), folders: {}, redactions: {} },
  };
  for (const { folder, counts, redactions } of counted.values()) {
    add(preview.total, counts);
    add((preview.folders[folder] ??= noCounts()), counts);
    for (const [kind, count] of redactions)
      if (count > 0) preview.redactions[kind] = (preview.redactions[kind] ?? 0) + count;
  }
  return preview;
}

if (import.meta.main) {
  const home = homedir();
  const preview = await previewImport(antigravityFiles(home), home);
  if (process.argv.includes("--json")) {
    console.log(JSON.stringify(preview, null, 2));
  } else {
    const row = ({ chats, lines, turns, calls, characters, prompts }: Counts) =>
      `${chats} chats, ${lines} lines, ${turns} turns, ${calls} tool calls, ` +
      `${Math.round(characters / 1000)} thousand characters, prompts: ${prompts.person} the ` +
      `person's, ${prompts.unknown} unknown`;
    console.log(`Found: ${preview.seen} chats`);
    console.log(`Would store: ${row(preview.total)}`);
    const folders = Object.entries(preview.folders).sort(([, a], [, b]) => b.chats - a.chats);
    for (const [folder, counts] of folders) console.log(`  ${folder}: ${row(counts)}`);
    console.log(`Stored ten minutes later, without folder or proof: ${preview.late}`);
    console.log(`Passwords taken out: ${JSON.stringify(preview.redactions)}`);
    console.log(`Could not be read: ${preview.failed.length}`);
    for (const { id, reason } of preview.failed) console.log(`  ${id}: ${reason}`);
    console.log("Nothing was stored.");
  }
}
