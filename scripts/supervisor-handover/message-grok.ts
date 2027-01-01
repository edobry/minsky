#!/usr/bin/env bun
// Send one message to a Grok Build desktop chat via the local agent-host daemon, with optional mailbox backup.
// Mid-turn delivery is handled by grok-mail/deliver.sh in the project's hook file.
// Usage:
//   bun message-grok.ts --thread <session-id> | --area <supervisor-area> --from "<sender>" --message "<text>"
//   bun message-grok.ts ... --file <path> [--no-mailbox]
// Receipt JSON goes to stdout. Phase is queued, delivered, or acted_on (acted_on is never set automatically).
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { randomUUID } from "node:crypto";
import { parseArgs } from "node:util";

import { readRegister, registerPath } from "@minsky/domain/watch/supervisor-register";

import { createDaemonClient, type DaemonClient } from "./grok-mail/daemon";
import { defaultMailFs, type MailFs, writeLetter, writeReceipt } from "./grok-mail/mailbox";
import { buildReceipt, exitCodeForReceipt, phaseFromDaemon } from "./grok-mail/receipt";
import { GROK_SESSION_ID_RE } from "./grok-mail/types";

const USAGE =
  "needs --from, --message or --file, and one of --thread <grok-session-id> or --area <registered-area>";

export type SendGrokDeps = {
  daemon: DaemonClient;
  ownersFile?: string;
  mailRoot?: string;
  mailFs?: MailFs;
};

export type SendGrokInput = {
  from: string;
  text: string;
  thread?: string;
  area?: string;
  mailbox: boolean;
};

function parseInput(argv: string[]): SendGrokInput | { error: string } {
  const { values: v } = parseArgs({
    args: argv,
    options: {
      area: { type: "string" },
      thread: { type: "string" },
      from: { type: "string" },
      message: { type: "string" },
      file: { type: "string" },
      mailbox: { type: "boolean", default: true },
      "no-mailbox": { type: "boolean" },
    },
  });
  const text = v.file ? readFileSync(v.file, "utf8") : v.message;
  const targets = [v.area, v.thread].filter(Boolean);
  if (!v.from?.trim() || !text?.trim() || targets.length !== 1) {
    return { error: USAGE };
  }
  return {
    from: v.from.trim(),
    text,
    thread: v.thread,
    area: v.area,
    mailbox: v.mailbox !== false && !v["no-mailbox"],
  };
}

function resolveSessionId(
  input: SendGrokInput,
  ownersFile?: string
): { sessionId: string; area?: string } | { error: string } {
  if (input.thread) {
    if (!GROK_SESSION_ID_RE.test(input.thread)) {
      return { error: "NOT SENT: --thread must be a Grok session id" };
    }
    return { sessionId: input.thread };
  }
  if (!input.area) return { error: USAGE };
  const owners = readRegister(readFileSync(registerPath(homedir(), ownersFile), "utf8"));
  const row = owners[input.area as keyof typeof owners];
  if (!row || row.phase !== "active" || row.app !== "grok" || !row.holder) {
    return {
      error: `NOT SENT: ${input.area} is not held by an active Grok chat (${row?.app ?? "nobody"} ${row?.holder ?? ""})`,
    };
  }
  if (!GROK_SESSION_ID_RE.test(row.holder)) {
    return { error: `NOT SENT: holder for ${input.area} is not a Grok session id` };
  }
  return { sessionId: row.holder, area: input.area };
}

export async function sendGrokMessage(
  input: SendGrokInput,
  deps: SendGrokDeps
): Promise<{ exitCode: number; receipt: ReturnType<typeof buildReceipt> }> {
  const mailFs = deps.mailFs ?? defaultMailFs;
  const resolved = resolveSessionId(input, deps.ownersFile);
  if ("error" in resolved) {
    const receipt = buildReceipt({
      id: randomUUID().slice(0, 12),
      sessionId: input.thread ?? "unknown",
      area: input.area,
      sender: input.from,
      phase: "queued",
      channel: "daemon",
      note: resolved.error,
      ok: false,
    });
    return { exitCode: 1, receipt };
  }

  const receiptId = randomUUID().slice(0, 12);
  const wrapped = `[from ${input.from}, a chat in Grok Build] ${input.text}`;
  let mailboxWritten = false;
  if (input.mailbox) {
    writeLetter(
      {
        root: deps.mailRoot,
        sessionId: resolved.sessionId,
        from: input.from,
        text: input.text,
        receiptId,
        messageId: receiptId,
      },
      mailFs
    );
    mailboxWritten = true;
  }

  const exists = await deps.daemon.hasSession(resolved.sessionId);
  if (!exists) {
    const note = mailboxWritten
      ? "NOT SENT via daemon: Grok chat was not found. Mail remains in the inbox for hooks."
      : "NOT SENT: Grok chat was not found";
    const receipt = buildReceipt({
      id: receiptId,
      sessionId: resolved.sessionId,
      area: resolved.area,
      sender: input.from,
      phase: mailboxWritten ? "queued" : "queued",
      channel: mailboxWritten ? "mailbox" : "daemon",
      note,
      ok: mailboxWritten,
    });
    writeReceipt(receipt, deps.mailRoot, mailFs);
    return { exitCode: mailboxWritten ? 3 : 1, receipt };
  }

  const sent = await deps.daemon.sendMessage(resolved.sessionId, wrapped);
  if (!sent.ok) {
    const note = mailboxWritten
      ? `NOT SENT via daemon: status ${sent.status}. Mail remains in the inbox for hooks.`
      : `NOT SENT via daemon: status ${sent.status}`;
    const receipt = buildReceipt({
      id: receiptId,
      sessionId: resolved.sessionId,
      area: resolved.area,
      sender: input.from,
      phase: "queued",
      channel: mailboxWritten ? "mailbox" : "daemon",
      note,
      ok: mailboxWritten,
    });
    writeReceipt(receipt, deps.mailRoot, mailFs);
    return { exitCode: mailboxWritten ? 3 : 1, receipt };
  }

  const phase = phaseFromDaemon(sent.parsed.deliveredAs);
  const channel = phase === "queued" && mailboxWritten ? "mailbox" : "daemon";
  const note =
    phase === "queued"
      ? "Queued by the daemon or awaiting hook delivery. Do not send it again. Read the chat."
      : "Accepted by the daemon. That is delivery into the chat, not proof the chat acted on it.";
  const receipt = buildReceipt({
    id: receiptId,
    sessionId: resolved.sessionId,
    area: resolved.area,
    sender: input.from,
    phase,
    channel,
    turnId: sent.parsed.turnId,
    deliveredAs: sent.parsed.deliveredAs,
    note,
    ok: true,
  });
  writeReceipt(receipt, deps.mailRoot, mailFs);
  return { exitCode: exitCodeForReceipt(receipt), receipt };
}

if (import.meta.main) {
  const parsed = parseInput(Bun.argv.slice(2));
  if ("error" in parsed) {
    console.error(parsed.error);
    process.exit(2);
  }
  const { exitCode, receipt } = await sendGrokMessage(parsed, {
    daemon: createDaemonClient(),
    ownersFile: process.env.OWNERS_FILE,
    mailRoot: process.env.GROK_MAIL_ROOT,
  });
  console.log(JSON.stringify(receipt));
  process.exit(exitCode);
}
