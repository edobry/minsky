/**
 * After a compaction, hand the chat its goal, its limits and the person's own words.
 *
 * `session-start.ts` calls this, and it answers only a start whose source is `compact`.
 * The summary a compaction leaves is written by a model, and loses what the person said
 * and what was ruled out. This puts those back from two files no model wrote in that
 * moment: the chat's note for compactions, and the chat's own file. Without a note it
 * shows what the person typed. It also names the main goal set for the chat.
 *
 * It never blocks and never throws: any failure hands the chat nothing and leaves a line
 * in the log. Page: docs/architecture/hooks/compaction-note-context.md
 */
import { appendFileSync, chmodSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import {
  afterCompactionText,
  codexContactAfterCheck,
  sectionMarks,
  unchangedSince,
  type CompactionLogLine,
  type Unchanged,
} from "../../packages/domain/src/compact-note/after-compaction";
import {
  findCompactNote,
  holdsChatLine,
  noteCommand,
  typedMessages,
  type CompactNote,
} from "../../packages/domain/src/compact-note/compact-note";
import { listLiveConversations } from "../../packages/domain/src/conversation-run-state/claude-code-session-roster";
import { getLoggableErrorSummary } from "../../packages/domain/src/errors/index";
import type { AuditMessage } from "../../packages/domain/src/request-audit/messages";
import { chatMainGoal, type ChatMainGoal } from "../../packages/domain/src/watch/chat-main-goal";
import { getMinskyStateDirWithOverride } from "../../packages/shared/src/paths";

import { describeProviderResolutionFailure, ensureHookDomainBootstrap } from "./domain-bootstrap";
import { deriveHookRepoRoot, type HookOutput } from "./types";

/** What a start hook is given, as far as this needs it. */
export interface CompactionStart {
  session_id?: unknown;
  source?: unknown;
  transcript_path?: unknown;
  /** Set when a worker compacted. Its `session_id` and `transcript_path` are the chat's. */
  agent_id?: unknown;
}

interface ChatText {
  /** Every readable copy contributes typed messages. */
  all: string;
  /** Only the file the hook named can establish which turn is open. */
  current: string | undefined;
}

export interface CompactionDeps {
  findNote(chatId: string): CompactNote;
  /** The text of the chat's file, which the hook's input may name. Throws when there is none. */
  readTranscript(chatId: string, named: string | undefined): ChatText;
  /** Never throws: what cannot be looked up is "not looked up". */
  mainGoal(chatId: string): Promise<ChatMainGoal>;
  /** The lines written by earlier compactions; "" when there are none yet. */
  readLog(): string;
  appendLog(line: CompactionLogLine): void;
  /** The note script, ready to run. */
  noteCommand: string;
  now(): Date;
}

/**
 * How long the lookup of the main goal may take. The two hooks registered here for the
 * compaction itself are given five seconds each, and a chat waits for this one before
 * its first step. Measured on one machine with a local database: under 0.2 seconds.
 * `domain-bootstrap.ts` records 3.3 to 5.5 seconds for opening a remote database from
 * a hook: there a first lookup often ends as "not looked up", which the text says and
 * the log counts (`mainGoal`).
 */
const MAIN_GOAL_TIME_MS = 5000;
const LOG_FILE = "compaction-note-log.jsonl";

const reasonOf = (error: unknown): string => getLoggableErrorSummary(error);

/** What the person typed, or why that could not be read. One unreadable file is no failure. */
function transcriptContext(
  chatId: string,
  named: unknown,
  deps: CompactionDeps
): { typed: AuditMessage[] | { unread: string }; contactAfterCheck: boolean } {
  try {
    const path = typeof named === "string" && named !== "" ? named : undefined;
    const { all, current } = deps.readTranscript(chatId, path);
    return {
      typed: typedMessages(chatId, all),
      contactAfterCheck: current !== undefined && codexContactAfterCheck(current),
    };
  } catch (error) {
    return { typed: { unread: reasonOf(error) }, contactAfterCheck: false };
  }
}

function unchangedIn(note: CompactNote, chatId: string, deps: CompactionDeps): Unchanged {
  if (note.kind !== "note") return { goal: null, limits: null };
  try {
    return unchangedSince(deps.readLog(), chatId, sectionMarks(note.text));
  } catch (error) {
    // Without the log, since when is unknown. The text says so: "not seen before" is
    // what a chat's first compaction says, and would be untrue here.
    return { goal: null, limits: null, unread: reasonOf(error) };
  }
}

function log(line: CompactionLogLine, deps: CompactionDeps): void {
  try {
    deps.appendLog(line);
  } catch {
    // intentional-swallow: the log is a record of what was shown. A chat that was just
    // compacted needs the text more than the record needs the line.
  }
}

/**
 * The start context for a chat that was just compacted, or null for every other start.
 *
 * A worker's compaction is one of the others: handed the chat's note, it would take up the
 * chat's work a second time. Only an input without `agent_id` is the chat's; a value that
 * cannot be read as an id is not taken for its absence.
 */
export async function compactionNoteContext(
  input: CompactionStart | null | undefined,
  deps: CompactionDeps = realCompactionDeps()
): Promise<HookOutput | null> {
  if (input?.source !== "compact" || input.agent_id !== undefined) return null;
  const chatId = input.session_id;
  if (typeof chatId !== "string" || !/^[\w-]+$/.test(chatId)) return null;

  const started = deps.now();
  const line = { at: started.toISOString(), chat: chatId };
  const took = () => deps.now().getTime() - started.getTime();
  try {
    const note = deps.findNote(chatId);
    const { typed, contactAfterCheck } = transcriptContext(chatId, input.transcript_path, deps);
    const mainGoal = await deps.mainGoal(chatId);
    const unchanged = unchangedIn(note, chatId, deps);
    const shown = afterCompactionText({
      chatId,
      note,
      typed,
      contactAfterCheck,
      mainGoal,
      unchanged,
      noteCommand: deps.noteCommand,
    });
    const reasons = [
      ...("unread" in typed ? [typed.unread] : []),
      ...(mainGoal.kind === "not-looked-up" ? [mainGoal.reason] : []),
      ...(unchanged.unread === undefined ? [] : [`the log: ${unchanged.unread}`]),
    ];
    log(
      {
        ...line,
        kind: shown.kind,
        bytes: shown.bytes,
        leftOut: shown.leftOut,
        ms: took(),
        mainGoal: mainGoal.kind,
        ...(note.kind === "note" ? sectionMarks(note.text) : {}),
        ...(reasons.length > 0 ? { reason: reasons.join("; ") } : {}),
      },
      deps
    );
    return { hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: shown.text } };
  } catch (error) {
    log(
      { ...line, kind: "failed", bytes: 0, leftOut: [], ms: took(), reason: reasonOf(error) },
      deps
    );
    return null;
  }
}

