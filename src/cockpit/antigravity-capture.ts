/**
 * Saves the chats of Google's Antigravity while they run: the desktop app's and the `agy`
 * command's. Off unless `transcriptCapture.antigravity` is on, because its first pass also stores
 * the chats that are already there.
 *
 * A repeated pass and no file watcher: it looks at the size and time of a few hundred files and
 * reads only those that changed, and by ADR-017 a pass is needed in any case. The writer stores a
 * whole chat again for each append, so a long chat is saved less often (`pauseAfterSaving`).
 *
 * ### Covers
 * Lines added while the Cockpit was down, a pass that was cut off, a line written in two parts, a
 * chat that failed before (tried again at every pass, reported once).
 *
 * ### Does NOT cover
 * A record that Antigravity deleted before a pass saw it. A record that it rewrote: the writer
 * refuses it, and it is reported.
 *
 * @see docs/architecture/antigravity.md
 * @see docs/architecture/adr-017-transcript-capture-continuous-watch.md
 */
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { and, eq, sql } from "drizzle-orm";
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
import { readAntigravitySteps } from "@minsky/domain/transcripts/antigravity-steps";
import {
  antigravityStores,
  completeLines,
  listAntigravityChats,
  messagesFromPrograms,
  promptsTypedByThePerson,
  readChatFacts,
  wasStartedInTheWindow,
  type AntigravityChatFacts,
  type AntigravityChatFile,
  type AntigravityStore,
} from "@minsky/domain/transcripts/antigravity-store";
import { isSchemaBehind, refreshSchemaReadinessFromDb } from "./schema-readiness";
import { getSharedPersistenceService } from "./shared-persistence";
import { createIntervalSweeper, type SweepTickResult } from "./sweepers";

const PASS_INTERVAL_MS = 30_000;
const MEGABYTE = 1_000_000;
const LONGEST_PAUSE_MS = 5 * 60_000;
/** How long a new chat may be missing from Antigravity's index before it is saved without facts. */
const INDEX_WAIT_MS = 10 * 60_000;

/** The time between two saves of a chat: a pass for each megabyte. */
export function pauseAfterSaving(size: number): number {
  return Math.min(LONGEST_PAUSE_MS, Math.max(1, size / MEGABYTE) * PASS_INTERVAL_MS);
}

/** What the pass reads of Antigravity. */
export interface AntigravityFiles {
  stores: AntigravityStore[];
  chats: (store: AntigravityStore) => Promise<AntigravityChatFile[]>;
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

/** Where the chats go. */
export interface ChatStorage {
  /** The keys of the chat's stored prompts, and whether each counts as the person's. */
  storedPrompts: (id: ConversationId) => Promise<Map<string, boolean>>;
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
    async storedPrompts(id) {
      const rows = await db
        .select({
          key: sql<string>`${transcriptLinesTable.line}->>'uuid'`,
          origin: sql<string | null>`${transcriptLinesTable.line}->'origin'->>'kind'`,
        })
        .from(transcriptLinesTable)
        .where(
          and(
            eq(transcriptLinesTable.agentSessionId, id),
            eq(transcriptLinesTable.lineType, "user")
          )
        );
      return new Map(rows.map(({ key, origin }) => [key, origin === "human"]));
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
  /** Size and time of the file at the last good save. */
  stamp?: string;
  /** No save before this moment. */
  notBefore: number;
  firstSeen: number;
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
    for (const store of this.files.stores) {
      const chats = await this.files.chats(store);
      result.seen += chats.length;
      const changed = chats.filter((chat) => this.stateOf(chat).stamp !== stampOf(chat));
      // Without a change neither the index nor the events are opened.
      if (changed.length === 0) continue;
      const about = await this.about(store, result);
      for (const chat of changed) {
        if (signal?.aborted) return result;
        await this.saveOne(chat, about, storage, result);
      }
    }
    return result;
  }

  private stateOf(chat: AntigravityChatFile): ChatState {
    const known = this.states.get(chat.path);
    if (known) return known;
    const state = { notBefore: 0, firstSeen: this.nowMs() };
    this.states.set(chat.path, state);
    return state;
  }

  /** The index and the programs' messages. Without them chats are saved and prove no author. */
  private async about(store: AntigravityStore, result: CapturePass) {
    const fault = (what: string, error: unknown): undefined => {
      result.failed.push({ id: `${store.kind}: ${what}`, reason: getLoggableErrorSummary(error) });
      return undefined;
    };
    let facts: Map<string, AntigravityChatFacts> | undefined;
    try {
      facts = this.files.facts(store);
    } catch (error) {
      // intentional-swallow: reported in `failed`, and each chat waits for the index for a while.
      facts = fault("index", error);
    }
    const sent = await this.files
      .fromPrograms(store)
      .catch((error: unknown) => fault("messages from programs", error));
    return { facts, sent };
  }

  private async saveOne(
    chat: AntigravityChatFile,
    about: Awaited<ReturnType<AntigravityCapture["about"]>>,
    storage: ChatStorage,
    result: CapturePass
  ): Promise<void> {
    const state = this.stateOf(chat);
    const facts = about.facts?.get(chat.id);
    const waitsForIndex = !facts && this.nowMs() - state.firstSeen < INDEX_WAIT_MS;
    if (waitsForIndex || this.nowMs() < state.notBefore) {
      result.waiting++;
      return;
    }
    const id = chat.id as ConversationId;
    try {
      const records = completeLines(await this.files.text(chat));
      if (records.length > 0) {
        const typed = await this.typedByThePerson(chat, records, facts, about.sent, storage);
        result.appended += await storage.save(id, records, typed, facts ?? {});
        result.saved++;
      }
      state.stamp = stampOf(chat);
      state.notBefore = this.nowMs() + pauseAfterSaving(chat.size);
    } catch (error) {
      if (classifyConnectionFailure(error).kind !== "unknown") throw error;
      result.failed.push({ id: chat.id, reason: getLoggableErrorSummary(error) });
    }
  }

  /**
   * The prompts that count as the person's. What a stored prompt was marked as stays: the traces
   * it was judged by may be gone by now, and a stored line never changes.
   */
  private async typedByThePerson(
    chat: AntigravityChatFile,
    records: string[],
    facts: AntigravityChatFacts | undefined,
    sent: Map<string, Set<string>> | undefined,
    storage: ChatStorage
  ): Promise<Set<string>> {
    const stored = await storage.storedPrompts(chat.id as ConversationId);
    const typed = new Set([...stored].filter(([, isPersons]) => isPersons).map(([key]) => key));
    if (chat.store.kind !== "app" || !facts || !sent) return typed;
    const { steps } = readAntigravitySteps(chat.id, records);
    const proven = promptsTypedByThePerson(steps, {
      kind: chat.store.kind,
      isHelper: facts.parent !== undefined,
      startedInTheWindow: this.startedInTheWindow(chat),
      sentByPrograms: sent.get(chat.id) ?? new Set(),
    });
    for (const key of proven) if (!stored.has(key)) typed.add(key);
    return typed;
  }

  private startedInTheWindow(chat: AntigravityChatFile): boolean {
    try {
      return this.files.startedInTheWindow(chat);
    } catch (error) {
      // Its first prompt then counts as nobody's.
      log.debug("cockpit: antigravity capture: no word on how a chat was started", {
        chat: chat.id,
        error: getLoggableErrorSummary(error),
      });
      return false;
    }
  }
}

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
