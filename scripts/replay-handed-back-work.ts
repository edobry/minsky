#!/usr/bin/env bun
// Replays the Stop check on work handed back to the person (mt#5635) over recorded chats.
//
// At every recorded stop it gives the check the chat up to that point and calls `run`, the
// function that runs live, with a record of holds in memory. It writes nothing.
//
// A recorded chat went on as it did: a hold cannot change what came next. Whether a hold helped
// is in the live log only, so the last lines count that log: how many holds there were, and how
// many of the messages after them still handed the work back.
//
// Reads the principal's transcripts. Stdout gets counts, times and kinds. --show adds the quoted
// phrases: private text, for the screen only.
//
//   bun scripts/replay-handed-back-work.ts --since 2026-12-22T00:00Z [--until <iso>] \
//     [--chat <id prefix>] [--list] [--show] [--project <folder under ~/.claude/projects>]

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { parseArgs } from "node:util";
import { codexChatLinesFromFile } from "../.minsky/hooks/codex-chat";
import { evaluationLogPath } from "../.minsky/hooks/dispatcher";
import { run, runCodexStop } from "../.minsky/hooks/handed-back-work-check";
import type { AfterHold, HoldStore, LastHold } from "../.minsky/hooks/handed-back-work-check";
import { isRealUserPrompt, parseTranscript, textFromContent } from "../.minsky/hooks/transcript";
import type { TranscriptLine } from "../.minsky/hooks/transcript";
import { queuedPrincipalText } from "../packages/domain/src/transcripts/queued-message";

type RawLine = TranscriptLine & { subtype?: string; entrypoint?: string };

export interface ReplayedStop {
  chat: string;
  at: string;
  outcome: string;
  /** `step`, `not-checked`, `not-settled`, or nothing. */
  kind?: string;
  reasons: string[];
  phrases: string[];
}

function memoryStore(): HoldStore {
  const holds = new Map<string, LastHold>();
  return {
    read: (chat) => holds.get(chat) ?? null,
    write: (chat, hold) => void holds.set(chat, hold),
  };
}

/** A prompt of any sender, or a message typed while the agent was working. */
const isPrompt = (line: RawLine): boolean =>
  isRealUserPrompt(line) || queuedPrincipalText(line) !== null;

/** The text that ended the turn: the last assistant text since the prompt and the previous stop. */
function closingTextBefore(lines: RawLine[], stop: number, previousStop: number): string {
  for (let index = stop - 1; index > previousStop; index--) {
    const line = lines[index];
    if (line && isPrompt(line)) return "";
    if (line?.type !== "assistant") continue;
    const text = textFromContent(line.message?.content).join("\n").trim();
    if (text) return text;
  }
  return "";
}

/**
 * Every recorded stop of one chat in the range, as the check would have decided it. Stops before
 * the range are decided too: a hold just before it counts for the rest of that stretch.
 */
export function replayChat(
  chat: string,
  lines: RawLine[],
  range: { since: number; until: number }
): ReplayedStop[] {
  const store = memoryStore();
  const stops: ReplayedStop[] = [];
  let previousStop = -1;
  lines.forEach((line, index) => {
    if (line.type !== "system" || line.subtype !== "stop_hook_summary") return;
    const at = Date.parse(line.timestamp ?? "");
    const text = closingTextBefore(lines, index, previousStop);
    previousStop = index;
    if (!(at < range.until)) return;
    run(
      {
        session_id: chat,
        transcript_path: "",
        cwd: "",
        hook_event_name: "Stop",
        last_assistant_message: text,
      },
      { transcriptLines: lines.slice(0, index) },
      {
        store,
        holdEnabled: true,
        entrypoint: line.entrypoint,
        nowMs: at,
        logEvaluation: (record) => {
          if (at < range.since) return;
          const matches = record["matches"] as Array<{ family: string; phrase: string }>;
          stops.push({
            chat,
            at: new Date(at).toISOString(),
            outcome: String(record["outcome"]),
            reasons: record["suppressionReasons"] as string[],
            phrases: matches.map((match) => match.phrase),
            ...(matches[0] ? { kind: matches[0].family } : {}),
          });
        },
      }
    );
  });
  return stops;
}

