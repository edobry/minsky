import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

import type { GrokLetter, GrokMessageReceipt } from "./types";
import { grokMailRoot, receiptDir, sessionInbox } from "./paths";

export type MailFs = {
  mkdirSync(path: string, options?: { recursive?: boolean; mode?: number }): void;
  writeFileSync(path: string, data: string, options?: { mode?: number }): void;
  readFileSync(path: string, encoding: "utf8"): string;
  renameSync(from: string, to: string): void;
};

export const defaultMailFs: MailFs = {
  mkdirSync(path, options) {
    mkdirSync(path, options);
  },
  writeFileSync(path, data, options) {
    writeFileSync(path, data, options);
  },
  readFileSync(path, encoding) {
    return readFileSync(path, encoding);
  },
  renameSync,
};

export function writeLetter(
  input: {
    root?: string;
    sessionId: string;
    from: string;
    text: string;
    receiptId?: string;
    messageId?: string;
  },
  fs: MailFs = defaultMailFs
): GrokLetter {
  const root = grokMailRoot(input.root);
  const id = input.messageId ?? randomUUID().slice(0, 12);
  const receiptId = input.receiptId ?? id;
  const letter: GrokLetter = {
    id,
    from: input.from,
    text: input.text,
    savedAt: new Date().toISOString(),
    receiptId,
  };
  const inbox = sessionInbox(root, input.sessionId);
  fs.mkdirSync(inbox, { recursive: true, mode: 0o700 });
  const path = join(inbox, `${id}.json`);
  const tmp = join(inbox, `${id}.tmp`);
  fs.writeFileSync(tmp, JSON.stringify(letter), { mode: 0o600 });
  fs.renameSync(tmp, path);
  return letter;
}

export function writeReceipt(
  receipt: GrokMessageReceipt,
  root?: string,
  fs: MailFs = defaultMailFs
): void {
  const dir = receiptDir(grokMailRoot(root));
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, `${receipt.id}.json`);
  const tmp = join(dir, `${receipt.id}.tmp`);
  fs.writeFileSync(tmp, JSON.stringify(receipt, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, path);
}

export function readReceipt(
  id: string,
  root?: string,
  fs: MailFs = defaultMailFs
): GrokMessageReceipt | null {
  try {
    const raw = fs.readFileSync(join(receiptDir(grokMailRoot(root)), `${id}.json`), "utf8");
    return JSON.parse(raw) as GrokMessageReceipt;
  } catch {
    return null;
  }
}
