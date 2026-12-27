import { createFileAccumulator, dedupeMessages } from "../capacity/transcript-usage";
import { priceFor } from "../capacity/transcript-usage-prices";
import type { FeedbackTask, WorkerReading } from "./task-sizing-feedback";
import {
  codexCharge,
  parseUsageLine,
  object,
  claudeTargets,
  codexTargets,
  execution,
} from "./task-sizing-receipts";

/** Evidence of individual actions. Never a substitute for a full worker. */
export interface DirectCharge {
  taskId: string;
  at: number;
  origin: "creator" | "worker" | "pr-author";
  source: WorkerReading["source"];
  model: string;
  tokens: number;
}

export type SharedActivity = Pick<DirectCharge, "taskId" | "at" | "source">;

export interface ReceiptReader {
  push(line: string): void;
  finish(): void;
}

interface Binding {
  taskId: string;
  started: number;
}
type Save = (key: string, charge: DirectCharge) => void;
type Assign = (targets: string[], time: number, key: string) => string | undefined;

function claudeReader(
  owner: string,
  agent: string | undefined,
  assign: Assign,
  save: Save
): ReceiptReader {
  const file = createFileAccumulator();
  const targets = new Map<string, string[]>();

  return {
    push(line) {
      if (!line.includes('"assistant"')) return;
      const row = parseUsageLine(line);
      if (
        !row ||
        row.type !== "assistant" ||
        row.sessionId !== owner ||
        row.agentId !== agent ||
        row.isSidechain !== !!agent
      )
        return;
      const msg = object(row.message);
      if (!msg || typeof msg.id !== "string") return;
      file.push(line);
      const refs = targets.get(msg.id) ?? [];
      if (Array.isArray(msg.content)) {
        for (const item of msg.content) {
          const block = object(item);
          if (block?.type !== "tool_use") continue;
          const ids = claudeTargets(block);
          if (!ids.length) refs.push("");
          refs.push(...ids);
        }
      }
      targets.set(msg.id, refs);
    },
    finish() {
      const messages = dedupeMessages([
        {
          ...file.finish(),
          id: agent ?? owner,
          kind: agent ? "worker" : "main",
          order: 0,
          agentType: null,
          metaModel: null,
          metaFinished: false,
        },
      ]);
      for (const m of messages) {
        const id = assign(targets.get(m.messageId) ?? [], m.timeMs, m.messageId);
        if (!id || !priceFor(m.model)) continue;
        const tokens = m.input + m.output + m.cacheWrite + m.cacheRead;
        save(m.messageId, {
          source: "claude",
          origin: agent ? "worker" : "creator",
          taskId: id,
          at: m.timeMs,
          model: m.model,
          tokens,
        });
      }
    },
  };
}

function codexReader(owner: string, thread: string, assign: Assign, save: Save): ReceiptReader {
  type Receipt = { ids: string[]; key: string; at: number; model: string; tokens: number };
  const pending: Receipt[] = [];
  let turn: string | undefined;
  let refs: string[] = [];
  // A native exec response is bracketed by its own call and return. Only
  // credit a single synchronous call enclosing its receipt and executed
  // operations. Never carry a charge over to a wait, retry or another turn.
  let frame: { call: string; receipt?: Receipt; targets: string[] } | undefined;
  function reset() {
    frame = undefined;
    refs = [];
  }
  return {
    push(line) {
      if (!line.trim()) return;
      const row = parseUsageLine(line);
      const data = object(row?.payload);
      if (!row || !data) return reset();
      if (
        row.type === "event_msg" &&
        ["task_started", "task_complete", "turn_aborted"].includes(String(data.type))
      ) {
        turn =
          data.type === "task_started" && typeof data.turn_id === "string"
            ? data.turn_id
            : undefined;
        return reset();
      }
      if (!turn) return;
      if (row.type === "response_item") {
        if (data.type === "custom_tool_call_output" || data.type === "function_call_output") {
          if (frame?.receipt && data.call_id === frame.call && frame.targets.length) {
            pending.push({ ...frame.receipt, ids: frame.targets });
          }
          return reset();
        }
        if (data.type === "custom_tool_call" || data.type === "function_call") {
          if (frame) {
            reset();
            refs.push("");
            return;
          }
          if (
            data.type === "custom_tool_call" &&
            data.name === "exec" &&
            typeof data.call_id === "string" &&
            data.call_id &&
            refs.length === 0
          ) {
            frame = { call: data.call_id, targets: [] };
            return;
          }
          const ids = codexTargets(data);
          if (ids.length) refs.push(...ids);
          else refs.push("");
        }
        return;
      }
      if (frame && row.type === "event_msg" && data.type === "item_completed") {
        if (!frame.receipt) return reset();
        const action = execution(data, thread, turn);
        if (!action?.completed || !action.refs.length) frame.targets.push("");
        else frame.targets.push(...action.refs);
        return;
      }
      if (row.type !== "token_usage_record") return;
      const at = Date.parse(String(row.timestamp));
      const targets = refs;
      refs = [];
      if (
        frame?.receipt ||
        (!frame && !targets.length) ||
        data.thread_id !== thread ||
        data.turn_id !== turn
      )
        return reset();
      const parsed = codexCharge.safeParse(data);
      if (!parsed.success) return reset();
      const { model, usage, response_id: key } = parsed.data;
      if (
        usage.input_tokens + usage.output_tokens !== usage.total_tokens ||
        usage.cached_input_tokens > usage.input_tokens ||
        !usage.total_tokens
      )
        return reset();
      const receipt = { ids: targets, key, at, model, tokens: usage.total_tokens };
      if (frame) frame.receipt = receipt;
      else pending.push(receipt);
    },
    finish() {
      for (const { ids, key, at, model, tokens } of pending) {
        const id = assign(ids, at, key);
        if (id)
          save(key, {
            source: "codex",
            origin: thread === owner ? "creator" : "worker",
            taskId: id,
            at,
            model,
            tokens,
          });
      }
      pending.length = 0;
      reset();
    },
  };
}

