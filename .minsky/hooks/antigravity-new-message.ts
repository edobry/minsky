#!/usr/bin/env bun
/**
 * Whether the person has written since a chat's hooks last asked.
 *
 * Antigravity has no event for a message of the person. `PreInvocation` runs before every model
 * call and carries the person's last text, and its number within the turn is 0 again when only a
 * helper agent's message arrived. So the text itself is compared, by its hash, with the last one.
 *
 * Built-in imports only, like the translator that uses it.
 *
 * @see docs/architecture/antigravity.md
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const MEMORY_FILE = "minsky-last-message";

/**
 * True once for each new message. The message counts as handled from then on, so that work which
 * fails for it is not tried again before every model call.
 *
 * False as well when the answer cannot be remembered in the chat's scratch folder.
 */
export function isNewMessage(event: {
  lastUserInput?: string;
  /** A folder Antigravity keeps for the chat; its docs give `scratch/` in it to hooks. */
  artifactDirectoryPath?: string;
}): boolean {
  const { lastUserInput, artifactDirectoryPath } = event;
  if (!lastUserInput?.trim() || !artifactDirectoryPath) return false;
  const hash = createHash("sha256").update(lastUserInput).digest("hex");
  const scratch = join(artifactDirectoryPath, "scratch");
  const file = join(scratch, MEMORY_FILE);
  try {
    if (existsSync(file) && String(readFileSync(file, "utf-8")) === hash) return false;
    mkdirSync(scratch, { recursive: true });
    writeFileSync(file, hash);
    return true;
  } catch (error) {
    console.error(
      `Minsky cannot remember the last message: ${error instanceof Error ? error.message : error}`
    );
    return false;
  }
}