/** A Codex closing message: an assistant line that ended the turn. */
function isCodexClosing(line: TranscriptLine): boolean {
  if (line.type !== "assistant") return false;
  const reason = (line.message as { stop_reason?: string } | undefined)?.stop_reason;
  return reason === "end_turn";
}

/**
 * Every Codex closing message of one chat in the range, as Stop would have decided it.
 * Holds before the range still count for the rest of that stretch.
 */
export function replayCodexChat(
  chat: string,
  lines: TranscriptLine[],
  range: { since: number; until: number }
): ReplayedStop[] {
  const store = memoryStore();
  const stops: ReplayedStop[] = [];
  lines.forEach((line, index) => {
    if (!isCodexClosing(line)) return;
    const at = Date.parse(line.timestamp ?? "");
    if (!Number.isFinite(at) || !(at < range.until)) return;
    const slice = lines.slice(0, index + 1);
    runCodexStop(
      {
        session_id: chat,
        transcript_path: "",
        cwd: "",
        hook_event_name: "Stop",
        stop_hook_active: false,
      },
      {
        store,
        holdEnabled: true,
        nowMs: at,
        transcriptLines: slice,
        readFile: () => {
          throw new Error("replay supplies the chat lines");
        },
        logEvaluation: (record) => {
          if (at < range.since) return;
          const matches = (record["matches"] as Array<{ family: string; phrase: string }>) ?? [];
          stops.push({
            chat,
            at: new Date(at).toISOString(),
            outcome: String(record["outcome"]),
            reasons: (record["suppressionReasons"] as string[]) ?? [],
            phrases: matches.map((match) => match.phrase),
            ...(matches[0] ? { kind: matches[0].family } : {}),
          });
        },
      }
    );
  });
  return stops;
}

function walkJsonl(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const found: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    const stat = statSync(path);
    if (stat.isDirectory()) found.push(...walkJsonl(path));
    else if (name.endsWith(".jsonl")) found.push(path);
  }
  return found;
}

export interface LiveCounts {
  holds: number;
  /** Closing messages that followed a hold. */
  followedUp: number;
  /** Those of them that still handed the work back. */
  still: number;
  /** Those that came only after the person had typed again. */
  typedSince: number;
  /** Lines that are no record, for example one cut off by an interrupted write. */
  unreadable: number;
}

/** The log with a line for every closing message. The calibration log is only a part of it. */
export const liveLogPath = (): string =>
  evaluationLogPath("handed-back-work", { fallbackCwd: process.cwd() });

/** What the live log says about the holds given so far. */
export function countLiveLog(content: string): LiveCounts {
  const counts: LiveCounts = { holds: 0, followedUp: 0, still: 0, typedSince: 0, unreadable: 0 };
  for (const line of content.split("\n").filter(Boolean)) {
    let record: { held?: boolean; afterHold?: Partial<AfterHold> } | null;
    try {
      record = JSON.parse(line);
    } catch {
      // intentional-swallow: counted, and printed with the totals
      record = null;
    }
    if (record === null || typeof record !== "object") {
      counts.unreadable++;
      continue;
    }
    if (record.held === true) counts.holds++;
    if (!record.afterHold) continue;
    counts.followedUp++;
    if (record.afterHold.still === true) counts.still++;
    if (record.afterHold.typedSince === true) counts.typedSince++;
  }
  return counts;
}

