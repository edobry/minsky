#!/usr/bin/env bun
import { z } from "zod";
import { inspectClaudeAssignment } from "./worker-handoff/claude-agent";
import { commandMode, localReceiver } from "./worker-handoff/claude-agent-local";
import { supervise, type LocalReceiver } from "./worker-handoff/claude-agent-supervisor";

type Phase = "assignment" | "approve" | "verify";
interface Terminal {
  report(row: Record<string, unknown>): void;
  read(phase: Phase): Promise<unknown>;
}

const usage =
  "Run in the assigned workspace with Bun --no-env-file. No flags previews one private assignment. --execute asks the authorized supervisor for live approval, launches once and requests independent verification. See docs/claude-agent-handoff.md. Never repeat a refusal.";
const input = z.strictObject({
  original: z.unknown(),
  batch: z.number().int().positive().default(1),
});

export async function runCommand(
  args: string[],
  terminal: Terminal,
  open: typeof localReceiver = localReceiver
) {
  const mode = commandMode(args);
  if (mode === "help" || mode === "invalid") {
    terminal.report({ usage });
    return mode === "help" ? 0 : 2;
  }
  const row = input.safeParse(await terminal.read("assignment"));
  const assignment = row.success && inspectClaudeAssignment(row.data.original, row.data.batch);
  if (!row.success || !assignment || assignment.state !== "prepared") {
    terminal.report({
      state: "unavailable",
      reason:
        "Send one JSON line with original and batch. Use an unmodified ordinary Claude Code project Agent preparation. Scoped authors and explicit read-only packets require separate controls. Use --execute only as a command flag.",
    });
    return 2;
  }
  if (mode === "preview") {
    terminal.report({
      state: assignment.state,
      taskId: assignment.taskId,
      sessionId: assignment.sessionId,
      role: assignment.role,
      model: assignment.model,
      preparationId: assignment.preparationId,
      batch: assignment.batch,
      preview: true,
      started: false,
      execute: "--execute",
      next: "No worker started. After independent checks, run the same command with --execute. Supply the original again and confirm the live approval separately.",
    });
    return 0;
  }
  const channel: Pick<LocalReceiver, "report" | "confirm"> = {
    report: (fact) => terminal.report(fact),
    confirm: (phase) => terminal.read(phase),
  };
  const receiver = await open(assignment.sessionId, channel);
  if (!receiver) {
    terminal.report({
      state: "unavailable",
      reason:
        "Verify the exact workspace, current Codex owner and assignment and Claude subscription sign-in.",
    });
    return 2;
  }
  const result = await supervise(row.data.original, receiver, row.data.batch);
  terminal.report(result);
  return result.state === "completed" ? 0 : 1;
}

function readPrivateLine(phase: Phase): Promise<unknown> {
  const source = process.stdin;
  if (!source.isTTY || !source.isRaw) throw new Error("A private terminal is required.");
  return new Promise((resolve, reject) => {
    let data = "";
    function close() {
      source.pause();
      source.off("data", receive);
      source.off("end", abort);
      source.off("error", abort);
    }
    function abort() {
      close();
      reject(new Error("Incomplete private input."));
    }
    function receive(chunk: string) {
      data += chunk;
      if (chunk.includes("\u0003") || chunk.includes("\u0004")) return abort();
      if (!data.includes("\n")) return;
      close();
      try {
        if (data.indexOf("\n") !== data.length - 1) return abort();
        resolve(JSON.parse(data));
      } catch {
        // intentional-swallow: error messages from JSON parsing can reveal the assignment.
        abort();
      }
    }
    source.on("data", receive);
    source.once("end", abort);
    source.once("error", abort);
    source.resume();
    console.log(JSON.stringify({ input: phase }));
  });
}

if (import.meta.main) {
  const args = Bun.argv.slice(2);
  const mode = commandMode(args);
  const terminal = process.stdin;
  const interactive = mode === "preview" || mode === "execute";
  let raw = false;
  try {
    if (interactive) {
      if (!terminal.isTTY || !process.stdout.isTTY) throw new Error("Missing terminal.");
      terminal.setRawMode(true);
      raw = true;
      terminal.setEncoding("utf8");
    }
    process.exitCode = await runCommand(args, {
      read: readPrivateLine,
      report: (row) => console.log(JSON.stringify(row)),
    });
  } catch {
    // intentional-swallow: never print host paths, account data or terminal input.
    console.error("Delivery interrupted. Reconcile the original attempt. No retry.");
    process.exitCode = 2;
  } finally {
    if (raw) {
      terminal.pause();
      terminal.setRawMode(false);
    }
  }
}
