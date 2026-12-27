#!/usr/bin/env bun
/**
 * Replays the Stop check `turn-end-own-work-check` over recorded chats (mt#4658).
 *
 * For every stop recorded in `~/.claude/projects/<project>/*.jsonl` between --since and
 * --until it rebuilds what the hook would have seen (transcript up to the stop, running work,
 * timers, tasks, claims and asks as they were at that moment) and calls the hook's own
 * `decideOwnWork`. The database is only read. Results go to --out as JSON lines, one per stop.
 *
 *   bun scripts/replay-own-work-check.ts --since 2026-12-20T05:00Z --until 2026-12-23T05:00Z \
 *     --out /tmp/own-work.jsonl [--half tune|measure] [--chat <id prefix>] [--project <folder>]
 *
 * --project is a folder under `~/.claude/projects`; without it, the one of the current folder.
 *
 * Halves: chats ordered by number of stops, dealt 1-2-2-1 to "tune" and "measure".
 *
 * What it can only approximate: a claim that was refreshed after the stop counts as fresh at
 * the stop; dependencies and holders of work packages are today's; task states come from the
 * event log, which keeps a week.
 */

import { appendFileSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { parseArgs } from "node:util";
import { ensureHookDomainBootstrap } from "../.minsky/hooks/domain-bootstrap";
import {
  parseTranscript,
  extractToolResultText,
  type TranscriptLine,
} from "../.minsky/hooks/transcript";
import {
  CLAIM_FRESH_MS,
  PRINCIPAL_ASKS_SQL,
  decideOwnWork,
  readTurn,
  type AskRow,
  type OwnWorkFacts,
  type OwnWorkRequest,
  type PushHistory,
} from "../.minsky/hooks/turn-end-own-work-check";
import type { SqlCapablePersistenceProvider } from "../packages/domain/src/persistence/types";
import { normalizeTaskSubjectId } from "../packages/domain/src/presence/normalize";
import { isTerminal } from "../packages/domain/src/tasks/workflows";

type Row = Record<string, unknown>;
type RawLine = TranscriptLine & {
  subtype?: string;
  entrypoint?: string;
  toolUseResult?: Record<string, unknown>;
  attachment?: { type?: string; prompt?: unknown };
};

const ms = (value: unknown): number => (value ? Date.parse(String(value)) : NaN);

// --- the world as it was ----------------------------------------------------

export class World {
  tasks = new Map<string, Row>();
  statusChanges = new Map<string, Array<{ at: number; from?: string; to: string }>>();
  dependsOn = new Map<string, string[]>();
  children = new Map<string, string[]>();
  claims = new Map<string, Row[]>();
  members: Row[] = [];
  asks: Row[] = [];
  pullRequests = new Map<string, string>();

  static async load(): Promise<World> {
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
    const db = await (provider as SqlCapablePersistenceProvider).getDatabaseConnection();
    if (!db) throw new Error("no database connection");
    const read = async (query: string): Promise<Row[]> => [
      ...((await db.execute(sql.raw(query))) as Row[]),
    ];
    const world = new World();
    for (const row of await read(
      "select id, status::text as status, kind, title, tags, claimed_by, claimed_at, created_at from tasks"
    ))
      world.tasks.set(String(row["id"]), row);
    for (const row of await read(
      "select event_type::text as e, payload, related_task_id as task, created_at as at from system_events " +
        "where event_type::text in ('task.status_changed','session.started','changeset.created','pr.merged') order by created_at"
    )) {
      const payload = (row["payload"] ?? {}) as Row;
      const id = String(payload["taskId"] ?? row["task"] ?? "");
      if (!id) continue;
      if (payload["prNumber"]) world.pullRequests.set(String(payload["prNumber"]), id);
      const to = {
        "task.status_changed": String(payload["newStatus"]),
        "session.started": "IN-PROGRESS",
        "changeset.created": "IN-REVIEW",
        "pr.merged": "DONE",
      }[String(row["e"])];
      if (!to) continue;
      const list = world.statusChanges.get(id) ?? [];
      const from = payload["previousStatus"];
      list.push({ at: ms(row["at"]), to, ...(from ? { from: String(from) } : {}) });
      world.statusChanges.set(id, list);
    }
    for (const row of await read(
      "select from_task_id f, to_task_id t, type from task_relationships"
    )) {
      const map = row["type"] === "parent" ? world.children : world.dependsOn;
      const [key, value] = row["type"] === "parent" ? [row["t"], row["f"]] : [row["f"], row["t"]];
      map.set(String(key), [...(map.get(String(key)) ?? []), String(value)]);
    }
    for (const row of await read(
      "select subject_id, actor_id, cc_conversation_id as conv, claimed_at, last_refreshed_at from presence_claims where subject_kind = 'task'"
    ))
      world.claims.set(String(row["subject_id"]), [
        ...(world.claims.get(String(row["subject_id"])) ?? []),
        row,
      ]);
    world.members = await read(
      "select package_task_id as p, member_task_id as m from work_package_members"
    );
    world.asks = await read(
      "select id::text as id, short_id, title, question, parent_task_id, filed_by_agent_id, state, created_at, responded_at, closed_at from asks " +
        `where ${PRINCIPAL_ASKS_SQL}`
    );
    return world;
  }

  statusAt(id: string, at: number): string {
    const changes = this.statusChanges.get(id) ?? [];
    const before = changes.filter((change) => change.at <= at).at(-1);
    if (before) return before.to;
    const after = changes.find((change) => change.at > at);
    if (after?.from) return after.from;
    if (after) return after.to === "IN-PROGRESS" ? "READY" : "IN-PROGRESS";
    return String(this.tasks.get(id)?.["status"] ?? "");
  }

  existed(id: string, at: number): boolean {
    const row = this.tasks.get(id);
    return row !== undefined && !(ms(row["created_at"]) > at);
  }

  factsAt(request: OwnWorkRequest, at: number): OwnWorkFacts {
    const holds = [...this.tasks.values()].filter(
      (task) =>
        task["kind"] === "work-package" &&
        String(task["claimed_by"] ?? "").includes(request.conversationId) &&
        ms(task["claimed_at"]) <= at &&
        !isTerminal(this.statusAt(String(task["id"]), at))
    );
    const held = new Set(
      [...holds.map((task) => String(task["id"])), ...request.taskIds].filter(
        (id) => this.tasks.get(id)?.["kind"] === "work-package"
      )
    );
    const packageMembers = this.members
      .filter((row) => held.has(String(row["p"])))
      .map((row) => String(row["m"]));
    const ids = [...new Set([...request.taskIds, ...packageMembers])].filter((id) =>
      this.existed(id, at)
    );
    const filed = new Set(request.filedAskIds);
    const openAsks: AskRow[] = this.asks
      .filter((ask) => {
        if (ms(ask["created_at"]) > at) return false;
        const ended = [ms(ask["responded_at"]), ms(ask["closed_at"])].filter((t) => !isNaN(t));
        if (ended.length > 0) return Math.min(...ended) > at;
        return !["closed", "cancelled", "expired", "responded"].includes(String(ask["state"]));
      })
      .map((ask) => ({
        shortId: String(ask["short_id"]),
        id: String(ask["id"]),
        title: String(ask["title"]),
        question: String(ask["question"]),
        taskId: ask["parent_task_id"] ? String(ask["parent_task_id"]) : null,
        mine:
          String(ask["filed_by_agent_id"] ?? "").includes(request.conversationId) ||
          filed.has(String(ask["short_id"])) ||
          filed.has(String(ask["id"])),
      }))
      .filter((ask) => ask.mine || (ask.taskId !== null && ids.includes(ask.taskId)));
    return {
      tasks: ids.map((id) => ({
        id,
        title: String(this.tasks.get(id)?.["title"] ?? ""),
        kind: String(this.tasks.get(id)?.["kind"] ?? ""),
        status: this.statusAt(id, at),
        tags: String(this.tasks.get(id)?.["tags"] ?? ""),
      })),
      openDependencies: Object.fromEntries(
        ids.map((id) => [
          id,
          (this.dependsOn.get(id) ?? []).filter((dep) => !isTerminal(this.statusAt(dep, at))),
        ])
      ),
      withOpenChildren: ids.filter((id) =>
        (this.children.get(id) ?? []).some(
          (child) => this.existed(child, at) && !isTerminal(this.statusAt(child, at))
        )
      ),
      claimedElsewhere: ids.filter((id) =>
        (this.claims.get(normalizeTaskSubjectId(id)) ?? []).some(
          (claim) =>
            claim["conv"] &&
            claim["conv"] !== request.conversationId &&
            ms(claim["claimed_at"]) <= at &&
            ms(claim["last_refreshed_at"]) >= at - CLAIM_FRESH_MS
        )
      ),
      pullRequests: Object.fromEntries([...this.pullRequests].filter(([, id]) => ids.includes(id))),
      openAsks,
    };
  }
}

// --- what was running -------------------------------------------------------

/** Replays starts and ends of background work and timers, line by line. */
export class Running {
  tasks = new Map<string, Row>();
  timers = new Map<string, number>();
  private started = new Map<string, number>();
  private uses = new Map<string, { name: string; input: Row }>();

  read(line: RawLine): void {
    if (line.type === "assistant" && Array.isArray(line.message?.content)) {
      for (const block of line.message.content as Row[]) {
        if (block["type"] === "tool_use")
          this.uses.set(String(block["id"]), {
            name: String(block["name"]),
            input: (block["input"] ?? {}) as Row,
          });
      }
      return;
    }
    if (line.type !== "user" && line.type !== "attachment") return;
    const result = Array.isArray(line.message?.content)
      ? (line.message.content as Row[]).find((block) => block["type"] === "tool_result")
      : undefined;
    if (result) {
      const use = this.uses.get(String(result["tool_use_id"]));
      const value = line.toolUseResult;
      const text = extractToolResultText(result["content"]);
      if (value && typeof value === "object") {
        const started =
          (value["status"] === "async_launched" || value["isAsync"] ? value["agentId"] : null) ??
          value["backgroundTaskId"] ??
          (value["persistent"] !== undefined ? value["taskId"] : null);
        if (started)
          this.tasks.set(String(started), {
            by: use?.name ?? "?",
            ...(use?.input["command"] ? { command: use.input["command"] } : {}),
          });
        if (value["task_id"] && /stop/i.test(String(value["message"])))
          this.tasks.delete(String(value["task_id"]));
        if (value["nextFireAt"])
          this.timers.set(
            String(value["id"]),
            value["recurring"] === true ? Infinity : ms(value["nextFireAt"])
          );
      }
      if (use?.name === "CronDelete") this.timers.delete(String(use.input["id"]));
      if (use?.name === "SendMessage" && /resum/i.test(text)) {
        this.tasks.set(String(use.input["to"]), { by: "SendMessage" });
        this.started.set(String(use.input["to"]), ms(line.timestamp));
      }
      const moved =
        /(?:moved to|running in) (?:the )?background[^\n]*?(?:ID|task)[: ]+([a-z0-9]{6,})/i.exec(
          text
        );
      if (moved?.[1] && !this.tasks.has(moved[1]) && use?.name.startsWith("mcp__"))
        this.tasks.set(moved[1], { by: use.name });
      return;
    }
    const body =
      line.type === "attachment"
        ? line.attachment?.type === "queued_command"
          ? JSON.stringify(line.attachment)
          : ""
        : JSON.stringify(line.message?.content ?? "");
    if (!body.includes("<task-notification>")) return;
    for (const match of body.matchAll(/<task-id>([^<]+)<\/task-id>/g)) {
      // A notice queued before a worker was resumed reports its earlier run.
      const id = match[1] ?? "";
      if (!(ms(line.timestamp) < (this.started.get(id) ?? 0))) this.tasks.delete(id);
    }
  }

  at(now: number): { background_tasks: Row[]; session_crons: Row[] } {
    return {
      background_tasks: [...this.tasks].map(([id, entry]) => ({ id, ...entry, status: "running" })),
      session_crons: [...this.timers].filter(([, fires]) => fires > now).map(([id]) => ({ id })),
    };
  }
}

// --- the replay -------------------------------------------------------------

interface Stop {
  chat: string;
  title: string;
  at: number;
  index: number;
  active: boolean;
  running: { background_tasks: Row[]; session_crons: Row[] };
}

function textOf(line: RawLine | undefined): string {
  const content = line?.message?.content ?? line?.attachment?.prompt;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return (content as Row[])
    .filter((block) => block["type"] === "text")
    .map((block) => String(block["text"]))
    .join("\n");
}

/** The final response: the text after the last tool call or result. */
function closingMessage(lines: RawLine[], before: number): string {
  const parts: string[] = [];
  for (let i = before - 1; i >= 0; i--) {
    const line = lines[i] as RawLine;
    if (line.type === "user" || line.type === "system") break;
    if (line.type !== "assistant") continue;
    const content = line.message?.content;
    if (Array.isArray(content) && (content as Row[]).some((b) => b["type"] === "tool_use")) break;
    const text = textOf(line);
    if (text) parts.unshift(text);
  }
  return parts.join("\n\n");
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      since: { type: "string" },
      until: { type: "string" },
      out: { type: "string" },
      half: { type: "string" },
      chat: { type: "string" },
      project: { type: "string", default: process.cwd().replace(/[^A-Za-z0-9]/g, "-") },
    },
  });
  if (!values.since || !values.until || !values.out) {
    console.error(
      "usage: --since <iso> --until <iso> --out <file> [--half tune|measure] [--chat id]"
    );
    process.exit(2);
  }
  const since = ms(values.since);
  const until = ms(values.until);
  const dir = join(homedir(), ".claude", "projects", values.project);
  const world = await World.load();

  const transcripts = new Map<string, RawLine[]>();
  const stops: Stop[] = [];
  for (const file of readdirSync(dir).filter((name) => name.endsWith(".jsonl"))) {
    const path = join(dir, file);
    if (statSync(path).mtimeMs < since) continue;
    const lines = parseTranscript(path) as RawLine[];
    const chat = basename(file, ".jsonl");
    const title =
      /"customTitle":"([^"]*)"/.exec(readFileSync(path, "utf8").slice(0, 200_000))?.[1] ?? "";
    const running = new Running();
    let previousStop = -1;
    lines.forEach((line, index) => {
      running.read(line);
      if (line.type !== "system" || line.subtype !== "stop_hook_summary") return;
      const at = ms(line.timestamp);
      const turn = readTurn(lines.slice(0, index));
      // Without a message that opened it, the turn was continued by a hook.
      const opened = turn.turnLines.some(
        (l) =>
          (l.type === "user" && textOf(l as RawLine) !== "") ||
          (l as RawLine).attachment?.type === "queued_command"
      );
      if (at >= since && at < until && line.entrypoint !== "sdk-cli")
        stops.push({
          chat,
          title,
          at,
          index,
          active: previousStop >= 0 && !opened,
          running: running.at(at),
        });
      previousStop = index;
    });
    if (stops.some((stop) => stop.chat === chat)) transcripts.set(chat, lines);
  }

  const counts = new Map<string, number>();
  for (const stop of stops) counts.set(stop.chat, (counts.get(stop.chat) ?? 0) + 1);
  const ranked = [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const tune = new Set(ranked.filter((_, i) => i % 4 === 0 || i % 4 === 3).map(([chat]) => chat));

  stops.sort((a, b) => a.at - b.at);
  const history: PushHistory = { pushes: [] };
  writeFileSync(values.out, "");
  const tally = new Map<string, number>();
  for (const stop of stops) {
    const half = tune.has(stop.chat) ? "tune" : "measure";
    if (values.half && values.half !== half) continue;
    if (values.chat && !stop.chat.startsWith(values.chat)) continue;
    const all = transcripts.get(stop.chat) ?? [];
    const lines = all.slice(0, stop.index);
    const closing = closingMessage(all, stop.index);
    const decision = await decideOwnWork({
      input: {
        session_id: stop.chat,
        cwd: "",
        hook_event_name: "Stop",
        stop_hook_active: stop.active,
        last_assistant_message: closing,
        ...stop.running,
      },
      lines,
      lookup: async (request) => ({ ok: true, facts: world.factsAt(request, stop.at) }),
      history,
      nowMs: stop.at,
    });
    if (decision.principalMs)
      history.lastPrincipalMs = Math.max(history.lastPrincipalMs ?? 0, decision.principalMs);
    if (decision.outcome === "push")
      history.pushes.push({
        at: stop.at,
        conversationId: stop.chat,
        reasons: decision.reasons,
        taskIds: decision.tasks.map((task) => task.id),
        ...(decision.question ? { question: decision.question } : {}),
      });
    const opener = readTurn(lines).turnLines.find(
      (l) =>
        (l.type === "user" && textOf(l as RawLine) !== "") ||
        (l as RawLine).attachment?.type === "queued_command"
    ) as RawLine | undefined;
    const next = all
      .slice(stop.index + 1)
      .find(
        (l) => (l.type === "user" && textOf(l) !== "") || l.attachment?.type === "queued_command"
      );
    tally.set(
      `${half} ${decision.outcome} ${decision.reasons.join("+")}`,
      (tally.get(`${half} ${decision.outcome} ${decision.reasons.join("+")}`) ?? 0) + 1
    );
    appendFileSync(
      values.out,
      `${JSON.stringify({
        half,
        chat: stop.chat,
        title: stop.title,
        at: new Date(stop.at).toISOString(),
        line: stop.index,
        running: stop.running.background_tasks,
        timers: stop.running.session_crons.length,
        minutesToNext: next ? Math.round((ms(next.timestamp) - stop.at) / 6000) / 10 : null,
        decision,
        opener: textOf(opener).slice(0, 600),
        next: textOf(next).slice(0, 400),
        closing,
      })}\n`
    );
  }
  for (const [key, count] of [...tally].sort()) console.log(`${count}\t${key}`);
  process.exit(0);
}

if (import.meta.main) await main();
