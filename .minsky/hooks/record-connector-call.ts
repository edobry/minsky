#!/usr/bin/env bun
// PreToolUse hook on `tasks_dispatch` and `tasks_dispatch-recover` through a claude.ai connector
// (mt#5989): store one short-lived record of the call, which the local server uses once.
//
// The connector gives every Claude chat one client name, so the server cannot tell a Code chat,
// which can start a worker, from a phone or web chat, which cannot. Only a Code chat runs this.
//
// ### Covers
//   - worker-starting calls a Claude Code chat makes through the connector
//
// ### Does NOT cover
//   - a project without these hooks: no record, so the server refuses the call
//   - calls through the plain `minsky` server, which identifies Claude Code by client name
//
// Never blocks and never approves: every path exits 0 with nothing on stdout.

import {
  writeConnectorCallRecord,
  type ConnectorCallTool,
} from "@minsky/shared/connector-call-record";
import { recordFireLogEntry } from "./fire-log";
import type { ToolHookInput } from "./types";

/** This hook's fire-log identifier. */
export const GUARD_NAME = "record-connector-call";

/** A connector's server segment is a UUID in the desktop app and `claude_ai_<name>` in the CLI. */
const CONNECTOR_TOOL =
  /^mcp__(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|claude_ai_.+?)__(tasks_dispatch(?:[-_]recover)?)$/;

export interface ConnectorCall {
  tool: ConnectorCallTool;
  args: unknown;
  conversationId: string;
}

/** The record this call needs, or null when it is not a connector's worker-starting call. */
export function connectorCallFromPayload(input: ToolHookInput): ConnectorCall | null {
  const match = CONNECTOR_TOOL.exec(input.tool_name);
  if (!match || !input.session_id) return null;
  return {
    tool: match[1] === "tasks_dispatch" ? "tasks.dispatch" : "tasks.dispatch-recover",
    args: input.tool_input,
    conversationId: input.session_id,
  };
}

if (import.meta.main) {
  const startMs = Date.now();
  let input: ToolHookInput | undefined;
  let crashed = false;
  try {
    // Not `readInput`: it renames every Minsky tool to `mcp__minsky__…`, which hides that the
    // call came through a connector.
    input = (await Bun.stdin.json()) as ToolHookInput;
    const call = connectorCallFromPayload(input);
    if (call) writeConnectorCallRecord(call);
  } catch (err) {
    // The server refuses a call with no record, so say why it will.
    crashed = true;
    process.stderr.write(
      `[${GUARD_NAME}] warn: ${err instanceof Error ? err.message : String(err)}\n`
    );
  }
  recordFireLogEntry({
    guardName: GUARD_NAME,
    event: "PreToolUse",
    decision: "allow",
    guardOutcome: crashed ? "crashed" : "decided",
    durationMs: Date.now() - startMs,
    toolName: input?.tool_name,
    sessionId: input?.session_id,
  });
  process.exit(0);
}
