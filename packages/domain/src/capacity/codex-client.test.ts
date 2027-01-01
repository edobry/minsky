import { describe, expect, test } from "bun:test";
import { installedCodex, readCodexLimits, readCodexPlan } from "./codex-client";
import { CapacitySourceError } from "./collector";

const INIT = '{"id":1,"result":{}}\n';
const REQUEST = { id: 2, method: "account/rateLimits/read" };
const PRIVATE = "private diagnostic";
const UNAVAILABLE = new CapacitySourceError("unavailable");
const encode = (text: string) => new TextEncoder().encode(text);

function server() {
  const sent: unknown[] = [];
  const initialized = Promise.withResolvers<void>();
  const stopped: string[] = [];
  let output: ReadableStreamDefaultController<Uint8Array>;
  const stdout = new ReadableStream<Uint8Array>({
    start(controller) {
      output = controller;
    },
    cancel() {
      stopped.push("cancel");
    },
  });
  const child = {
    stdout,
    stdin: {
      write(text: string) {
        for (const line of text.trimEnd().split("\n")) sent.push(JSON.parse(line));
        return text.length;
      },
      flush(): number | Promise<number> {
        initialized.resolve();
        return 0;
      },
      end() {
        stopped.push("end");
        return 0;
      },
    },
    kill() {
      stopped.push("kill");
    },
  };
  return {
    child,
    sent,
    stopped,
    get output() {
      return output;
    },
    initialized: initialized.promise,
    read: (signal = new AbortController().signal) => readCodexLimits(signal, () => child),
  };
}

describe("readCodexLimits", () => {
  test("initializes before requesting only limits and extracts only the matching result", async () => {
    const app = server();
    const result = { rateLimits: { planType: "test✓" } };
    const reply = encode(`${JSON.stringify({ id: REQUEST.id, result, extra: PRIVATE })}\n`);
    const split = reply.indexOf(0xe2) + 1;

    const reading = app.read();
    await app.initialized;
    expect(app.sent).toEqual([
      { id: 1, method: "initialize", params: { clientInfo: expect.any(Object) } },
    ]);
    app.output.enqueue(encode(`${INIT}{"method":"notice"}\n`));
    app.output.enqueue(reply.slice(0, split));
    app.output.enqueue(reply.slice(split));

    expect(await reading).toEqual(result);
    expect(app.sent.slice(1)).toEqual([{ method: "initialized", params: {} }, REQUEST]);
    expect(app.stopped).toContain("kill");
    expect(app.stopped).toContain("end");
    expect(app.stopped).toContain("cancel");
  });

  test.each([
    ["failed initialization", JSON.stringify({ id: 1, error: PRIVATE })],
    ["out-of-order reply", '{"id":2,"result":{}}'],
    ["failed limit read", INIT + JSON.stringify({ id: 2, error: PRIVATE, result: {} })],
    ["missing result", `${INIT}{"id":2}`],
    ["unexpected id", `${INIT}{"id":3,"result":{}}`],
    ["malformed JSON", INIT + PRIVATE],
  ])("rejects %s without exposing any reply", async (_, line) => {
    const app = server();
    app.output.enqueue(encode(`${line}\n`));

    await expect(app.read()).rejects.toEqual(UNAVAILABLE);
    expect(app.stopped).toContain("kill");
  });

  test("fails on EOF with an incomplete response", async () => {
    const app = server();
    app.output.enqueue(encode(`${INIT}{"id":2,"result":{}}`));
    app.output.close();

    await expect(app.read()).rejects.toEqual(UNAVAILABLE);
    expect(app.stopped).toContain("kill");
  });

  test("bounds even a never-terminated line across chunks", async () => {
    const app = server();
    const part = encode(" ".repeat(192 * 1024));
    app.output.enqueue(part);
    app.output.enqueue(part);

    await expect(app.read()).rejects.toEqual(UNAVAILABLE);
    expect(app.stopped).toContain("kill");
  });

  test("does not start a process for a cancelled read", async () => {
    const started: boolean[] = [];
    const reading = readCodexLimits(AbortSignal.abort(PRIVATE), () => {
      started.push(true);
      return server().child;
    });

    await expect(reading).rejects.toEqual(UNAVAILABLE);
    expect(started).toEqual([]);
  });

  test.each(["read", "flush"])("cancels a stalled %s and cleans up", async (stage) => {
    const app = server();
    const controller = new AbortController();
    const flush = app.child.stdin.flush;
    if (stage === "flush") {
      app.child.stdin.flush = () => {
        flush();
        return new Promise<number>(() => {});
      };
    }

    const reading = app.read(controller.signal);
    await app.initialized;
    controller.abort(PRIVATE);

    await expect(reading).rejects.toEqual(UNAVAILABLE);
    expect(app.stopped).toContain("kill");
    expect(app.stopped).toContain("end");
    expect(app.stopped).toContain("cancel");
  });

  test("does not pass through a reader failure", async () => {
    const app = server();
    app.output.error(new Error(PRIVATE));

    await expect(app.read()).rejects.toEqual(UNAVAILABLE);
    expect(app.stopped).toContain("kill");
  });

  test("does not pass through process startup errors", async () => {
    const reading = readCodexLimits(new AbortController().signal, () => {
      throw new Error(PRIVATE);
    });

    await expect(reading).rejects.toEqual(UNAVAILABLE);
  });
});