/** A receipt belongs to at most one task. Conflicting copies cancel the
 * observation. Only projected numeric facts leave this collector. */
export function directCollector(tasks: FeedbackTask[]) {
  const bindings = new Map<string, Binding | null>();
  const evidence = new Map<string, DirectCharge | null>();
  const authors = new Map<string, number>();
  const creatorKeys = new Set<string>();
  for (const { taskId, workspaces, directAuthors, created } of tasks) {
    const lookup = [...workspaces];
    for (const w of workspaces) {
      if (w.owner) creatorKeys.add(`${w.owner}/${taskId}`);
    }
    if (created !== undefined && directAuthors) {
      for (const [id, group] of Map.groupBy(directAuthors, (a) => a.id)) {
        // A PR link alone never replaces a creator or resolves competing authors.
        if (workspaces.some((w) => w.id === id && w.owner)) continue;
        const owner = group[0]?.owner;
        if (!owner || group.some((a) => a.owner !== owner)) continue;
        authors.set(owner, Math.min(created, authors.get(owner) ?? Infinity));
        lookup.push({ id, owner, started: created });
      }
    }
    for (const { id, owner, started } of lookup) {
      if (!owner) continue;
      for (const ref of [id, taskId]) {
        const key = `${owner}/${ref}`;
        const since = ref === taskId && created !== undefined ? created : started;
        const prior = bindings.get(key);
        if (prior === undefined) bindings.set(key, { taskId, started: since });
        else if (prior?.taskId !== taskId) bindings.set(key, null);
        else prior.started = Math.min(since, prior.started);
      }
    }
  }
  const shared: SharedActivity[] = [];
  const assign =
    (owner: string, source: DirectCharge["source"]): Assign =>
    (refs, at, key) => {
      // A shared copy of a native ID vetoes an earlier or later clean copy,
      // including when the observations came from two different archives.
      if (!Number.isFinite(at)) {
        evidence.set(`${source}/${key}`, null);
        return;
      }
      const known = new Set<string>();
      let conflict = false;
      for (const ref of refs) {
        const binding = bindings.get(`${owner}/${ref}`);
        if (!binding || at < binding.started) conflict = true;
        else known.add(binding.taskId);
      }
      if (!conflict && known.size === 1) return [...known][0];
      evidence.set(`${source}/${key}`, null);
      for (const taskId of known) shared.push({ taskId, at, source });
      return undefined;
    };
  const save: Save = (id, charge) => {
    const key = `${charge.source}/${id}`;
    const old = evidence.get(key);
    if (old === undefined) evidence.set(key, charge);
    else if (
      !old ||
      old.taskId !== charge.taskId ||
      old.tokens !== charge.tokens ||
      old.model !== charge.model ||
      old.origin !== charge.origin ||
      old.at !== charge.at
    )
      evidence.set(key, null);
  };
  const storeFor =
    (owner: string): Save =>
    (id, charge) => {
      if (charge.origin === "creator" && !creatorKeys.has(`${owner}/${charge.taskId}`)) {
        save(id, { ...charge, origin: "pr-author" });
      } else save(id, charge);
    };
  return {
    authors,
    claude: (owner: string, agent?: string) =>
      claudeReader(owner, agent, assign(owner, "claude"), storeFor(owner)),
    codex: (owner: string, thread: string) =>
      codexReader(owner, thread, assign(owner, "codex"), storeFor(owner)),
    shared: () => shared,
    results: () => [...evidence.values()].filter((v): v is DirectCharge => v !== null),
  };
}

export function directSummary(records: DirectCharge[], created: number, through: number) {
  const valid = records.filter(
    (r) => r.at >= created && r.at <= through && Number.isSafeInteger(r.tokens) && r.tokens > 0
  );
  return Array.from(
    Map.groupBy(valid, (r) => [r.source, r.origin, r.model].join("/")).values(),
    (group) => {
      const first = group[0];
      if (!first) throw new Error("Empty receipt group");
      return {
        source: first.source,
        origin: first.origin,
        model: first.model,
        responses: group.length,
        tokens: group.reduce((n, t) => n + t.tokens, 0),
      };
    }
  );
}
