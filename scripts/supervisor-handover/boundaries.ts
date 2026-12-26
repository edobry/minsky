import { parseRolloutName } from "@minsky/domain/capacity/local-sources";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  readdirSync,
} from "node:fs";
import { basename, join } from "node:path";
import { z } from "zod";

const COORDINATOR = "@coordinator";
const UUID = z.string().regex(/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/);
const request = z.strictObject({
  coordinator: UUID.optional(),
  threads: z.array(z.strictObject({ holder: UUID, completed: z.array(UUID) })),
});
type Owner = { holder: string | null; app: string | null; phase: string };
type Read = (holder: string) => Iterable<string>;
const SCHEDULE = "automation_heartbeat_scheduled";
const ORDINARY = new Set([
  "app_tool_send_message",
  "app_tool_create_thread",
  "remote_android",
  "composer",
]);
const TELEMETRY = new Set(["thread_settings_applied", "item_completed", "token_count"]);
const OTHER_METADATA = new Set([
  "compacted",
  "world_state",
  "token_usage_record",
  "inter_agent_communication_metadata",
]);
const CONFLICT = "inconsistent turn metadata";
const UNREADABLE = "missing, unreadable or malformed rollout";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function object(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new Error(UNREADABLE);
  return value;
}

const GOAL = "goal";
const GOAL_CONTEXT = "goal.internal_context";
type GoalStage = "setup" | "objective" | "confirmed" | "resumed" | "invalid";

function isConfirmed(stage: GoalStage | undefined): boolean {
  return stage === "confirmed" || stage === "resumed";
}

// Host messages can precede the objective. A later contact can join the turn,
// but must never repair missing or conflicting evidence at its start.
function readGoalItem(
  stage: GoalStage,
  body: Record<string, unknown>,
  consecutiveStart: boolean
): GoalStage {
  if (stage === "invalid") return stage;
  if (body.type === "function_call_output" && body.name === "goal_objective") {
    return stage === "setup" && body.namespace === "agent" ? "objective" : "invalid";
  }
  if (body.type === "message" && body.role === "user") {
    const metadata = body.internal_chat_message_metadata_passthrough;
    if (metadata !== undefined && !isRecord(metadata)) return "invalid";
    const kinds = metadata?.content_item_kinds;
    if (Array.isArray(kinds) && kinds.includes(GOAL_CONTEXT)) {
      if (kinds.length !== 1) return "invalid";
      if (stage === "objective") return "confirmed";
      return consecutiveStart ? "resumed" : "invalid";
    }
  }
  if (isConfirmed(stage)) return stage;
  if (stage === "setup" && body.type === "message" && body.role === "developer") return stage;
  return "invalid";
}

