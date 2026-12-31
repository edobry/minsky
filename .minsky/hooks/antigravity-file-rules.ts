#!/usr/bin/env bun
/**
 * Adds the rules tied to a file to the result of Antigravity's own file tools.
 *
 * Claude Code loads a rule with `paths` by itself, and Minsky's file tools bring the matching rules
 * in every app. Antigravity's `read_file`, `write_file` and `edit_file` bring none. The translator
 * (`antigravity-bridge.ts`) starts this script after such a call and puts what it says below the
 * result. The choice of rules is that of Minsky's file tools.
 *
 * A script of its own because it needs installed packages, which the translator must not. When it
 * fails, the result stays as it was and the translator logs the reason.
 *
 * @see docs/architecture/antigravity.md
 */

import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { getLoggableErrorSummary } from "../../packages/domain/src/errors/index";
import {
  createScopedRuleDelivery,
  scopedRuleDeliveryDisabled,
  type ScopedRulesBlock,
  type ShownEntries,
  type ShownStore,
} from "../../packages/domain/src/session/scoped-rule-delivery";
import { defaultScopedRuleLoader } from "../../packages/domain/src/session/scoped-rules";
import { getSessionsDir } from "../../packages/shared/src/paths";
import { readInput, writeOutput } from "./types";

/** What the translator sends, as far as it is used here. */
export interface FileRulesInput {
  session_id: string;
  /** The helper agent that made the call. It has a chat, a record and a scratch folder of its own. */
  agent_id?: string;
  tool_input: Record<string, unknown>;
  tool_response?: unknown;
  antigravity?: {
    /** The scratch folder of the chat that made the call. */
    scratch?: string;
    /** That chat's record, one JSON object per line. */
    record?: string;
  };
}

export interface Places {
  /** The checkout the hooks belong to. */
  projectDir: string;
  /** Minsky's folder of workspaces. */
  sessionsDir: string;
}

/**
 * The result and the rules that come whole, as in the answers of Minsky's file tools. The headings
 * and the rules that come as a path add a few thousand characters.
 */
const ANSWER_CHAR_LIMIT = 40_000;

const NOTE =
  "Project rules for files matching the listed paths. Each comes once in this chat, and again after " +
  "the chat was condensed. They are not part of the result above: follow them, do not copy them " +
  "into a file.";

const SHOWN_FILE = "minsky-rules-shown.json";
const LOCK_FILE = "minsky-rules.lock";
const LOCK_TRY_MS = 20;
const LOCK_WAIT_MS = 1_000;
/** Longer than the work under the lock takes. Its owner was stopped. */
const LOCK_STALE_MS = 3_000;

const real = (path: string): string | undefined => {
  try {
    return realpathSync(path);
  } catch {
    // intentional-swallow: a path that leads nowhere belongs to no project.
    return undefined;
  }
};

/**
 * The checkout whose rules apply to a file: the hooks' own project or a Minsky workspace. Any other
 * checkout has none here, because a rule is an instruction and its text may come from anybody.
 */
export function projectOf(file: string, places: Places): string | undefined {
  const start = real(file);
  if (start === undefined) return undefined;
  let root = dirname(start);
  while (!existsSync(join(root, ".git"))) {
    if (dirname(root) === root) return undefined;
    root = dirname(root);
  }
  const known = root === real(places.projectDir) || dirname(root) === real(places.sessionsDir);
  return known ? root : undefined;
}

/** When the chat with this record was last condensed, in milliseconds. 0 when it never was. */
export function lastCondensed(record: string): number {
  const mark = '"type":"CHECKPOINT"';
  for (let end = record.length; end > 0; ) {
    const at = record.lastIndexOf(mark, end);
    if (at < 0) return 0;
    const start = record.lastIndexOf("\n", at) + 1;
    const stop = record.indexOf("\n", at);
    try {
      const line = JSON.parse(record.slice(start, stop < 0 ? undefined : stop)) as {
        type?: unknown;
        created_at?: unknown;
      };
      const time = typeof line.created_at === "string" ? Date.parse(line.created_at) : NaN;
      if (line.type === "CHECKPOINT" && Number.isFinite(time)) return time;
    } catch {
      // intentional-swallow: a line still being written; an earlier one may be whole.
    }
    end = start - 1;
  }
  return 0;
}

/**
 * One small file for the whole chat, so a rule comes once whichever workspace a file is in.
 * A file that cannot be read as JSON is removed: this call fails, and the next one starts anew.
 */
function shownIn(file: string): ShownStore {
  return {
    get() {
      if (!existsSync(file)) return {};
      const text = String(readFileSync(file, "utf-8"));
      try {
        const parsed: unknown = JSON.parse(text);
        return parsed !== null && typeof parsed === "object" ? (parsed as ShownEntries) : {};
      } catch (error) {
        rmSync(file, { force: true });
        throw error;
      }
    },
    put(_key, entries) {
      // In one step, because the translator may stop this program at any moment.
      const next = `${file}.${randomUUID()}`;
      try {
        writeFileSync(next, JSON.stringify(entries));
        renameSync(next, file);
      } finally {
        rmSync(next, { force: true });
      }
    },
  };
}

const ageOf = (file: string): number => {
  const since = statSync(file, { throwIfNoEntry: false })?.mtimeMs;
  return since === undefined ? 0 : Date.now() - since;
};

