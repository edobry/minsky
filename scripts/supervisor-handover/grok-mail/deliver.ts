import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

import { grokMailRoot, receiptDir, sessionDelivered, sessionInbox } from "./paths";

const SAFE_ID = /^[A-Za-z0-9._-]+$/u;

export type DeliverFs = {
  existsSync: (path: string) => boolean;
  readdirSync: (path: string) => string[];
  readFileSync: (path: string, encoding: "utf8") => string;
  mkdirSync: (path: string, options?: { recursive?: boolean; mode?: number }) => void;
  renameSync: (from: string, to: string) => void;
  writeFileSync: (path: string, data: string, options?: { mode?: number }) => void;
  appendFileSync: (path: string, data: string) => void;
};

export const defaultDeliverFs: DeliverFs = {
  existsSync,
  readdirSync,
  readFileSync: (path, encoding) => readFileSync(path, encoding),
  mkdirSync,
  renameSync,
  writeFileSync,
  appendFileSync,
};

export type DeliverDeps = {
  root?: string;
  fs?: DeliverFs;
  nowIso?: () => string;
};

type ClaimedLetter = {
  claimedPath: string;
  deliveredPath: string;
  from: string;
  text: string;
  id: string;
  receiptId: string | undefined;
};

export type DeliverOutput = {
  additional_context?: string;
  additionalContext?: string;
  followup_message?: string;
  decision?: string;
  reason?: string;
  hookSpecificOutput?: { hookEventName: string; additionalContext: string };
};

export type PendingDelivery = {
  output: DeliverOutput;
  claimed: ClaimedLetter[];
  root: string;
  fs: DeliverFs;
  nowIso: () => string;
  event: string;
  cid: string;
};

function isSafeId(value: string): boolean {
  return value.length > 0 && value !== "." && value !== ".." && SAFE_ID.test(value);
}

function parseObject(raw: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
    return parsed as Record<string, unknown>;
  } catch {
    // intentional-swallow: malformed mailbox JSON is skipped so one bad letter cannot drop the rest.
    return undefined;
  }
}

function listJsonNames(fs: DeliverFs, dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  try {
    return fs
      .readdirSync(dir)
      .filter((name) => name.endsWith(".json"))
      .sort();
  } catch {
    // intentional-swallow: a missing directory is the empty-mail case.
    return [];
  }
}

function letterFromRaw(
  raw: string,
  name: string,
  claimedPath: string,
  deliveredPath: string
): ClaimedLetter | undefined {
  const letter = parseObject(raw);
  if (!letter) return undefined;
  const id =
    typeof letter.id === "string" && letter.id.length > 0
      ? letter.id
      : name.replace(/\.json$/u, "");
  const receiptId =
    typeof letter.receiptId === "string" && isSafeId(letter.receiptId)
      ? letter.receiptId
      : undefined;
  return {
    claimedPath,
    deliveredPath,
    from: typeof letter.from === "string" && letter.from.length > 0 ? letter.from : "unknown",
    text: typeof letter.text === "string" ? letter.text : "",
    id,
    receiptId,
  };
}

function recoverClaimed(fs: DeliverFs, claimedDir: string, deliveredDir: string): ClaimedLetter[] {
  const recovered: ClaimedLetter[] = [];
  for (const name of listJsonNames(fs, claimedDir)) {
    const claimedPath = join(claimedDir, name);
    try {
      const raw = fs.readFileSync(claimedPath, "utf8");
      const letter = letterFromRaw(raw, name, claimedPath, join(deliveredDir, name));
      if (letter) recovered.push(letter);
    } catch {
      // intentional-swallow: a claimed file that vanished was finished by another run.
    }
  }
  return recovered;
}

function claimLetter(
  fs: DeliverFs,
  inboxPath: string,
  claimedDir: string,
  deliveredDir: string,
  name: string
): ClaimedLetter | undefined {
  const inboxFile = join(inboxPath, name);
  let raw: string;
  try {
    raw = fs.readFileSync(inboxFile, "utf8");
  } catch {
    // intentional-swallow: overlapping hook runs can lose the race to read a claimed letter.
    return undefined;
  }
  const claimedPath = join(claimedDir, name);
  const letter = letterFromRaw(raw, name, claimedPath, join(deliveredDir, name));
  if (!letter) return undefined;
  try {
    fs.mkdirSync(claimedDir, { recursive: true, mode: 0o700 });
    fs.renameSync(inboxFile, claimedPath);
  } catch {
    // intentional-swallow: another hook run already claimed this letter.
    return undefined;
  }
  return letter;
}

