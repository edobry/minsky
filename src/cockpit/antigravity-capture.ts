/**
 * Saves the chats of Google's Antigravity while they run: the desktop app's and the `agy`
 * command's. Off unless `transcriptCapture.antigravity` is on, because its first pass also stores
 * the chats that are already there.
 *
 * A repeated pass and no file watcher: it looks at the size and time of a few hundred files and
 * reads only those that changed, and by ADR-017 a pass is needed in any case. Postgres writes the
 * stored transcript of a chat anew for each append, so a long chat is saved less often
 * (`pauseAfterSaving`).
 *
 * ### Covers
 * Lines added while the Cockpit was down, a pass that was cut off, a line written in two parts, a
 * chat that failed before (tried again after five minutes, then less and less often).
 *
 * ### Does NOT cover
 * A record that Antigravity deleted before a pass saw it. A record that it rewrote: the writer
 * refuses it, and it is reported.
 *
 * @see docs/architecture/antigravity.md
 * @see docs/architecture/adr-017-transcript-capture-continuous-watch.md
 */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { inArray, sql } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { log } from "@minsky/shared/logger";
import { getConfiguration } from "@minsky/domain/configuration/index";
import { getLoggableErrorSummary } from "@minsky/domain/errors/index";
import type { ConversationId } from "@minsky/domain/ids";
import { classifyConnectionFailure } from "@minsky/domain/persistence/connection-failure";
import { isSqlCapable } from "@minsky/domain/persistence/types";
import { transcriptLinesTable } from "@minsky/domain/storage/schemas/transcript-lines-schema";
import { resolveIngestProjectId } from "@minsky/domain/transcripts/agent-transcript-ingest-service";
import {
  ingestAntigravityConversation,
  type StoredChatFacts,
} from "@minsky/domain/transcripts/antigravity-ingest";
import {
  readAntigravitySteps,
  type AntigravityStep,
} from "@minsky/domain/transcripts/antigravity-steps";
import {
  antigravityStores,
  completeLines,
  listAntigravityChats,
  messagesFromPrograms,
  promptsTypedByThePerson,
  readChatFacts,
  settledLines,
  wasStartedInTheWindow,
  type AntigravityChatFacts,
  type AntigravityChatFile,
  type AntigravityStore,
  type ListedChats,
} from "@minsky/domain/transcripts/antigravity-store";
import { isSchemaBehind, refreshSchemaReadinessFromDb } from "./schema-readiness";
import { getSharedPersistenceService } from "./shared-persistence";
import { createIntervalSweeper, type SweepTickResult } from "./sweepers";

const PASS_INTERVAL_MS = 30_000;
const MEGABYTE = 1_000_000;
const LONGEST_PAUSE_MS = 5 * 60_000;
/**
 * How long a chat waits for what Antigravity knows about it: its place in the index, how it began,
 * what programs sent. After that it is saved without, and its prompts count as nobody's.
 */
const FACTS_WAIT_MS = 10 * 60_000;
const FIRST_RETRY_MS = 5 * 60_000;
const LONGEST_RETRY_MS = 60 * 60_000;

/** The time between two saves of a chat: a pass for each megabyte. */
export function pauseAfterSaving(size: number): number {
  return Math.min(LONGEST_PAUSE_MS, Math.max(1, size / MEGABYTE) * PASS_INTERVAL_MS);
}

/** What the pass reads of Antigravity. */
export interface AntigravityFiles {
  stores: AntigravityStore[];
  chats: (store: AntigravityStore) => Promise<ListedChats>;
  text: (chat: AntigravityChatFile) => Promise<string>;
  facts: (store: AntigravityStore) => Map<string, AntigravityChatFacts>;
  startedInTheWindow: (chat: AntigravityChatFile) => boolean;
  fromPrograms: (store: AntigravityStore) => Promise<Map<string, Set<string>>>;
}

export const antigravityFiles = (home: string = homedir()): AntigravityFiles => ({
  stores: antigravityStores(home),
  chats: listAntigravityChats,
  text: async ({ path }) => String(await readFile(path, "utf-8")),
  facts: readChatFacts,
  startedInTheWindow: wasStartedInTheWindow,
  fromPrograms: messagesFromPrograms,
});

/** One value for the raw steps of a chat, in their order. */
export const digestOf = (keys: readonly string[]): string =>
  createHash("md5").update(keys.join(",")).digest("hex");

/** Where the chats go. */
export interface ChatStorage {
  /** For each of these chats that is stored: {@link digestOf} the keys of its lines. */
  storedDigests: (ids: ConversationId[]) => Promise<Map<string, string>>;
  /** @returns how many lines were new */
  save: (
    id: ConversationId,
    records: string[],
    typedByThePerson: ReadonlySet<string>,
    facts: { cwd?: string; title?: string }
  ) => Promise<number>;
}

