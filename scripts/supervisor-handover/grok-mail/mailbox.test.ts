import { describe, expect, test } from "bun:test";

import { buildReceipt } from "./receipt";
import { defaultMailFs, type MailFs, readReceipt, writeLetter, writeReceipt } from "./mailbox";

function memoryFs(): MailFs {
  const files = new Map<string, string>();
  return {
    mkdirSync() {},
    writeFileSync(path, data) {
      files.set(path, data);
    },
    readFileSync(path, _encoding: "utf8") {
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

describe("grok mailbox", () => {
  test("writeLetter returns the receipt id on the letter", () => {
    const fs = memoryFs();
    const letter = writeLetter(
      {
        root: "/mock/grok-mail",
        sessionId: "11111111-1111-4111-8111-111111111111",
        from: "A",
        text: "hi",
        receiptId: "rcpt1",
      },
      fs
    );
    expect(letter.receiptId).toBe("rcpt1");
    expect(letter.text).toBe("hi");
  });

  test("writeReceipt round-trips through readReceipt", () => {
    const fs = memoryFs();
    const root = "/mock/grok-mail";
    const receipt = buildReceipt({
      id: "rcpt2",
      sessionId: "11111111-1111-4111-8111-111111111111",
      sender: "B",
      phase: "queued",
      channel: "mailbox",
      note: "waiting",
      ok: true,
    });
    writeReceipt(receipt, root, fs);
    expect(readReceipt("rcpt2", root, fs)).toEqual(receipt);
  });

  test("defaultMailFs is wired", () => {
    expect(defaultMailFs.mkdirSync).toBeTypeOf("function");
  });
});
