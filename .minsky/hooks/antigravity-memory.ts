#!/usr/bin/env bun
/**
 * Looks up the memories that match a new message of the person in Antigravity.
 *
 * The lookup is the one Claude Code chats get (`memory-search.ts`). The translator
 * (`antigravity-bridge.ts`) starts this script once per message, before the model is called, and
 * the chat waits for it. So the search has a shorter limit than in Claude Code, the measurements
 * are not sent away, and only memories are passed on. A search that failed adds nothing: the reason is
 * in the local log and in Antigravity's.
 *
 * **Goes when Minsky's server brings the memories with its answers (mt#4670).** Look at it again
 * before that when the local log shows a third of a week's lookups failing or out of time.
 *
 * @see docs/architecture/antigravity.md
 */

import { getLoggableErrorSummary } from "../../packages/domain/src/errors/index";
import { handlePrompt, writeLog, type LogEntry, type MemoryHookDeps } from "./memory-search";
import { readInput, writeOutput, type ClaudeHookInput } from "./types";

/** The translator stops this script after five seconds (`antigravity-own-checks.ts`). */
const SEARCH_LIMIT_MS = 4_000;

/** Why a lookup brought nothing although nothing went wrong. */
const NOTHING_TO_ADD: ReadonlySet<LogEntry["skipReason"]> = new Set(["trivial", "empty", "no-fit"]);

export async function memoriesFor(
  input: ClaudeHookInput,
  report: (line: string) => void,
  deps: MemoryHookDeps = {}
): Promise<string | undefined> {
  let found = false;
  const outcome = await handlePrompt(input, SEARCH_LIMIT_MS, {
    ...deps,
    write(entry) {
      found = !entry.skipped;
      const { skipReason } = entry;
      if (!found && !NOTHING_TO_ADD.has(skipReason)) report(`memory lookup: ${skipReason}`);
      (deps.write ?? writeLog)({ ...entry, client: "antigravity" });
    },
    emit: async () => {},
  });
  return found ? outcome?.additionalContext : undefined;
}

if (import.meta.main) {
  try {
    const told: string[] = [];
    const text = await memoriesFor(await readInput(), (line) => told.push(line));
    writeOutput({
      ...(text && {
        hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: text },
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
