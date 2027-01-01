/**
 * Antigravity's own folders: which chats are there, what is known about each, and which prompts
 * the person typed. Reads only, and never changes a file of Antigravity's.
 *
 * | What                    | Where, under `~/.gemini/<store>/`                                |
 * | ----------------------- | ---------------------------------------------------------------- |
 * | a chat's steps          | `brain/<chat>/.system_generated/logs/transcript_full.jsonl`       |
 * | title, folder, parent   | `conversation_summaries.db`                                      |
 * | how the chat was started | `conversations/<chat>.db`, `trajectory_meta.source`              |
 * | what helper programs sent | `sidecar_data/<program>/events/*.json`                          |
 *
 * None of this is documented. Whatever is missing or looks different leaves a fact out.
 */
import { constants, Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { z } from "zod";
import type { AntigravityStep } from "./antigravity-steps";

export interface AntigravityStore {
  /** The desktop app, or the `agy` command. */
  kind: "app" | "command";
  root: string;
}

export const antigravityStores = (home: string): AntigravityStore[] => [
  { kind: "app", root: join(home, ".gemini/antigravity") },
  { kind: "command", root: join(home, ".gemini/antigravity-cli") },
];

export interface AntigravityChatFile {
  id: string;
  store: AntigravityStore;
  path: string;
  size: number;
  mtimeMs: number;
}

const RECORD = ".system_generated/logs/transcript_full.jsonl";
const CHAT_ID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;

const isMissing = (error: unknown): boolean =>
  error instanceof Error && "code" in error && error.code === "ENOENT";

/** Names in a folder. A folder that is not there has none; one that cannot be read throws. */
async function namesIn(folder: string): Promise<string[]> {
  try {
    return await readdir(folder);
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
}

export interface ListedChats {
  chats: AntigravityChatFile[];
  /** Chats whose record is there but cannot be examined. */
  faults: { id: string; error: unknown }[];
}

/** Every chat of the store that has a full record. */
export async function listAntigravityChats(store: AntigravityStore): Promise<ListedChats> {
  const ids = (await namesIn(join(store.root, "brain"))).filter((name) => CHAT_ID.test(name));
  const listed: ListedChats = { chats: [], faults: [] };
  await Promise.all(
    ids.map(async (id) => {
      const path = join(store.root, "brain", id, RECORD);
      try {
        const { size, mtimeMs } = await stat(path);
        listed.chats.push({ id, store, path, size, mtimeMs });
      } catch (error) {
        // intentional-swallow: a chat without a record has nothing to store; others are named.
        if (!isMissing(error)) listed.faults.push({ id, error });
      }
    })
  );
  return listed;
}

/** The lines that are written to their end. The last one may still be on its way. */
export function completeLines(text: string): string[] {
  const lines = text.split("\n");
  // What stands behind the last line break: nothing, or a line without its end.
  lines.pop();
  return lines.filter((line) => line.trim() !== "");
}

/** A program's message is a moment older or younger than the prompt it becomes. */
const SETTLING_MS = 60_000;

/**
 * The lines before the first prompt that is younger than a minute. Until then the app may not have
 * written down that a program sent it, and what a prompt is stored as never changes.
 */
export function settledLines(lines: readonly string[], nowMs: number): string[] {
  const isYoung = (line: string): boolean => {
    if (!line.includes("USER_INPUT")) return false;
    try {
      const { type, created_at } = JSON.parse(line) as { type?: unknown; created_at?: unknown };
      return type === "USER_INPUT" && Date.parse(String(created_at)) > nowMs - SETTLING_MS;
    } catch {
      // intentional-swallow: the reader names a line that is not JSON.
      return false;
    }
  };
  const young = lines.findIndex(isYoung);
  return young === -1 ? [...lines] : lines.slice(0, young);
}

/**
 * Antigravity closes its databases without the side files SQLite needs to open them for reading
 * only, and opening them otherwise would create those in its folder. As `immutable` a database is
 * read as it lies there. With side files there is a writer at work, and a normal read sees them.
 */
function openReadOnly(path: string): Database {
  if (existsSync(`${path}-wal`)) return new Database(path, { readonly: true });
  // Bun's own SQLite (Linux) takes a `file:` address only with this flag, macOS's takes it always.
  const flags = constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI;
  return new Database(`${pathToFileURL(path).href}?immutable=1`, flags);
}

export interface AntigravityChatFacts {
  title?: string;
  /** The first workspace folder. */
  cwd?: string;
  /** The chat that started this one as a helper. */
  parent?: string;
}

const summaryRow = z.object({
  id: z.string(),
  title: z.string(),
  workspaces: z.string(),
  parent: z.string(),
});

function firstFolder(workspaces: string): string | undefined {
  try {
    const [first] = z.array(z.string()).parse(JSON.parse(workspaces));
    return first?.startsWith("file:") ? fileURLToPath(first) : undefined;
  } catch {
    // intentional-swallow: a chat without a readable folder is stored without one.
    return undefined;
  }
}

/** What Antigravity's index says about each chat. @throws if there is none or it cannot be read */
export function readChatFacts(store: AntigravityStore): Map<string, AntigravityChatFacts> {
  const db = openReadOnly(join(store.root, "conversation_summaries.db"));
  try {
    const rows = db
      .query(
        `SELECT conversation_id AS id, title, workspace_uris AS workspaces,
                parent_conversation_id AS parent FROM conversation_summaries`
      )
      .all();
    return new Map(
      z
        .array(summaryRow)
        .parse(rows)
        .map(({ id, title, workspaces, parent }) => {
          const cwd = firstFolder(workspaces);
          return [
            id,
            { ...(title ? { title } : {}), ...(cwd ? { cwd } : {}), ...(parent ? { parent } : {}) },
          ];
        })
    );
  } finally {
    db.close();
  }
}

/** `trajectory_meta.source` of a chat that began in the app's window. Inferred, see the docs. */
const STARTED_IN_THE_WINDOW = 1;

/** @throws if the chat's database is not there or cannot be read */
export function wasStartedInTheWindow({ id, store }: AntigravityChatFile): boolean {
  const db = openReadOnly(join(store.root, "conversations", `${id}.db`));
  try {
    const row = db.query("SELECT source FROM trajectory_meta").get();
    return z.object({ source: z.number() }).parse(row).source === STARTED_IN_THE_WINDOW;
  } finally {
    db.close();
  }
}

const sentMessage = z.object({
  payload: z.object({
    sendMessage: z.object({ recipientId: z.string(), content: z.string() }).optional(),
  }),
});

function messageOf(event: string, file: string | undefined) {
  try {
    return sentMessage.parse(JSON.parse(event)).payload.sendMessage;
  } catch {
    // The parser's own error quotes a word of the message, and this one is logged.
    throw new Error(`Antigravity's record of a sent message cannot be read: ${file}`);
  }
}

/**
 * What helper programs in the app sent, by the chat it went to. The app allows only them to write
 * as the user, and keeps a file of each message.
 * @throws if an event cannot be read, because then nobody can say what was sent
 */
export async function messagesFromPrograms(
  store: AntigravityStore
): Promise<Map<string, Set<string>>> {
  const root = join(store.root, "sidecar_data");
  const folders = (await namesIn(root)).map((program) => join(root, program, "events"));
  const files = (
    await Promise.all(
      folders.map(async (folder) =>
        (await namesIn(folder))
          .filter((name) => name.endsWith(".json"))
          .map((name) => join(folder, name))
      )
    )
  ).flat();
  const sent = new Map<string, Set<string>>();
  const events = await Promise.all(files.map((file) => readFile(file, "utf-8")));
  for (const [place, event] of events.entries()) {
    const message = messageOf(String(event), files[place]);
    if (!message) continue;
    const texts = sent.get(message.recipientId) ?? new Set<string>();
    sent.set(message.recipientId, texts.add(message.content.trim()));
  }
  return sent;
}

export interface PromptEvidence {
  kind: AntigravityStore["kind"];
  /** Another chat started this one. */
  isHelper: boolean;
  startedInTheWindow: boolean;
  /** Texts that helper programs sent to this chat. */
  sentByPrograms: ReadonlySet<string>;
}

/**
 * The keys of the prompts that no program is known to have written. An agent that types into the
 * app's window through screen control leaves the person's record, so its prompts are among them. A
 * prompt to `agy` never counts: a script and a person leave the same record there.
 */
export function promptsTypedByThePerson(
  steps: readonly AntigravityStep[],
  { kind, isHelper, startedInTheWindow, sentByPrograms }: PromptEvidence
): Set<string> {
  if (kind !== "app" || isHelper) return new Set();
  const prompts = steps.filter((step) => step.role === "user");
  const typed = prompts.filter((step, index) => {
    // The first prompt of a chat that a program created came with it.
    if (index === 0 && !startedInTheWindow) return false;
    const { content } = step;
    if (typeof content !== "string" || step.source !== "USER_EXPLICIT") return false;
    return ![...sentByPrograms].some((text) => text !== "" && content.includes(text));
  });
  return new Set(typed.map((step) => step.key));
}
