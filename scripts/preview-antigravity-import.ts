#!/usr/bin/env bun
/**
 * Counts what saving Antigravity's chats would store, and stores nothing.
 *
 *   bun scripts/preview-antigravity-import.ts          for reading
 *   bun scripts/preview-antigravity-import.ts --json   for a program
 *
 * It runs the Cockpit's own pass (`src/cockpit/antigravity-capture.ts`) with a storage that only
 * counts, so it reads, translates, filters and marks each chat exactly as the import would. It
 * opens no database but Antigravity's own, for reading, and prints no text of a chat: only
 * numbers, folder names and chat ids.
 */
import "reflect-metadata";
import { homedir, tmpdir } from "node:os";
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
  total: Counts;
  /** By the chat's folder. Folders below the temporary one count together. */
  folders: Record<string, Counts>;
  /** Passwords the filter takes out, by kind. */
  redactions: Record<string, number>;
  failed: { id: string; reason: string }[];
}

const TEMPORARY = "(temporary folders)";
const WORKSPACES = "(task workspaces)";

function folderName(cwd: string | undefined, home: string): string {
  if (!cwd) return "(none)";
  if ([tmpdir(), "/tmp", "/private/", "/var/folders"].some((root) => cwd.startsWith(root)))
    return TEMPORARY;
  if (cwd.includes("/minsky/sessions/")) return WORKSPACES;
  return cwd.startsWith(home) ? `~${cwd.slice(home.length)}` : cwd;
}

export async function previewImport(files: AntigravityFiles, home: string): Promise<ImportPreview> {
  const preview: ImportPreview = { total: noCounts(), folders: {}, redactions: {}, failed: [] };
  const counting: ChatStorage = {
    storedDigests: async () => new Map(),
    async save(id, records, typedByThePerson, { cwd }) {
      const lines = projectAntigravityConversation(id, records, typedByThePerson);
      const turns = extractTurns(lines);
      const folder = folderName(cwd, home);
      const origins = lines
        .filter((line) => line.type === "user")
        .map((line) => (line["origin"] as { kind: string }).kind);
      const calls = turns.reduce((sum, turn) => sum + (turn.toolCalls?.length ?? 0), 0);
      const texts = turns.flatMap((turn) => [turn.userText, turn.assistantText]);
      for (const counts of [preview.total, (preview.folders[folder] ??= noCounts())]) {
        counts.chats++;
        counts.lines += lines.length;
        counts.turns += turns.length;
        counts.calls += calls;
        counts.characters += texts.reduce((sum, text) => sum + (text?.length ?? 0), 0);
        counts.prompts.person += origins.filter((kind) => kind === "human").length;
        counts.prompts.unknown += origins.filter((kind) => kind === "unknown").length;
      }
      for (const [, kind = ""] of JSON.stringify(lines).matchAll(/\[REDACTED:([\w.-]+):/g)) {
        preview.redactions[kind] = (preview.redactions[kind] ?? 0) + 1;
      }
      return lines.length;
    },
  };
  const { failed } = await new AntigravityCapture(files).pass(counting);
  return { ...preview, failed };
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
    console.log(`Would store: ${row(preview.total)}`);
    const folders = Object.entries(preview.folders).sort(([, a], [, b]) => b.chats - a.chats);
    for (const [folder, counts] of folders) console.log(`  ${folder}: ${row(counts)}`);
    console.log(`Passwords taken out: ${JSON.stringify(preview.redactions)}`);
    console.log(`Chats that would fail: ${preview.failed.length}`);
    for (const { id, reason } of preview.failed) console.log(`  ${id}: ${reason}`);
    console.log("Nothing was stored.");
  }
}
