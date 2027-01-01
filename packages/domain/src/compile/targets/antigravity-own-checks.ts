/**
 * What Minsky runs in Google's Antigravity only: work that Claude Code does by itself, or in a
 * place Antigravity does not have. None of it refuses anything, and a fault in it changes nothing.
 *
 * The compile adds these to the checks chosen from Claude's list (`antigravity-hook-policy.ts`).
 *
 * @see docs/architecture/antigravity.md
 */

import type { AntigravityCheck } from "./antigravity-hook-policy";

export const ANTIGRAVITY_OWN_CHECKS: readonly AntigravityCheck[] = [
  // The memories for a new message. In Claude Code a part of `dispatch-userpromptsubmit`. The chat
  // waits for it, so the limit is short; it holds for all but about 3 of 100 lookups.
  { event: "UserPromptSubmit", script: "antigravity-memory", timeout: 5 },
  // The rules tied to a file. Claude Code loads them itself, and Minsky's file tools bring them.
  {
    event: "PostToolUse",
    matcher: "Read|Write|Edit",
    script: "antigravity-file-rules",
    timeout: 5,
    uncut: true,
  },
];
