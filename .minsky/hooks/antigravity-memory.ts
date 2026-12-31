#!/usr/bin/env bun
/**
 * Looks up the memories that match a new message of the person in Antigravity.
 *
 * The lookup is the one Claude Code chats get (`memory-search.ts`). The translator
 * (`antigravity-bridge.ts`) starts this script once per message, before the model is called, and
 * the chat waits for it. So the search has a shorter limit than in Claude Code, the measurements
 * are not sent away, and only memories are passed on: a search that failed is in the local log.
 *
 * **Goes when Minsky's server brings the memories with its answers (mt#4670).** Look at it again
 * before that when the local log shows a third of a week's lookups failing or out of time.
 *
 * @see docs/architecture/antigravity.md
 */

import { handlePrompt, writeLog, type MemoryHookDeps } from "./memory-search";
import { readInput, writeOutput, type ClaudeHookInput } from "./types";

/** The translator stops this script after five seconds (`antigravity-own-checks.ts`). */
const SEARCH_LIMIT_MS = 4_000;

export async function memoriesFor(
  input: ClaudeHookInput,
  deps: MemoryHookDeps = {}
): Promise<string | undefined> {
  let found = false;
  const outcome = await handlePrompt(input, SEARCH_LIMIT_MS, {
    ...deps,
    write(entry) {
      found = !entry.skipped;
      (deps.write ?? writeLog)(entry);
    },
    emit: async () => {},
  });
  return found ? outcome?.additionalContext : undefined;
}

if (import.meta.main) {
  const text = await memoriesFor(await readInput());
  if (text) {
    writeOutput({
      hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: text },
    });
  }
}
