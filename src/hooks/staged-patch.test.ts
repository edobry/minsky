import { expect, test } from "bun:test";
import { readDiffOutput } from "./staged-patch";

function stream(text: string) {
  // Force splits even inside CRLF and multi-byte UTF-8 characters.
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const byte of new TextEncoder().encode(text)) controller.enqueue(Uint8Array.of(byte));
      controller.close();
    },
  });
}

function completed(stdout: string, code = 0) {
  return {
    stdout: stream(stdout),
    stderr: stream(""),
    exited: Promise.resolve(code),
    exitCode: code,
    signalCode: null,
    kill: () => {
      throw new Error("The child already exited");
    },
  };
}

test("patch lines survive split UTF-8, CRLF and a final line without a newline", async () => {
  const lines: string[] = [];
  await readDiffOutput(completed("+café\r\n+尾"), (line) => lines.push(line));
  expect(lines).toEqual(["+café\r", "+尾"]);
});

test("a failed child discards a partial patch and bounds diagnostics without closing stderr early", async () => {
  let chunks = 0;
  const proc = completed("+partial patch\n", 128);
  proc.stderr = new ReadableStream({
    pull(controller) {
      if (chunks === 4) return controller.close();
      controller.enqueue(new TextEncoder().encode(`fatal: bad revision ${"x".repeat(8192)}`));
      chunks++;
    },
  });
  const result = readDiffOutput(proc, () => {}).then(
    () => "unexpected success",
    (error: Error) => error.message
  );
  const message = await result;
  expect(message).toContain("fatal: bad revision");
  expect(message).not.toContain("partial patch");
  expect(message.length).toBeLessThan(8192);
  expect(chunks).toBe(4);
});

test.each(["before reading", "after starting"] as const)(
  "a deadline %s stops the child even if it closed both pipes",
  async (when) => {
    const deadline = new AbortController();
    const exit = Promise.withResolvers<number>();
    let killed = false;
    const proc = {
      ...completed(""),
      exited: exit.promise,
      exitCode: null,
      kill() {
        killed = true;
        exit.resolve(137);
      },
    };
    if (when === "before reading") deadline.abort();
    const result = readDiffOutput(proc, () => {}, deadline.signal);
    if (when === "after starting") deadline.abort();
    await expect(result).rejects.toThrow("timed out");
    expect(killed).toBe(true);
  }
);