function main(): void {
  const { values } = parseArgs({
    options: {
      since: { type: "string" },
      until: { type: "string" },
      chat: { type: "string", default: "" },
      list: { type: "boolean", default: false },
      show: { type: "boolean", default: false },
      project: { type: "string", default: process.cwd().replace(/[^A-Za-z0-9]/g, "-") },
    },
  });
  if (!values.since) {
    console.error(
      "usage: --since <iso> [--until <iso>] [--chat <prefix>] [--list] [--show] [--project <folder>]"
    );
    process.exit(2);
  }
  const range = {
    since: Date.parse(values.since),
    until: values.until ? Date.parse(values.until) : Infinity,
  };
  const dir = join(homedir(), ".claude", "projects", values.project);
  const stops: ReplayedStop[] = [];
  for (const file of readdirSync(dir)) {
    if (!file.endsWith(".jsonl") || !file.startsWith(values.chat)) continue;
    const path = join(dir, file);
    if (statSync(path).mtimeMs < range.since) continue;
    stops.push(...replayChat(basename(file, ".jsonl"), parseTranscript(path) as RawLine[], range));
  }
  stops.sort((a, b) => a.at.localeCompare(b.at));

  if (values.list || values.show) {
    for (const stop of stops.filter((one) => one.kind)) {
      const why = stop.reasons.length > 0 ? ` (${stop.reasons.join(", ")})` : "";
      console.log(`${stop.at}\t${stop.chat.slice(0, 8)}\t${stop.outcome}${why}\t${stop.kind}`);
      if (values.show) for (const phrase of stop.phrases) console.log(`\t\t${phrase}`);
    }
  }
  const tally = new Map<string, number>();
  for (const { outcome, reasons, kind } of stops) {
    const key = [outcome, outcome === "passed" ? reasons.join(", ") : kind].filter(Boolean);
    tally.set(key.join("\t"), (tally.get(key.join("\t")) ?? 0) + 1);
  }
  console.log(`${stops.length}\tstops looked at`);
  console.log(`${new Set(stops.map((stop) => stop.chat)).size}\tchats`);
  for (const [key, count] of [...tally].sort()) console.log(`${count}\t${key}`);

  const codexHome = process.env["CODEX_HOME"]?.trim() || join(homedir(), ".codex");
  const codexStops: ReplayedStop[] = [];
  for (const path of walkJsonl(join(codexHome, "sessions"))) {
    const chat = basename(path, ".jsonl");
    if (values.chat && !chat.startsWith(values.chat) && !basename(path).startsWith(values.chat)) {
      continue;
    }
    if (statSync(path).mtimeMs < range.since) continue;
    try {
      const lines = codexChatLinesFromFile(path);
      codexStops.push(...replayCodexChat(chat, lines, range));
    } catch {
      // intentional-swallow: a chat that cannot be read is counted as unread below
      console.log(`unread\t${chat.slice(0, 8)}`);
    }
  }
  const codexTally = new Map<string, number>();
  for (const { outcome, reasons, kind } of codexStops) {
    const key = [outcome, outcome === "passed" ? reasons.join(", ") : kind].filter(Boolean);
    codexTally.set(key.join("\t"), (codexTally.get(key.join("\t")) ?? 0) + 1);
  }
  console.log(`${codexStops.length}\tCodex closing messages looked at`);
  console.log(`${new Set(codexStops.map((stop) => stop.chat)).size}\tCodex chats`);
  for (const [key, count] of [...codexTally].sort()) console.log(`${count}\tCodex\t${key}`);

  const log = liveLogPath();
  if (existsSync(log)) {
    const live = countLiveLog(readFileSync(log, "utf8"));
    console.log(`${live.holds}\tholds in the live log`);
    console.log(`${live.followedUp}\tclosing messages after a hold`);
    console.log(`${live.still}\tof those still handed the work back`);
    console.log(`${live.typedSince}\tof those came only after the person had typed again`);
    if (live.unreadable > 0)
      console.log(`${live.unreadable}\tlines could not be read: a part only`);
  } else {
    console.log("no live log yet");
  }
}

if (import.meta.main) main();