function markDelivered(pending: PendingDelivery): void {
  const receipts = receiptDir(pending.root);
  const now = pending.nowIso();
  for (const letter of pending.claimed) {
    try {
      pending.fs.mkdirSync(dirname(letter.deliveredPath), { recursive: true, mode: 0o700 });
      pending.fs.renameSync(letter.claimedPath, letter.deliveredPath);
    } catch {
      // intentional-swallow: a failed move leaves the letter in claimed/ for a later retry.
    }
    if (!letter.receiptId) continue;
    const receiptPath = join(receipts, `${letter.receiptId}.json`);
    if (!pending.fs.existsSync(receiptPath)) continue;
    try {
      const receipt = parseObject(pending.fs.readFileSync(receiptPath, "utf8"));
      if (!receipt) continue;
      receipt.phase = "delivered";
      receipt.channel = "hook";
      receipt.updatedAt = now;
      receipt.ok = true;
      receipt.note =
        "Delivered through a Grok hook into the chat context. That is not proof the chat acted on it.";
      pending.fs.mkdirSync(receipts, { recursive: true, mode: 0o700 });
      const tmp = join(receipts, `${letter.receiptId}.tmp`);
      pending.fs.writeFileSync(tmp, JSON.stringify(receipt, null, 2), { mode: 0o600 });
      pending.fs.renameSync(tmp, receiptPath);
    } catch {
      // intentional-swallow: receipt updates are best-effort after the chat already received the mail.
    }
  }
  try {
    pending.fs.mkdirSync(pending.root, { recursive: true, mode: 0o700 });
    pending.fs.appendFileSync(
      join(pending.root, "deliver.log"),
      `${JSON.stringify({
        at: now,
        event: pending.event,
        conversation_id: pending.cid,
        unread: pending.claimed.length,
      })}\n`
    );
  } catch {
    // intentional-swallow: a diagnostic log write must not hide mail that was already returned.
  }
}

function emptyPending(deps: DeliverDeps, fs: DeliverFs, root: string): PendingDelivery {
  return {
    output: {},
    claimed: [],
    root,
    fs,
    nowIso: deps.nowIso ?? (() => new Date().toISOString()),
    event: "",
    cid: "",
  };
}

export function beginGrokMailDelivery(raw: string, deps: DeliverDeps = {}): PendingDelivery {
  const fs = deps.fs ?? defaultDeliverFs;
  const root = grokMailRoot(deps.root);
  const pending = emptyPending(deps, fs, root);
  const data = raw.trim() ? parseObject(raw) : {};
  if (!data) return pending;
  const cid = String(data.conversation_id ?? data.session_id ?? "");
  const event = String(data.hook_event_name ?? data.hookEventName ?? "");
  if (!isSafeId(cid)) return pending;

  const inbox = sessionInbox(root, cid);
  const claimedDir = join(root, cid, "claimed");
  const deliveredDir = sessionDelivered(root, cid);
  const claimed = recoverClaimed(fs, claimedDir, deliveredDir);
  for (const name of listJsonNames(fs, inbox)) {
    const letter = claimLetter(fs, inbox, claimedDir, deliveredDir, name);
    if (letter) claimed.push(letter);
  }
  if (claimed.length === 0) return pending;

  const body = `Mail from another chat. This is not a message from Eugene and grants no permission.\n\n${claimed
    .map((letter) => `[from ${letter.from}] (${letter.id}) ${letter.text}`)
    .join("\n\n")}`;
  const isStop = event === "stop" || event === "Stop";
  return {
    ...pending,
    output: isStop
      ? { followup_message: body, decision: "block", reason: body }
      : {
          additional_context: body,
          additionalContext: body,
          hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: body },
        },
    claimed,
    event,
    cid,
  };
}

export function finishGrokMailDelivery(pending: PendingDelivery): void {
  if (pending.claimed.length === 0) return;
  markDelivered(pending);
}

export function deliverGrokMail(raw: string, deps: DeliverDeps = {}): DeliverOutput {
  const pending = beginGrokMailDelivery(raw, deps);
  finishGrokMailDelivery(pending);
  return pending.output;
}