function scan(lines: Iterable<string>, holder: string, completed: string[]) {
  let refresh: "snapshot" | "binding" | undefined;
  let identified = false;
  let lastCompletedGoal = false;
  let current:
    | {
        id: string;
        trigger: unknown;
        automation: boolean;
        queued?: boolean;
        goalStage?: GoalStage;
        contextBound?: boolean;
      }
    | undefined;
  const turns: { id: string; scheduled: boolean | undefined }[] = [];
  const seen = new Set<string>();
  for (const line of lines) {
    const { type, payload } = object(JSON.parse(line));
    const body = object(payload);
    // Codex restates the same turn after compaction. Only the contiguous host sequence
    // can refresh an already confirmed binding. It cannot establish a new one.
    if (
      refresh === "binding" &&
      type === "turn_context" &&
      current &&
      body.turn_id === current.id
    ) {
      refresh = undefined;
      continue;
    }
    if (
      current?.goalStage === "resumed" &&
      type === "compacted" &&
      typeof body.window_id === "string" &&
      body.window_id.length > 0 &&
      Number.isInteger(body.window_number) &&
      Array.isArray(body.replacement_history)
    ) {
      refresh = "snapshot";
    } else if (
      refresh === "snapshot" &&
      type === "world_state" &&
      body.full === true &&
      isRecord(body.state)
    ) {
      refresh = "binding";
    } else {
      refresh = undefined;
    }
    if (type === "session_meta") {
      if (identified || body.id !== holder) return { uncertain: "conflicting rollout identity" };
      identified = true;
      continue;
    }
    if (!identified || typeof type !== "string") return { uncertain: CONFLICT };
    if (type === "response_item") {
      if (typeof body.type !== "string") return { uncertain: CONFLICT };
      if (!current) lastCompletedGoal = false;
      if (current?.trigger === GOAL) {
        // Codex can omit the repeated objective on consecutive goal turns.
        // Require the new turn's own binding and its very first response.
        const consecutiveStart =
          lastCompletedGoal && current.contextBound === true && current.goalStage === undefined;
        current.goalStage = readGoalItem(current.goalStage ?? "setup", body, consecutiveStart);
      }
      if (body.type === "function_call_output" && body.name === "automation_run") {
        if (!current) return { uncertain: CONFLICT };
        current.automation = true;
      }
      // A later contact can join any turn. Only the first response item can
      // corroborate a queued input, and automation evidence still disqualifies it.
      if (current && current.trigger === "queue" && current.queued === undefined) {
        const metadata = body.internal_chat_message_metadata_passthrough;
        const kinds = isRecord(metadata) ? metadata.content_item_kinds : undefined;
        current.queued =
          body.type === "message" &&
          body.role === "user" &&
          Array.isArray(kinds) &&
          kinds.includes("user.text");
      }
      continue;
    }
    if (type !== "event_msg") {
      if (type === "turn_context") {
        if (body.turn_id !== undefined && body.turn_id !== current?.id)
          return { uncertain: CONFLICT };
        if (current?.trigger === GOAL) {
          // A context-only resumption needs exactly one binding before the first response.
          // Once missing or repeated, a later matching ID cannot repair the evidence.
          current.contextBound = current.contextBound === undefined && body.turn_id === current.id;
          if (current.goalStage === "resumed") current.goalStage = "invalid";
        }
      } else if (!OTHER_METADATA.has(type)) return { uncertain: "unsupported rollout record" };
      continue;
    }
    if (typeof body.type !== "string") return { uncertain: CONFLICT };
    if (body.type === "task_started") {
      const id = UUID.parse(body.turn_id);
      if (current || seen.has(id)) return { uncertain: CONFLICT };
      seen.add(id);
      const attribution = body.turn_attribution;
      current = {
        id,
        trigger: attribution && object(attribution).turn_trigger,
        automation: false,
      };
      continue;
    }
    if (body.type === "task_complete" || body.type === "turn_aborted") {
      if (!current || current.id !== body.turn_id) return { uncertain: CONFLICT };
      lastCompletedGoal = false;
      if (body.type === "task_complete") {
        const { trigger, queued, automation, id } = current;
        const ordinary =
          typeof trigger === "string" &&
          (ORDINARY.has(trigger) ||
            (trigger === "queue" && queued) ||
            (trigger === GOAL && isConfirmed(current.goalStage)));
        // Unknown attribution before the latest ordinary boundary need not invalidate it.
        const scheduled =
          automation && trigger === SCHEDULE ? true : ordinary && !automation ? false : undefined;
        lastCompletedGoal = trigger === GOAL && scheduled === false;
        turns.push({ id, scheduled });
      }
      current = undefined;
    } else if (!TELEMETRY.has(body.type)) return { uncertain: "unsupported event" };
  }
  const recent = turns.reverse();
  if (completed.some((id, i) => recent[i]?.id !== id))
    return { uncertain: "completed turns do not match latest history" };
  const automations: string[] = [];
  for (const turn of recent.slice(0, completed.length)) {
    if (turn.scheduled === undefined) return { uncertain: "unverified turn source" };
    if (!turn.scheduled) return { ordinary: turn.id, automations: automations.reverse() };
    automations.push(turn.id);
  }
  return { uncertain: "no ordinary boundary in sample" };
}

