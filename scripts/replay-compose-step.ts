#!/usr/bin/env bun
// Replay of the composing step's rule on stored chats (mt#6182): how many closing
// messages of a period would have been due for `principal.compose`.
//
// Read-only. It prints counts and nothing else: no chat text, no chat ids.
//
//   bun scripts/replay-compose-step.ts --from 2026-12-21 --to 2026-12-22
//   bun scripts/replay-compose-step.ts --root ~/.claude/projects --from … --to …
//
// The days are local days, and a closing message is placed by its own timestamp.
// Worker transcripts (in `subagents/` folders) are not read.
//
// It differs from the hook in one way, on purpose: the hook starts a turn only when
// a prompt is submitted, while this also starts one at a message that was queued
// while the agent worked, because the stored chat does not say which of the two
// happened. Lines the harness wrote itself (`isMeta`) start no turn, unless their
// `turnOrigin` says a timer, another chat or a job started one.

import { readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { MIN_CALLS, isComposeCall, machineOriginOf } from "../.minsky/hooks/compose-step";
import { classifyPrompt, incoming, parseLines, textOf } from "../.minsky/hooks/inject-turn-starter";

export interface ReplayCounts {
  /** Closing messages in the period. */
  closing: number;
  /** Of those, in chats with a person (not `sdk-cli`). */
  withPerson: number;
  /** Of those, in turns Eugene started. */
  eugeneStarted: number;
  /** Of those, due: the first closing message of a turn with 15 or more tool calls. */
  caught: number;
  /** Eugene-started turns whose message is also stored with the origin `human`. */
  eugeneStartedOriginHuman: number;
  /** Due, and the message is also stored with the origin `human`. */
  caughtOriginHuman: number;
  /** Eugene-started, fewer than 15 tool calls. */
  under15: number;
  /** Eugene-started, 15 or more calls, but the turn already had a closing message. */
  laterClosing: number;
  /** Eugene-started, and the turn had already called the tool. */
  alreadyComposed: number;
  machineStarted: number;
  /** The starting message could not be placed, or the chat begins without one. */
  unplaced: number;
  /** Turns the prompt text places differently from the stored `origin`. */
  originDisagrees: number;
}

export const emptyCounts = (): ReplayCounts => ({
  closing: 0,
  withPerson: 0,
  eugeneStarted: 0,
  caught: 0,
  eugeneStartedOriginHuman: 0,
  caughtOriginHuman: 0,
  under15: 0,
  laterClosing: 0,
  alreadyComposed: 0,
  machineStarted: 0,
  unplaced: 0,
  originDisagrees: 0,
});

interface Turn {
  starter: ReturnType<typeof classifyPrompt>;
  originHuman: boolean;
  calls: Set<string>;
  composed: boolean;
  closings: number;
}

interface Block {
  type?: string;
  id?: string;
  name?: string;
  input?: Record<string, unknown>;
}

/** Add one chat's closing messages between `fromMs` (inclusive) and `toMs` (exclusive). */
export function tallyTranscript(
  raw: string,
  fromMs: number,
  toMs: number,
  counts: ReplayCounts
): void {
  const lines = parseLines(raw);
  const headless = lines.some((l) => (l as { entrypoint?: string }).entrypoint === "sdk-cli");
  const seenClosing = new Set<string>();
  let turn: Turn | null = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line || line.isSidechain === true) continue;
    const content = line.message?.content;
    const blocks = Array.isArray(content) ? (content as Array<Block | null>) : [];

    // A line the harness wrote itself (`isMeta`) is not a message from anybody, but a
    // timer's or another chat's prompt is stored as one and does start a turn.
    const meta = (line as { isMeta?: boolean }).isMeta === true;
    const machine = machineOriginOf(line) !== null;
    const message = meta && !machine ? null : incoming(line);
    if (message && !blocks.some((b) => b?.type === "tool_result")) {
      const starter = machine ? "machine" : classifyPrompt(message.text);
      const fromOrigin = message.origin === undefined ? null : message.origin === "human";
      if (starter !== "unknown" && fromOrigin !== null && fromOrigin !== (starter === "eugene")) {
        counts.originDisagrees++;
      }
      turn = {
        starter,
        originHuman: fromOrigin === true,
        calls: new Set(),
        composed: false,
        closings: 0,
      };
      continue;
    }
    if (line.type !== "assistant") continue;

    for (const block of blocks) {
      if (block?.type !== "tool_use" || !turn) continue;
      turn.calls.add(block.id ?? `${i}:${turn.calls.size}`);
      if (isComposeCall(block.name ?? "", block.input)) turn.composed = true;
    }

    const model = line.message?.model;
    if (line.message?.stop_reason !== "end_turn" || model === "<synthetic>") continue;
    if (!textOf(content).trim()) continue;
    const id = line.message.id ?? line.uuid ?? String(i);
    if (seenClosing.has(id)) continue;
    seenClosing.add(id);

    const first = turn ? turn.closings === 0 : false;
    if (turn) turn.closings++;
    const at = Date.parse(line.timestamp ?? "");
    if (!(at >= fromMs && at < toMs)) continue;

    counts.closing++;
    if (headless) continue;
    counts.withPerson++;
    if (!turn || turn.starter === "unknown") counts.unplaced++;
    else if (turn.starter === "machine") counts.machineStarted++;
    else {
      counts.eugeneStarted++;
      if (turn.originHuman) counts.eugeneStartedOriginHuman++;
      if (turn.calls.size < MIN_CALLS) counts.under15++;
      else if (!first) counts.laterClosing++;
      else if (turn.composed) counts.alreadyComposed++;
      else {
        counts.caught++;
        if (turn.originHuman) counts.caughtOriginHuman++;
      }
    }
  }
}

/** Local midnight of a `YYYY-MM-DD` day, plus `addDays`. */
function localDay(day: string, addDays: number): number {
  const [y, m, d] = day.split("-").map(Number);
  if (!y || !m || !d) throw new Error(`not a day (YYYY-MM-DD): ${day}`);
  return new Date(y, m - 1, d + addDays).getTime();
}

function argValue(name: string, fallback: string): string {
  const at = process.argv.indexOf(`--${name}`);
  return at >= 0 ? (process.argv[at + 1] ?? fallback) : fallback;
}

if (import.meta.main) {
  const from = argValue("from", "2026-12-21");
  const to = argValue("to", "2026-12-22");
  const root = argValue("root", join(homedir(), ".claude", "projects"));
  const fromMs = localDay(from, 0);
  const toMs = localDay(to, 1);

  const counts = emptyCounts();
  let chats = 0;
  let unreadable = 0;
  for (const project of readdirSync(root)) {
    let names: string[];
    try {
      names = readdirSync(join(root, project));
    } catch {
      // intentional-swallow: a plain file beside the project folders
      continue;
    }
    for (const name of names) {
      if (!name.endsWith(".jsonl")) continue;
      const path = join(root, project, name);
      try {
        // A chat last written before the period has no closing message in it.
        if (statSync(path).mtimeMs < fromMs) continue;
        tallyTranscript(readFileSync(path, "utf8"), fromMs, toMs, counts);
        chats++;
      } catch {
        // Counted and printed, so an unreadable chat is not taken for an empty one.
        unreadable++;
      }
    }
  }
  process.stdout.write(
    `${JSON.stringify({ from, to, minCalls: MIN_CALLS, chatsRead: chats, unreadable, ...counts }, null, 2)}\n`
  );
}