/** The files of a chat, as far as reading them needs. */
export interface ChatFiles {
  /** The folder that holds one folder per project, each with its chats' files. */
  projects: string;
  /** The names in a folder; none when it is no folder. */
  list(dir: string): string[];
  /** Throws when the file cannot be read. */
  read(path: string): string;
}

/**
 * Everything said in a chat: the file the hook names, and every other copy of the chat
 * below the projects folder, as the note script reads it. A copy that cannot be read,
 * or that holds no line of a chat, is passed over while another one is good. With no
 * good copy it throws: an empty or broken file is no record that nothing was typed.
 */
export function chatFileText(
  chatId: string,
  named: string | undefined,
  files: ChatFiles
): ChatText {
  const copies = files
    .list(files.projects)
    .map((project) => join(files.projects, project, `${chatId}.jsonl`));
  let current: string | undefined;
  const texts: string[] = [];
  const broken: string[] = [];
  for (const path of new Set([...(named === undefined ? [] : [named]), ...copies])) {
    let text: string;
    try {
      text = files.read(path);
    } catch {
      continue; // intentional-swallow: most projects hold no copy; none at all is the error below
    }
    if (holdsChatLine(text)) {
      texts.push(text);
      if (path === named) current = text;
    } else broken.push(`${path} holds no line of a chat`);
  }
  if (texts.length > 0) return { all: texts.join("\n"), current };
  throw new Error(
    broken.length > 0 ? broken.join("; ") : `no file of chat ${chatId} below ${files.projects}`
  );
}

/**
 * Closes what a lookup opened once the lookup is over, also when it opens only after
 * that: a database that answers after the time limit must not stay open.
 */
