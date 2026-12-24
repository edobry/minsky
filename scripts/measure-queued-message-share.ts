#!/usr/bin/env bun
/**
 * How many of the principal's messages the turns hold, without and with the
 * messages he typed while a chat was working (mt#5947).
 *
 * Reads chat files only, and prints numbers only: no text and no chat id. A
 * message counts as found when the user text of a turn by him holds it. "Before"
 * builds the turns from the `user` and `assistant` lines alone, as the ingest did;
 * "after" also from his queued messages.
 *
 *   bun scripts/measure-queued-message-share.ts                 # the 10 chats changed last
 *   bun scripts/measure-queued-message-share.ts --chats 25
 *   bun scripts/measure-queued-message-share.ts --dir <folder of project folders>
 *   bun scripts/measure-queued-message-share.ts --database-url <url>
 *
 * With `--database-url` it also reads the turns stored for the same chats (reading
 * only) and counts how many of the messages those hold.
 */
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { and, eq, inArray } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";

import type { ConversationId } from "@minsky/domain/ids";
import { agentTranscriptTurnsTable } from "@minsky/domain/storage/schemas/agent-transcript-turns-schema";
import { principalAuthoredText } from "@minsky/domain/transcripts/principal-authored-text";
import {
  belongsInTranscript,
  queuedPrincipalText,
} from "@minsky/domain/transcripts/queued-message";
import type { RawTurnLine } from "@minsky/domain/transcripts/transcript-source";
import {
  extractTurns,
  isSyntheticInterruptLine,
  normalizeContent,
} from "@minsky/domain/transcripts/turn-extractor";
import {
  OPERATOR_ORIGIN,
  classifyUserLineOrigin,
} from "@minsky/domain/transcripts/user-line-origin";

export interface ChatShare {
  /** Messages by him: typed as a prompt, or typed while the chat worked. */
  messages: number;
  typed: number;
  queued: number;
  foundBefore: number;
  foundAfter: number;
  /** Queued messages that a later prompt of his repeats word for word. */
  queuedAndTypedAgain: number;
  /** Queued messages that more than one turn holds afterwards. */
  inTwoTurnsAfter: number;
  /** Queued messages whose time no turn shows: joined to an earlier message of his. */
  queuedWithoutOwnTime: number;
}

const isTurnKind = (line: RawTurnLine): boolean =>
  line.type === "user" || line.type === "assistant";

/** What he typed as a prompt in a `user` line, without the app's text. "" when it holds none. */
function typedText(line: RawTurnLine): string {
  if (line.type !== "user" || classifyUserLineOrigin(line) !== OPERATOR_ORIGIN) return "";
  const blocks = normalizeContent(
    (line.message as Record<string, unknown> | undefined)?.["content"]
  );
  if (isSyntheticInterruptLine(blocks)) return "";
  const text = blocks.map((block) => (block.type === "text" ? (block.text ?? "") : "")).join("\n");
  return principalAuthoredText(text);
}

/** The texts by him that a list of turns holds. */
const heldBy = (userTexts: ReadonlyArray<string | null>): string[] =>
  userTexts.flatMap((text) => (text === null ? [] : [principalAuthoredText(text)]));

const countFound = (messages: string[], held: string[]): number =>
  messages.filter((message) => held.some((text) => text.includes(message))).length;

/** Counts for one chat, from the lines of its file in file order. */
export function measureChat(fileLines: RawTurnLine[]): ChatShare & { texts: string[] } {
  // A line counts at the first place that has its id, as in the ingest.
  const seen = new Set<string>();
  const lines = fileLines.filter((line) => {
    if (typeof line.uuid !== "string") return true;
    if (seen.has(line.uuid)) return false;
    seen.add(line.uuid);
    return true;
  });
  const typed = lines.map(typedText).filter(Boolean);
  const queued = lines.flatMap((line) => queuedPrincipalText(line) ?? []);
  const texts = [...typed, ...queued];

  const humanTexts = (kept: RawTurnLine[]): Array<string | null> =>
    extractTurns(kept)
      .filter((turn) => turn.userOrigin === OPERATOR_ORIGIN)
      .map((turn) => turn.userText);
  const before = heldBy(humanTexts(lines.filter(isTurnKind)));
  const after = heldBy(humanTexts(lines.filter(belongsInTranscript)));
  const starts = new Set(
    extractTurns(lines.filter(belongsInTranscript)).map((turn) => turn.startedAt?.getTime())
  );
  const queuedWithoutOwnTime = lines.filter(
    (line) => queuedPrincipalText(line) !== null && !starts.has(Date.parse(String(line.timestamp)))
  ).length;
  return {
    messages: texts.length,
    typed: typed.length,
    queued: queued.length,
    foundBefore: countFound(texts, before),
    foundAfter: countFound(texts, after),
    queuedAndTypedAgain: queued.filter((text) => typed.includes(text)).length,
    inTwoTurnsAfter: queued.filter((text) => after.filter((held) => held.includes(text)).length > 1)
      .length,
    queuedWithoutOwnTime,
    texts,
  };
}