export function databaseStorage(db: PostgresJsDatabase): ChatStorage {
  return {
    async storedDigests(ids) {
      const { agentSessionId, line, lineOrdinal } = transcriptLinesTable;
      const rows = await db
        .select({
          id: agentSessionId,
          digest: sql<string>`md5(string_agg(${line}->>'uuid', ',' ORDER BY ${lineOrdinal}))`,
        })
        .from(transcriptLinesTable)
        .where(inArray(agentSessionId, ids))
        .groupBy(agentSessionId);
      return new Map(rows.map(({ id, digest }) => [id as string, digest]));
    },
    async save(id, records, typedByThePerson, { cwd, title }) {
      const projectId = await resolveIngestProjectId(cwd, db);
      const facts: StoredChatFacts = {
        ...(cwd ? { cwd } : {}),
        ...(title ? { title } : {}),
        ...(projectId ? { projectId } : {}),
      };
      const saved = await ingestAntigravityConversation(db, id, records, typedByThePerson, facts);
      return saved.appended;
    },
  };
}

export interface CapturePass {
  /** Chats with a record. */
  seen: number;
  /** Chats that were read and are now stored to their last complete line. */
  saved: number;
  /** Lines that were new. */
  appended: number;
  /** Chats put off: not in the index yet, or saved a moment ago. */
  waiting: number;
  failed: { id: string; reason: string }[];
}

interface ChatState {
  /** Size and time of the file when all of it was stored. */
  stamp?: string;
  /** Not looked at before this moment. */
  notBefore: number;
  /** Since when something that Antigravity knows about the chat has been missing. */
  doubtSince?: number;
  /** It was compared with what is stored, once since the start. */
  isCompared?: boolean;
  /** Why the last try failed, and how many failed in a row. */
  fault?: { reason: string; times: number };
}

/** What a pass knows about the chats of a store. */
interface About {
  /** When the pass began. */
  begun: number;
  index?: Map<string, AntigravityChatFacts>;
  stored: Map<string, string>;
  /**
   * What programs sent, read once and after `begun`. A prompt counts as settled a minute before
   * `begun`, so what a program sent for it is written down by the time this is read.
   */
  sent: () => Promise<Map<string, Set<string>>>;
}

/** The first call's answer for every call, a failure as well. */
function once<T>(read: () => Promise<T>): () => Promise<T> {
  let answer: Promise<T> | undefined;
  return () => (answer ??= read());
}

/** The prompts that count as the person's, and what is missing to say so for sure. */
interface Proof {
  typed: Set<string>;
  missing?: unknown;
}

export class AntigravityCapture {
  private readonly states = new Map<string, ChatState>();

  constructor(
    private readonly files: AntigravityFiles,
    private readonly nowMs: () => number = Date.now
  ) {}

  /**
   * Saves what changed since the last pass.
   * @throws when the database cannot be reached: the rest would fail the same way
   */
  async pass(storage: ChatStorage, signal?: AbortSignal): Promise<CapturePass> {
    const result: CapturePass = { seen: 0, saved: 0, appended: 0, waiting: 0, failed: [] };
    const begun = this.nowMs();
    for (const store of this.files.stores) {
      const { chats, faults } = await this.files.chats(store);
      for (const { id, error } of faults) result.failed.push({ id, reason: summary(error) });
      result.seen += chats.length;
      const changed = chats.filter((chat) => this.stateOf(chat).stamp !== stampOf(chat));
      const due = changed.filter((chat) => this.stateOf(chat).notBefore <= this.nowMs());
      result.waiting += changed.length - due.length;
      // A chat that failed stays named until it is stored.
      for (const chat of changed) {
        const { fault } = this.stateOf(chat);
        if (fault && !due.includes(chat)) result.failed.push({ id: chat.id, reason: fault.reason });
      }
      // Without a chat to look at, the index is not opened either.
      if (due.length === 0) continue;
      // Once for each chat after a start, so that stored chats cost no transaction of their own.
      const unknown = due.filter((chat) => !this.stateOf(chat).isCompared);
      const about: About = {
        begun,
        index: this.factsOf(store, result),
        stored: unknown.length
          ? await storage.storedDigests(unknown.map(({ id }) => id as ConversationId))
          : new Map(),
        sent: once(() => this.files.fromPrograms(store)),
      };
      for (const chat of due) {
        if (signal?.aborted) return result;
        await this.look(chat, about, storage, result);
      }
    }
    return result;
  }

  private stateOf(chat: AntigravityChatFile): ChatState {
    const known = this.states.get(chat.path);
    if (known) return known;
    const state = { notBefore: 0 };
    this.states.set(chat.path, state);
    return state;
  }

