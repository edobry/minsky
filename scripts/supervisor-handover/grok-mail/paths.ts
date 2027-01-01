import { homedir } from "node:os";
import { join } from "node:path";

export function grokMailRoot(override?: string): string {
  return (
    override ??
    process.env.GROK_MAIL_ROOT ??
    join(homedir(), ".local", "share", "minsky", "supervisor-handover", "grok-mail")
  );
}

export function sessionInbox(root: string, sessionId: string): string {
  return join(root, sessionId, "new");
}

export function sessionDelivered(root: string, sessionId: string): string {
  return join(root, sessionId, "delivered");
}

export function receiptDir(root: string): string {
  return join(root, "receipts");
}