describe("Codex for the signed-in host", () => {
  test("Bun's workspace shim cannot shadow the installed account client", () => {
    const seen: string[] = [];
    const location = installedCodex(
      "/work/node_modules/.bin:/work/other/node_modules/.bin/:.:/opt/bin::/usr/bin",
      (path) => {
        seen.push(path);
        return "/opt/bin/codex";
      }
    );
    expect(seen).toEqual(["/opt/bin:/usr/bin"]);
    expect(location).toBe("/opt/bin/codex");
  });
  test("an empty or workspace-only search never falls back to default executable discovery", () => {
    for (const path of [
      undefined,
      "",
      ":./bin",
      "/work/node_modules/.bin",
      "/app/node_modules/.bin/../.bin",
    ]) {
      expect(
        installedCodex(path, () => {
          throw new Error("unexpected search");
        })
      ).toBeNull();
    }
  });
  test("a missing host installation leaves quota unavailable", () => {
    expect(installedCodex("/opt/bin", () => null)).toBeNull();
    expect(installedCodex("/opt/bin", () => "/project/node_modules/.bin/codex")).toBeNull();
    expect(installedCodex("/opt/bin", () => "codex")).toBeNull();
  });
});

describe("local plan check", () => {
  test("independently checks the tier without refreshing a token or forwarding identity", async () => {
    const app = server();
    const result = readCodexPlan(new AbortController().signal, () => app.child);
    await app.initialized;
    app.output.enqueue(
      encode(
        `${
          INIT +
          JSON.stringify({
            id: 2,
            result: {
              account: {
                type: "chatgpt",
                planType: "promax",
                email: PRIVATE,
                workspaceName: PRIVATE,
              },
            },
          })
        }\n`
      )
    );
    expect(await result).toBe("promax");
    expect(app.sent.at(-1)).toEqual({
      id: 2,
      method: "account/read",
      params: { refreshToken: false },
    });
    expect(app.stopped).toContain("kill");
  });

  test.each([null, { type: "apiKey", planType: "pro" }, { type: "chatgpt", planType: "unknown" }])(
    "does not infer an account tier from %j",
    async (account) => {
      const app = server();
      const result = readCodexPlan(new AbortController().signal, () => app.child);
      await app.initialized;
      app.output.enqueue(encode(`${INIT + JSON.stringify({ id: 2, result: { account } })}\n`));
      expect(await result).toBeNull();
    }
  );
});
