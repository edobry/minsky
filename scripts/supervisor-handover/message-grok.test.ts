import { describe, expect, test } from "bun:test";

import type { DaemonClient } from "./grok-mail/daemon";
import type { MailFs } from "./grok-mail/mailbox";
import { sendGrokMessage } from "./message-grok";
import { readReceipt } from "./grok-mail/mailbox";

const SESSION = "570f6edf-0b62-43b3-8dc6-c2023fac4ddb";
const MAIL_ROOT = "/mock/grok-mail";

function memoryFs(): MailFs {
  const files = new Map<string, string>();
  return {
    mkdirSync() {},
    writeFileSync(path, data) {
      files.set(path, data);
    },
    readFileSync(path) {
      const hit = files.get(path);
      if (hit === undefined) throw new Error(`missing ${path}`);
      return hit;
    },
    renameSync(from, to) {
      const data = files.get(from);
      if (data === undefined) throw new Error(`missing ${from}`);
      files.set(to, data);
      files.delete(from);
    },
  };
}

function daemon(overrides: Partial<DaemonClient>): DaemonClient {
  return {
    hasSession: async () => true,
    sendMessage: async () => ({
      ok: true,
      status: 200,
      parsed: { turnId: "t1", deliveredAs: "AGENT_HOST_SEND_DELIVERY_INLINE" },
    }),
    ...overrides,
  };
}

describe("sendGrokMessage", () => {
  test("queues when the daemon reports a queue delivery", async () => {
    const mailFs = memoryFs();
    const { exitCode, receipt } = await sendGrokMessage(
      { from: "Mesh", text: "hello", thread: SESSION, mailbox: false },
      {
        daemon: daemon({
          sendMessage: async () => ({
            ok: true,
            status: 200,
            parsed: { turnId: "t2", deliveredAs: "AGENT_HOST_SEND_DELIVERY_QUEUE" },
          }),
        }),
        mailRoot: MAIL_ROOT,
        mailFs,
      }
    );
    expect(exitCode).toBe(3);
    expect(receipt.phase).toBe("queued");
    expect(readReceipt(receipt.id, MAIL_ROOT, mailFs)?.phase).toBe("queued");
  });

  test("delivers through the daemon with a mailbox copy left for hooks", async () => {
    const mailFs = memoryFs();
    const { exitCode, receipt } = await sendGrokMessage(
      { from: "Mesh", text: "hello", thread: SESSION, mailbox: true },
      { daemon: daemon({}), mailRoot: MAIL_ROOT, mailFs }
    );
    expect(exitCode).toBe(0);
    expect(receipt.phase).toBe("delivered");
  });

  test("rejects an invalid session id", async () => {
    const { exitCode, receipt } = await sendGrokMessage(
      { from: "Mesh", text: "hello", thread: "not-a-uuid", mailbox: false },
      { daemon: daemon({}), mailFs: memoryFs() }
    );
    expect(exitCode).toBe(1);
    expect(receipt.ok).toBe(false);
  });
});