export function boundaries(register: Record<string, Owner>, data: unknown, read: Read) {
  const parsed = request.safeParse(data);
  const entries = Object.entries(register);
  const supplied = z.object({ coordinator: z.unknown() }).safeParse(data).data?.coordinator;
  const coordinator = UUID.safeParse(supplied).data;
  if (supplied !== undefined && !Object.hasOwn(register, COORDINATOR)) {
    entries.push([COORDINATOR, { holder: coordinator ?? null, app: "codex", phase: "active" }]);
  }
  return entries.map(([area, owner]) => {
    const { holder } = owner;
    const identity = { area, holder: UUID.safeParse(holder).success ? holder : null };
    if (!parsed.success || (coordinator && Object.hasOwn(register, COORDINATOR)))
      return { ...identity, uncertain: "invalid request" };
    if (
      !holder ||
      !identity.holder ||
      owner.phase !== "active" ||
      owner.app !== "codex" ||
      entries.some(([name, other]) => name !== area && other.holder === holder)
    ) {
      return { ...identity, uncertain: "requires unique active Codex owner" };
    }
    const matches = parsed.data.threads.filter((row) => row.holder === holder);
    const completed = matches[0]?.completed;
    if (
      matches.length !== 1 ||
      !completed?.length ||
      new Set(completed).size !== completed.length
    ) {
      return { ...identity, uncertain: "missing or ambiguous observations" };
    }
    try {
      return { ...identity, ...scan(read(holder), holder, completed) };
    } catch {
      // Never echo a parser or filesystem diagnostic, which may quote private content.
      return { ...identity, uncertain: UNREADABLE };
    }
  });
}

// Stream one file at a time. An incomplete final line or a concurrent append means the
// evidence is not a stable snapshot. Don't expose partially read turns in either case.
function* readLines(path: string): Generator<string> {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const before = fstatSync(fd);
    if (!before.isFile()) throw new Error(UNREADABLE);
    const buffer = Buffer.alloc(65536);
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let partial = "";
    for (let count = readSync(fd, buffer); count; count = readSync(fd, buffer)) {
      const lines = (partial + decoder.decode(buffer.subarray(0, count), { stream: true })).split(
        "\n"
      );
      partial = lines.pop() ?? "";
      yield* lines;
    }
    const after = fstatSync(fd);
    if (
      partial + decoder.decode() ||
      before.size !== after.size ||
      before.mtimeMs !== after.mtimeMs
    ) {
      throw new Error(UNREADABLE);
    }
  } finally {
    closeSync(fd);
  }
}

// A continuation proves the history spans multiple files, even if only one remains.
type Candidate = { path: string; regular: boolean };
export function rolloutIndex(paths: Iterable<string | Candidate>) {
  const index = new Map<string, string | null>();
  for (const candidate of paths) {
    const { path, regular } =
      typeof candidate === "string" ? { path: candidate, regular: true } : candidate;
    const parsed = parseRolloutName(basename(path));
    if (!parsed) continue;
    const id = parsed.conversationId.toLowerCase();
    index.set(id, !regular || parsed.continuationId || index.has(id) ? null : path);
  }
  return index;
}

interface RolloutFiles {
  isDirectory(path: string): boolean;
  entries(path: string): Iterable<{ name: string; isFile(): boolean; isDirectory(): boolean }>;
  read: Read;
}
const localFiles: RolloutFiles = {
  isDirectory: (path) => lstatSync(path).isDirectory(),
  entries: (path) => readdirSync(path, { withFileTypes: true }),
  read: readLines,
};

function* listFiles(dir: string, files: RolloutFiles): Generator<Candidate> {
  if (!files.isDirectory(dir)) throw new Error(UNREADABLE);
  for (const item of files.entries(dir)) {
    const path = join(dir, item.name);
    if (item.isDirectory()) yield* listFiles(path, files);
    // A matching link or other nonregular entry is evidence of incomplete history.
    yield { path, regular: item.isFile() };
  }
}

export function rolloutReader(home: string, files = localFiles): Read {
  let index: ReturnType<typeof rolloutIndex> | undefined;
  return (holder) => {
    if (!index) {
      if (!files.isDirectory(home)) throw new Error(UNREADABLE);
      index = rolloutIndex(listFiles(join(home, "sessions"), files));
    }
    const path = index.get(holder);
    if (!path) throw new Error(UNREADABLE);
    return files.read(path);
  };
}
