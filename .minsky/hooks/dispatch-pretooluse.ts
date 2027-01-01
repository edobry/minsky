#!/usr/bin/env bun
// PreToolUse dispatcher entrypoint — ADR-028 D1.
//
// Claude runs the full registry. The Codex manifest opts into the refusals below
// independently of every advisory that shares a Claude matcher.
import { basename, dirname } from "node:path";
import { runDispatcher } from "./dispatcher";
import { GUARD_REGISTRY, type GuardRegistration } from "./registry";
import { recordGuardDenial } from "./two-strikes-record";

const CODEX_DENIALS: ReadonlySet<string> = new Set([
  "check-guessed-session-path",
  "block-secret-file-read",
  "block-concurrent-bulk-mutation",
  "block-bulk-process-kill",
  "block-live-cluster-deletion",
  "block-codex-app-open",
  "require-duplicate-check-record",
]);

/** Use the compiled entrypoint's directory, independent of the tool caller's working directory. */
export function preToolRegistrations(hookDir: string): GuardRegistration[] {
  if (basename(dirname(hookDir)) !== ".codex") return GUARD_REGISTRY;
  return GUARD_REGISTRY.filter(
    (guard) => guard.event === "PreToolUse" && guard.denyCapable && CODEX_DENIALS.has(guard.name)
  );
}

if (import.meta.main) {
  try {
    await runDispatcher("PreToolUse", {
      hookFilename: "dispatch-pretooluse.ts",
      registrations: preToolRegistrations(import.meta.dir),
      // mt#3802: the entrypoint wires the 2-strikes denial recorder, because
      // `dispatcher.ts` keeps a no-`packages/domain` invariant and the tracker
      // lives there. Without this line the dispatcher's deny branch calls a
      // no-op and the whole mechanism is silently inert — which is the
      // failure mode this task exists to fix, so it is asserted by a test.
      recordGuardDenialFn: recordGuardDenial,
    });
    process.exit(0);
  } catch (err) {
    process.stderr.write(
      `[dispatch-pretooluse] fail-open: ${err instanceof Error ? err.message : String(err)}\n`
    );
    process.exit(0);
  }
}