/** Takes away a lock whose owner was stopped. Of several callers one gets it. */
function removeStale(lock: string): void {
  if (ageOf(lock) <= LOCK_STALE_MS) return;
  const taken = `${lock}.${randomUUID()}`;
  try {
    renameSync(lock, taken);
    // Another caller was faster, and this is already the next owner's.
    if (ageOf(taken) <= LOCK_STALE_MS) renameSync(taken, lock);
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") throw error;
  } finally {
    rmSync(taken, { force: true });
  }
}

/**
 * Runs `work` while no other call of the chat does. Antigravity runs the hooks of parallel calls at
 * the same moment, and each would find nothing shown yet.
 * @throws when the lock did not come free; the rules then come with a later file
 */
async function alone<T>(lock: string, work: () => T): Promise<T> {
  const owner = randomUUID();
  for (let waited = 0; waited <= LOCK_WAIT_MS; waited += LOCK_TRY_MS) {
    try {
      writeFileSync(lock, owner, { flag: "wx" });
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code !== "EEXIST") throw error;
      removeStale(lock);
      await Bun.sleep(LOCK_TRY_MS);
      continue;
    }
    try {
      return work();
    } finally {
      if (existsSync(lock) && String(readFileSync(lock, "utf-8")) === owner) rmSync(lock);
    }
  }
  throw new Error(`another call of the chat kept the lock for ${LOCK_WAIT_MS} milliseconds`);
}

interface RuleDeps {
  now?: () => number;
  report?: (line: string) => void;
}

function render({ note, rules }: ScopedRulesBlock, root: string): string {
  const texts = rules.map((rule) => {
    const body =
      rule.content ??
      `${rule.summary}\nNot shown in full. Read ${join(root, rule.path)} before you change a matching file.`;
    return `## ${rule.name}\nFor: ${rule.appliesTo.join(", ")}\n\n${body}`;
  });
  return ["---", `Minsky: ${note}`, ...texts].join("\n\n");
}

/**
 * The rules to put below the result of a call, or `undefined` when there is nothing to add.
 * @throws when something failed and there are no rules to add. A fault beside rules is reported.
 */
export async function rulesFor(
  input: FileRulesInput,
  places: Places,
  { now = Date.now, report = console.error }: RuleDeps = {}
): Promise<string | undefined> {
  const { scratch, record } = input.antigravity ?? {};
  const file = input.tool_input.file_path;
  const result = input.tool_response;
  // A failed call comes as an object. Without a result there is nothing to put the rules below.
  if (!scratch || typeof file !== "string" || typeof result !== "string" || result === "") {
    return undefined;
  }
  const roomChars = ANSWER_CHAR_LIMIT - result.length;
  const root = projectOf(file, places);
  if (roomChars < 0 || root === undefined) return undefined;

  mkdirSync(scratch, { recursive: true });
  const store = shownIn(join(scratch, SHOWN_FILE));
  const faults: unknown[] = [];
  const delivery = createScopedRuleDelivery({
    loader: defaultScopedRuleLoader,
    store,
    now,
    disabled: () => scopedRuleDeliveryDisabled(),
    renewedAt() {
      // Not "never condensed": a missing record says as little as one that cannot be read.
      if (!record) throw new Error("the event names no record of the chat");
      return lastCondensed(String(readFileSync(record, "utf-8")));
    },
    // Nothing is shown again for its age: a helper agent has an id of its own here, and the
    // record tells when the chat was condensed.
    conversationTtlMs: Number.POSITIVE_INFINITY,
    note: NOTE,
    // By the text as well: a workspace may have changed a rule, or belong to another project.
    shownKey: ({ name, body }) =>
      `${name} ${createHash("sha256").update(body).digest("hex").slice(0, 12)}`,
    onFault: (fault) => faults.push(fault),
    // This program ends with the call, so it starts no compile. The reason reaches the model.
    generateRules: () => {
      throw new Error("a hook does not start it");
    },
  });
  const block = await alone(join(scratch, LOCK_FILE), () => {
    const found = delivery.deliver({
      sessionDir: root,
      files: [realpathSync(file)],
      caller: `com.google.antigravity:conv:${input.agent_id ?? input.session_id}`,
      mode: "full",
      roomChars,
    });
    if (!found || found.rules.length > 0) return found;
    // Without a rule the block says that the rules of this checkout could not be loaded.
    const shown = store.get(SHOWN_FILE);
    const key = `not loaded: ${root}`;
    if (shown[key]) return null;
    store.put(SHOWN_FILE, { ...shown, [key]: { at: now(), level: "full" } });
    return found;
  });
  if (!block && faults.length > 0) throw faults[0];
  for (const fault of faults) report(getLoggableErrorSummary(fault));
  return block ? render(block, root) : undefined;
}

if (import.meta.main) {
  try {
    const told: string[] = [];
    const places = {
      projectDir: process.env.CLAUDE_PROJECT_DIR ?? process.cwd(),
      sessionsDir: getSessionsDir(),
    };
    const text = await rulesFor(await readInput<FileRulesInput>(), places, {
      report: (line) => told.push(line),
    });
    writeOutput({
      ...(text && {
        hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: text },
      }),
      // The translator puts this into Antigravity's log.
      ...(told.length > 0 && { systemMessage: told.join("; ") }),
    });
  } catch (error) {
    // One line: the translator logs the last one.
    console.error(getLoggableErrorSummary(error));
    process.exit(1);
  }
}