  private factsOf(
    store: AntigravityStore,
    result: CapturePass
  ): Map<string, AntigravityChatFacts> | undefined {
    try {
      return this.files.facts(store);
    } catch (error) {
      // intentional-swallow: named in `failed`, and the chats wait for the index for a while.
      result.failed.push({ id: `${store.kind}: index`, reason: summary(error) });
      return undefined;
    }
  }

  /** Reads a chat that changed, and saves it unless it has to wait. */
  private async look(
    chat: AntigravityChatFile,
    about: About,
    storage: ChatStorage,
    result: CapturePass
  ): Promise<void> {
    const state = this.stateOf(chat);
    const now = this.nowMs();
    try {
      const lines = completeLines(await this.files.text(chat));
      const records = chat.store.kind === "app" ? settledLines(lines, about.begun) : lines;
      const { steps, diagnostics } = readAntigravitySteps(chat.id, records);
      const facts = about.index?.get(chat.id);
      const proof = await this.proofOf(chat, steps, facts, about.sent);
      if (facts && proof.missing === undefined) state.doubtSince = undefined;
      else {
        state.doubtSince ??= now;
        if (now - state.doubtSince < FACTS_WAIT_MS) {
          if (proof.missing !== undefined)
            result.failed.push({ id: chat.id, reason: summary(proof.missing) });
          result.waiting++;
          return;
        }
      }
      const isStored =
        !state.isCompared &&
        diagnostics.malformed === 0 &&
        about.stored.get(chat.id) === digestOf(steps.map((step) => step.key));
      if (records.length > 0 && !isStored) {
        const id = chat.id as ConversationId;
        result.appended += await storage.save(id, records, proof.typed, facts ?? {});
        result.saved++;
      }
      state.isCompared = true;
      state.fault = undefined;
      // Lines that were held back are looked at again without a change of the file.
      if (records.length === lines.length) state.stamp = stampOf(chat);
      state.notBefore = isStored ? 0 : now + pauseAfterSaving(chat.size);
    } catch (error) {
      if (classifyConnectionFailure(error).kind !== "unknown") throw error;
      const times = (state.fault?.times ?? 0) + 1;
      state.fault = { reason: summary(error), times };
      state.notBefore = now + Math.min(LONGEST_RETRY_MS, FIRST_RETRY_MS * 2 ** (times - 1));
      result.failed.push({ id: chat.id, reason: state.fault.reason });
    }
  }

  private async proofOf(
    chat: AntigravityChatFile,
    steps: readonly AntigravityStep[],
    facts: AntigravityChatFacts | undefined,
    messagesSent: About["sent"]
  ): Promise<Proof> {
    const { store } = chat;
    if (store.kind !== "app" || !facts || !steps.some((step) => step.role === "user"))
      return { typed: new Set() };
    try {
      const sent = await messagesSent();
      const typed = promptsTypedByThePerson(steps, {
        kind: store.kind,
        isHelper: facts.parent !== undefined,
        startedInTheWindow: this.files.startedInTheWindow(chat),
        sentByPrograms: sent.get(chat.id) ?? new Set(),
      });
      return { typed };
    } catch (error) {
      // intentional-swallow: the caller waits, names it, and in the end saves without a proof.
      return { typed: new Set(), missing: error };
    }
  }
}

const summary = (error: unknown): string => getLoggableErrorSummary(error);

const stampOf = ({ size, mtimeMs }: AntigravityChatFile) => `${size}:${mtimeMs}`;

/** Starts the pass if the configuration asks for it. @returns stop function */
export function startAntigravityCapture(
  isOn: boolean = getConfiguration().transcriptCapture.antigravity
): () => void {
  if (!isOn) return () => {};
  const capture = new AntigravityCapture(antigravityFiles());
  /** Faults already reported, so that a chat that keeps failing is not reported at each pass. */
  let reported = new Set<string>();
  return createIntervalSweeper({
    name: "antigravity chat capture",
    intervalMs: PASS_INTERVAL_MS,
    tick: async (signal): Promise<SweepTickResult> => {
      const provider = (await getSharedPersistenceService()).getProvider();
      if (!isSqlCapable(provider)) return { ok: false };
      await refreshSchemaReadinessFromDb();
      if (isSchemaBehind()) return { ok: false };
      const db = await provider.getDatabaseConnection();
      const { failed, ...counts } = await capture.pass(databaseStorage(db), signal);
      if (counts.appended > 0) log.debug("cockpit: antigravity chats saved", { ...counts });
      const faults = failed.map(({ id, reason }) => `${id}: ${reason}`);
      for (const fault of faults.filter((text) => !reported.has(text))) {
        log.warn("cockpit: an Antigravity chat was not saved", { fault });
      }
      reported = new Set(faults);
      return { ok: failed.length === 0 };
    },
  });
}
