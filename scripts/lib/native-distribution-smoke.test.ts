import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { clock } from "@minsky/shared/test-support/fake-clock";
import { readShimLine, verifyNativeShim } from "./native-distribution-smoke";

// Exercise the same argv path as the Mac package. Read the request over stdio and
// keep the pipe open after replying, as the real shim does. No port is opened.
function probe(reply: string) {
  const program = `
    for await (const line of console) {
      const request = JSON.parse(line);
      if (request.method !== "initialize" || request.id !== 1) break;
      ${reply}
    }
  `;
  const command = [process.execPath, "--no-env-file", "--no-install", "-e", program];
  return verifyNativeShim(command, import.meta.dir, {}, 1);
}

describe("verifyNativeShim", () => {
  beforeEach(() => clock.useFakeTimers());
  afterEach(() => clock.useRealTimers());

  // mt#6809: a successful initialize left the response deadline holding the build open.
  test("releases the response deadline when the shim replies", async () => {
    const pending = probe(
      'console.log(JSON.stringify({ id: request.id, result: { serverInfo: { name: "test" } } }));'
    );
    const armed = clock.getTimerCount();
    await pending;
    expect(armed).toBe(1);
    expect(clock.getTimerCount()).toBe(0);
  });

  for (const [scenario, reply, message] of [
    ["bad JSON", 'console.log("invalid")', /JSON Parse error/i],
    [
      "wrong request",
      'console.log(\'{"id":2,"result":{"serverInfo":{"name":"test"}}}\')',
      /successful MCP initialize/,
    ],
    ["missing server name", 'console.log(\'{"id":1,"result":{}}\')', /successful MCP initialize/],
    ["closed pipe", "break", /closed before an initialize response/],
    [
      "unfinished line at EOF",
      'process.stdout.write("{"); break',
      /closed before an initialize response/,
    ],
  ] as const) {
    test(`releases the deadline on ${scenario}`, async () => {
      await expect(probe(reply)).rejects.toThrow(message);
      expect(clock.getTimerCount()).toBe(0);
    });
  }

  test("a partial reply does not extend the original deadline", async () => {
    const first = Promise.withResolvers<{ done: false; value: Uint8Array }>();
    const readingAgain = Promise.withResolvers<void>();
    const stalled = Promise.withResolvers<never>();
    let reads = 0;
    const result = readShimLine({
      read() {
        if (++reads === 1) return first.promise;
        readingAgain.resolve();
        return stalled.promise;
      },
    }).then(
      () => "accepted",
      (error: unknown) => String(error)
    );

    clock.advanceTimersByTime(12_000);
    first.resolve({ done: false, value: new TextEncoder().encode("{") });
    // The next read proves the helper consumed the partial line and still needs a newline.
    await readingAgain.promise;
    clock.advanceTimersByTime(7_999);
    expect(clock.getTimerCount()).toBe(1);
    clock.advanceTimersByTime(1);
    expect(clock.getTimerCount()).toBe(0);
    expect(await result).toContain("native shim response timed out");
  });

  test("still rejects a silent shim at the original deadline", async () => {
    const pending = probe("").then(
      () => "accepted",
      (error: unknown) => String(error)
    );
    clock.advanceTimersByTime(19_999);
    expect(clock.getTimerCount()).toBe(1);
    clock.advanceTimersByTime(1);
    expect(await pending).toContain("native shim response timed out");
    expect(clock.getTimerCount()).toBe(0);
  });
});
