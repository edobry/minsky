import { expect, test } from "bun:test";
import { createConnection } from "node:net";
import { withClaudeHooks, readClaudeStream } from "./claude-agent-bridge";
import { trace } from "./claude-agent-fixture";

const sample = "private sample π\r\n\n";

test("the per-run Agent hook checks the live call and declines a second admission", async () => {
  const seen: string[] = [];
  let socket = "";
  await withClaudeHooks(
    {
      stream: () => {
        throw new Error("not a stream");
      },
      beforeAgent: (event) => {
        expect(event).toEqual(trace(sample).before);
        seen.push("before");
        return seen.length === 1;
      },
      hook: (event) => {
        expect(event).toEqual(trace(sample).start);
        seen.push("start");
      },
    },
    async ({ settings, address, executable }) => {
      socket = address;
      expect(address).not.toBe("");
      expect(settings).not.toContain(sample);
      expect(settings).not.toContain("permissions");
      const invoke = async (event: unknown) => {
        const child = Bun.spawn([process.execPath, executable, address], {
          stdin: new Blob([JSON.stringify(event)]),
          stdout: "pipe",
          stderr: "pipe",
        });
        const [code, out, err] = await Promise.all([
          child.exited,
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
        ]);
        expect(out).toBe("");
        expect(err).not.toContain("private sample");
        return code;
      };
      expect(await invoke(trace(sample).before)).toBe(0);
      expect(await invoke(trace(sample).start)).toBe(0);
      expect(await invoke(trace(sample).before)).toBe(2);
    }
  );
  expect(seen).toEqual(["before", "start", "before"]);
  // The socket must be unlinked, not merely unreachable with ECONNREFUSED.
  const failure = await new Promise<string | undefined>((resolve) => {
    const client = createConnection(socket);
    client.once("error", (error: NodeJS.ErrnoException) => resolve(error.code));
    client.once("connect", () => {
      client.destroy();
      resolve(undefined);
    });
  });
  expect(failure).toBe("ENOENT");
});

test("drain every private event, including a split multibyte character and an unterminated final line", async () => {
  const event = trace(sample);
  const data = [event.request, event.end, event.notification, event.end];
  const encoded = new TextEncoder().encode(data.map((item) => JSON.stringify(item)).join("\n"));
  const events: unknown[] = [];
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const byte of encoded) controller.enqueue(Uint8Array.of(byte));
      controller.close();
    },
  });
  expect(await readClaudeStream(stream, (row) => events.push(row))).toBe(true);
  expect(events).toEqual(data);
});

test("corrupt output stays failed even after a later successful result", async () => {
  const events: unknown[] = [];
  const stream = new Blob(["invalid\n", JSON.stringify(trace(sample).end)]).stream();
  expect(await readClaudeStream(stream, (row) => events.push(row))).toBe(false);
  expect(events).toEqual([trace(sample).end]);
});