export function closeWhenOver() {
  let over = false;
  const open: Array<() => void> = [];
  return {
    opened(close: () => void): void {
      if (over) close();
      else open.push(close);
    },
    finish(): void {
      over = true;
      for (const close of open.splice(0)) close();
    },
  };
}

const realFiles = (): ChatFiles => ({
  projects: join(process.env["CLAUDE_CONFIG_DIR"] ?? join(homedir(), ".claude"), "projects"),
  list(dir) {
    try {
      return readdirSync(dir);
    } catch {
      return []; // intentional-swallow: a missing folder holds no names, and the caller reports it
    }
  },
  read: (path) => readFileSync(path, "utf8"),
});

/**
 * The main goal from the list of running chats and the task database. The database is
 * opened only for a chat that has a name, since the mark names the chat by its name.
 */
async function lookUpMainGoal(chatId: string, repoRoot: string, now: Date): Promise<ChatMainGoal> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const closing = closeWhenOver();

  const open = async () => {
    const bootstrap = await ensureHookDomainBootstrap();
    if (!bootstrap.ok) throw new Error(`domain bootstrap failed: ${bootstrap.error}`);
    // Loaded here and not at the top: the database code is most of this hook's start-up
    // time, and a chat without a name never needs it.
    const [{ resolvePersistenceProviderOrError }, { isSqlCapable }, tasks, graph, lines, goals] =
      await Promise.all([
        import("../../packages/domain/src/persistence/factory"),
        import("../../packages/domain/src/persistence/types"),
        import("../../packages/domain/src/tasks/taskService"),
        import("../../packages/domain/src/tasks/task-graph-service"),
        import("../../packages/domain/src/tasks/direction-lines"),
        import("../../packages/domain/src/watch/standing-goals-readers"),
      ]);
    const resolution = await resolvePersistenceProviderOrError();
    if (!resolution.ok) throw new Error(describeProviderResolutionFailure(resolution));
    const { provider } = resolution;
    // Not awaited: a database that does not answer must not hold the chat's start.
    closing.opened(() => void provider.close().catch(() => undefined));
    const db = isSqlCapable(provider) ? await provider.getDatabaseConnection() : null;
    if (!db) throw new Error("the task store has no SQL connection");
    const taskService = await tasks.createConfiguredTaskService({
      workspacePath: repoRoot,
      persistenceProvider: provider,
    });
    return {
      marked: () => goals.queryMarkedTasks(db),
      lines: (taskId: string) =>
        lines.directionLinesFor(
          taskId,
          { taskService, graph: new graph.TaskGraphService(db) },
          { now }
        ),
    };
  };
  let opened: ReturnType<typeof open> | undefined;
  const database = () => (opened ??= open());

  try {
    return await chatMainGoal(chatId, {
      async chatName(id) {
        const roster = await listLiveConversations();
        if (!roster.ok) throw new Error(roster.reason);
        return roster.conversations.find((chat) => chat.conversationId === id)?.name ?? null;
      },
      markedTasks: async () => (await database()).marked(),
      directionLines: async (taskId) => (await database()).lines(taskId),
      timeUp: () =>
        new Promise((resolve) => {
          timer = setTimeout(resolve, MAIN_GOAL_TIME_MS);
        }),
    });
  } finally {
    clearTimeout(timer);
    closing.finish();
  }
}

/** The files, the database and the clock of this machine. */
export function realCompactionDeps(): CompactionDeps {
  const stateDir = getMinskyStateDirWithOverride();
  const logPath = join(stateDir, LOG_FILE);
  const repoRoot = deriveHookRepoRoot();
  return {
    findNote: (chatId) => findCompactNote(chatId, { stateDir }),
    readTranscript: (chatId, named) => chatFileText(chatId, named, realFiles()),
    mainGoal: (chatId) => lookUpMainGoal(chatId, repoRoot, new Date()),
    readLog() {
      try {
        return readFileSync(logPath, "utf8");
      } catch (error) {
        if ((error as { code?: unknown } | null)?.code === "ENOENT") return "";
        throw error;
      }
    },
    appendLog(line) {
      mkdirSync(stateDir, { recursive: true });
      appendFileSync(logPath, `${JSON.stringify(line)}\n`, { mode: 0o600 });
      chmodSync(logPath, 0o600); // the mode above counts only for a new file
    },
    noteCommand: noteCommand(repoRoot),
    now: () => new Date(),
  };
}
