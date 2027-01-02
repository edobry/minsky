/** Resolve marks against the live Claude roster and the local supervisor handover register. */
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { getMinskyStateDirWithOverride } from "@minsky/shared/paths";
import { getLoggableErrorSummary } from "../errors/index";
import type { GoalsSources, Mark, ResolvedMark } from "./standing-goals-readers";
import {
  goalOwner,
  sameOwner,
  readRegister,
  registeredChat,
  registerPath,
  type GoalOwner,
} from "./supervisor-register";

export async function readOwnersFile(): Promise<string | null> {
  try {
    return await readFile(registerPath(homedir(), process.env.OWNERS_FILE), "utf8");
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return null;
    throw error;
  }
}

// At the observed 2 MiB per 21 minutes this covers the hour with room for a busier interval.
// An incomplete tail is positive evidence only. Missing calls cannot authorize a message.
const ACTIVITY_BYTES = 8 * 1024 * 1024;

export async function recentHookActivity(): Promise<string> {
  try {
    const file = Bun.file(join(getMinskyStateDirWithOverride(), "fire-log.jsonl"));
    const start = Math.max(0, file.size - ACTIVITY_BYTES);
    const tail = await file.slice(start).text();
    return start ? tail.slice(tail.indexOf("\n") + 1) : tail;
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return "";
    throw error;
  }
}

export interface BoundMark extends ResolvedMark {
  owner?: GoalOwner;
  unreadable?: string;
  ambiguousChat?: boolean;
}

export async function resolveMarks(
  marks: Mark[],
  roster: Array<{ conversationId: string; name: string | null }>,
  register: GoalsSources["register"],
  nowMs: number
): Promise<BoundMark[]> {
  const byName = new Map<string, string | null>();
  for (const { name, conversationId } of roster) {
    if (!name) continue;
    const previous = byName.get(name);
    if (previous === undefined) byName.set(name, conversationId);
    else if (previous !== conversationId) byName.set(name, null);
  }

  let owners: ReturnType<typeof readRegister> = {};
  let failure: string | undefined;
  if (register && marks.some((mark) => !mark.conversationId && registeredChat(mark.chat))) {
    try {
      const raw = await register();
      if (raw !== null) owners = readRegister(raw);
    } catch (error) {
      failure = getLoggableErrorSummary(error);
    }
  }

  return marks.map(({ taskId, chat, conversationId }) => {
    const base = { taskId, chat };
    if (conversationId) return { ...base, conversationId };
    const claude = byName.get(chat);
    const absent = { ...base, conversationId: null };
    try {
      if (failure && registeredChat(chat)) return { ...absent, unreadable: failure };
      const owner = goalOwner(owners, chat, nowMs);
      if (register && registeredChat(chat) && !owner)
        return { ...absent, unreadable: `No registered holder for "${chat}".` };
      if (
        claude === null ||
        (owner && claude && (owner.app !== "claude" || owner.holder !== claude))
      ) {
        return { ...absent, ambiguousChat: true };
      }
      if (owner?.app === "codex" || owner?.app === "grok")
        return { ...base, owner, conversationId: owner.holder };
      return { ...base, owner, conversationId: claude ?? null };
    } catch (error) {
      return { ...absent, unreadable: getLoggableErrorSummary(error) };
    }
  });
}

/** Merge with projection buckets by ID, never counting the same stretch twice. */
export function supervisorCalls(
  text: string,
  owners: GoalOwner[],
  stretchMs: number,
  nowMs: number
): Array<{ conversationId: string; stretch: number }> {
  const since = new Map(owners.map((o) => [o.holder, Date.parse(o.since)]));
  const calls: Array<{ conversationId: string; stretch: number }> = [];
  for (const line of text.split("\n")) {
    if (!line.includes("two-strikes-record") || !line.includes("mcp__minsky__")) continue;
    try {
      const event = JSON.parse(line);
      const started = since.get(event?.sessionId);
      const at = Date.parse(event?.timestamp);
      if (
        started !== undefined &&
        at >= started &&
        at <= nowMs &&
        event.guardName === "two-strikes-record" &&
        event.event === "PostToolUse" &&
        typeof event.toolName === "string" &&
        event.toolName.startsWith("mcp__minsky__")
      ) {
        calls.push({ conversationId: event.sessionId, stretch: Math.floor(at / stretchMs) });
      }
    } catch {
      // intentional-swallow: a partial log line provides no evidence of activity.
    }
  }
  return calls;
}

/** Resolve again before sending or intervening. A change of tenure invalidates the old row. */
export async function stillBound(
  binding: { chat: string; conversationId?: string | null; owner?: GoalOwner },
  sources: Pick<GoalsSources, "conversations" | "register">,
  nowMs: number
): Promise<boolean> {
  const roster = await sources.conversations(new Date(nowMs));
  if (!roster.ok || !binding.conversationId) return false;
  const [current] = await resolveMarks(
    [{ taskId: "", chat: binding.chat }],
    roster.conversations,
    sources.register,
    nowMs
  );
  return (
    current?.conversationId === binding.conversationId && sameOwner(current.owner, binding.owner)
  );
}