async function readLines(path: string): Promise<RawTurnLine[]> {
  const lines: RawTurnLine[] = [];
  for (const raw of (await Bun.file(path).text()).split("\n")) {
    if (!raw.trim()) continue;
    try {
      const line: unknown = JSON.parse(raw);
      if (line !== null && typeof line === "object") lines.push(line as RawTurnLine);
    } catch {
      // intentional-swallow: a line cut off by a running chat is not a message
    }
  }
  return lines;
}

/** The chat files of a folder of project folders, newest first. Workers' files are left out. */
async function newestChatFiles(dir: string): Promise<string[]> {
  const files: Array<{ path: string; changed: number }> = [];
  for await (const name of new Bun.Glob("*/*.jsonl").scan({ cwd: dir })) {
    const path = join(dir, name);
    files.push({ path, changed: (await stat(path)).mtimeMs });
  }
  return files.sort((a, b) => b.changed - a.changed).map(({ path }) => path);
}

function argument(argv: string[], name: string): string | undefined {
  const at = argv.indexOf(name);
  return at === -1 ? undefined : argv[at + 1];
}

const share = (found: number, of: number): string =>
  of === 0 ? "n/a" : `${((100 * found) / of).toFixed(1)}%`;

async function main(argv: string[]): Promise<number> {
  const wanted = Number(argument(argv, "--chats") ?? 10);
  const dir = argument(argv, "--dir") ?? join(homedir(), ".claude", "projects");
  const url = argument(argv, "--database-url");

  const chats: Array<{ id: string } & ReturnType<typeof measureChat>> = [];
  for (const path of await newestChatFiles(dir)) {
    if (chats.length >= wanted) break;
    const measured = measureChat(await readLines(path));
    if (measured.messages > 0) chats.push({ id: basename(path, ".jsonl"), ...measured });
  }

  const total = { messages: 0, typed: 0, queued: 0, foundBefore: 0, foundAfter: 0 };
  let [typedAgain, inTwoTurns, withoutOwnTime] = [0, 0, 0];
  chats.forEach((chat, i) => {
    total.messages += chat.messages;
    total.typed += chat.typed;
    total.queued += chat.queued;
    total.foundBefore += chat.foundBefore;
    total.foundAfter += chat.foundAfter;
    typedAgain += chat.queuedAndTypedAgain;
    inTwoTurns += chat.inTwoTurnsAfter;
    withoutOwnTime += chat.queuedWithoutOwnTime;
    console.log(
      `chat ${i + 1}: ${chat.messages} messages (${chat.typed} typed, ${chat.queued} queued), ` +
        `found before ${chat.foundBefore}, after ${chat.foundAfter}`
    );
  });
  console.log(
    `${chats.length} chats: ${total.messages} messages by him ` +
      `(${total.typed} typed, ${total.queued} queued)`
  );
  console.log(
    `found before: ${total.foundBefore} (${share(total.foundBefore, total.messages)}), ` +
      `after: ${total.foundAfter} (${share(total.foundAfter, total.messages)})`
  );
  console.log(
    `queued and typed again word for word: ${typedAgain}; in two turns after: ${inTwoTurns}`
  );

  console.log(`queued messages whose own time no turn shows: ${withoutOwnTime}`);

  if (url) {
    const { hostname, port, pathname } = new URL(url);
    console.log(`Database (reading only): ${hostname}:${port || "5432"}${pathname}`);
    const client = postgres(url, { max: 1, onnotice: () => {} });
    try {
      const t = agentTranscriptTurnsTable;
      const rows = await drizzle(client)
        .select({ chat: t.agentSessionId, userText: t.userText })
        .from(t)
        .where(
          and(
            inArray(
              t.agentSessionId,
              chats.map(({ id }) => id as ConversationId)
            ),
            eq(t.userOrigin, OPERATOR_ORIGIN)
          )
        );
      const stored = chats.reduce((found, chat) => {
        const held = heldBy(rows.filter((row) => row.chat === chat.id).map((row) => row.userText));
        return found + countFound(chat.texts, held);
      }, 0);
      console.log(`found in the stored turns: ${stored} (${share(stored, total.messages)})`);
    } finally {
      await client.end({ timeout: 5 });
    }
  }
  return 0;
}

if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2));
}
