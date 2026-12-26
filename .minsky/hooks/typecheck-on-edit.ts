#!/usr/bin/env bun
// PostToolUse hook: INFORMATIONAL type checking after editing TypeScript files
//
// Two responsibilities:
//   1. Track which project root(s) were edited (state file for Stop/SubagentStop hooks)
//   2. Run tsgo once per edited root, show smart-filtered errors as context
//
// Does NOT block — Stop/SubagentStop hooks enforce correctness at turn end.
//
// mt#5423: the edited paths come from `extractEditedFilePaths`, which also reads the file
// headers of a Codex `apply_patch` (the only payload shape that names its files inside
// `tool_input.command` rather than a path field). One patch can touch several files across
// several roots; each root is tracked and checked once.

import os from "os";
import { appendFileSync } from "fs";
import { readInput, writeOutput, resolveTsgoBinary, typecheckRootsStateFile } from "./types";
import type { ToolHookInput } from "./types";
import {
  checkRootWithProof,
  FINGERPRINT_BUDGET_MS,
  recordTypecheckRun,
  STOP_CHECK_TIMEOUT_MS,
} from "./typecheck-proof";
import {
  extractEditedFilePaths,
  groupByProjectRoot,
  isTypeScriptPath,
  projectRootFor,
  summarizeTypecheckOutput,
} from "./edited-file-paths";

// Both harnesses give all roots 30s. Admission happens after the initial fingerprint.
const EDIT_BUDGET_MS = 30_000;
const ROOT_RESERVE_MS = STOP_CHECK_TIMEOUT_MS + FINGERPRINT_BUDGET_MS;
const deadline = Date.now() + EDIT_BUDGET_MS;

let input: ToolHookInput;
try {
  input = await readInput<ToolHookInput>();
} catch {
  // intentional-swallow: an unparseable payload names no file to check, and this hook is
  // informational only — failing loudly here would surface as a hook error on every edit.
  process.exit(0);
}
// Valid JSON that is not an object (`null`, a number, an array) is just as malformed: it
// parses, so the catch above never sees it, and reading a field off it would throw (R1).
if (input === null || typeof input !== "object" || Array.isArray(input)) {
  process.exit(0);
}

// Only run for TypeScript files. A documentation-only edit stops here, before any spawn.
const tsFiles = extractEditedFilePaths(input).filter(isTypeScriptPath);
if (tsFiles.length === 0) {
  process.exit(0);
}

const sessionId = input.session_id ?? "default";
const agentId = input.agent_id;

// Determine the right project root to run tsgo from, per file (see `projectRootFor`):
// a Minsky session dir → that session's root; inside the main project dir → that dir
// (CLAUDE_PROJECT_DIR under Claude Code, the payload's cwd under Codex, which does not set
// it); anywhere else → the nearest ancestor with a tsconfig.json.
const sessionsDir = `${os.homedir()}/.local/state/minsky/sessions/`;
const fallbackRoot =
  process.env.CLAUDE_PROJECT_DIR ??
  (typeof input.cwd === "string" && input.cwd.length > 0 ? input.cwd : ".");
const roots = groupByProjectRoot(tsFiles, (filePath) =>
  projectRootFor(filePath, sessionsDir, fallbackRoot)
);

// Track each project root for Stop/SubagentStop to find later.
// State file is keyed by session_id and (if subagent) agent_id.
const stateFile = typecheckRootsStateFile(sessionId, agentId);
for (const projectRoot of roots.keys()) {
  appendFileSync(stateFile, `${projectRoot}\n`);
}

// Run tsgo (native TypeScript compiler) with --noEmit for fast feedback, once per root.
// mt#3657: the PINNED local binary. `bunx @typescript/native-preview` fetched `@latest`
// on every invocation — a different compiler from the one this repo declares, re-downloaded
// mid-check.
//
// A missing install skips the CHECK but not the NOTICE (PR #2657 R1 non-blocking). Reporting
// it as type errors would be worse than saying nothing, but saying nothing is its own failure:
// the operator would read this hook's silence as "no type errors" when nothing ran. Skipping
// and announcing the skip are separable, and this task's whole subject is that a checker which
// did not run must say so.
const messages: string[] = [];
let rootsLeft = roots.size;
for (const [projectRoot, editedFiles] of roots) {
  const placeDeadlineMs = deadline - rootsLeft * ROOT_RESERVE_MS;
  rootsLeft--;
  const tsgo = resolveTsgoBinary(projectRoot);
  if (!tsgo) {
    messages.push(
      "[typecheck-on-edit] skipped — no tsgo binary under " +
        `${projectRoot}/node_modules. Run \`bun install\` there. No type check ran, so this ` +
        "is not evidence the edit is clean."
    );
    continue;
  }
  // Edit can wait for a machine place but never for another caller's proof.
  // A pass here is stored, so the Stop that follows the last edit of a turn does not run
  // the same check a second time.
  const startMs = Date.now();
  const result = checkRootWithProof({
    root: projectRoot,
    checker: tsgo,
    waitDeadlineMs: 0,
    placeDeadlineMs,
  });
  recordTypecheckRun({
    hook: "typecheck-on-edit",
    sessionId: input.session_id,
    root: projectRoot,
    result,
    durationMs: Date.now() - startMs,
  });
  if (result.kind === "fail") {
    messages.push(summarizeTypecheckOutput(result.output, projectRoot, editedFiles));
  }
}

if (messages.length > 0) {
  writeOutput({
    hookSpecificOutput: {
      hookEventName: "PostToolUse",
      additionalContext: messages.join("\n\n"),
    },
  });
}

// Always exit 0 — informational only.
process.exit(0);
