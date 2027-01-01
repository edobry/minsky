#!/usr/bin/env bun
// UserPromptSubmit dispatcher entrypoint — ADR-028 D1, Phase 2a+2b
// (mt#2652, mt#2687).
//
// The SOLE `.claude/settings.json` UserPromptSubmit entry for every guard
// migrated onto the dispatcher framework, registered in `./registry.ts`:
//   - Phase 2a (mt#2652): the six UserPromptSubmit guidance detectors
//     (substrate-bypass, retrospective-trigger, pre-narration,
//     causal-premise, code-mechanism-assertion, ask-routing-deferral).
//   - Phase 2b (mt#2687): the remaining nine — auto-session-title,
//     inject-current-time, inject-git-state, inject-prod-state,
//     inject-dispatch-watchdog, memory-search, skill-staleness-detector,
//     mcp-daemon-staleness-detector, calibration-review-cadence-detector.
//     (The ADR text names only seven under-counting by two — one via the
//     same off-by-one Phase 2a hit for `policy-coverage-detector`, one
//     because `inject-dispatch-watchdog.ts` was added after the ADR was
//     written; see `./registry.ts`'s Phase 2b comment for the full account.)
// Before any guard it takes the messages Minsky sends a cloud machine
// (`./cloud-join-message.ts`, mt#7059): it blocks them, or lets the one that asks for a
// change of the environment pass with the text for Claude (mt#7062). For every other one it
// reads stdin once, resolves shared context once (D6 — including the
// mt#2637-safe transcript-candidate resolution the Phase 2a detectors need),
// and runs every matched guard's pure function in process via
// `runDispatcher` — see `./dispatcher.ts` for the core loop.
//
// Guard NOT migrated: `policy-coverage-detector` — despite being named as
// one of the "seven detectors" in mt#2652's spec, ground-truth inspection of
// `.claude/settings.json` found it registered on `PreToolUse`
// (matcher `Edit|Write|NotebookEdit|mcp__minsky__session_edit_file|...`),
// not `UserPromptSubmit`. Recorded as a spec discrepancy; left untouched —
// it is out of scope for the UserPromptSubmit dispatcher entirely.
//
// With Phase 2b landed, EVERY UserPromptSubmit hook now runs through this
// one dispatcher process — the ADR's "14 spawns -> 1" target for this event.
//
// @see docs/architecture/adr-028-guard-hook-dispatcher-consolidation.md — D1
// @see mt#2650 — the framework's tracking task (ADR-028 Phase 1, pilot)
// @see mt#2652 — the Phase 2a family migration
// @see mt#2687 — this Phase 2b family migration
// @see .minsky/hooks/dispatcher.ts — the core dispatcher loop
// @see .minsky/hooks/registry.ts — the declarative guard registry
// @see .minsky/hooks/dispatch-pretooluse.ts — the PreToolUse sibling entrypoint

import {
  BROKE_OFF_REASON,
  cloudMessage,
  type CloudMessageDeps,
  handleCloudMessage,
  type PromptBlock,
  promptBlock,
  type PromptContext,
} from "./cloud-join-message";
import { readInput, type ToolHookInput } from "./types";

export interface EntryDeps {
  env: CloudMessageDeps["env"];
  readInput(): Promise<ToolHookInput>;
  handle(input: ToolHookInput): Promise<PromptBlock | PromptContext | null>;
  dispatch(readInputFn: () => Promise<ToolHookInput>): Promise<void>;
  write(text: string): Promise<void>;
}

const realEntryDeps: EntryDeps = {
  env: process.env,
  readInput: () => readInput<ToolHookInput>(),
  handle: (input) => handleCloudMessage(input as { prompt?: unknown }),
  // Loaded only here: a message for the cloud machine has to be blocked even where the
  // guards cannot load, as on a new machine whose packages did not install.
  dispatch: async (readInputFn) => {
    const { runDispatcher } = await import("./dispatcher");
    await runDispatcher("UserPromptSubmit", {
      hookFilename: "dispatch-userpromptsubmit.ts",
      readInputFn,
    });
  },
  // Resolved once the text has left this process, because the exit drops what has not.
  write: (text) =>
    new Promise((written) => {
      process.stdout.write(text, () => written());
    }),
};

/**
 * A message for the cloud machine (`cloud-join-message.ts`) is taken here and no guard
 * runs on it: memory search would send its text, key and all, to an embedding service.
 * Every other message goes to the guards.
 */
export async function runUserPromptSubmit(deps: EntryDeps = realEntryDeps): Promise<void> {
  const input = await deps.readInput();
  let taken: PromptBlock | PromptContext | null;
  try {
    taken = await deps.handle(input);
  } catch {
    // The error is not passed on: it may quote the key. A message with a marker is
    // still blocked, and any other one goes to the guards as before.
    const forThisMachine = cloudMessage(input as { prompt?: unknown }, deps.env).kind !== "none";
    taken = forThisMachine ? promptBlock(BROKE_OFF_REASON) : null;
  }
  if (taken !== null) {
    await deps.write(JSON.stringify(taken));
    return;
  }
  await deps.dispatch(async () => input);
}

if (import.meta.main) {
  try {
    await runUserPromptSubmit();
    process.exit(0);
  } catch (err) {
    process.stderr.write(
      `[dispatch-userpromptsubmit] fail-open: ${err instanceof Error ? err.message : String(err)}\n`
    );
    process.exit(0);
  }
}
