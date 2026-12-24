#!/usr/bin/env bun
// Replays the Stop check for open asks without a wait (mt#6323) over recorded chats.
//
// For every recorded stop in a time range it rebuilds what the check would have seen: the
// transcript up to the stop, the background commands running then, and the asks of that chat
// that were open then. It then calls `decideUnwaitedAsks`, the function that runs live.
//
// Approximate in three ways. What was running is rebuilt from the transcript (`Running` of
// the sibling replay). An ask counts as open from `suspended_at` until `responded_at` or
// `closed_at`; one that ended another way without either time is left out. A receipt counts as
// usable when the transcript up to the stop shows its command; edits are not replayed.
//
// In a live chat the first hold starts the wait, so later stops are silent. The replay cannot
// start a wait, so it holds the same asks until the limit and names the same five each time;
// it also reports how many asks a hold covered at least once, which is the nearer figure.
//
// Reads the principal's transcripts and the ask table. Stdout gets counts only. The lines
// written to --out hold ask ids and chat ids, no titles and no message text: keep that file
// out of the repository all the same.
//
//   bun scripts/replay-unwaited-ask-check.ts --since 2026-12-20T00:00:00Z \
//     --until 2026-12-25T00:00:00Z --out <file outside the repository> [--ask ask#N]

import { appendFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { parseArgs } from "node:util";
import { ensureHookDomainBootstrap } from "../.minsky/hooks/domain-bootstrap";
import { parseTranscript, type TranscriptLine } from "../.minsky/hooks/transcript";
import { readTurn } from "../.minsky/hooks/turn-end-own-work-check";
import {
  decideUnwaitedAsks,
  type AskRow,
  type HoldRecord,
  type UnwaitedAskRequest,
} from "../.minsky/hooks/turn-end-unwaited-ask-check";
import type { SqlCapablePersistenceProvider } from "../packages/domain/src/persistence/types";
import { Running } from "./replay-own-work-check";

type Row = Record<string, unknown>;
type RawLine = TranscriptLine & {
  subtype?: string;
  entrypoint?: string;
  attachment?: { type?: string; prompt?: unknown };
};

const ms = (value: unknown): number =>
  value instanceof Date ? value.getTime() : value ? Date.parse(String(value)) : NaN;
const text = (value: unknown): string => (typeof value === "string" ? value : "");

/** The asks filed since `sinceMs`, with the times that say when each was open. */
export async function loadAsks(sinceMs: number): Promise<Row[]> {
  const boot = await ensureHookDomainBootstrap();
  if (!boot.ok) throw new Error(`domain bootstrap failed: ${boot.error}`);
  const { resolvePersistenceProviderOrError } = await import(
    "../packages/domain/src/persistence/factory"
  );
  const { sql } = await import("drizzle-orm");
  const resolved = await resolvePersistenceProviderOrError();
  if (!resolved.ok) throw new Error(`no database: ${resolved.errorClass}`);
  const { provider } = resolved;
  if (!provider.capabilities.sql) throw new Error("the configured database is not SQL");
  const db = (await (provider as SqlCapablePersistenceProvider).getDatabaseConnection()) as {
    execute(query: unknown): Promise<unknown>;
  } | null;
  if (!db) throw new Error("no database connection");
  // One read for the whole range. Asks filed up to 30 days before it can still be open in it.
  const rows = await db.execute(sql`
    select id::text as id, short_id, kind, state, routing_target, filed_by_agent_id,
      created_at, suspended_at, responded_at, closed_at
    from asks
    where routing_target = 'operator' and filed_by_agent_id is not null
      and created_at >= ${new Date(sinceMs - 30 * 24 * 60 * 60_000).toISOString()}
  `);
  return Array.isArray(rows) ? (rows as Row[]) : [];
}

/** The asks of one chat as the lookup would have returned them at `at`. */
export function asksAt(
  asks: Row[],
  request: UnwaitedAskRequest,
  at: number,
  handed: Record<string, string>
): AskRow[] {
  return asks
    .filter((row) => text(row["filed_by_agent_id"]).includes(request.conversationId))
    .filter((row) => {
      const opened = ms(row["suspended_at"]);
      const ends = [ms(row["responded_at"]), ms(row["closed_at"])].filter(
        (time) => !Number.isNaN(time)
      );
      // NaN: it ended, and no time says when. Left out.
      const ended =
        ends.length > 0 ? Math.min(...ends) : text(row["state"]) === "suspended" ? Infinity : NaN;
      return opened <= at && at < ended;
    })
    .map((row) => ({
      id: text(row["id"]),
      shortId: text(row["short_id"]),
      kind: text(row["kind"]),
      title: "",
      state: "suspended",
      routingTarget: text(row["routing_target"]),
      filedByAgentId: text(row["filed_by_agent_id"]),
      createdAt: new Date(ms(row["created_at"])).toISOString(),
      receiptUsable: handed[text(row["id"])] !== undefined,
    }));
}

function opensTurn(line: RawLine): boolean {
  if (line.attachment?.type === "queued_command") return true;
  if (line.type !== "user") return false;
  const content = line.message?.content;
  if (typeof content === "string") return content !== "";
  return Array.isArray(content) && (content as Row[]).some((block) => block["type"] === "text");
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      since: { type: "string" },
      until: { type: "string" },
      out: { type: "string" },
      ask: { type: "string" },
      project: { type: "string", default: process.cwd().replace(/[^A-Za-z0-9]/g, "-") },
    },
  });
  if (!values.since || !values.until || !values.out) {
    console.error("usage: --since <iso> --until <iso> --out <file> [--ask ask#N] [--project dir]");
    process.exit(2);
  }
  const since = ms(values.since);
  const until = ms(values.until);
  const dir = join(homedir(), ".claude", "projects", values.project);
  const asks = await loadAsks(since);

  interface Stop {
    chat: string;
    at: number;
    index: number;
    active: boolean;
    background: Row[];
  }
  const transcripts = new Map<string, RawLine[]>();
  const stops: Stop[] = [];
  for (const file of readdirSync(dir).filter((name) => name.endsWith(".jsonl"))) {
    const path = join(dir, file);
    if (statSync(path).mtimeMs < since) continue;
    const lines = parseTranscript(path) as RawLine[];
    const chat = basename(file, ".jsonl");
    const running = new Running();
    let previousStop = -1;
    lines.forEach((line, index) => {
      running.read(line);
      if (line.type !== "system" || line.subtype !== "stop_hook_summary") return;
      const at = ms(line.timestamp);
      // Without a message that opened it, the turn was continued by a hook.
      const opened = readTurn(lines.slice(0, index)).turnLines.some((l) => opensTurn(l));
      if (at >= since && at < until && line.entrypoint !== "sdk-cli")
        stops.push({
          chat,
          at,
          index,
          active: previousStop >= 0 && !opened,
          background: running.at(at).background_tasks,
        });
      previousStop = index;
    });
    if (stops.some((stop) => stop.chat === chat)) transcripts.set(chat, lines);
  }

  stops.sort((a, b) => a.at - b.at);
  const holds: HoldRecord[] = [];
  const firstHolds = new Set<string>();
  const covered = new Set<string>();
  const namedUnclaimable = new Set<string>();
  const withoutReceipt = new Set<string>();
  const tally = new Map<string, number>();
  const count = (key: string): void => void tally.set(key, (tally.get(key) ?? 0) + 1);
  const named: string[] = [];
  writeFileSync(values.out, "");
  for (const stop of stops) {
    const lines = (transcripts.get(stop.chat) ?? []).slice(0, stop.index);
    const decision = await decideUnwaitedAsks({
      input: {
        session_id: stop.chat,
        transcript_path: "",
        cwd: "",
        hook_event_name: "Stop",
        stop_hook_active: stop.active,
        background_tasks: stop.background,
      },
      lines,
      lookup: async (request) => ({
        ok: true,
        asks: asksAt(asks, request, stop.at, request.waiterIds),
      }),
      holds,
      nowMs: stop.at,
    });
    count(`${decision.outcome}\t${decision.detail}`);
    if (decision.outcome === "hold") {
      const coveredIds = decision.coveredIds ?? decision.asks.map((ask) => ask.id);
      holds.push({ at: stop.at, conversationId: stop.chat, askIds: coveredIds });
      for (const id of coveredIds) covered.add(id);
      for (const ask of decision.asks) {
        firstHolds.add(ask.id);
        if (!ask.claimable) namedUnclaimable.add(ask.id);
        if (values.ask && ask.shortId === values.ask)
          named.push(`${new Date(stop.at).toISOString()}${ask.claimable ? "" : " no receipt"}`);
      }
    }
    for (const id of decision.withoutReceipt ?? []) withoutReceipt.add(id);
    appendFileSync(
      values.out,
      `${JSON.stringify({
        chat: stop.chat,
        at: new Date(stop.at).toISOString(),
        line: stop.index,
        continued: stop.active,
        background: stop.background.length,
        outcome: decision.outcome,
        detail: decision.detail,
        asks: decision.asks.map((ask) => ask.shortId || ask.id),
        more: decision.more,
        withoutReceipt: decision.withoutReceipt ?? [],
      })}\n`
    );
  }

  console.log(`${stops.length}\tstops looked at`);
  console.log(`${new Set(stops.map((stop) => stop.chat)).size}\tchats`);
  console.log(`${new Set(holds.map((hold) => hold.conversationId)).size}\tchats with a hold`);
  console.log(`${covered.size}\tasks covered by at least one hold`);
  console.log(`${firstHolds.size}\tasks named in at least one hold`);
  console.log(`${namedUnclaimable.size}\tof those named with a wait that cannot be claimed`);
  console.log(`${withoutReceipt.size}\tasks open without a wait and without a usable receipt`);
  for (const [key, number] of [...tally].sort()) console.log(`${number}\t${key}`);
  if (values.ask)
    console.log(
      named.length > 0
        ? `${values.ask}\theld, first at ${named[0]} (${named.length} stops)`
        : `${values.ask}\tnot held`
    );
  process.exit(0);
}

if (import.meta.main) await main();
